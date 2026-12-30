// SPDX-License-Identifier: AGPL-3.0-only
// Mobile-first public signing ceremony (/-/sign#<token>, zero query tokens, zero CAPTCHA, OTP gate, PNG signature pad) (#3325).
import { isImeComposing } from '../lib/ime.ts';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import { PdfCanvasViewer } from '../components/sign/pdf-canvas-viewer.tsx';
import { SignPacketTabs, isIntroDeckPacketDoc } from '../components/sign/sign-packet-tabs.tsx';
import { SellerContactStrip } from '../components/sign/seller-contact-strip.tsx';
import { SignCeremonyDepositCard } from '../components/sign/sign-ceremony-deposit-card.tsx';
import { PublicInstallmentScheduleCard } from '../components/sign/installment-schedule-card.tsx';
import { CeremonyPricingTableField } from '../components/sign/ceremony-pricing-table-field.tsx';
import {
  CeremonyMobileFormSheet,
  CeremonyMobileModeToggle,
  CeremonyMobileStep2QuickBar,
} from '../components/sign/ceremony-mobile-form-sheet.tsx';
import { CeremonyMissingFieldsGuard } from '../components/sign/ceremony-missing-fields-guard.tsx';
import { CeremonyDraftPreviewDialog } from '../components/sign/ceremony-draft-preview-dialog.tsx';
import { CeremonyDraftRestoreBanner } from '../components/sign/ceremony-draft-restore-banner.tsx';
import { CeremonyDraftResumeBanner } from '../components/sign/ceremony-draft-resume-banner.tsx';
import { CeremonyPreSignSummaryCard } from '../components/sign/ceremony-pre-sign-summary-card.tsx';
import { SignerPreSignChecklistBar } from '../components/sign/signer-presign-checklist-bar.tsx';
import { SignCeremonyStepper } from '../components/sign/SignCeremonyStepper.tsx';
import { PostSignReceiptCard } from '../components/sign/post-sign-receipt-card.tsx';
import { CounterpartySummaryBanner } from '../components/sign/shared-summary-card.tsx';
import {
  CeremonyCommentsDrawer,
  CeremonyCommentsTrigger,
} from '../components/sign/ceremony-comments-drawer.tsx';
import { CeremonyChangeRequestModal } from '../components/sign/ceremony-change-request-modal.tsx';
import { SignQrModal } from '../components/sign/sign-qr-modal.tsx';
import {
  getBrandedCtaAttributes,
  SignBrandedFooter,
  SignBrandedHeader,
  SignPublicHeaderActions,
} from '../components/sign/sign-public-branding.tsx';
import { SignaturePadModal } from '../components/sign/signature-pad-modal.tsx';
import { StampPadModal } from '../components/sign/stamp-pad-modal.tsx';
import { ErrorText, isEmailAddress, ListSkeleton, ScreenTitle } from '../components/ui.tsx';
import {
  loadCeremonyWorkspaceProfiles,
  publicSignApi,
  PublicSignError,
  resolveClientSignEmbedContext,
  type PublicFieldSubmission,
  type PublicSignField,
  type PublicSignViewState,
  type SignMemberSignatureItem,
  type SignOrgStampItem,
  type SignPublicBranding,
  saveCeremonyMemberSignature,
} from '../lib/sign-api.ts';
import {
  buildMissingFieldsSummary,
  isFieldComplete,
  isFieldFilled,
  pickNextMissingField,
  type CeremonyFieldAnswer,
  type MissingFieldReasonCode,
} from '../lib/sign-ceremony-validation.ts';
import {
  findNextIncompleteField,
  getRequiredFieldProgress,
  isAltNShortcut,
  orderSignFieldsByPosition,
} from '../features/sign/public-sign-field-nav.ts';
import {
  buildCeremonyStepperState,
  hasCeremonySharedSummary,
  type CeremonyStepId,
} from '../features/sign/ceremony-stepper.ts';
import {
  MOBILE_FORM_VIEWPORT_MAX_PX,
  groupMobileFormFields,
  hasMobileFormDataFields,
  type CeremonyViewMode,
} from '../features/sign/ceremony-mobile-form.ts';
import {
  buildSignerPreSignChecklistState,
  getReadabilityScaleClassName,
  type SignerReadabilityScale,
} from '../features/sign/signer-presign-checklist.ts';
import {
  clearDirectHandoffReceiptMeta,
  consumeDirectHandoffReceiptMeta,
} from '../features/sign/post-sign-receipt.ts';
import {
  CEREMONY_SESSION_DRAFT_DEBOUNCE_MS,
  clearCeremonySessionDraft,
  isCeremonySessionDraftAllowed,
  loadCeremonySessionDraft,
  resolveCeremonyDraftResumePlan,
  saveCeremonySessionDraft,
  type CeremonySessionDraftRecord,
} from '../features/sign/ceremony-draft-autosave.ts';
import {
  SIGN_ATTACHMENT_MAX_BYTES,
  parsePricingTableConfigOption,
  type SignSignerRole,
} from '../lib/sign-fields.ts';
import { prepareSignCaptureFile, prepareSignInlineImagePngDataUrl } from '../lib/sign-image-capture.ts';
import {
  SIGN_DECLINE_REASON_MAX,
  evaluateSignFieldLogic,
  formatSignNumericValue,
  validateSignTextFieldValue,
  type EvaluateSignFieldLogicResult,
  type SignDependencyFieldValue,
  type SignFieldAnswerInput,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { subscribeCeremonySignedOut } from '../lib/ceremony-boot.ts';
import {
  SIGN_CEREMONY_DRAFT_DEBOUNCE_MS,
  clearCeremonyDraft,
  filterRestorableDraftAnswers,
  isCeremonyDraftAllowed,
  loadCeremonyDraft,
  saveCeremonyDraft,
  type CeremonyDraftRecord,
} from '../lib/sign-ceremony-draft.ts';
import {
  buildSigningUrl,
  forgetSignToken,
  hasInPersonQueryFlag,
  isInPersonCeremonyIsolated,
  markInPersonCeremonyIsolated,
  pendingSignToken,
  readSignTokenFromHash,
  rememberSignToken,
  scrubSignTokenHash,
  subscribeToHash,
} from '../lib/sign-hash.ts';
import { rawBase64ToPngDataUrl, stripPngDataUrlPrefix } from '../lib/sign-signature.ts';
import { toast } from '../lib/toast.ts';
import { publicErrorMessage } from '../lib/public-errors.ts';

export const CEREMONY_QR_POLL_INTERVAL_MS = 4_000;
export const CEREMONY_QR_POLL_MAX_MS = 15 * 60 * 1000;

export interface CeremonyWorkspaceProfileState {
  workspaceOrgSlug: string | null;
  savedSignatures: SignMemberSignatureItem[];
  savedStamps: SignOrgStampItem[];
}

export function bindCeremonyWorkspaceProfileSync(deps: {
  onState: (next: CeremonyWorkspaceProfileState) => void;
  subscribeSignedOut?: (cb: () => void) => () => void;
  loadProfiles?: (orgName: string) => Promise<{
    orgSlug: string;
    signatures: SignMemberSignatureItem[];
    stamps: SignOrgStampItem[];
  } | null>;
}) {
  let generation = 0;
  let unsubscribed = false;
  const subscribe = deps.subscribeSignedOut ?? subscribeCeremonySignedOut;
  const load = deps.loadProfiles ?? ((orgName: string) => loadCeremonyWorkspaceProfiles(orgName));

  const reset = () => {
    generation += 1;
    deps.onState({ workspaceOrgSlug: null, savedSignatures: [], savedStamps: [] });
  };

  const stopSignedOut = subscribe(() => {
    if (!unsubscribed) reset();
  });

  const sync = (params: { readyOrgName: string | null; isInPersonReady: boolean }): (() => void) => {
    const gen = ++generation;
    let cancelled = false;
    if (!params.readyOrgName || params.isInPersonReady) {
      deps.onState({ workspaceOrgSlug: null, savedSignatures: [], savedStamps: [] });
      return () => {
        cancelled = true;
      };
    }
    void load(params.readyOrgName).then((profile) => {
      if (cancelled || unsubscribed || generation !== gen) return;
      if (!profile) {
        deps.onState({ workspaceOrgSlug: null, savedSignatures: [], savedStamps: [] });
        return;
      }
      deps.onState({
        workspaceOrgSlug: profile.orgSlug,
        savedSignatures: profile.signatures,
        savedStamps: profile.stamps,
      });
    });
    return () => {
      cancelled = true;
      if (generation === gen) generation += 1;
    };
  };

  const reloadIfStillCurrent = async (orgName: string, onSignatures: (sigs: SignMemberSignatureItem[]) => void) => {
    const genAtStart = generation;
    const reloaded = await load(orgName);
    if (!unsubscribed && generation === genAtStart && reloaded) {
      onSignatures(reloaded.signatures);
    }
  };

  const dispose = () => {
    unsubscribed = true;
    generation += 1;
    stopSignedOut();
  };

  return { sync, reset, reloadIfStillCurrent, dispose };
}

export function canShowCeremonyQrHandoff(params: {
  viewState: PublicSignViewState | null;
  isInPerson: boolean;
  hasToken: boolean;
  viewError: string | null;
}): boolean {
  return params.hasToken && !params.viewError && !params.isInPerson && params.viewState?.state === 'ready';
}

export function isTerminalCeremonyViewState(view: PublicSignViewState): boolean {
  return (
    view.state === 'already_completed' ||
    view.state === 'declined' ||
    view.state === 'delegated' ||
    view.state === 'voided' ||
    view.state === 'expired'
  );
}

export async function submitCeremonyWithGenerationGuard<T>(params: {
  getGeneration: () => number;
  runSubmit: () => Promise<T>;
  onSuccess: (result: T) => void;
  onError: (error: unknown) => void;
  onSettled: () => void;
}): Promise<void> {
  const submitGeneration = params.getGeneration();
  try {
    const result = await params.runSubmit();
    if (params.getGeneration() !== submitGeneration) return;
    params.onSuccess(result);
  } catch (error) {
    if (params.getGeneration() !== submitGeneration) return;
    params.onError(error);
  } finally {
    if (params.getGeneration() === submitGeneration) {
      params.onSettled();
    }
  }
}

/** Polls public ceremony status while the desktop QR modal stays open, pausing on hidden tabs and capping at 15 min. */
export function startCeremonyQrPolling(params: {
  token: string;
  pollView: (token: string) => Promise<PublicSignViewState>;
  onNonReadyState: (view: PublicSignViewState) => void;
  onNotFound: () => void;
  onTimeout?: () => void;
  intervalMs?: number;
  maxDurationMs?: number;
  now?: () => number;
  isHidden?: () => boolean;
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
  subscribeVisibility?: (listener: () => void) => () => void;
}): () => void {
  const intervalMs = params.intervalMs ?? CEREMONY_QR_POLL_INTERVAL_MS;
  const maxDurationMs = params.maxDurationMs ?? CEREMONY_QR_POLL_MAX_MS;
  const now = params.now ?? (() => Date.now());
  const isHidden = params.isHidden ?? (() => typeof document !== 'undefined' && Boolean(document.hidden));
  const setIntervalFn = params.setIntervalFn ?? ((fn, ms) => globalThis.setInterval(fn, ms));
  const clearIntervalFn = params.clearIntervalFn ?? ((id) => globalThis.clearInterval(id));
  const subscribeVisibility =
    params.subscribeVisibility ??
    ((listener) => {
      if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
        return () => {};
      }
      document.addEventListener('visibilitychange', listener);
      return () => document.removeEventListener('visibilitychange', listener);
    });

  let stopped = false;
  let inFlight = false;
  const startedAt = now();
  let intervalId: ReturnType<typeof setInterval> | null = null;
  let unsubVisibility: (() => void) | null = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (intervalId !== null) {
      clearIntervalFn(intervalId);
      intervalId = null;
    }
    if (unsubVisibility) {
      unsubVisibility();
      unsubVisibility = null;
    }
  };

  const pollOnce = async () => {
    if (stopped || inFlight) return;
    if (now() - startedAt >= maxDurationMs) {
      stop();
      params.onTimeout?.();
      return;
    }
    if (isHidden()) return;
    inFlight = true;
    try {
      const nextView = await params.pollView(params.token);
      if (stopped) return;
      if (nextView.state !== 'ready') {
        stop();
        params.onNonReadyState(nextView);
      }
    } catch (error) {
      if (stopped) return;
      if (error instanceof PublicSignError && error.status === 404) {
        stop();
        params.onNotFound();
      }
    } finally {
      inFlight = false;
    }
  };

  intervalId = setIntervalFn(() => {
    void pollOnce();
  }, intervalMs);
  unsubVisibility = subscribeVisibility(() => {
    if (!stopped && !isHidden()) {
      void pollOnce();
    }
  });

  return stop;
}

export { isFieldComplete, isFieldFilled, type CeremonyFieldAnswer };

const MISSING_REASON_I18N_KEY = {
  missing_signature: 'missingReasonSignature',
  missing_initials: 'missingReasonInitials',
  missing_stamp: 'missingReasonStamp',
  missing_image: 'missingReasonImage',
  missing_text: 'missingReasonText',
  invalid_text: 'missingReasonTextInvalid',
  invalid_number: 'missingReasonNumber',
  missing_checkbox: 'missingReasonCheckbox',
  missing_choice: 'missingReasonChoice',
  missing_attachment: 'missingReasonAttachment',
  missing_pricing: 'missingReasonPricing',
} as const satisfies Record<MissingFieldReasonCode, string>;

export function withPreservedCeremonyFieldValues(
  prev: CeremonyFieldAnswer | undefined,
  patch: CeremonyFieldAnswer,
): CeremonyFieldAnswer {
  return {
    ...(prev?.valueText !== undefined ? { valueText: prev.valueText } : {}),
    ...(prev?.valueChecked !== undefined ? { valueChecked: prev.valueChecked } : {}),
    ...(prev?.attachment !== undefined ? { attachment: prev.attachment } : {}),
    ...patch,
  };
}

export function buildOtpRequiredViewState(input: {
  orgName: string;
  title: string;
  inPerson?: boolean;
  branding?: SignPublicBranding | null | undefined;
}): Extract<PublicSignViewState, { state: 'otp_required' }> {
  return {
    state: 'otp_required',
    orgName: input.orgName,
    ...(input.branding !== undefined ? { branding: input.branding } : {}),
    title: input.title,
    maskedEmail: null,
    ...(input.inPerson ? { inPerson: true } : {}),
  };
}

type ReadySignView = Extract<PublicSignViewState, { state: 'ready' }>;

function isOtpRequiredError(error: unknown): error is PublicSignError {
  return error instanceof PublicSignError && (error.code === 'OTP_REQUIRED' || error.code === 'SIGN_OTP_REQUIRED');
}

export function isApproverCeremonyMode(view: Pick<ReadySignView, 'signerRole' | 'fields'>): boolean {
  return (
    view.signerRole === 'approver' &&
    view.fields.every(
      (field) => field.fieldType !== 'signature' && field.fieldType !== 'initials' && field.fieldType !== 'stamp',
    )
  );
}

export function jumpToCounterpartySummaryPage(
  selectDoc: (docKey: string, nextPage?: number) => void | Promise<void>,
  doc1Id: string | null,
  page: number,
): void {
  void selectDoc(doc1Id ?? 'doc-1', page);
}

export async function runCeremonyDocumentSelect(deps: {
  docKey: string;
  nextPage?: number;
  currentPageNumber: number;
  pdfBytes: Uint8Array | null;
  cachedPdfBytes: Uint8Array | undefined;
  pdfRendered: boolean;
  bumpGen: () => number;
  getGen: () => number;
  setLoadingPdf: (loading: boolean) => void;
  setActiveDocKey: (docKey: string) => void;
  setPageNumber: (page: number) => void;
  clearErrors: () => void;
  setPdfRendered: (rendered: boolean) => void;
  setPdfBytes: (bytes: Uint8Array | null) => void;
  fetchPdfBytes: () => Promise<Uint8Array>;
  onFetched: (bytes: Uint8Array) => void;
  onFetchError: (err: unknown) => void;
}): Promise<void> {
  const plan = planCachedDocumentSelect({
    currentPageNumber: deps.currentPageNumber,
    ...(deps.nextPage !== undefined ? { nextPage: deps.nextPage } : {}),
    currentPdfBytes: deps.pdfBytes,
    cachedPdfBytes: deps.cachedPdfBytes,
    pdfRendered: deps.pdfRendered,
  });
  if (plan.action === 'noop') {
    deps.bumpGen();
    deps.setLoadingPdf(false);
    deps.setActiveDocKey(deps.docKey);
    return;
  }
  deps.setActiveDocKey(deps.docKey);
  deps.setPageNumber(plan.targetPage);
  deps.clearErrors();
  if (plan.action === 'apply_cache') {
    deps.bumpGen();
    deps.setLoadingPdf(false);
    if (plan.resetRendered) {
      deps.setPdfRendered(false);
    }
    deps.setPdfBytes(plan.cached);
    return;
  }
  const pdfGen = deps.bumpGen();
  deps.setLoadingPdf(true);
  deps.setPdfRendered(false);
  deps.setPdfBytes(null);
  try {
    const bytes = await deps.fetchPdfBytes();
    if (deps.getGen() !== pdfGen) return;
    deps.onFetched(bytes);
    deps.setPdfBytes(bytes);
  } catch (pdfErr) {
    if (deps.getGen() !== pdfGen) return;
    deps.onFetchError(pdfErr);
  } finally {
    if (deps.getGen() === pdfGen) {
      deps.setLoadingPdf(false);
    }
  }
}

export function planCachedDocumentSelect(opts: {
  currentPageNumber: number;
  nextPage?: number;
  currentPdfBytes: Uint8Array | null;
  cachedPdfBytes: Uint8Array | undefined;
  pdfRendered: boolean;
}):
  | { action: 'fetch'; targetPage: number }
  | { action: 'noop' }
  | { action: 'apply_cache'; targetPage: number; resetRendered: boolean; cached: Uint8Array } {
  const targetPage = Math.max(1, opts.nextPage ?? 1);
  if (!opts.cachedPdfBytes) {
    return { action: 'fetch', targetPage };
  }
  if (opts.cachedPdfBytes === opts.currentPdfBytes && targetPage === opts.currentPageNumber && opts.pdfRendered) {
    return { action: 'noop' };
  }
  return {
    action: 'apply_cache',
    targetPage,
    resetRendered: opts.cachedPdfBytes !== opts.currentPdfBytes || targetPage !== opts.currentPageNumber,
    cached: opts.cachedPdfBytes,
  };
}

export function evaluateCeremonyFieldLogic(
  fields: readonly PublicSignField[],
  answers: Readonly<Record<string, CeremonyFieldAnswer>>,
  dependencyValues?: Readonly<Record<string, SignDependencyFieldValue>> | undefined,
): EvaluateSignFieldLogicResult {
  const mappedAnswers: Record<string, SignFieldAnswerInput> = {};
  for (const field of fields) {
    const ans = answers[field.id];
    mappedAnswers[field.id] = {
      valueText: ans?.valueText,
      valueChecked: ans?.valueChecked,
      signaturePngBase64: ans?.signaturePngDataUrl,
      hasAttachment: Boolean(ans?.attachment?.fileId || field.attachment?.fileId),
    };
  }
  return evaluateSignFieldLogic({
    fields,
    answers: mappedAnswers,
    dependencyValues,
    Decimal,
  });
}

export function buildSignSubmitPayload(params: {
  token: string;
  fields: readonly PublicSignField[];
  answers: Readonly<Record<string, CeremonyFieldAnswer>>;
  dependencyValues?: Readonly<Record<string, SignDependencyFieldValue>> | undefined;
}): {
  token: string;
  consentAccepted: true;
  signatureKind?: 'draw' | 'type';
  signatureTypedText?: string;
  fields: PublicFieldSubmission[];
} {
  const logicEval = evaluateCeremonyFieldLogic(params.fields, params.answers, params.dependencyValues);
  let signatureKind: 'draw' | 'type' | undefined;
  let signatureTypedText: string | undefined;
  let primaryIsSignature = false;
  const payloadFields: PublicFieldSubmission[] = params.fields
    .filter((field) => logicEval.visibleByFieldId[field.id] !== false && field.fieldType !== 'formula')
    .map((field) => {
      const answer = params.answers[field.id] ?? {};
      if (field.fieldType === 'attachment') {
        return { fieldId: field.id };
      }
      if (answer.signaturePngDataUrl && answer.signatureKind) {
        const isPrimary = field.fieldType === 'signature';
        if (!signatureKind || (isPrimary && !primaryIsSignature)) {
          signatureKind = answer.signatureKind === 'drawn' ? 'draw' : 'type';
          signatureTypedText = answer.signatureTypedText || undefined;
          primaryIsSignature = isPrimary;
        }
      }
      return {
        fieldId: field.id,
        ...(answer.signaturePngDataUrl ? { signaturePngBase64: answer.signaturePngDataUrl } : {}),
        ...(answer.valueText !== undefined ? { valueText: answer.valueText } : {}),
        ...(answer.valueChecked !== undefined ? { valueChecked: answer.valueChecked } : {}),
      };
    });
  return {
    token: params.token,
    consentAccepted: true,
    ...(signatureKind ? { signatureKind } : {}),
    ...(signatureTypedText ? { signatureTypedText } : {}),
    fields: payloadFields,
  };
}

export function canSubmitCeremony(params: {
  viewReady: boolean;
  incompleteRequiredCount: number;
  consentChecked: boolean;
  pdfBytes: Uint8Array | null;
  loadingPdf: boolean;
  pdfError: string | null;
  viewerRenderError: string | null;
  pdfRendered: boolean;
}): boolean {
  return (
    params.viewReady &&
    params.incompleteRequiredCount === 0 &&
    params.consentChecked &&
    Boolean(params.pdfBytes && params.pdfBytes.byteLength > 0) &&
    !params.loadingPdf &&
    !params.pdfError &&
    !params.viewerRenderError &&
    params.pdfRendered
  );
}

type CeremonyStatusIconKind =
  | 'check'
  | 'x'
  | 'alert'
  | 'link-off'
  | 'clock'
  | 'preparing'
  | 'forward'
  | 'ban'
  | 'shield'
  | 'smartphone';

type CeremonyStatusTone = 'success' | 'warning' | 'destructive' | 'brand' | 'muted';

const CEREMONY_STATUS_TONE_CLASSES: Record<CeremonyStatusTone, string> = {
  success: 'border-success/30 bg-success/10 text-success',
  warning: 'border-warning/30 bg-warning/10 text-warning',
  destructive: 'border-destructive/30 bg-destructive/10 text-destructive',
  brand: 'border-primary/30 bg-primary/10 text-primary',
  muted: 'border-border bg-muted/60 text-muted-foreground',
};

function CeremonyStatusIcon({
  kind,
  tone,
}: {
  kind: CeremonyStatusIconKind;
  tone: CeremonyStatusTone;
}) {
  return (
    <div
      className={cn(
        'mx-auto mb-2 flex size-12 items-center justify-center rounded-full border',
        CEREMONY_STATUS_TONE_CLASSES[tone],
      )}
    >
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.75}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        className="size-6"
      >
        {kind === 'check' ? (
          <>
            <circle cx="12" cy="12" r="9" />
            <path d="m8.5 12.5 2.5 2.5 4.5-5" />
          </>
        ) : kind === 'x' ? (
          <>
            <circle cx="12" cy="12" r="9" />
            <path d="m15 9-6 6" />
            <path d="m9 9 6 6" />
          </>
        ) : kind === 'alert' ? (
          <>
            <circle cx="12" cy="12" r="9" />
            <path d="M12 8v4" />
            <path d="M12 16h.01" />
          </>
        ) : kind === 'link-off' ? (
          <>
            <path d="M9 17H7A5 5 0 0 1 7 7h2" />
            <path d="M15 7h2a5 5 0 0 1 4 8" />
            <path d="m3 3 18 18" />
          </>
        ) : kind === 'clock' ? (
          <>
            <circle cx="12" cy="12" r="9" />
            <path d="M12 7v5l3 2" />
          </>
        ) : kind === 'preparing' ? (
          <>
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <path d="M14 2v6h6" />
            <path d="M9 14h6" />
            <path d="M9 18h4" />
          </>
        ) : kind === 'forward' ? (
          <>
            <polyline points="15 17 20 12 15 7" />
            <path d="M4 18v-2a4 4 0 0 1 4-4h12" />
          </>
        ) : kind === 'ban' ? (
          <>
            <circle cx="12" cy="12" r="9" />
            <path d="m5.6 5.6 12.8 12.8" />
          </>
        ) : kind === 'shield' ? (
          <>
            <path d="M12 3 5 6v6c0 5 3.5 7.5 7 9 3.5-1.5 7-4 7-9V6l-7-3z" />
            <path d="M12 11v3" />
            <path d="M12 8h.01" />
          </>
        ) : (
          <>
            <rect x="6" y="2" width="12" height="20" rx="2" />
            <path d="M12 18h.01" />
          </>
        )}
      </svg>
    </div>
  );
}

export function SignInPersonHandoffCard({
  title,
  outcome,
  signerRole,
}: {
  title: string;
  outcome: 'completed' | 'declined';
  signerRole?: SignSignerRole | undefined;
}) {
  const t = useTranslations('sign.ceremony');
  const isApprover = signerRole === 'approver';
  const heading =
    outcome === 'declined'
      ? t(isApprover ? 'approverDeclinedTitle' : 'declinedTitle')
      : t(isApprover ? 'inPersonApproverCompletedTitle' : 'inPersonCompletedTitle');

  return (
    <Card className="mx-auto max-w-lg border-primary/40 text-center" data-testid="sign-ceremony-in-person-handoff">
      <CardHeader className="space-y-2 pt-6">
        <CeremonyStatusIcon
          kind={outcome === 'declined' ? 'x' : 'check'}
          tone={outcome === 'declined' ? 'destructive' : 'success'}
        />
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Badge variant="brand" data-testid="ceremony-in-person-badge">
            {t('inPersonBadge')}
          </Badge>
        </div>
        <CardTitle className="text-lg">{heading}</CardTitle>
        <CardDescription className="font-medium text-foreground">{title}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2 pb-6 text-sm text-muted-foreground">
        <p>{t('inPersonHandoffHint')}</p>
      </CardContent>
    </Card>
  );
}

export function SignCeremonyQrEndedCard({ title }: { title: string }) {
  const tQr = useTranslations('sign.qrHandoff');
  return (
    <Card className="mx-auto max-w-lg text-center" data-testid="sign-ceremony-qr-ended">
      <CardHeader className="pt-6">
        <CeremonyStatusIcon kind="smartphone" tone="brand" />
        <CardTitle className="text-lg">{tQr('qrEndedTitle')}</CardTitle>
        <CardDescription className="font-medium text-foreground">{title}</CardDescription>
      </CardHeader>
      <CardContent className="pb-6 text-sm text-muted-foreground">
        <p>{tQr('qrEndedHint')}</p>
      </CardContent>
    </Card>
  );
}

// A page-level load error as a message key (and the failed request's error, if any), translated at render (#8406).
interface CeremonyViewError {
  key: 'invalidTitle' | 'invalidHint';
  cause?: unknown;
}

export function SignCeremonyPage() {
  const t = useTranslations('sign.ceremony');
  const tDraft = useTranslations('sign.ceremonyDraft');
  const tSessionDraft = useTranslations('sign.ceremony.draftResume');
  const tQr = useTranslations('sign.qrHandoff');
  const tComments = useTranslations('sign.comments');

  const [inPersonMode, setInPersonMode] = useState<boolean>(() => {
    const inPerson = hasInPersonQueryFlag();
    if (inPerson) markInPersonCeremonyIsolated();
    return inPerson;
  });
  const inPersonModeRef = useRef(inPersonMode);
  inPersonModeRef.current = inPersonMode;
  const [token, setToken] = useState<string | null>(() => {
    const hadHash = typeof window !== 'undefined' && Boolean(window.location.hash);
    const fromHash = readSignTokenFromHash();
    if (hadHash) {
      scrubSignTokenHash();
      clearDirectHandoffReceiptMeta();
    }
    if (fromHash) {
      rememberSignToken(fromHash);
      return fromHash;
    }
    if (hadHash) {
      forgetSignToken();
      return null;
    }
    return pendingSignToken();
  });

  const [tokenEpoch, setTokenEpoch] = useState(0);
  const [viewState, setViewState] = useState<PublicSignViewState | null>(null);
  const [loadingView, setLoadingView] = useState(false);
  // Kept as a message key (plus the failed request's error) and translated at render, so it follows the language switch.
  const [viewError, setViewError] = useState<CeremonyViewError | null>(null);
  const [activeDocKey, setActiveDocKey] = useState('doc-1');
  const pdfCacheRef = useRef<Map<string, Uint8Array>>(new Map());
  const pdfLoadGenRef = useRef(0);
  const [pdfBytes, setPdfBytes] = useState<Uint8Array | null>(null);
  const [loadingPdf, setLoadingPdf] = useState(false);
  // True when the PDF failed to load; shown as t('invalidHint') at render so it follows the language switch.
  const [pdfError, setPdfError] = useState(false);
  const [pdfRendered, setPdfRendered] = useState(false);
  const [viewerRenderError, setViewerRenderError] = useState<string | null>(null);
  const [mobileFormActiveForDwell, setMobileFormActiveForDwell] = useState(false);
  // Translated on every render, so a language switch (#8406) re-renders these errors in the new language; loadView
  // therefore needs no translator and never re-runs on a switch.
  const viewErrorText = viewError
    ? viewError.cause !== undefined
      ? publicErrorMessage(viewError.cause, t(viewError.key))
      : t(viewError.key)
    : null;
  const pdfErrorText = pdfError ? t('invalidHint') : null;

  const [otpCode, setOtpCode] = useState('');
  const [otpSent, setOtpSent] = useState(false);
  const [otpSending, setOtpSending] = useState(false);
  const [otpVerifying, setOtpVerifying] = useState(false);
  const [otpError, setOtpError] = useState<string | null>(null);

  const [passcodeInput, setPasscodeInput] = useState('');
  const [passcodeVerifying, setPasscodeVerifying] = useState(false);
  const [passcodeError, setPasscodeError] = useState<string | null>(null);
  const [passcodeLockedUntil, setPasscodeLockedUntil] = useState<string | null>(null);
  const [passcodeRemainingAttempts, setPasscodeRemainingAttempts] = useState<number | null>(null);

  const [pageNumber, setPageNumber] = useState(1);
  const [scale, setScale] = useState(0.95);
  const [answers, setAnswers] = useState<Record<string, CeremonyFieldAnswer>>({});
  const [uploadingFieldIds, setUploadingFieldIds] = useState<Record<string, boolean>>({});
  const [attachmentErrors, setAttachmentErrors] = useState<Record<string, string>>({});
  const [attachmentPreviews, setAttachmentPreviews] = useState<Record<string, string>>({});
  const attachmentPreviewsRef = useRef<Record<string, string>>({});
  useEffect(() => {
    return () => {
      for (const url of Object.values(attachmentPreviewsRef.current)) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          // Ignore revoke errors during unmount.
        }
      }
      attachmentPreviewsRef.current = {};
    };
  }, []);
  const [padFieldId, setPadFieldId] = useState<string | null>(null);
  const [consentChecked, setConsentChecked] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const [declineOpen, setDeclineOpen] = useState(false);
  const [declineReason, setDeclineReason] = useState('');
  const [declineError, setDeclineError] = useState<string | null>(null);
  const [declining, setDeclining] = useState(false);
  const [workspaceOrgSlug, setWorkspaceOrgSlug] = useState<string | null>(null);
  const [savedSignatures, setSavedSignatures] = useState<SignMemberSignatureItem[]>([]);
  const [savedStamps, setSavedStamps] = useState<SignOrgStampItem[]>([]);

  const [delegateOpen, setDelegateOpen] = useState(false);
  const [delegateName, setDelegateName] = useState('');
  const [delegateEmail, setDelegateEmail] = useState('');
  const [delegateReason, setDelegateReason] = useState('');
  const [delegateError, setDelegateError] = useState<string | null>(null);
  const [delegating, setDelegating] = useState(false);
  const [qrOpen, setQrOpen] = useState(false);
  const [qrPollTimedOut, setQrPollTimedOut] = useState(false);
  // Set when the QR handoff ended on another device. The document title is kept as data and the fallback copy is
  // translated at render, so the ended card follows a language switch and the QR poll needs no translator (#8406).
  const [qrHandoffEnded, setQrHandoffEnded] = useState<{ title: string | null } | null>(null);
  const [preparingTimedOut, setPreparingTimedOut] = useState(false);
  const [preparingRetryCount, setPreparingRetryCount] = useState(0);
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [commentSubmitting, setCommentSubmitting] = useState(false);
  const [commentError, setCommentError] = useState<string | null>(null);
  const [activeFieldId, setActiveFieldId] = useState<string | null>(null);
  const [hasStartedGuided, setHasStartedGuided] = useState(false);
  const [pendingDraft, setPendingDraft] = useState<{
    record: CeremonyDraftRecord;
    restorableCount: number;
  } | null>(null);
  const [pendingSessionDraft, setPendingSessionDraft] = useState<CeremonySessionDraftRecord | null>(null);
  const [deviceDraftChecked, setDeviceDraftChecked] = useState(false);
  const [draftAutosaveArmed, setDraftAutosaveArmed] = useState(false);

  const draftAutosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionDraftAutosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fieldCardRefs = useRef<Record<string, HTMLElement | null>>({});
  const overlayFieldRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const qrButtonRef = useRef<HTMLButtonElement | null>(null);
  const commentsButtonRef = useRef<HTMLButtonElement | null>(null);
  const requestGenRef = useRef(0);
  const commentMutationGenRef = useRef(0);

  const resetCeremonyTransientState = useCallback(() => {
    requestGenRef.current += 1;
    commentMutationGenRef.current += 1;
    pdfLoadGenRef.current += 1;
    if (draftAutosaveTimerRef.current !== null) {
      clearTimeout(draftAutosaveTimerRef.current);
      draftAutosaveTimerRef.current = null;
    }
    if (sessionDraftAutosaveTimerRef.current !== null) {
      clearTimeout(sessionDraftAutosaveTimerRef.current);
      sessionDraftAutosaveTimerRef.current = null;
    }
    setPendingDraft(null);
    setPendingSessionDraft(null);
    setDeviceDraftChecked(false);
    setDraftAutosaveArmed(false);
    setQrOpen(false);
    setQrPollTimedOut(false);
    setQrHandoffEnded(null);
    setCommentsOpen(false);
    setCommentSubmitting(false);
    setCommentError(null);
    setActiveFieldId(null);
    setHasStartedGuided(false);
    setViewState(null);
    setLoadingView(false);
    setViewError(null);
    setPdfError(false);
    setPdfBytes(null);
    setLoadingPdf(false);
    setPdfRendered(false);
    setViewerRenderError(null);
    setAnswers({});
    setUploadingFieldIds({});
    setAttachmentErrors({});
    setPadFieldId(null);
    setConsentChecked(false);
    setOtpSent(false);
    setOtpCode('');
    setOtpError(null);
    setSubmitError(null);
    setSubmitting(false);
    setDeclineOpen(false);
    setDeclineReason('');
    setDeclineError(null);
    setDelegateOpen(false);
    setDelegateName('');
    setDelegateEmail('');
    setDelegateReason('');
    setDelegateError(null);
    setPageNumber(1);
    setWorkspaceOrgSlug(null);
    setSavedSignatures([]);
    setSavedStamps([]);
    setPreparingTimedOut(false);
    setPreparingRetryCount(0);
  }, []);

  useEffect(() => {
    return subscribeToHash(() => {
      const hadHash = typeof window !== 'undefined' && Boolean(window.location.hash);
      const next = readSignTokenFromHash();
      if (hadHash) {
        scrubSignTokenHash();
        clearDirectHandoffReceiptMeta();
      }
      if (next) {
        rememberSignToken(next);
        resetCeremonyTransientState();
        const nextInPerson = hasInPersonQueryFlag();
        if (nextInPerson) markInPersonCeremonyIsolated();
        inPersonModeRef.current = nextInPerson;
        setInPersonMode(nextInPerson);
        setToken(next);
        setTokenEpoch((n) => n + 1);
      } else if (hadHash) {
        forgetSignToken();
        resetCeremonyTransientState();
        const nextInPerson = hasInPersonQueryFlag();
        if (nextInPerson) markInPersonCeremonyIsolated();
        inPersonModeRef.current = nextInPerson;
        setInPersonMode(nextInPerson);
        setToken(null);
      }
    });
  }, [resetCeremonyTransientState]);

  const loadView = useCallback(async (activeToken: string) => {
    const requestId = ++requestGenRef.current;
    setLoadingView(true);
    setSubmitting(false);
    setViewError(null);
    setPdfError(false);
    setPdfBytes(null);
    setPdfRendered(false);
    setViewerRenderError(null);
    setSubmitError(null);
    flushEngagementRef.current?.(true);
    try {
      const view = await publicSignApi.view(activeToken);
      if (requestGenRef.current !== requestId) return;
      if ('inPerson' in view && view.inPerson === true) {
        markInPersonCeremonyIsolated();
        inPersonModeRef.current = true;
        setInPersonMode(true);
        void clearCeremonyDraft(activeToken);
        clearCeremonySessionDraft(activeToken);
        setPendingDraft(null);
        setPendingSessionDraft(null);
        setDraftAutosaveArmed(false);
      }
      setViewState(view);
      if (isTerminalCeremonyViewState(view)) {
        void clearCeremonyDraft(activeToken);
        clearCeremonySessionDraft(activeToken);
        setPendingDraft(null);
        setPendingSessionDraft(null);
        setDraftAutosaveArmed(false);
      }
      const keepPortalToken =
        view.state === 'already_completed' &&
        !(view.inPerson === true) &&
        Boolean(
          view.deposit ||
            (view.installments && view.installments.length > 0) ||
            view.hasSealedPdf ||
            view.hasCertificate,
        );
      if (
        (view.state === 'already_completed' && !keepPortalToken) ||
        view.state === 'declined' ||
        view.state === 'delegated' ||
        view.state === 'voided' ||
        view.state === 'expired'
      ) {
        forgetSignToken();
      }
      if (view.state === 'ready') {
        const firstDoc = view.documents?.[0] ?? null;
        const firstDocKey = firstDoc?.id ?? 'doc-1';
        setActiveDocKey(firstDocKey);
        setPageNumber(1);
        pdfCacheRef.current.clear();
        const pdfGen = (pdfLoadGenRef.current += 1);
        const todayStr = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Ho_Chi_Minh',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(new Date());
        setAnswers((prev) => {
          const next = { ...prev };
          for (const field of view.fields) {
            if (field.fieldType === 'date' && !next[field.id]?.valueText) {
              next[field.id] = { ...next[field.id], valueText: field.valueText || todayStr };
            } else if (
              (field.fieldType === 'text' ||
                field.fieldType === 'number' ||
                field.fieldType === 'dropdown' ||
                field.fieldType === 'radio') &&
              field.valueText &&
              !next[field.id]?.valueText
            ) {
              next[field.id] = { ...next[field.id], valueText: field.valueText };
            } else if (
              field.fieldType === 'checkbox' &&
              typeof field.valueChecked === 'boolean' &&
              next[field.id]?.valueChecked === undefined
            ) {
              next[field.id] = { ...next[field.id], valueChecked: field.valueChecked };
            } else if (field.fieldType === 'attachment' && field.attachment && !next[field.id]?.attachment) {
              next[field.id] = { ...next[field.id], attachment: field.attachment };
            }
          }
          return next;
        });
        const draftAllowedForView = isCeremonyDraftAllowed({
          isInPerson: Boolean(inPersonModeRef.current || view.inPerson),
          inPersonMode: inPersonModeRef.current,
          isApproverCeremony: isApproverCeremonyMode(view),
          inPersonIsolated: isInPersonCeremonyIsolated(),
        });
        const sessionDraftAllowedForView = isCeremonySessionDraftAllowed({
          isInPerson: Boolean(inPersonModeRef.current || view.inPerson),
          inPersonMode: inPersonModeRef.current,
          isApproverCeremony: isApproverCeremonyMode(view),
          inPersonIsolated: isInPersonCeremonyIsolated(),
        });
        if (sessionDraftAllowedForView) {
          const sessionRecord = loadCeremonySessionDraft(activeToken, {
            isInPerson: Boolean(view.inPerson),
            inPersonMode: inPersonModeRef.current,
            isApproverCeremony: isApproverCeremonyMode(view),
          });
          setPendingSessionDraft(sessionRecord);
        } else {
          setPendingSessionDraft(null);
        }
        if (draftAllowedForView) {
          setDeviceDraftChecked(false);
          void loadCeremonyDraft(activeToken, {
            isInPerson: Boolean(view.inPerson),
            inPersonMode: inPersonModeRef.current,
            isApproverCeremony: isApproverCeremonyMode(view),
          })
            .then((record) => {
              if (requestGenRef.current !== requestId) return;
              if (!record) {
                setPendingDraft(null);
                return;
              }
              const preview = filterRestorableDraftAnswers(record, view.fields);
              if (preview.restoredFieldCount > 0) {
                setPendingDraft({ record, restorableCount: preview.restoredFieldCount });
              } else {
                setPendingDraft(null);
              }
            })
            .finally(() => {
              if (requestGenRef.current === requestId) {
                setDeviceDraftChecked(true);
              }
            });
        } else {
          setPendingDraft(null);
          setDeviceDraftChecked(true);
          setDraftAutosaveArmed(false);
        }
        setLoadingPdf(true);
        try {
          const bytes = await publicSignApi.pdf(activeToken, firstDoc?.id ?? undefined);
          if (requestGenRef.current !== requestId || pdfLoadGenRef.current !== pdfGen) return;
          pdfCacheRef.current.set(firstDocKey, bytes);
          setPdfBytes(bytes);
        } catch (pdfErr) {
          if (requestGenRef.current !== requestId || pdfLoadGenRef.current !== pdfGen) return;
          if (isOtpRequiredError(pdfErr)) {
            setOtpSent(false);
            setOtpCode('');
            setViewState(
              buildOtpRequiredViewState({
                orgName: view.orgName,
                title: view.title,
                inPerson: Boolean(inPersonModeRef.current || hasInPersonQueryFlag() || view.inPerson),
                branding: view.branding,
              }),
            );
          } else {
            setPdfError(true);
          }
        } finally {
          if (requestGenRef.current === requestId && pdfLoadGenRef.current === pdfGen) {
            setLoadingPdf(false);
          }
        }
      }
    } catch (error) {
      if (requestGenRef.current !== requestId) return;
      if (error instanceof PublicSignError && error.status === 404) {
        forgetSignToken();
      }
      if (error instanceof PublicSignError && error.status !== 404) {
        setViewError({ key: 'invalidTitle' });
      } else {
        setViewError({ key: 'invalidHint' });
      }
      setViewState(null);
    } finally {
      if (requestGenRef.current === requestId) {
        setLoadingView(false);
      }
    }
  }, []);

  useEffect(() => {
    const embedCtx = resolveClientSignEmbedContext();
    if (embedCtx.mode === 'invalid_embed') {
      forgetSignToken();
      setViewError({ key: 'invalidHint' });
      setViewState(null);
      setLoadingView(false);
      return;
    }
    if (!token) return;
    void loadView(token);
  }, [token, tokenEpoch, loadView]);

  // Emit narrow non-PII lifecycle events to the parent window ONLY when running inside ?embed=1&org=<slug> iframe mode (#9930, #10561).
  const lastEmbedEventRef = useRef<string | null>(null);
  useEffect(() => {
    if (typeof window === 'undefined' || window.parent === window) return;
    const embedCtx = resolveClientSignEmbedContext();
    if (embedCtx.mode !== 'embed') return;

    let payload: { type: 'ludy:sign:ready' | 'ludy:sign:signed' | 'ludy:sign:declined' | 'ludy:sign:error'; status: string } | null =
      null;
    if (viewError !== null) {
      payload = { type: 'ludy:sign:error', status: viewError.key };
    } else if (viewState?.state === 'ready') {
      payload = { type: 'ludy:sign:ready', status: 'ready' };
    } else if (viewState?.state === 'already_completed') {
      payload = { type: 'ludy:sign:signed', status: 'signed' };
    } else if (viewState?.state === 'declined') {
      payload = { type: 'ludy:sign:declined', status: 'declined' };
    } else if (viewState?.state === 'expired' || viewState?.state === 'voided') {
      payload = { type: 'ludy:sign:error', status: viewState.state };
    }
    if (!payload) return;
    const key = `${payload.type}:${payload.status}`;
    if (lastEmbedEventRef.current === key) return;
    lastEmbedEventRef.current = key;
    try {
      window.parent.postMessage(payload, '*');
    } catch {
      // Ignore cross-origin postMessage restrictions.
    }
  }, [viewState?.state, viewError]);

  useEffect(() => {
    if (!token || viewState?.state !== 'preparing') {
      setPreparingTimedOut(false);
      return;
    }
    let cancelled = false;
    let attempts = 0;
    const maxAttempts = 24;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const pollOnce = async () => {
      if (cancelled) return;
      attempts += 1;
      try {
        const next = await publicSignApi.view(token);
        if (cancelled) return;
        if (next.state !== 'preparing') {
          void loadView(token);
          return;
        }
      } catch (err) {
        if (cancelled) return;
        if (!(err instanceof PublicSignError && err.status === 429)) {
          void loadView(token);
          return;
        }
      }
      if (attempts >= maxAttempts) {
        if (!cancelled) setPreparingTimedOut(true);
        return;
      }
      timerId = setTimeout(() => void pollOnce(), 2500);
    };
    timerId = setTimeout(() => void pollOnce(), 2500);
    return () => {
      cancelled = true;
      if (timerId !== null) clearTimeout(timerId);
    };
  }, [token, viewState?.state, preparingRetryCount, loadView]);

  const profileSyncRef = useRef<ReturnType<typeof bindCeremonyWorkspaceProfileSync> | null>(null);
  const readyOrgName = viewState?.state === 'ready' ? viewState.orgName : null;
  const isInPersonReady = Boolean(inPersonMode || (viewState?.state === 'ready' && viewState.inPerson));

  useEffect(() => {
    // Create, subscribe, and dispose inside useEffect so SSR never leaks module listeners and React <StrictMode> remounts cleanly.
    const syncer = bindCeremonyWorkspaceProfileSync({
      onState: (next) => {
        setWorkspaceOrgSlug(next.workspaceOrgSlug);
        setSavedSignatures(next.savedSignatures);
        setSavedStamps(next.savedStamps);
      },
    });
    profileSyncRef.current = syncer;
    // Never load or offer the host's personal saved signatures or workspace stamps during an in-person ceremony (#3820).
    const stopSync = syncer.sync({ readyOrgName, isInPersonReady });
    return () => {
      stopSync();
      syncer.dispose();
      if (profileSyncRef.current === syncer) {
        profileSyncRef.current = null;
      }
    };
  }, [readyOrgName, isInPersonReady, tokenEpoch]);

  const handlePdfRenderStatus = useCallback((status: { rendered: boolean; error: string | null }) => {
    setPdfRendered(status.rendered);
    setViewerRenderError(status.error);
  }, []);

  const flushEngagementRef = useRef<((useBeacon: boolean) => void) | null>(null);

  // Privacy-preserving per-page dwell tracking (#11285): fires only when the ceremony is unlocked & ready,
  // flushes on page change, tab hide (visibilitychange/pagehide), periodic 30s heartbeat, before submit/decline, and unmount.
  useEffect(() => {
    if (!token || inPersonMode || viewState?.state !== 'ready' || !pdfRendered || mobileFormActiveForDwell || pageNumber < 1) {
      flushEngagementRef.current = null;
      return;
    }
    const activeToken = token;
    const activePage = pageNumber;
    let startedAt = document.visibilityState === 'hidden' ? 0 : Date.now();
    let lastFlushAt = 0;

    const flush = (useBeacon: boolean) => {
      if (startedAt <= 0) return;
      const now = Date.now();
      const dwellMs = now - startedAt;
      startedAt = document.visibilityState === 'hidden' ? 0 : now;
      if (dwellMs < 100) return;
      if (!useBeacon && now - lastFlushAt < 1000) return;
      lastFlushAt = now;
      publicSignApi.recordEngagement({
        token: activeToken,
        pageNumber: activePage,
        dwellMs,
        beacon: useBeacon,
      });
    };

    flushEngagementRef.current = flush;

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flush(true);
      } else if (startedAt === 0) {
        startedAt = Date.now();
      }
    };

    const onPageHide = () => {
      flush(true);
    };

    const heartbeatId = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') {
        flush(false);
      }
    }, 30_000);

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', onPageHide);

    return () => {
      if (flushEngagementRef.current === flush) {
        flushEngagementRef.current = null;
      }
      window.clearInterval(heartbeatId);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', onPageHide);
      flush(true);
    };
  }, [token, inPersonMode, viewState?.state, pdfRendered, mobileFormActiveForDwell, pageNumber]);

  const readyFields = useMemo(() => (viewState?.state === 'ready' ? viewState.fields : []), [viewState]);
  const readyDocs = useMemo(
    () => (viewState?.state === 'ready' ? (viewState.documents ?? []) : []),
    [viewState],
  );
  const readyDoc1Id = readyDocs[0]?.id ?? null;
  const readyDependencyValues = viewState?.state === 'ready' ? viewState.dependencyValues : undefined;
  const readyLogicEval = useMemo(
    () => evaluateCeremonyFieldLogic(readyFields, answers, readyDependencyValues),
    [readyFields, answers, readyDependencyValues],
  );
  const visibleReadyFields = useMemo(
    () => readyFields.filter((field) => readyLogicEval.visibleByFieldId[field.id] !== false),
    [readyFields, readyLogicEval],
  );
  const hasVisibleFormulaErrors = useMemo(
    () => visibleReadyFields.some((field) => Boolean(readyLogicEval.formulaErrors[field.id])),
    [visibleReadyFields, readyLogicEval],
  );
  const isApproverCeremony = useMemo(
    () => (viewState?.state === 'ready' ? isApproverCeremonyMode(viewState) : false),
    [viewState],
  );
  const isInPersonForDraft = Boolean(inPersonMode || (viewState && 'inPerson' in viewState && viewState.inPerson));
  const draftAllowed =
    Boolean(token) &&
    viewState?.state === 'ready' &&
    isCeremonyDraftAllowed({
      isInPerson: isInPersonForDraft,
      inPersonMode,
      isApproverCeremony,
    });

  useEffect(() => {
    if (!token) return;
    if (isInPersonForDraft || (viewState && isTerminalCeremonyViewState(viewState))) {
      if (draftAutosaveTimerRef.current !== null) {
        clearTimeout(draftAutosaveTimerRef.current);
        draftAutosaveTimerRef.current = null;
      }
      if (sessionDraftAutosaveTimerRef.current !== null) {
        clearTimeout(sessionDraftAutosaveTimerRef.current);
        sessionDraftAutosaveTimerRef.current = null;
      }
      setPendingDraft(null);
      setPendingSessionDraft(null);
      setDraftAutosaveArmed(false);
      void clearCeremonyDraft(token);
      clearCeremonySessionDraft(token);
    }
  }, [token, isInPersonForDraft, viewState]);

  const activeDraftResumePlan = useMemo(() => {
    if (!draftAllowed || !deviceDraftChecked || viewState?.state !== 'ready') return null;
    return resolveCeremonyDraftResumePlan({
      sessionDraft: pendingSessionDraft,
      deviceDraft: pendingDraft?.record ?? null,
      viewFields: viewState.fields,
    });
  }, [draftAllowed, deviceDraftChecked, pendingSessionDraft, pendingDraft, viewState]);

  useEffect(() => {
    if (draftAutosaveTimerRef.current !== null) {
      clearTimeout(draftAutosaveTimerRef.current);
      draftAutosaveTimerRef.current = null;
    }
    if (
      !draftAllowed ||
      !deviceDraftChecked ||
      !draftAutosaveArmed ||
      activeDraftResumePlan !== null ||
      !token ||
      viewState?.state !== 'ready'
    ) {
      return;
    }
    const activeToken = token;
    const fieldsSnapshot = viewState.fields;
    draftAutosaveTimerRef.current = setTimeout(() => {
      draftAutosaveTimerRef.current = null;
      void saveCeremonyDraft(activeToken, answers, {
        fields: fieldsSnapshot,
        isInPerson: isInPersonForDraft,
        inPersonMode,
        isApproverCeremony,
      });
    }, SIGN_CEREMONY_DRAFT_DEBOUNCE_MS);
    return () => {
      if (draftAutosaveTimerRef.current !== null) {
        clearTimeout(draftAutosaveTimerRef.current);
        draftAutosaveTimerRef.current = null;
      }
    };
  }, [
    draftAllowed,
    deviceDraftChecked,
    draftAutosaveArmed,
    activeDraftResumePlan,
    token,
    viewState,
    answers,
    isInPersonForDraft,
    inPersonMode,
    isApproverCeremony,
  ]);

  useEffect(() => {
    if (sessionDraftAutosaveTimerRef.current !== null) {
      clearTimeout(sessionDraftAutosaveTimerRef.current);
      sessionDraftAutosaveTimerRef.current = null;
    }
    if (
      !draftAllowed ||
      !deviceDraftChecked ||
      !draftAutosaveArmed ||
      activeDraftResumePlan !== null ||
      !token ||
      viewState?.state !== 'ready'
    ) {
      return;
    }
    const activeToken = token;
    const fieldsSnapshot = viewState.fields;
    const persistNow = () => {
      saveCeremonySessionDraft(activeToken, answers, {
        fields: fieldsSnapshot,
        isInPerson: isInPersonForDraft,
        inPersonMode,
        isApproverCeremony,
      });
    };
    sessionDraftAutosaveTimerRef.current = setTimeout(() => {
      sessionDraftAutosaveTimerRef.current = null;
      persistNow();
    }, CEREMONY_SESSION_DRAFT_DEBOUNCE_MS);
    const handlePageHide = () => {
      persistNow();
    };
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('pagehide', handlePageHide);
    }
    return () => {
      if (sessionDraftAutosaveTimerRef.current !== null) {
        clearTimeout(sessionDraftAutosaveTimerRef.current);
        sessionDraftAutosaveTimerRef.current = null;
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('pagehide', handlePageHide);
      }
    };
  }, [
    draftAllowed,
    deviceDraftChecked,
    draftAutosaveArmed,
    activeDraftResumePlan,
    token,
    viewState,
    answers,
    isInPersonForDraft,
    inPersonMode,
    isApproverCeremony,
  ]);

  const handleRestoreSessionDraft = useCallback(() => {
    if (!activeDraftResumePlan || activeDraftResumePlan.source !== 'session' || viewState?.state !== 'ready') return;
    setAnswers((prev) => activeDraftResumePlan.apply(prev).answers);
    setPendingSessionDraft(null);
    setPendingDraft(null);
    setDraftAutosaveArmed(true);
    setSubmitError(null);
    toast(tSessionDraft('restoredToast', { count: String(activeDraftResumePlan.restorableCount) }));
  }, [activeDraftResumePlan, viewState, tSessionDraft]);

  const handleDiscardSessionDraft = useCallback(() => {
    if (token) {
      clearCeremonySessionDraft(token);
    }
    setPendingSessionDraft(null);
    setDraftAutosaveArmed(false);
    toast(tSessionDraft('discardedToast'));
  }, [token, tSessionDraft]);

  const handleRestoreDraft = useCallback(() => {
    if (!activeDraftResumePlan || activeDraftResumePlan.source !== 'device' || viewState?.state !== 'ready') return;
    setAnswers((prev) => activeDraftResumePlan.apply(prev).answers);
    setPendingDraft(null);
    setPendingSessionDraft(null);
    setDraftAutosaveArmed(true);
    setSubmitError(null);
    toast(tDraft('restoredToast', { count: String(activeDraftResumePlan.restorableCount) }));
  }, [activeDraftResumePlan, viewState, tDraft]);

  const handleDiscardDraft = useCallback(() => {
    if (token) {
      void clearCeremonyDraft(token);
      clearCeremonySessionDraft(token);
    }
    setPendingDraft(null);
    setPendingSessionDraft(null);
    setDraftAutosaveArmed(false);
    toast(tDraft('discardedToast'));
  }, [token, tDraft]);
  const incompleteRequired = useMemo(
    () =>
      orderSignFieldsByPosition(
        visibleReadyFields.filter((field) => !isFieldComplete(field, answers[field.id], readyLogicEval)),
        { documents: readyDocs, doc1Id: readyDoc1Id },
      ),
    [visibleReadyFields, answers, readyLogicEval, readyDocs, readyDoc1Id],
  );
  const anyAttachmentUploading = useMemo(
    () => Object.values(uploadingFieldIds).some(Boolean),
    [uploadingFieldIds],
  );
  const canSubmit =
    !anyAttachmentUploading &&
    !hasVisibleFormulaErrors &&
    canSubmitCeremony({
      viewReady: viewState?.state === 'ready',
      incompleteRequiredCount: incompleteRequired.length,
      consentChecked,
      pdfBytes,
      loadingPdf,
      pdfError: pdfErrorText,
      viewerRenderError,
      pdfRendered,
    });

  const handleUploadAttachment = async (fieldId: string, rawFile: File) => {
    if (!token || viewState?.state !== 'ready') return;
    if (rawFile.size === 0) {
      setAttachmentErrors((prev) => ({ ...prev, [fieldId]: t('attachmentEmptyError') }));
      return;
    }
    setUploadingFieldIds((prev) => ({ ...prev, [fieldId]: true }));
    setAttachmentErrors((prev) => {
      if (!(fieldId in prev)) return prev;
      const copy = { ...prev };
      delete copy[fieldId];
      return copy;
    });
    setSubmitError(null);
    flushEngagementRef.current?.(true);
    try {
      const file = await prepareSignCaptureFile(rawFile);
      if (file.size > SIGN_ATTACHMENT_MAX_BYTES) {
        setAttachmentErrors((prev) => ({ ...prev, [fieldId]: t('attachmentTooLargeError') }));
        return;
      }
      const uploaded = await publicSignApi.uploadAttachment({ token, fieldId, file });
      const isImage = file.type === 'image/jpeg' || file.type === 'image/png';
      const prevPreview = attachmentPreviewsRef.current[fieldId];
      if (isImage && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        let nextPreview: string | null = null;
        try {
          nextPreview = URL.createObjectURL(file);
        } catch {
          nextPreview = null;
        }
        if (nextPreview) {
          if (prevPreview) {
            try {
              URL.revokeObjectURL(prevPreview);
            } catch {
              // Ignore revoke errors.
            }
          }
          attachmentPreviewsRef.current[fieldId] = nextPreview;
          setAttachmentPreviews((prev) => ({ ...prev, [fieldId]: nextPreview }));
        }
      } else if (prevPreview) {
        try {
          URL.revokeObjectURL(prevPreview);
        } catch {
          // Ignore revoke errors.
        }
        delete attachmentPreviewsRef.current[fieldId];
        setAttachmentPreviews((prev) => {
          if (!(fieldId in prev)) return prev;
          const copy = { ...prev };
          delete copy[fieldId];
          return copy;
        });
      }
      setAnswers((prev) => ({
        ...prev,
        [fieldId]: {
          ...prev[fieldId],
          attachment: uploaded,
        },
      }));
      const nextRemaining = incompleteRequired.find((f) => f.id !== fieldId);
      setActiveFieldId(nextRemaining?.id ?? null);
      toast(t('attachmentUploadedToast'));
    } catch (error) {
      if (isOtpRequiredError(error)) {
        setOtpSent(false);
        setOtpCode('');
        setOtpError(publicErrorMessage(error, t('otpInvalid')));
        setPdfBytes(null);
        setViewState(
          buildOtpRequiredViewState({
            orgName: viewState.orgName,
            title: viewState.title,
            inPerson: Boolean(inPersonMode || viewState.inPerson),
            branding: viewState.branding,
          }),
        );
        toast(t('otpInvalid'), 'error');
      } else {
        const msg =
          error instanceof PublicSignError && error.status === 413
            ? t('attachmentTooLargeError')
            : error instanceof PublicSignError && error.status === 415
              ? t('attachmentInvalidTypeError')
              : publicErrorMessage(error, t('attachmentUploadFailed'));
        setAttachmentErrors((prev) => ({ ...prev, [fieldId]: msg }));
        toast(msg, 'error');
      }
    } finally {
      setUploadingFieldIds((prev) => ({ ...prev, [fieldId]: false }));
    }
  };

  const otpRequestInFlightRef = useRef(false);
  const otpVerifyInFlightRef = useRef(false);
  const passcodeVerifyInFlightRef = useRef(false);
  const submitInFlightRef = useRef(false);
  const declineInFlightRef = useRef(false);

  const handleRequestOtp = async (channel: 'email' | 'sms' | 'zns' = 'email') => {
    if (!token || otpRequestInFlightRef.current) return;
    otpRequestInFlightRef.current = true;
    setOtpSending(true);
    setOtpError(null);
    try {
      await publicSignApi.requestOtp(token, channel);
      setOtpSent(true);
      toast(channel === 'zns' ? t('otpSentZnsToast') : channel === 'sms' ? t('otpSentSmsToast') : t('otpSentToast'));
    } catch (error) {
      setOtpError(publicErrorMessage(error, t('otpRequestFailed')));
    } finally {
      otpRequestInFlightRef.current = false;
      setOtpSending(false);
    }
  };

  const handleVerifyOtp = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!token || otpVerifyInFlightRef.current) return;
    otpVerifyInFlightRef.current = true;
    setOtpVerifying(true);
    setOtpError(null);
    try {
      const res = await publicSignApi.verifyOtp(token, otpCode.trim());
      if (!res.ok) {
        setOtpError(t('otpInvalid'));
        return;
      }
      await loadView(token);
    } catch {
      setOtpError(t('otpInvalid'));
    } finally {
      otpVerifyInFlightRef.current = false;
      setOtpVerifying(false);
    }
  };

  const handleVerifyPasscode = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!token || passcodeVerifyInFlightRef.current) return;
    const trimmed = passcodeInput.trim();
    if (trimmed.length < 4 || trimmed.length > 12) return;
    passcodeVerifyInFlightRef.current = true;
    setPasscodeVerifying(true);
    setPasscodeError(null);
    try {
      const res = await publicSignApi.verifyPasscode(token, trimmed);
      if (res.verified) {
        setPasscodeInput('');
        setPasscodeError(null);
        setPasscodeLockedUntil(null);
        setPasscodeRemainingAttempts(null);
        await loadView(token);
        return;
      }
      if (res.locked) {
        setPasscodeLockedUntil(res.lockedUntil);
        setPasscodeRemainingAttempts(0);
        setPasscodeError(t('passcodeLocked'));
        return;
      }
      if (typeof res.remainingAttempts === 'number' && Number.isFinite(res.remainingAttempts) && res.remainingAttempts > 0) {
        setPasscodeRemainingAttempts(res.remainingAttempts);
        setPasscodeError(t('passcodeWrong', { remaining: String(res.remainingAttempts) }));
      } else {
        setPasscodeRemainingAttempts(null);
        setPasscodeError(t('passcodeWrongFallback'));
      }
    } catch {
      setPasscodeError(t('passcodeError'));
    } finally {
      passcodeVerifyInFlightRef.current = false;
      setPasscodeVerifying(false);
    }
  };

  const handleSelectDocument = useCallback(
    async (docKey: string, nextPage = 1) => {
      if (!token || viewState?.state !== 'ready') return;
      const targetDoc = readyDocs.find((d) => (d.id ?? 'doc-1') === docKey) ?? null;
      await runCeremonyDocumentSelect({
        docKey,
        nextPage,
        currentPageNumber: pageNumber,
        pdfBytes,
        cachedPdfBytes: pdfCacheRef.current.get(docKey),
        pdfRendered,
        bumpGen: () => (pdfLoadGenRef.current += 1),
        getGen: () => pdfLoadGenRef.current,
        setLoadingPdf,
        setActiveDocKey,
        setPageNumber,
        clearErrors: () => {
          setPdfError(false);
          setViewerRenderError(null);
        },
        setPdfRendered,
        setPdfBytes,
        fetchPdfBytes: () => publicSignApi.pdf(token, targetDoc?.id ?? undefined),
        onFetched: (bytes) => {
          pdfCacheRef.current.set(docKey, bytes);
        },
        onFetchError: (pdfErr) => {
          if (isOtpRequiredError(pdfErr)) {
            setOtpSent(false);
            setOtpCode('');
            setViewState(
              buildOtpRequiredViewState({
                orgName: viewState.orgName,
                title: viewState.title,
                inPerson: Boolean(inPersonMode || viewState.inPerson),
                branding: viewState.branding,
              }),
            );
          } else {
            setPdfError(true);
          }
        },
      });
    },
    [token, viewState, readyDocs, inPersonMode, pageNumber, pdfBytes, pdfRendered],
  );

  const handleJumpToNext = () => {
    setHasStartedGuided(true);
  };

  const handleSubmit = async () => {
    if (!token || viewState?.state !== 'ready' || incompleteRequired.length > 0 || !consentChecked || submitInFlightRef.current) return;
    if (!canSubmit) {
      setSubmitError(t(isApproverCeremony ? 'approverPdfRequired' : 'pdfRequiredToSign'));
      return;
    }
    submitInFlightRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    flushEngagementRef.current?.(true);
    try {
      await submitCeremonyWithGenerationGuard({
        getGeneration: () => requestGenRef.current,
        runSubmit: () =>
          publicSignApi.submit(
            buildSignSubmitPayload({
              token,
              fields: viewState.fields,
              answers,
              dependencyValues: viewState.dependencyValues,
            }),
          ),
        onSuccess: (submitRes) => {
          const wasInPerson = Boolean(inPersonMode || viewState.inPerson || submitRes.inPerson);
          if (wasInPerson) {
            setInPersonMode(true);
          }
          const hasInstallments = Boolean(viewState.installments && viewState.installments.length > 0);
          const keepPortalToken = !wasInPerson && Boolean(submitRes.deposit || hasInstallments);
          if (!keepPortalToken) {
            forgetSignToken();
          }
          void clearCeremonyDraft(token);
          clearCeremonySessionDraft(token);
          setPendingDraft(null);
          setPendingSessionDraft(null);
          setDraftAutosaveArmed(false);
          toast(t(isApproverCeremony ? 'approverSubmitSuccessToast' : 'submitSuccessToast'));
          const nextEnvelopeStatus =
            submitRes.completed || submitRes.envelopeStatus === 'completed'
              ? 'completed'
              : submitRes.envelopeStatus || 'in_progress';
          const directMeta = consumeDirectHandoffReceiptMeta();
          const serverHasCountersigner =
            submitRes.hasCountersigner !== undefined
              ? submitRes.hasCountersigner
              : viewState.hasCountersigner;
          const resolvedHasCountersigner =
            nextEnvelopeStatus !== 'completed' &&
            (serverHasCountersigner !== undefined
              ? serverHasCountersigner
              : Boolean(directMeta?.hasCountersigner));
          const resolvedCountersignerRoleLabel = resolvedHasCountersigner
            ? submitRes.hasCountersigner !== undefined
              ? (submitRes.countersignerRoleLabel ?? null)
              : viewState.hasCountersigner !== undefined
                ? (viewState.countersignerRoleLabel ?? null)
                : (directMeta?.countersignerRoleLabel ?? null)
            : null;
          setViewState({
            state: 'already_completed',
            ...(viewState.orgName ? { orgName: viewState.orgName } : {}),
            ...(viewState.branding !== undefined ? { branding: viewState.branding } : {}),
            title: viewState.title,
            status: nextEnvelopeStatus,
            signerRole: isApproverCeremony ? 'approver' : 'signer',
            ...(viewState.signerName ? { signerName: viewState.signerName } : {}),
            ...(viewState.roleLabel ? { roleLabel: viewState.roleLabel } : {}),
            signedAt: submitRes.signedAt,
            ...(nextEnvelopeStatus === 'completed' ? { completedAt: submitRes.signedAt } : {}),
            ...(resolvedHasCountersigner
              ? {
                  hasCountersigner: true,
                  countersignerRoleLabel: resolvedCountersignerRoleLabel,
                }
              : {}),
            ...(wasInPerson ? { inPerson: true } : {}),
            ...(!wasInPerson && viewState.sellerContact ? { sellerContact: viewState.sellerContact } : {}),
            ...(keepPortalToken && submitRes.deposit ? { deposit: submitRes.deposit } : {}),
            ...(hasInstallments && viewState.installments ? { installments: viewState.installments } : {}),
            ...(hasInstallments && viewState.installmentBank ? { installmentBank: viewState.installmentBank } : {}),
          });
          setPdfBytes(null);
        },
        onError: (error) => {
          if (isOtpRequiredError(error)) {
            setOtpSent(false);
            setOtpCode('');
            setOtpError(publicErrorMessage(error, t('otpInvalid')));
            setPdfBytes(null);
            setViewState(
              buildOtpRequiredViewState({
                orgName: viewState.orgName,
                title: viewState.title,
                inPerson: Boolean(inPersonMode || viewState.inPerson),
                branding: viewState.branding,
              }),
            );
            toast(t('otpInvalid'), 'error');
          } else if (error instanceof PublicSignError && error.code === 'STALE_DEPENDENCY') {
            const msg = t('staleDependencyError');
            setSubmitError(msg);
            toast(msg, 'error');
            void publicSignApi.view(token).then((fresh) => {
              setViewState(fresh);
            }).catch(() => undefined);
          } else {
            const msg = publicErrorMessage(error, t('actionFailed'));
            setSubmitError(msg);
            toast(msg, 'error');
          }
        },
        onSettled: () => {
          setSubmitting(false);
        },
      });
    } finally {
      submitInFlightRef.current = false;
    }
  };

  const handleDecline = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!token || viewState?.state !== 'ready' || declineInFlightRef.current) return;
    if (!declineReason.trim()) {
      setDeclineError(t('declineReasonRequired'));
      return;
    }
    declineInFlightRef.current = true;
    setDeclining(true);
    setDeclineError(null);
    flushEngagementRef.current?.(true);
    try {
      await publicSignApi.decline({ token, reason: declineReason.trim() });
      const wasInPerson = Boolean(inPersonMode || viewState.inPerson);
      forgetSignToken();
      void clearCeremonyDraft(token);
      clearCeremonySessionDraft(token);
      setPendingDraft(null);
      setPendingSessionDraft(null);
      setDraftAutosaveArmed(false);
      setDeclineOpen(false);
      toast(t(isApproverCeremony ? 'approverDeclineSuccessToast' : 'declineSuccessToast'));
      setViewState({
        state: 'declined',
        ...(viewState.branding !== undefined ? { branding: viewState.branding } : {}),
        title: viewState.title,
        status: 'declined',
        signerRole: isApproverCeremony ? 'approver' : 'signer',
        ...(wasInPerson ? { inPerson: true } : {}),
      });
      setPdfBytes(null);
    } catch (error) {
      if (isOtpRequiredError(error)) {
        setDeclineOpen(false);
        setOtpSent(false);
        setOtpCode('');
        setOtpError(publicErrorMessage(error, t('otpInvalid')));
        setPdfBytes(null);
        setViewState(
          buildOtpRequiredViewState({
            orgName: viewState.orgName,
            title: viewState.title,
            inPerson: Boolean(inPersonMode || viewState.inPerson),
            branding: viewState.branding,
          }),
        );
        toast(t('otpInvalid'), 'error');
      } else {
        setDeclineError(publicErrorMessage(error, t('actionFailed')));
      }
    } finally {
      declineInFlightRef.current = false;
      setDeclining(false);
    }
  };

  const handleDelegate = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!token || viewState?.state !== 'ready' || inPersonMode || viewState.inPerson) return;
    const trimmedName = delegateName.trim();
    const trimmedEmail = delegateEmail.trim().toLowerCase();
    const trimmedReason = delegateReason.trim();
    if (!trimmedName || !isEmailAddress(trimmedEmail)) {
      setDelegateError(t('delegateInvalidFields'));
      return;
    }
    if (!trimmedReason) {
      setDelegateError(t('delegateReasonRequired'));
      return;
    }
    setDelegating(true);
    setDelegateError(null);
    try {
      const res = await publicSignApi.delegate({
        token,
        delegateName: trimmedName,
        delegateEmail: trimmedEmail,
        reason: trimmedReason,
      });
      forgetSignToken();
      void clearCeremonyDraft(token);
      clearCeremonySessionDraft(token);
      setPendingDraft(null);
      setPendingSessionDraft(null);
      setDraftAutosaveArmed(false);
      setDelegateOpen(false);
      toast(t('delegateSuccessToast'));
      setViewState({
        state: 'delegated',
        ...(viewState.branding !== undefined ? { branding: viewState.branding } : {}),
        title: viewState.title,
        delegateName: res.delegateName,
        maskedDelegateEmail: res.maskedDelegateEmail,
      });
      setPdfBytes(null);
    } catch (error) {
      if (isOtpRequiredError(error)) {
        setDelegateOpen(false);
        setOtpSent(false);
        setOtpCode('');
        setOtpError(publicErrorMessage(error, t('otpInvalid')));
        setPdfBytes(null);
        setViewState(
          buildOtpRequiredViewState({
            orgName: viewState.orgName,
            title: viewState.title,
            inPerson: Boolean(inPersonMode || viewState.inPerson),
            branding: viewState.branding,
          }),
        );
        toast(t('otpInvalid'), 'error');
      } else {
        setDelegateError(publicErrorMessage(error, t('actionFailed')));
      }
    } finally {
      setDelegating(false);
    }
  };

  const handleAddComment = async (input: {
    docIndex: number;
    pageNumber: number;
    quoteExcerpt?: string | undefined;
    body: string;
  }): Promise<boolean> => {
    if (!token || !viewState || viewState.state !== 'ready') return false;
    const reqGen = requestGenRef.current;
    setCommentSubmitting(true);
    setCommentError(null);
    try {
      const res = await publicSignApi.addComment({
        token,
        docIndex: input.docIndex,
        pageNumber: input.pageNumber,
        quoteExcerpt: input.quoteExcerpt,
        body: input.body,
      });
      if (reqGen !== requestGenRef.current) return false;
      commentMutationGenRef.current += 1;
      setViewState((prev) => {
        if (!prev || prev.state !== 'ready') return prev;
        return {
          ...prev,
          commentsEnabled: true,
          comments: [...(prev.comments ?? []), res.comment],
        };
      });
      toast(tComments('public.submittedToast'));
      return true;
    } catch (error) {
      if (reqGen !== requestGenRef.current) return false;
      if (isOtpRequiredError(error)) {
        setCommentsOpen(false);
        setOtpSent(false);
        setOtpCode('');
        setOtpError(publicErrorMessage(error, t('otpInvalid')));
        setPdfBytes(null);
        setViewState(
          buildOtpRequiredViewState({
            orgName: viewState.orgName,
            title: viewState.title,
            inPerson: Boolean(inPersonMode || viewState.inPerson),
            branding: viewState.branding,
          }),
        );
        toast(t('otpInvalid'), 'error');
        return false;
      }
      setCommentError(publicErrorMessage(error, t('actionFailed')));
      return false;
    } finally {
      setCommentSubmitting(false);
    }
  };

  const isInPerson = Boolean(inPersonMode || (viewState && 'inPerson' in viewState && viewState.inPerson));
  const qrHandoffEligible = canShowCeremonyQrHandoff({
    viewState,
    isInPerson,
    hasToken: Boolean(token),
    viewError: viewErrorText,
  });

  const readyTitle = viewState?.state === 'ready' ? viewState.title : null;

  useEffect(() => {
    if (!qrOpen || !qrHandoffEligible || !token) return;
    const pollEpoch = requestGenRef.current;
    setQrPollTimedOut(false);
    return startCeremonyQrPolling({
      token,
      pollView: publicSignApi.view,
      onNonReadyState: (nextView) => {
        if (requestGenRef.current !== pollEpoch) return;
        setQrOpen(false);
        setQrPollTimedOut(false);
        setViewState(nextView);
        if (isTerminalCeremonyViewState(nextView)) {
          forgetSignToken();
          void clearCeremonyDraft(token);
          clearCeremonySessionDraft(token);
          setPendingDraft(null);
          setPendingSessionDraft(null);
          setDraftAutosaveArmed(false);
          setPdfBytes(null);
        } else if (nextView.state === 'otp_required') {
          setOtpSent(false);
          setOtpCode('');
          setPdfBytes(null);
        }
      },
      onNotFound: () => {
        if (requestGenRef.current !== pollEpoch) return;
        setQrOpen(false);
        setQrPollTimedOut(false);
        forgetSignToken();
        void clearCeremonyDraft(token);
        clearCeremonySessionDraft(token);
        setPendingDraft(null);
        setPendingSessionDraft(null);
        setDraftAutosaveArmed(false);
        setPdfBytes(null);
        setQrHandoffEnded({ title: readyTitle });
        setViewState(null);
      },
      onTimeout: () => {
        if (requestGenRef.current !== pollEpoch) return;
        setQrPollTimedOut(true);
      },
    });
  }, [qrOpen, qrHandoffEligible, token, readyTitle]);

  const qrHandoffEndedTitle = qrHandoffEnded ? (qrHandoffEnded.title ?? tQr('qrEndedTitle')) : null;
  const qrSigningUrl = qrHandoffEligible && token ? buildSigningUrl(token) : '';
  const activeBranding = viewState?.branding ?? null;
  const activeOrgName = viewState && 'orgName' in viewState ? viewState.orgName : null;
  const otpCtaBrand = getBrandedCtaAttributes(activeBranding);

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <ScreenTitle name={viewState?.title ?? qrHandoffEndedTitle ?? t('invalidTitle')} />

      <SignBrandedHeader
        branding={activeBranding}
        orgName={activeOrgName}
        badgeContent={
          isInPerson ? (
            <Badge variant="brand" data-testid="ceremony-header-in-person-badge">
              {t('inPersonBadge')}
            </Badge>
          ) : null
        }
        rightContent={
          <SignPublicHeaderActions note={isInPerson ? t('inPersonSecurityNote') : t('securityNote')} />
        }
      />

      <main className="mx-auto w-full max-w-3xl flex-1 overflow-x-clip px-3 py-5 pb-28 sm:px-6">
        {qrHandoffEndedTitle !== null ? (
          <SignCeremonyQrEndedCard title={qrHandoffEndedTitle} />
        ) : !token || viewErrorText ? (
          <Card className="mx-auto max-w-lg text-center" data-testid="sign-ceremony-invalid">
            <CardHeader className="py-6">
              <CeremonyStatusIcon kind="link-off" tone="muted" />
              <CardTitle className="text-lg">{t('invalidTitle')}</CardTitle>
              <CardDescription>{viewErrorText || t('invalidHint')}</CardDescription>
            </CardHeader>
          </Card>
        ) : loadingView ? (
          <ListSkeleton rows={4} />
        ) : viewState?.state === 'preparing' ? (
          <Card className="mx-auto max-w-lg text-center" data-testid="sign-ceremony-preparing">
            <CardHeader className="pt-6">
              <CeremonyStatusIcon kind="preparing" tone="brand" />
              <CardTitle className="text-lg">{t('preparingTitle')}</CardTitle>
              <CardDescription>{preparingTimedOut ? t('preparingTimeoutHint') : t('preparingHint')}</CardDescription>
            </CardHeader>
            {preparingTimedOut && token ? (
              <CardContent className="pt-0 pb-6">
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={() => {
                    setPreparingTimedOut(false);
                    setPreparingRetryCount((n) => n + 1);
                    void loadView(token);
                  }}
                >
                  {t('preparingRetryButton')}
                </Button>
              </CardContent>
            ) : null}
          </Card>
        ) : viewState?.state === 'prepare_failed' ? (
          <Card className="mx-auto max-w-lg text-center" data-testid="sign-ceremony-prepare-failed">
            <CardHeader className="py-6">
              <CeremonyStatusIcon kind="alert" tone="destructive" />
              <CardTitle className="text-lg">{t('prepareFailedTitle')}</CardTitle>
              <CardDescription>{t('prepareFailedHint')}</CardDescription>
            </CardHeader>
          </Card>
        ) : viewState?.state === 'waiting_turn' ? (
          <Card className="mx-auto max-w-lg text-center" data-testid="sign-ceremony-waiting">
            <CardHeader className="py-6">
              <CeremonyStatusIcon kind="clock" tone="warning" />
              <CardTitle className="text-lg">{t('waitingTitle')}</CardTitle>
              <CardDescription>{t('waitingHint', { order: String(viewState.order) })}</CardDescription>
            </CardHeader>
          </Card>
        ) : isInPerson && (viewState?.state === 'already_completed' || viewState?.state === 'declined') ? (
          <SignInPersonHandoffCard
            title={viewState.title}
            outcome={viewState.state === 'declined' ? 'declined' : 'completed'}
            signerRole={viewState.signerRole}
          />
        ) : viewState?.state === 'already_completed' ? (
          <div className="space-y-4">
            <SignCustomerStatusPortalCard view={viewState} token={token} />
            {viewState.deposit && token ? (
              <div className="print:hidden">
                <SignCeremonyDepositCard token={token} deposit={viewState.deposit} />
              </div>
            ) : null}
            {viewState.installments && viewState.installments.length > 0 ? (
              <div className="print:hidden">
                <PublicInstallmentScheduleCard
                  installments={viewState.installments}
                  bank={viewState.installmentBank ?? null}
                />
              </div>
            ) : null}
          </div>
        ) : viewState?.state === 'declined' ? (
          <Card className="mx-auto max-w-lg text-center" data-testid="sign-ceremony-declined">
            <CardHeader className="py-6">
              <CeremonyStatusIcon kind="x" tone="destructive" />
              <CardTitle className="text-lg">
                {t(viewState.signerRole === 'approver' ? 'approverDeclinedTitle' : 'declinedTitle')}
              </CardTitle>
            </CardHeader>
          </Card>
        ) : viewState?.state === 'delegated' ? (
          <Card className="mx-auto max-w-lg text-center" data-testid="sign-ceremony-delegated">
            <CardHeader className="py-6">
              <CeremonyStatusIcon kind="forward" tone="brand" />
              <CardTitle className="text-lg">{t('delegatedTitle')}</CardTitle>
              <CardDescription>
                {t('delegatedHint', {
                  name: viewState.delegateName,
                  email: viewState.maskedDelegateEmail ?? '',
                })}
              </CardDescription>
            </CardHeader>
          </Card>
        ) : viewState?.state === 'voided' ? (
          <Card className="mx-auto max-w-lg text-center" data-testid="sign-ceremony-voided">
            <CardHeader className="py-6">
              <CeremonyStatusIcon kind="ban" tone="muted" />
              <CardTitle className="text-lg">{t('voidedTitle')}</CardTitle>
            </CardHeader>
          </Card>
        ) : viewState?.state === 'expired' ? (
          <Card className="mx-auto max-w-lg text-center" data-testid="sign-ceremony-expired">
            <CardHeader className="py-6">
              <CeremonyStatusIcon kind="clock" tone="warning" />
              <CardTitle className="text-lg">{t('expiredTitle')}</CardTitle>
            </CardHeader>
          </Card>
        ) : viewState?.state === 'passcode_required' ? (
          <SignCeremonyPasscodeCard
            passcodeHint={viewState.passcodeHint}
            passcodeInput={passcodeInput}
            onPasscodeInputChange={setPasscodeInput}
            passcodeError={passcodeError}
            passcodeLocked={Boolean(viewState.passcodeLockedUntil || passcodeLockedUntil)}
            passcodeRemainingAttempts={passcodeRemainingAttempts}
            passcodeVerifying={passcodeVerifying}
            ctaBrand={otpCtaBrand}
            onSubmit={(e) => void handleVerifyPasscode(e)}
          />
        ) : viewState?.state === 'otp_required' ? (
          <Card className="mx-auto max-w-md" data-testid="sign-ceremony-otp">
            <CardHeader className="pt-6 text-center">
              <CeremonyStatusIcon kind="shield" tone="brand" />
              <CardTitle className="text-lg">{t('otpTitle')}</CardTitle>
              <CardDescription>{t('otpHint', { email: viewState.maskedEmail ?? '' })}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {otpSent && !otpError ? (
                <p
                  className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground"
                  role="status"
                  data-testid="otp-sent-notice"
                >
                  {t('otpSentToast')}
                </p>
              ) : null}
              {otpError ? <ErrorText>{otpError}</ErrorText> : null}

              <div className="space-y-2">
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 w-full"
                  loading={otpSending}
                  onClick={() => void handleRequestOtp('email')}
                  data-testid="otp-request-btn"
                >
                  {otpSent ? t('otpResend') : t('otpSend')}
                </Button>
                {viewState.znsOtpAvailable ? (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 w-full"
                    loading={otpSending}
                    onClick={() => void handleRequestOtp('zns')}
                    data-testid="otp-request-zns-btn"
                  >
                    {t('otpSendZns', { phone: viewState.maskedPhone ?? '' })}
                  </Button>
                ) : null}
                {viewState.smsOtpAvailable ? (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 w-full"
                    loading={otpSending}
                    onClick={() => void handleRequestOtp('sms')}
                    data-testid="otp-request-sms-btn"
                  >
                    {t('otpSendSms', { phone: viewState.maskedPhone ?? '' })}
                  </Button>
                ) : null}
              </div>

              <form onSubmit={(e) => void handleVerifyOtp(e)} className="space-y-3">
                <div className="space-y-1.5">
                  <Label htmlFor="sign-otp-input">{t('otpCodeLabel')}</Label>
                  <Input
                    id="sign-otp-input"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    value={otpCode}
                    onChange={(e) => setOtpCode(e.target.value)}
                    className="min-h-11 text-center font-mono text-lg tracking-widest"
                    data-testid="otp-code-input"
                  />
                </div>
                <Button
                  type="submit"
                  className={cn('min-h-11 w-full', otpCtaBrand.className)}
                  style={otpCtaBrand.style}
                  {...(otpCtaBrand['data-sign-branded-cta'] ? { 'data-sign-branded-cta': otpCtaBrand['data-sign-branded-cta'] } : {})}
                  disabled={otpCode.trim().length < 6}
                  loading={otpVerifying}
                  data-testid="otp-verify-btn"
                >
                  {t('otpVerifyButton')}
                </Button>
              </form>
            </CardContent>
          </Card>
        ) : viewState?.state === 'ready' ? (
          <>
            {activeDraftResumePlan?.source === 'session' ? (
              <div className="mb-4">
                <CeremonyDraftResumeBanner
                  fieldCount={activeDraftResumePlan.restorableCount}
                  savedAt={activeDraftResumePlan.savedAt}
                  onRestore={handleRestoreSessionDraft}
                  onDiscard={handleDiscardSessionDraft}
                />
              </div>
            ) : activeDraftResumePlan?.source === 'device' ? (
              <div className="mb-4">
                <CeremonyDraftRestoreBanner
                  fieldCount={activeDraftResumePlan.restorableCount}
                  savedAt={activeDraftResumePlan.savedAt}
                  onRestore={handleRestoreDraft}
                  onDiscard={handleDiscardDraft}
                />
              </div>
            ) : null}
            <SignCeremonyReadyView
            viewState={viewState}
            inPerson={isInPerson}
            answers={answers}
            activeDocumentKey={activeDocKey}
            onSelectDocument={(docKey, nextPage) => void handleSelectDocument(docKey, nextPage)}
            pdfBytes={pdfBytes}
            loadingPdf={loadingPdf}
            pdfError={pdfErrorText}
            viewerRenderError={viewerRenderError}
            pageNumber={pageNumber}
            scale={scale}
            consentChecked={consentChecked}
            canSubmit={canSubmit}
            submitting={submitting}
            submitError={submitError}
            declineOpen={declineOpen}
            signingToken={token}
            declineReason={declineReason}
            declining={declining}
            declineError={declineError}
            delegateOpen={delegateOpen}
            delegateName={delegateName}
            delegateEmail={delegateEmail}
            delegateReason={delegateReason}
            delegating={delegating}
            delegateError={delegateError}
            padFieldId={padFieldId}
            onPageChange={setPageNumber}
            onScaleChange={setScale}
            onRenderStatusChange={handlePdfRenderStatus}
            onJumpToNext={handleJumpToNext}
            onOpenPad={(fieldId) => {
              if (!isApproverCeremony) {
                setPadFieldId(fieldId);
              }
            }}
            onUpdateAnswer={(fieldId, updater) => {
              setSubmitError(null);
              setDraftAutosaveArmed(true);
              setAnswers((prev) => ({
                ...prev,
                [fieldId]: updater(prev[fieldId]),
              }));
            }}
            uploadingFieldIds={uploadingFieldIds}
            attachmentErrors={attachmentErrors}
            attachmentPreviews={attachmentPreviews}
            onUploadAttachment={(fieldId, file) => void handleUploadAttachment(fieldId, file)}
            onConsentChange={(checked) => {
              setConsentChecked(checked);
              setSubmitError(null);
            }}
            onSubmit={() => void handleSubmit()}
            onDeclineOpenChange={setDeclineOpen}
            onDeclineReasonChange={setDeclineReason}
            onDeclineSubmit={(event) => void handleDecline(event)}
            onDelegateOpenChange={(open) => {
              setDelegateOpen(open);
              if (!open) setDelegateError(null);
            }}
            onDelegateNameChange={setDelegateName}
            onDelegateEmailChange={setDelegateEmail}
            onDelegateReasonChange={setDelegateReason}
            onDelegateSubmit={(event) => void handleDelegate(event)}
            onOpenQr={qrHandoffEligible ? () => setQrOpen(true) : undefined}
            qrOpen={qrOpen}
            qrButtonRef={qrButtonRef}
            commentsOpen={commentsOpen}
            commentsTriggerRef={commentsButtonRef}
            commentSubmitting={commentSubmitting}
            commentError={commentError}
            onCommentsOpenChange={(open) => {
              setCommentsOpen(open);
              if (!open) {
                setCommentError(null);
                return;
              }
              if (token) {
                const reqGen = requestGenRef.current;
                const commentGen = commentMutationGenRef.current;
                void publicSignApi
                  .view(token)
                  .then((fresh) => {
                    if (reqGen !== requestGenRef.current) return;
                    if (fresh.state !== 'ready') {
                      setCommentsOpen(false);
                      setCommentError(null);
                      setPdfBytes(null);
                      setViewState(fresh);
                      return;
                    }
                    if (commentGen !== commentMutationGenRef.current) return;
                    setViewState((prev) => {
                      if (!prev || prev.state !== 'ready') return prev;
                      const nextCommentsEnabled = fresh.commentsEnabled ?? prev.commentsEnabled;
                      const nextComments = fresh.comments ?? prev.comments;
                      return {
                        ...prev,
                        ...(nextCommentsEnabled !== undefined ? { commentsEnabled: nextCommentsEnabled } : {}),
                        ...(nextComments !== undefined ? { comments: nextComments } : {}),
                      };
                    });
                  })
                  .catch((err) => {
                    if (reqGen !== requestGenRef.current) return;
                    if (isOtpRequiredError(err) || (err instanceof PublicSignError && (err.status === 404 || err.status === 409))) {
                      setCommentsOpen(false);
                      setCommentError(null);
                      setPdfBytes(null);
                      if (isOtpRequiredError(err) && viewState?.state === 'ready') {
                        setOtpSent(false);
                        setOtpCode('');
                        setOtpError(publicErrorMessage(err, t('otpInvalid')));
                        setViewState(
                          buildOtpRequiredViewState({
                            orgName: viewState.orgName,
                            title: viewState.title,
                            inPerson: Boolean(inPersonMode || viewState.inPerson),
                            branding: viewState.branding,
                          }),
                        );
                      } else {
                        setViewError({ key: 'invalidTitle', cause: err });
                        setViewState(null);
                      }
                    }
                  });
              }
            }}
            onSubmitComment={handleAddComment}
            savedSignatures={savedSignatures}
            savedStamps={savedStamps}
            canSaveSignatureProfile={Boolean(workspaceOrgSlug)}
            onSaveSignatureProfile={async (input) => {
              if (!workspaceOrgSlug) return;
              const sync = profileSyncRef.current;
              const ok = await saveCeremonyMemberSignature(workspaceOrgSlug, input);
              if (!ok) return;
              await sync?.reloadIfStillCurrent(viewState.orgName, setSavedSignatures);
            }}
            activeFieldId={activeFieldId}
            hasStartedGuided={hasStartedGuided}
            onActiveFieldChange={setActiveFieldId}
            onGuidedStarted={() => setHasStartedGuided(true)}
            setFieldCardRef={(fieldId, el) => {
              fieldCardRefs.current[fieldId] = el;
            }}
            setOverlayFieldRef={(fieldId, el) => {
              overlayFieldRefs.current[fieldId] = el;
            }}
            onMobileFormActiveChange={setMobileFormActiveForDwell}
          />
          </>
        ) : null}
      </main>

      <SignBrandedFooter branding={activeBranding} />

      {qrHandoffEligible && viewState?.state === 'ready' ? (
        <SignQrModal
          open={qrOpen}
          onOpenChange={(next) => {
            setQrOpen(next);
            if (!next) setQrPollTimedOut(false);
          }}
          title={tQr('ceremonyModalTitle')}
          description={tQr('ceremonyModalDescription')}
          url={qrSigningUrl}
          statusNotice={qrPollTimedOut ? tQr('ceremonyPollingTimedOut') : tQr('ceremonyPollingNotice')}
          triggerRef={qrButtonRef}
          testId="ceremony-qr-modal"
        />
      ) : null}
    </div>
  );
}

export interface CeremonySavedKitFillPlanItem {
  readonly fieldId: string;
  readonly fieldType: 'signature' | 'initials' | 'stamp';
  readonly pngDataUrl: string;
  readonly signatureKind?: 'drawn' | 'typed';
  readonly signatureTypedText?: string;
}

// Pure 1-tap Saved Kit planner (#7784): strictly disabled on in-person ceremonies and when no unique org match exists,
// and fills only unfilled signature/initials/stamp fields (never auto-submitting).
export function planSavedKitFill(params: {
  isInPerson: boolean;
  hasWorkspaceOrgMatch: boolean;
  isApproverCeremony?: boolean;
  fields: readonly PublicSignField[];
  answers: Readonly<Record<string, CeremonyFieldAnswer>>;
  savedSignatures: readonly SignMemberSignatureItem[];
  selectedStamp: SignOrgStampItem | null;
}): CeremonySavedKitFillPlanItem[] {
  if (params.isInPerson || !params.hasWorkspaceOrgMatch || params.isApproverCeremony) {
    return [];
  }

  const savedSig = params.savedSignatures.find((item) => item.kind === 'signature') ?? null;
  const savedInit = params.savedSignatures.find((item) => item.kind === 'initials') ?? null;
  const activeStamp = params.selectedStamp && params.selectedStamp.status === 'active' ? params.selectedStamp : null;

  const plan: CeremonySavedKitFillPlanItem[] = [];
  for (const field of params.fields) {
    if (field.fieldType !== 'signature' && field.fieldType !== 'initials' && field.fieldType !== 'stamp') {
      continue;
    }
    if (isFieldFilled(field, params.answers[field.id])) {
      continue;
    }
    if (field.fieldType === 'signature' && savedSig) {
      const pngDataUrl = rawBase64ToPngDataUrl(savedSig.signaturePngBase64);
      if (pngDataUrl) {
        plan.push({
          fieldId: field.id,
          fieldType: 'signature',
          pngDataUrl,
          signatureKind: savedSig.signatureKind === 'type' ? 'typed' : 'drawn',
          ...(savedSig.signatureTypedText ? { signatureTypedText: savedSig.signatureTypedText } : {}),
        });
      }
    } else if (field.fieldType === 'initials' && savedInit) {
      const pngDataUrl = rawBase64ToPngDataUrl(savedInit.signaturePngBase64);
      if (pngDataUrl) {
        plan.push({
          fieldId: field.id,
          fieldType: 'initials',
          pngDataUrl,
          signatureKind: savedInit.signatureKind === 'type' ? 'typed' : 'drawn',
          ...(savedInit.signatureTypedText ? { signatureTypedText: savedInit.signatureTypedText } : {}),
        });
      }
    } else if (field.fieldType === 'stamp' && activeStamp) {
      const pngDataUrl = rawBase64ToPngDataUrl(activeStamp.stampPngBase64);
      if (pngDataUrl) {
        plan.push({
          fieldId: field.id,
          fieldType: 'stamp',
          pngDataUrl,
        });
      }
    }
  }
  return plan;
}

export interface SignCeremonyReadyViewProps {
  viewState: ReadySignView;
  inPerson?: boolean;
  answers: Readonly<Record<string, CeremonyFieldAnswer>>;
  activeDocumentKey?: string;
  onSelectDocument?: (docKey: string, nextPage?: number) => void;
  pdfBytes: Uint8Array | null;
  loadingPdf: boolean;
  pdfError: string | null;
  viewerRenderError: string | null;
  pageNumber: number;
  scale: number;
  consentChecked: boolean;
  canSubmit: boolean;
  submitting: boolean;
  submitError: string | null;
  declineOpen: boolean;
  declineReason: string;
  declining: boolean;
  declineError: string | null;
  delegateOpen?: boolean;
  delegateName?: string;
  delegateEmail?: string;
  delegateReason?: string;
  delegating?: boolean;
  delegateError?: string | null;
  padFieldId: string | null;
  uploadingFieldIds?: Readonly<Record<string, boolean>>;
  attachmentErrors?: Readonly<Record<string, string>>;
  attachmentPreviews?: Readonly<Record<string, string>>;
  onUploadAttachment?: (fieldId: string, file: File) => void;
  onPageChange: (page: number) => void;
  onScaleChange: (scale: number) => void;
  onRenderStatusChange: (status: { rendered: boolean; error: string | null }) => void;
  onJumpToNext: () => void;
  onOpenPad: (fieldId: string | null) => void;
  onUpdateAnswer: (fieldId: string, updater: (prev: CeremonyFieldAnswer | undefined) => CeremonyFieldAnswer) => void;
  onConsentChange: (checked: boolean) => void;
  onSubmit: () => void;
  onDeclineOpenChange: (open: boolean) => void;
  signingToken?: string | null | undefined;
  onDeclineReasonChange: (reason: string) => void;
  onDeclineSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
  onDelegateOpenChange?: (open: boolean) => void;
  onDelegateNameChange?: (name: string) => void;
  onDelegateEmailChange?: (email: string) => void;
  onDelegateReasonChange?: (reason: string) => void;
  onDelegateSubmit?: (event: React.FormEvent<HTMLFormElement>) => void;
  onOpenQr?: (() => void) | undefined;
  qrOpen?: boolean | undefined;
  qrButtonRef?: RefObject<HTMLButtonElement | null> | undefined;
  commentsOpen?: boolean | undefined;
  commentsTriggerRef?: RefObject<HTMLButtonElement | null> | undefined;
  commentSubmitting?: boolean | undefined;
  commentError?: string | null | undefined;
  onCommentsOpenChange?: ((open: boolean) => void) | undefined;
  onSubmitComment?:
    | ((input: {
        docIndex: number;
        pageNumber: number;
        quoteExcerpt?: string | undefined;
        body: string;
      }) => Promise<boolean>)
    | undefined;
  savedSignatures?: readonly SignMemberSignatureItem[];
  savedStamps?: readonly SignOrgStampItem[];
  canSaveSignatureProfile?: boolean;
  onSaveSignatureProfile?: (input: {
    kind: 'signature' | 'initials';
    signatureKind: 'draw' | 'type';
    signatureTypedText?: string | null;
    signaturePngBase64: string;
  }) => Promise<void> | void;
  activeFieldId?: string | null | undefined;
  hasStartedGuided?: boolean | undefined;
  validationTriggered?: boolean | undefined;
  onActiveFieldChange?: ((fieldId: string | null) => void) | undefined;
  onGuidedStarted?: (() => void) | undefined;
  onValidationTriggeredChange?: ((triggered: boolean) => void) | undefined;
  setFieldCardRef?: (fieldId: string, el: HTMLDivElement | null) => void;
  setOverlayFieldRef?: (fieldId: string, el: HTMLButtonElement | null) => void;
  viewportWidth?: number | undefined;
  onMobileFormActiveChange?: ((active: boolean) => void) | undefined;
}

interface CeremonyInitialsSummary {
  totalFields: number;
  totalPages: number;
  donePages: number;
  remainingPages: number;
  unfilledFieldIds: string[];
  sourceAnswer: CeremonyFieldAnswer | null;
}

export function summarizeCeremonyInitials(
  fields: readonly PublicSignField[],
  answers: Readonly<Record<string, CeremonyFieldAnswer>>,
): CeremonyInitialsSummary {
  const initialsFields = fields.filter((f) => f.fieldType === 'initials');
  if (initialsFields.length === 0) {
    return {
      totalFields: 0,
      totalPages: 0,
      donePages: 0,
      remainingPages: 0,
      unfilledFieldIds: [],
      sourceAnswer: null,
    };
  }

  const fieldsByPage = new Map<string, PublicSignField[]>();
  const unfilledFieldIds: string[] = [];
  let sourceAnswer: CeremonyFieldAnswer | null = null;

  for (const field of initialsFields) {
    const key = `${field.documentId ?? 'doc-1'}:${field.pageNumber}`;
    const list = fieldsByPage.get(key);
    if (list) list.push(field);
    else fieldsByPage.set(key, [field]);

    const answer = answers[field.id];
    if (isFieldFilled(field, answer)) {
      if (!sourceAnswer && answer?.signaturePngDataUrl) {
        sourceAnswer = answer;
      }
    } else {
      unfilledFieldIds.push(field.id);
    }
  }

  let donePages = 0;
  let remainingPages = 0;
  for (const pageFields of fieldsByPage.values()) {
    if (pageFields.every((f) => isFieldFilled(f, answers[f.id]))) {
      donePages += 1;
    } else {
      remainingPages += 1;
    }
  }

  return {
    totalFields: initialsFields.length,
    totalPages: fieldsByPage.size,
    donePages,
    remainingPages,
    unfilledFieldIds,
    sourceAnswer,
  };
}

export function SignCeremonyReadyView(props: SignCeremonyReadyViewProps) {
  const { viewState, answers } = props;
  const submitCtaBrand = getBrandedCtaAttributes(viewState.branding);
  const t = useTranslations('sign.ceremony');
  const tPacket = useTranslations('sign.packet');
  const tQr = useTranslations('sign.qrHandoff');
  const tField = useTranslations('sign.fields');
  const tPreview = useTranslations('sign.ceremonyPreview');
  const tSentDetailV2 = useTranslations('sign.sentDetailV2');
  const common = useTranslations('common');
  const [mobileTermsOpen, setMobileTermsOpen] = useState(false);
  const [draftPreviewOpen, setDraftPreviewOpen] = useState(false);
  const [changeRequestOpen, setChangeRequestOpen] = useState(false);
  const tChangeRequests = useTranslations('sign.changeRequests');
  const [imageErrors, setImageErrors] = useState<Record<string, string | null>>({});
  const [imageProcessingId, setImageProcessingId] = useState<string | null>(null);

  const handleInlineImagePick = async (fieldId: string, rawFile: File | null) => {
    if (!rawFile) return;
    setImageErrors((prev) => ({ ...prev, [fieldId]: null }));
    setImageProcessingId(fieldId);
    try {
      const prepared = await prepareSignInlineImagePngDataUrl(rawFile);
      if (!prepared) {
        setImageErrors((prev) => ({ ...prev, [fieldId]: t('imageInvalidOrTooLarge') }));
        return;
      }
      props.onUpdateAnswer(fieldId, (prev) => ({
        ...prev,
        signaturePngDataUrl: prepared.dataUrl,
      }));
    } finally {
      setImageProcessingId((cur) => (cur === fieldId ? null : cur));
    }
  };

  const packetDocuments = useMemo(
    () =>
      viewState.documents && viewState.documents.length > 0
        ? viewState.documents
        : [
            {
              id: null,
              docIndex: 1,
              title: viewState.title,
              pageCount: viewState.pageCount,
              pageDimensions: viewState.pageDimensions ?? [],
              sourceSha256: '',
            },
          ],
    [viewState.documents, viewState.title, viewState.pageCount, viewState.pageDimensions],
  );
  const packetPanelId = `${useId()}-packet-panel`;
  const [uncontrolledDocKey, setUncontrolledDocKey] = useState('doc-1');
  const resolvedDocKey = props.activeDocumentKey ?? uncontrolledDocKey;
  const activeDoc =
    packetDocuments.find((d) => (d.id ?? 'doc-1') === resolvedDocKey) ?? packetDocuments[0]!;
  const doc1Id = packetDocuments[0]?.id ?? null;
  const selectDoc = (docKey: string, nextPage = 1) => {
    if (props.onSelectDocument) {
      props.onSelectDocument(docKey, nextPage);
    } else {
      setUncontrolledDocKey(docKey);
      props.onPageChange(nextPage);
    }
  };

  const isApproverCeremony = isApproverCeremonyMode(viewState);
  const [detectedIsMobile, setDetectedIsMobile] = useState<boolean>(() => {
    if (typeof props.viewportWidth === 'number') {
      return props.viewportWidth > 0 && props.viewportWidth < MOBILE_FORM_VIEWPORT_MAX_PX;
    }
    if (typeof window === 'undefined') return false;
    if (typeof window.matchMedia === 'function') {
      return window.matchMedia(`(max-width: ${MOBILE_FORM_VIEWPORT_MAX_PX - 1}px)`).matches;
    }
    return typeof window.innerWidth === 'number' && window.innerWidth > 0
      ? window.innerWidth < MOBILE_FORM_VIEWPORT_MAX_PX
      : false;
  });

  useEffect(() => {
    if (typeof props.viewportWidth === 'number') {
      setDetectedIsMobile(props.viewportWidth > 0 && props.viewportWidth < MOBILE_FORM_VIEWPORT_MAX_PX);
      return;
    }
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(`(max-width: ${MOBILE_FORM_VIEWPORT_MAX_PX - 1}px)`);
    setDetectedIsMobile(mq.matches);
    const onChange = (event: MediaQueryListEvent) => setDetectedIsMobile(event.matches);
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    }
    return undefined;
  }, [props.viewportWidth]);

  const isMobileViewport =
    typeof props.viewportWidth === 'number'
      ? props.viewportWidth > 0 && props.viewportWidth < MOBILE_FORM_VIEWPORT_MAX_PX
      : detectedIsMobile;
  const mobileFormEligible = useMemo(
    () => isMobileViewport && hasMobileFormDataFields(viewState.fields, isApproverCeremony),
    [isMobileViewport, viewState.fields, isApproverCeremony],
  );
  const [userSelectedViewMode, setUserSelectedViewMode] = useState<CeremonyViewMode | null>(null);
  const resolvedViewMode: CeremonyViewMode = mobileFormEligible ? (userSelectedViewMode ?? 'form') : 'pdf';
  const mobileFormActive = mobileFormEligible && resolvedViewMode === 'form';
  const onMobileFormActiveChange = props.onMobileFormActiveChange;
  useEffect(() => {
    onMobileFormActiveChange?.(mobileFormActive);
  }, [mobileFormActive, onMobileFormActiveChange]);
  const isInPerson = Boolean(props.inPerson || viewState.inPerson);
  const canDelegateCeremony = Boolean(
    !isInPerson &&
      viewState.allowDelegation &&
      viewState.signerRole !== 'cc' &&
      (viewState.delegationCount ?? 0) < 2 &&
      props.onDelegateOpenChange,
  );
  const logicEval = useMemo(
    () => evaluateCeremonyFieldLogic(viewState.fields, answers, viewState.dependencyValues),
    [viewState.fields, viewState.dependencyValues, answers],
  );
  const visibleFields = useMemo(
    () => viewState.fields.filter((field) => logicEval.visibleByFieldId[field.id] !== false),
    [viewState.fields, logicEval],
  );
  const mobileGroupedFields = useMemo(
    () =>
      mobileFormEligible
        ? groupMobileFormFields({
            visibleFields,
            answers,
            logicEval,
            documents: packetDocuments,
            doc1Id,
          })
        : null,
    [mobileFormEligible, visibleFields, answers, logicEval, packetDocuments, doc1Id],
  );
  const requiredFieldProgress = useMemo(
    () =>
      getRequiredFieldProgress(visibleFields, answers, {
        logicEval,
        documents: packetDocuments,
        doc1Id,
      }),
    [visibleFields, answers, logicEval, packetDocuments, doc1Id],
  );
  const incompleteRequired = useMemo(
    () =>
      orderSignFieldsByPosition(
        visibleFields.filter((field) => !isFieldComplete(field, answers[field.id], logicEval)),
        { documents: packetDocuments, doc1Id },
      ),
    [visibleFields, answers, logicEval, packetDocuments, doc1Id],
  );
  const missingSummary = useMemo(
    () =>
      buildMissingFieldsSummary({
        visibleFields,
        answers,
        logicEval,
        documents: packetDocuments,
        doc1Id,
      }),
    [visibleFields, answers, logicEval, packetDocuments, doc1Id],
  );
  const missingReasonByFieldId = useMemo(() => {
    const map = new Map<string, MissingFieldReasonCode>();
    for (const item of missingSummary.items) {
      map.set(item.fieldId, item.reasonCode);
    }
    return map;
  }, [missingSummary.items]);
  const totalRequiredCount = requiredFieldProgress.total;
  const completedRequiredCount = requiredFieldProgress.completed;
  const progressPercent = requiredFieldProgress.percent;
  const consentCardRef = useRef<HTMLDivElement | null>(null);
  const sharedSummaryRef = useRef<HTMLDivElement | null>(null);
  const documentViewerRef = useRef<HTMLDivElement | null>(null);
  const mobileFormSheetRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollToPdfRef = useRef(false);
  const fieldsSectionRef = useRef<HTMLDivElement | null>(null);
  const submitDockRef = useRef<HTMLDivElement | null>(null);
  const submitButtonRef = useRef<HTMLButtonElement | null>(null);
  const localOverlayFieldRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const localFieldCardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const [uncontrolledActiveFieldId, setUncontrolledActiveFieldId] = useState<string | null>(null);
  const [uncontrolledHasStarted, setUncontrolledHasStarted] = useState(false);
  const [uncontrolledValidationTriggered, setUncontrolledValidationTriggered] = useState(false);
  const [consentHighlighted, setConsentHighlighted] = useState(false);
  const [sharedSummaryHighlighted, setSharedSummaryHighlighted] = useState(false);
  const [submitDockHighlighted, setSubmitDockHighlighted] = useState(false);
  const [lastJumpedFieldId, setLastJumpedFieldId] = useState<string | null>(null);
  const [readabilityScale, setReadabilityScale] = useState<SignerReadabilityScale>(100);
  const [fieldNavAnnouncement, setFieldNavAnnouncement] = useState('');
  const consentHighlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sharedSummaryHighlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const submitDockHighlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (consentHighlightTimerRef.current !== null) {
        clearTimeout(consentHighlightTimerRef.current);
      }
      if (sharedSummaryHighlightTimerRef.current !== null) {
        clearTimeout(sharedSummaryHighlightTimerRef.current);
      }
      if (submitDockHighlightTimerRef.current !== null) {
        clearTimeout(submitDockHighlightTimerRef.current);
      }
    };
  }, []);

  const resolvedActiveFieldId =
    props.activeFieldId !== undefined ? props.activeFieldId : uncontrolledActiveFieldId;
  const resolvedHasStarted =
    props.hasStartedGuided !== undefined ? props.hasStartedGuided : uncontrolledHasStarted;
  const resolvedValidationTriggered =
    props.validationTriggered !== undefined ? props.validationTriggered : uncontrolledValidationTriggered;
  const setResolvedValidationTriggered = useCallback(
    (triggered: boolean) => {
      if (props.onValidationTriggeredChange) {
        props.onValidationTriggeredChange(triggered);
      } else {
        setUncontrolledValidationTriggered(triggered);
      }
    },
    [props.onValidationTriggeredChange],
  );

  useEffect(() => {
    if (resolvedValidationTriggered && missingSummary.totalMissing === 0 && props.consentChecked) {
      setResolvedValidationTriggered(false);
    }
  }, [resolvedValidationTriggered, missingSummary.totalMissing, props.consentChecked, setResolvedValidationTriggered]);

  const setResolvedActiveFieldId = useCallback(
    (fieldId: string | null) => {
      if (props.onActiveFieldChange) {
        props.onActiveFieldChange(fieldId);
      } else {
        setUncontrolledActiveFieldId(fieldId);
      }
    },
    [props.onActiveFieldChange],
  );

  const advanceActiveFieldAfter = useCallback(
    (completedIds: readonly string[]) => {
      const doneSet = new Set(completedIds);
      const next = incompleteRequired.find((f) => !doneSet.has(f.id));
      setLastJumpedFieldId(null);
      setResolvedActiveFieldId(next?.id ?? null);
    },
    [incompleteRequired, setResolvedActiveFieldId],
  );

  const handleJumpToField = (fieldId: string) => {
    const field = visibleFields.find((f) => f.id === fieldId);
    if (!field) return;
    if (props.onGuidedStarted) {
      props.onGuidedStarted();
    } else {
      setUncontrolledHasStarted(true);
    }
    const isSigTarget =
      field.fieldType === 'signature' || field.fieldType === 'initials' || field.fieldType === 'stamp';
    if (mobileFormActive && isSigTarget) {
      setUserSelectedViewMode('pdf');
    }
    setResolvedActiveFieldId(field.id);
    const fieldDoc =
      packetDocuments.find((d) => (d.id ?? null) === (field.documentId ?? doc1Id ?? null)) ?? packetDocuments[0]!;
    const fieldDocKey = fieldDoc.id ?? 'doc-1';
    if ((!mobileFormActive || isSigTarget) && (fieldDocKey !== resolvedDocKey || field.pageNumber !== props.pageNumber)) {
      selectDoc(fieldDocKey, field.pageNumber);
    }
    const overlayEl = mobileFormActive ? null : localOverlayFieldRefs.current[field.id];
    const cardEl = localFieldCardRefs.current[field.id];
    if (overlayEl) {
      overlayEl.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    } else {
      cardEl?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    }
    if (isSigTarget && !isApproverCeremony) {
      props.onOpenPad(field.id);
    } else {
      const inputEl = document.getElementById(
        field.fieldType === 'checkbox'
          ? `ceremony-field-checkbox-${field.id}`
          : `ceremony-field-input-${field.id}`,
      );
      inputEl?.focus();
    }
  };

  const handleJumpToNextMissing = () => {
    setResolvedValidationTriggered(true);
    const nextMissing = pickNextMissingField(missingSummary.items, resolvedActiveFieldId);
    if (nextMissing) {
      setLastJumpedFieldId(nextMissing.fieldId);
      setFieldNavAnnouncement(
        t('submitMissingAnnouncement', { count: String(missingSummary.totalMissing) }),
      );
      handleJumpToField(nextMissing.fieldId);
    }
  };

  const handleSubmitValidationAttempt = () => {
    if (missingSummary.totalMissing > 0) {
      setResolvedValidationTriggered(true);
      const firstMissing = missingSummary.items[0];
      setFieldNavAnnouncement(
        t('submitMissingAnnouncement', { count: String(missingSummary.totalMissing) }),
      );
      if (firstMissing) {
        setLastJumpedFieldId(firstMissing.fieldId);
        handleJumpToField(firstMissing.fieldId);
      }
      return;
    }
    if (props.canSubmit && props.consentChecked) {
      props.onSubmit();
      return;
    }
    if (mobileFormActive && props.consentChecked && !props.canSubmit) {
      pendingScrollToPdfRef.current = true;
      setUserSelectedViewMode('pdf');
      setFieldNavAnnouncement(t('mobileForm.reviewPdfBeforeSubmitAnnouncement'));
      return;
    }
    setResolvedValidationTriggered(true);
    handleJumpToConsent();
  };

  const handleJumpToConsent = () => {
    consentCardRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    document.getElementById('ceremony-consent-input')?.focus();
    setConsentHighlighted(true);
    if (consentHighlightTimerRef.current !== null) {
      clearTimeout(consentHighlightTimerRef.current);
    }
    consentHighlightTimerRef.current = setTimeout(() => {
      setConsentHighlighted(false);
      consentHighlightTimerRef.current = null;
    }, 2500);
  };

  const handleJumpToSharedSummary = () => {
    sharedSummaryRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    sharedSummaryRef.current?.focus?.();
    setSharedSummaryHighlighted(true);
    setFieldNavAnnouncement(t('stepper.jumpedSummaryAnnouncement'));
    if (sharedSummaryHighlightTimerRef.current !== null) {
      clearTimeout(sharedSummaryHighlightTimerRef.current);
    }
    sharedSummaryHighlightTimerRef.current = setTimeout(() => {
      setSharedSummaryHighlighted(false);
      sharedSummaryHighlightTimerRef.current = null;
    }, 2500);
  };

  const handleJumpToSubmitDock = () => {
    submitDockRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    if (stepperState.canSubmit && !props.submitting) {
      submitButtonRef.current?.focus?.();
      setFieldNavAnnouncement(t('stepper.jumpedSubmitReadyAnnouncement'));
    } else {
      submitDockRef.current?.focus?.();
      setFieldNavAnnouncement(t('stepper.jumpedSubmitReviewAnnouncement'));
    }
    setSubmitDockHighlighted(true);
    if (submitDockHighlightTimerRef.current !== null) {
      clearTimeout(submitDockHighlightTimerRef.current);
    }
    submitDockHighlightTimerRef.current = setTimeout(() => {
      setSubmitDockHighlighted(false);
      submitDockHighlightTimerRef.current = null;
    }, 2500);
  };

  const nextIncompleteField = useMemo(
    () =>
      findNextIncompleteField(visibleFields, answers, lastJumpedFieldId, {
        logicEval,
        documents: packetDocuments,
        doc1Id,
      }) ??
      incompleteRequired[0] ??
      null,
    [visibleFields, answers, lastJumpedFieldId, logicEval, packetDocuments, doc1Id, incompleteRequired],
  );

  const hasSharedSummary = useMemo(
    () => hasCeremonySharedSummary(viewState.sharedSummary),
    [viewState.sharedSummary],
  );

  const stepperState = useMemo(
    () =>
      buildCeremonyStepperState({
        consentChecked: props.consentChecked,
        requiredFieldProgress,
        incompleteFieldCount: incompleteRequired.length,
        nextIncompleteFieldId: nextIncompleteField?.id ?? null,
        canSubmit: props.canSubmit,
        submitting: props.submitting,
        hasSharedSummary,
        isApproverCeremony,
      }),
    [
      props.consentChecked,
      requiredFieldProgress,
      incompleteRequired.length,
      nextIncompleteField?.id,
      props.canSubmit,
      props.submitting,
      hasSharedSummary,
      isApproverCeremony,
    ],
  );

  const presignChecklistState = useMemo(
    () =>
      buildSignerPreSignChecklistState({
        fields: visibleFields,
        answers,
        incompleteFields: incompleteRequired,
        currentFieldId: lastJumpedFieldId,
        readabilityScale,
        isApproverCeremony,
        logicEval,
        documents: packetDocuments,
        doc1Id,
      }),
    [
      visibleFields,
      answers,
      incompleteRequired,
      lastJumpedFieldId,
      readabilityScale,
      isApproverCeremony,
      logicEval,
      packetDocuments,
      doc1Id,
    ],
  );

  const triggerGuidedJump = () => {
    const nextField = nextIncompleteField;
    if (!nextField) return;
    setLastJumpedFieldId(nextField.id);
    const label = nextField.label || tField(`types.${nextField.fieldType}`);
    setFieldNavAnnouncement(
      t('jumpNextRequiredAnnouncement', {
        label,
        page: String(nextField.pageNumber),
        remaining: String(Math.max(1, requiredFieldProgress.remaining || incompleteRequired.length)),
      }),
    );
    handleJumpToField(nextField.id);
    props.onJumpToNext();
  };

  const handleSelectStepperStep = (stepId: CeremonyStepId) => {
    if (stepId === 'consent') {
      handleJumpToConsent();
      setFieldNavAnnouncement(t('stepper.jumpedConsentAnnouncement'));
      return;
    }
    if (stepId === 'fill') {
      if (nextIncompleteField) {
        triggerGuidedJump();
        return;
      }
      if (mobileFormActive && mobileFormSheetRef.current) {
        mobileFormSheetRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
        mobileFormSheetRef.current.focus?.();
        setFieldNavAnnouncement(t('stepper.jumpedFieldsDoneAnnouncement'));
        return;
      }
      if (fieldsSectionRef.current) {
        fieldsSectionRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
        fieldsSectionRef.current.focus?.();
        setFieldNavAnnouncement(t('stepper.jumpedFieldsDoneAnnouncement'));
        return;
      }
      documentViewerRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
      documentViewerRef.current?.focus?.();
      setFieldNavAnnouncement(t('stepper.jumpedDocumentAnnouncement'));
      return;
    }
    handleJumpToSubmitDock();
  };

  const triggerGuidedJumpRef = useRef(triggerGuidedJump);
  triggerGuidedJumpRef.current = triggerGuidedJump;

  useEffect(() => {
    if (isApproverCeremony) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isAltNShortcut(event)) return;
      if (
        props.padFieldId !== null ||
        props.declineOpen ||
        Boolean(props.delegateOpen) ||
        Boolean(props.qrOpen) ||
        mobileTermsOpen ||
        draftPreviewOpen ||
        changeRequestOpen ||
        Boolean(props.commentsOpen)
      ) {
        return;
      }
      if (requiredFieldProgress.remaining === 0 && incompleteRequired.length === 0) return;
      event.preventDefault();
      triggerGuidedJumpRef.current();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [
    isApproverCeremony,
    props.padFieldId,
    props.declineOpen,
    props.delegateOpen,
    props.qrOpen,
    props.commentsOpen,
    mobileTermsOpen,
    draftPreviewOpen,
    changeRequestOpen,
    requiredFieldProgress.remaining,
    incompleteRequired.length,
  ]);

  const handleGuidedFinishClick = () => {
    handleSubmitValidationAttempt();
  };

  const nextIncompleteLabel = nextIncompleteField
    ? nextIncompleteField.label || tField(`types.${nextIncompleteField.fieldType}`)
    : '';

  const activeSavedStamps = useMemo(
    () => (props.savedStamps ?? []).filter((item) => item.status === 'active'),
    [props.savedStamps],
  );
  const [selectedKitStampId, setSelectedKitStampId] = useState<string>('');
  useEffect(() => {
    if (activeSavedStamps.length === 0) {
      setSelectedKitStampId('');
      return;
    }
    if (!activeSavedStamps.some((s) => s.id === selectedKitStampId)) {
      setSelectedKitStampId(activeSavedStamps[0]!.id);
    }
  }, [activeSavedStamps, selectedKitStampId]);

  const selectedKitStamp = useMemo(
    () => activeSavedStamps.find((s) => s.id === selectedKitStampId) ?? activeSavedStamps[0] ?? null,
    [activeSavedStamps, selectedKitStampId],
  );
  const savedKitSignature = useMemo(
    () => (props.savedSignatures ?? []).find((item) => item.kind === 'signature') ?? null,
    [props.savedSignatures],
  );
  const savedKitInitials = useMemo(
    () => (props.savedSignatures ?? []).find((item) => item.kind === 'initials') ?? null,
    [props.savedSignatures],
  );
  const hasVisibleStampField = useMemo(
    () => visibleFields.some((field) => field.fieldType === 'stamp'),
    [visibleFields],
  );
  const savedKitPlan = useMemo(
    () =>
      planSavedKitFill({
        isInPerson,
        hasWorkspaceOrgMatch: Boolean(props.canSaveSignatureProfile),
        isApproverCeremony,
        fields: visibleFields,
        answers,
        savedSignatures: props.savedSignatures ?? [],
        selectedStamp: selectedKitStamp,
      }),
    [
      isInPerson,
      props.canSaveSignatureProfile,
      isApproverCeremony,
      visibleFields,
      answers,
      props.savedSignatures,
      selectedKitStamp,
    ],
  );

  const initialsSummary = useMemo(
    () => summarizeCeremonyInitials(visibleFields, answers),
    [visibleFields, answers],
  );

  const handleApplyRemainingInitials = () => {
    const source = initialsSummary.sourceAnswer;
    const signaturePngDataUrl = source?.signaturePngDataUrl;
    if (!source || !signaturePngDataUrl || initialsSummary.unfilledFieldIds.length === 0) return;
    const signatureKind = source.signatureKind;
    const signatureTypedText = source.signatureTypedText;
    for (const fieldId of initialsSummary.unfilledFieldIds) {
      props.onUpdateAnswer(fieldId, (prev) =>
        withPreservedCeremonyFieldValues(prev, {
          signaturePngDataUrl,
          ...(signatureKind ? { signatureKind } : {}),
          ...(signatureTypedText ? { signatureTypedText } : {}),
        }),
      );
    }
    advanceActiveFieldAfter(initialsSummary.unfilledFieldIds);
    toast(t('applyRemainingInitialsToast', { count: String(initialsSummary.unfilledFieldIds.length) }));
  };

  const handleApplySavedKit = () => {
    if (savedKitPlan.length === 0) return;
    for (const item of savedKitPlan) {
      props.onUpdateAnswer(item.fieldId, (prev) =>
        withPreservedCeremonyFieldValues(prev, {
          signaturePngDataUrl: item.pngDataUrl,
          ...(item.signatureKind ? { signatureKind: item.signatureKind } : {}),
          ...(item.signatureTypedText ? { signatureTypedText: item.signatureTypedText } : {}),
        }),
      );
    }
    advanceActiveFieldAfter(savedKitPlan.map((item) => item.fieldId));
    toast(t('savedKitAppliedToast', { count: String(savedKitPlan.length) }));
  };

  useEffect(() => {
    if (resolvedViewMode !== 'pdf' || !pendingScrollToPdfRef.current) return;
    pendingScrollToPdfRef.current = false;
    documentViewerRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }, [resolvedViewMode]);

  const handleProceedToPdfAndSign = () => {
    pendingScrollToPdfRef.current = true;
    setUserSelectedViewMode('pdf');
    const targetSig = mobileGroupedFields?.firstUnfilledSignField ?? null;
    if (targetSig) {
      const fieldDoc =
        packetDocuments.find((d) => (d.id ?? null) === (targetSig.documentId ?? doc1Id ?? null)) ??
        packetDocuments[0]!;
      const fieldDocKey = fieldDoc.id ?? 'doc-1';
      if (fieldDocKey !== resolvedDocKey || targetSig.pageNumber !== props.pageNumber) {
        selectDoc(fieldDocKey, targetSig.pageNumber);
      }
      setResolvedActiveFieldId(targetSig.id);
    }
  };

  const firstUnfilledSignatureFieldId = useMemo(
    () =>
      visibleFields.find((f) => f.fieldType === 'signature' && f.required && !isFieldFilled(f, answers[f.id], logicEval))?.id ??
      visibleFields.find((f) => f.fieldType === 'signature' && !isFieldFilled(f, answers[f.id], logicEval))?.id ??
      null,
    [visibleFields, answers, logicEval],
  );
  const firstUnfilledStampFieldId = useMemo(
    () =>
      visibleFields.find((f) => f.fieldType === 'stamp' && f.required && !isFieldFilled(f, answers[f.id], logicEval))?.id ??
      visibleFields.find((f) => f.fieldType === 'stamp' && !isFieldFilled(f, answers[f.id], logicEval))?.id ??
      null,
    [visibleFields, answers, logicEval],
  );

  return (
    <div
      className={cn(
        'space-y-4 overflow-x-clip',
        !isApproverCeremony ? 'pb-[calc(9.5rem+env(safe-area-inset-bottom))] sm:pb-8' : '',
        getReadabilityScaleClassName(readabilityScale),
      )}
      data-testid="sign-ceremony-ready"
      data-readability-scale={String(readabilityScale)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-border/80 bg-card/95 px-3 py-2.5 shadow-sm sm:px-4 sm:py-3">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
            <h1 className="min-w-0 truncate text-sm font-semibold text-foreground sm:text-base">{viewState.title}</h1>
            {isApproverCeremony ? (
              <Badge variant="brand" data-testid="ceremony-role-badge">
                {t('approverBadge')}
              </Badge>
            ) : null}
          </div>
          <p className="truncate text-xs text-muted-foreground">
            {viewState.signerName}
            {viewState.roleLabel ? ` · ${viewState.roleLabel}` : ''}
          </p>
          {viewState.delegatedFromName ? (
            <p className="truncate text-xs text-muted-foreground" data-testid="ceremony-delegated-from">
              {t('delegatedFromNotice', { name: viewState.delegatedFromName })}
            </p>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 sm:hidden"
            onClick={() => setMobileTermsOpen(true)}
            data-testid="ceremony-mobile-terms-btn"
          >
            {t('mobileTermsButton')}
          </Button>
          {viewState.commentsEnabled && !isInPerson && props.onCommentsOpenChange ? (
            <CeremonyCommentsTrigger
              count={(viewState.comments ?? []).length}
              open={Boolean(props.commentsOpen)}
              onToggle={() => props.onCommentsOpenChange?.(!props.commentsOpen)}
              buttonRef={props.commentsTriggerRef}
            />
          ) : null}
          {!isInPerson && props.onOpenQr ? (
            <Button
              ref={props.qrButtonRef}
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11"
              onClick={props.onOpenQr}
              data-testid="ceremony-qr-handoff-btn"
            >
              {tQr('ceremonyButton')}
            </Button>
          ) : null}
          {incompleteRequired.length > 0 ? (
            <>
              <Badge variant="warning" data-testid="ceremony-remaining-badge">
                {t('remainingFields', { count: String(incompleteRequired.length) })}
              </Badge>
              <Button
                type="button"
                size="sm"
                className={cn('min-h-11', !isApproverCeremony ? 'hidden sm:inline-flex' : '')}
                aria-keyshortcuts="Alt+N"
                onClick={triggerGuidedJump}
                data-testid="ceremony-jump-next"
              >
                {t('jumpNextRequiredButton')}
              </Button>
            </>
          ) : visibleFields.length > 0 || !isApproverCeremony ? (
            <Badge variant="success">
              {t('allDoneBadge')}
            </Badge>
          ) : null}
        </div>
      </div>

      <SignCeremonyStepper
        state={stepperState}
        onSelectStep={handleSelectStepperStep}
        onJumpToSharedSummary={hasSharedSummary ? handleJumpToSharedSummary : undefined}
      />

      <SignerPreSignChecklistBar
        state={presignChecklistState}
        onJumpNext={triggerGuidedJump}
        onToggleReadabilityScale={setReadabilityScale}
      />

      <CeremonyPreSignSummaryCard
        viewState={viewState}
        visibleFields={visibleFields}
        incompleteRequiredCount={incompleteRequired.length}
        isApproverCeremony={isApproverCeremony}
        computedPricingTotals={logicEval.computedPricingTables}
        onJumpNextRequired={!isApproverCeremony && incompleteRequired.length > 0 ? triggerGuidedJump : undefined}
        onOpenFullTerms={() => setMobileTermsOpen(true)}
      />

      {!isInPerson && viewState.sellerContact ? (
        <SellerContactStrip contact={viewState.sellerContact} />
      ) : null}

      {!isApproverCeremony ? (
        <div
          className="hidden sm:flex items-center justify-between gap-4 rounded-xl border border-border/80 bg-card/95 px-4 py-2.5 shadow-sm"
          data-testid="ceremony-desktop-guided-bar"
        >
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex items-center justify-between gap-2 text-xs">
                <div className="flex min-w-0 items-center gap-2">
                  <span className="truncate font-medium text-foreground" data-testid="ceremony-desktop-status">
                    {incompleteRequired.length === 0
                      ? t('guidedAllDoneStatus')
                      : t('mobileDockCounter', {
                          completed: String(completedRequiredCount),
                          total: String(totalRequiredCount),
                        })}
                  </span>
                  {totalRequiredCount > 0 ? (
                    <Badge
                      variant={incompleteRequired.length === 0 ? 'success' : 'secondary'}
                      className="shrink-0 tabular-nums"
                      data-testid="ceremony-required-progress-pill"
                    >
                      {t('requiredProgressPill', {
                        completed: String(completedRequiredCount),
                        total: String(totalRequiredCount),
                      })}
                    </Badge>
                  ) : null}
                </div>
                <span className="shrink-0 text-muted-foreground tabular-nums">{progressPercent}%</span>
              </div>
              <div
                role="progressbar"
                aria-valuenow={completedRequiredCount}
                aria-valuemin={0}
                aria-valuemax={Math.max(1, totalRequiredCount)}
                aria-label={t('mobileDockProgressAria', {
                  completed: String(completedRequiredCount),
                  total: String(totalRequiredCount),
                })}
                className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                data-testid="ceremony-desktop-progress"
              >
                <div
                  className="h-full rounded-full bg-primary transition-all"
                  style={{ width: `${progressPercent}%` }}
                />
              </div>
            </div>
          </div>

          {incompleteRequired.length > 0 ? (
            <div className="flex shrink-0 items-center gap-2">
              {missingSummary.totalMissing > 0 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 shrink-0 border-destructive/40 bg-destructive/10 px-2.5 text-xs text-destructive hover:bg-destructive/20 sm:min-h-9"
                  onClick={handleJumpToNextMissing}
                  data-testid="ceremony-desktop-missing-pill"
                >
                  {t('missingGuardCount', { count: String(missingSummary.totalMissing) })}
                </Button>
              ) : null}
              <Button
                type="button"
                size="sm"
                className="min-h-11 shrink-0"
                aria-keyshortcuts="Alt+N"
                onClick={triggerGuidedJump}
                data-testid="ceremony-desktop-next-btn"
              >
                {completedRequiredCount === 0 && !resolvedHasStarted
                  ? t('guidedStartSigning')
                  : t('guidedNextField', {
                      label: nextIncompleteLabel,
                      count: String(incompleteRequired.length),
                    })}
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              size="sm"
              className={cn('min-h-11 shrink-0', submitCtaBrand.className)}
              style={submitCtaBrand.style}
              {...(submitCtaBrand['data-sign-branded-cta'] ? { 'data-sign-branded-cta': submitCtaBrand['data-sign-branded-cta'] } : {})}
              loading={props.submitting}
              disabled={props.submitting}
              onClick={handleGuidedFinishClick}
              data-testid="ceremony-desktop-finish-btn"
            >
              {t('guidedReviewAndFinish')}
            </Button>
          )}
        </div>
      ) : null}

      <p
        role="status"
        aria-live="polite"
        className="sr-only"
        data-testid="ceremony-field-nav-status"
      >
        {fieldNavAnnouncement}
      </p>

      {!isApproverCeremony && initialsSummary.totalFields >= 2 ? (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2 shadow-sm sm:px-4"
          data-testid="ceremony-initials-bar"
        >
          <Badge
            variant={initialsSummary.donePages >= initialsSummary.totalPages ? 'success' : 'secondary'}
            className="text-xs tabular-nums"
            data-testid="ceremony-initials-counter"
          >
            {t('initialsCounter', {
              done: String(initialsSummary.donePages),
              total: String(initialsSummary.totalPages),
            })}
          </Badge>
          {initialsSummary.sourceAnswer?.signaturePngDataUrl && initialsSummary.unfilledFieldIds.length > 0 ? (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="min-h-11 shrink-0 text-xs"
              onClick={handleApplyRemainingInitials}
              data-testid="ceremony-apply-remaining-initials-btn"
            >
              {t('applyRemainingInitialsButton', {
                count: String(Math.max(1, initialsSummary.remainingPages)),
              })}
            </Button>
          ) : null}
        </div>
      ) : null}

      {savedKitPlan.length > 0 ? (
        <div
          className="flex flex-col gap-3 rounded-xl border border-border bg-card px-3 py-3 shadow-sm sm:flex-row sm:items-center sm:justify-between sm:px-4"
          data-testid="ceremony-saved-kit-bar"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <div className="min-w-0 space-y-0.5">
              <p className="text-sm font-semibold text-foreground">{t('savedKitTitle')}</p>
              <p className="text-xs text-muted-foreground">
                {t('savedKitHint', { count: String(savedKitPlan.length) })}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {savedKitSignature ? (
                <div className="flex h-10 w-20 items-center justify-center rounded border border-field-border bg-image-surface p-1">
                  <img
                    src={rawBase64ToPngDataUrl(savedKitSignature.signaturePngBase64)}
                    alt={t('savedSignatureLabel')}
                    className="max-h-full max-w-full object-contain"
                  />
                </div>
              ) : null}
              {savedKitInitials ? (
                <div className="flex h-10 w-16 items-center justify-center rounded border border-field-border bg-image-surface p-1">
                  <img
                    src={rawBase64ToPngDataUrl(savedKitInitials.signaturePngBase64)}
                    alt={t('savedInitialsLabel')}
                    className="max-h-full max-w-full object-contain"
                  />
                </div>
              ) : null}
              {hasVisibleStampField && activeSavedStamps.length > 0 ? (
                <div className="flex items-center gap-2">
                  {selectedKitStamp ? (
                    <div className="flex h-10 w-14 items-center justify-center rounded border border-field-border bg-image-surface p-1">
                      <img
                        src={rawBase64ToPngDataUrl(selectedKitStamp.stampPngBase64)}
                        alt={selectedKitStamp.name}
                        className="max-h-full max-w-full object-contain"
                      />
                    </div>
                  ) : null}
                  {activeSavedStamps.length > 1 ? (
                    <NativeSelect
                      aria-label={t('savedKitStampSelectLabel')}
                      className="min-h-11 w-40"
                      value={selectedKitStamp?.id ?? ''}
                      onChange={(e) => setSelectedKitStampId(e.target.value)}
                      data-testid="ceremony-saved-kit-stamp-select"
                    >
                      {activeSavedStamps.map((stamp) => (
                        <NativeSelectOption key={stamp.id} value={stamp.id}>
                          {stamp.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          <Button
            type="button"
            size="sm"
            className="min-h-11 shrink-0"
            onClick={handleApplySavedKit}
            data-testid="ceremony-apply-saved-kit-btn"
          >
            {t('applySavedKitButton')}
          </Button>
        </div>
      ) : null}

      {viewState.message ? (
        <div
          className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm text-foreground"
          data-testid="ceremony-sender-message"
        >
          <p className="text-xs font-medium text-muted-foreground">{t('senderMessageLabel')}</p>
          <p className="mt-0.5 whitespace-pre-wrap break-words">{viewState.message}</p>
        </div>
      ) : null}

      {viewState.sharedSummary ? (
        <div
          ref={sharedSummaryRef}
          tabIndex={-1}
          data-testid="ceremony-shared-summary-section"
          className={cn(
            'scroll-mt-36 rounded-xl transition-shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 sm:scroll-mt-28',
            sharedSummaryHighlighted ? 'ring-2 ring-primary ring-offset-2' : '',
          )}
        >
          <CounterpartySummaryBanner
            sharedSummary={viewState.sharedSummary}
            pageCount={packetDocuments[0]?.pageCount ?? viewState.pageCount}
            onJumpToPage={(page) => {
              if (mobileFormActive) {
                pendingScrollToPdfRef.current = true;
                setUserSelectedViewMode('pdf');
              }
              jumpToCounterpartySummaryPage(selectDoc, doc1Id, page);
            }}
          />
        </div>
      ) : null}

      {viewState.installments && viewState.installments.length > 0 ? (
        <PublicInstallmentScheduleCard
          installments={viewState.installments}
          bank={viewState.installmentBank ?? null}
        />
      ) : null}

      {props.loadingPdf ? <ListSkeleton rows={3} /> : null}
      {props.pdfError ? <ErrorText>{props.pdfError}</ErrorText> : null}

      {mobileFormEligible ? (
        <CeremonyMobileModeToggle
          mode={resolvedViewMode}
          onModeChange={(nextMode) => {
            if (nextMode === 'pdf') {
              pendingScrollToPdfRef.current = true;
            }
            setUserSelectedViewMode(nextMode);
          }}
        />
      ) : null}

      {mobileFormActive && mobileGroupedFields ? (
        <CeremonyMobileFormSheet
          sheetRef={(el) => {
            mobileFormSheetRef.current = el;
          }}
          viewState={viewState}
          grouped={mobileGroupedFields}
          answers={answers}
          logicEval={logicEval}
          activeFieldId={resolvedActiveFieldId}
          validationTriggered={resolvedValidationTriggered}
          missingReasonByFieldId={missingReasonByFieldId}
          uploadingFieldIds={props.uploadingFieldIds}
          attachmentErrors={props.attachmentErrors}
          attachmentPreviews={props.attachmentPreviews}
          imageErrors={imageErrors}
          imageProcessingId={imageProcessingId}
          ctaBrandClassName={submitCtaBrand.className}
          ctaBrandStyle={submitCtaBrand.style}
          onActiveFieldChange={setResolvedActiveFieldId}
          onUpdateAnswer={props.onUpdateAnswer}
          onAdvanceField={advanceActiveFieldAfter}
          onUploadAttachment={props.onUploadAttachment}
          onInlineImagePick={(fieldId, file) => void handleInlineImagePick(fieldId, file)}
          onClearImageError={(fieldId) => setImageErrors((prev) => ({ ...prev, [fieldId]: null }))}
          onProceedToPdfAndSign={handleProceedToPdfAndSign}
          setFieldCardRef={(fieldId, el) => {
            localFieldCardRefs.current[fieldId] = el;
            props.setFieldCardRef?.(fieldId, el);
          }}
        />
      ) : (
      <>
      {mobileFormEligible && resolvedViewMode === 'pdf' ? (
        <CeremonyMobileStep2QuickBar
          hasSavedKit={savedKitPlan.length > 0}
          onApplySavedKit={handleApplySavedKit}
          unfilledSignatureFieldId={firstUnfilledSignatureFieldId}
          unfilledInitialsCount={initialsSummary.unfilledFieldIds.length}
          canApplyRemainingInitials={Boolean(
            initialsSummary.sourceAnswer?.signaturePngDataUrl && initialsSummary.unfilledFieldIds.length > 0,
          )}
          firstUnfilledInitialsFieldId={initialsSummary.unfilledFieldIds[0] ?? null}
          unfilledStampFieldId={firstUnfilledStampFieldId}
          onOpenPad={(fieldId) => props.onOpenPad(fieldId)}
          onApplyRemainingInitials={handleApplyRemainingInitials}
          onBackToForm={() => setUserSelectedViewMode('form')}
          ctaBrandClassName={submitCtaBrand.className}
          ctaBrandStyle={submitCtaBrand.style}
        />
      ) : null}

      {(() => {
        if (packetDocuments.length <= 1) return null;
        const packetTabItems = packetDocuments.map((doc) => {
          const docId = doc.id ?? null;
          const allDocFieldsCount = viewState.fields.filter((f) => (f.documentId ?? doc1Id ?? null) === docId).length;
          const docFields = visibleFields.filter((f) => (f.documentId ?? doc1Id ?? null) === docId);
          const requiredDocsFields = docFields.filter((f) => f.required);
          const missingCount = docFields.filter((f) => !isFieldComplete(f, answers[f.id], logicEval)).length;
          const introDeck = isIntroDeckPacketDoc(doc) && allDocFieldsCount === 0;
          return {
            key: doc.id ?? 'doc-1',
            documentId: doc.id,
            docIndex: doc.docIndex,
            title: doc.title,
            pageCount: doc.pageCount,
            remainingRequiredCount: missingCount,
            totalRequiredCount: requiredDocsFields.length,
            packetRole: introDeck
              ? ('intro_deck' as const)
              : doc.packetRole === 'appendix'
                ? ('appendix' as const)
                : ('contract' as const),
            isReadOnly: introDeck,
          };
        });
        const activeIsIntroDeck = packetTabItems.some(
          (item) => item.key === (activeDoc.id ?? 'doc-1') && item.isReadOnly,
        );
        return (
          <>
            <SignPacketTabs
              idPrefix={packetPanelId}
              panelId={packetPanelId}
              items={packetTabItems}
              activeKey={activeDoc.id ?? 'doc-1'}
              onSelect={(key) => selectDoc(key, 1)}
            />
            {activeIsIntroDeck ? (
              <div
                role="note"
                className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground [overflow-wrap:anywhere]"
                data-testid="sign-packet-intro-deck-notice"
              >
                {tPacket('introDeckNotice')}
              </div>
            ) : null}
          </>
        );
      })()}

      <div
        ref={documentViewerRef}
        tabIndex={-1}
        className="scroll-mt-36 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 sm:scroll-mt-28"
      >
      <PdfCanvasViewer
        panelId={packetDocuments.length > 1 ? packetPanelId : undefined}
        panelRole={packetDocuments.length > 1 ? 'tabpanel' : undefined}
        panelAriaLabelledBy={
          packetDocuments.length > 1 ? `${packetPanelId}-tab-${activeDoc.id ?? 'doc-1'}` : undefined
        }
        pdfBytes={props.pdfBytes}
        pageNumber={props.pageNumber}
        pageCount={Math.max(1, activeDoc.pageCount)}
        scale={props.scale}
        onPageChange={props.onPageChange}
        onScaleChange={props.onScaleChange}
        onRenderStatusChange={props.onRenderStatusChange}
        renderOverlay={(page) => (
          <div className="pointer-events-none relative h-full w-full">
            {visibleFields
              .filter(
                (field) =>
                  (field.documentId ?? doc1Id ?? null) === (activeDoc.id ?? null) && field.pageNumber === page,
              )
              .map((field) => {
                const answer = answers[field.id];
                const filled = isFieldFilled(field, answer, logicEval);
                const formulaValue =
                  field.fieldType === 'formula' && field.formula && logicEval.computedFormulas[field.id] !== undefined
                    ? formatSignNumericValue(logicEval.computedFormulas[field.id]!, {
                        decimals: field.formula.decimals,
                        currency: field.formula.currency ?? 'VND',
                      })
                    : null;
                const pricingComputed =
                  field.fieldType === 'pricing_table' ? logicEval.computedPricingTables[field.id] : undefined;
                const pricingOverlayLabel = pricingComputed
                  ? `${pricingComputed.packageName} · ${formatSignNumericValue(pricingComputed.grandTotal, { decimals: 0, currency: 'VND' })}`
                  : null;
                const isSig =
                  field.fieldType === 'signature' || field.fieldType === 'initials' || field.fieldType === 'stamp';
                const isActive = resolvedActiveFieldId === field.id;
                const isMissingHighlighted = Boolean(
                  resolvedValidationTriggered && !filled && missingReasonByFieldId.has(field.id),
                );
                return (
                  <button
                    key={field.id}
                    ref={(el) => {
                      localOverlayFieldRefs.current[field.id] = el;
                      props.setOverlayFieldRef?.(field.id, el);
                    }}
                    type="button"
                    data-testid={`ceremony-overlay-field-${field.id}`}
                    data-active={isActive ? 'true' : undefined}
                    aria-invalid={isMissingHighlighted ? 'true' : undefined}
                    data-missing-highlight={isMissingHighlighted ? 'true' : undefined}
                    onClick={() => {
                      setResolvedActiveFieldId(field.id);
                      if (isSig && !isApproverCeremony) {
                        props.onOpenPad(field.id);
                      } else {
                        const inputEl = document.getElementById(
                          field.fieldType === 'checkbox'
                            ? `ceremony-field-checkbox-${field.id}`
                            : `ceremony-field-input-${field.id}`,
                        );
                        inputEl?.focus();
                      }
                    }}
                    style={{
                      left: `${field.xNorm * 100}%`,
                      top: `${field.yNorm * 100}%`,
                      width: `${field.wNorm * 100}%`,
                      height: `${field.hNorm * 100}%`,
                    }}
                    className={cn(
                      'pointer-events-auto absolute flex items-center justify-center rounded border-2 p-1 text-xs font-medium transition-shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1',
                      isMissingHighlighted
                        ? 'border-destructive bg-destructive/10 text-destructive ring-2 ring-destructive/40'
                        : filled
                          ? 'border-success bg-success/10 text-success'
                          : 'border-primary bg-primary/10 text-primary',
                      !isMissingHighlighted && isActive ? 'ring-2 ring-primary ring-offset-2' : '',
                    )}
                  >
                    {answer?.signaturePngDataUrl ? (
                      <img
                        src={answer.signaturePngDataUrl}
                        alt={tField(`types.${field.fieldType}`)}
                        className="max-h-full max-w-full object-contain"
                      />
                    ) : (
                      <span className="truncate">
                        {field.fieldType === 'attachment'
                          ? answer?.attachment?.filename ||
                            field.attachment?.filename ||
                            (field.label || tField('types.attachment'))
                          : field.fieldType === 'pricing_table'
                            ? (pricingOverlayLabel ?? (field.label || tField('types.pricing_table')))
                            : answer?.valueText ||
                            (field.fieldType === 'checkbox'
                              ? answer?.valueChecked
                                ? t('filledMark')
                                : field.label || tField('types.checkbox')
                              : field.fieldType === 'formula'
                                ? (formulaValue ?? (field.label || tField('types.formula')))
                                : field.fieldType === 'initials'
                                  ? t('tapToInitial')
                                : field.fieldType === 'stamp'
                                  ? t('tapToStamp')
                                : isSig
                                  ? t('tapToSign')
                                  : field.label || tField(`types.${field.fieldType}`))}
                      </span>
                    )}
                  </button>
                );
              })}
          </div>
        )}
      />
      </div>

      {isApproverCeremony ? (
        <Card data-testid="ceremony-approver-card">
          <CardContent className="p-4 text-sm text-foreground">{t('approverGuidance')}</CardContent>
        </Card>
      ) : null}

      {(() => {
        const visibleAttachmentFields = visibleFields.filter((f) => f.fieldType === 'attachment');
        if (visibleAttachmentFields.length === 0) return null;
        const uploadedAttachmentCount = visibleAttachmentFields.filter((f) =>
          isFieldFilled(f, answers[f.id], logicEval),
        ).length;
        const firstMissingAttachment =
          visibleAttachmentFields.find((f) => f.required && !isFieldFilled(f, answers[f.id], logicEval)) ??
          visibleAttachmentFields.find((f) => !isFieldFilled(f, answers[f.id], logicEval)) ??
          null;
        const allAttachmentsDone = uploadedAttachmentCount === visibleAttachmentFields.length;
        return (
          <Card data-testid="ceremony-attachment-checklist-card">
            <CardHeader className="pb-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0 space-y-1">
                  <CardTitle className="text-sm">{t('attachmentChecklistTitle')}</CardTitle>
                  <p className="text-xs text-muted-foreground">{t('attachmentChecklistSubtitle')}</p>
                  <div
                    className="inline-flex items-center gap-1.5 rounded-md border border-primary/25 bg-primary/5 px-2.5 py-1 text-xs font-medium text-foreground"
                    data-testid="ceremony-attachment-watermark-badge"
                  >
                    <svg
                      viewBox="0 0 20 20"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth={1.8}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-primary"
                    >
                      <path d="M10 2.5 4 5v4.5c0 3.7 2.5 6.9 6 8 3.5-1.1 6-4.3 6-8V5l-6-2.5Z" />
                      <path d="m7.5 10 1.8 1.8 3.4-3.6" />
                    </svg>
                    <span>{t('attachmentWatermarkReassurance')}</span>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge
                    variant={allAttachmentsDone ? 'success' : 'secondary'}
                    data-testid="ceremony-attachment-checklist-progress"
                  >
                    {t('attachmentChecklistProgress', {
                      uploaded: String(uploadedAttachmentCount),
                      total: String(visibleAttachmentFields.length),
                    })}
                  </Badge>
                  {firstMissingAttachment ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11 text-xs sm:min-h-8"
                      onClick={() => {
                        setResolvedActiveFieldId(firstMissingAttachment.id);
                        const inputBtn = document.getElementById(`ceremony-field-input-${firstMissingAttachment.id}`);
                        inputBtn?.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
                        inputBtn?.focus?.();
                      }}
                      data-testid="ceremony-attachment-jump-missing"
                    >
                      {t('attachmentChecklistJumpMissing')}
                    </Button>
                  ) : null}
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-3">
              {visibleAttachmentFields.map((field) => {
                const answer = answers[field.id];
                const filled = isFieldFilled(field, answer, logicEval);
                const fieldLabel = field.label || tField('types.attachment');
                const isActiveCard = resolvedActiveFieldId === field.id;
                const missingReason = missingReasonByFieldId.get(field.id);
                const isMissingHighlighted = Boolean(resolvedValidationTriggered && !filled && missingReason);
                const isUploading = Boolean(props.uploadingFieldIds?.[field.id]);
                const currentAttachment = answer?.attachment ?? field.attachment ?? null;
                const fieldAttachmentError = props.attachmentErrors?.[field.id] ?? null;
                const localPreviewUrl = props.attachmentPreviews?.[field.id] ?? null;
                return (
                  <div
                    key={field.id}
                    ref={(el) => {
                      localFieldCardRefs.current[field.id] = el;
                      props.setFieldCardRef?.(field.id, el);
                    }}
                    tabIndex={-1}
                    data-testid={`ceremony-field-card-${field.id}`}
                    data-active={isActiveCard ? 'true' : undefined}
                    aria-invalid={isMissingHighlighted ? 'true' : undefined}
                    data-missing-highlight={isMissingHighlighted ? 'true' : undefined}
                    className={cn(
                      'flex flex-col gap-2.5 rounded-lg border p-3 transition-all sm:flex-row sm:items-start sm:justify-between',
                      isMissingHighlighted
                        ? 'border-destructive bg-destructive/10 ring-2 ring-destructive/40'
                        : filled
                          ? 'border-success/30 bg-success/5'
                          : field.required
                            ? 'border-primary/30 bg-card'
                            : 'border-border bg-card',
                      !isMissingHighlighted && isActiveCard ? 'ring-2 ring-primary ring-offset-2' : '',
                    )}
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        {filled ? (
                          <svg
                            viewBox="0 0 20 20"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth={2}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                            className="size-4 shrink-0 text-success"
                          >
                            <path d="m4.5 10.5 3.5 3.5 7.5-7.5" />
                          </svg>
                        ) : field.required ? (
                          <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-primary" />
                        ) : null}
                        <span
                          className={cn('text-sm font-medium', filled ? 'text-muted-foreground' : 'text-foreground')}
                        >
                          {fieldLabel}
                        </span>
                        <Badge variant={filled ? 'success' : field.required ? 'warning' : 'outline'}>
                          {filled
                            ? t('attachmentStatusUploaded')
                            : field.required
                              ? tField('requiredToggle')
                              : tField('optionalBadge')}
                        </Badge>
                      </div>
                      <p className="text-xs text-muted-foreground">{t('attachmentAcceptHint')}</p>
                      <p
                        className="text-xs font-medium text-primary"
                        data-testid={`ceremony-attachment-watermark-hint-${field.id}`}
                      >
                        {t('attachmentWatermarkShortNote')}
                      </p>
                      {isMissingHighlighted && missingReason ? (
                        <p
                          id={`ceremony-field-error-${field.id}`}
                          className="text-xs font-medium text-destructive"
                          data-testid={`ceremony-field-error-${field.id}`}
                        >
                          {t(MISSING_REASON_I18N_KEY[missingReason])}
                        </p>
                      ) : null}
                    </div>

                    <div className="w-full space-y-2 sm:max-w-xs" data-testid={`ceremony-attachment-${field.id}`}>
                      <input
                        id={`ceremony-camera-picker-${field.id}`}
                        type="file"
                        tabIndex={-1}
                        aria-hidden="true"
                        accept="image/jpeg,image/png"
                        capture="environment"
                        disabled={isUploading}
                        className="sr-only"
                        onChange={(e) => {
                          const picked = e.currentTarget.files?.[0];
                          e.currentTarget.value = '';
                          if (picked) {
                            props.onUploadAttachment?.(field.id, picked);
                          }
                        }}
                        data-testid={`ceremony-attachment-camera-input-${field.id}`}
                      />
                      <input
                        id={`ceremony-file-picker-${field.id}`}
                        type="file"
                        tabIndex={-1}
                        aria-hidden="true"
                        accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg"
                        disabled={isUploading}
                        className="sr-only"
                        onChange={(e) => {
                          const picked = e.currentTarget.files?.[0];
                          e.currentTarget.value = '';
                          if (picked) {
                            props.onUploadAttachment?.(field.id, picked);
                          }
                        }}
                        data-testid={`ceremony-attachment-input-${field.id}`}
                      />
                      <div className="flex flex-col gap-1.5 sm:flex-row">
                        <Button
                          id={`ceremony-field-input-${field.id}`}
                          type="button"
                          variant={currentAttachment ? 'outline' : 'default'}
                          className="min-h-11 w-full flex-1"
                          loading={isUploading}
                          aria-invalid={isMissingHighlighted ? true : undefined}
                          aria-describedby={isMissingHighlighted ? `ceremony-field-error-${field.id}` : undefined}
                          aria-label={`${fieldLabel} - ${
                            isUploading
                              ? t('attachmentUploading')
                              : currentAttachment
                                ? t('attachmentRetakeButton')
                                : t('attachmentCameraButton')
                          }`}
                          onClick={() => document.getElementById(`ceremony-camera-picker-${field.id}`)?.click()}
                          data-testid={`ceremony-attachment-camera-btn-${field.id}`}
                        >
                          {isUploading
                            ? t('attachmentUploading')
                            : currentAttachment
                              ? t('attachmentRetakeButton')
                              : t('attachmentCameraButton')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          className="min-h-11 w-full flex-1"
                          disabled={isUploading}
                          aria-label={`${fieldLabel} - ${
                            currentAttachment ? t('attachmentReplaceButton') : t('attachmentPickFileButton')
                          }`}
                          onClick={() => document.getElementById(`ceremony-file-picker-${field.id}`)?.click()}
                          data-testid={`ceremony-attachment-btn-${field.id}`}
                        >
                          {currentAttachment ? t('attachmentReplaceButton') : t('attachmentPickFileButton')}
                        </Button>
                      </div>
                      {localPreviewUrl ? (
                        <img
                          src={localPreviewUrl}
                          alt={fieldLabel}
                          className="max-h-40 w-full rounded-md border border-border bg-card object-contain"
                          data-testid={`ceremony-attachment-preview-${field.id}`}
                        />
                      ) : null}
                      {currentAttachment ? (
                        <div
                          className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs"
                          data-testid={`ceremony-attachment-summary-${field.id}`}
                        >
                          <p className="truncate font-medium text-foreground">{currentAttachment.filename}</p>
                          {currentAttachment.sha256 ? (
                            <p className="truncate font-mono text-xs text-muted-foreground">
                              SHA-256: {currentAttachment.sha256.slice(0, 16)}...
                            </p>
                          ) : null}
                        </div>
                      ) : null}
                      {fieldAttachmentError ? <ErrorText>{fieldAttachmentError}</ErrorText> : null}
                    </div>
                  </div>
                );
              })}
            </CardContent>
          </Card>
        );
      })()}

      {visibleFields.some((f) => f.fieldType !== 'attachment') ? (
        <div
          ref={fieldsSectionRef}
          tabIndex={-1}
          className="scroll-mt-36 rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 sm:scroll-mt-28"
        >
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">{tField('paletteTitle')}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {visibleFields
              .filter((f) => f.fieldType !== 'attachment')
              .map((field) => {
              const answer = answers[field.id];
              const complete = isFieldComplete(field, answer, logicEval);
              const filled = isFieldFilled(field, answer, logicEval);
              const formulaErr = field.fieldType === 'formula' ? logicEval.formulaErrors[field.id] : undefined;
              const formulaDisplay =
                field.fieldType === 'formula' && field.formula && logicEval.computedFormulas[field.id] !== undefined
                  ? formatSignNumericValue(logicEval.computedFormulas[field.id]!, {
                      decimals: field.formula.decimals,
                      currency: field.formula.currency ?? 'VND',
                    })
                  : null;
              const isSig =
                field.fieldType === 'signature' || field.fieldType === 'initials' || field.fieldType === 'stamp';
              const fieldLabel = field.label || tField(`types.${field.fieldType}`);
              const quickSavedSig =
                field.fieldType === 'signature' || field.fieldType === 'initials'
                  ? (props.savedSignatures ?? []).find((item) => item.kind === field.fieldType) ?? null
                  : null;
              const isActiveCard = resolvedActiveFieldId === field.id;
              const missingReason = missingReasonByFieldId.get(field.id);
              const isMissingHighlighted = Boolean(resolvedValidationTriggered && !filled && missingReason);
              return (
                <div
                  key={field.id}
                  ref={(el) => {
                    localFieldCardRefs.current[field.id] = el;
                    props.setFieldCardRef?.(field.id, el);
                  }}
                  tabIndex={-1}
                  data-testid={`ceremony-field-card-${field.id}`}
                  data-active={isActiveCard ? 'true' : undefined}
                  aria-invalid={isMissingHighlighted ? 'true' : undefined}
                  data-missing-highlight={isMissingHighlighted ? 'true' : undefined}
                  className={cn(
                    'flex flex-col gap-2.5 rounded-lg border p-3 transition-all sm:flex-row sm:items-center sm:justify-between',
                    isMissingHighlighted
                      ? 'border-destructive bg-destructive/10 ring-2 ring-destructive/40'
                      : filled
                        ? 'border-success/30 bg-success/5'
                        : field.required
                          ? 'border-primary/30 bg-card'
                          : 'border-border bg-card',
                    !isMissingHighlighted && isActiveCard ? 'ring-2 ring-primary ring-offset-2' : '',
                  )}
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      {filled ? (
                        <svg
                          viewBox="0 0 20 20"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth={2}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                          className="size-4 shrink-0 text-success"
                        >
                          <path d="m4.5 10.5 3.5 3.5 7.5-7.5" />
                        </svg>
                      ) : field.required ? (
                        <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-primary" />
                      ) : null}
                      <span className={cn('text-sm font-medium', filled ? 'text-muted-foreground' : 'text-foreground')}>
                        {fieldLabel}
                      </span>
                      <Badge variant={filled ? 'success' : 'outline'}>
                        {filled
                          ? field.fieldType === 'stamp'
                            ? t('stampedMark')
                            : isSig
                              ? t('signedMark')
                              : t('filledMark')
                          : field.required
                            ? tField('requiredToggle')
                            : tField('optionalBadge')}
                      </Badge>
                    </div>
                    <span className="text-xs text-muted-foreground">
                      {(() => {
                        const fieldDoc =
                          packetDocuments.find((d) => (d.id ?? null) === (field.documentId ?? doc1Id ?? null)) ??
                          activeDoc;
                        const pageLabel = tField('pageNav', {
                          current: String(field.pageNumber),
                          total: String(Math.max(1, fieldDoc.pageCount)),
                        });
                        return packetDocuments.length > 1 ? (
                          <button
                            type="button"
                            className="inline-flex min-h-11 items-center underline decoration-dotted underline-offset-2 hover:text-foreground"
                            onClick={() => selectDoc(fieldDoc.id ?? 'doc-1', field.pageNumber)}
                          >
                            {tPacket('docTabLabel', {
                              index: String(fieldDoc.docIndex),
                              title: fieldDoc.title,
                            })}{' '}
                            · {pageLabel}
                          </button>
                        ) : (
                          pageLabel
                        );
                      })()}
                    </span>
                    {isMissingHighlighted && missingReason ? (
                      <p
                        id={`ceremony-field-error-${field.id}`}
                        className="mt-1 text-xs font-medium text-destructive"
                        data-testid={`ceremony-field-error-${field.id}`}
                      >
                        {t(MISSING_REASON_I18N_KEY[missingReason])}
                      </p>
                    ) : null}
                  </div>

                  {isSig ? (
                    <div className="flex flex-wrap items-center gap-2">
                      {quickSavedSig && !answer?.signaturePngDataUrl ? (
                        <Button
                          type="button"
                          variant="secondary"
                          className="min-h-11"
                          onClick={() => {
                            const pngDataUrl = rawBase64ToPngDataUrl(quickSavedSig.signaturePngBase64);
                            if (!pngDataUrl) return;
                            const targets =
                              field.fieldType === 'initials'
                                ? viewState.fields.filter((f) => f.fieldType === 'initials')
                                : [field];
                            for (const target of targets) {
                              props.onUpdateAnswer(target.id, (prev) =>
                                withPreservedCeremonyFieldValues(prev, {
                                  signaturePngDataUrl: pngDataUrl,
                                  signatureKind: quickSavedSig.signatureKind === 'type' ? 'typed' : 'drawn',
                                  ...(quickSavedSig.signatureTypedText
                                    ? { signatureTypedText: quickSavedSig.signatureTypedText }
                                    : {}),
                                }),
                              );
                            }
                            advanceActiveFieldAfter(targets.map((target) => target.id));
                          }}
                          data-testid={`ceremony-quick-saved-btn-${field.id}`}
                        >
                          {t('useSavedSignature')}
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        variant={complete ? 'outline' : 'default'}
                        className="min-h-11 scroll-mt-24 scroll-mb-32"
                        aria-invalid={isMissingHighlighted ? true : undefined}
                        aria-describedby={isMissingHighlighted ? `ceremony-field-error-${field.id}` : undefined}
                        onClick={() => props.onOpenPad(field.id)}
                        data-testid={`ceremony-sign-btn-${field.id}`}
                      >
                        {answer?.signaturePngDataUrl
                          ? field.fieldType === 'stamp'
                            ? t('stampedMark')
                            : t('signedMark')
                          : field.fieldType === 'initials'
                            ? t('tapToInitial')
                            : field.fieldType === 'stamp'
                              ? t('tapToStamp')
                              : t('tapToSign')}
                      </Button>
                    </div>
                  ) : field.fieldType === 'checkbox' ? (
                    <label
                      htmlFor={`ceremony-field-checkbox-${field.id}`}
                      className="flex min-h-11 cursor-pointer items-center gap-2 text-sm"
                    >
                      <Checkbox
                        id={`ceremony-field-checkbox-${field.id}`}
                        checked={Boolean(answer?.valueChecked)}
                        aria-invalid={isMissingHighlighted ? true : undefined}
                        aria-describedby={isMissingHighlighted ? `ceremony-field-error-${field.id}` : undefined}
                        onCheckedChange={(checked) => {
                          const nextChecked = Boolean(checked);
                          props.onUpdateAnswer(field.id, (prev) => ({ ...prev, valueChecked: nextChecked }));
                          if (nextChecked) {
                            advanceActiveFieldAfter([field.id]);
                          }
                        }}
                      />
                      <span>{field.label || t('checkboxLabel')}</span>
                    </label>
                  ) : field.fieldType === 'dropdown' ? (
                    <div className="w-full sm:max-w-xs">
                      <Label htmlFor={`ceremony-field-input-${field.id}`} className="sr-only">
                        {fieldLabel}
                      </Label>
                      <NativeSelect
                        id={`ceremony-field-input-${field.id}`}
                        className="min-h-11 w-full"
                        aria-invalid={isMissingHighlighted ? true : undefined}
                        aria-describedby={isMissingHighlighted ? `ceremony-field-error-${field.id}` : undefined}
                        value={answer?.valueText ?? ''}
                        onChange={(e) => {
                          const val = e.target.value;
                          props.onUpdateAnswer(field.id, (prev) => ({ ...prev, valueText: val }));
                          if (val.trim()) {
                            advanceActiveFieldAfter([field.id]);
                          }
                        }}
                        data-testid={`ceremony-dropdown-${field.id}`}
                      >
                        <NativeSelectOption value="">{t('dropdownPlaceholder')}</NativeSelectOption>
                        {(Array.isArray(field.options) ? field.options : []).map((opt) => (
                          <NativeSelectOption key={opt} value={opt}>
                            {opt}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>
                  ) : field.fieldType === 'radio' ? (
                    <fieldset
                      role="radiogroup"
                      aria-labelledby={`ceremony-radiogroup-legend-${field.id}`}
                      aria-invalid={isMissingHighlighted ? true : undefined}
                      aria-describedby={isMissingHighlighted ? `ceremony-field-error-${field.id}` : undefined}
                      className="w-full sm:max-w-xs"
                      data-testid={`ceremony-radiogroup-${field.id}`}
                    >
                      <legend id={`ceremony-radiogroup-legend-${field.id}`} className="sr-only">
                        {fieldLabel}
                      </legend>
                      <div className="space-y-1.5">
                        {(Array.isArray(field.options) ? field.options : []).map((opt, idx) => {
                          const radioId =
                            idx === 0 ? `ceremony-field-input-${field.id}` : `ceremony-field-radio-${field.id}-${idx}`;
                          const checked = answer?.valueText === opt;
                          return (
                            <label
                              key={opt}
                              htmlFor={radioId}
                              className={cn(
                                'flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md border px-3 py-2 text-sm transition-colors',
                                checked
                                  ? 'border-primary bg-primary/5 font-medium text-foreground'
                                  : 'border-border bg-card text-foreground',
                              )}
                            >
                              <input
                                id={radioId}
                                type="radio"
                                name={`ceremony-radio-${field.id}`}
                                value={opt}
                                checked={checked}
                                onChange={() => {
                                  props.onUpdateAnswer(field.id, (prev) => ({ ...prev, valueText: opt }));
                                  advanceActiveFieldAfter([field.id]);
                                }}
                                className="size-4 shrink-0 accent-primary"
                              />
                              <span className="min-w-0 break-words">{opt}</span>
                            </label>
                          );
                        })}
                      </div>
                    </fieldset>
                  ) : field.fieldType === 'attachment' ? (
                    <div className="w-full space-y-2 sm:max-w-xs" data-testid={`ceremony-attachment-${field.id}`}>
                      {(() => {
                        const isUploading = Boolean(props.uploadingFieldIds?.[field.id]);
                        const currentAttachment = answer?.attachment ?? field.attachment ?? null;
                        const fieldAttachmentError = props.attachmentErrors?.[field.id] ?? null;
                        const localPreviewUrl = props.attachmentPreviews?.[field.id] ?? null;
                        return (
                          <>
                            <input
                              id={`ceremony-camera-picker-${field.id}`}
                              type="file"
                              tabIndex={-1}
                              aria-hidden="true"
                              accept="image/jpeg,image/png"
                              capture="environment"
                              disabled={isUploading}
                              className="sr-only"
                              onChange={(e) => {
                                const picked = e.currentTarget.files?.[0];
                                e.currentTarget.value = '';
                                if (picked) {
                                  props.onUploadAttachment?.(field.id, picked);
                                }
                              }}
                              data-testid={`ceremony-attachment-camera-input-${field.id}`}
                            />
                            <input
                              id={`ceremony-file-picker-${field.id}`}
                              type="file"
                              tabIndex={-1}
                              aria-hidden="true"
                              accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg"
                              disabled={isUploading}
                              className="sr-only"
                              onChange={(e) => {
                                const picked = e.currentTarget.files?.[0];
                                e.currentTarget.value = '';
                                if (picked) {
                                  props.onUploadAttachment?.(field.id, picked);
                                }
                              }}
                              data-testid={`ceremony-attachment-input-${field.id}`}
                            />
                            <div className="flex flex-col gap-1.5">
                              <Button
                                id={`ceremony-field-input-${field.id}`}
                                type="button"
                                variant={currentAttachment ? 'outline' : 'default'}
                                className="min-h-11 w-full"
                                loading={isUploading}
                                aria-label={`${fieldLabel} - ${
                                  isUploading
                                    ? t('attachmentUploading')
                                    : currentAttachment
                                      ? t('attachmentRetakeButton')
                                      : t('attachmentCameraButton')
                                }`}
                                onClick={() => document.getElementById(`ceremony-camera-picker-${field.id}`)?.click()}
                                data-testid={`ceremony-attachment-camera-btn-${field.id}`}
                              >
                                {isUploading
                                  ? t('attachmentUploading')
                                  : currentAttachment
                                    ? t('attachmentRetakeButton')
                                    : t('attachmentCameraButton')}
                              </Button>
                              <Button
                                type="button"
                                variant="outline"
                                className="min-h-11 w-full"
                                disabled={isUploading}
                                aria-label={`${fieldLabel} - ${
                                  currentAttachment ? t('attachmentReplaceButton') : t('attachmentPickFileButton')
                                }`}
                                onClick={() => document.getElementById(`ceremony-file-picker-${field.id}`)?.click()}
                                data-testid={`ceremony-attachment-btn-${field.id}`}
                              >
                                {currentAttachment ? t('attachmentReplaceButton') : t('attachmentPickFileButton')}
                              </Button>
                            </div>
                            {localPreviewUrl ? (
                              <img
                                src={localPreviewUrl}
                                alt={fieldLabel}
                                className="max-h-40 w-full rounded-md border border-border bg-card object-contain"
                                data-testid={`ceremony-attachment-preview-${field.id}`}
                              />
                            ) : null}
                            {currentAttachment ? (
                              <div
                                className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs"
                                data-testid={`ceremony-attachment-summary-${field.id}`}
                              >
                                <p className="truncate font-medium text-foreground">{currentAttachment.filename}</p>
                                {currentAttachment.sha256 ? (
                                  <p className="truncate font-mono text-xs text-muted-foreground">
                                    SHA-256: {currentAttachment.sha256.slice(0, 16)}...
                                  </p>
                                ) : null}
                              </div>
                            ) : (
                              <p className="text-xs text-muted-foreground">{t('attachmentAcceptHint')}</p>
                            )}
                            <p
                              className="text-xs font-medium text-primary"
                              data-testid={`ceremony-attachment-inline-watermark-hint-${field.id}`}
                            >
                              {t('attachmentWatermarkShortNote')}
                            </p>
                            {fieldAttachmentError ? <ErrorText>{fieldAttachmentError}</ErrorText> : null}
                          </>
                        );
                      })()}
                    </div>
                  ) : field.fieldType === 'pricing_table' ? (
                    (() => {
                      const pricingConfig = parsePricingTableConfigOption(
                        field.options as string[] | Parameters<typeof parsePricingTableConfigOption>[0],
                      );
                      if (!pricingConfig) {
                        return <p className="text-xs text-muted-foreground">{fieldLabel}</p>;
                      }
                      const matchedDepositPercent =
                        viewState.depositPreview?.amountMode === 'formula' &&
                        field.fieldKey &&
                        viewState.depositPreview.formulaFieldKey === field.fieldKey
                          ? viewState.depositPreview.depositPercent
                          : null;
                      return (
                        <CeremonyPricingTableField
                          fieldId={field.id}
                          label={fieldLabel}
                          config={pricingConfig}
                          valueText={answer?.valueText}
                          depositPercent={matchedDepositPercent}
                          onFocus={() => setResolvedActiveFieldId(field.id)}
                          onChangeValueText={(nextJson) =>
                            props.onUpdateAnswer(field.id, (prev) => ({ ...prev, valueText: nextJson }))
                          }
                        />
                      );
                    })()
                  ) : field.fieldType === 'formula' ? (
                    <div
                      id={`ceremony-field-input-${field.id}`}
                      tabIndex={0}
                      aria-live="polite"
                      className="flex min-h-11 w-full items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-sm sm:max-w-xs"
                      data-testid={`ceremony-formula-output-${field.id}`}
                    >
                      <span className={formulaErr ? 'text-xs text-destructive' : 'font-mono font-semibold text-foreground'}>
                        {formulaErr
                          ? t('formulaErrorNote', { message: formulaErr })
                          : (formulaDisplay ?? '-')}
                      </span>
                      <Badge variant="secondary" className="shrink-0 text-xs">
                        {t('formulaAutoBadge')}
                      </Badge>
                    </div>
                  ) : field.fieldType === 'number' ? (
                    <div className="w-full sm:max-w-xs">
                      <Label htmlFor={`ceremony-field-input-${field.id}`} className="sr-only">
                        {fieldLabel}
                      </Label>
                      <Input
                        id={`ceremony-field-input-${field.id}`}
                        type="text"
                        inputMode="decimal"
                        className="min-h-11 font-mono"
                        aria-invalid={isMissingHighlighted ? true : undefined}
                        aria-describedby={isMissingHighlighted ? `ceremony-field-error-${field.id}` : undefined}
                        placeholder={t('numberPlaceholder')}
                        value={answer?.valueText ?? ''}
                        onFocus={() => setResolvedActiveFieldId(field.id)}
                        onChange={(e) =>
                          props.onUpdateAnswer(field.id, (prev) => ({ ...prev, valueText: e.target.value }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && (e.currentTarget.value ?? '').trim()) {
                            if (isImeComposing(e)) return;
                            e.preventDefault();
                            advanceActiveFieldAfter([field.id]);
                          }
                        }}
                      />
                    </div>
                  ) : field.fieldType === 'image' ? (
                    <div className="w-full space-y-2 sm:max-w-sm" data-testid={`ceremony-image-field-${field.id}`}>
                      <input
                        id={`ceremony-image-camera-${field.id}`}
                        type="file"
                        accept="image/jpeg,image/png"
                        capture="environment"
                        tabIndex={-1}
                        aria-hidden="true"
                        className="sr-only"
                        data-testid={`ceremony-image-camera-input-${field.id}`}
                        onChange={(e) => {
                          const picked = e.currentTarget.files?.[0] ?? null;
                          e.currentTarget.value = '';
                          void handleInlineImagePick(field.id, picked);
                        }}
                      />
                      <input
                        id={`ceremony-image-file-${field.id}`}
                        type="file"
                        accept="image/jpeg,image/png"
                        tabIndex={-1}
                        aria-hidden="true"
                        className="sr-only"
                        data-testid={`ceremony-image-file-input-${field.id}`}
                        onChange={(e) => {
                          const picked = e.currentTarget.files?.[0] ?? null;
                          e.currentTarget.value = '';
                          void handleInlineImagePick(field.id, picked);
                        }}
                      />
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          variant={answer?.signaturePngDataUrl ? 'outline' : 'default'}
                          className="min-h-11"
                          disabled={imageProcessingId === field.id}
                          onClick={() => {
                            const inputEl = document.getElementById(
                              `ceremony-image-camera-${field.id}`,
                            ) as HTMLInputElement | null;
                            inputEl?.click();
                          }}
                          data-testid={`ceremony-image-camera-btn-${field.id}`}
                        >
                          {answer?.signaturePngDataUrl ? t('imageRetakeCamera') : t('imageCaptureCamera')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          className="min-h-11"
                          disabled={imageProcessingId === field.id}
                          onClick={() => {
                            const inputEl = document.getElementById(
                              `ceremony-image-file-${field.id}`,
                            ) as HTMLInputElement | null;
                            inputEl?.click();
                          }}
                          data-testid={`ceremony-image-file-btn-${field.id}`}
                        >
                          {answer?.signaturePngDataUrl ? t('imageReplaceFile') : t('imagePickFile')}
                        </Button>
                        {answer?.signaturePngDataUrl ? (
                          <Button
                            type="button"
                            variant="ghost"
                            className="min-h-11 text-destructive"
                            onClick={() => {
                              setImageErrors((prev) => ({ ...prev, [field.id]: null }));
                              props.onUpdateAnswer(field.id, (prev) => {
                                const next = { ...prev };
                                delete next.signaturePngDataUrl;
                                return next;
                              });
                            }}
                            data-testid={`ceremony-image-remove-btn-${field.id}`}
                          >
                            {t('imageRemove')}
                          </Button>
                        ) : null}
                      </div>
                      {answer?.signaturePngDataUrl ? (
                        <img
                          src={answer.signaturePngDataUrl}
                          alt={fieldLabel}
                          className="max-h-24 max-w-full rounded border border-border bg-background object-contain p-1"
                          data-testid={`ceremony-image-preview-${field.id}`}
                        />
                      ) : null}
                      {imageErrors[field.id] ? (
                        <ErrorText id={`ceremony-image-error-${field.id}`}>
                          {imageErrors[field.id]}
                        </ErrorText>
                      ) : null}
                    </div>
                  ) : (() => {
                    const textValResult =
                      field.fieldType === 'text' && field.validation
                        ? validateSignTextFieldValue(answer?.valueText ?? '', field.validation)
                        : null;
                    const hasTextValidationError = textValResult !== null && !textValResult.ok;
                    const textErrorId = `ceremony-text-validation-error-${field.id}`;
                    const describedBy = [
                      isMissingHighlighted ? `ceremony-field-error-${field.id}` : null,
                      hasTextValidationError ? textErrorId : null,
                    ]
                      .filter(Boolean)
                      .join(' ') || undefined;
                    return (
                      <div className="w-full space-y-1 sm:max-w-xs">
                        <Label htmlFor={`ceremony-field-input-${field.id}`} className="sr-only">
                          {fieldLabel}
                        </Label>
                        <Input
                          id={`ceremony-field-input-${field.id}`}
                          className="min-h-11"
                          maxLength={field.validation?.maxLength ?? undefined}
                          aria-invalid={isMissingHighlighted || hasTextValidationError ? true : undefined}
                          aria-describedby={describedBy}
                          placeholder={field.validation?.hint || t('textPlaceholder')}
                          value={answer?.valueText ?? ''}
                          onFocus={() => setResolvedActiveFieldId(field.id)}
                          onChange={(e) =>
                            props.onUpdateAnswer(field.id, (prev) => ({ ...prev, valueText: e.target.value }))
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && (e.currentTarget.value ?? '').trim()) {
                              if (isImeComposing(e)) return;
                              e.preventDefault();
                              advanceActiveFieldAfter([field.id]);
                            }
                          }}
                        />
                        {field.validation?.hint && !hasTextValidationError ? (
                          <p className="text-xs text-muted-foreground">{field.validation.hint}</p>
                        ) : null}
                        {hasTextValidationError ? (
                          <ErrorText id={textErrorId} data-testid={`ceremony-text-validation-error-${field.id}`}>
                            {textValResult.code === 'min_length'
                              ? tField('validation.errors.min_length', { min: String(textValResult.minLength ?? 0) })
                              : textValResult.code === 'max_length'
                                ? tField('validation.errors.max_length', { max: String(textValResult.maxLength ?? 0) })
                                : tField(`validation.errors.${textValResult.code}`)}
                          </ErrorText>
                        ) : null}
                      </div>
                    );
                  })()}
                </div>
              );
            })}
          </CardContent>
        </Card>
        </div>
      ) : null}
      </>
      )}

      {!isApproverCeremony ? (
        <CeremonyMissingFieldsGuard
          summary={missingSummary}
          consentChecked={props.consentChecked}
          validationTriggered={resolvedValidationTriggered}
          activeFieldId={resolvedActiveFieldId}
          hasMultipleDocs={packetDocuments.length > 1}
          onJumpToField={handleJumpToField}
          onJumpToNextMissing={handleJumpToNextMissing}
          onJumpToConsent={handleJumpToConsent}
        />
      ) : null}

      <div ref={consentCardRef} className="scroll-mt-36 sm:scroll-mt-28">
        <Card
          className={cn(
            'border-border/80 shadow-sm transition-shadow',
            consentHighlighted ? 'ring-2 ring-primary ring-offset-2' : '',
          )}
          data-testid="ceremony-consent-card"
        >
          <CardContent className="space-y-4 p-4 sm:p-5">
          {packetDocuments.length > 1 ? (
            <p className="text-xs text-muted-foreground" data-testid="ceremony-multi-doc-consent-note">
              {tPacket('singleConsentAllDocsNotice', { count: String(packetDocuments.length) })}
            </p>
          ) : null}
          <label
            htmlFor="ceremony-consent-input"
            className="flex min-h-11 cursor-pointer items-start gap-3 text-sm leading-relaxed"
          >
            <Checkbox
              id="ceremony-consent-input"
              checked={props.consentChecked}
              onCheckedChange={(checked) => {
                setConsentHighlighted(false);
                props.onConsentChange(Boolean(checked));
              }}
              className="mt-1"
              data-testid="ceremony-consent-checkbox"
            />
            <span>{t(isApproverCeremony ? 'approverConsentLabel' : 'consentLabel')}</span>
          </label>

          {props.submitError ? (
            <div data-testid="ceremony-submit-error">
              <ErrorText>{props.submitError}</ErrorText>
            </div>
          ) : props.pdfError || props.viewerRenderError ? (
            <div data-testid="ceremony-pdf-required-error">
              <ErrorText>{t(isApproverCeremony ? 'approverPdfRequired' : 'pdfRequiredToSign')}</ErrorText>
            </div>
          ) : null}

          <div
            ref={submitDockRef}
            tabIndex={-1}
            data-testid="ceremony-submit-dock"
            className={cn(
              'flex scroll-mt-36 flex-col-reverse gap-2.5 rounded-lg border-t border-border/60 pt-4 transition-shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 sm:scroll-mt-28 sm:flex-row sm:items-center sm:justify-between',
              submitDockHighlighted ? 'ring-2 ring-primary ring-offset-2' : '',
            )}
          >
            <div className="flex flex-col gap-2 sm:flex-row">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => props.onDeclineOpenChange(true)}
                data-testid="ceremony-decline-btn"
              >
                {t(isApproverCeremony ? 'approverDeclineButton' : 'declineButton')}
              </Button>
              {props.signingToken && !isInPerson ? (
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={() => setChangeRequestOpen(true)}
                  data-testid="ceremony-change-request-btn"
                >
                  {tChangeRequests('triggerButton')}
                </Button>
              ) : null}
              {canDelegateCeremony ? (
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={() => props.onDelegateOpenChange?.(true)}
                  data-testid="ceremony-delegate-btn"
                >
                  {t('delegateButton')}
                </Button>
              ) : null}
              {!isApproverCeremony ? (
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={() => setDraftPreviewOpen(true)}
                  data-testid="ceremony-draft-preview-btn"
                >
                  {tPreview('triggerButton')}
                </Button>
              ) : null}
            </div>
            <div
              className="inline-flex"
              onClick={() => {
                if (!isApproverCeremony && !props.canSubmit && missingSummary.totalMissing > 0) {
                  handleSubmitValidationAttempt();
                }
              }}
              data-testid="ceremony-submit-btn-wrapper"
            >
              <Button
                ref={submitButtonRef}
                type="button"
                className={cn('min-h-11 w-full sm:w-auto', submitCtaBrand.className)}
                style={submitCtaBrand.style}
                {...(submitCtaBrand['data-sign-branded-cta'] ? { 'data-sign-branded-cta': submitCtaBrand['data-sign-branded-cta'] } : {})}
                disabled={!props.canSubmit}
                loading={props.submitting}
                onClick={handleSubmitValidationAttempt}
                data-testid="ceremony-submit-btn"
              >
                {t(isApproverCeremony ? 'approverSubmitButton' : 'submitButton')}
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>
      </div>

      <CeremonyMobileTermsSheet
        open={mobileTermsOpen}
        onOpenChange={setMobileTermsOpen}
        viewState={viewState}
        documentCount={packetDocuments.length}
        totalPageCount={packetDocuments.reduce((sum, doc) => sum + Math.max(1, doc.pageCount), 0)}
        isApproverCeremony={isApproverCeremony}
        onJumpToPage={(page) => {
          setMobileTermsOpen(false);
          if (mobileFormActive) {
            pendingScrollToPdfRef.current = true;
            setUserSelectedViewMode('pdf');
          }
          jumpToCounterpartySummaryPage(selectDoc, doc1Id, page);
        }}
      />

      {!isApproverCeremony ? (
        <CeremonyDraftPreviewDialog
          open={draftPreviewOpen}
          onOpenChange={setDraftPreviewOpen}
          viewState={viewState}
          packetDocuments={packetDocuments}
          visibleFields={visibleFields}
          answers={answers}
          logicEval={logicEval}
          onJumpToField={handleJumpToField}
        />
      ) : null}

      {!isApproverCeremony ? (
        <div
          className="fixed inset-x-0 bottom-0 z-40 border-t border-border/90 bg-card/95 px-3 pt-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] backdrop-blur sm:hidden"
          data-testid="ceremony-mobile-dock"
        >
          <div className="mx-auto flex max-w-lg flex-col gap-2">
            <div className="flex min-w-0 items-center justify-between gap-2 text-xs">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="shrink-0 font-semibold text-foreground tabular-nums" data-testid="ceremony-mobile-counter">
                  {t('requiredProgressPill', {
                    completed: String(completedRequiredCount),
                    total: String(totalRequiredCount),
                  })}
                </span>
                <span className="min-w-0 truncate text-muted-foreground" data-testid="ceremony-mobile-remaining">
                  {incompleteRequired.length > 0
                    ? tSentDetailV2('mobileDockRemaining', { count: String(incompleteRequired.length) })
                    : tSentDetailV2('mobileDockReady')}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {missingSummary.totalMissing > 0 ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 shrink-0 whitespace-nowrap border-destructive/40 bg-destructive/10 px-2.5 text-xs text-destructive hover:bg-destructive/20"
                    onClick={handleJumpToNextMissing}
                    data-testid="ceremony-mobile-missing-pill"
                  >
                    {t('missingGuardCount', { count: String(missingSummary.totalMissing) })}
                  </Button>
                ) : null}
                <span className="shrink-0 font-medium text-muted-foreground tabular-nums">{progressPercent}%</span>
              </div>
            </div>
            <div
              role="progressbar"
              aria-valuenow={completedRequiredCount}
              aria-valuemin={0}
              aria-valuemax={Math.max(1, totalRequiredCount)}
              aria-label={t('mobileDockProgressAria', {
                completed: String(completedRequiredCount),
                total: String(totalRequiredCount),
              })}
              className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
              data-testid="ceremony-mobile-progress"
            >
              <div
                className="h-full rounded-full bg-primary transition-all"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
            {incompleteRequired.length > 0 ? (
              <Button
                type="button"
                className="min-h-11 w-full"
                aria-keyshortcuts="Alt+N"
                onClick={triggerGuidedJump}
                data-testid="ceremony-mobile-next-btn"
              >
                {t('mobileDockNextField', { count: String(incompleteRequired.length) })}
              </Button>
            ) : (
              <Button
                type="button"
                className={cn('min-h-11 w-full', submitCtaBrand.className)}
                style={submitCtaBrand.style}
                {...(submitCtaBrand['data-sign-branded-cta'] ? { 'data-sign-branded-cta': submitCtaBrand['data-sign-branded-cta'] } : {})}
                loading={props.submitting}
                disabled={props.submitting}
                onClick={handleGuidedFinishClick}
                data-testid="ceremony-mobile-finish-btn"
              >
                {t('submitButton')}
              </Button>
            )}
          </div>
        </div>
      ) : null}

      {!isApproverCeremony ? (
        (() => {
          const activePadField = props.padFieldId
            ? viewState.fields.find((f) => f.id === props.padFieldId) ?? null
            : null;
          if (activePadField?.fieldType === 'stamp') {
            return (
              <StampPadModal
                open={props.padFieldId !== null}
                defaultOrgName={viewState.orgName}
                savedStamps={props.savedStamps ?? []}
                onOpenChange={(next) => !next && props.onOpenPad(null)}
                onConfirm={({ pngDataUrl }) => {
                  if (!props.padFieldId) return;
                  const doneId = props.padFieldId;
                  props.onUpdateAnswer(doneId, (prev) =>
                    withPreservedCeremonyFieldValues(prev, {
                      signaturePngDataUrl: pngDataUrl,
                    }),
                  );
                  advanceActiveFieldAfter([doneId]);
                }}
              />
            );
          }
          const padMode: 'signature' | 'initials' = activePadField?.fieldType === 'initials' ? 'initials' : 'signature';
          const savedForMode = (props.savedSignatures ?? []).find((item) => item.kind === padMode) ?? null;
          const initialsCount = viewState.fields.filter((f) => f.fieldType === 'initials').length;
          return (
            <SignaturePadModal
              open={props.padFieldId !== null}
              mode={padMode}
              defaultName={viewState.signerName}
              savedSignature={savedForMode}
              canSaveProfile={Boolean(props.canSaveSignatureProfile)}
              showApplyAllInitials={padMode === 'initials' && initialsCount > 1}
              onOpenChange={(next) => !next && props.onOpenPad(null)}
              onConfirm={({ pngDataUrl, kind, typedText, saveForNextTime, applyToAllInitials }) => {
                if (!props.padFieldId) return;
                const targets =
                  padMode === 'initials' && applyToAllInitials
                    ? viewState.fields.filter((f) => f.fieldType === 'initials').map((f) => f.id)
                    : [props.padFieldId];
                for (const targetFieldId of targets) {
                  props.onUpdateAnswer(targetFieldId, (prev) =>
                    withPreservedCeremonyFieldValues(prev, {
                      signaturePngDataUrl: pngDataUrl,
                      signatureKind: kind,
                      ...(kind === 'typed' && typedText ? { signatureTypedText: typedText } : {}),
                    }),
                  );
                }
                advanceActiveFieldAfter(targets);
                if (saveForNextTime && props.onSaveSignatureProfile) {
                  void props.onSaveSignatureProfile({
                    kind: padMode,
                    signatureKind: kind === 'typed' ? 'type' : 'draw',
                    ...(kind === 'typed' && typedText ? { signatureTypedText: typedText } : {}),
                    signaturePngBase64: stripPngDataUrlPrefix(pngDataUrl),
                  });
                }
              }}
            />
          );
        })()
      ) : null}

      {props.signingToken && !isInPerson ? (() => {
        let priorPages = 0;
        let totalPages = 0;
        for (const doc of packetDocuments) {
          const docPages = Math.max(1, doc.pageCount ?? 1);
          if (doc.docIndex < activeDoc.docIndex) {
            priorPages += docPages;
          }
          totalPages += docPages;
        }
        return (
          <CeremonyChangeRequestModal
            open={changeRequestOpen}
            onOpenChange={setChangeRequestOpen}
            token={props.signingToken}
            currentPage={priorPages + Math.max(1, props.pageNumber)}
            pageCount={Math.max(1, totalPages)}
          />
        );
      })() : null}

      <Dialog open={props.declineOpen} onOpenChange={props.onDeclineOpenChange}>
        <DialogContent className="sm:max-w-md" variant="destructive" closeLabel={common('close')}>
          <DialogHeader>
            <DialogTitle>{t(isApproverCeremony ? 'approverDeclineTitle' : 'declineTitle')}</DialogTitle>
          </DialogHeader>
          <form onSubmit={props.onDeclineSubmit} className="space-y-3">
            {props.declineError ? <ErrorText>{props.declineError}</ErrorText> : null}
            <div className="space-y-1.5">
              <Label htmlFor="decline-reason-input">{t('declineReasonLabel')}</Label>
              <Input
                id="decline-reason-input"
                className="min-h-11"
                value={props.declineReason}
                maxLength={SIGN_DECLINE_REASON_MAX}
                onChange={(e) => props.onDeclineReasonChange(e.target.value)}
                required
              />
            </div>
            <DialogFooter className="gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => props.onDeclineOpenChange(false)}
              >
                {common('cancel')}
              </Button>
              <Button type="submit" variant="destructive" className="min-h-11" loading={props.declining}>
                {t('declineConfirm')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {canDelegateCeremony ? (
        <Dialog open={Boolean(props.delegateOpen)} onOpenChange={props.onDelegateOpenChange}>
          <DialogContent className="sm:max-w-md" closeLabel={common('close')} data-testid="ceremony-delegate-dialog">
            <DialogHeader>
              <DialogTitle>{t('delegateTitle')}</DialogTitle>
              <DialogDescription>{t('delegateDescription')}</DialogDescription>
            </DialogHeader>
            <form onSubmit={props.onDelegateSubmit} className="space-y-3">
              {props.delegateError ? <ErrorText>{props.delegateError}</ErrorText> : null}
              <div className="space-y-1.5">
                <Label htmlFor="delegate-name-input">{t('delegateNameLabel')}</Label>
                <Input
                  id="delegate-name-input"
                  className="min-h-11"
                  value={props.delegateName ?? ''}
                  onChange={(e) => props.onDelegateNameChange?.(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="delegate-email-input">{t('delegateEmailLabel')}</Label>
                <Input
                  id="delegate-email-input"
                  type="email"
                  className="min-h-11"
                  value={props.delegateEmail ?? ''}
                  onChange={(e) => props.onDelegateEmailChange?.(e.target.value)}
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="delegate-reason-input">{t('delegateReasonLabel')}</Label>
                <Input
                  id="delegate-reason-input"
                  className="min-h-11"
                  value={props.delegateReason ?? ''}
                  onChange={(e) => props.onDelegateReasonChange?.(e.target.value)}
                  required
                />
              </div>
              <DialogFooter className="gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={() => props.onDelegateOpenChange?.(false)}
                >
                  {common('cancel')}
                </Button>
                <Button type="submit" className="min-h-11" loading={Boolean(props.delegating)}>
                  {t('delegateConfirm')}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      ) : null}

      {viewState.commentsEnabled && !isInPerson && props.onCommentsOpenChange && props.onSubmitComment ? (
        <CeremonyCommentsDrawer
          open={Boolean(props.commentsOpen)}
          onOpenChange={props.onCommentsOpenChange}
          triggerRef={props.commentsTriggerRef}
          comments={viewState.comments ?? []}
          activeDocIndex={activeDoc.docIndex}
          activeDocTitle={activeDoc.title}
          activePageNumber={props.pageNumber}
          submitting={Boolean(props.commentSubmitting)}
          submitError={props.commentError ?? null}
          onSubmitComment={props.onSubmitComment}
        />
      ) : null}
    </div>
  );
}

function formatCeremonyDeadline(expiresAt: string | null | undefined, locale: string): string | null {
  if (!expiresAt) return null;
  const date = new Date(expiresAt);
  if (!Number.isFinite(date.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(locale.startsWith('en') ? 'en-GB' : 'vi-VN', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  } catch {
    return expiresAt;
  }
}

interface SignCeremonyPasscodeCardProps {
  passcodeHint: string | null;
  passcodeInput: string;
  onPasscodeInputChange: (val: string) => void;
  passcodeError: string | null;
  passcodeLocked: boolean;
  passcodeRemainingAttempts?: number | null | undefined;
  passcodeVerifying: boolean;
  ctaBrand?: ReturnType<typeof getBrandedCtaAttributes> | undefined;
  initialShowPin?: boolean | undefined;
  onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
}

export function SignCeremonyPasscodeCard({
  passcodeHint,
  passcodeInput,
  onPasscodeInputChange,
  passcodeError,
  passcodeLocked,
  passcodeRemainingAttempts = null,
  passcodeVerifying,
  ctaBrand,
  initialShowPin = false,
  onSubmit,
}: SignCeremonyPasscodeCardProps) {
  const t = useTranslations('sign.ceremony');
  const [showPin, setShowPin] = useState(initialShowPin);
  const resolvedBrand = ctaBrand ?? getBrandedCtaAttributes(null);
  const hasRemainingAttempts =
    !passcodeLocked &&
    typeof passcodeRemainingAttempts === 'number' &&
    Number.isFinite(passcodeRemainingAttempts) &&
    passcodeRemainingAttempts > 0;

  return (
    <Card className="mx-auto max-w-md overflow-x-clip" data-testid="sign-ceremony-passcode">
      <CardHeader className="pt-6 text-center">
        <CeremonyStatusIcon kind="shield" tone="brand" />
        <CardTitle className="text-lg">{t('passcodeTitle')}</CardTitle>
        <CardDescription>{t('passcodeSubtitle')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {passcodeHint ? (
          <p
            className="rounded-md bg-muted px-3 py-2 text-xs text-muted-foreground [overflow-wrap:anywhere]"
            data-testid="passcode-hint"
          >
            {t('passcodeHintPrefix', { hint: passcodeHint })}
          </p>
        ) : null}
        {passcodeError || passcodeLocked ? (
          <div className="space-y-1.5" data-testid="passcode-error">
            <ErrorText>{passcodeError ?? t('passcodeLocked')}</ErrorText>
            {hasRemainingAttempts ? (
              <p
                className="text-xs font-medium text-muted-foreground"
                role="status"
                data-testid="passcode-remaining-attempts"
              >
                {t('passcodeRemainingBadge', { remaining: String(passcodeRemainingAttempts) })}
              </p>
            ) : null}
          </div>
        ) : null}
        <form onSubmit={onSubmit} className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="sign-passcode-input">{t('passcodeInputLabel')}</Label>
            <div className="flex items-center gap-1.5">
              <Input
                id="sign-passcode-input"
                type={showPin ? 'text' : 'password'}
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={12}
                value={passcodeInput}
                onChange={(e) => onPasscodeInputChange(e.target.value)}
                placeholder={t('passcodeInputPlaceholder')}
                className="min-h-11 min-w-0 flex-1 text-center font-mono text-lg tracking-widest"
                data-testid="passcode-input"
              />
              <Button
                type="button"
                variant="outline"
                size="icon"
                className="min-h-11 min-w-11 shrink-0"
                aria-label={showPin ? t('passcodeHide') : t('passcodeShow')}
                aria-pressed={showPin}
                onClick={() => setShowPin((prev) => !prev)}
                data-testid="passcode-visibility-toggle"
              >
                {showPin ? (
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.75"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                    className="size-4"
                  >
                    <path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49" />
                    <path d="M14.084 14.158a3 3 0 0 1-4.242-4.242" />
                    <path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143" />
                    <path d="m2 2 20 20" />
                  </svg>
                ) : (
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.75"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                    className="size-4"
                  >
                    <path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                )}
              </Button>
            </div>
          </div>
          <Button
            type="submit"
            className={cn('min-h-11 w-full', resolvedBrand.className)}
            style={resolvedBrand.style}
            {...(resolvedBrand['data-sign-branded-cta']
              ? { 'data-sign-branded-cta': resolvedBrand['data-sign-branded-cta'] }
              : {})}
            disabled={passcodeInput.trim().length < 4 || passcodeLocked}
            loading={passcodeVerifying}
            data-testid="passcode-unlock-btn"
          >
            {t('passcodeUnlockButton')}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

interface CeremonyMobileTermsSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  viewState: Extract<PublicSignViewState, { state: 'ready' }>;
  documentCount: number;
  totalPageCount: number;
  isApproverCeremony: boolean;
  onJumpToPage: (pageNumber: number) => void;
}

export function CeremonyMobileTermsSheet({
  open,
  onOpenChange,
  viewState,
  documentCount,
  totalPageCount,
  isApproverCeremony,
  onJumpToPage,
}: CeremonyMobileTermsSheetProps) {
  const t = useTranslations('sign.ceremony');
  const tShared = useTranslations('sign.sharedSummary');
  const common = useTranslations('common');
  const locale = useLocale();

  const deadlineText = formatCeremonyDeadline(viewState.expiresAt, locale);
  const roleDisplay =
    viewState.roleLabel?.trim() ||
    (isApproverCeremony ? t('approverBadge') : t('mobileTermsSignerRoleFallback'));
  const hasSharedSummary = Boolean(
    viewState.sharedSummary &&
      (viewState.sharedSummary.summaryText?.trim() || viewState.sharedSummary.keyTerms.length > 0),
  );
  const maxPage = Math.max(1, viewState.documents?.[0]?.pageCount ?? viewState.pageCount);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-sm:fixed max-sm:inset-x-0 max-sm:bottom-0 max-sm:top-auto max-sm:max-w-none max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-b-none max-sm:rounded-t-2xl max-h-[85vh] overflow-y-auto overflow-x-hidden sm:max-w-md"
        closeLabel={common('close')}
        data-testid="ceremony-mobile-terms-sheet"
      >
        <DialogHeader>
          <DialogTitle className="text-base [overflow-wrap:anywhere]">{t('mobileTermsTitle')}</DialogTitle>
          <DialogDescription className="text-xs [overflow-wrap:anywhere]">
            {t('mobileTermsSubtitle')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3 text-sm">
          {hasSharedSummary && viewState.sharedSummary ? (
            <div
              className="space-y-2.5 rounded-lg border border-border bg-muted/30 p-3"
              data-testid="ceremony-mobile-terms-vy-section"
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <span className="text-xs font-semibold text-foreground">{tShared('publicHeading')}</span>
                <Badge variant="brand" data-testid="ceremony-mobile-terms-vy-badge">
                  {t('mobileTermsVyBadge')}
                </Badge>
              </div>
              {viewState.sharedSummary.summaryText ? (
                <p className="whitespace-pre-line text-xs leading-relaxed text-foreground [overflow-wrap:anywhere]">
                  {viewState.sharedSummary.summaryText}
                </p>
              ) : null}
              {viewState.sharedSummary.keyTerms.length > 0 ? (
                <ul className="space-y-2" data-testid="ceremony-mobile-terms-vy-list">
                  {viewState.sharedSummary.keyTerms.map((term, idx) => {
                    const validPage =
                      term.pageNumber !== null && term.pageNumber >= 1 && term.pageNumber <= maxPage
                        ? term.pageNumber
                        : null;
                    return (
                      <li
                        key={`${idx}-${term.label}`}
                        className="rounded-md border border-border/80 bg-card px-2.5 py-2 text-xs"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                            <span className="font-semibold text-foreground">{term.label}: </span>
                            <span className="text-foreground">{term.value}</span>
                          </div>
                          {validPage !== null ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="min-h-11 shrink-0 px-3 text-xs text-link"
                              onClick={() => onJumpToPage(validPage)}
                              data-testid={`ceremony-mobile-terms-jump-${validPage}`}
                            >
                              {tShared('jumpPageButton', { page: String(validPage) })}
                            </Button>
                          ) : null}
                        </div>
                        {term.quoteExcerpt ? (
                          <p className="mt-1 italic text-muted-foreground [overflow-wrap:anywhere]">
                            &ldquo;{term.quoteExcerpt}&rdquo;
                          </p>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </div>
          ) : null}

          <div
            className="space-y-2 rounded-lg border border-border bg-card p-3"
            data-testid="ceremony-mobile-terms-fallback"
          >
            <p className="text-xs font-semibold text-foreground">{t('mobileTermsFallbackHeading')}</p>
            <dl className="space-y-1.5 text-xs">
              <div className="flex items-start justify-between gap-3">
                <dt className="shrink-0 text-muted-foreground">{t('mobileTermsTitleLabel')}</dt>
                <dd className="min-w-0 text-right font-medium text-foreground [overflow-wrap:anywhere]">
                  {viewState.title}
                </dd>
              </div>
              <div className="flex items-start justify-between gap-3">
                <dt className="shrink-0 text-muted-foreground">{t('mobileTermsSenderLabel')}</dt>
                <dd className="min-w-0 text-right font-medium text-foreground [overflow-wrap:anywhere]">
                  {viewState.orgName}
                </dd>
              </div>
              <div className="flex items-start justify-between gap-3">
                <dt className="shrink-0 text-muted-foreground">{t('mobileTermsRoleLabel')}</dt>
                <dd className="min-w-0 text-right font-medium text-foreground [overflow-wrap:anywhere]">
                  {roleDisplay}
                </dd>
              </div>
              {deadlineText ? (
                <div className="flex items-start justify-between gap-3">
                  <dt className="shrink-0 text-muted-foreground">{t('mobileTermsDeadlineLabel')}</dt>
                  <dd className="min-w-0 text-right font-medium text-foreground tabular-nums [overflow-wrap:anywhere]">
                    {deadlineText}
                  </dd>
                </div>
              ) : null}
              <div className="flex items-start justify-between gap-3">
                <dt className="shrink-0 text-muted-foreground">{t('mobileTermsDocCountLabel')}</dt>
                <dd className="min-w-0 text-right font-medium text-foreground tabular-nums [overflow-wrap:anywhere]">
                  {t('mobileTermsDocCountValue', {
                    docs: String(Math.max(1, documentCount)),
                    pages: String(Math.max(1, totalPageCount)),
                  })}
                </dd>
              </div>
            </dl>
            {viewState.message ? (
              <div className="border-t border-border/70 pt-2">
                <p className="text-xs font-medium text-muted-foreground">{t('senderMessageLabel')}</p>
                <p className="mt-0.5 whitespace-pre-wrap text-xs text-foreground [overflow-wrap:anywhere]">
                  {viewState.message}
                </p>
              </div>
            ) : null}
          </div>
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-11 w-full sm:w-auto"
            onClick={() => onOpenChange(false)}
            data-testid="ceremony-mobile-terms-close-btn"
          >
            {common('close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function buildSafeArtifactFilename(title: string, artifact: 'sealed' | 'certificate'): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .toLowerCase();
  const base = slug || 'document';
  return artifact === 'sealed' ? `${base}-sealed.pdf` : `${base}-certificate.pdf`;
}

function formatPortalTimestamp(iso: string | null | undefined, locale: string): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  return new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(parsed);
}

export interface SignCustomerStatusPortalCardProps {
  view: Extract<PublicSignViewState, { state: 'already_completed' }>;
  token: string | null;
  onDownloadArtifact?: (token: string, artifact: 'sealed' | 'certificate') => Promise<Uint8Array>;
}

export function SignCustomerStatusPortalCard({
  view,
  token,
  onDownloadArtifact,
}: SignCustomerStatusPortalCardProps) {
  const t = useTranslations('sign.ceremony');
  const locale = useLocale();
  const [downloading, setDownloading] = useState<'sealed' | 'certificate' | null>(null);
  const [downloadError, setDownloadError] = useState<{
    source: 'portal' | 'receipt';
    message: string;
  } | null>(null);
  const [computedSealedSha256, setComputedSealedSha256] = useState<string | null>(null);

  useEffect(() => {
    setComputedSealedSha256(null);
    setDownloadError(null);
  }, [token, view.sealedSha256]);

  const hasSealedPdf = view.hasSealedPdf === true;
  const hasCertificate = view.hasCertificate === true;
  const canDownloadAny = Boolean(token && (hasSealedPdf || hasCertificate));
  const completedAtText = formatPortalTimestamp(view.completedAt, locale);
  const signers = view.signers ?? [];
  const signedCount = signers.filter((s) => s.status === 'signed').length;

  const statusBadge =
    hasSealedPdf || hasCertificate
      ? { variant: 'success' as const, label: t('portalStatusSealed') }
      : view.status === 'completed'
        ? { variant: 'success' as const, label: t('portalStatusCompleted') }
        : { variant: 'warning' as const, label: t('portalStatusInProgress') };

  const handleDownload = useCallback(
    async (artifact: 'sealed' | 'certificate', source: 'portal' | 'receipt' = 'portal') => {
      if (!token || downloading) return;
      setDownloading(artifact);
      setDownloadError(null);
      try {
        const fetcher = onDownloadArtifact ?? publicSignApi.downloadArtifact;
        const bytes = await fetcher(token, artifact);
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        if (
          artifact === 'sealed' &&
          !view.sealedSha256 &&
          typeof globalThis.crypto !== 'undefined' &&
          typeof globalThis.crypto.subtle?.digest === 'function'
        ) {
          try {
            const digest = await globalThis.crypto.subtle.digest('SHA-256', copy);
            const hex = Array.from(new Uint8Array(digest), (byte) =>
              byte.toString(16).padStart(2, '0'),
            ).join('');
            setComputedSealedSha256(hex);
          } catch {
            // Keep download resilient even when Web Crypto digest is unavailable.
          }
        }
        const blob = new Blob([copy], { type: 'application/pdf' });
        const url = URL.createObjectURL(blob);
        try {
          const link = document.createElement('a');
          link.href = url;
          link.download = buildSafeArtifactFilename(view.title, artifact);
          link.rel = 'noopener noreferrer';
          document.body.appendChild(link);
          link.click();
          document.body.removeChild(link);
        } finally {
          URL.revokeObjectURL(url);
        }
      } catch (error) {
        setDownloadError({
          source,
          message: publicErrorMessage(error, t('portalDownloadError')),
        });
      } finally {
        setDownloading(null);
      }
    },
    [downloading, onDownloadArtifact, t, token, view.sealedSha256, view.title],
  );

  const signerStatusMeta = (signer: { status: string; signerRole: 'signer' | 'approver' }) => {
    switch (signer.status) {
      case 'signed':
        return {
          variant: 'success' as const,
          label: t(signer.signerRole === 'approver' ? 'portalSignerApproved' : 'portalSignerSigned'),
        };
      case 'viewed':
        return { variant: 'brand' as const, label: t('portalSignerViewed') };
      case 'pending':
        return { variant: 'outline' as const, label: t('portalSignerPending') };
      case 'waiting':
        return { variant: 'outline' as const, label: t('portalSignerWaiting') };
      case 'declined':
        return { variant: 'destructive' as const, label: t('portalSignerDeclined') };
      default:
        return { variant: 'outline' as const, label: signer.status };
    }
  };

  return (
    <div className="mx-auto w-full min-w-0 max-w-lg space-y-4">
      <Card className="print:hidden" data-testid="sign-ceremony-completed">
      <CardHeader className="py-6 text-center">
        <CeremonyStatusIcon kind="check" tone="success" />
        <div className="flex justify-center">
          <Badge variant={statusBadge.variant} data-testid="portal-status-badge">
            {statusBadge.label}
          </Badge>
        </div>
        <CardTitle className="text-lg">
          {t(view.signerRole === 'approver' ? 'approverCompletedTitle' : 'completedTitle')}
        </CardTitle>
        <CardDescription>
          {t(view.signerRole === 'approver' ? 'approverCompletedHint' : 'completedHint')}
        </CardDescription>
        {completedAtText ? (
          <p className="text-xs text-muted-foreground tabular-nums" data-testid="portal-completed-at">
            {t('portalCompletedAt', { time: completedAtText })}
          </p>
        ) : null}
      </CardHeader>

      {canDownloadAny || signers.length > 0 || (view.status === 'completed' && !hasSealedPdf && !hasCertificate) ? (
        <CardContent className="space-y-4 border-t border-border pt-4">
          {canDownloadAny ? (
            <div className="space-y-2" data-testid="portal-downloads-section">
              <p className="text-xs font-semibold text-foreground">{t('portalDownloadsTitle')}</p>
              <div className="flex flex-col gap-2 sm:flex-row">
                {hasSealedPdf ? (
                  <Button
                    type="button"
                    className="min-h-11 w-full sm:flex-1"
                    disabled={downloading !== null}
                    loading={downloading === 'sealed'}
                    onClick={() => void handleDownload('sealed')}
                    data-testid="portal-download-sealed-btn"
                  >
                    {downloading === 'sealed' ? t('portalDownloading') : t('portalDownloadSealed')}
                  </Button>
                ) : null}
                {hasCertificate ? (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 w-full sm:flex-1"
                    disabled={downloading !== null}
                    loading={downloading === 'certificate'}
                    onClick={() => void handleDownload('certificate')}
                    data-testid="portal-download-certificate-btn"
                  >
                    {downloading === 'certificate' ? t('portalDownloading') : t('portalDownloadCertificate')}
                  </Button>
                ) : null}
              </div>
              {downloadError?.source === 'portal' ? (
                <ErrorText data-testid="portal-download-error">{downloadError.message}</ErrorText>
              ) : null}
            </div>
          ) : view.status === 'completed' && !hasSealedPdf && !hasCertificate ? (
            <p className="text-xs text-muted-foreground" data-testid="portal-sealing-pending">
              {t('portalSealingPending')}
            </p>
          ) : null}

          {signers.length > 0 ? (
            <div className="space-y-2" data-testid="portal-signers-progress">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-semibold text-foreground">{t('portalSignersTitle')}</p>
                <span className="text-xs text-muted-foreground tabular-nums" data-testid="portal-signers-count">
                  {t('portalSignersCount', {
                    signed: String(signedCount),
                    total: String(signers.length),
                  })}
                </span>
              </div>
              <ul className="space-y-2">
                {signers.map((signer, idx) => {
                  const meta = signerStatusMeta(signer);
                  const signedTime = formatPortalTimestamp(signer.signedAt, locale);
                  return (
                    <li
                      key={`${signer.routingOrder}-${idx}-${signer.name}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2.5"
                      data-testid={`portal-signer-row-${idx}`}
                    >
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                          {signer.name}
                        </p>
                        {signer.roleLabel ? (
                          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                            {signer.roleLabel}
                          </p>
                        ) : null}
                        {signedTime ? (
                          <p className="text-xs text-muted-foreground tabular-nums">{signedTime}</p>
                        ) : null}
                      </div>
                      <Badge variant={meta.variant} className="shrink-0">
                        {meta.label}
                      </Badge>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
        </CardContent>
      ) : null}
      </Card>
      <PostSignReceiptCard
        receipt={{
          title: view.title,
          orgName: view.orgName,
          status: view.status,
          signerRole: view.signerRole,
          signerName: view.signerName,
          roleLabel: view.roleLabel,
          signedAt: view.signedAt,
          completedAt: view.completedAt,
          hasSealedPdf: view.hasSealedPdf,
          hasCertificate: view.hasCertificate,
          sealedSha256: view.sealedSha256 ?? computedSealedSha256,
          sealedSha256Source: view.sealedSha256 ? 'server' : 'downloaded',
          hasCountersigner: view.hasCountersigner,
          countersignerRoleLabel: view.countersignerRoleLabel,
          signers: view.signers,
        }}
        onDownloadSealed={token && hasSealedPdf ? () => handleDownload('sealed', 'receipt') : undefined}
        downloadingSealed={downloading === 'sealed'}
        downloadDisabled={downloading !== null}
        downloadError={downloadError?.source === 'receipt' ? downloadError.message : null}
      />
      {!view.inPerson && view.sellerContact ? <SellerContactStrip contact={view.sellerContact} /> : null}
    </div>
  );
}
