// SPDX-License-Identifier: AGPL-3.0-only
// Internal Project Client Portal Document Requests review queue panel (Wave 32B Slice 2, #10330).
// Manages per-link client document requests: zero-setup create form, safe attachment download
// (never renders uploaded content inline), accept, request re-upload with mandatory note, and delete.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  PROJECT_PORTAL_DOC_REQUESTS_MAX,
  PROJECT_PORTAL_DOC_REQUEST_DESCRIPTION_MAX,
  PROJECT_PORTAL_DOC_REQUEST_REUPLOAD_NOTE_MAX,
  PROJECT_PORTAL_DOC_REQUEST_TITLE_MAX,
  vietnamToday,
  type ProjectPortalDocRequestListResult,
  type ProjectPortalDocRequestStatus,
  type ProjectPortalDocumentRequestItem,
  type ProjectPortalLinkItem,
  type ProjectPortalTaskItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { ErrorText, ListSkeleton } from '../ui.tsx';
import type { Locale } from '../../i18n/locale.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import { formatFileSize } from '../../lib/format.ts';
import { summarizePortalDocRequests } from '../../lib/project-portal.ts';
import {
  capturePortalOrgEpochContext,
  downloadPortalDocumentRequest,
  invalidateProjectPortalQueries,
  isSamePortalOrgEpochContext,
  type PortalOrgEpochContext,
} from '../../lib/project-portal-admin.ts';
import { toast } from '../../lib/toast.ts';

export interface ProjectPortalDocumentRequestsPanelProps {
  projectId: string;
  portalLinkId: string;
  linkState: ProjectPortalLinkItem['state'];
  portalTasks: readonly ProjectPortalTaskItem[];
  slug?: string | undefined;
  canManageLink: boolean;
  isArchived?: boolean | undefined;
  initialData?: ProjectPortalDocRequestListResult | undefined;
  doApiFetch?: ((path: string, init?: RequestInit & { orgSlug?: string }) => Promise<Response>) | undefined;
  onDownloadBlob?: ((blob: Blob, filename: string) => void) | undefined;
}

interface DocRequestMutationContext extends PortalOrgEpochContext {
  selectionKey: string;
}

function docRequestStatusBadgeVariant(
  status: ProjectPortalDocRequestStatus,
): 'outline' | 'secondary' | 'success' | 'warning' {
  if (status === 'accepted') return 'success';
  if (status === 'reupload_requested') return 'warning';
  if (status === 'uploaded') return 'secondary';
  return 'outline';
}

export function ProjectPortalDocumentRequestsPanel({
  projectId,
  portalLinkId,
  linkState,
  portalTasks,
  slug,
  canManageLink,
  isArchived = false,
  initialData,
  doApiFetch,
  onDownloadBlob,
}: ProjectPortalDocumentRequestsPanelProps) {
  const t = useTranslations('projects.portal.docRequests');
  const tc = useTranslations('common');
  const locale = useLocale() as Locale;
  const f = useFormat();
  const queryClient = useQueryClient();

  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));
  const selectionKey = `${projectId}:${portalLinkId}`;
  const activeSelectionRef = useRef(selectionKey);
  activeSelectionRef.current = selectionKey;
  const mountedRef = useRef(true);
  const downloadingIdsRef = useRef<Set<string>>(new Set());

  const [newTitle, setNewTitle] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [newDueOn, setNewDueOn] = useState('');
  const [newPortalTaskId, setNewPortalTaskId] = useState('');

  const [reuploadFormId, setReuploadFormId] = useState<string | null>(null);
  const [reuploadNoteDrafts, setReuploadNoteDrafts] = useState<Record<string, string>>({});
  const [reuploadNoteErrors, setReuploadNoteErrors] = useState<Record<string, string>>({});

  const [deleteTarget, setDeleteTarget] = useState<ProjectPortalDocumentRequestItem | null>(null);
  const [downloadingIds, setDownloadingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [lastMutationError, setLastMutationError] = useState<unknown>(null);
  const [reviewingIds, setReviewingIds] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    downloadingIdsRef.current.clear();
    setNewTitle('');
    setNewDescription('');
    setNewDueOn('');
    setNewPortalTaskId('');
    setReuploadFormId(null);
    setReuploadNoteDrafts({});
    setReuploadNoteErrors({});
    setDeleteTarget(null);
    setDownloadingIds(new Set());
    setDownloadError(null);
    setLastMutationError(null);
    setReviewingIds(new Set());
  }, [selectionKey]);

  const listQuery = useQuery({
    ...orpc.projects.portal.docRequests.list.queryOptions({
      input: { projectId, portalLinkId },
    }),
    enabled: initialData === undefined && Boolean(projectId) && Boolean(portalLinkId),
  });

  const effectiveData = initialData ?? listQuery.data;
  const requests = useMemo(
    () => (Array.isArray(effectiveData?.requests) ? effectiveData.requests : []),
    [effectiveData],
  );
  const summary = useMemo(() => summarizePortalDocRequests(requests), [requests]);

  const canManage =
    Boolean(effectiveData ? effectiveData.canManage : canManageLink) &&
    canManageLink &&
    !isArchived;
  const canCreate = canManage && linkState === 'live';
  const atRequestLimit = requests.length >= PROJECT_PORTAL_DOC_REQUESTS_MAX;

  const portalTaskTitleById = useMemo(
    () =>
      new Map<string, string>(
        portalTasks.map((pt) => [pt.id, pt.clientTitle ?? pt.taskTitle ?? t('unknownDeliverable')]),
      ),
    [portalTasks, t],
  );

  const captureCtx = (): DocRequestMutationContext => ({
    ...capturePortalOrgEpochContext(queryClient),
    selectionKey,
  });

  const isContextCurrent = (ctx: DocRequestMutationContext | undefined): boolean => {
    if (!mountedRef.current) return false;
    if (!ctx) return true;
    return (
      isSamePortalOrgEpochContext(queryClient, ctx) &&
      activeSelectionRef.current === ctx.selectionKey
    );
  };

  const invalidateList = (ctx: DocRequestMutationContext | undefined) => {
    invalidateProjectPortalQueries(
      queryClient,
      [orpc.projects.portal.docRequests.list.queryOptions({ input: { projectId, portalLinkId } }).queryKey],
      ctx,
    );
  };

  const createMutation = useMutation(
    orpc.projects.portal.docRequests.create.mutationOptions({
      onMutate: () => {
        setLastMutationError(null);
        return captureCtx();
      },
      onSuccess: (_res, _vars, ctx) => {
        if (!isContextCurrent(ctx)) return;
        invalidateList(ctx);
        setNewTitle('');
        setNewDescription('');
        setNewDueOn('');
        setNewPortalTaskId('');
        toast(t('createdToast'), 'success');
      },
      onError: (err, _vars, ctx) => {
        if (!isContextCurrent(ctx)) return;
        setLastMutationError(err);
      },
    }),
  );

  const reviewMutation = useMutation(
    orpc.projects.portal.docRequests.review.mutationOptions({
      onMutate: () => {
        setLastMutationError(null);
        return captureCtx();
      },
      onSuccess: (_res, vars, ctx) => {
        if (!isContextCurrent(ctx)) return;
        invalidateList(ctx);
        if (vars.action === 'request_reupload') {
          setReuploadFormId((prev) => (prev === vars.requestId ? null : prev));
          setReuploadNoteDrafts((prev) => {
            if (!(vars.requestId in prev)) return prev;
            const next = { ...prev };
            delete next[vars.requestId];
            return next;
          });
          setReuploadNoteErrors((prev) => {
            if (!(vars.requestId in prev)) return prev;
            const next = { ...prev };
            delete next[vars.requestId];
            return next;
          });
          toast(t('reuploadRequestedToast'), 'success');
        } else {
          toast(t('acceptedToast'), 'success');
        }
      },
      onError: (err, _vars, ctx) => {
        if (!isContextCurrent(ctx)) return;
        setLastMutationError(err);
      },
      onSettled: (_data, _err, vars) => {
        if (!mountedRef.current) return;
        setReviewingIds((prev) => {
          if (!prev.has(vars.requestId)) return prev;
          const next = new Set(prev);
          next.delete(vars.requestId);
          return next;
        });
      },
    }),
  );

  const deleteMutation = useMutation(
    orpc.projects.portal.docRequests.delete.mutationOptions({
      onMutate: () => {
        setLastMutationError(null);
        return captureCtx();
      },
      onSuccess: (_res, vars, ctx) => {
        if (!isContextCurrent(ctx)) return;
        invalidateList(ctx);
        setDeleteTarget((prev) => (prev?.id === vars.requestId ? null : prev));
        if (reuploadFormId === vars.requestId) {
          setReuploadFormId(null);
        }
        toast(t('deletedToast'), 'success');
      },
      onError: (err, _vars, ctx) => {
        if (!isContextCurrent(ctx)) return;
        setLastMutationError(err);
      },
    }),
  );

  const handleCreateSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!canCreate || atRequestLimit || createMutation.isPending) return;
    const trimmedTitle = newTitle.trim();
    if (!trimmedTitle) return;
    const trimmedDesc = newDescription.trim();
    const trimmedDue = newDueOn.trim();
    createMutation.mutate({
      projectId,
      portalLinkId,
      title: trimmedTitle,
      description: trimmedDesc ? trimmedDesc : null,
      dueOn: trimmedDue ? trimmedDue : null,
      portalTaskId: newPortalTaskId ? newPortalTaskId : null,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleAccept = (item: ProjectPortalDocumentRequestItem) => {
    if (!canManage || item.status !== 'uploaded' || reviewingIds.has(item.id)) return;
    setReviewingIds((prev) => new Set(prev).add(item.id));
    reviewMutation.mutate({
      projectId,
      requestId: item.id,
      action: 'accept',
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleReuploadSubmit = (event: FormEvent, item: ProjectPortalDocumentRequestItem) => {
    event.preventDefault();
    if (!canManage || item.status !== 'uploaded' || reviewingIds.has(item.id)) return;
    const trimmedNote = (reuploadNoteDrafts[item.id] ?? '').trim();
    if (!trimmedNote) {
      setReuploadNoteErrors((prev) => ({ ...prev, [item.id]: t('reuploadNoteRequired') }));
      return;
    }
    setReuploadNoteErrors((prev) => {
      if (!(item.id in prev)) return prev;
      const next = { ...prev };
      delete next[item.id];
      return next;
    });
    setReviewingIds((prev) => new Set(prev).add(item.id));
    reviewMutation.mutate({
      projectId,
      requestId: item.id,
      action: 'request_reupload',
      reuploadNote: trimmedNote,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleDownload = async (item: ProjectPortalDocumentRequestItem) => {
    if (!item.hasFile || !item.filename || downloadingIdsRef.current.has(item.id)) return;
    const dlCtx = captureCtx();
    downloadingIdsRef.current.add(item.id);
    setDownloadingIds((prev) => new Set(prev).add(item.id));
    setDownloadError(null);
    try {
      await downloadPortalDocumentRequest({
        requestId: item.id,
        filename: item.filename,
        orgSlug: slug,
        doApiFetch,
        onDownloadBlob,
        shouldSave: () => isContextCurrent(dlCtx),
      });
    } catch (err) {
      if (isContextCurrent(dlCtx)) {
        setDownloadError(errorMessage(err));
      }
    } finally {
      downloadingIdsRef.current.delete(item.id);
      if (mountedRef.current) {
        setDownloadingIds((prev) => {
          if (!prev.has(item.id)) return prev;
          const next = new Set(prev);
          next.delete(item.id);
          return next;
        });
      }
    }
  };

  const mutationError = lastMutationError;
  const isInitialLoading = initialData === undefined && listQuery.isPending;

  return (
    <Card data-testid="portal-doc-requests-card">
      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="space-y-0.5">
            <CardTitle className="text-sm">{t('cardTitle')}</CardTitle>
            <CardDescription className="text-xs">{t('cardHint')}</CardDescription>
          </div>
          <div
            className="flex flex-wrap items-center gap-1.5"
            data-testid="portal-doc-requests-admin-summary"
          >
            <Badge variant="outline" className="tabular-nums">
              {t('counts.requested', { count: summary.requested })}
            </Badge>
            <Badge variant="secondary" className="tabular-nums">
              {t('counts.uploaded', { count: summary.uploaded })}
            </Badge>
            <Badge variant="warning" className="tabular-nums">
              {t('counts.reuploadRequested', { count: summary.reuploadRequested })}
            </Badge>
            <Badge variant="success" className="tabular-nums">
              {t('counts.accepted', { count: summary.accepted })}
            </Badge>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {initialData === undefined && Boolean(listQuery.error) && (
          <div data-testid="portal-doc-requests-load-error">
            <ErrorText>{errorMessage(listQuery.error)}</ErrorText>
          </div>
        )}
        {Boolean(mutationError) && (
          <div data-testid="portal-doc-requests-mutation-error">
            <ErrorText>{errorMessage(mutationError)}</ErrorText>
          </div>
        )}
        {downloadError && (
          <div data-testid="portal-doc-requests-download-error">
            <ErrorText>{downloadError}</ErrorText>
          </div>
        )}

        {canCreate && (
          <form
            onSubmit={handleCreateSubmit}
            className="space-y-3 rounded-lg border border-border bg-muted/25 p-3"
            data-testid="portal-doc-request-create-form"
          >
            <div className="space-y-1.5">
              <Label htmlFor={`portal-doc-req-title-${portalLinkId}`}>{t('titleLabel')}</Label>
              <Input
                id={`portal-doc-req-title-${portalLinkId}`}
                data-testid="portal-doc-request-title-input"
                required
                maxLength={PROJECT_PORTAL_DOC_REQUEST_TITLE_MAX}
                value={newTitle}
                placeholder={t('titlePlaceholder')}
                disabled={createMutation.isPending || atRequestLimit}
                onChange={(e) => setNewTitle(e.target.value)}
                className="min-h-11"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`portal-doc-req-desc-${portalLinkId}`}>{t('descriptionLabel')}</Label>
              <Textarea
                id={`portal-doc-req-desc-${portalLinkId}`}
                data-testid="portal-doc-request-description-input"
                rows={2}
                maxLength={PROJECT_PORTAL_DOC_REQUEST_DESCRIPTION_MAX}
                value={newDescription}
                placeholder={t('descriptionPlaceholder')}
                disabled={createMutation.isPending || atRequestLimit}
                onChange={(e) => setNewDescription(e.target.value)}
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={`portal-doc-req-due-${portalLinkId}`}>{t('dueOnLabel')}</Label>
                <Input
                  id={`portal-doc-req-due-${portalLinkId}`}
                  data-testid="portal-doc-request-due-input"
                  type="date"
                  value={newDueOn}
                  disabled={createMutation.isPending || atRequestLimit}
                  onChange={(e) => setNewDueOn(e.target.value)}
                  className="min-h-11"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`portal-doc-req-task-${portalLinkId}`}>{t('linkedTaskLabel')}</Label>
                <NativeSelect
                  id={`portal-doc-req-task-${portalLinkId}`}
                  data-testid="portal-doc-request-task-select"
                  value={newPortalTaskId}
                  disabled={createMutation.isPending || atRequestLimit}
                  onChange={(e) => setNewPortalTaskId(e.target.value)}
                  className="w-full [&>select]:min-h-11"
                >
                  <NativeSelectOption value="">{t('linkedTaskNone')}</NativeSelectOption>
                  {portalTasks.map((pt) => (
                    <NativeSelectOption key={pt.id} value={pt.id}>
                      {pt.clientTitle ?? pt.taskTitle ?? t('unknownDeliverable')}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>

            {atRequestLimit && (
              <p className="text-xs text-muted-foreground" data-testid="portal-doc-request-limit-hint">
                {t('limitReachedHint', { max: PROJECT_PORTAL_DOC_REQUESTS_MAX })}
              </p>
            )}

            <Button
              type="submit"
              className="min-h-11"
              data-testid="portal-doc-request-create-btn"
              loading={createMutation.isPending}
              disabled={!newTitle.trim() || createMutation.isPending || atRequestLimit}
            >
              <ProjectIcon name="plus" className="mr-1.5 size-4" />
              <span>{t('createBtn')}</span>
            </Button>
          </form>
        )}

        {!canManage && (
          <p className="text-xs text-muted-foreground" data-testid="portal-doc-requests-readonly-hint">
            {t('readOnlyHint')}
          </p>
        )}

        {isInitialLoading ? (
          <ListSkeleton rows={2} />
        ) : requests.length === 0 ? (
          <p
            className="py-4 text-center text-sm text-muted-foreground"
            data-testid="portal-doc-requests-empty"
          >
            {t('empty')}
          </p>
        ) : (
          <div className="space-y-2.5" data-testid="portal-doc-requests-list-admin">
            {requests.map((req) => {
              const linkedTitle = req.portalTaskId
                ? portalTaskTitleById.get(req.portalTaskId)
                : undefined;
              const isReuploadOpen = reuploadFormId === req.id;
              const noteDraft = reuploadNoteDrafts[req.id] ?? '';
              const noteError = reuploadNoteErrors[req.id] ?? null;
              const isReviewing = reviewingIds.has(req.id);
              const isDownloading = downloadingIds.has(req.id);

              return (
                <div
                  key={req.id}
                  data-testid={`portal-doc-request-row-${req.id}`}
                  className="space-y-2.5 rounded-lg border border-border bg-card p-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="break-words text-sm font-medium text-foreground">
                          {req.title}
                        </span>
                        <Badge
                          variant={docRequestStatusBadgeVariant(req.status)}
                          data-testid={`portal-doc-request-row-status-${req.id}`}
                        >
                          {t(`status.${req.status}`)}
                        </Badge>
                        {req.hasFile && (
                          <Badge
                            variant="warning"
                            data-testid={`portal-doc-request-tainted-${req.id}`}
                          >
                            {t('taintedUploadBadge')}
                          </Badge>
                        )}
                      </div>

                      {(linkedTitle || req.dueOn) && (
                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          {linkedTitle && <span>{t('linkedTaskMeta', { title: linkedTitle })}</span>}
                          {req.dueOn && (
                            <span className="tabular-nums">
                              {t('dueMeta', { date: f.date(req.dueOn) })}
                            </span>
                          )}
                        </div>
                      )}

                      {req.description && (
                        <p className="break-words whitespace-pre-line text-xs text-muted-foreground">
                          {req.description}
                        </p>
                      )}
                    </div>
                  </div>

                  {req.hasFile && req.filename && (
                    <div
                      data-testid={`portal-doc-request-file-box-${req.id}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/35 px-3 py-2 text-xs"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <ProjectIcon name="file" className="size-4 shrink-0 text-muted-foreground" />
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-medium text-foreground">{req.filename}</p>
                          <p className="truncate text-muted-foreground tabular-nums">
                            {req.sizeBytes !== null ? formatFileSize(req.sizeBytes, locale) : ''}
                            {req.sizeBytes !== null && req.uploadedAt ? ' · ' : ''}
                            {req.uploadedAt
                              ? t('uploadedMeta', {
                                  uploader: req.uploaderName ?? t('unknownUploader'),
                                  date: formatDay(req.uploadedAt),
                                })
                              : ''}
                          </p>
                        </div>
                      </div>

                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11 shrink-0"
                        loading={isDownloading}
                        disabled={isDownloading}
                        aria-label={t('downloadBtnAria', { filename: req.filename })}
                        data-testid={`portal-doc-request-download-${req.id}`}
                        onClick={() => void handleDownload(req)}
                      >
                        <ProjectIcon name="download" className="mr-1.5 size-4" />
                        <span>{t('downloadBtn')}</span>
                      </Button>
                    </div>
                  )}

                  {req.reuploadNote && (
                    <div
                      data-testid={`portal-doc-request-note-${req.id}`}
                      className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
                    >
                      <span className="font-medium">{t('reuploadNotePrefix')} </span>
                      <span className="break-words whitespace-pre-line">{req.reuploadNote}</span>
                    </div>
                  )}

                  {req.reviewedAt && (
                    <p className="text-xs text-muted-foreground">
                      {t('reviewedMeta', {
                        reviewer: req.reviewedByName ?? t('unknownReviewer'),
                        date: formatDay(req.reviewedAt),
                      })}
                    </p>
                  )}

                  {canManage && (
                    <div
                      className="flex flex-wrap items-center gap-2 pt-0.5"
                      data-testid={`portal-doc-request-actions-${req.id}`}
                    >
                      {req.status === 'uploaded' && (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            className="min-h-11"
                            loading={isReviewing}
                            disabled={isReviewing}
                            data-testid={`portal-doc-request-accept-${req.id}`}
                            onClick={() => handleAccept(req)}
                          >
                            <ProjectIcon name="check" className="mr-1.5 size-4" />
                            <span>{t('acceptBtn')}</span>
                          </Button>

                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11"
                            disabled={isReviewing}
                            aria-expanded={isReuploadOpen}
                            data-testid={`portal-doc-request-reupload-toggle-${req.id}`}
                            onClick={() =>
                              setReuploadFormId((prev) => (prev === req.id ? null : req.id))
                            }
                          >
                            <ProjectIcon name="repeat" className="mr-1.5 size-4" />
                            <span>{t('requestReuploadBtn')}</span>
                          </Button>
                        </>
                      )}

                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="min-h-11 text-destructive"
                        disabled={deleteMutation.isPending}
                        data-testid={`portal-doc-request-delete-${req.id}`}
                        onClick={() => setDeleteTarget(req)}
                      >
                        <ProjectIcon name="trash" className="mr-1.5 size-4" />
                        <span>{t('deleteBtn')}</span>
                      </Button>
                    </div>
                  )}

                  {canManage && req.status === 'uploaded' && isReuploadOpen && (
                    <form
                      onSubmit={(e) => handleReuploadSubmit(e, req)}
                      className="space-y-2 rounded-md border border-border bg-muted/25 p-3"
                      data-testid={`portal-doc-request-reupload-form-${req.id}`}
                    >
                      <div className="space-y-1">
                        <Label htmlFor={`portal-doc-req-reupload-note-${req.id}`}>
                          {t('reuploadNoteLabel')}
                        </Label>
                        <Textarea
                          id={`portal-doc-req-reupload-note-${req.id}`}
                          data-testid={`portal-doc-request-reupload-input-${req.id}`}
                          rows={2}
                          maxLength={PROJECT_PORTAL_DOC_REQUEST_REUPLOAD_NOTE_MAX}
                          value={noteDraft}
                          placeholder={t('reuploadNotePlaceholder')}
                          aria-invalid={noteError ? 'true' : undefined}
                          aria-describedby={
                            noteError ? `portal-doc-req-reupload-err-${req.id}` : undefined
                          }
                          onChange={(e) => {
                            const val = e.target.value;
                            setReuploadNoteDrafts((prev) => ({ ...prev, [req.id]: val }));
                            if (noteError && val.trim()) {
                              setReuploadNoteErrors((prev) => {
                                const next = { ...prev };
                                delete next[req.id];
                                return next;
                              });
                            }
                          }}
                        />
                        {noteError && (
                          <div data-testid={`portal-doc-request-reupload-error-${req.id}`}>
                            <ErrorText id={`portal-doc-req-reupload-err-${req.id}`}>
                              {noteError}
                            </ErrorText>
                          </div>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="submit"
                          size="sm"
                          className="min-h-11"
                          loading={isReviewing}
                          disabled={isReviewing}
                          data-testid={`portal-doc-request-reupload-submit-${req.id}`}
                        >
                          {t('reuploadConfirmBtn')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="min-h-11"
                          onClick={() => setReuploadFormId(null)}
                        >
                          {tc('cancel')}
                        </Button>
                      </div>
                    </form>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </CardContent>

      {deleteTarget && (
        <ConfirmDialog
          open={Boolean(deleteTarget)}
          onOpenChange={(open) => {
            if (!open) setDeleteTarget(null);
          }}
          title={t('deleteConfirmTitle')}
          description={t('deleteConfirmDescription', { title: deleteTarget.title })}
          confirm={t('deleteConfirmBtn')}
          destructive
          onConfirm={() => {
            const target = deleteTarget;
            if (!target) return;
            deleteMutation.mutate({
              projectId,
              requestId: target.id,
              idempotencyKey: crypto.randomUUID(),
            });
          }}
        />
      )}
    </Card>
  );
}
