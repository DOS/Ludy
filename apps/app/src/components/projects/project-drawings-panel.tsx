// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 44B Slice 2 (#13082): Project Drawing & Document Revision Studio.
// Mounted lazily in the `drawings` tab of Project Detail (`apps/app/src/routes/projects.tsx`).
// Features:
// - 4-card KPI summary strip (active drawings, current IFC approved, pending review / missing IFC, portal-visible)
// - Reserved Wave 44B Slice 3 `advisorSlot` (`data-testid="drawings-advisor-slot"`) with zero AI calls
// - Search by drawing code/title, discipline filter, status filter (active/archived), IFC readiness filter,
//   and portal visibility filter with load-more pagination
// - Full Drawing Register CRUD (create, edit, portal visibility toggle, archive/restore, delete when mutable)
// - Revision Timeline per drawing: prominent Current IFC Approved card, full revision history
//   (draft, in_review, approved_ifc, superseded), multipart upload (PDF/PNG/JPG/WebP <= 25 MiB),
//   safe inline preview (image object URL with strict revokeObjectURL + CSP-safe PDF canvas),
//   authenticated download, atomic Approve as IFC (auto-superseding prior IFC), Supersede, and
//   Delete Mutable Revision (strictly hidden for immutable approved_ifc / superseded revisions)
// - Strict read-only enforcement for viewer / non-manager roles and archived projects, plus 409 stale refresh.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  PROJECT_DRAWING_DESCRIPTION_MAX,
  PROJECT_DRAWING_DISCIPLINES_CONTRACT,
  PROJECT_DRAWING_NUMBER_MAX,
  PROJECT_DRAWING_REVISION_CHANGE_SUMMARY_MAX,
  PROJECT_DRAWING_REVISION_CODE_MAX,
  PROJECT_DRAWING_REVISION_CREATE_STATUSES_CONTRACT,
  PROJECT_DRAWING_REVISION_REVIEW_NOTE_MAX,
  PROJECT_DRAWING_REVISIONS_MAX_PER_DRAWING,
  PROJECT_DRAWING_SCALE_LABEL_MAX,
  PROJECT_DRAWING_SHEET_SIZE_MAX,
  PROJECT_DRAWING_TITLE_MAX,
  vietnamToday,
  type ProjectDrawingDetail,
  type ProjectDrawingDisciplineContract,
  type ProjectDrawingListResult,
  type ProjectDrawingRevisionCreateStatusContract,
  type ProjectDrawingRevisionItem,
  type ProjectDrawingStatusContract,
  type ProjectDrawingSummary,
  type ProjectDrawingView,
  type ProjectStatus,
} from '@ludy/kernel-contract';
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
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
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
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import { triggerBlobDownload } from '../../lib/attachments.ts';
import {
  PROJECT_DRAWING_INITIAL_LIMIT,
  PROJECT_DRAWING_MAX_LIMIT,
  PROJECT_DRAWING_PAGE_STEP,
  PROJECT_DRAWING_REVISION_ACCEPT_ATTR,
  canApproveIfcRevision,
  canDeleteDrawing,
  canDeleteDrawingRevision,
  canMutateDrawing,
  canSupersedeRevision,
  canUploadDrawingRevision,
  drawingMimeShortLabel,
  drawingRevisionStatusBadgeVariant,
  drawingStatusBadgeVariant,
  effectiveCanManageDrawings,
  fetchProjectDrawingRevisionBlob,
  isDrawingArchivedError,
  isDrawingHasImmutableRevisionsError,
  isDrawingNumberTakenError,
  isDrawingRevisionAlreadySupersededError,
  isDrawingRevisionCodeTakenError,
  isDrawingRevisionImmutableError,
  isDrawingRevisionLimitError,
  isDrawingRevisionStaleError,
  isDrawingStaleError,
  isValidProjectDrawingCode,
  matchesDrawingIfcFilter,
  shortSha256,
  uploadProjectDrawingRevision,
  validateProjectDrawingRevisionFile,
  type AuthenticatedDrawingApiFetch,
  type ProjectDrawingFileValidationReason,
  type ProjectDrawingIfcFilter,
  type ProjectDrawingPortalFilter,
} from '../../lib/project-drawings.ts';
import { toast } from '../../lib/toast.ts';
import { Empty, ErrorText, ListSkeleton } from '../ui.tsx';
import { ProjectDrawingPreviewDialog } from './project-drawing-preview-dialog.tsx';

export interface ProjectDrawingsAdvisorSlotContext {
  projectId: string;
  selectedDrawingId: string | null;
  summary: ProjectDrawingSummary | null;
  onSelectDrawing: (drawingId: string) => void;
  onReload: () => void;
}

export interface ProjectDrawingsPanelProps {
  slug: string;
  projectId: string;
  projectName: string;
  projectStatus: ProjectStatus;
  isTemplate?: boolean | undefined;
  canManage: boolean;
  onOpenPortalTab?: (() => void) | undefined;
  advisorSlot?:
    | ReactNode
    | ((ctx: ProjectDrawingsAdvisorSlotContext) => ReactNode)
    | undefined;
  initialListData?: ProjectDrawingListResult | undefined;
  initialDetailData?: ProjectDrawingDetail | undefined;
  doApiFetch?: AuthenticatedDrawingApiFetch | undefined;
  searchDebounceMs?: number | undefined;
}

const STATUS_FILTER_OPTIONS: ReadonlyArray<'all' | ProjectDrawingStatusContract> = [
  'active',
  'archived',
  'all',
];

const IFC_FILTER_OPTIONS: ReadonlyArray<ProjectDrawingIfcFilter> = [
  'all',
  'has_ifc',
  'missing_ifc',
];

function queryKeyMatchesProjectId(
  queryKey: readonly unknown[] | undefined,
  projectId: string,
): boolean {
  if (!queryKey) return false;
  return queryKey.some(
    (part) =>
      typeof part === 'object' &&
      part !== null &&
      'input' in part &&
      typeof (part as { input?: { projectId?: unknown } }).input?.projectId === 'string' &&
      (part as { input: { projectId: string } }).input.projectId === projectId,
  );
}

const PORTAL_FILTER_OPTIONS: ReadonlyArray<ProjectDrawingPortalFilter> = [
  'all',
  'visible',
  'hidden',
];

interface DrawingFormState {
  drawingNumber: string;
  title: string;
  discipline: ProjectDrawingDisciplineContract;
  sheetSize: string;
  scaleLabel: string;
  description: string;
  portalVisible: boolean;
}

const EMPTY_DRAWING_FORM: DrawingFormState = {
  drawingNumber: '',
  title: '',
  discipline: 'architectural',
  sheetSize: '',
  scaleLabel: '',
  description: '',
  portalVisible: false,
};

interface RevisionUploadFormState {
  revisionCode: string;
  status: ProjectDrawingRevisionCreateStatusContract;
  changeSummary: string;
  reviewNote: string;
  file: File | null;
}

const EMPTY_UPLOAD_FORM: RevisionUploadFormState = {
  revisionCode: '',
  status: 'draft',
  changeSummary: '',
  reviewNote: '',
  file: null,
};

function formatDay(iso: string | null | undefined, formatDate: (d: string) => string): string {
  if (!iso) return '';
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? '' : formatDate(vietnamToday(parsed));
}

export function ProjectDrawingsPanel({
  slug,
  projectId,
  projectName,
  projectStatus,
  isTemplate = false,
  canManage,
  onOpenPortalTab,
  advisorSlot,
  initialListData,
  initialDetailData,
  doApiFetch,
  searchDebounceMs = 200,
}: ProjectDrawingsPanelProps) {
  const t = useTranslations('projects.drawings');
  const f = useFormat();
  const qc = useQueryClient();
  const idPrefix = useId();
  const uploadFileInputRef = useRef<HTMLInputElement | null>(null);
  const detailPanelRef = useRef<HTMLDivElement | null>(null);

  // Filters & pagination
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [disciplineFilter, setDisciplineFilter] = useState<'all' | ProjectDrawingDisciplineContract>(
    'all',
  );
  const [statusFilter, setStatusFilter] = useState<'all' | ProjectDrawingStatusContract>('active');
  const [ifcFilter, setIfcFilter] = useState<ProjectDrawingIfcFilter>('all');
  const [portalFilter, setPortalFilter] = useState<ProjectDrawingPortalFilter>('all');
  const [limit, setLimit] = useState(PROJECT_DRAWING_INITIAL_LIMIT);

  // Selection & stale alert
  const [selectedDrawingId, setSelectedDrawingId] = useState<string | null>(
    initialDetailData?.drawing.id ?? null,
  );
  const [staleNotice, setStaleNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Dialog states
  const [drawingFormOpen, setDrawingFormOpen] = useState(false);
  const [editingDrawing, setEditingDrawing] = useState<ProjectDrawingView | null>(null);
  const [drawingForm, setDrawingForm] = useState<DrawingFormState>(EMPTY_DRAWING_FORM);
  const [drawingFormError, setDrawingFormError] = useState<string | null>(null);

  const [uploadTarget, setUploadTarget] = useState<{
    id: string;
    drawingNumber: string;
  } | null>(null);
  const [uploadForm, setUploadForm] = useState<RevisionUploadFormState>(EMPTY_UPLOAD_FORM);
  const [uploadFormError, setUploadFormError] = useState<string | null>(null);

  const [approveTarget, setApproveTarget] = useState<{
    revision: ProjectDrawingRevisionItem;
    previousIfcCode: string | null;
  } | null>(null);
  const [approveNote, setApproveNote] = useState('');
  const [approveError, setApproveError] = useState<string | null>(null);

  const [supersedeTarget, setSupersedeTarget] = useState<ProjectDrawingRevisionItem | null>(null);
  const [supersedeError, setSupersedeError] = useState<string | null>(null);

  const [deleteRevTarget, setDeleteRevTarget] = useState<ProjectDrawingRevisionItem | null>(null);
  const [deleteRevError, setDeleteRevError] = useState<string | null>(null);

  const [archiveTarget, setArchiveTarget] = useState<{
    drawing: ProjectDrawingView;
    nextStatus: ProjectDrawingStatusContract;
  } | null>(null);
  const [archiveError, setArchiveError] = useState<string | null>(null);

  const [deleteDrawingTarget, setDeleteDrawingTarget] = useState<ProjectDrawingView | null>(null);
  const [deleteDrawingError, setDeleteDrawingError] = useState<string | null>(null);

  const [previewRevision, setPreviewRevision] = useState<ProjectDrawingRevisionItem | null>(null);
  const [downloadingRevisionId, setDownloadingRevisionId] = useState<string | null>(null);

  // Debounce search text
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
    }, searchDebounceMs);
    return () => window.clearTimeout(timer);
  }, [searchInput, searchDebounceMs]);

  // Reset local state cleanly on org slug or projectId switch (tenancy cache fence)
  useEffect(() => {
    setSearchInput('');
    setDebouncedSearch('');
    setDisciplineFilter('all');
    setStatusFilter('active');
    setIfcFilter('all');
    setPortalFilter('all');
    setLimit(PROJECT_DRAWING_INITIAL_LIMIT);
    setSelectedDrawingId(initialDetailData?.drawing.id ?? null);
    setStaleNotice(null);
    setActionError(null);
    setDrawingFormOpen(false);
    setEditingDrawing(null);
    setUploadTarget(null);
    setApproveTarget(null);
    setSupersedeTarget(null);
    setDeleteRevTarget(null);
    setArchiveTarget(null);
    setDeleteDrawingTarget(null);
    setPreviewRevision(null);
  }, [slug, projectId, initialDetailData?.drawing.id]);

  const hasActiveFilters =
    searchInput.trim().length > 0 ||
    disciplineFilter !== 'all' ||
    statusFilter !== 'active' ||
    ifcFilter !== 'all' ||
    portalFilter !== 'all';

  const effectiveLimit = ifcFilter !== 'all' ? PROJECT_DRAWING_MAX_LIMIT : limit;

  // Queries
  const listInput = useMemo(
    () => ({
      projectId,
      ...(disciplineFilter === 'all' ? {} : { discipline: disciplineFilter }),
      ...(statusFilter === 'all' ? {} : { status: statusFilter }),
      ...(portalFilter === 'all' ? {} : { portalVisible: portalFilter === 'visible' }),
      ...(debouncedSearch ? { search: debouncedSearch } : {}),
      limit: effectiveLimit,
    }),
    [projectId, disciplineFilter, statusFilter, portalFilter, debouncedSearch, effectiveLimit],
  );

  const listQuery = useQuery({
    ...orpc.projects.drawings.list.queryOptions({ input: listInput }),
    enabled: Boolean(projectId) && !isTemplate,
    placeholderData: (prev, prevQuery) =>
      prev && queryKeyMatchesProjectId(prevQuery?.queryKey, projectId) ? prev : undefined,
    ...(initialListData && !hasActiveFilters && effectiveLimit === PROJECT_DRAWING_INITIAL_LIMIT
      ? { initialData: initialListData }
      : {}),
    retry: false,
  });

  const rawItems = useMemo(() => listQuery.data?.items ?? [], [listQuery.data?.items]);
  const filteredItems = useMemo(
    () => rawItems.filter((item) => matchesDrawingIfcFilter(item, ifcFilter)),
    [rawItems, ifcFilter],
  );

  const summary = listQuery.data?.summary ?? null;
  const serverCanManage = listQuery.data?.canManage ?? canManage;
  const gateOpts = useMemo(
    () => ({
      canManage: canManage && serverCanManage,
      projectStatus,
      isTemplate,
    }),
    [canManage, serverCanManage, projectStatus, isTemplate],
  );
  const effectiveCanManage = effectiveCanManageDrawings(gateOpts);

  // Preserve explicit selection even when a newly created drawing sorts past the loaded page;
  // fall back to the first visible item only when nothing is explicitly selected.
  const effectiveSelectedDrawingId = selectedDrawingId ?? filteredItems[0]?.id ?? null;

  const detailQuery = useQuery({
    ...orpc.projects.drawings.get.queryOptions({
      input: { projectId, drawingId: effectiveSelectedDrawingId ?? '' },
    }),
    enabled: Boolean(projectId) && Boolean(effectiveSelectedDrawingId) && !isTemplate,
    ...(initialDetailData && initialDetailData.drawing.id === effectiveSelectedDrawingId
      ? { initialData: initialDetailData }
      : {}),
    retry: false,
  });

  const activeDrawing: ProjectDrawingView | null =
    detailQuery.data?.drawing ??
    filteredItems.find((item) => item.id === effectiveSelectedDrawingId) ??
    null;
  const revisions: readonly ProjectDrawingRevisionItem[] = detailQuery.data?.revisions ?? [];

  const invalidateAll = useCallback(async () => {
    await Promise.all([
      qc.invalidateQueries({ queryKey: orpc.projects.drawings.list.key() }),
      qc.invalidateQueries({ queryKey: orpc.projects.drawings.get.key() }),
    ]);
  }, [qc]);

  const handleReloadAll = useCallback(() => {
    setStaleNotice(null);
    setActionError(null);
    void invalidateAll();
  }, [invalidateAll]);

  const handleAdvisorSelectDrawing = useCallback(
    (drawingId: string) => {
      if (!drawingId) return;
      setActionError(null);
      const visibleNow = filteredItems.some((item) => item.id === drawingId);
      if (!visibleNow) {
        setSearchInput('');
        setDebouncedSearch('');
        setDisciplineFilter('all');
        setIfcFilter('all');
        setPortalFilter('all');
        if (statusFilter === 'archived') {
          setStatusFilter('all');
        }
      }
      setSelectedDrawingId(drawingId);
      if (typeof detailPanelRef.current?.scrollIntoView === 'function') {
        detailPanelRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    },
    [filteredItems, statusFilter],
  );

  const mapDrawingError = useCallback(
    (err: unknown, fallback: string): string => {
      if (isDrawingStaleError(err)) {
        setStaleNotice(t('errors.drawingStale'));
        return t('errors.drawingStale');
      }
      if (isDrawingRevisionStaleError(err)) {
        setStaleNotice(t('errors.revisionStale'));
        return t('errors.revisionStale');
      }
      if (isDrawingNumberTakenError(err)) return t('errors.drawingNumberTaken');
      if (isDrawingArchivedError(err)) return t('errors.drawingArchived');
      if (isDrawingHasImmutableRevisionsError(err)) return t('errors.hasImmutableRevisions');
      if (isDrawingRevisionCodeTakenError(err)) return t('errors.revisionCodeTaken');
      if (isDrawingRevisionImmutableError(err)) return t('errors.revisionImmutable');
      if (isDrawingRevisionLimitError(err)) {
        return t('errors.revisionLimitReached', {
          max: String(PROJECT_DRAWING_REVISIONS_MAX_PER_DRAWING),
        });
      }
      if (isDrawingRevisionAlreadySupersededError(err)) {
        return t('errors.revisionAlreadySuperseded');
      }
      return errorMessage(err) || fallback;
    },
    [t],
  );

  const mapFileValidationReason = useCallback(
    (reason: ProjectDrawingFileValidationReason): string => {
      if (reason === 'empty') return t('errors.fileEmpty');
      if (reason === 'tooLarge') return t('errors.fileTooLarge');
      return t('errors.fileUnsupported');
    },
    [t],
  );

  // Mutations
  const createDrawingMutation = useMutation({
    mutationFn: async (form: DrawingFormState) =>
      orpc.projects.drawings.create.call({
        projectId,
        drawingNumber: form.drawingNumber.trim(),
        title: form.title.trim(),
        discipline: form.discipline,
        sheetSize: form.sheetSize.trim(),
        scaleLabel: form.scaleLabel.trim(),
        description: form.description.trim(),
        portalVisible: form.portalVisible,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: async (res) => {
      setDrawingFormOpen(false);
      setEditingDrawing(null);
      setDrawingFormError(null);
      setSelectedDrawingId(res.drawing.id);
      setSearchInput('');
      setDebouncedSearch('');
      setDisciplineFilter('all');
      setStatusFilter('active');
      setIfcFilter('all');
      setPortalFilter('all');
      await invalidateAll();
      toast(t('toasts.drawingCreated', { number: res.drawing.drawingNumber }), 'success');
    },
    onError: (err) => {
      setDrawingFormError(mapDrawingError(err, t('errors.saveFailed')));
    },
  });

  const updateDrawingMutation = useMutation({
    mutationFn: async (vars: {
      drawingId: string;
      drawingNumber?: string;
      title?: string;
      discipline?: ProjectDrawingDisciplineContract;
      sheetSize?: string;
      scaleLabel?: string;
      description?: string;
      portalVisible?: boolean;
      expectedUpdatedAt: string;
      fromDialog: boolean;
    }) =>
      orpc.projects.drawings.update.call({
        projectId,
        drawingId: vars.drawingId,
        ...(vars.drawingNumber !== undefined ? { drawingNumber: vars.drawingNumber } : {}),
        ...(vars.title !== undefined ? { title: vars.title } : {}),
        ...(vars.discipline !== undefined ? { discipline: vars.discipline } : {}),
        ...(vars.sheetSize !== undefined ? { sheetSize: vars.sheetSize } : {}),
        ...(vars.scaleLabel !== undefined ? { scaleLabel: vars.scaleLabel } : {}),
        ...(vars.description !== undefined ? { description: vars.description } : {}),
        ...(vars.portalVisible !== undefined ? { portalVisible: vars.portalVisible } : {}),
        expectedUpdatedAt: vars.expectedUpdatedAt,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: async (res, vars) => {
      setStaleNotice(null);
      setActionError(null);
      if (vars.fromDialog) {
        setDrawingFormOpen(false);
        setEditingDrawing(null);
        setDrawingFormError(null);
        toast(t('toasts.drawingUpdated', { number: res.drawing.drawingNumber }), 'success');
      } else if (vars.portalVisible !== undefined) {
        toast(
          vars.portalVisible ? t('toasts.portalShown') : t('toasts.portalHidden'),
          'success',
        );
      }
      await invalidateAll();
    },
    onError: (err, vars) => {
      const msg = mapDrawingError(err, t('errors.saveFailed'));
      if (vars.fromDialog) {
        setDrawingFormError(msg);
      } else {
        setActionError(msg);
      }
    },
  });

  const archiveDrawingMutation = useMutation({
    mutationFn: async (vars: {
      drawing: ProjectDrawingView;
      nextStatus: ProjectDrawingStatusContract;
    }) =>
      orpc.projects.drawings.archive.call({
        projectId,
        drawingId: vars.drawing.id,
        status: vars.nextStatus,
        expectedUpdatedAt: vars.drawing.updatedAt,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: async (res, vars) => {
      setArchiveTarget(null);
      setArchiveError(null);
      setStaleNotice(null);
      if (
        selectedDrawingId === vars.drawing.id &&
        ((statusFilter === 'active' && vars.nextStatus === 'archived') ||
          (statusFilter === 'archived' && vars.nextStatus === 'active'))
      ) {
        setSelectedDrawingId(null);
      }
      await invalidateAll();
      toast(
        vars.nextStatus === 'archived'
          ? t('toasts.drawingArchived', { number: res.drawing.drawingNumber })
          : t('toasts.drawingRestored', { number: res.drawing.drawingNumber }),
        'success',
      );
    },
    onError: (err) => {
      setArchiveError(mapDrawingError(err, t('errors.saveFailed')));
    },
  });

  const deleteDrawingMutation = useMutation({
    mutationFn: async (drawing: ProjectDrawingView) =>
      orpc.projects.drawings.delete.call({
        projectId,
        drawingId: drawing.id,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: async (_res, drawing) => {
      setDeleteDrawingTarget(null);
      setDeleteDrawingError(null);
      if (selectedDrawingId === drawing.id) {
        setSelectedDrawingId(null);
      }
      await invalidateAll();
      toast(t('toasts.drawingDeleted', { number: drawing.drawingNumber }), 'success');
    },
    onError: (err) => {
      setDeleteDrawingError(mapDrawingError(err, t('errors.deleteFailed')));
    },
  });

  const uploadRevisionMutation = useMutation({
    mutationFn: async (vars: { drawingId: string; form: RevisionUploadFormState }) => {
      if (!vars.form.file) {
        throw new Error('PROJECT_DRAWING_FILE_REQUIRED');
      }
      return uploadProjectDrawingRevision({
        projectId,
        drawingId: vars.drawingId,
        file: vars.form.file,
        revisionCode: vars.form.revisionCode.trim(),
        status: vars.form.status,
        changeSummary: vars.form.changeSummary.trim(),
        reviewNote: vars.form.reviewNote.trim(),
        orgSlug: slug,
        doApiFetch,
      });
    },
    onSuccess: async (res, vars) => {
      setUploadTarget((prev) => (prev?.id === vars.drawingId ? null : prev));
      setUploadForm(EMPTY_UPLOAD_FORM);
      setUploadFormError(null);
      if (uploadFileInputRef.current) {
        uploadFileInputRef.current.value = '';
      }
      await invalidateAll();
      toast(t('toasts.revisionUploaded', { code: res.revision.revisionCode }), 'success');
    },
    onError: (err) => {
      if (err instanceof Error && err.message.startsWith('PROJECT_DRAWING_FILE_INVALID:')) {
        const reason = err.message.split(':')[1] as ProjectDrawingFileValidationReason;
        setUploadFormError(mapFileValidationReason(reason));
        return;
      }
      setUploadFormError(mapDrawingError(err, t('errors.uploadFailed')));
    },
  });

  const approveIfcMutation = useMutation({
    mutationFn: async (vars: {
      drawingId: string;
      revision: ProjectDrawingRevisionItem;
      reviewNote: string;
    }) =>
      orpc.projects.drawings.approveIfc.call({
        projectId,
        drawingId: vars.drawingId,
        revisionId: vars.revision.id,
        reviewNote: vars.reviewNote.trim(),
        expectedUpdatedAt: vars.revision.updatedAt,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: async (res) => {
      setApproveTarget(null);
      setApproveNote('');
      setApproveError(null);
      setStaleNotice(null);
      await invalidateAll();
      toast(t('toasts.revisionApprovedIfc', { code: res.revision.revisionCode }), 'success');
    },
    onError: (err) => {
      setApproveError(mapDrawingError(err, t('errors.saveFailed')));
    },
  });

  const supersedeMutation = useMutation({
    mutationFn: async (vars: { drawingId: string; revision: ProjectDrawingRevisionItem }) =>
      orpc.projects.drawings.supersede.call({
        projectId,
        drawingId: vars.drawingId,
        revisionId: vars.revision.id,
        expectedUpdatedAt: vars.revision.updatedAt,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: async (res) => {
      setSupersedeTarget(null);
      setSupersedeError(null);
      setStaleNotice(null);
      await invalidateAll();
      toast(t('toasts.revisionSuperseded', { code: res.revision.revisionCode }), 'success');
    },
    onError: (err) => {
      setSupersedeError(mapDrawingError(err, t('errors.saveFailed')));
    },
  });

  const deleteRevisionMutation = useMutation({
    mutationFn: async (vars: { drawingId: string; revision: ProjectDrawingRevisionItem }) =>
      orpc.projects.drawings.deleteRevision.call({
        projectId,
        drawingId: vars.drawingId,
        revisionId: vars.revision.id,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: async (_res, vars) => {
      setDeleteRevTarget(null);
      setDeleteRevError(null);
      if (previewRevision?.id === vars.revision.id) {
        setPreviewRevision(null);
      }
      await invalidateAll();
      toast(t('toasts.revisionDeleted', { code: vars.revision.revisionCode }), 'success');
    },
    onError: (err) => {
      setDeleteRevError(mapDrawingError(err, t('errors.deleteFailed')));
    },
  });

  const handleDownloadRevision = useCallback(
    async (revision: ProjectDrawingRevisionItem, cachedBlob?: Blob | null) => {
      setDownloadingRevisionId(revision.id);
      setActionError(null);
      try {
        const blob =
          cachedBlob ??
          (await fetchProjectDrawingRevisionBlob({
            revisionId: revision.id,
            orgSlug: slug,
            doApiFetch,
          }));
        triggerBlobDownload(blob, revision.filename);
      } catch (err) {
        setActionError(errorMessage(err) || t('errors.downloadFailed'));
      } finally {
        setDownloadingRevisionId(null);
      }
    },
    [slug, doApiFetch, t],
  );

  // Form open/submit helpers
  const openCreateDrawingDialog = () => {
    setEditingDrawing(null);
    setDrawingForm(EMPTY_DRAWING_FORM);
    setDrawingFormError(null);
    setDrawingFormOpen(true);
  };

  const openEditDrawingDialog = (drawing: ProjectDrawingView) => {
    setEditingDrawing(drawing);
    setDrawingForm({
      drawingNumber: drawing.drawingNumber,
      title: drawing.title,
      discipline: drawing.discipline,
      sheetSize: drawing.sheetSize,
      scaleLabel: drawing.scaleLabel,
      description: drawing.description,
      portalVisible: drawing.portalVisible,
    });
    setDrawingFormError(null);
    setDrawingFormOpen(true);
  };

  const handleDrawingFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    const num = drawingForm.drawingNumber.trim();
    const title = drawingForm.title.trim();
    if (!num) {
      setDrawingFormError(t('errors.drawingNumberRequired'));
      return;
    }
    if (!isValidProjectDrawingCode(num)) {
      setDrawingFormError(t('errors.drawingNumberInvalid'));
      return;
    }
    if (!title) {
      setDrawingFormError(t('errors.drawingTitleRequired'));
      return;
    }
    setDrawingFormError(null);
    if (editingDrawing) {
      updateDrawingMutation.mutate({
        drawingId: editingDrawing.id,
        drawingNumber: num,
        title,
        discipline: drawingForm.discipline,
        sheetSize: drawingForm.sheetSize.trim(),
        scaleLabel: drawingForm.scaleLabel.trim(),
        description: drawingForm.description.trim(),
        portalVisible: drawingForm.portalVisible,
        expectedUpdatedAt: editingDrawing.updatedAt,
        fromDialog: true,
      });
    } else {
      createDrawingMutation.mutate(drawingForm);
    }
  };

  const openUploadDialog = (drawing: ProjectDrawingView) => {
    setUploadForm(EMPTY_UPLOAD_FORM);
    setUploadFormError(null);
    if (uploadFileInputRef.current) {
      uploadFileInputRef.current.value = '';
    }
    setUploadTarget({ id: drawing.id, drawingNumber: drawing.drawingNumber });
  };

  const handleUploadFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const picked = e.target.files?.[0] ?? null;
    if (!picked) {
      setUploadForm((prev) => ({ ...prev, file: null }));
      setUploadFormError(null);
      return;
    }
    const check = validateProjectDrawingRevisionFile(picked);
    if (!check.ok) {
      setUploadForm((prev) => ({ ...prev, file: null }));
      setUploadFormError(mapFileValidationReason(check.reason));
      return;
    }
    setUploadFormError(null);
    setUploadForm((prev) => ({ ...prev, file: picked }));
  };

  const handleUploadFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!uploadTarget) return;
    const revisionCode = uploadForm.revisionCode.trim();
    if (!revisionCode) {
      setUploadFormError(t('errors.revisionCodeRequired'));
      return;
    }
    if (!isValidProjectDrawingCode(revisionCode)) {
      setUploadFormError(t('errors.revisionCodeInvalid'));
      return;
    }
    if (!uploadForm.file) {
      setUploadFormError(t('errors.fileRequired'));
      return;
    }
    const check = validateProjectDrawingRevisionFile(uploadForm.file);
    if (!check.ok) {
      setUploadFormError(mapFileValidationReason(check.reason));
      return;
    }
    setUploadFormError(null);
    uploadRevisionMutation.mutate({ drawingId: uploadTarget.id, form: uploadForm });
  };

  const clearFilters = () => {
    setSearchInput('');
    setDebouncedSearch('');
    setDisciplineFilter('all');
    setStatusFilter('active');
    setIfcFilter('all');
    setPortalFilter('all');
    setSelectedDrawingId(null);
  };

  // Wave 44B Slice 3 click-only @Vy Drawing Advisor slot context
  const advisorContext: ProjectDrawingsAdvisorSlotContext = useMemo(
    () => ({
      projectId,
      selectedDrawingId: effectiveSelectedDrawingId,
      summary,
      onSelectDrawing: handleAdvisorSelectDrawing,
      onReload: handleReloadAll,
    }),
    [projectId, effectiveSelectedDrawingId, summary, handleAdvisorSelectDrawing, handleReloadAll],
  );

  const renderedAdvisorSlot =
    typeof advisorSlot === 'function' ? advisorSlot(advisorContext) : (advisorSlot ?? null);

  const canMutateSelected = activeDrawing ? canMutateDrawing(activeDrawing, gateOpts) : false;
  const canDeleteSelected =
    activeDrawing && detailQuery.data
      ? canDeleteDrawing(revisions, gateOpts)
      : false;
  const canUploadSelected = activeDrawing
    ? canUploadDrawingRevision(activeDrawing, revisions.length || activeDrawing.revisionCount, gateOpts)
    : false;

  return (
    <div className="space-y-4" data-testid="project-drawings-panel">
      {/* Studio Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <h2 className="text-lg font-semibold tracking-tight text-foreground">
            {t('heading')}
          </h2>
          <p className="text-xs text-muted-foreground">
            {t('subtitle', { project: projectName })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onOpenPortalTab && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 gap-1.5"
              onClick={onOpenPortalTab}
              data-testid="drawings-open-portal-tab-btn"
            >
              <ProjectIcon name="externalLink" className="size-4" />
              <span>{t('actions.openPortalTab')}</span>
            </Button>
          )}
          {effectiveCanManage && (
            <Button
              type="button"
              size="sm"
              className="min-h-11 gap-1.5"
              onClick={openCreateDrawingDialog}
              data-testid="drawing-create-btn"
            >
              <ProjectIcon name="plus" className="size-4" />
              <span>{t('actions.newDrawing')}</span>
            </Button>
          )}
        </div>
      </div>

      {/* Reserved Wave 44B Slice 3 click-only @Vy Drawing Advisor slot (zero auto AI calls) */}
      <div
        data-testid="drawings-advisor-slot"
        className={renderedAdvisorSlot ? undefined : 'hidden'}
      >
        {renderedAdvisorSlot}
      </div>

      {/* Status / RBAC Banners */}
      {isTemplate && (
        <Alert data-testid="drawings-template-banner">
          <AlertDescription>{t('templateBanner')}</AlertDescription>
        </Alert>
      )}
      {!isTemplate && projectStatus === 'archived' && (
        <Alert data-testid="drawings-archived-banner">
          <AlertDescription>{t('archivedBanner')}</AlertDescription>
        </Alert>
      )}
      {!isTemplate && projectStatus !== 'archived' && !effectiveCanManage && (
        <Alert data-testid="drawings-read-only-notice">
          <AlertDescription>{t('readOnlyNotice')}</AlertDescription>
        </Alert>
      )}

      {staleNotice && (
        <Alert variant="destructive" data-testid="drawings-stale-banner">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{staleNotice}</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              onClick={handleReloadAll}
              data-testid="drawings-stale-refresh-btn"
            >
              {t('actions.refreshLatest')}
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {actionError && <ErrorText>{actionError}</ErrorText>}

      {/* 4-Card KPI Summary Strip */}
      <section
        aria-label={t('kpi.sectionAria')}
        className="grid grid-cols-2 gap-3 lg:grid-cols-4"
        data-testid="drawings-kpi-strip"
      >
        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs text-muted-foreground">{t('kpi.activeDrawings')}</p>
            <p
              className="text-xl font-semibold tabular-nums text-foreground"
              data-testid="drawings-kpi-active"
            >
              {summary?.activeDrawings ?? 0}
            </p>
            <p className="text-xs text-muted-foreground">
              {t('kpi.archivedHint', { count: String(summary?.archivedDrawings ?? 0) })}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs text-muted-foreground">{t('kpi.ifcApproved')}</p>
            <div className="flex flex-wrap items-center gap-2">
              <p
                className="text-xl font-semibold tabular-nums text-success"
                data-testid="drawings-kpi-ifc"
              >
                {summary?.withCurrentIfc ?? 0}
              </p>
              {(summary?.missingIfc ?? 0) > 0 && (
                <Badge variant="warning" className="tabular-nums">
                  {t('kpi.missingIfcBadge', { count: String(summary?.missingIfc ?? 0) })}
                </Badge>
              )}
            </div>
            <p className="text-xs text-muted-foreground">
              {t('kpi.totalRevisionsHint', { count: String(summary?.totalRevisions ?? 0) })}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs text-muted-foreground">{t('kpi.pendingReview')}</p>
            <p
              className={cn(
                'text-xl font-semibold tabular-nums',
                (summary?.pendingReviewRevisions ?? 0) > 0 ? 'text-warning' : 'text-foreground',
              )}
              data-testid="drawings-kpi-pending"
            >
              {summary?.pendingReviewRevisions ?? 0}
            </p>
            <p className="text-xs text-muted-foreground">
              {t('kpi.missingIfcHint', { count: String(summary?.missingIfc ?? 0) })}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs text-muted-foreground">{t('kpi.portalVisible')}</p>
            <p
              className="text-xl font-semibold tabular-nums text-primary"
              data-testid="drawings-kpi-portal"
            >
              {summary?.portalVisibleCount ?? 0}
            </p>
            <p className="text-xs text-muted-foreground">{t('kpi.portalLatestOnlyHint')}</p>
          </CardContent>
        </Card>
      </section>

      {/* Filter Bar */}
      <Card>
        <CardContent className="p-3.5">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-6">
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor={`${idPrefix}-search`} className="text-xs">
                {t('filters.searchLabel')}
              </Label>
              <Input
                id={`${idPrefix}-search`}
                value={searchInput}
                maxLength={120}
                onChange={(e) => {
                  setSearchInput(e.target.value);
                  setSelectedDrawingId(null);
                }}
                placeholder={t('filters.searchPlaceholder')}
                className="min-h-11"
                data-testid="drawings-filter-search"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-discipline`} className="text-xs">
                {t('filters.disciplineLabel')}
              </Label>
              <NativeSelect
                id={`${idPrefix}-discipline`}
                value={disciplineFilter}
                onChange={(e) => {
                  setDisciplineFilter(
                    e.target.value as 'all' | ProjectDrawingDisciplineContract,
                  );
                  setSelectedDrawingId(null);
                }}
                className="w-full [&>select]:min-h-11"
                data-testid="drawings-filter-discipline"
              >
                <NativeSelectOption value="all">{t('filters.allDisciplines')}</NativeSelectOption>
                {PROJECT_DRAWING_DISCIPLINES_CONTRACT.map((disc) => (
                  <NativeSelectOption key={disc} value={disc}>
                    {t(`disciplines.${disc}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-status`} className="text-xs">
                {t('filters.statusLabel')}
              </Label>
              <NativeSelect
                id={`${idPrefix}-status`}
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value as 'all' | ProjectDrawingStatusContract);
                  setSelectedDrawingId(null);
                }}
                className="w-full [&>select]:min-h-11"
                data-testid="drawings-filter-status"
              >
                {STATUS_FILTER_OPTIONS.map((st) => (
                  <NativeSelectOption key={st} value={st}>
                    {st === 'all' ? t('filters.allStatuses') : t(`drawingStatus.${st}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-ifc`} className="text-xs">
                {t('filters.ifcLabel')}
              </Label>
              <NativeSelect
                id={`${idPrefix}-ifc`}
                value={ifcFilter}
                onChange={(e) => {
                  setIfcFilter(e.target.value as ProjectDrawingIfcFilter);
                  setSelectedDrawingId(null);
                }}
                className="w-full [&>select]:min-h-11"
                data-testid="drawings-filter-ifc"
              >
                {IFC_FILTER_OPTIONS.map((opt) => (
                  <NativeSelectOption key={opt} value={opt}>
                    {t(`filters.ifc.${opt}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-portal`} className="text-xs">
                {t('filters.portalLabel')}
              </Label>
              <NativeSelect
                id={`${idPrefix}-portal`}
                value={portalFilter}
                onChange={(e) => {
                  setPortalFilter(e.target.value as ProjectDrawingPortalFilter);
                  setSelectedDrawingId(null);
                }}
                className="w-full [&>select]:min-h-11"
                data-testid="drawings-filter-portal"
              >
                {PORTAL_FILTER_OPTIONS.map((opt) => (
                  <NativeSelectOption key={opt} value={opt}>
                    {t(`filters.portal.${opt}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          {hasActiveFilters && (
            <div className="mt-3 flex justify-end">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                onClick={clearFilters}
                data-testid="drawings-clear-filters-btn"
              >
                {t('actions.clearFilters')}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Main Master-Detail Content */}
      {listQuery.isPending ? (
        <ListSkeleton rows={4} />
      ) : listQuery.isError ? (
        <ErrorText>{errorMessage(listQuery.error) || t('errors.loadFailed')}</ErrorText>
      ) : filteredItems.length === 0 ? (
        <Card data-testid="drawings-empty-state">
          <CardContent className="space-y-3 p-6 text-center">
            <Empty
              title={hasActiveFilters ? t('empty.filteredTitle') : t('empty.title')}
              hint={hasActiveFilters ? t('empty.filteredHint') : t('empty.hint')}
            />
            <div className="flex flex-wrap items-center justify-center gap-2">
              {rawItems.length >= effectiveLimit && effectiveLimit < PROJECT_DRAWING_MAX_LIMIT && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  onClick={() =>
                    setLimit((prev) =>
                      Math.min(PROJECT_DRAWING_MAX_LIMIT, prev + PROJECT_DRAWING_PAGE_STEP),
                    )
                  }
                  data-testid="drawings-load-more-btn"
                >
                  {t('actions.loadMore')}
                </Button>
              )}
              {hasActiveFilters && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  onClick={clearFilters}
                >
                  {t('actions.clearFilters')}
                </Button>
              )}
              {!hasActiveFilters && effectiveCanManage && (
                <Button
                  type="button"
                  size="sm"
                  className="min-h-11 gap-1.5"
                  onClick={openCreateDrawingDialog}
                  data-testid="drawings-empty-create-btn"
                >
                  <ProjectIcon name="plus" className="size-4" />
                  <span>{t('empty.createFirstBtn')}</span>
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-4 lg:grid-cols-12">
          {/* Left Column: Drawing Register List */}
          <div className="space-y-2.5 lg:col-span-5" data-testid="drawings-list">
            {filteredItems.map((item) => {
              const isSelected = item.id === effectiveSelectedDrawingId;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    setSelectedDrawingId(item.id);
                    setActionError(null);
                  }}
                  aria-current={isSelected ? 'true' : undefined}
                  data-testid={`drawing-row-${item.id}`}
                  className={cn(
                    'w-full min-h-11 rounded-lg border p-3.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                    isSelected
                      ? 'border-primary bg-primary/5'
                      : 'border-border bg-card hover:bg-muted/30',
                  )}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="outline" className="font-mono text-xs">
                        {item.drawingNumber}
                      </Badge>
                      <Badge variant="secondary">{t(`disciplines.${item.discipline}`)}</Badge>
                      {item.status === 'archived' && (
                        <Badge variant="outline">{t('drawingStatus.archived')}</Badge>
                      )}
                    </div>
                    {item.currentRevision ? (
                      <Badge
                        variant="success"
                        data-testid={`drawing-row-ifc-${item.id}`}
                      >
                        {t('ifcShortBadge', { code: item.currentRevision.revisionCode })}
                      </Badge>
                    ) : (
                      <Badge variant="warning">{t('noIfcBadge')}</Badge>
                    )}
                  </div>

                  <p className="mt-2 break-words text-sm font-semibold text-foreground">
                    {item.title}
                  </p>

                  <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span className="tabular-nums">
                      {t('revisionCountLabel', { count: String(item.revisionCount) })}
                    </span>
                    {item.portalVisible && item.status === 'active' && (
                      <Badge variant="brand" className="text-xs">
                        {t('portalVisibleBadge')}
                      </Badge>
                    )}
                    {item.latestRevision && item.latestRevision.status === 'in_review' && (
                      <Badge variant="warning" className="text-xs">
                        {t('revisionStatus.in_review')}
                      </Badge>
                    )}
                  </div>
                </button>
              );
            })}

            {rawItems.length >= effectiveLimit && effectiveLimit < PROJECT_DRAWING_MAX_LIMIT && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 w-full"
                onClick={() =>
                  setLimit((prev) => Math.min(PROJECT_DRAWING_MAX_LIMIT, prev + PROJECT_DRAWING_PAGE_STEP))
                }
                data-testid="drawings-load-more-btn"
              >
                {t('actions.loadMore')}
              </Button>
            )}
          </div>

          {/* Right Column: Selected Drawing Detail & Revision Timeline */}
          <div ref={detailPanelRef} className="lg:col-span-7" data-testid="drawing-detail-panel">
            {!activeDrawing ? (
              <Card>
                <CardContent className="p-6 text-center text-sm text-muted-foreground">
                  {t('selectPrompt')}
                </CardContent>
              </Card>
            ) : (
              <Card>
                <CardContent className="space-y-5 p-4 sm:p-5">
                  {/* Drawing Metadata Header */}
                  <div className="space-y-3 border-b border-border pb-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge
                            variant="outline"
                            className="font-mono text-xs"
                            data-testid="drawing-detail-number"
                          >
                            {activeDrawing.drawingNumber}
                          </Badge>
                          <Badge variant="secondary">
                            {t(`disciplines.${activeDrawing.discipline}`)}
                          </Badge>
                          <Badge
                            variant={drawingStatusBadgeVariant(activeDrawing.status)}
                            data-testid="drawing-detail-status"
                          >
                            {t(`drawingStatus.${activeDrawing.status}`)}
                          </Badge>
                          {activeDrawing.sheetSize && (
                            <Badge variant="outline">{activeDrawing.sheetSize}</Badge>
                          )}
                          {activeDrawing.scaleLabel && (
                            <Badge variant="outline">{activeDrawing.scaleLabel}</Badge>
                          )}
                        </div>
                        <h3
                          className="break-words text-base font-semibold text-foreground"
                          data-testid="drawing-detail-title"
                        >
                          {activeDrawing.title}
                        </h3>
                      </div>
                    </div>

                    {activeDrawing.description && (
                      <p className="whitespace-pre-line break-words text-sm text-muted-foreground">
                        {activeDrawing.description}
                      </p>
                    )}

                    {/* Portal Visibility Bar & Manager Controls */}
                    <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/25 p-3 sm:flex-row sm:items-center sm:justify-between">
                      <div className="space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs font-medium text-foreground">
                            {t('portalVisibility.title')}
                          </span>
                          <Badge
                            variant={
                              activeDrawing.portalVisible && activeDrawing.status === 'active'
                                ? 'brand'
                                : 'outline'
                            }
                            data-testid="drawing-portal-visibility-badge"
                          >
                            {activeDrawing.portalVisible && activeDrawing.status === 'active'
                              ? t('portalVisibility.visible')
                              : t('portalVisibility.hidden')}
                          </Badge>
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {t('portalVisibility.latestIfcOnlyHint')}
                        </p>
                      </div>

                      {canMutateSelected && (
                        <Button
                          type="button"
                          size="sm"
                          variant={activeDrawing.portalVisible ? 'secondary' : 'outline'}
                          className="min-h-11 shrink-0"
                          disabled={updateDrawingMutation.isPending}
                          onClick={() =>
                            updateDrawingMutation.mutate({
                              drawingId: activeDrawing.id,
                              portalVisible: !activeDrawing.portalVisible,
                              expectedUpdatedAt: activeDrawing.updatedAt,
                              fromDialog: false,
                            })
                          }
                          data-testid="drawing-portal-toggle-btn"
                        >
                          {activeDrawing.portalVisible
                            ? t('actions.hideFromPortal')
                            : t('actions.showOnPortal')}
                        </Button>
                      )}
                    </div>

                    {effectiveCanManage && (
                      <div className="flex flex-wrap items-center gap-2">
                        {canMutateSelected && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11 gap-1.5"
                            onClick={() => openEditDrawingDialog(activeDrawing)}
                            data-testid="drawing-edit-btn"
                          >
                            <ProjectIcon name="edit" className="size-4" />
                            <span>{t('actions.edit')}</span>
                          </Button>
                        )}
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11 gap-1.5"
                          onClick={() => {
                            setArchiveError(null);
                            setArchiveTarget({
                              drawing: activeDrawing,
                              nextStatus:
                                activeDrawing.status === 'active' ? 'archived' : 'active',
                            });
                          }}
                          data-testid={
                            activeDrawing.status === 'active'
                              ? 'drawing-archive-btn'
                              : 'drawing-restore-btn'
                          }
                        >
                          <ProjectIcon name="archive" className="size-4" />
                          <span>
                            {activeDrawing.status === 'active'
                              ? t('actions.archive')
                              : t('actions.restore')}
                          </span>
                        </Button>
                        {canDeleteSelected && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11 gap-1.5 text-destructive hover:text-destructive"
                            onClick={() => {
                              setDeleteDrawingError(null);
                              setDeleteDrawingTarget(activeDrawing);
                            }}
                            data-testid="drawing-delete-btn"
                          >
                            <ProjectIcon name="trash" className="size-4" />
                            <span>{t('actions.deleteDrawing')}</span>
                          </Button>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Prominent Current IFC Revision Card */}
                  <div className="space-y-2">
                    <h4 className="text-xs font-semibold text-muted-foreground">
                      {t('currentIfc.heading')}
                    </h4>
                    {activeDrawing.currentRevision ? (
                      <div
                        className="space-y-3 rounded-lg border border-success/40 bg-success/10 p-3.5"
                        data-testid="drawing-current-ifc-card"
                      >
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge
                                variant="success"
                                data-testid="drawing-current-ifc-code"
                              >
                                {t('ifcApprovedBadge', {
                                  code: activeDrawing.currentRevision.revisionCode,
                                })}
                              </Badge>
                              <Badge variant="outline">
                                {drawingMimeShortLabel(activeDrawing.currentRevision.mimeType)}
                              </Badge>
                              <span className="text-xs tabular-nums text-muted-foreground">
                                {f.fileSize(activeDrawing.currentRevision.byteSize)}
                              </span>
                            </div>
                            <p className="break-all text-sm font-medium text-foreground">
                              {activeDrawing.currentRevision.filename}
                            </p>
                            <p className="text-xs text-muted-foreground">
                              {t('currentIfc.approvedMeta', {
                                approver:
                                  activeDrawing.currentRevision.approvedByName ||
                                  t('unknownUser'),
                                date: formatDay(
                                  activeDrawing.currentRevision.approvedAt,
                                  f.date,
                                ),
                              })}
                            </p>
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="min-h-11 gap-1.5"
                              onClick={() => setPreviewRevision(activeDrawing.currentRevision)}
                              data-testid="drawing-current-ifc-preview-btn"
                            >
                              <ProjectIcon name="file" className="size-4" />
                              <span>{t('actions.preview')}</span>
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="min-h-11 gap-1.5"
                              disabled={
                                downloadingRevisionId === activeDrawing.currentRevision.id
                              }
                              onClick={() =>
                                activeDrawing.currentRevision &&
                                void handleDownloadRevision(activeDrawing.currentRevision)
                              }
                              data-testid="drawing-current-ifc-download-btn"
                            >
                              <ProjectIcon name="download" className="size-4" />
                              <span>{t('actions.download')}</span>
                            </Button>
                          </div>
                        </div>

                        {activeDrawing.currentRevision.reviewNote && (
                          <p className="text-xs text-foreground">
                            <span className="font-medium">{t('revision.reviewNoteLabel')}</span>{' '}
                            {activeDrawing.currentRevision.reviewNote}
                          </p>
                        )}
                      </div>
                    ) : (
                      <div
                        className="rounded-lg border border-border bg-muted/20 p-3.5 text-xs text-muted-foreground"
                        data-testid="drawing-no-ifc-notice"
                      >
                        {t('currentIfc.noneNotice')}
                      </div>
                    )}
                  </div>

                  {/* Revision Timeline Section */}
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h4 className="text-xs font-semibold text-muted-foreground">
                        {t('revisions.heading', { count: String(revisions.length) })}
                      </h4>
                      {canUploadSelected && (
                        <Button
                          type="button"
                          size="sm"
                          className="min-h-11 gap-1.5"
                          onClick={() => openUploadDialog(activeDrawing)}
                          data-testid="drawing-revision-upload-open-btn"
                        >
                          <ProjectIcon name="upload" className="size-4" />
                          <span>{t('actions.uploadRevision')}</span>
                        </Button>
                      )}
                    </div>

                    {detailQuery.isPending ? (
                      <ListSkeleton rows={2} />
                    ) : detailQuery.isError ? (
                      <ErrorText>
                        {errorMessage(detailQuery.error) || t('errors.loadFailed')}
                      </ErrorText>
                    ) : revisions.length === 0 ? (
                      <div
                        className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground"
                        data-testid="drawing-revisions-empty"
                      >
                        {t('revisions.empty')}
                      </div>
                    ) : (
                      <div className="space-y-2.5" data-testid="drawing-revisions-list">
                        {revisions.map((rev) => {
                          const canApprove = canApproveIfcRevision(activeDrawing, rev, gateOpts);
                          const canSupersede = canSupersedeRevision(activeDrawing, rev, gateOpts);
                          const canDelete = canDeleteDrawingRevision(activeDrawing, rev, gateOpts);
                          const isDownloading = downloadingRevisionId === rev.id;
                          return (
                            <div
                              key={rev.id}
                              data-testid={`drawing-revision-card-${rev.id}`}
                              data-revision-code={rev.revisionCode}
                              data-revision-status={rev.status}
                              className={cn(
                                'space-y-2.5 rounded-lg border p-3.5',
                                rev.isCurrent && rev.status === 'approved_ifc'
                                  ? 'border-success/40 bg-success/5'
                                  : 'border-border bg-card',
                              )}
                            >
                              <div className="flex flex-wrap items-start justify-between gap-2">
                                <div className="min-w-0 flex-1 space-y-1">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <Badge variant="outline" className="font-mono text-xs">
                                      {rev.revisionCode}
                                    </Badge>
                                    <Badge
                                      variant={drawingRevisionStatusBadgeVariant(rev.status)}
                                      data-testid={`drawing-revision-status-${rev.id}`}
                                    >
                                      {t(`revisionStatus.${rev.status}`)}
                                    </Badge>
                                    {rev.isCurrent && (
                                      <Badge variant="success">{t('revisions.currentTag')}</Badge>
                                    )}
                                    <Badge variant="outline">
                                      {drawingMimeShortLabel(rev.mimeType)}
                                    </Badge>
                                    <span className="text-xs tabular-nums text-muted-foreground">
                                      {f.fileSize(rev.byteSize)}
                                    </span>
                                  </div>
                                  <p className="break-all text-sm font-medium text-foreground">
                                    {rev.filename}
                                  </p>
                                </div>
                                <Badge variant="outline" className="font-mono text-xs">
                                  {shortSha256(rev.sha256)}
                                </Badge>
                              </div>

                              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                                <span>
                                  {t('revision.uploadedMeta', {
                                    user: rev.createdByName || t('unknownUser'),
                                    date: formatDay(rev.createdAt, f.date),
                                  })}
                                </span>
                                {rev.approvedAt && (
                                  <span>
                                    {t('revision.approvedShort', {
                                      user: rev.approvedByName || t('unknownUser'),
                                      date: formatDay(rev.approvedAt, f.date),
                                    })}
                                  </span>
                                )}
                                {rev.supersededAt && (
                                  <span>
                                    {t('revision.supersededShort', {
                                      date: formatDay(rev.supersededAt, f.date),
                                    })}
                                  </span>
                                )}
                              </div>

                              {rev.changeSummary && (
                                <p className="whitespace-pre-line break-words text-xs text-foreground">
                                  <span className="font-medium">
                                    {t('revision.changeSummaryLabel')}
                                  </span>{' '}
                                  {rev.changeSummary}
                                </p>
                              )}

                              {rev.reviewNote && (
                                <p className="whitespace-pre-line break-words text-xs text-muted-foreground">
                                  <span className="font-medium text-foreground">
                                    {t('revision.reviewNoteLabel')}
                                  </span>{' '}
                                  {rev.reviewNote}
                                </p>
                              )}

                              <div className="flex flex-wrap items-center gap-2 pt-1">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="min-h-11 gap-1.5"
                                  onClick={() => setPreviewRevision(rev)}
                                  data-testid={`drawing-revision-preview-btn-${rev.id}`}
                                >
                                  <ProjectIcon name="file" className="size-4" />
                                  <span>{t('actions.preview')}</span>
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="min-h-11 gap-1.5"
                                  disabled={isDownloading}
                                  onClick={() => void handleDownloadRevision(rev)}
                                  data-testid={`drawing-revision-download-btn-${rev.id}`}
                                >
                                  <ProjectIcon name="download" className="size-4" />
                                  <span>
                                    {isDownloading
                                      ? t('actions.downloading')
                                      : t('actions.download')}
                                  </span>
                                </Button>

                                {canApprove && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    className="min-h-11 gap-1.5"
                                    onClick={() => {
                                      setApproveTarget({
                                        revision: rev,
                                        previousIfcCode:
                                          activeDrawing.currentRevision &&
                                          activeDrawing.currentRevision.id !== rev.id
                                            ? activeDrawing.currentRevision.revisionCode
                                            : null,
                                      });
                                      setApproveNote(rev.reviewNote);
                                      setApproveError(null);
                                    }}
                                    data-testid={`drawing-revision-approve-btn-${rev.id}`}
                                  >
                                    <ProjectIcon name="check" className="size-4" />
                                    <span>{t('actions.approveIfc')}</span>
                                  </Button>
                                )}

                                {canSupersede && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    className="min-h-11"
                                    onClick={() => {
                                      setSupersedeTarget(rev);
                                      setSupersedeError(null);
                                    }}
                                    data-testid={`drawing-revision-supersede-btn-${rev.id}`}
                                  >
                                    {t('actions.supersede')}
                                  </Button>
                                )}

                                {canDelete && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    className="min-h-11 gap-1.5 text-destructive hover:text-destructive"
                                    onClick={() => {
                                      setDeleteRevTarget(rev);
                                      setDeleteRevError(null);
                                    }}
                                    data-testid={`drawing-revision-delete-btn-${rev.id}`}
                                  >
                                    <ProjectIcon name="trash" className="size-4" />
                                    <span>{t('actions.deleteRevision')}</span>
                                  </Button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </CardContent>
              </Card>
            )}
          </div>
        </div>
      )}

      {/* Dialog 1: Create / Edit Drawing */}
      <Dialog open={drawingFormOpen} onOpenChange={setDrawingFormOpen}>
        <DialogContent
          className="max-h-[90vh] sm:max-w-lg overflow-y-auto"
          closeLabel={t('actions.close')}
          data-testid="drawing-form-dialog"
        >
          <DialogHeader>
            <DialogTitle>
              {editingDrawing ? t('form.editTitle') : t('form.createTitle')}
            </DialogTitle>
            <DialogDescription>
              {editingDrawing ? t('form.editDescription') : t('form.createDescription')}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleDrawingFormSubmit} className="space-y-4">
            {drawingFormError && <ErrorText>{drawingFormError}</ErrorText>}

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-form-number`}>{t('form.drawingNumberLabel')}</Label>
                <Input
                  id={`${idPrefix}-form-number`}
                  required
                  maxLength={PROJECT_DRAWING_NUMBER_MAX}
                  value={drawingForm.drawingNumber}
                  onChange={(e) =>
                    setDrawingForm((prev) => ({ ...prev, drawingNumber: e.target.value }))
                  }
                  placeholder={t('form.drawingNumberPlaceholder')}
                  className="min-h-11 font-mono"
                  data-testid="drawing-form-number"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-form-discipline`}>{t('form.disciplineLabel')}</Label>
                <NativeSelect
                  id={`${idPrefix}-form-discipline`}
                  value={drawingForm.discipline}
                  onChange={(e) =>
                    setDrawingForm((prev) => ({
                      ...prev,
                      discipline: e.target.value as ProjectDrawingDisciplineContract,
                    }))
                  }
                  className="w-full [&>select]:min-h-11"
                  data-testid="drawing-form-discipline"
                >
                  {PROJECT_DRAWING_DISCIPLINES_CONTRACT.map((disc) => (
                    <NativeSelectOption key={disc} value={disc}>
                      {t(`disciplines.${disc}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-form-title`}>{t('form.titleLabel')}</Label>
              <Input
                id={`${idPrefix}-form-title`}
                required
                maxLength={PROJECT_DRAWING_TITLE_MAX}
                value={drawingForm.title}
                onChange={(e) => setDrawingForm((prev) => ({ ...prev, title: e.target.value }))}
                placeholder={t('form.titlePlaceholder')}
                className="min-h-11"
                data-testid="drawing-form-title"
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-form-sheet-size`}>{t('form.sheetSizeLabel')}</Label>
                <Input
                  id={`${idPrefix}-form-sheet-size`}
                  maxLength={PROJECT_DRAWING_SHEET_SIZE_MAX}
                  value={drawingForm.sheetSize}
                  onChange={(e) =>
                    setDrawingForm((prev) => ({ ...prev, sheetSize: e.target.value }))
                  }
                  placeholder={t('form.sheetSizePlaceholder')}
                  className="min-h-11"
                  data-testid="drawing-form-sheet-size"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-form-scale`}>{t('form.scaleLabel')}</Label>
                <Input
                  id={`${idPrefix}-form-scale`}
                  maxLength={PROJECT_DRAWING_SCALE_LABEL_MAX}
                  value={drawingForm.scaleLabel}
                  onChange={(e) =>
                    setDrawingForm((prev) => ({ ...prev, scaleLabel: e.target.value }))
                  }
                  placeholder={t('form.scalePlaceholder')}
                  className="min-h-11"
                  data-testid="drawing-form-scale"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-form-description`}>{t('form.descriptionLabel')}</Label>
              <Textarea
                id={`${idPrefix}-form-description`}
                rows={3}
                maxLength={PROJECT_DRAWING_DESCRIPTION_MAX}
                value={drawingForm.description}
                onChange={(e) =>
                  setDrawingForm((prev) => ({ ...prev, description: e.target.value }))
                }
                placeholder={t('form.descriptionPlaceholder')}
                data-testid="drawing-form-description"
              />
            </div>

            <div className="flex items-start gap-2.5 rounded-lg border border-border bg-muted/25 p-3">
              <Checkbox
                id={`${idPrefix}-form-portal-visible`}
                checked={drawingForm.portalVisible}
                onCheckedChange={(checked) =>
                  setDrawingForm((prev) => ({ ...prev, portalVisible: checked === true }))
                }
                data-testid="drawing-form-portal-visible"
              />
              <div className="space-y-0.5">
                <Label
                  htmlFor={`${idPrefix}-form-portal-visible`}
                  className="cursor-pointer text-sm font-medium"
                >
                  {t('form.portalVisibleLabel')}
                </Label>
                <p className="text-xs text-muted-foreground">
                  {t('portalVisibility.latestIfcOnlyHint')}
                </p>
              </div>
            </div>

            <DialogFooter className="gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => setDrawingFormOpen(false)}
              >
                {t('actions.cancel')}
              </Button>
              <Button
                type="submit"
                className="min-h-11"
                disabled={createDrawingMutation.isPending || updateDrawingMutation.isPending}
                data-testid="drawing-form-submit"
              >
                {editingDrawing ? t('actions.saveChanges') : t('actions.createDrawing')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Dialog 2: Upload New Revision */}
      <Dialog
        open={Boolean(uploadTarget)}
        onOpenChange={(open) => {
          if (!open && !uploadRevisionMutation.isPending) setUploadTarget(null);
        }}
      >
        <DialogContent
          className="max-h-[90vh] sm:max-w-lg overflow-y-auto"
          closeLabel={t('actions.close')}
          data-testid="drawing-revision-upload-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t('upload.title')}</DialogTitle>
            <DialogDescription>
              {t('upload.description', { number: uploadTarget?.drawingNumber ?? '' })}
            </DialogDescription>
          </DialogHeader>

          <form onSubmit={handleUploadFormSubmit} className="space-y-4">
            {uploadFormError && <ErrorText>{uploadFormError}</ErrorText>}

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-rev-code`}>{t('upload.revisionCodeLabel')}</Label>
                <Input
                  id={`${idPrefix}-rev-code`}
                  required
                  maxLength={PROJECT_DRAWING_REVISION_CODE_MAX}
                  value={uploadForm.revisionCode}
                  onChange={(e) =>
                    setUploadForm((prev) => ({ ...prev, revisionCode: e.target.value }))
                  }
                  placeholder={t('upload.revisionCodePlaceholder')}
                  className="min-h-11 font-mono"
                  data-testid="drawing-upload-revision-code"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-rev-status`}>{t('upload.initialStatusLabel')}</Label>
                <NativeSelect
                  id={`${idPrefix}-rev-status`}
                  value={uploadForm.status}
                  onChange={(e) =>
                    setUploadForm((prev) => ({
                      ...prev,
                      status: e.target.value as ProjectDrawingRevisionCreateStatusContract,
                    }))
                  }
                  className="w-full [&>select]:min-h-11"
                  data-testid="drawing-upload-status"
                >
                  {PROJECT_DRAWING_REVISION_CREATE_STATUSES_CONTRACT.map((st) => (
                    <NativeSelectOption key={st} value={st}>
                      {t(`revisionStatus.${st}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-rev-file`}>{t('upload.fileLabel')}</Label>
              <Input
                ref={uploadFileInputRef}
                id={`${idPrefix}-rev-file`}
                type="file"
                accept={PROJECT_DRAWING_REVISION_ACCEPT_ATTR}
                onChange={handleUploadFileChange}
                className="min-h-11 cursor-pointer"
                data-testid="drawing-upload-file-input"
              />
              <p className="text-xs text-muted-foreground">{t('upload.fileHint')}</p>
              {uploadForm.file && (
                <p
                  className="text-xs font-medium text-foreground"
                  data-testid="drawing-upload-file-selected"
                >
                  {uploadForm.file.name} ({f.fileSize(uploadForm.file.size)})
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-rev-summary`}>{t('upload.changeSummaryLabel')}</Label>
              <Textarea
                id={`${idPrefix}-rev-summary`}
                rows={2}
                maxLength={PROJECT_DRAWING_REVISION_CHANGE_SUMMARY_MAX}
                value={uploadForm.changeSummary}
                onChange={(e) =>
                  setUploadForm((prev) => ({ ...prev, changeSummary: e.target.value }))
                }
                placeholder={t('upload.changeSummaryPlaceholder')}
                data-testid="drawing-upload-change-summary"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-rev-note`}>{t('upload.reviewNoteLabel')}</Label>
              <Textarea
                id={`${idPrefix}-rev-note`}
                rows={2}
                maxLength={PROJECT_DRAWING_REVISION_REVIEW_NOTE_MAX}
                value={uploadForm.reviewNote}
                onChange={(e) =>
                  setUploadForm((prev) => ({ ...prev, reviewNote: e.target.value }))
                }
                placeholder={t('upload.reviewNotePlaceholder')}
                data-testid="drawing-upload-review-note"
              />
            </div>

            <DialogFooter className="gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={uploadRevisionMutation.isPending}
                onClick={() => setUploadTarget(null)}
              >
                {t('actions.cancel')}
              </Button>
              <Button
                type="submit"
                className="min-h-11"
                disabled={uploadRevisionMutation.isPending}
                data-testid="drawing-upload-submit"
              >
                {uploadRevisionMutation.isPending
                  ? t('actions.uploading')
                  : t('actions.uploadRevision')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Dialog 3: Approve Revision as IFC */}
      <Dialog
        open={Boolean(approveTarget)}
        onOpenChange={(open) => {
          if (!open) setApproveTarget(null);
        }}
      >
        <DialogContent
          closeLabel={t('actions.close')}
          data-testid="drawing-revision-approve-dialog"
        >
          <DialogHeader>
            <DialogTitle>
              {t('approveIfc.title', { code: approveTarget?.revision.revisionCode ?? '' })}
            </DialogTitle>
            <DialogDescription>{t('approveIfc.description')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            {approveError && <ErrorText>{approveError}</ErrorText>}

            {approveTarget?.previousIfcCode && (
              <Alert data-testid="drawing-approve-supersede-warning">
                <AlertDescription>
                  {t('approveIfc.supersedeWarning', {
                    previous: approveTarget.previousIfcCode,
                    next: approveTarget.revision.revisionCode,
                  })}
                </AlertDescription>
              </Alert>
            )}

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-approve-note`}>{t('approveIfc.reviewNoteLabel')}</Label>
              <Textarea
                id={`${idPrefix}-approve-note`}
                rows={3}
                maxLength={PROJECT_DRAWING_REVISION_REVIEW_NOTE_MAX}
                value={approveNote}
                onChange={(e) => setApproveNote(e.target.value)}
                placeholder={t('approveIfc.reviewNotePlaceholder')}
                data-testid="drawing-approve-review-note"
              />
            </div>
          </div>

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => setApproveTarget(null)}
            >
              {t('actions.cancel')}
            </Button>
            <Button
              type="button"
              className="min-h-11"
              disabled={approveIfcMutation.isPending || !approveTarget}
              onClick={() => {
                if (!approveTarget) return;
                approveIfcMutation.mutate({
                  drawingId: approveTarget.revision.drawingId,
                  revision: approveTarget.revision,
                  reviewNote: approveNote,
                });
              }}
              data-testid="drawing-approve-confirm-btn"
            >
              {t('actions.confirmApproveIfc')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog 4: Supersede Revision Confirmation */}
      <Dialog
        open={Boolean(supersedeTarget)}
        onOpenChange={(open) => {
          if (!open) setSupersedeTarget(null);
        }}
      >
        <DialogContent
          closeLabel={t('actions.close')}
          data-testid="drawing-revision-supersede-dialog"
        >
          <DialogHeader>
            <DialogTitle>
              {t('supersede.title', { code: supersedeTarget?.revisionCode ?? '' })}
            </DialogTitle>
            <DialogDescription>
              {supersedeTarget?.isCurrent
                ? t('supersede.currentIfcWarning')
                : t('supersede.description')}
            </DialogDescription>
          </DialogHeader>
          {supersedeError && <ErrorText>{supersedeError}</ErrorText>}
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => setSupersedeTarget(null)}
            >
              {t('actions.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11"
              disabled={supersedeMutation.isPending || !supersedeTarget}
              onClick={() => {
                if (!supersedeTarget) return;
                supersedeMutation.mutate({
                  drawingId: supersedeTarget.drawingId,
                  revision: supersedeTarget,
                });
              }}
              data-testid="drawing-supersede-confirm-btn"
            >
              {t('actions.confirmSupersede')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog 5: Delete Mutable Revision Confirmation */}
      <Dialog
        open={Boolean(deleteRevTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteRevTarget(null);
        }}
      >
        <DialogContent
          closeLabel={t('actions.close')}
          data-testid="drawing-revision-delete-dialog"
        >
          <DialogHeader>
            <DialogTitle>
              {t('deleteRevision.title', { code: deleteRevTarget?.revisionCode ?? '' })}
            </DialogTitle>
            <DialogDescription>{t('deleteRevision.description')}</DialogDescription>
          </DialogHeader>
          {deleteRevError && <ErrorText>{deleteRevError}</ErrorText>}
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => setDeleteRevTarget(null)}
            >
              {t('actions.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11"
              disabled={deleteRevisionMutation.isPending || !deleteRevTarget}
              onClick={() => {
                if (!deleteRevTarget) return;
                deleteRevisionMutation.mutate({
                  drawingId: deleteRevTarget.drawingId,
                  revision: deleteRevTarget,
                });
              }}
              data-testid="drawing-delete-revision-confirm-btn"
            >
              {t('actions.confirmDelete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog 6: Archive / Restore Drawing Confirmation */}
      <Dialog
        open={Boolean(archiveTarget)}
        onOpenChange={(open) => {
          if (!open) setArchiveTarget(null);
        }}
      >
        <DialogContent
          closeLabel={t('actions.close')}
          data-testid="drawing-archive-dialog"
        >
          <DialogHeader>
            <DialogTitle>
              {archiveTarget?.nextStatus === 'archived'
                ? t('archive.archiveTitle', { number: archiveTarget.drawing.drawingNumber })
                : t('archive.restoreTitle', {
                    number: archiveTarget?.drawing.drawingNumber ?? '',
                  })}
            </DialogTitle>
            <DialogDescription>
              {archiveTarget?.nextStatus === 'archived'
                ? t('archive.archiveDescription')
                : t('archive.restoreDescription')}
            </DialogDescription>
          </DialogHeader>
          {archiveError && <ErrorText>{archiveError}</ErrorText>}
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => setArchiveTarget(null)}
            >
              {t('actions.cancel')}
            </Button>
            <Button
              type="button"
              className="min-h-11"
              disabled={archiveDrawingMutation.isPending || !archiveTarget}
              onClick={() => {
                if (!archiveTarget) return;
                archiveDrawingMutation.mutate(archiveTarget);
              }}
              data-testid="drawing-archive-confirm-btn"
            >
              {archiveTarget?.nextStatus === 'archived'
                ? t('actions.confirmArchive')
                : t('actions.confirmRestore')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog 7: Delete Drawing Confirmation */}
      <Dialog
        open={Boolean(deleteDrawingTarget)}
        onOpenChange={(open) => {
          if (!open) setDeleteDrawingTarget(null);
        }}
      >
        <DialogContent
          closeLabel={t('actions.close')}
          data-testid="drawing-delete-dialog"
        >
          <DialogHeader>
            <DialogTitle>
              {t('deleteDrawing.title', { number: deleteDrawingTarget?.drawingNumber ?? '' })}
            </DialogTitle>
            <DialogDescription>{t('deleteDrawing.description')}</DialogDescription>
          </DialogHeader>
          {deleteDrawingError && <ErrorText>{deleteDrawingError}</ErrorText>}
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => setDeleteDrawingTarget(null)}
            >
              {t('actions.cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11"
              disabled={deleteDrawingMutation.isPending || !deleteDrawingTarget}
              onClick={() => {
                if (!deleteDrawingTarget) return;
                deleteDrawingMutation.mutate(deleteDrawingTarget);
              }}
              data-testid="drawing-delete-confirm-btn"
            >
              {t('actions.confirmDelete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Dialog 8: Authenticated Image / PDF Revision Preview Modal */}
      <ProjectDrawingPreviewDialog
        open={Boolean(previewRevision)}
        onOpenChange={(open) => {
          if (!open) setPreviewRevision(null);
        }}
        drawingNumber={activeDrawing?.drawingNumber ?? ''}
        drawingTitle={activeDrawing?.title ?? ''}
        revision={previewRevision}
        orgSlug={slug}
        onDownload={(rev, cachedBlob) => void handleDownloadRevision(rev, cachedBlob)}
        downloading={Boolean(previewRevision && downloadingRevisionId === previewRevision.id)}
        doApiFetch={doApiFetch}
      />
    </div>
  );
}
