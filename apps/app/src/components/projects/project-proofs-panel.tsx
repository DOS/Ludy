// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 38A Slice 2 (#12187): Internal Deliverable Proofing Studio.
// Mounted in the `proofs` tab of Project Detail (`apps/app/src/routes/projects.tsx`).
// Supports proof lifecycle (create, edit, portalVisible toggle, archive), multipart revision
// upload & switcher (v1/v2/v3), click-to-pin visual markup, resolve/reopen, 1-click convert
// pin to task, tainted client-pin labeling, internal decisions, and Wave 38A Slice 3 advisorSlot.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
} from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  PROJECT_PROOF_DECISION_NOTE_MAX,
  PROJECT_PROOF_DESCRIPTION_MAX,
  PROJECT_PROOF_KINDS,
  PROJECT_PROOF_LIST_LIMIT_MAX,
  PROJECT_PROOF_PIN_BODY_MAX,
  PROJECT_PROOF_REVISION_NOTES_MAX,
  PROJECT_PROOF_TITLE_MAX,
  vietnamToday,
  type ProjectProofDecision,
  type ProjectProofDetail,
  type ProjectProofItem,
  type ProjectProofKind,
  type ProjectProofListResult,
  type ProjectProofPinItem,
  type ProjectProofRevisionItem,
  type ProjectProofStatus,
  type ProjectStatus,
  type ProjectTaskCard,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Switch } from '@ludy/ui/components/switch';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import type { Locale } from '../../i18n/locale.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import { triggerBlobDownload } from '../../lib/attachments.ts';
import { formatFileSize } from '../../lib/format.ts';
import {
  PROJECT_PROOF_ACCEPT_ATTR,
  fetchProjectProofRevisionBlob,
  proofPinStatusBadgeVariant,
  proofStatusBadgeVariant,
  uploadProjectProofRevision,
  validateProjectProofRevisionFile,
  type AuthenticatedApiFetch,
  type ProjectProofFileValidationReason,
} from '../../lib/project-proofs.ts';
import { toast } from '../../lib/toast.ts';
import { Empty, ErrorText, ListSkeleton } from '../ui.tsx';
import { ProjectProofCanvas, type CanvasDraftPin } from './project-proof-canvas.tsx';

export interface ProjectProofsAdvisorContext {
  projectId: string;
  proof: ProjectProofDetail | null;
  onReload: () => void;
}

export interface ProjectProofsPanelProps {
  slug: string;
  projectId: string;
  projectName: string;
  projectStatus: ProjectStatus;
  canWrite: boolean;
  canManage: boolean;
  tasks?: readonly ProjectTaskCard[] | undefined;
  onOpenTask?: ((taskId: string) => void) | undefined;
  onOpenPortalTab?: (() => void) | undefined;
  advisorSlot?: ((ctx: ProjectProofsAdvisorContext) => ReactNode) | undefined;
  initialListData?: ProjectProofListResult | undefined;
  initialDetailData?: ProjectProofDetail | undefined;
  doApiFetch?: AuthenticatedApiFetch | undefined;
}

const PROOF_STATUS_FILTERS: ReadonlyArray<'all' | ProjectProofStatus> = [
  'all',
  'draft',
  'in_review',
  'changes_requested',
  'approved',
  'archived',
];

const MAX_RENDERED_PINS = 100;

function formatVietnamDay(iso: string | null | undefined, formatDate: (d: string) => string): string {
  if (!iso) return '';
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? '' : formatDate(vietnamToday(parsed));
}

function extractErrorCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as { code?: unknown; data?: { code?: unknown } };
  if (typeof e.data?.code === 'string' && e.data.code) return e.data.code;
  if (typeof e.code === 'string' && e.code) return e.code;
  return null;
}

interface ProofMetadataDialogProps {
  mode: 'create' | 'edit';
  proof: ProjectProofItem | null;
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (proof: ProjectProofItem) => void;
}

function ProofMetadataDialog({
  mode,
  proof,
  projectId,
  open,
  onOpenChange,
  onSaved,
}: ProofMetadataDialogProps) {
  const t = useTranslations('projects.proofs');
  const tc = useTranslations('common');
  const titleId = useId();
  const descId = useId();
  const kindId = useId();
  const portalToggleId = useId();

  const [title, setTitle] = useState(proof?.title ?? '');
  const [description, setDescription] = useState(proof?.description ?? '');
  const [deliverableKind, setDeliverableKind] = useState<ProjectProofKind>(
    proof?.deliverableKind ?? 'design',
  );
  const [portalVisible, setPortalVisible] = useState<boolean>(proof?.portalVisible ?? false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTitle(proof?.title ?? '');
    setDescription(proof?.description ?? '');
    setDeliverableKind(proof?.deliverableKind ?? 'design');
    setPortalVisible(proof?.portalVisible ?? false);
    setFormError(null);
  }, [open, proof]);

  const createMutation = useMutation(
    orpc.projects.proofs.create.mutationOptions({
      onSuccess: (res) => {
        toast(t('toasts.created'), 'success');
        onSaved(res.proof);
        onOpenChange(false);
      },
      onError: (err) => {
        setFormError(errorMessage(err));
      },
    }),
  );

  const updateMutation = useMutation(
    orpc.projects.proofs.update.mutationOptions({
      onSuccess: (res) => {
        toast(t('toasts.updated'), 'success');
        onSaved(res.proof);
        onOpenChange(false);
      },
      onError: (err) => {
        setFormError(errorMessage(err));
      },
    }),
  );

  const busy = createMutation.isPending || updateMutation.isPending;
  const canTogglePortalInEdit =
    mode === 'edit' && proof !== null && proof.revisionCount > 0 && proof.status !== 'archived';

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setFormError(t('errors.titleRequired'));
      return;
    }
    setFormError(null);
    const trimmedDesc = description.trim();
    if (mode === 'create') {
      createMutation.mutate({
        projectId,
        title: trimmedTitle,
        description: trimmedDesc ? trimmedDesc : null,
        deliverableKind,
        portalVisible: false,
        idempotencyKey: crypto.randomUUID(),
      });
    } else if (proof) {
      updateMutation.mutate({
        projectId,
        proofId: proof.id,
        title: trimmedTitle,
        description: trimmedDesc ? trimmedDesc : null,
        deliverableKind,
        ...(canTogglePortalInEdit
          ? {
              portalVisible,
              ...(portalVisible && proof.status === 'draft' ? { status: 'in_review' as const } : {}),
            }
          : {}),
        idempotencyKey: crypto.randomUUID(),
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={tc('close')} className="sm:max-w-lg" data-testid="proof-metadata-dialog">
        <DialogHeader>
          <DialogTitle>{mode === 'create' ? t('dialogs.createTitle') : t('dialogs.editTitle')}</DialogTitle>
          <DialogDescription>
            {mode === 'create' ? t('dialogs.createDescription') : t('dialogs.editDescription')}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {formError && <ErrorText>{formError}</ErrorText>}

          <div className="space-y-1.5">
            <Label htmlFor={titleId}>{t('form.titleLabel')}</Label>
            <Input
              id={titleId}
              required
              maxLength={PROJECT_PROOF_TITLE_MAX}
              disabled={busy}
              value={title}
              placeholder={t('form.titlePlaceholder')}
              onChange={(e) => setTitle(e.target.value)}
              className="min-h-11"
              data-testid="proof-form-title"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={kindId}>{t('form.kindLabel')}</Label>
            <NativeSelect
              id={kindId}
              disabled={busy}
              value={deliverableKind}
              onChange={(e) => setDeliverableKind(e.target.value as ProjectProofKind)}
              className="w-full [&>select]:min-h-11"
              data-testid="proof-form-kind"
            >
              {PROJECT_PROOF_KINDS.map((kind) => (
                <NativeSelectOption key={kind} value={kind}>
                  {t(`kinds.${kind}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={descId}>{t('form.descriptionLabel')}</Label>
            <Textarea
              id={descId}
              rows={3}
              maxLength={PROJECT_PROOF_DESCRIPTION_MAX}
              disabled={busy}
              value={description}
              placeholder={t('form.descriptionPlaceholder')}
              onChange={(e) => setDescription(e.target.value)}
              data-testid="proof-form-description"
            />
          </div>

          {mode === 'edit' && proof && (
            <div className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted/20 px-3 py-2.5">
              <div className="space-y-0.5">
                <Label htmlFor={portalToggleId} className="text-sm font-medium">
                  {t('form.portalVisibleLabel')}
                </Label>
                <p className="text-xs text-muted-foreground">
                  {canTogglePortalInEdit
                    ? t('form.portalVisibleHint')
                    : t('form.portalVisibleNeedsRevision')}
                </p>
              </div>
              <Switch
                id={portalToggleId}
                checked={portalVisible}
                disabled={busy || !canTogglePortalInEdit}
                onCheckedChange={setPortalVisible}
                data-testid="proof-form-portal-visible"
              />
            </div>
          )}

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11 md:min-h-9"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              {t('actions.cancel')}
            </Button>
            <Button
              type="submit"
              className="min-h-11 md:min-h-9"
              loading={busy}
              disabled={busy || !title.trim()}
              data-testid="proof-form-submit"
            >
              {mode === 'create' ? t('actions.createSubmit') : t('actions.saveChanges')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ProjectProofsPanel({
  slug,
  projectId,
  projectName,
  projectStatus,
  canWrite,
  canManage,
  tasks = [],
  onOpenTask,
  onOpenPortalTab,
  advisorSlot,
  initialListData,
  initialDetailData,
  doApiFetch,
}: ProjectProofsPanelProps) {
  const t = useTranslations('projects.proofs');
  const tc = useTranslations('common');
  const locale = useLocale() as Locale;
  const f = useFormat();
  const qc = useQueryClient();

  const isProjectArchived = projectStatus === 'archived';
  const effectiveCanWrite = canWrite && !isProjectArchived;
  const effectiveCanManage = canManage && !isProjectArchived;

  const [statusFilter, setStatusFilter] = useState<'all' | ProjectProofStatus>('all');
  const [kindFilter, setKindFilter] = useState<'all' | ProjectProofKind>('all');
  const [selectedProofId, setSelectedProofId] = useState<string | null>(
    () => initialDetailData?.proof.id ?? initialListData?.items[0]?.id ?? null,
  );
  const [selectedRevisionId, setSelectedRevisionId] = useState<string | null>(
    () => initialDetailData?.revisions[0]?.id ?? null,
  );
  const [activePage, setActivePage] = useState<number>(1);
  const [selectedPinId, setSelectedPinId] = useState<string | null>(null);
  const [pinFilterStatus, setPinFilterStatus] = useState<'all' | 'open'>('all');
  const [draftPin, setDraftPin] = useState<CanvasDraftPin | null>(null);
  const [pinBody, setPinBody] = useState('');
  const [pinError, setPinError] = useState<string | null>(null);

  const [metadataDialog, setMetadataDialog] = useState<
    { mode: 'create'; proof: null } | { mode: 'edit'; proof: ProjectProofItem } | null
  >(null);
  const [archiveTarget, setArchiveTarget] = useState<ProjectProofItem | null>(null);

  const [uploadNotes, setUploadNotes] = useState('');
  const [uploadingRevision, setUploadingRevision] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const uploadInputId = useId();
  const uploadNotesId = useId();
  const pinBodyId = useId();
  const decisionNoteId = useId();

  const [decisionNote, setDecisionNote] = useState('');
  const [pendingDecision, setPendingDecision] = useState<ProjectProofDecision | null>(null);
  const [decisionError, setDecisionError] = useState<string | null>(null);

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
  const selectedProofIdRef = useRef<string | null>(selectedProofId);
  selectedProofIdRef.current = selectedProofId;
  const selectedRevisionIdRef = useRef<string | null>(selectedRevisionId);
  selectedRevisionIdRef.current = selectedRevisionId;
  const pendingProofIdRef = useRef<string | null>(null);
  const pendingRevisionIdRef = useRef<string | null>(null);
  const jumpToLatestFromRef = useRef<{ proofId: string; revisionId: string } | null>(null);

  useEffect(() => {
    pendingProofIdRef.current = null;
    pendingRevisionIdRef.current = null;
    jumpToLatestFromRef.current = null;
    setStatusFilter('all');
    setKindFilter('all');
    setSelectedProofId(initialDetailData?.proof.id ?? initialListData?.items[0]?.id ?? null);
    setSelectedRevisionId(initialDetailData?.revisions[0]?.id ?? null);
    setActivePage(1);
    setSelectedPinId(null);
    setDraftPin(null);
    setPinBody('');
    setPinError(null);
    setUploadNotes('');
    setUploadError(null);
    setDecisionNote('');
    setPendingDecision(null);
    setDecisionError(null);
  }, [slug, projectId, initialDetailData, initialListData]);

  // Always clear per-proof draft/decision state whenever the active proof changes.
  useEffect(() => {
    pendingRevisionIdRef.current = null;
    jumpToLatestFromRef.current = null;
    setActivePage(1);
    setSelectedPinId(null);
    setDraftPin(null);
    setPinBody('');
    setPinError(null);
    setUploadNotes('');
    setUploadError(null);
    setPendingDecision(null);
    setDecisionNote('');
    setDecisionError(null);
  }, [selectedProofId]);

  const listInput = useMemo(
    () => ({
      projectId,
      ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
      includeArchived: statusFilter === 'archived',
      limit: PROJECT_PROOF_LIST_LIMIT_MAX,
      offset: 0,
    }),
    [projectId, statusFilter],
  );

  const listQuery = useQuery({
    ...orpc.projects.proofs.list.queryOptions({ input: listInput }),
    enabled: initialListData === undefined,
  });

  const resolvedListData = initialListData ?? listQuery.data;
  const allProofs = resolvedListData?.items ?? [];
  const filteredProofs = useMemo(
    () =>
      allProofs.filter((item) => {
        if (initialListData !== undefined) {
          if (statusFilter === 'all' && item.status === 'archived') return false;
          if (statusFilter !== 'all' && item.status !== statusFilter) return false;
        }
        if (kindFilter !== 'all' && item.deliverableKind !== kindFilter) return false;
        return true;
      }),
    [allProofs, initialListData, statusFilter, kindFilter],
  );

  useEffect(() => {
    if (filteredProofs.length === 0) return;
    if (pendingProofIdRef.current && filteredProofs.some((item) => item.id === pendingProofIdRef.current)) {
      pendingProofIdRef.current = null;
      return;
    }
    if (pendingProofIdRef.current && selectedProofId === pendingProofIdRef.current) {
      return;
    }
    if (!selectedProofId || !filteredProofs.some((item) => item.id === selectedProofId)) {
      setSelectedProofId(filteredProofs[0]?.id ?? null);
    }
  }, [filteredProofs, selectedProofId]);

  const hasInitialDetail =
    initialDetailData !== undefined && initialDetailData.proof.id === selectedProofId;
  const detailQuery = useQuery({
    ...orpc.projects.proofs.get.queryOptions({
      input: { projectId, proofId: selectedProofId ?? '' },
    }),
    enabled: Boolean(selectedProofId) && !hasInitialDetail,
  });

  const activeDetail: ProjectProofDetail | null = hasInitialDetail
    ? initialDetailData
    : (detailQuery.data ?? null);
  const activeProof = activeDetail?.proof ?? null;
  const revisions = activeDetail?.revisions ?? [];
  const allPins = activeDetail?.pins ?? [];

  const activeRevision: ProjectProofRevisionItem | null = useMemo(() => {
    if (revisions.length === 0) return null;
    if (selectedRevisionId) {
      const found = revisions.find((r) => r.id === selectedRevisionId);
      if (found) return found;
    }
    return revisions[0] ?? null;
  }, [revisions, selectedRevisionId]);

  useEffect(() => {
    const jump = jumpToLatestFromRef.current;
    if (jump && activeProof && activeProof.id === jump.proofId) {
      const latest = revisions[0] ?? null;
      if (latest && latest.id !== jump.revisionId) {
        jumpToLatestFromRef.current = null;
        setSelectedRevisionId(latest.id);
        setActivePage(1);
        setDraftPin(null);
        setSelectedPinId(null);
        setPinBody('');
        setPinError(null);
        setPendingDecision(null);
        setDecisionNote('');
        return;
      }
    }
    if (pendingRevisionIdRef.current && revisions.some((r) => r.id === pendingRevisionIdRef.current)) {
      const targetId = pendingRevisionIdRef.current;
      pendingRevisionIdRef.current = null;
      if (selectedRevisionId !== targetId) {
        setSelectedRevisionId(targetId);
      }
      setActivePage(1);
      setDraftPin(null);
      setSelectedPinId(null);
      setPinBody('');
      setPinError(null);
      setPendingDecision(null);
      setDecisionNote('');
      setDecisionError(null);
      return;
    }
    if (pendingRevisionIdRef.current && selectedRevisionId === pendingRevisionIdRef.current) {
      return;
    }
    if (!activeRevision) {
      setSelectedRevisionId(null);
      setActivePage(1);
      return;
    }
    if (selectedRevisionId !== activeRevision.id) {
      setSelectedRevisionId(activeRevision.id);
      setActivePage(1);
      setDraftPin(null);
      setSelectedPinId(null);
      setPinBody('');
      setPinError(null);
      setPendingDecision(null);
      setDecisionNote('');
    }
  }, [activeProof, revisions, activeRevision, selectedRevisionId]);

  // Load authenticated revision blob via fetch + URL.createObjectURL with strict cleanup.
  useEffect(() => {
    const revId = activeRevision?.id ?? null;
    if (!revId) {
      if (activeObjectUrlRef.current) {
        URL.revokeObjectURL(activeObjectUrlRef.current);
        activeObjectUrlRef.current = null;
      }
      setBlobState({ revisionId: null, url: null, blob: null, loading: false, error: null });
      return;
    }

    const controller = new AbortController();
    let cancelled = false;

    setBlobState((prev) => ({
      revisionId: revId,
      url: prev.revisionId === revId ? prev.url : null,
      blob: prev.revisionId === revId ? prev.blob : null,
      loading: true,
      error: null,
    }));

    void fetchProjectProofRevisionBlob({
      revisionId: revId,
      orgSlug: slug,
      signal: controller.signal,
      doApiFetch,
    })
      .then((blob) => {
        if (cancelled) return;
        const nextUrl = URL.createObjectURL(blob);
        if (activeObjectUrlRef.current) {
          URL.revokeObjectURL(activeObjectUrlRef.current);
        }
        activeObjectUrlRef.current = nextUrl;
        setBlobState({
          revisionId: revId,
          url: nextUrl,
          blob,
          loading: false,
          error: null,
        });
      })
      .catch((err: unknown) => {
        if (cancelled || controller.signal.aborted) return;
        if (activeObjectUrlRef.current) {
          URL.revokeObjectURL(activeObjectUrlRef.current);
          activeObjectUrlRef.current = null;
        }
        setBlobState({
          revisionId: revId,
          url: null,
          blob: null,
          loading: false,
          error: errorMessage(err),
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
  }, [activeRevision?.id, slug, doApiFetch, blobReloadTick]);

  const reloadAll = useCallback(() => {
    void qc.invalidateQueries({ queryKey: orpc.projects.proofs.key() });
  }, [qc]);

  const taskById = useMemo(
    () => new Map<string, ProjectTaskCard>(tasks.map((task) => [task.id, task])),
    [tasks],
  );

  const togglePortalVisibleMutation = useMutation(
    orpc.projects.proofs.update.mutationOptions({
      onSuccess: (res) => {
        toast(
          res.proof.portalVisible ? t('toasts.portalShared') : t('toasts.portalHidden'),
          'success',
        );
        reloadAll();
      },
      onError: (err) => {
        toast(errorMessage(err), 'error');
      },
    }),
  );

  const archiveMutation = useMutation(
    orpc.projects.proofs.archive.mutationOptions({
      onSuccess: () => {
        toast(t('toasts.archived'), 'success');
        setArchiveTarget(null);
        reloadAll();
      },
      onError: (err) => {
        toast(errorMessage(err), 'error');
      },
    }),
  );

  const createPinMutation = useMutation(
    orpc.projects.proofs.pinCreate.mutationOptions({
      onSuccess: (res, vars) => {
        toast(t('toasts.pinCreated', { pinNo: String(res.pin.pinNo) }), 'success');
        if (
          vars.proofId === selectedProofIdRef.current &&
          vars.revisionId === selectedRevisionIdRef.current
        ) {
          setDraftPin(null);
          setPinBody('');
          setPinError(null);
          setSelectedPinId(res.pin.id);
        }
        reloadAll();
      },
      onError: (err, vars) => {
        if (
          vars.proofId === selectedProofIdRef.current &&
          vars.revisionId === selectedRevisionIdRef.current
        ) {
          setPinError(errorMessage(err));
        }
      },
    }),
  );

  const resolvePinMutation = useMutation(
    orpc.projects.proofs.pinResolve.mutationOptions({
      onSuccess: (res) => {
        toast(
          res.pin.status === 'resolved' ? t('toasts.pinResolved') : t('toasts.pinReopened'),
          'success',
        );
        reloadAll();
      },
      onError: (err) => {
        toast(errorMessage(err), 'error');
      },
    }),
  );

  const linkTaskMutation = useMutation(
    orpc.projects.proofs.pinLinkTask.mutationOptions({
      onSuccess: () => {
        toast(t('toasts.pinConvertedToTask'), 'success');
        reloadAll();
        void qc.invalidateQueries({ queryKey: orpc.projects.board.key() });
      },
      onError: (err) => {
        toast(errorMessage(err), 'error');
      },
    }),
  );

  const decideMutation = useMutation(
    orpc.projects.proofs.decide.mutationOptions({
      onSuccess: (res, vars) => {
        toast(
          res.proof.decision === 'approved'
            ? t('toasts.decisionApproved')
            : t('toasts.decisionChangesRequested'),
          'success',
        );
        if (vars.proofId === selectedProofIdRef.current) {
          setPendingDecision(null);
          setDecisionNote('');
          setDecisionError(null);
        }
        reloadAll();
      },
      onError: (err, vars) => {
        const code = extractErrorCode(err);
        const isStale = code === 'PROJECT_PROOF_REVISION_STALE';
        const isAlreadyApproved = code === 'PROJECT_PROOF_ALREADY_APPROVED';
        if (vars.proofId === selectedProofIdRef.current) {
          setDecisionError(errorMessage(err));
          if (isStale || isAlreadyApproved) {
            setPendingDecision(null);
          }
        }
        if (isStale) {
          jumpToLatestFromRef.current = {
            proofId: vars.proofId,
            revisionId: vars.revisionId,
          };
        }
        if (isStale || isAlreadyApproved) {
          reloadAll();
        }
      },
    }),
  );

  const fileErrorText = useCallback(
    (reason: ProjectProofFileValidationReason) => {
      if (reason === 'tooLarge') return t('errors.fileTooLarge');
      if (reason === 'blockedExtension' || reason === 'unsupportedType') {
        return t('errors.fileUnsupported');
      }
      return t('errors.fileEmpty');
    },
    [t],
  );

  const handleRevisionFileSelect = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    e.target.value = '';
    if (!file || !activeProof || uploadingRevision) return;

    const checked = validateProjectProofRevisionFile(file);
    if (!checked.ok) {
      setUploadError(fileErrorText(checked.reason));
      return;
    }

    const targetProofId = activeProof.id;
    setUploadingRevision(true);
    setUploadError(null);
    try {
      const res = await uploadProjectProofRevision({
        projectId,
        proofId: targetProofId,
        file,
        notes: uploadNotes.trim() ? uploadNotes.trim() : null,
        orgSlug: slug,
        doApiFetch,
      });
      if (selectedProofIdRef.current === targetProofId) {
        setUploadNotes('');
        pendingRevisionIdRef.current = res.revision.id;
        jumpToLatestFromRef.current = null;
        setSelectedRevisionId(res.revision.id);
        setActivePage(1);
        setDraftPin(null);
        setSelectedPinId(null);
        setPinBody('');
        setPinError(null);
        setPendingDecision(null);
        setDecisionNote('');
        setDecisionError(null);
      }
      toast(t('toasts.revisionUploaded', { rev: String(res.revision.revisionNo) }), 'success');
      reloadAll();
    } catch (err) {
      if (selectedProofIdRef.current === targetProofId) {
        setUploadError(errorMessage(err));
      } else {
        toast(errorMessage(err), 'error');
      }
    } finally {
      setUploadingRevision(false);
    }
  };

  const handleCreatePinSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!activeProof || !activeRevision || !draftPin) return;
    const trimmed = pinBody.trim();
    if (!trimmed) {
      setPinError(t('errors.pinBodyRequired'));
      return;
    }
    setPinError(null);
    createPinMutation.mutate({
      projectId,
      proofId: activeProof.id,
      revisionId: activeRevision.id,
      pageNo: draftPin.pageNo,
      xPct: draftPin.xPct,
      yPct: draftPin.yPct,
      body: trimmed,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleConfirmDecision = () => {
    if (!activeProof || !activeRevision || !pendingDecision) return;
    setDecisionError(null);
    decideMutation.mutate({
      projectId,
      proofId: activeProof.id,
      revisionId: activeRevision.id,
      decision: pendingDecision,
      decisionNote: decisionNote.trim() ? decisionNote.trim() : null,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const revisionPins = useMemo(() => {
    if (!activeRevision) return [];
    return allPins
      .filter((pin) => pin.revisionId === activeRevision.id)
      .slice(0, MAX_RENDERED_PINS);
  }, [allPins, activeRevision]);

  const filteredSidebarPins = useMemo(
    () =>
      pinFilterStatus === 'open'
        ? revisionPins.filter((pin) => pin.status === 'open')
        : revisionPins,
    [revisionPins, pinFilterStatus],
  );

  const summary = resolvedListData?.summary ?? {
    total: 0,
    draft: 0,
    inReview: 0,
    changesRequested: 0,
    approved: 0,
    archived: 0,
    portalVisibleCount: 0,
    openPinCount: 0,
  };

  const serverCanManage = activeDetail?.canManage ?? resolvedListData?.canManage ?? canManage;
  const allowManageActions = effectiveCanManage && serverCanManage;
  const isRevisionSyncing =
    selectedRevisionId !== null && activeRevision?.id !== selectedRevisionId;
  const isLatestRevision =
    !isRevisionSyncing &&
    activeProof !== null &&
    activeRevision !== null &&
    activeRevision.revisionNo === activeProof.currentRevisionNo;
  const canPlacePin =
    effectiveCanWrite &&
    !isRevisionSyncing &&
    activeProof !== null &&
    activeRevision !== null &&
    activeProof.status !== 'archived' &&
    activeProof.status !== 'approved';
  const canUploadRevision =
    allowManageActions &&
    activeProof !== null &&
    activeProof.status !== 'archived' &&
    activeProof.status !== 'approved';
  const canDecideInternally =
    allowManageActions &&
    !isRevisionSyncing &&
    activeProof !== null &&
    activeRevision !== null &&
    isLatestRevision &&
    activeProof.status !== 'archived' &&
    activeProof.status !== 'approved';
  const canTogglePortal =
    allowManageActions &&
    activeProof !== null &&
    activeProof.status !== 'archived' &&
    activeProof.revisionCount > 0;

  const canvasLabels = useMemo(
    () => ({
      canvasAria: t('canvas.aria'),
      clickToPinHint: t('canvas.clickToPinHint'),
      readOnlyHint: t('canvas.readOnlyHint'),
      loadingPreview: t('canvas.loadingPreview'),
      loadErrorFallback: t('canvas.loadError'),
      retryBtn: t('actions.retry'),
      downloadBtn: t('actions.downloadFile'),
      unsupportedPreview: t('canvas.unsupportedPreview'),
      pdfPageLabel: (page: number, total: number) =>
        t('canvas.pdfPageLabel', { page: String(page), total: String(total) }),
      pdfPrevPageAria: t('canvas.pdfPrevPageAria'),
      pdfNextPageAria: t('canvas.pdfNextPageAria'),
      pdfPageSelectAria: t('canvas.pdfPageSelectAria'),
      pdfFallbackTitle: t('canvas.pdfFallbackTitle'),
      pdfFallbackHint: t('canvas.pdfFallbackHint'),
      pinMarkerAria: (pinNo: number, authorName: string, bodySnippet: string) =>
        t('canvas.pinMarkerAria', {
          pinNo: String(pinNo),
          author: authorName,
          snippet: bodySnippet,
        }),
      draftPinAria: t('canvas.draftPinAria'),
      addPinKeyboardBtn: t('canvas.addPinKeyboardBtn'),
    }),
    [t],
  );

  return (
    <section
      className="space-y-4 py-1"
      aria-label={t('sectionAria', { project: projectName })}
      data-testid="project-proofs-panel"
    >
      {/* Header + Create action */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <h2 className="text-base font-semibold text-foreground">{t('heading')}</h2>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onOpenPortalTab && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 md:min-h-9"
              onClick={onOpenPortalTab}
              data-testid="proofs-open-portal-tab-btn"
            >
              <ProjectIcon name="link" className="size-4" />
              <span>{t('actions.openPortalSettings')}</span>
            </Button>
          )}
          {allowManageActions && (
            <Button
              type="button"
              size="sm"
              className="min-h-11 md:min-h-9"
              onClick={() => setMetadataDialog({ mode: 'create', proof: null })}
              data-testid="proofs-create-btn"
            >
              <ProjectIcon name="plus" className="size-4" />
              <span>{t('actions.createProof')}</span>
            </Button>
          )}
        </div>
      </div>

      {/* Summary KPI strip */}
      <div
        className="grid grid-cols-2 gap-2.5 sm:grid-cols-5"
        data-testid="proofs-summary-strip"
      >
        <Card>
          <CardContent className="p-3">
            <p className="text-xs text-muted-foreground">{t('summary.total')}</p>
            <p className="mt-1 text-lg font-semibold text-foreground tabular-nums">{summary.total}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-3">
            <p className="text-xs text-muted-foreground">{t('summary.inReview')}</p>
            <p className="mt-1 text-lg font-semibold text-primary tabular-nums">{summary.inReview}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-3">
            <p className="text-xs text-muted-foreground">{t('summary.changesRequested')}</p>
            <p className="mt-1 text-lg font-semibold text-warning tabular-nums">
              {summary.changesRequested}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-3">
            <p className="text-xs text-muted-foreground">{t('summary.approved')}</p>
            <p className="mt-1 text-lg font-semibold text-success tabular-nums">
              {summary.approved}
            </p>
          </CardContent>
        </Card>
        <Card className="col-span-2 sm:col-span-1">
          <CardContent className="p-3">
            <p className="text-xs text-muted-foreground">{t('summary.openPins')}</p>
            <p className="mt-1 text-lg font-semibold text-foreground tabular-nums">
              {summary.openPinCount}
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2" data-testid="proofs-filter-bar">
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label={t('filters.statusAria')}>
          {PROOF_STATUS_FILTERS.map((st) => (
            <Button
              key={st}
              type="button"
              size="sm"
              variant={statusFilter === st ? 'default' : 'outline'}
              className="min-h-11 md:min-h-8"
              onClick={() => setStatusFilter(st)}
              data-testid={`proofs-filter-status-${st}`}
            >
              {t(`filters.status.${st}`)}
            </Button>
          ))}
        </div>

        <NativeSelect
          aria-label={t('filters.kindAria')}
          value={kindFilter}
          onChange={(e) => setKindFilter(e.target.value as 'all' | ProjectProofKind)}
          className="w-44 [&>select]:min-h-11 md:[&>select]:min-h-8"
          data-testid="proofs-filter-kind"
        >
          <NativeSelectOption value="all">{t('filters.allKinds')}</NativeSelectOption>
          {PROJECT_PROOF_KINDS.map((kind) => (
            <NativeSelectOption key={kind} value={kind}>
              {t(`kinds.${kind}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>

      {/* Main Studio Grid */}
      {listQuery.isLoading && !resolvedListData ? (
        <ListSkeleton rows={4} />
      ) : listQuery.isError && !resolvedListData ? (
        <ErrorText>{errorMessage(listQuery.error)}</ErrorText>
      ) : filteredProofs.length === 0 ? (
        <Empty
          title={t('empty.title')}
          hint={t('empty.description')}
          action={
            allowManageActions ? (
              <Button
                type="button"
                className="min-h-11 md:min-h-9"
                onClick={() => setMetadataDialog({ mode: 'create', proof: null })}
                data-testid="proofs-empty-create-btn"
              >
                <ProjectIcon name="plus" className="size-4" />
                <span>{t('actions.createProof')}</span>
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="grid gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
          {/* Left: Proof List */}
          <div className="space-y-2" role="list" aria-label={t('listAria')} data-testid="proofs-list">
            {filteredProofs.map((item) => {
              const isSelected = item.id === selectedProofId;
              return (
                <div key={item.id} role="listitem">
                  <button
                    type="button"
                    aria-current={isSelected ? 'true' : undefined}
                    onClick={() => {
                      pendingProofIdRef.current = null;
                      pendingRevisionIdRef.current = null;
                      setSelectedProofId(item.id);
                      setSelectedRevisionId(null);
                      setActivePage(1);
                      setSelectedPinId(null);
                      setDraftPin(null);
                      setPinBody('');
                      setPinError(null);
                      setPendingDecision(null);
                      setDecisionNote('');
                      setDecisionError(null);
                      setUploadNotes('');
                      setUploadError(null);
                    }}
                    data-testid={`proof-list-item-${item.id}`}
                    className={cn(
                      'flex min-h-11 w-full flex-col gap-1.5 rounded-lg border p-3 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                      isSelected
                        ? 'border-primary bg-primary/5'
                        : 'border-border bg-card hover:bg-accent/50',
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <Badge variant="outline" className="font-mono text-xs">
                        {item.code}
                      </Badge>
                      <Badge variant={proofStatusBadgeVariant(item.status)}>
                        {t(`status.${item.status}`)}
                      </Badge>
                    </div>
                    <p className="line-clamp-2 text-sm font-medium text-foreground">{item.title}</p>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
                      <span>{t(`kinds.${item.deliverableKind}`)}</span>
                      <span>· {t('listMeta.revisions', { count: String(item.revisionCount) })}</span>
                      <span>· {t('listMeta.openPins', { count: String(item.openPinCount) })}</span>
                      {item.portalVisible && (
                        <Badge variant="outline" className="text-xs">
                          {t('badges.portalVisible')}
                        </Badge>
                      )}
                    </div>
                  </button>
                </div>
              );
            })}
          </div>

          {/* Right: Proofing Studio Workspace */}
          <div className="min-w-0 space-y-4" data-testid="proof-studio-detail">
            {detailQuery.isLoading && !activeDetail ? (
              <ListSkeleton rows={4} />
            ) : detailQuery.isError && !activeDetail ? (
              <ErrorText>{errorMessage(detailQuery.error)}</ErrorText>
            ) : activeProof ? (
              <>
                {/* Proof header bar */}
                <Card>
                  <CardContent className="space-y-3 p-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant="outline" className="font-mono text-xs">
                            {activeProof.code}
                          </Badge>
                          <h3 className="break-words text-base font-semibold text-foreground">
                            {activeProof.title}
                          </h3>
                          <Badge variant={proofStatusBadgeVariant(activeProof.status)}>
                            {t(`status.${activeProof.status}`)}
                          </Badge>
                          <Badge variant="secondary">
                            {t(`kinds.${activeProof.deliverableKind}`)}
                          </Badge>
                        </div>
                        {activeProof.description && (
                          <p className="text-xs text-muted-foreground whitespace-pre-wrap">
                            {activeProof.description}
                          </p>
                        )}
                      </div>

                      {allowManageActions && activeProof.status !== 'archived' && (
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11 md:min-h-8"
                            onClick={() =>
                              setMetadataDialog({ mode: 'edit', proof: activeProof })
                            }
                            data-testid="proof-edit-btn"
                          >
                            <ProjectIcon name="edit" className="size-3.5" />
                            <span>{t('actions.edit')}</span>
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11 text-destructive md:min-h-8"
                            onClick={() => setArchiveTarget(activeProof)}
                            data-testid="proof-archive-btn"
                          >
                            <ProjectIcon name="archive" className="size-3.5" />
                            <span>{t('actions.archive')}</span>
                          </Button>
                        </div>
                      )}
                    </div>

                    {/* Client Portal visibility toggle + Revision Switcher + Uploader */}
                    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
                      <div className="flex flex-wrap items-center gap-2">
                        {revisions.length > 0 && (
                          <div
                            className="flex flex-wrap items-center gap-1"
                            role="group"
                            aria-label={t('revisions.switcherAria')}
                            data-testid="proof-revision-switcher"
                          >
                            {revisions.map((rev) => {
                              const isCurrent = rev.id === activeRevision?.id;
                              return (
                                <Button
                                  key={rev.id}
                                  type="button"
                                  size="sm"
                                  variant={isCurrent ? 'default' : 'outline'}
                                  className="min-h-11 font-mono md:min-h-8"
                                  onClick={() => {
                                    pendingRevisionIdRef.current = null;
                                    jumpToLatestFromRef.current = null;
                                    setSelectedRevisionId(rev.id);
                                    setActivePage(1);
                                    setSelectedPinId(null);
                                    setDraftPin(null);
                                    setPinBody('');
                                    setPinError(null);
                                    setPendingDecision(null);
                                    setDecisionNote('');
                                    setDecisionError(null);
                                  }}
                                  data-testid={`proof-rev-btn-v${rev.revisionNo}`}
                                >
                                  v{rev.revisionNo}
                                </Button>
                              );
                            })}
                          </div>
                        )}
                      </div>

                      {allowManageActions && activeProof.status !== 'archived' && (
                        <div className="flex items-center gap-2">
                          <Switch
                            id={`portal-visible-${activeProof.id}`}
                            checked={activeProof.portalVisible}
                            disabled={
                              !canTogglePortal || togglePortalVisibleMutation.isPending
                            }
                            onCheckedChange={(checked) => {
                              togglePortalVisibleMutation.mutate({
                                projectId,
                                proofId: activeProof.id,
                                portalVisible: checked,
                                ...(checked && activeProof.status === 'draft'
                                  ? { status: 'in_review' as const }
                                  : {}),
                                idempotencyKey: crypto.randomUUID(),
                              });
                            }}
                            data-testid="proof-portal-visible-switch"
                          />
                          <Label
                            htmlFor={`portal-visible-${activeProof.id}`}
                            className="text-xs font-medium text-foreground"
                          >
                            {t('form.portalVisibleLabel')}
                          </Label>
                        </div>
                      )}
                    </div>

                    {/* Upload revision bar */}
                    {canUploadRevision && (
                      <div
                        className="space-y-2 rounded-md border border-dashed border-border bg-muted/20 p-3"
                        data-testid="proof-upload-box"
                      >
                        <div className="flex flex-wrap items-end gap-2">
                          <div className="min-w-48 flex-1 space-y-1">
                            <Label htmlFor={uploadNotesId} className="text-xs">
                              {t('upload.notesLabel')}
                            </Label>
                            <Input
                              id={uploadNotesId}
                              value={uploadNotes}
                              maxLength={PROJECT_PROOF_REVISION_NOTES_MAX}
                              disabled={uploadingRevision}
                              placeholder={t('upload.notesPlaceholder')}
                              onChange={(e) => setUploadNotes(e.target.value)}
                              className="min-h-11 md:min-h-9"
                              data-testid="proof-upload-notes"
                            />
                          </div>
                          <div className="space-y-1">
                            <Label htmlFor={uploadInputId} className="sr-only">
                              {t('upload.inputAria')}
                            </Label>
                            <input
                              ref={uploadInputRef}
                              id={uploadInputId}
                              type="file"
                              accept={PROJECT_PROOF_ACCEPT_ATTR}
                              disabled={uploadingRevision}
                              onChange={(e) => void handleRevisionFileSelect(e)}
                              aria-label={t('upload.inputAria')}
                              data-testid="proof-upload-input"
                              className="block min-h-11 cursor-pointer rounded-md border border-border bg-background px-2.5 py-2 text-xs text-foreground file:mr-2.5 file:rounded file:border-0 file:bg-muted file:px-2 file:py-1 file:text-xs file:font-medium file:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
                            />
                          </div>
                        </div>
                        <p className="text-xs text-muted-foreground">{t('upload.hint')}</p>
                        {uploadError && (
                          <div data-testid="proof-upload-error">
                            <ErrorText>{uploadError}</ErrorText>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Decision summary if decided */}
                    {activeProof.decision && (
                      <Alert
                        className={cn(
                          activeProof.decision === 'approved'
                            ? 'border-success/40 bg-success/10'
                            : 'border-warning/40 bg-warning/10',
                        )}
                        data-testid="proof-decision-banner"
                      >
                        <AlertDescription className="space-y-1 text-xs text-foreground">
                          <div className="flex flex-wrap items-center gap-2 font-medium">
                            <Badge
                              variant={
                                activeProof.decision === 'approved' ? 'success' : 'warning'
                              }
                            >
                              {t(`decisions.${activeProof.decision}`)}
                            </Badge>
                            {activeProof.decidedByName && (
                              <span>
                                {t('decisions.byLine', {
                                  name: activeProof.decidedByName,
                                  via:
                                    activeProof.decidedVia === 'portal'
                                      ? t('decisions.viaPortal')
                                      : t('decisions.viaInternal'),
                                })}
                              </span>
                            )}
                            {activeProof.decidedAt && (
                              <span className="text-muted-foreground tabular-nums">
                                · {formatVietnamDay(activeProof.decidedAt, f.date)}
                              </span>
                            )}
                          </div>
                          {activeProof.decisionNote && (
                            <p className="text-muted-foreground whitespace-pre-wrap">
                              {activeProof.decisionNote}
                            </p>
                          )}
                        </AlertDescription>
                      </Alert>
                    )}
                  </CardContent>
                </Card>

                {/* Wave 38A Slice 3 Advisor Slot */}
                {advisorSlot && (
                  <div data-testid="proof-advisor-slot">
                    {advisorSlot({ projectId, proof: activeDetail, onReload: reloadAll })}
                  </div>
                )}

                {/* Visual Canvas + Pin Thread Sidebar */}
                {!activeRevision ? (
                  <Card data-testid="proof-no-revision-empty">
                    <CardContent className="p-6 text-center text-sm text-muted-foreground">
                      {t('revisions.empty')}
                    </CardContent>
                  </Card>
                ) : (
                  <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_340px]">
                    <div className="min-w-0 space-y-3">
                      <ProjectProofCanvas
                        revision={activeRevision}
                        blob={blobState.blob}
                        blobUrl={blobState.url}
                        loading={blobState.loading}
                        error={blobState.error}
                        pins={revisionPins}
                        activePage={activePage}
                        onPageChange={setActivePage}
                        selectedPinId={selectedPinId}
                        onSelectPin={setSelectedPinId}
                        draftPin={draftPin}
                        canPlacePin={canPlacePin}
                        onPlacePin={(coords) => {
                          setDraftPin(coords);
                          setPinError(null);
                        }}
                        onDownload={
                          blobState.blob
                            ? () => triggerBlobDownload(blobState.blob!, activeRevision.filename)
                            : undefined
                        }
                        onRetryLoad={() => setBlobReloadTick((n) => n + 1)}
                        labels={canvasLabels}
                        testIdPrefix="studio-proof-canvas"
                      />

                      {activeRevision.notes && (
                        <p className="rounded-md border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
                          <span className="font-medium text-foreground">
                            {t('revisions.notesPrefix')}{' '}
                          </span>
                          {activeRevision.notes} ({formatFileSize(activeRevision.sizeBytes, locale)})
                        </p>
                      )}

                      {/* Inline Pin Composer when a point is clicked */}
                      {draftPin && canPlacePin && (
                        <Card data-testid="studio-pin-composer">
                          <CardContent className="space-y-3 p-4">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <h4 className="text-xs font-semibold text-foreground">
                                {t('pins.composerHeading', {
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
                            {pinError && <ErrorText>{pinError}</ErrorText>}
                            <form onSubmit={handleCreatePinSubmit} className="space-y-2.5">
                              <Label htmlFor={pinBodyId} className="sr-only">
                                {t('pins.bodyLabel')}
                              </Label>
                              <Textarea
                                id={pinBodyId}
                                rows={3}
                                required
                                maxLength={PROJECT_PROOF_PIN_BODY_MAX}
                                disabled={createPinMutation.isPending}
                                value={pinBody}
                                placeholder={t('pins.bodyPlaceholder')}
                                onChange={(e) => setPinBody(e.target.value)}
                                data-testid="studio-pin-body-input"
                              />
                              <div className="flex justify-end">
                                <Button
                                  type="submit"
                                  size="sm"
                                  className="min-h-11 md:min-h-8"
                                  loading={createPinMutation.isPending}
                                  disabled={createPinMutation.isPending || !pinBody.trim()}
                                  data-testid="studio-pin-submit-btn"
                                >
                                  {t('pins.submitBtn')}
                                </Button>
                              </div>
                            </form>
                          </CardContent>
                        </Card>
                      )}

                      {/* Internal Decision Bar */}
                      {canDecideInternally && (
                        <Card data-testid="studio-decision-bar">
                          <CardContent className="space-y-3 p-4">
                            <div className="space-y-0.5">
                              <h4 className="text-sm font-semibold text-foreground">
                                {t('decisions.internalHeading')}
                              </h4>
                              <p className="text-xs text-muted-foreground">
                                {t('decisions.internalHint', {
                                  rev: String(activeRevision.revisionNo),
                                })}
                              </p>
                            </div>
                            {decisionError && <ErrorText>{decisionError}</ErrorText>}
                            <div className="space-y-1.5">
                              <Label htmlFor={decisionNoteId} className="text-xs">
                                {t('decisions.noteLabel')}
                              </Label>
                              <Textarea
                                id={decisionNoteId}
                                rows={2}
                                maxLength={PROJECT_PROOF_DECISION_NOTE_MAX}
                                disabled={decideMutation.isPending}
                                value={decisionNote}
                                placeholder={t('decisions.notePlaceholder')}
                                onChange={(e) => setDecisionNote(e.target.value)}
                                data-testid="studio-decision-note"
                              />
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <Button
                                type="button"
                                size="sm"
                                className="min-h-11 md:min-h-9"
                                disabled={decideMutation.isPending}
                                onClick={() => setPendingDecision('approved')}
                                data-testid="studio-decide-approve-btn"
                              >
                                <ProjectIcon name="check" className="size-4" />
                                <span>{t('decisions.approveBtn')}</span>
                              </Button>
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="min-h-11 md:min-h-9"
                                disabled={decideMutation.isPending}
                                onClick={() => setPendingDecision('changes_requested')}
                                data-testid="studio-decide-changes-btn"
                              >
                                <ProjectIcon name="alertTriangle" className="size-4" />
                                <span>{t('decisions.requestChangesBtn')}</span>
                              </Button>
                            </div>
                            {pendingDecision && (
                              <div
                                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 p-3 text-xs"
                                data-testid="studio-decision-confirm"
                              >
                                <span className="font-medium text-foreground">
                                  {pendingDecision === 'approved'
                                    ? t('decisions.confirmApprove')
                                    : t('decisions.confirmChanges')}
                                </span>
                                <div className="flex items-center gap-2">
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    className="min-h-11 md:min-h-8"
                                    disabled={decideMutation.isPending}
                                    onClick={() => setPendingDecision(null)}
                                  >
                                    {t('actions.cancel')}
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    className="min-h-11 md:min-h-8"
                                    loading={decideMutation.isPending}
                                    onClick={handleConfirmDecision}
                                    data-testid="studio-decision-confirm-btn"
                                  >
                                    {t('actions.confirm')}
                                  </Button>
                                </div>
                              </div>
                            )}
                          </CardContent>
                        </Card>
                      )}
                    </div>

                    {/* Right Pin Sidebar */}
                    <Card className="h-fit" data-testid="studio-pin-sidebar">
                      <CardContent className="space-y-3 p-4">
                        <div className="flex items-center justify-between gap-2">
                          <h4 className="text-sm font-semibold text-foreground">
                            {t('pins.sidebarHeading', { count: String(revisionPins.length) })}
                          </h4>
                          <div className="flex items-center gap-1">
                            <Button
                              type="button"
                              size="sm"
                              variant={pinFilterStatus === 'all' ? 'secondary' : 'ghost'}
                              className="min-h-11 px-2 text-xs md:min-h-7"
                              onClick={() => setPinFilterStatus('all')}
                            >
                              {t('pins.filterAll')}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant={pinFilterStatus === 'open' ? 'secondary' : 'ghost'}
                              className="min-h-11 px-2 text-xs md:min-h-7"
                              onClick={() => setPinFilterStatus('open')}
                            >
                              {t('pins.filterOpen')}
                            </Button>
                          </div>
                        </div>

                        {filteredSidebarPins.length === 0 ? (
                          <p className="py-4 text-center text-xs text-muted-foreground">
                            {t('pins.empty')}
                          </p>
                        ) : (
                          <div className="space-y-2.5" role="list" aria-label={t('pins.listAria')}>
                            {filteredSidebarPins.map((pin: ProjectProofPinItem) => {
                              const isSelected = pin.id === selectedPinId;
                              const isClientTainted = pin.tainted || pin.authorKind === 'client';
                              const linkedTask = pin.linkedTaskId
                                ? taskById.get(pin.linkedTaskId)
                                : undefined;
                              return (
                                <div
                                  key={pin.id}
                                  role="listitem"
                                  data-testid={`studio-pin-card-${pin.pinNo}`}
                                  className={cn(
                                    'space-y-2 rounded-md border p-3 transition-colors',
                                    isSelected
                                      ? 'border-primary bg-primary/5'
                                      : 'border-border bg-card',
                                  )}
                                >
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setSelectedPinId(pin.id);
                                      if (pin.pageNo !== activePage) {
                                        setActivePage(pin.pageNo);
                                      }
                                    }}
                                    className="flex min-h-11 w-full flex-col gap-1 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-0"
                                  >
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <Badge variant="outline" className="font-mono text-xs tabular-nums">
                                        #{pin.pinNo}
                                      </Badge>
                                      <Badge variant={proofPinStatusBadgeVariant(pin.status)}>
                                        {t(`pins.status.${pin.status}`)}
                                      </Badge>
                                      {isClientTainted && (
                                        <Badge
                                          variant="warning"
                                          data-testid={`studio-pin-tainted-${pin.pinNo}`}
                                        >
                                          {t('pins.externalClientBadge')}
                                        </Badge>
                                      )}
                                      {activeRevision.pageCount > 1 && (
                                        <span className="text-xs text-muted-foreground tabular-nums">
                                          {t('pins.pageTag', { page: String(pin.pageNo) })}
                                        </span>
                                      )}
                                    </div>
                                    <p className="break-words text-xs text-foreground whitespace-pre-wrap">
                                      {pin.body}
                                    </p>
                                    <p className="text-xs text-muted-foreground">
                                      {pin.authorName} · {formatVietnamDay(pin.createdAt, f.date)}
                                    </p>
                                  </button>

                                  <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
                                    {effectiveCanWrite && activeProof.status !== 'archived' && (
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        className="min-h-11 text-xs md:min-h-7"
                                        disabled={resolvePinMutation.isPending}
                                        onClick={() =>
                                          resolvePinMutation.mutate({
                                            projectId,
                                            proofId: activeProof.id,
                                            pinId: pin.id,
                                            status: pin.status === 'resolved' ? 'open' : 'resolved',
                                            idempotencyKey: crypto.randomUUID(),
                                          })
                                        }
                                        data-testid={`studio-pin-resolve-${pin.pinNo}`}
                                      >
                                        {pin.status === 'resolved'
                                          ? t('pins.reopenBtn')
                                          : t('pins.resolveBtn')}
                                      </Button>
                                    )}

                                    {pin.linkedTaskId ? (
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="secondary"
                                        className="min-h-11 text-xs md:min-h-7"
                                        onClick={() => onOpenTask?.(pin.linkedTaskId!)}
                                        data-testid={`studio-pin-linked-task-${pin.pinNo}`}
                                      >
                                        <ProjectIcon name="checklist" className="size-3.5" />
                                        <span>
                                          {linkedTask?.taskKey ?? t('pins.linkedTaskBadge')}
                                        </span>
                                      </Button>
                                    ) : (
                                      effectiveCanWrite &&
                                      activeProof.status !== 'archived' && (
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="outline"
                                          className="min-h-11 text-xs md:min-h-7"
                                          disabled={linkTaskMutation.isPending}
                                          onClick={() =>
                                            linkTaskMutation.mutate({
                                              projectId,
                                              proofId: activeProof.id,
                                              pinId: pin.id,
                                              idempotencyKey: crypto.randomUUID(),
                                            })
                                          }
                                          data-testid={`studio-pin-convert-task-${pin.pinNo}`}
                                        >
                                          <ProjectIcon name="plus" className="size-3.5" />
                                          <span>{t('pins.convertToTaskBtn')}</span>
                                        </Button>
                                      )
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </CardContent>
                    </Card>
                  </div>
                )}
              </>
            ) : null}
          </div>
        </div>
      )}

      {/* Create / Edit Metadata Dialog */}
      {metadataDialog && (
        <ProofMetadataDialog
          mode={metadataDialog.mode}
          proof={metadataDialog.proof}
          projectId={projectId}
          open={true}
          onOpenChange={(open) => {
            if (!open) setMetadataDialog(null);
          }}
          onSaved={(saved) => {
            if (metadataDialog.mode === 'create') {
              setStatusFilter('all');
              setKindFilter('all');
              pendingProofIdRef.current = saved.id;
            }
            pendingRevisionIdRef.current = null;
            setSelectedProofId(saved.id);
            reloadAll();
          }}
        />
      )}

      {/* Archive Confirmation Dialog */}
      <Dialog
        open={archiveTarget !== null}
        onOpenChange={(open) => {
          if (!open) setArchiveTarget(null);
        }}
      >
        <DialogContent closeLabel={tc('close')} className="sm:max-w-md" data-testid="proof-archive-dialog">
          <DialogHeader>
            <DialogTitle>{t('dialogs.archiveTitle')}</DialogTitle>
            <DialogDescription>
              {archiveTarget
                ? t('dialogs.archiveDescription', {
                    code: archiveTarget.code,
                    title: archiveTarget.title,
                  })
                : ''}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11 md:min-h-9"
              disabled={archiveMutation.isPending}
              onClick={() => setArchiveTarget(null)}
            >
              {t('actions.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11 md:min-h-9"
              loading={archiveMutation.isPending}
              onClick={() => {
                if (!archiveTarget) return;
                archiveMutation.mutate({
                  projectId,
                  proofId: archiveTarget.id,
                  idempotencyKey: crypto.randomUUID(),
                });
              }}
              data-testid="proof-archive-confirm-btn"
            >
              {t('actions.confirmArchive')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
