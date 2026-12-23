// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 38A Slice 2 (#12187): Public Client Portal Deliverable Proofing Viewer.
// Loads revision blobs strictly via POST /api/projects/portal/proof/file (same-origin default +
// x-ludy-portal-session header, URL.createObjectURL revoked on revision switch/unmount, zero portal tokens in URLs),
// places client markup pins via POST /api/projects/portal/proof/pin, records 1-click sign-off
// via POST /api/projects/portal/proof/decide, and never displays internal decision notes.
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import { useTranslations } from 'use-intl';
import {
  PROJECT_PROOF_AUTHOR_NAME_MAX,
  PROJECT_PROOF_DECISION_NOTE_MAX,
  PROJECT_PROOF_PIN_BODY_MAX,
  vietnamToday,
  type ProjectPortalProofDecideResult,
  type ProjectPortalPublicProof,
  type ProjectPortalPublicProofPin,
  type ProjectPortalPublicProofRevision,
  type ProjectProofDecision,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { triggerBlobDownload } from '../../lib/attachments.ts';
import {
  portalProofDecide,
  portalProofFile,
  portalProofPinCreate,
  proofPinStatusBadgeVariant,
  proofStatusBadgeVariant,
} from '../../lib/project-proofs.ts';
import { publicErrorMessage } from '../../lib/public-errors.ts';
import { ErrorText } from '../ui.tsx';
import { ProjectProofCanvas, type CanvasDraftPin } from './project-proof-canvas.tsx';

export interface PortalProofingSectionProps {
  proofs: readonly ProjectPortalPublicProof[];
  allowProofFeedback: boolean;
  token: string;
  defaultAuthorName?: string | undefined;
  onAuthorNameChange?: ((name: string) => void) | undefined;
  onPinCreated?: ((proofId: string, pin: ProjectPortalPublicProofPin) => void) | undefined;
  onProofDecided?: ((proof: ProjectPortalProofDecideResult['proof']) => void) | undefined;
  onOtpRequired?: (() => void) | undefined;
  onInvalidLink?: (() => void) | undefined;
  onRefresh?: (() => void) | undefined;
  doFetch?: typeof fetch | undefined;
}

const MAX_RENDERED_PORTAL_PINS = 100;

function mergePortalProofDecision(
  base: ProjectPortalPublicProof,
  override: ProjectPortalProofDecideResult['proof'] | undefined,
): ProjectPortalPublicProof {
  if (!override) return base;
  // Drop local optimistic decision as soon as server data is equal or newer.
  const baseTime = Date.parse(base.updatedAt);
  const overrideTime = Date.parse(override.updatedAt);
  if (!Number.isNaN(baseTime) && !Number.isNaN(overrideTime) && baseTime >= overrideTime) {
    return base;
  }
  if (base.updatedAt >= override.updatedAt) {
    return base;
  }
  return {
    ...base,
    status: override.status,
    decision: override.decision,
    decisionRevisionId: override.decisionRevisionId,
    decisionNote: override.decisionNote,
    decidedVia: override.decidedVia,
    decidedByName: override.decidedByName,
    decidedAt: override.decidedAt,
    tainted: override.tainted,
    updatedAt: override.updatedAt,
  };
}

export function PortalProofingSection({
  proofs,
  allowProofFeedback,
  token,
  defaultAuthorName = '',
  onAuthorNameChange,
  onPinCreated,
  onProofDecided,
  onOtpRequired,
  onInvalidLink,
  onRefresh,
  doFetch,
}: PortalProofingSectionProps) {
  const t = useTranslations('projects.portal.public.proofs');
  const f = useFormat();
  const formatDay = useCallback(
    (iso: string | null | undefined) => {
      if (!iso) return '';
      const parsed = new Date(iso);
      return Number.isNaN(parsed.getTime()) ? '' : f.date(vietnamToday(parsed));
    },
    [f],
  );

  const pinAuthorInputId = useId();
  const pinBodyInputId = useId();
  const decideAuthorInputId = useId();
  const decideNoteInputId = useId();

  const [selectedProofId, setSelectedProofId] = useState<string>(
    () => proofs[0]?.id ?? '',
  );
  const [selectedRevisionId, setSelectedRevisionId] = useState<string>(
    () => proofs[0]?.revisions[0]?.id ?? '',
  );
  const [activePage, setActivePage] = useState<number>(1);
  const [selectedPinId, setSelectedPinId] = useState<string | null>(null);
  const [draftPin, setDraftPin] = useState<CanvasDraftPin | null>(null);
  const [authorName, setAuthorName] = useState(defaultAuthorName);
  const [pinBody, setPinBody] = useState('');
  const [pinSubmitting, setPinSubmitting] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinSuccess, setPinSuccess] = useState<string | null>(null);

  const [pendingDecision, setPendingDecision] = useState<ProjectProofDecision | null>(null);
  const [decisionNote, setDecisionNote] = useState('');
  const [decisionSubmitting, setDecisionSubmitting] = useState(false);
  const [decisionError, setDecisionError] = useState<string | null>(null);
  const [decisionSuccess, setDecisionSuccess] = useState<string | null>(null);

  const [localPinsByRevision, setLocalPinsByRevision] = useState<
    Record<string, ProjectPortalPublicProofPin[]>
  >({});
  const [localDecisionByProof, setLocalDecisionByProof] = useState<
    Record<string, ProjectPortalProofDecideResult['proof']>
  >({});

  const [blobState, setBlobState] = useState<{
    revisionId: string | null;
    url: string | null;
    blob: Blob | null;
    loading: boolean;
    error: string | null;
  }>({
    revisionId: null,
    url: null,
    blob: null,
    loading: false,
    error: null,
  });
  const [blobReloadTick, setBlobReloadTick] = useState(0);
  const activeObjectUrlRef = useRef<string | null>(null);
  const activeTokenRef = useRef(token);
  activeTokenRef.current = token;
  const selectedProofIdRef = useRef(selectedProofId);
  selectedProofIdRef.current = selectedProofId;
  const selectedRevisionIdRef = useRef(selectedRevisionId);
  selectedRevisionIdRef.current = selectedRevisionId;
  const onOtpRequiredRef = useRef(onOtpRequired);
  onOtpRequiredRef.current = onOtpRequired;
  const onInvalidLinkRef = useRef(onInvalidLink);
  onInvalidLinkRef.current = onInvalidLink;
  const tRef = useRef(t);
  tRef.current = t;
  const mountedRef = useRef(true);
  const jumpToLatestFromRef = useRef<{ proofId: string; revisionId: string } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setAuthorName(defaultAuthorName);
  }, [defaultAuthorName]);

  useEffect(() => {
    jumpToLatestFromRef.current = null;
    setLocalPinsByRevision({});
    setLocalDecisionByProof({});
    setDraftPin(null);
    setPinBody('');
    setPinSubmitting(false);
    setPinError(null);
    setPinSuccess(null);
    setPendingDecision(null);
    setDecisionNote('');
    setDecisionSubmitting(false);
    setDecisionError(null);
    setDecisionSuccess(null);
  }, [token]);

  // Reset per-proof drafts, errors, and success notices whenever the client switches proof tabs.
  useEffect(() => {
    setActivePage(1);
    setSelectedPinId(null);
    setDraftPin(null);
    setPinBody('');
    setPinError(null);
    setPinSuccess(null);
    setPendingDecision(null);
    setDecisionNote('');
    setDecisionError(null);
    setDecisionSuccess(null);
  }, [selectedProofId]);

  const activeProof: ProjectPortalPublicProof | null = useMemo(() => {
    if (proofs.length === 0) return null;
    const base = proofs.find((p) => p.id === selectedProofId) ?? proofs[0] ?? null;
    if (!base) return null;
    return mergePortalProofDecision(base, localDecisionByProof[base.id]);
  }, [proofs, selectedProofId, localDecisionByProof]);

  useEffect(() => {
    if (activeProof && activeProof.id !== selectedProofId) {
      setSelectedProofId(activeProof.id);
    }
  }, [activeProof, selectedProofId]);

  const activeRevision: ProjectPortalPublicProofRevision | null = useMemo(() => {
    if (!activeProof || activeProof.revisions.length === 0) return null;
    return (
      activeProof.revisions.find((r) => r.id === selectedRevisionId) ??
      activeProof.revisions[0] ??
      null
    );
  }, [activeProof, selectedRevisionId]);

  useEffect(() => {
    const jump = jumpToLatestFromRef.current;
    if (jump && activeProof && activeProof.id === jump.proofId) {
      const latest = activeProof.revisions[0] ?? null;
      if (latest && latest.id !== jump.revisionId) {
        jumpToLatestFromRef.current = null;
        setSelectedRevisionId(latest.id);
        setActivePage(1);
        setSelectedPinId(null);
        setDraftPin(null);
        setPinBody('');
        setPinError(null);
        setPinSuccess(null);
        setPendingDecision(null);
        setDecisionNote('');
        return;
      }
    }
    if (!activeRevision) return;
    if (activeRevision.id !== selectedRevisionId) {
      setSelectedRevisionId(activeRevision.id);
      setActivePage(1);
      setSelectedPinId(null);
      setDraftPin(null);
      setPinBody('');
      setPinError(null);
      setPinSuccess(null);
      setPendingDecision(null);
      setDecisionNote('');
    }
  }, [activeProof, activeRevision, selectedRevisionId]);

  // Fetch active revision blob strictly via POST /api/projects/portal/proof/file + revoke on cleanup.
  useEffect(() => {
    const revId = activeRevision?.id ?? null;
    if (!revId || !token.trim()) {
      if (activeObjectUrlRef.current) {
        URL.revokeObjectURL(activeObjectUrlRef.current);
        activeObjectUrlRef.current = null;
      }
      setBlobState({ revisionId: null, url: null, blob: null, loading: false, error: null });
      return;
    }

    const controller = new AbortController();
    let cancelled = false;
    const capturedToken = token;

    setBlobState((prev) => ({
      revisionId: revId,
      url: prev.revisionId === revId ? prev.url : null,
      blob: prev.revisionId === revId ? prev.blob : null,
      loading: true,
      error: null,
    }));

    void portalProofFile(
      {
        token: capturedToken,
        revisionId: revId,
        signal: controller.signal,
      },
      doFetch,
    )
      .then((res) => {
        if (cancelled || !mountedRef.current || activeTokenRef.current !== capturedToken) return;
        if (res.kind === 'ok') {
          const nextUrl = URL.createObjectURL(res.blob);
          if (activeObjectUrlRef.current) {
            URL.revokeObjectURL(activeObjectUrlRef.current);
          }
          activeObjectUrlRef.current = nextUrl;
          setBlobState({
            revisionId: revId,
            url: nextUrl,
            blob: res.blob,
            loading: false,
            error: null,
          });
          return;
        }
        if (activeObjectUrlRef.current) {
          URL.revokeObjectURL(activeObjectUrlRef.current);
          activeObjectUrlRef.current = null;
        }
        if (res.kind === 'otpRequired') {
          setBlobState({
            revisionId: revId,
            url: null,
            blob: null,
            loading: false,
            error: tRef.current('errors.otpRequired'),
          });
          onOtpRequiredRef.current?.();
          return;
        }
        if (res.kind === 'invalidLink') {
          setBlobState({
            revisionId: revId,
            url: null,
            blob: null,
            loading: false,
            error: tRef.current('errors.invalidLink'),
          });
          onInvalidLinkRef.current?.();
          return;
        }
        if (res.kind === 'rateLimited') {
          setBlobState({
            revisionId: revId,
            url: null,
            blob: null,
            loading: false,
            error: tRef.current('errors.rateLimited'),
          });
          return;
        }
        if (res.kind === 'unsupportedType') {
          setBlobState({
            revisionId: revId,
            url: null,
            blob: null,
            loading: false,
            error: tRef.current('errors.unsupportedType'),
          });
          return;
        }
        setBlobState({
          revisionId: revId,
          url: null,
          blob: null,
          loading: false,
          error: publicErrorMessage(res.code ? { code: res.code } : null, tRef.current('errors.loadFailed')),
        });
      })
      .catch((err: unknown) => {
        if (cancelled || controller.signal.aborted || !mountedRef.current) return;
        if (activeObjectUrlRef.current) {
          URL.revokeObjectURL(activeObjectUrlRef.current);
          activeObjectUrlRef.current = null;
        }
        setBlobState({
          revisionId: revId,
          url: null,
          blob: null,
          loading: false,
          error: publicErrorMessage(err, tRef.current('errors.loadFailed')),
        });
      });

    return () => {
      cancelled = true;
      controller.abort();
      if (activeObjectUrlRef.current) {
        URL.revokeObjectURL(activeObjectUrlRef.current);
        activeObjectUrlRef.current = null;
      }
    };
  }, [activeRevision?.id, token, doFetch, blobReloadTick]);

  const mergedRevisionPins = useMemo(() => {
    if (!activeRevision) return [];
    const byId = new Map<string, ProjectPortalPublicProofPin>();
    const local = localPinsByRevision[activeRevision.id] ?? [];
    for (const pin of local) {
      byId.set(pin.id, pin);
    }
    // Server pins always win so status changes (e.g. staff resolving a pin) are reflected.
    for (const pin of activeRevision.pins) {
      byId.set(pin.id, pin);
    }
    return [...byId.values()]
      .sort((a, b) => a.pinNo - b.pinNo)
      .slice(0, MAX_RENDERED_PORTAL_PINS);
  }, [activeRevision, localPinsByRevision]);

  const isLatestRevision =
    activeProof !== null &&
    activeRevision !== null &&
    activeRevision.revisionNo === activeProof.currentRevisionNo;
  const canPlacePin =
    allowProofFeedback &&
    activeProof !== null &&
    activeRevision !== null &&
    activeProof.status !== 'approved' &&
    activeProof.status !== 'archived';
  const canDecide =
    allowProofFeedback &&
    activeProof !== null &&
    activeRevision !== null &&
    isLatestRevision &&
    activeProof.status !== 'approved' &&
    activeProof.status !== 'archived';

  const handlePinSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeProof || !activeRevision || !draftPin || pinSubmitting || !canPlacePin) return;
    const trimmedAuthor = authorName.trim();
    const trimmedBody = pinBody.trim();
    if (!trimmedAuthor) {
      setPinError(t('errors.authorRequired'));
      return;
    }
    if (!trimmedBody) {
      setPinError(t('errors.pinBodyRequired'));
      return;
    }

    const capturedToken = token;
    const submittedProofId = activeProof.id;
    const submittedRevisionId = activeRevision.id;
    setPinSubmitting(true);
    setPinError(null);
    setPinSuccess(null);
    try {
      const res = await portalProofPinCreate(
        {
          token: capturedToken,
          proofId: submittedProofId,
          revisionId: submittedRevisionId,
          pageNo: draftPin.pageNo,
          xPct: draftPin.xPct,
          yPct: draftPin.yPct,
          body: trimmedBody,
          authorName: trimmedAuthor,
        },
        doFetch,
      );
      if (!mountedRef.current || activeTokenRef.current !== capturedToken) return;
      if (res.kind === 'ok') {
        setLocalPinsByRevision((prev) => ({
          ...prev,
          [submittedRevisionId]: [...(prev[submittedRevisionId] ?? []), res.pin],
        }));
        onPinCreated?.(submittedProofId, res.pin);
        if (
          selectedProofIdRef.current === submittedProofId &&
          selectedRevisionIdRef.current === submittedRevisionId
        ) {
          setDraftPin(null);
          setPinBody('');
          setSelectedPinId(res.pin.id);
          setPinSuccess(t('pinSubmittedNotice', { pinNo: String(res.pin.pinNo) }));
        }
        return;
      }
      if (
        selectedProofIdRef.current !== submittedProofId ||
        selectedRevisionIdRef.current !== submittedRevisionId
      ) {
        return;
      }
      if (res.kind === 'otpRequired') {
        setPinError(t('errors.otpRequired'));
        onOtpRequired?.();
        return;
      }
      if (res.kind === 'disabled') {
        setPinError(t('errors.feedbackDisabled'));
        return;
      }
      if (res.kind === 'alreadyApproved') {
        setPinError(t('errors.alreadyApproved'));
        onRefresh?.();
        return;
      }
      if (res.kind === 'limitReached') {
        setPinError(t('errors.pinLimitReached'));
        return;
      }
      if (res.kind === 'rateLimited') {
        setPinError(t('errors.rateLimited'));
        return;
      }
      if (res.kind === 'invalidLink') {
        setPinError(t('errors.invalidLink'));
        onInvalidLink?.();
        return;
      }
      setPinError(
        publicErrorMessage(res.code ? { code: res.code } : null, t('errors.pinSubmitFailed')),
      );
    } catch (err) {
      if (
        !mountedRef.current ||
        activeTokenRef.current !== capturedToken ||
        selectedProofIdRef.current !== submittedProofId ||
        selectedRevisionIdRef.current !== submittedRevisionId
      ) {
        return;
      }
      setPinError(publicErrorMessage(err, t('errors.pinSubmitFailed')));
    } finally {
      if (mountedRef.current && activeTokenRef.current === capturedToken) {
        setPinSubmitting(false);
      }
    }
  };

  const handleConfirmDecision = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeProof || !activeRevision || !pendingDecision || decisionSubmitting || !canDecide) {
      return;
    }
    const trimmedName = authorName.trim();
    if (!trimmedName) {
      setDecisionError(t('errors.authorRequired'));
      return;
    }

    const capturedToken = token;
    const submittedProofId = activeProof.id;
    const submittedRevisionId = activeRevision.id;
    setDecisionSubmitting(true);
    setDecisionError(null);
    setDecisionSuccess(null);
    try {
      const res = await portalProofDecide(
        {
          token: capturedToken,
          proofId: submittedProofId,
          revisionId: submittedRevisionId,
          decision: pendingDecision,
          decidedByName: trimmedName,
          decisionNote: decisionNote.trim() ? decisionNote.trim() : null,
        },
        doFetch,
      );
      if (!mountedRef.current || activeTokenRef.current !== capturedToken) return;
      if (res.kind === 'ok') {
        setLocalDecisionByProof((prev) => ({
          ...prev,
          [submittedProofId]: res.proof,
        }));
        onProofDecided?.(res.proof);
        if (selectedProofIdRef.current === submittedProofId) {
          setPendingDecision(null);
          setDecisionNote('');
          setDecisionSuccess(
            res.proof.decision === 'approved'
              ? t('decisionApprovedNotice')
              : t('decisionChangesNotice'),
          );
        }
        return;
      }
      if (selectedProofIdRef.current !== submittedProofId) return;
      if (res.kind === 'otpRequired') {
        setDecisionError(t('errors.otpRequired'));
        onOtpRequired?.();
        return;
      }
      if (res.kind === 'disabled') {
        setDecisionError(t('errors.feedbackDisabled'));
        return;
      }
      if (res.kind === 'alreadyApproved') {
        setDecisionError(t('errors.alreadyApproved'));
        setPendingDecision(null);
        onRefresh?.();
        return;
      }
      if (res.kind === 'staleRevision') {
        setDecisionError(t('errors.staleRevision'));
        setPendingDecision(null);
        // Remember the stale revision so the sync effect jumps to the refreshed latest revision once loaded.
        jumpToLatestFromRef.current = {
          proofId: submittedProofId,
          revisionId: submittedRevisionId,
        };
        onRefresh?.();
        return;
      }
      if (res.kind === 'rateLimited') {
        setDecisionError(t('errors.rateLimited'));
        return;
      }
      if (res.kind === 'invalidLink') {
        setDecisionError(t('errors.invalidLink'));
        onInvalidLink?.();
        return;
      }
      setDecisionError(
        publicErrorMessage(res.code ? { code: res.code } : null, t('errors.decisionFailed')),
      );
    } catch (err) {
      if (
        !mountedRef.current ||
        activeTokenRef.current !== capturedToken ||
        selectedProofIdRef.current !== submittedProofId ||
        selectedRevisionIdRef.current !== submittedRevisionId
      ) {
        return;
      }
      setDecisionError(publicErrorMessage(err, t('errors.decisionFailed')));
    } finally {
      if (mountedRef.current && activeTokenRef.current === capturedToken) {
        setDecisionSubmitting(false);
      }
    }
  };

  const canvasLabels = useMemo(
    () => ({
      canvasAria: t('canvas.aria'),
      clickToPinHint: t('canvas.clickToPinHint'),
      readOnlyHint: t('canvas.readOnlyHint'),
      loadingPreview: t('canvas.loadingPreview'),
      loadErrorFallback: t('errors.loadFailed'),
      retryBtn: t('actions.retry'),
      downloadBtn: t('actions.downloadFile'),
      unsupportedPreview: t('errors.unsupportedType'),
      pdfPageLabel: (page: number, total: number) =>
        t('canvas.pdfPageLabel', { page: String(page), total: String(total) }),
      pdfPrevPageAria: t('canvas.pdfPrevPageAria'),
      pdfNextPageAria: t('canvas.pdfNextPageAria'),
      pdfPageSelectAria: t('canvas.pdfPageSelectAria'),
      pdfFallbackTitle: t('canvas.pdfFallbackTitle'),
      pdfFallbackHint: t('canvas.pdfFallbackHint'),
      pinMarkerAria: (pinNo: number, author: string, snippet: string) =>
        t('canvas.pinMarkerAria', {
          pinNo: String(pinNo),
          author,
          snippet,
        }),
      draftPinAria: t('canvas.draftPinAria'),
      addPinKeyboardBtn: t('canvas.addPinKeyboardBtn'),
    }),
    [t],
  );

  if (proofs.length === 0 || !activeProof) {
    return null;
  }

  return (
    <section
      className="space-y-4"
      aria-label={t('sectionAria')}
      data-testid="client-portal-proofing-section"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <h2 className="text-sm font-semibold text-foreground">{t('heading')}</h2>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <Badge variant="outline" className="tabular-nums">
          {t('countBadge', { count: String(proofs.length) })}
        </Badge>
      </div>

      {/* Proof selector pills */}
      {proofs.length > 1 && (
        <div
          className="flex flex-wrap items-center gap-2"
          role="tablist"
          aria-label={t('proofTabsAria')}
          data-testid="portal-proof-tabs"
        >
          {proofs.map((item) => {
            const effectiveItem = mergePortalProofDecision(item, localDecisionByProof[item.id]);
            const displayStatus = effectiveItem.status;
            const isSelected = item.id === activeProof.id;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={isSelected}
                onClick={() => {
                  jumpToLatestFromRef.current = null;
                  setSelectedProofId(item.id);
                  setSelectedRevisionId(item.revisions[0]?.id ?? '');
                  setActivePage(1);
                  setSelectedPinId(null);
                  setDraftPin(null);
                  setPinBody('');
                  setPinError(null);
                  setPinSuccess(null);
                  setPendingDecision(null);
                  setDecisionNote('');
                  setDecisionError(null);
                  setDecisionSuccess(null);
                }}
                data-testid={`portal-proof-tab-${item.id}`}
                className={cn(
                  'inline-flex min-h-11 items-center gap-2 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-9',
                  isSelected
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-border bg-card text-foreground hover:bg-accent/50',
                )}
              >
                <span className="font-mono">{item.code}</span>
                <span className="max-w-44 truncate">{item.title}</span>
                <Badge variant={proofStatusBadgeVariant(displayStatus)}>
                  {t(`status.${displayStatus}`)}
                </Badge>
              </button>
            );
          })}
        </div>
      )}

      <Card data-testid={`portal-proof-card-${activeProof.id}`}>
        <CardContent className="space-y-4 p-4">
          {/* Active proof header */}
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline" className="font-mono text-xs">
                  {activeProof.code}
                </Badge>
                <h3 className="break-words text-sm font-semibold text-foreground">
                  {activeProof.title}
                </h3>
                <Badge
                  variant={proofStatusBadgeVariant(activeProof.status)}
                  data-testid="portal-proof-status-badge"
                >
                  {t(`status.${activeProof.status}`)}
                </Badge>
              </div>
              {activeProof.description && (
                <p className="text-xs text-muted-foreground whitespace-pre-wrap">
                  {activeProof.description}
                </p>
              )}
            </div>

            {activeProof.revisions.length > 1 && (
              <div
                className="flex flex-wrap items-center gap-1"
                role="group"
                aria-label={t('revisionSwitcherAria')}
                data-testid="portal-proof-revisions"
              >
                {activeProof.revisions.map((rev) => (
                  <Button
                    key={rev.id}
                    type="button"
                    size="sm"
                    variant={rev.id === activeRevision?.id ? 'default' : 'outline'}
                    className="min-h-11 font-mono md:min-h-8"
                    onClick={() => {
                      jumpToLatestFromRef.current = null;
                      setSelectedRevisionId(rev.id);
                      setActivePage(1);
                      setSelectedPinId(null);
                      setDraftPin(null);
                      setPinBody('');
                      setPinError(null);
                      setPinSuccess(null);
                      setPendingDecision(null);
                      setDecisionNote('');
                      setDecisionError(null);
                    }}
                    data-testid={`portal-proof-rev-v${rev.revisionNo}`}
                  >
                    v{rev.revisionNo}
                  </Button>
                ))}
              </div>
            )}
          </div>

          {/* Client-safe decision banner (NEVER renders internal decisionNote) */}
          {activeProof.decision && (
            <Alert
              className={cn(
                activeProof.decision === 'approved'
                  ? 'border-success/40 bg-success/10'
                  : 'border-warning/40 bg-warning/10',
              )}
              data-testid="portal-proof-decision-status"
            >
              <AlertDescription className="space-y-1 text-xs text-foreground">
                <div className="flex flex-wrap items-center gap-2 font-medium">
                  <Badge variant={activeProof.decision === 'approved' ? 'success' : 'warning'}>
                    {t(`decisions.${activeProof.decision}`)}
                  </Badge>
                  {activeProof.decidedByName && (
                    <span>{t('decisions.recordedBy', { name: activeProof.decidedByName })}</span>
                  )}
                  {activeProof.decidedAt && (
                    <span className="text-muted-foreground tabular-nums">
                      · {formatDay(activeProof.decidedAt)}
                    </span>
                  )}
                </div>
                {activeProof.decidedVia === 'portal' && activeProof.decisionNote && (
                  <p className="text-muted-foreground whitespace-pre-wrap">
                    {activeProof.decisionNote}
                  </p>
                )}
              </AlertDescription>
            </Alert>
          )}

          {pinSuccess && (
            <Alert
              className="border-success/40 bg-success/10"
              role="status"
              aria-live="polite"
              data-testid="portal-proof-pin-success"
            >
              <AlertDescription className="text-xs font-medium text-foreground">
                {pinSuccess}
              </AlertDescription>
            </Alert>
          )}

          {decisionSuccess && (
            <Alert
              className="border-success/40 bg-success/10"
              role="status"
              aria-live="polite"
              data-testid="portal-proof-decision-success"
            >
              <AlertDescription className="text-xs font-medium text-foreground">
                {decisionSuccess}
              </AlertDescription>
            </Alert>
          )}

          {decisionError && (
            <div data-testid="portal-proof-decision-error">
              <ErrorText>{decisionError}</ErrorText>
            </div>
          )}

          {activeRevision && (
            <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_300px]">
              <div className="min-w-0 space-y-3">
                <ProjectProofCanvas
                  revision={activeRevision}
                  blob={blobState.blob}
                  blobUrl={blobState.url}
                  loading={blobState.loading}
                  error={blobState.error}
                  pins={mergedRevisionPins}
                  activePage={activePage}
                  onPageChange={setActivePage}
                  selectedPinId={selectedPinId}
                  onSelectPin={setSelectedPinId}
                  draftPin={draftPin}
                  canPlacePin={canPlacePin}
                  onPlacePin={(coords) => {
                    setDraftPin(coords);
                    setPinError(null);
                    setPinSuccess(null);
                  }}
                  onDownload={
                    blobState.blob
                      ? () => triggerBlobDownload(blobState.blob!, activeRevision.filename)
                      : undefined
                  }
                  onRetryLoad={() => setBlobReloadTick((n) => n + 1)}
                  labels={canvasLabels}
                  testIdPrefix="portal-proof-canvas"
                />

                {/* Inline Client Pin Composer */}
                {draftPin && canPlacePin && (
                  <div
                    className="space-y-3 rounded-lg border border-border bg-muted/20 p-3.5"
                    data-testid="portal-proof-pin-composer"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h4 className="text-xs font-semibold text-foreground">
                        {t('pinComposerHeading', {
                          page: String(draftPin.pageNo),
                          x: draftPin.xPct,
                          y: draftPin.yPct,
                        })}
                      </h4>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11 md:min-h-7"
                        onClick={() => {
                          setDraftPin(null);
                          setPinBody('');
                          setPinError(null);
                        }}
                      >
                        {t('actions.cancel')}
                      </Button>
                    </div>
                    {pinError && (
                      <div data-testid="portal-proof-pin-error">
                        <ErrorText>{pinError}</ErrorText>
                      </div>
                    )}
                    <form onSubmit={(e) => void handlePinSubmit(e)} className="space-y-2.5">
                      <div className="space-y-1">
                        <Label htmlFor={pinAuthorInputId} className="text-xs">
                          {t('form.authorNameLabel')}
                        </Label>
                        <Input
                          id={pinAuthorInputId}
                          required
                          maxLength={PROJECT_PROOF_AUTHOR_NAME_MAX}
                          disabled={pinSubmitting}
                          value={authorName}
                          placeholder={t('form.authorNamePlaceholder')}
                          onChange={(e) => {
                            setAuthorName(e.target.value);
                            onAuthorNameChange?.(e.target.value);
                          }}
                          className="min-h-11"
                          data-testid="portal-proof-pin-author"
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={pinBodyInputId} className="text-xs">
                          {t('form.pinBodyLabel')}
                        </Label>
                        <Textarea
                          id={pinBodyInputId}
                          rows={3}
                          required
                          maxLength={PROJECT_PROOF_PIN_BODY_MAX}
                          disabled={pinSubmitting}
                          value={pinBody}
                          placeholder={t('form.pinBodyPlaceholder')}
                          onChange={(e) => setPinBody(e.target.value)}
                          data-testid="portal-proof-pin-body"
                        />
                      </div>
                      <div className="flex justify-end">
                        <Button
                          type="submit"
                          size="sm"
                          className="min-h-11 md:min-h-9"
                          loading={pinSubmitting}
                          disabled={pinSubmitting || !authorName.trim() || !pinBody.trim()}
                          data-testid="portal-proof-pin-submit"
                        >
                          {t('actions.submitPin')}
                        </Button>
                      </div>
                    </form>
                  </div>
                )}

                {/* 1-Click Client Sign-Off Bar */}
                {canDecide && (
                  <div
                    className="space-y-3 rounded-lg border border-border bg-muted/20 p-3.5"
                    data-testid="portal-proof-decision-bar"
                  >
                    <div className="space-y-0.5">
                      <h4 className="text-sm font-semibold text-foreground">
                        {t('decisions.heading')}
                      </h4>
                      <p className="text-xs text-muted-foreground">
                        {t('decisions.hint', { rev: String(activeRevision.revisionNo) })}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        className="min-h-11 md:min-h-9"
                        disabled={decisionSubmitting}
                        onClick={() => {
                          setPendingDecision('approved');
                          setDecisionError(null);
                        }}
                        data-testid="portal-proof-approve-btn"
                      >
                        <ProjectIcon name="check" className="size-4" />
                        <span>{t('decisions.approveBtn')}</span>
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 md:min-h-9"
                        disabled={decisionSubmitting}
                        onClick={() => {
                          setPendingDecision('changes_requested');
                          setDecisionError(null);
                        }}
                        data-testid="portal-proof-changes-btn"
                      >
                        <ProjectIcon name="alertTriangle" className="size-4" />
                        <span>{t('decisions.requestChangesBtn')}</span>
                      </Button>
                    </div>

                    {pendingDecision && (
                      <form
                        onSubmit={(e) => void handleConfirmDecision(e)}
                        className="space-y-2.5 rounded-md border border-border bg-card p-3"
                        data-testid="portal-proof-decision-confirm-form"
                      >
                        <p className="text-xs font-semibold text-foreground">
                          {pendingDecision === 'approved'
                            ? t('decisions.confirmApproveHeading')
                            : t('decisions.confirmChangesHeading')}
                        </p>
                        <div className="space-y-1">
                          <Label htmlFor={decideAuthorInputId} className="text-xs">
                            {t('form.authorNameLabel')}
                          </Label>
                          <Input
                            id={decideAuthorInputId}
                            required
                            maxLength={PROJECT_PROOF_AUTHOR_NAME_MAX}
                            disabled={decisionSubmitting}
                            value={authorName}
                            placeholder={t('form.authorNamePlaceholder')}
                            onChange={(e) => {
                              setAuthorName(e.target.value);
                              onAuthorNameChange?.(e.target.value);
                            }}
                            className="min-h-11"
                            data-testid="portal-proof-decision-author"
                          />
                        </div>
                        <div className="space-y-1">
                          <Label htmlFor={decideNoteInputId} className="text-xs">
                            {t('decisions.noteLabel')}
                          </Label>
                          <Textarea
                            id={decideNoteInputId}
                            rows={2}
                            maxLength={PROJECT_PROOF_DECISION_NOTE_MAX}
                            disabled={decisionSubmitting}
                            value={decisionNote}
                            placeholder={t('decisions.notePlaceholder')}
                            onChange={(e) => setDecisionNote(e.target.value)}
                            data-testid="portal-proof-decision-note"
                          />
                        </div>
                        <div className="flex flex-wrap justify-end gap-2">
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="min-h-11 md:min-h-8"
                            disabled={decisionSubmitting}
                            onClick={() => setPendingDecision(null)}
                          >
                            {t('actions.cancel')}
                          </Button>
                          <Button
                            type="submit"
                            size="sm"
                            className="min-h-11 md:min-h-8"
                            loading={decisionSubmitting}
                            disabled={decisionSubmitting || !authorName.trim()}
                            data-testid="portal-proof-decision-confirm-btn"
                          >
                            {t('actions.confirm')}
                          </Button>
                        </div>
                      </form>
                    )}
                  </div>
                )}
              </div>

              {/* Right: Pin Thread List */}
              <div className="space-y-2.5" data-testid="portal-proof-pins-list">
                <div className="flex items-center justify-between gap-2">
                  <h4 className="text-xs font-semibold text-muted-foreground">
                    {t('pinsHeading', { count: String(mergedRevisionPins.length) })}
                  </h4>
                </div>
                {mergedRevisionPins.length === 0 ? (
                  <p className="rounded-md border border-border bg-muted/20 p-3 text-center text-xs text-muted-foreground">
                    {canPlacePin ? t('pinsEmptyInteractive') : t('pinsEmptyReadOnly')}
                  </p>
                ) : (
                  <div className="space-y-2" role="list" aria-label={t('pinsListAria')}>
                    {mergedRevisionPins.map((pin) => {
                      const isSelected = pin.id === selectedPinId;
                      return (
                        <div key={pin.id} role="listitem">
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedPinId(pin.id);
                              if (pin.pageNo !== activePage) {
                                setActivePage(pin.pageNo);
                              }
                            }}
                            data-testid={`portal-proof-pin-item-${pin.pinNo}`}
                            className={cn(
                              'flex min-h-11 w-full flex-col gap-1 rounded-md border p-2.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                              isSelected
                                ? 'border-primary bg-primary/5'
                                : 'border-border bg-card hover:bg-accent/50',
                            )}
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge variant="outline" className="font-mono text-xs tabular-nums">
                                #{pin.pinNo}
                              </Badge>
                              <Badge variant={proofPinStatusBadgeVariant(pin.status)}>
                                {t(`pinStatus.${pin.status}`)}
                              </Badge>
                              {activeRevision.pageCount > 1 && (
                                <span className="text-xs text-muted-foreground tabular-nums">
                                  {t('pageTag', { page: String(pin.pageNo) })}
                                </span>
                              )}
                            </div>
                            <p className="break-words text-xs text-foreground whitespace-pre-wrap">
                              {pin.body}
                            </p>
                            <p className="text-xs text-muted-foreground">
                              {pin.authorName} · {formatDay(pin.createdAt)}
                            </p>
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
