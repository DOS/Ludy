// SPDX-License-Identifier: AGPL-3.0-only
// Isolated task attachments panel and connected uploader/list (#6340, ADR-0064).
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROJECT_TASK_ATTACHMENTS_MAX,
  PROJECT_TASK_ATTACHMENT_MAX_BYTES,
  type ProjectTaskAttachment,
} from '@ludy/kernel-contract';
import { useCallback, useId, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import type { Locale } from '../i18n/locale.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  extractClipboardFiles,
  fetchProjectTaskAttachmentBlob,
  triggerBlobDownload,
  uploadProjectTaskAttachment,
} from '../lib/attachments.ts';
import { ClientError } from '../lib/errors.ts';
import { formatFileSize } from '../lib/format.ts';
import { toast } from '../lib/toast.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { ErrorText } from './ui.tsx';

export function validateProjectTaskAttachmentFile(file: File): ClientError | null {
  if (file.size === 0) {
    return new ClientError('projects.softwareMeta.attachments.emptyFile', (t) =>
      t('projects.softwareMeta.attachments.emptyFile'),
    );
  }
  if (file.size > PROJECT_TASK_ATTACHMENT_MAX_BYTES) {
    return new ClientError('projects.softwareMeta.attachments.fileTooLarge', (t) =>
      t('projects.softwareMeta.attachments.fileTooLarge', { name: file.name || 'dinh-kem' }),
    );
  }
  return null;
}

export function ProjectTaskAttachmentsPanel({
  attachments,
  canWrite,
  canUploadTarget = true,
  loading = false,
  uploadingName = null,
  downloadingId = null,
  togglingPortalId = null,
  deleting = false,
  error = null,
  onUploadFiles,
  onDownload,
  onTogglePortalCurated,
  onDelete,
}: {
  attachments: readonly ProjectTaskAttachment[];
  canWrite: boolean;
  canUploadTarget?: boolean;
  loading?: boolean;
  uploadingName?: string | null;
  downloadingId?: string | null;
  togglingPortalId?: string | null;
  deleting?: boolean;
  error?: unknown;
  onUploadFiles: (files: readonly File[], source: 'picker' | 'paste') => void;
  onDownload: (att: ProjectTaskAttachment) => void;
  onTogglePortalCurated?: ((att: ProjectTaskAttachment, next: boolean) => void) | undefined;
  onDelete: (attachmentId: string) => void;
}) {
  const t = useTranslations('projects');
  const locale = useLocale() as Locale;
  const inputId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragActive, setDragActive] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<ProjectTaskAttachment | null>(null);

  const atLimit = attachments.length >= PROJECT_TASK_ATTACHMENTS_MAX;
  const uploadEnabled = canWrite && canUploadTarget && !atLimit;

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    if (!uploadEnabled) return;
    const dropped = Array.from(event.dataTransfer?.files ?? []);
    if (dropped.length > 0) {
      onUploadFiles(dropped, 'picker');
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (!uploadEnabled) return;
    const pasted = extractClipboardFiles(event.clipboardData);
    if (pasted.length === 0) return;
    event.preventDefault();
    onUploadFiles(pasted, 'paste');
  };

  if (!canWrite && !loading && attachments.length === 0) return null;

  return (
    <>
      <section
        aria-label={t('softwareMeta.attachments.heading')}
        className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
        data-testid="project-task-attachments-section"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <ProjectIcon name="paperclip" className="size-4 text-muted-foreground" />
            <span>
              {t('softwareMeta.attachments.heading')}
              {attachments.length > 0 ? ` (${attachments.length})` : ''}
            </span>
          </h3>
          {canWrite && (
            <>
              <input
                id={inputId}
                ref={fileInputRef}
                type="file"
                multiple
                className="sr-only"
                aria-label={t('softwareMeta.attachments.attachButton')}
                data-testid="project-attachment-file-input"
                onChange={(e) => {
                  const selected = Array.from(e.target.files ?? []);
                  e.currentTarget.value = '';
                  if (selected.length > 0) onUploadFiles(selected, 'picker');
                }}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!uploadEnabled || uploadingName !== null}
                onClick={() => fileInputRef.current?.click()}
                data-testid="project-attachment-upload-button"
                className="min-h-11 md:min-h-8"
              >
                <ProjectIcon name="upload" />
                <span>{t('softwareMeta.attachments.attachButton')}</span>
              </Button>
            </>
          )}
        </div>

        {canWrite &&
          (atLimit ? (
            <p className="text-xs text-muted-foreground">{t('softwareMeta.attachments.capHint')}</p>
          ) : (
            <div
              tabIndex={0}
              onPaste={handlePaste}
              onDragEnter={(e) => {
                e.preventDefault();
                setDragActive(true);
              }}
              onDragOver={(e) => {
                e.preventDefault();
                if (!dragActive) setDragActive(true);
              }}
              onDragLeave={(e) => {
                if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                setDragActive(false);
              }}
              onDrop={handleDrop}
              data-testid="project-attachment-dropzone"
              className={`rounded-md border border-dashed px-3 py-2 text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none ${
                dragActive ? 'border-primary bg-muted text-foreground' : 'border-border bg-card/50 text-muted-foreground'
              }`}
            >
              {uploadingName ? (
                <span className="inline-flex items-center gap-2 text-foreground" role="status">
                  <span className="size-2 animate-pulse rounded-full bg-primary" aria-hidden="true" />
                  {t('softwareMeta.attachments.uploading', { name: uploadingName })}
                </span>
              ) : dragActive ? (
                t('softwareMeta.attachments.dropActive')
              ) : (
                t('softwareMeta.attachments.dropHint')
              )}
            </div>
          ))}

        {error !== null && <ErrorText>{errorMessage(error)}</ErrorText>}

        {loading ? (
          <p className="text-xs text-muted-foreground">...</p>
        ) : attachments.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('softwareMeta.attachments.empty')}</p>
        ) : (
          <ul className="divide-y divide-border overflow-hidden rounded-md border border-border bg-card" data-testid="project-attachment-list">
            {attachments.map((att) => (
              <li
                key={att.id}
                data-testid={`project-attachment-row-${att.id}`}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <ProjectIcon name="file" className="size-4 shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="truncate text-sm font-medium text-foreground" data-testid="project-attachment-filename">
                        {att.filename}
                      </p>
                      {att.portalCurated && (
                        <Badge
                          variant="secondary"
                          className="h-5 px-1.5 text-xs"
                          data-testid={`project-attachment-portal-badge-${att.id}`}
                        >
                          {t('softwareMeta.attachments.portalSharedBadge')}
                        </Badge>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {formatFileSize(att.sizeBytes, locale)} · {att.contentType}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  {canWrite && onTogglePortalCurated && (
                    <Button
                      type="button"
                      size="sm"
                      variant={att.portalCurated ? 'secondary' : 'outline'}
                      aria-pressed={Boolean(att.portalCurated)}
                      aria-label={`${t('softwareMeta.attachments.portalCuratedToggle')}: ${att.filename}`}
                      disabled={togglingPortalId === att.id}
                      onClick={() => onTogglePortalCurated(att, !att.portalCurated)}
                      data-testid={`project-attachment-portal-toggle-${att.id}`}
                      className="min-h-11 md:min-h-8"
                    >
                      <span>
                        {att.portalCurated
                          ? t('softwareMeta.attachments.portalCuratedOn')
                          : t('softwareMeta.attachments.portalCuratedOff')}
                      </span>
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    aria-label={`${t('softwareMeta.attachments.download')}: ${att.filename}`}
                    loading={downloadingId === att.id}
                    disabled={downloadingId === att.id}
                    onClick={() => onDownload(att)}
                    data-testid={`project-attachment-download-${att.id}`}
                    className="min-h-11 md:min-h-8"
                  >
                    <ProjectIcon name="download" />
                    <span className="sr-only sm:not-sr-only">{t('softwareMeta.attachments.download')}</span>
                  </Button>
                  {canWrite && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      aria-label={`${t('softwareMeta.attachments.delete')}: ${att.filename}`}
                      disabled={deleting}
                      onClick={() => setConfirmDelete(att)}
                      data-testid={`project-attachment-delete-${att.id}`}
                      className="min-h-11 text-destructive hover:text-destructive md:min-h-8"
                    >
                      <ProjectIcon name="trash" />
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {confirmDelete && (
        <ConfirmDialog
          open
          onOpenChange={(next) => {
            if (!next) setConfirmDelete(null);
          }}
          destructive
          title={t('softwareMeta.attachments.deleteConfirmTitle', { name: confirmDelete.filename })}
          description={t('softwareMeta.attachments.deleteConfirmDesc')}
          confirm={t('softwareMeta.attachments.delete')}
          onConfirm={() => {
            onDelete(confirmDelete.id);
            setConfirmDelete(null);
          }}
        />
      )}
    </>
  );
}

export function ProjectTaskAttachmentsSection({
  slug,
  projectId,
  taskId,
  projectTaskId,
  canWrite,
  onChanged,
}: {
  slug: string;
  projectId: string;
  taskId: string;
  projectTaskId?: string | undefined;
  canWrite: boolean;
  onChanged?: () => void;
}) {
  const t = useTranslations('projects');
  const [uploadingName, setUploadingName] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [togglingPortalId, setTogglingPortalId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);

  const listQuery = useQuery({
    ...orpc.projects.task.attachmentsList.queryOptions({ input: { projectId, taskId } }),
    retry: false,
  });

  const resolvedProjectTaskId = projectTaskId ?? listQuery.data?.projectTaskId;

  const invalidate = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.tasks.key() });
    onChanged?.();
  }, [onChanged]);

  const deleteMutation = useMutation(
    orpc.projects.task.attachmentsDelete.mutationOptions({
      onSuccess: () => {
        setActionError(null);
        toast(t('softwareMeta.attachments.deletedToast'), 'success');
        invalidate();
      },
      onError: (err) => setActionError(err),
    }),
  );

  const togglePortalMutation = useMutation(
    orpc.projects.task.attachmentsSetPortalCurated.mutationOptions({
      onSuccess: (res) => {
        setActionError(null);
        setTogglingPortalId(null);
        toast(
          res.attachment.portalCurated
            ? t('softwareMeta.attachments.portalCuratedEnabledToast')
            : t('softwareMeta.attachments.portalCuratedDisabledToast'),
          'success',
        );
        invalidate();
      },
      onError: (err) => {
        setTogglingPortalId(null);
        setActionError(err);
      },
    }),
  );

  const handleUploadFiles = useCallback(
    async (files: readonly File[], source: 'picker' | 'paste') => {
      if (!canWrite || !resolvedProjectTaskId || files.length === 0) return;
      setActionError(null);
      for (const file of files) {
        const invalid = validateProjectTaskAttachmentFile(file);
        if (invalid) {
          setActionError(invalid);
          return;
        }
      }
      for (const file of files) {
        setUploadingName(file.name || 'dinh-kem');
        try {
          await uploadProjectTaskAttachment(projectId, resolvedProjectTaskId, file, slug);
          invalidate();
        } catch (err) {
          setActionError(err);
          setUploadingName(null);
          return;
        }
      }
      setUploadingName(null);
      toast(
        source === 'paste' ? t('softwareMeta.attachments.pastedToast') : t('softwareMeta.attachments.uploadedToast'),
        'success',
      );
    },
    [canWrite, invalidate, projectId, resolvedProjectTaskId, slug, t],
  );

  const handleDownload = useCallback(
    async (att: ProjectTaskAttachment) => {
      setActionError(null);
      setDownloadingId(att.id);
      try {
        const blob = await fetchProjectTaskAttachmentBlob(att.id, slug);
        triggerBlobDownload(blob, att.filename);
      } catch (err) {
        setActionError(err);
      } finally {
        setDownloadingId(null);
      }
    },
    [slug],
  );

  return (
    <ProjectTaskAttachmentsPanel
      attachments={listQuery.data?.attachments ?? []}
      canWrite={canWrite}
      canUploadTarget={Boolean(resolvedProjectTaskId)}
      loading={listQuery.isPending}
      uploadingName={uploadingName}
      downloadingId={downloadingId}
      togglingPortalId={togglingPortalId}
      deleting={deleteMutation.isPending}
      error={actionError ?? listQuery.error ?? deleteMutation.error ?? togglePortalMutation.error}
      onUploadFiles={(files, source) => void handleUploadFiles(files, source)}
      onDownload={(att) => void handleDownload(att)}
      onTogglePortalCurated={(att, next) => {
        setActionError(null);
        setTogglingPortalId(att.id);
        togglePortalMutation.mutate({
          projectId,
          attachmentId: att.id,
          portalCurated: next,
          idempotencyKey: crypto.randomUUID(),
        });
      }}
      onDelete={(attachmentId) => {
        setActionError(null);
        deleteMutation.mutate({
          projectId,
          attachmentId,
          idempotencyKey: crypto.randomUUID(),
        });
      }}
    />
  );
}
