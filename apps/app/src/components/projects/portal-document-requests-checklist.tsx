// SPDX-License-Identifier: AGPL-3.0-only
// Public Client Portal Document Requests checklist UI (Wave 32B Slice 2, #10330).
// Supports drag-and-drop and file-picker uploads with client-side pre-validation matching S1,
// header-only portal token transport, and strict metadata-only rendering (never renders uploaded content inline).
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  PROJECT_PORTAL_DOC_REQUEST_UPLOADER_NAME_MAX,
  vietnamToday,
  type ProjectPortalDocRequestStatus,
  type ProjectPortalPublicDocumentRequest,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { ErrorText } from '../ui.tsx';
import type { Locale } from '../../i18n/locale.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { formatFileSize } from '../../lib/format.ts';
import { publicErrorMessage } from '../../lib/public-errors.ts';
import {
  PORTAL_DOC_REQUEST_ACCEPT_ATTR,
  summarizePortalDocRequests,
  uploadPortalDocumentRequest,
  validatePortalDocRequestFile,
} from '../../lib/project-portal.ts';

export interface PortalDocumentRequestsChecklistProps {
  requests: readonly ProjectPortalPublicDocumentRequest[];
  token: string;
  showDueDate?: boolean | undefined;
  taskTitleById?: ReadonlyMap<string, string> | undefined;
  defaultUploaderName?: string | undefined;
  onUploaderNameChange?: ((name: string) => void) | undefined;
  onUploaded?: ((updated: ProjectPortalPublicDocumentRequest) => void) | undefined;
  onOtpRequired?: (() => void) | undefined;
  onInvalidLink?: (() => void) | undefined;
  onRefresh?: (() => void) | undefined;
  doFetch?: typeof fetch | undefined;
}

function docRequestStatusBadgeVariant(
  status: ProjectPortalDocRequestStatus,
): 'outline' | 'secondary' | 'success' | 'warning' {
  if (status === 'accepted') return 'success';
  if (status === 'reupload_requested') return 'warning';
  if (status === 'uploaded') return 'secondary';
  return 'outline';
}

export function PortalDocumentRequestsChecklist({
  requests,
  token,
  showDueDate = true,
  taskTitleById,
  defaultUploaderName = '',
  onUploaderNameChange,
  onUploaded,
  onOtpRequired,
  onInvalidLink,
  onRefresh,
  doFetch,
}: PortalDocumentRequestsChecklistProps) {
  const t = useTranslations('portal.docRequests');
  const locale = useLocale() as Locale;
  const f = useFormat();

  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));
  const summary = useMemo(() => summarizePortalDocRequests(requests), [requests]);

  const activeTokenRef = useRef(token);
  activeTokenRef.current = token;
  const mountedRef = useRef(true);
  const inFlightIdsRef = useRef<Set<string>>(new Set());
  const fileInputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  const [uploaderName, setUploaderName] = useState(defaultUploaderName);
  const [uploadingIds, setUploadingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [dragActiveId, setDragActiveId] = useState<string | null>(null);
  const [errorsById, setErrorsById] = useState<Record<string, string>>({});
  const [successById, setSuccessById] = useState<Record<string, string>>({});

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setUploaderName(defaultUploaderName);
  }, [defaultUploaderName]);

  useEffect(() => {
    inFlightIdsRef.current.clear();
    setUploadingIds(new Set());
    setDragActiveId(null);
    setErrorsById({});
    setSuccessById({});
  }, [token]);

  if (requests.length === 0) return null;

  const setItemError = (requestId: string, message: string | null) => {
    setErrorsById((prev) => {
      if (message === null) {
        if (!(requestId in prev)) return prev;
        const next = { ...prev };
        delete next[requestId];
        return next;
      }
      return { ...prev, [requestId]: message };
    });
  };

  const setItemSuccess = (requestId: string, message: string | null) => {
    setSuccessById((prev) => {
      if (message === null) {
        if (!(requestId in prev)) return prev;
        const next = { ...prev };
        delete next[requestId];
        return next;
      }
      return { ...prev, [requestId]: message };
    });
  };

  const handleFileSelected = async (item: ProjectPortalPublicDocumentRequest, file: File | undefined) => {
    if (!file) return;
    if (item.status !== 'requested' && item.status !== 'reupload_requested') return;
    if (inFlightIdsRef.current.has(item.id)) return;

    setItemError(item.id, null);
    setItemSuccess(item.id, null);

    const checked = validatePortalDocRequestFile(file);
    if (!checked.ok) {
      if (checked.reason === 'empty') {
        setItemError(item.id, t('errors.emptyFile'));
      } else if (checked.reason === 'tooLarge') {
        setItemError(item.id, t('errors.tooLarge'));
      } else if (checked.reason === 'blockedExtension') {
        setItemError(item.id, t('errors.blockedExtension'));
      } else {
        setItemError(item.id, t('errors.unsupportedType'));
      }
      return;
    }

    const requestToken = token;
    if (!requestToken.trim()) {
      setItemError(item.id, t('errors.invalidLink'));
      return;
    }

    inFlightIdsRef.current.add(item.id);
    setUploadingIds((prev) => new Set(prev).add(item.id));
    try {
      const res = await uploadPortalDocumentRequest(
        {
          token: requestToken,
          requestId: item.id,
          file,
          uploaderName: uploaderName.trim() || undefined,
        },
        doFetch,
      );
      if (!mountedRef.current || activeTokenRef.current !== requestToken) return;

      if (res.kind === 'ok') {
        setItemSuccess(
          item.id,
          t('uploadSuccess', { filename: res.documentRequest.filename ?? file.name }),
        );
        onUploaded?.(res.documentRequest);
      } else if (res.kind === 'otpRequired') {
        setItemError(item.id, t('errors.otpRequired'));
        onOtpRequired?.();
      } else if (res.kind === 'invalidLink') {
        setItemError(item.id, t('errors.invalidLink'));
        onInvalidLink?.();
      } else if (res.kind === 'rateLimited') {
        setItemError(item.id, t('errors.rateLimited'));
      } else if (res.kind === 'tooLarge') {
        setItemError(item.id, t('errors.tooLarge'));
      } else if (res.kind === 'unsupportedType') {
        setItemError(item.id, t('errors.unsupportedType'));
      } else if (res.kind === 'conflict') {
        setItemError(
          item.id,
          res.code === 'DOC_REQUEST_ALREADY_ACCEPTED'
            ? t('errors.alreadyAccepted')
            : t('errors.alreadyUploaded'),
        );
        onRefresh?.();
      } else {
        setItemError(
          item.id,
          publicErrorMessage(res.code ? { code: res.code } : null, t('errors.uploadFailed')),
        );
      }
    } catch (err) {
      if (!mountedRef.current || activeTokenRef.current !== requestToken) return;
      setItemError(item.id, publicErrorMessage(err, t('errors.uploadFailed')));
    } finally {
      if (activeTokenRef.current === requestToken) {
        inFlightIdsRef.current.delete(item.id);
      }
      if (mountedRef.current && activeTokenRef.current === requestToken) {
        setUploadingIds((prev) => {
          if (!prev.has(item.id)) return prev;
          const next = new Set(prev);
          next.delete(item.id);
          return next;
        });
      }
    }
  };

  const handleInputChange = (
    item: ProjectPortalPublicDocumentRequest,
    event: ChangeEvent<HTMLInputElement>,
  ) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    void handleFileSelected(item, file);
  };

  const handleDragOver = (itemId: string, event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (dragActiveId !== itemId) {
      setDragActiveId(itemId);
    }
  };

  const handleDragLeave = (itemId: string, event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    const related = event.relatedTarget;
    if (
      related &&
      typeof event.currentTarget?.contains === 'function' &&
      event.currentTarget.contains(related as Node)
    ) {
      return;
    }
    if (dragActiveId === itemId) {
      setDragActiveId(null);
    }
  };

  const handleDrop = (
    item: ProjectPortalPublicDocumentRequest,
    event: DragEvent<HTMLDivElement>,
  ) => {
    event.preventDefault();
    setDragActiveId(null);
    const file = event.dataTransfer?.files?.[0];
    void handleFileSelected(item, file);
  };

  return (
    <section
      className="space-y-3"
      aria-labelledby="portal-doc-requests-heading"
      data-testid="portal-doc-requests-section"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <h2
            id="portal-doc-requests-heading"
            className="text-sm font-semibold text-foreground"
          >
            {t('heading')}
          </h2>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        <div
          className="flex flex-wrap items-center gap-1.5"
          data-testid="portal-doc-requests-summary"
        >
          <Badge variant="outline" className="tabular-nums">
            {t('summary.total', { count: summary.total })}
          </Badge>
          {summary.pendingClient > 0 && (
            <Badge variant="warning" className="tabular-nums">
              {t('summary.pendingClient', { count: summary.pendingClient })}
            </Badge>
          )}
          {summary.uploaded > 0 && (
            <Badge variant="secondary" className="tabular-nums">
              {t('summary.uploaded', { count: summary.uploaded })}
            </Badge>
          )}
          {summary.accepted > 0 && (
            <Badge variant="success" className="tabular-nums">
              {t('summary.accepted', { count: summary.accepted })}
            </Badge>
          )}
        </div>
      </div>

      {summary.pendingClient > 0 && (
        <div className="rounded-lg border border-border bg-card p-3">
          <div className="space-y-1.5">
            <Label htmlFor="portal-doc-request-uploader-name">{t('uploaderNameLabel')}</Label>
            <Input
              id="portal-doc-request-uploader-name"
              data-testid="portal-doc-request-uploader-name"
              maxLength={PROJECT_PORTAL_DOC_REQUEST_UPLOADER_NAME_MAX}
              value={uploaderName}
              placeholder={t('uploaderNamePlaceholder')}
              onChange={(e) => {
                setUploaderName(e.target.value);
                onUploaderNameChange?.(e.target.value);
              }}
              className="min-h-11"
            />
          </div>
        </div>
      )}

      <ul className="space-y-3" data-testid="portal-doc-requests-list">
        {requests.map((item) => {
          const canUpload = item.status === 'requested' || item.status === 'reupload_requested';
          const isUploading = uploadingIds.has(item.id);
          const isDragActive = dragActiveId === item.id;
          const itemError = errorsById[item.id] ?? null;
          const itemSuccess = successById[item.id] ?? null;
          const linkedTaskTitle = item.portalTaskId ? taskTitleById?.get(item.portalTaskId) : undefined;
          const errorId = `portal-doc-request-error-${item.id}`;
          const hintId = `portal-doc-request-hint-${item.id}`;
          const inputId = `portal-doc-request-file-${item.id}`;

          return (
            <li key={item.id} data-testid={`portal-doc-request-item-${item.id}`}>
              <Card>
                <CardContent className="space-y-3 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="break-words text-sm font-medium text-foreground">
                          {item.title}
                        </h3>
                        <Badge
                          variant={docRequestStatusBadgeVariant(item.status)}
                          data-testid={`portal-doc-request-status-${item.id}`}
                        >
                          {t(`status.${item.status}`)}
                        </Badge>
                      </div>
                      {(linkedTaskTitle || (showDueDate && item.dueOn)) && (
                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          {linkedTaskTitle && (
                            <span>{t('linkedDeliverable', { title: linkedTaskTitle })}</span>
                          )}
                          {showDueDate && item.dueOn && (
                            <span
                              className="inline-flex items-center gap-1 tabular-nums"
                              data-testid={`portal-doc-request-due-${item.id}`}
                            >
                              <ProjectIcon name="clock" className="size-3.5 shrink-0" />
                              {t('dueOn', { date: f.date(item.dueOn) })}
                            </span>
                          )}
                        </div>
                      )}
                      {item.description && (
                        <p className="break-words whitespace-pre-line text-xs text-muted-foreground">
                          {item.description}
                        </p>
                      )}
                    </div>
                  </div>

                  {item.status === 'reupload_requested' && item.reuploadNote && (
                    <div
                      role="status"
                      data-testid={`portal-doc-request-reupload-note-${item.id}`}
                      className="space-y-1 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs text-foreground"
                    >
                      <p className="flex items-center gap-1.5 font-medium text-warning">
                        <ProjectIcon name="alertTriangle" className="size-3.5 shrink-0" />
                        <span>{t('reuploadNoteLabel')}</span>
                      </p>
                      <p className="break-words whitespace-pre-line text-foreground">
                        {item.reuploadNote}
                      </p>
                    </div>
                  )}

                  {item.filename && (
                    <div
                      data-testid={`portal-doc-request-file-meta-${item.id}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/35 px-3 py-2 text-xs"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <ProjectIcon name="file" className="size-4 shrink-0 text-muted-foreground" />
                        <div className="min-w-0 flex-1">
                          <p className="truncate font-medium text-foreground">{item.filename}</p>
                          <p className="truncate text-muted-foreground tabular-nums">
                            {item.sizeBytes !== null ? formatFileSize(item.sizeBytes, locale) : ''}
                            {item.sizeBytes !== null && item.uploadedAt ? ' · ' : ''}
                            {item.uploadedAt
                              ? t('uploadedOn', { date: formatDay(item.uploadedAt) })
                              : ''}
                          </p>
                        </div>
                      </div>
                      <Badge variant="outline">{t('metadataOnlyBadge')}</Badge>
                    </div>
                  )}

                  {itemSuccess && (
                    <p
                      role="status"
                      aria-live="polite"
                      data-testid={`portal-doc-request-success-${item.id}`}
                      className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground"
                    >
                      {itemSuccess}
                    </p>
                  )}

                  {itemError && (
                    <div data-testid={`portal-doc-request-error-${item.id}`}>
                      <ErrorText id={errorId}>{itemError}</ErrorText>
                    </div>
                  )}

                  {canUpload && (
                    <div
                      role="region"
                      aria-label={t('dropzoneAria', { title: item.title })}
                      data-testid={`portal-doc-request-dropzone-${item.id}`}
                      onDragEnter={(e) => handleDragOver(item.id, e)}
                      onDragOver={(e) => handleDragOver(item.id, e)}
                      onDragLeave={(e) => handleDragLeave(item.id, e)}
                      onDrop={(e) => handleDrop(item, e)}
                      className={`flex flex-col gap-2.5 rounded-lg border border-dashed p-3 transition-colors sm:flex-row sm:items-center sm:justify-between ${
                        isDragActive
                          ? 'border-primary bg-accent/35'
                          : 'border-border bg-muted/20'
                      }`}
                    >
                      <div className="min-w-0 space-y-0.5">
                        <p className="text-xs font-medium text-foreground">
                          {isDragActive ? t('dropzoneActivePrompt') : t('dropzonePrompt')}
                        </p>
                        <p id={hintId} className="text-xs text-muted-foreground">
                          {t('dropzoneHint')}
                        </p>
                      </div>
                      <div className="shrink-0">
                        <input
                          ref={(node) => {
                            fileInputRefs.current[item.id] = node;
                          }}
                          id={inputId}
                          type="file"
                          accept={PORTAL_DOC_REQUEST_ACCEPT_ATTR}
                          disabled={isUploading}
                          tabIndex={-1}
                          aria-hidden="true"
                          data-testid={`portal-doc-request-file-input-${item.id}`}
                          className="hidden"
                          onChange={(e) => handleInputChange(item, e)}
                        />
                        <Button
                          type="button"
                          size="sm"
                          variant={item.status === 'reupload_requested' ? 'default' : 'outline'}
                          className="min-h-11"
                          loading={isUploading}
                          disabled={isUploading}
                          aria-describedby={itemError ? `${hintId} ${errorId}` : hintId}
                          aria-label={
                            item.status === 'reupload_requested'
                              ? t('reuploadBtnAria', { title: item.title })
                              : t('uploadBtnAria', { title: item.title })
                          }
                          data-testid={`portal-doc-request-upload-btn-${item.id}`}
                          onClick={() => fileInputRefs.current[item.id]?.click()}
                        >
                          <ProjectIcon name="upload" className="mr-1.5 size-4" />
                          <span>
                            {isUploading
                              ? t('uploadingBtn')
                              : item.status === 'reupload_requested'
                                ? t('reuploadBtn')
                                : t('uploadBtn')}
                          </span>
                        </Button>
                      </div>
                    </div>
                  )}

                  {item.status === 'uploaded' && (
                    <p
                      className="text-xs text-muted-foreground"
                      data-testid={`portal-doc-request-awaiting-${item.id}`}
                    >
                      {t('awaitingReviewHint')}
                    </p>
                  )}

                  {item.status === 'accepted' && (
                    <p
                      className="flex items-center gap-1.5 text-xs text-success"
                      data-testid={`portal-doc-request-accepted-${item.id}`}
                    >
                      <ProjectIcon name="check" className="size-3.5 shrink-0" />
                      <span>{t('acceptedHint')}</span>
                    </p>
                  )}
                </CardContent>
              </Card>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
