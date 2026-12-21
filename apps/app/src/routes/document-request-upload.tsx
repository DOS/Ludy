// SPDX-License-Identifier: AGPL-3.0-only
// Public Finance document-request upload page (#9726, Wave 4B Step 2-2): /-/doc-upload#<token>.
// Lets external customers/suppliers view requested bank transactions and upload PDF/image/XML documents
// without logging in. Token stays strictly in the URL hash fragment and is never sent in query strings.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, useSyncExternalStore, type DragEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { DocumentRequestItemStatus, DocumentRequestPublicView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { ErrorText, Logo, ScreenTitle, Spinner } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { ApiError } from '../lib/errors.ts';
import {
  DOCUMENT_REQUEST_ACCEPT_ATTR,
  addNoindexMeta,
  documentRequestTokenOfHash,
  loadDocumentRequestPublicView,
  subscribeToHash,
  uploadDocumentRequestFile,
  validateDocumentRequestFile,
} from '../lib/document-request-link.ts';

export type DocumentRequestUploadViewState =
  | { kind: 'loading' }
  | { kind: 'ok'; view: DocumentRequestPublicView }
  | { kind: 'invalid' }
  | { kind: 'rateLimited' }
  | { kind: 'error' };

export function documentRequestViewOf(
  token: string | null,
  query: { isLoading: boolean; isFetching?: boolean; error: unknown; data: DocumentRequestPublicView | null | undefined },
): DocumentRequestUploadViewState {
  if (token === null) return { kind: 'invalid' };
  if (query.data) return { kind: 'ok', view: query.data };
  if (query.isLoading || query.isFetching) return { kind: 'loading' };
  if (query.error) {
    return query.error instanceof ApiError && query.error.status === 429
      ? { kind: 'rateLimited' }
      : { kind: 'error' };
  }
  return query.data === null ? { kind: 'invalid' } : { kind: 'loading' };
}

function itemStatusBadgeVariant(status: DocumentRequestItemStatus): 'warning' | 'secondary' | 'success' | 'outline' {
  switch (status) {
    case 'matched':
      return 'success';
    case 'received':
      return 'secondary';
    case 'waived':
      return 'outline';
    case 'pending':
    default:
      return 'warning';
  }
}

export function DocumentRequestUploadView({
  state,
  uploadingTarget,
  uploadError,
  uploadSuccess,
  onRetry,
  onUploadFile,
}: {
  state: DocumentRequestUploadViewState;
  uploadingTarget?: string | null | undefined;
  uploadError?: string | null | undefined;
  uploadSuccess?: string | null | undefined;
  onRetry?: (() => void) | undefined;
  onUploadFile?: ((file: File, itemId?: string) => void) | undefined;
}) {
  const t = useTranslations('docUploadPage');
  const f = useFormat();
  const [dragging, setDragging] = useState(false);
  const generalInputRef = useRef<HTMLInputElement | null>(null);
  const itemInputRefs = useRef<Map<string, HTMLInputElement | null>>(new Map());
  const errorBannerRef = useRef<HTMLDivElement | null>(null);
  const successBannerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (uploadError && errorBannerRef.current) {
      errorBannerRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      errorBannerRef.current.focus?.({ preventScroll: true });
    }
  }, [uploadError]);

  useEffect(() => {
    if (uploadSuccess && successBannerRef.current) {
      successBannerRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
      successBannerRef.current.focus?.({ preventScroll: true });
    }
  }, [uploadSuccess]);

  const data = state.kind === 'ok' ? state.view : null;
  const quotaReached = data ? data.uploadCount >= data.maxUploads : false;
  const isUploading = Boolean(uploadingTarget);

  const itemStatusLabel = (status: DocumentRequestItemStatus): string => {
    switch (status) {
      case 'matched':
        return t('statusMatched');
      case 'received':
        return t('statusReceived');
      case 'waived':
        return t('statusWaived');
      case 'pending':
      default:
        return t('statusPending');
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    if (quotaReached || isUploading || !onUploadFile) return;
    const file = e.dataTransfer.files?.[0];
    if (file) onUploadFile(file);
  };

  return (
    <main className="mx-auto max-w-3xl space-y-6 px-4 py-6" data-testid="doc-upload-page">
      <ScreenTitle name={data ? t('pageTitleWithOrg', { org: data.orgName }) : t('heading')} />

      {!data && (
        <h1 className="break-words text-xl font-semibold text-foreground">{t('heading')}</h1>
      )}

      {state.kind === 'loading' && <Spinner />}

      {state.kind === 'invalid' && (
        <div
          className="space-y-1 rounded-md border border-border bg-card p-6 text-sm text-muted-foreground"
          role="alert"
          data-testid="doc-upload-invalid"
        >
          <p className="font-medium text-foreground">{t('invalid')}</p>
          <p>{t('invalidNext')}</p>
        </div>
      )}

      {state.kind === 'rateLimited' && (
        <div className="space-y-3" data-testid="doc-upload-rate-limited">
          <ErrorText>{t('rateLimited')}</ErrorText>
          {onRetry && (
            <Button variant="outline" className="min-h-11" onClick={onRetry}>
              {t('retry')}
            </Button>
          )}
        </div>
      )}

      {state.kind === 'error' && (
        <div className="space-y-3" data-testid="doc-upload-error">
          <ErrorText>{t('error')}</ErrorText>
          {onRetry && (
            <Button variant="outline" className="min-h-11" onClick={onRetry}>
              {t('retry')}
            </Button>
          )}
        </div>
      )}

      {data && (
        <article className="space-y-6 text-sm" aria-labelledby="doc-upload-title">
          <header className="space-y-3 rounded-lg border border-border bg-card p-4 sm:p-6">
            <p className="text-xs font-medium text-muted-foreground" data-testid="doc-upload-org">
              {t('requestedBy', { org: data.orgName })}
            </p>
            <h1 id="doc-upload-title" className="break-words text-xl font-semibold text-foreground">
              {t('heading')}
            </h1>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <span className="rounded-md bg-muted px-2.5 py-1 font-medium text-foreground" data-testid="doc-upload-due">
                {t('dueDate', { date: f.date(data.dueDate) })}
              </span>
              <span className="rounded-md bg-muted px-2.5 py-1 font-medium tabular-nums text-foreground" data-testid="doc-upload-quota">
                {t('quota', { uploaded: String(data.uploadCount), max: String(data.maxUploads) })}
              </span>
            </div>
            {data.note && data.note.trim() !== '' && (
              <div className="rounded-md border border-border bg-muted/40 p-3" data-testid="doc-upload-note">
                <p className="mb-1 text-xs font-medium text-muted-foreground">{t('accountantNote')}</p>
                <p className="break-words whitespace-pre-line text-foreground">{data.note}</p>
              </div>
            )}
          </header>

          {uploadError && (
            <div
              ref={errorBannerRef}
              tabIndex={-1}
              className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm text-destructive"
              role="alert"
              data-testid="doc-upload-feedback-error"
            >
              {uploadError}
            </div>
          )}

          {uploadSuccess && (
            <div
              ref={successBannerRef}
              tabIndex={-1}
              className="rounded-md border border-border bg-muted/50 p-4 text-sm font-medium text-foreground"
              role="status"
              data-testid="doc-upload-feedback-success"
            >
              {uploadSuccess}
            </div>
          )}

          {quotaReached && (
            <div
              className="rounded-md border border-border bg-muted/40 p-4 text-sm text-muted-foreground"
              role="status"
              data-testid="doc-upload-quota-reached"
            >
              {t('quotaReached')}
            </div>
          )}

          <section className="space-y-3" aria-labelledby="doc-upload-items-heading">
            <h2 id="doc-upload-items-heading" className="text-sm font-semibold text-foreground">
              {t('checklistHeading', { count: String(data.items.length) })}
            </h2>
            {data.items.length === 0 ? (
              <p className="rounded-md border border-border p-4 text-muted-foreground">{t('emptyChecklist')}</p>
            ) : (
              <ul role="list" className="space-y-3" data-testid="doc-upload-items">
                {data.items.map((item) => {
                  const canUploadItem = !quotaReached && (item.status === 'pending' || item.status === 'received');
                  const itemBusy = uploadingTarget === item.id;
                  return (
                    <li key={item.id} data-testid="doc-upload-item">
                      <Card className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-xs font-medium tabular-nums text-muted-foreground">
                              {f.date(item.bankDate)}
                            </span>
                            <span className="font-semibold tabular-nums text-foreground">
                              {f.money(item.amount)}
                            </span>
                            <Badge variant={itemStatusBadgeVariant(item.status)}>
                              {itemStatusLabel(item.status)}
                            </Badge>
                            {item.receivedCount > 0 && (
                              <span className="text-xs text-muted-foreground" data-testid="doc-upload-item-count">
                                {t('itemReceivedCount', { count: String(item.receivedCount) })}
                              </span>
                            )}
                          </div>
                          <p className="break-words text-sm text-foreground">{item.description}</p>
                        </div>
                        {canUploadItem && (
                          <div className="shrink-0">
                            <input
                              ref={(el) => {
                                itemInputRefs.current.set(item.id, el);
                              }}
                              type="file"
                              accept={DOCUMENT_REQUEST_ACCEPT_ATTR}
                              className="sr-only"
                              tabIndex={-1}
                              aria-hidden="true"
                              disabled={isUploading}
                              onChange={(e) => {
                                const file = e.target.files?.[0];
                                e.target.value = '';
                                if (file && onUploadFile) onUploadFile(file, item.id);
                              }}
                            />
                            <Button
                              type="button"
                              variant={item.status === 'pending' ? 'default' : 'outline'}
                              className="min-h-11 w-full sm:w-auto"
                              aria-label={t('uploadForItemAria', { description: item.description })}
                              disabled={isUploading}
                              onClick={() => itemInputRefs.current.get(item.id)?.click()}
                            >
                              {itemBusy ? t('uploading') : item.status === 'received' ? t('uploadMoreForItem') : t('uploadForItem')}
                            </Button>
                          </div>
                        )}
                      </Card>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="space-y-3" aria-labelledby="doc-upload-general-heading">
            <h2 id="doc-upload-general-heading" className="text-sm font-semibold text-foreground">
              {t('generalHeading')}
            </h2>
            <div
              data-testid="doc-upload-dropzone"
              onDragOver={(e) => {
                e.preventDefault();
                if (!quotaReached && !isUploading) setDragging(true);
              }}
              onDragLeave={(e) => {
                if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
                setDragging(false);
              }}
              onDrop={handleDrop}
              className={`flex flex-col items-center justify-center gap-3 rounded-lg border-2 border-dashed p-6 text-center transition-colors ${
                dragging ? 'border-primary bg-muted/60' : 'border-border bg-muted/20'
              }`}
            >
              <p className="font-medium text-foreground">{t('dropzonePrompt')}</p>
              <p className="text-xs text-muted-foreground">{t('fileRulesHint')}</p>
              <input
                ref={generalInputRef}
                type="file"
                accept={DOCUMENT_REQUEST_ACCEPT_ATTR}
                className="sr-only"
                tabIndex={-1}
                aria-hidden="true"
                disabled={quotaReached || isUploading}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  if (file && onUploadFile) onUploadFile(file);
                }}
              />
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={quotaReached || isUploading}
                onClick={() => generalInputRef.current?.click()}
              >
                {uploadingTarget === 'general' ? t('uploading') : t('chooseFile')}
              </Button>
            </div>
          </section>
        </article>
      )}

      <footer className="flex justify-center pt-2 text-xs text-subtle-foreground">
        <Logo />
      </footer>
    </main>
  );
}

export function DocumentRequestUploadPage() {
  const t = useTranslations('docUploadPage');
  const token = useSyncExternalStore(subscribeToHash, documentRequestTokenOfHash, documentRequestTokenOfHash);
  const [uploadingTarget, setUploadingTarget] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadSuccess, setUploadSuccess] = useState<string | null>(null);

  const query = useQuery({
    queryKey: ['document-request-public-view', token],
    queryFn: () => loadDocumentRequestPublicView(token as string),
    enabled: token !== null,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  useEffect(() => addNoindexMeta(document), []);

  useEffect(() => {
    setUploadError(null);
    setUploadSuccess(null);
  }, [token]);

  const handleUploadFile = async (file: File, itemId?: string) => {
    if (!token || uploadingTarget) return;
    setUploadError(null);
    setUploadSuccess(null);

    const validationError = validateDocumentRequestFile(file);
    if (validationError === 'empty') {
      setUploadError(t('uploadEmptyFile'));
      return;
    }
    if (validationError === 'too_large') {
      setUploadError(t('uploadTooLarge'));
      return;
    }
    if (validationError === 'unsupported_type') {
      setUploadError(t('uploadUnsupportedType'));
      return;
    }

    setUploadingTarget(itemId ?? 'general');
    try {
      await uploadDocumentRequestFile({ token, file, ...(itemId ? { itemId } : {}) });
      setUploadSuccess(t('uploadSuccess', { filename: file.name }));
      await query.refetch();
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 404) {
          await query.refetch();
          return;
        }
        if (err.status === 429) {
          setUploadError(t('rateLimited'));
        } else if (err.status === 413) {
          setUploadError(t('uploadTooLarge'));
        } else if (err.status === 415) {
          setUploadError(t('uploadUnsupportedType'));
        } else if (err.code === 'DOCUMENT_REQUEST_UPLOAD_LIMIT') {
          setUploadError(t('quotaReached'));
          await query.refetch();
        } else if (err.code === 'DOCUMENT_REQUEST_ITEM_INVALID') {
          setUploadError(t('uploadItemInvalid'));
          await query.refetch();
        } else if (err.status === 503) {
          setUploadError(t('uploadBusy'));
        } else {
          setUploadError(t('uploadFailed'));
        }
      } else {
        setUploadError(t('uploadFailed'));
      }
    } finally {
      setUploadingTarget(null);
    }
  };

  const state = documentRequestViewOf(token, query);
  return (
    <DocumentRequestUploadView
      state={state}
      uploadingTarget={uploadingTarget}
      uploadError={uploadError}
      uploadSuccess={uploadSuccess}
      onRetry={query.isFetching ? undefined : () => void query.refetch()}
      onUploadFile={(file, itemId) => void handleUploadFile(file, itemId)}
    />
  );
}
