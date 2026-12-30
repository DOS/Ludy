// SPDX-License-Identifier: AGPL-3.0-only
// Isolated note attachments UI (#3561, docs/plan/notes-v2.md V2-5, owner decision A3, ADR-0037):
// clipboard screenshot paste (Ctrl+V / Cmd+V), drag-and-drop + file button (<= 25 MB validation),
// inline raster image gallery + lightbox, inline PDF canvas preview, inline audio player,
// download/delete actions, and crove-extract status badges.
import { useMutation } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { NOTE_ATTACHMENT_MAX_BYTES, type NoteAttachment } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Skeleton } from '@ludy/ui/components/skeleton';
import type { Locale } from '../i18n/locale.ts';
import { ClientError, clientForOrg, errorMessage, fetchNoteAttachmentBlob, uploadNoteAttachment } from '../lib/api.ts';
import { extractClipboardFiles, triggerBlobDownload } from '../lib/attachments.ts';
import { formatFileSize } from '../lib/format.ts';

export { extractClipboardFiles };
import { toast } from '../lib/toast.ts';
import { refreshNotes } from './notes-panel.tsx';
import { PdfCanvasViewer } from './sign/pdf-canvas-viewer.tsx';
import { ErrorText } from './ui.tsx';

const SAFE_RASTER_IMAGES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

const SAFE_AUDIO_TYPES: ReadonlySet<string> = new Set([
  'audio/mpeg',
  'audio/wav',
  'audio/ogg',
  'audio/mp4',
  'audio/webm',
]);

const AUTO_PREVIEW_PDF_MAX_BYTES = 10 * 1024 * 1024;
export const NOTE_ATTACHMENT_POLL_INITIAL_MS = 2_000;
export const NOTE_ATTACHMENT_POLL_MAX_MS = 30_000;
export const NOTE_ATTACHMENT_POLL_MAX_ATTEMPTS = 10;

export function nextNoteAttachmentPollDelayMs(attempt: number): number {
  if (!Number.isFinite(attempt)) return NOTE_ATTACHMENT_POLL_INITIAL_MS;
  const safeAttempt = Math.min(20, Math.max(0, Math.floor(attempt)));
  return Math.min(NOTE_ATTACHMENT_POLL_MAX_MS, NOTE_ATTACHMENT_POLL_INITIAL_MS * 2 ** safeAttempt);
}

export function isSafeNoteRasterImage(contentType: string): boolean {
  return SAFE_RASTER_IMAGES.has(contentType.trim().toLowerCase());
}

export function isSafeNoteAudio(contentType: string): boolean {
  return SAFE_AUDIO_TYPES.has(contentType.trim().toLowerCase());
}

export function isNotePdf(contentType: string): boolean {
  return contentType.trim().toLowerCase() === 'application/pdf';
}

export function formatAttachmentBytes(sizeBytes: number, locale: Locale = 'en'): string {
  return formatFileSize(sizeBytes, locale);
}

export function validateNoteAttachmentFile(file: File): ClientError | null {
  if (file.size === 0) {
    return new ClientError('notes.attachments.emptyFile', (t) => t('notes.attachments.emptyFile'));
  }
  if (file.size > NOTE_ATTACHMENT_MAX_BYTES) {
    return new ClientError('notes.attachments.fileTooLarge', (t) =>
      t('notes.attachments.fileTooLarge', { name: file.name || 'dinh-kem' }),
    );
  }
  return null;
}

export interface NoteAttachmentPasteRange {
  start: number;
  end: number;
  sourceBody?: string | undefined;
}

export interface NoteAttachmentUploader {
  uploadingName: string | null;
  uploadError: unknown;
  clearUploadError: () => void;
  uploadFiles: (
    files: readonly File[],
    source: 'picker' | 'paste',
    range?: NoteAttachmentPasteRange,
  ) => Promise<void>;
  onEditorPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
}

export function useNoteAttachmentUploader({
  noteId,
  slug,
  enabled,
  onImageUploaded,
}: {
  noteId: string;
  slug: string;
  enabled: boolean;
  onImageUploaded?: (
    attachments: readonly NoteAttachment[],
    source: 'picker' | 'paste',
    range?: NoteAttachmentPasteRange,
  ) => void;
}): NoteAttachmentUploader {
  const t = useTranslations('notes.attachments');
  const [uploadingName, setUploadingName] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<unknown>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const uploadFiles = useCallback(
    async (files: readonly File[], source: 'picker' | 'paste', range?: NoteAttachmentPasteRange) => {
      if (!enabled || files.length === 0) return;
      setUploadError(null);
      for (const file of files) {
        const invalid = validateNoteAttachmentFile(file);
        if (invalid) {
          setUploadError(invalid);
          return;
        }
      }
      const uploadedImages: NoteAttachment[] = [];
      let uploadedAny = false;
      let failed = false;
      for (const file of files) {
        if (mountedRef.current) {
          setUploadingName(file.name || 'dinh-kem');
        }
        try {
          const created = await uploadNoteAttachment(noteId, file, slug);
          uploadedAny = true;
          if (isSafeNoteRasterImage(created.contentType)) {
            uploadedImages.push(created);
          }
        } catch (err) {
          if (mountedRef.current) {
            setUploadError(err);
          }
          failed = true;
          break;
        }
      }
      if (uploadedAny) {
        if (mountedRef.current) {
          setUploadingName(null);
          if (uploadedImages.length > 0 && onImageUploaded) {
            onImageUploaded(uploadedImages, source, range);
          }
          if (!failed) {
            toast(source === 'paste' ? t('pastedToast') : t('uploadedToast'), 'success');
          }
        }
        try {
          await refreshNotes();
        } catch {
          // Upload already succeeded on the server; avoid surfacing noise on a transient refetch error.
        }
      } else if (mountedRef.current) {
        setUploadingName(null);
      }
    },
    [enabled, noteId, onImageUploaded, slug, t],
  );

  const onEditorPaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      if (!enabled) return;
      const files = extractClipboardFiles(event.clipboardData);
      if (files.length === 0) return;
      const range: NoteAttachmentPasteRange = {
        start: event.currentTarget.selectionStart ?? 0,
        end: event.currentTarget.selectionEnd ?? 0,
        sourceBody: event.currentTarget.value,
      };
      event.preventDefault();
      void uploadFiles(files, 'paste', range);
    },
    [enabled, uploadFiles],
  );

  return {
    uploadingName,
    uploadError,
    clearUploadError: () => setUploadError(null),
    uploadFiles,
    onEditorPaste,
  };
}

export interface InlineImageCacheEntry {
  objectUrl: string | null;
  failed: boolean;
  permanentFailure: boolean;
  deleted: boolean;
  sizeBytes: number;
  refCount: number;
  promise: Promise<string | null> | null;
}

const MAX_INLINE_IMAGE_CACHE = 32;
const MAX_INLINE_IMAGE_CACHE_BYTES = 64 * 1024 * 1024;
const inlineImageCache = new Map<string, InlineImageCacheEntry>();

function inlineImageCacheKey(slug: string, attachmentId: string): string {
  return `${slug}\0${attachmentId.toLowerCase()}`;
}

function pruneInlineImageCache(): void {
  let totalBytes = 0;
  for (const entry of inlineImageCache.values()) {
    totalBytes += entry.sizeBytes;
  }
  if (inlineImageCache.size <= MAX_INLINE_IMAGE_CACHE && totalBytes <= MAX_INLINE_IMAGE_CACHE_BYTES) {
    return;
  }
  for (const [key, entry] of inlineImageCache) {
    if (inlineImageCache.size <= MAX_INLINE_IMAGE_CACHE && totalBytes <= MAX_INLINE_IMAGE_CACHE_BYTES) {
      break;
    }
    if (entry.refCount > 0 || entry.promise !== null) continue;
    totalBytes -= entry.sizeBytes;
    if (entry.objectUrl) URL.revokeObjectURL(entry.objectUrl);
    inlineImageCache.delete(key);
  }
}

/** Drops optimistic upload entries once the server attachment list includes them, so cross-tab deletes stay deleted. */
export function evictSyncedUploadedAttachments(
  uploaded: Readonly<Record<string, NoteAttachment>>,
  serverAttachments: readonly NoteAttachment[] | undefined,
): Readonly<Record<string, NoteAttachment>> {
  const uploadedIds = Object.keys(uploaded);
  if (uploadedIds.length === 0 || !serverAttachments || serverAttachments.length === 0) return uploaded;
  const serverIds = new Set(serverAttachments.map((att) => att.id.toLowerCase()));
  let next: Record<string, NoteAttachment> | null = null;
  for (const id of uploadedIds) {
    if (serverIds.has(id.toLowerCase())) {
      next ??= { ...uploaded };
      delete next[id];
    }
  }
  return next ?? uploaded;
}

export function evictInlineImageCacheEntry(slug: string, attachmentId: string): void {
  const key = inlineImageCacheKey(slug, attachmentId);
  const entry = inlineImageCache.get(key);
  if (!entry) return;
  entry.deleted = true;
  entry.failed = true;
  entry.permanentFailure = true;
  if (entry.refCount === 0 && entry.promise === null) {
    if (entry.objectUrl) URL.revokeObjectURL(entry.objectUrl);
    inlineImageCache.delete(key);
  }
}

export function acquireInlineImageUrl(
  slug: string,
  attachment: Pick<NoteAttachment, 'id' | 'contentType'>,
): { entry: InlineImageCacheEntry; promise: Promise<string | null> | null } {
  const key = inlineImageCacheKey(slug, attachment.id);
  let entry = inlineImageCache.get(key);
  if (entry && entry.deleted && entry.refCount === 0 && entry.promise === null) {
    if (entry.objectUrl) URL.revokeObjectURL(entry.objectUrl);
    inlineImageCache.delete(key);
    entry = undefined;
  }
  if (!entry) {
    entry = {
      objectUrl: null,
      failed: false,
      permanentFailure: false,
      deleted: false,
      sizeBytes: 0,
      refCount: 0,
      promise: null,
    };
    inlineImageCache.set(key, entry);
  } else {
    // Refresh insertion order for simple LRU eviction.
    inlineImageCache.delete(key);
    inlineImageCache.set(key, entry);
  }
  entry.refCount += 1;

  if (entry.objectUrl || entry.permanentFailure) {
    return { entry, promise: null };
  }
  if (entry.promise) {
    return { entry, promise: entry.promise };
  }
  // Retry transient network or 5xx failures on remount or new mount (for example opening print preview).
  if (entry.failed && !entry.deleted) {
    entry.failed = false;
  }
  const current = entry;
  const promise = fetchNoteAttachmentBlob(attachment.id, slug)
    .then((blob) => {
      const actualType = blob.type.trim().toLowerCase();
      if (actualType && !isSafeNoteRasterImage(actualType)) {
        current.failed = true;
        current.permanentFailure = true;
        return null;
      }
      if (current.deleted) {
        current.failed = true;
        current.permanentFailure = true;
        return null;
      }
      const typed = new Blob([blob], { type: attachment.contentType });
      current.sizeBytes = typed.size;
      current.objectUrl = URL.createObjectURL(typed);
      return current.objectUrl;
    })
    .catch(() => {
      current.failed = true;
      return null;
    })
    .finally(() => {
      current.promise = null;
      if (current.deleted && current.refCount === 0) {
        if (current.objectUrl) URL.revokeObjectURL(current.objectUrl);
        inlineImageCache.delete(key);
      } else {
        pruneInlineImageCache();
      }
    });
  current.promise = promise;
  return { entry: current, promise };
}

export function releaseInlineImageUrl(slug: string, attachmentId: string, entry: InlineImageCacheEntry): void {
  entry.refCount = Math.max(0, entry.refCount - 1);
  if (entry.deleted && entry.refCount === 0 && entry.promise === null) {
    if (entry.objectUrl) URL.revokeObjectURL(entry.objectUrl);
    inlineImageCache.delete(inlineImageCacheKey(slug, attachmentId));
    return;
  }
  pruneInlineImageCache();
}

/** Renders a safe org-scoped note attachment raster image via shared, ref-counted blob object URLs. */
export function NoteInlineAttachmentImage({
  attachment,
  alt,
  slug,
  eager = false,
  onLoadStateChange,
}: {
  attachment: Pick<NoteAttachment, 'id' | 'filename' | 'contentType'>;
  alt: string;
  slug: string;
  eager?: boolean | undefined;
  onLoadStateChange?: ((attachmentId: string, loading: boolean) => void) | undefined;
}) {
  const t = useTranslations('notes.attachments');
  const safeType = isSafeNoteRasterImage(attachment.contentType);
  const label = alt.trim() || attachment.filename;
  const cached = safeType ? inlineImageCache.get(inlineImageCacheKey(slug, attachment.id)) : undefined;
  const [objectUrl, setObjectUrl] = useState<string | null>(() => (cached && !cached.deleted ? cached.objectUrl : null));
  const [failed, setFailed] = useState<boolean>(
    () => !safeType || Boolean(cached && !cached.deleted && cached.permanentFailure),
  );

  useEffect(() => {
    if (!safeType) {
      setFailed(true);
      setObjectUrl(null);
      onLoadStateChange?.(attachment.id, false);
      return;
    }
    let cancelled = false;
    const { entry, promise } = acquireInlineImageUrl(slug, attachment);
    if (entry.objectUrl) {
      setObjectUrl(entry.objectUrl);
      setFailed(false);
      onLoadStateChange?.(attachment.id, false);
    } else if (entry.failed) {
      setObjectUrl(null);
      setFailed(true);
      onLoadStateChange?.(attachment.id, false);
    } else {
      setObjectUrl(null);
      setFailed(false);
      onLoadStateChange?.(attachment.id, true);
      if (promise) {
        void promise.then((url) => {
          if (cancelled) return;
          if (url) {
            setObjectUrl(url);
            setFailed(false);
          } else {
            setObjectUrl(null);
            setFailed(true);
          }
          onLoadStateChange?.(attachment.id, false);
        });
      }
    }
    return () => {
      cancelled = true;
      onLoadStateChange?.(attachment.id, false);
      releaseInlineImageUrl(slug, attachment.id, entry);
    };
  }, [attachment.id, attachment.contentType, onLoadStateChange, safeType, slug]);

  if (!safeType || failed) {
    return (
      <span
        data-testid="note-inline-image-unavailable"
        className="inline-flex items-center rounded border border-border bg-muted/40 px-2 py-1 text-xs text-subtle-foreground"
      >
        <span className="sr-only">{t('previewFailed')} </span>
        {label}
      </span>
    );
  }
  if (!objectUrl) {
    return (
      <span
        role="status"
        data-testid="note-inline-image-loading"
        className="inline-flex items-center rounded border border-border bg-muted/40 px-2 py-1 text-xs text-muted-foreground"
      >
        <span className="sr-only">{t('loadingPreview')} </span>
        {label}
      </span>
    );
  }
  return (
    <img
      src={objectUrl}
      alt={label}
      loading={eager ? 'eager' : 'lazy'}
      className="my-1 max-h-96 w-auto max-w-full rounded-md border border-border object-contain"
      data-testid="note-inline-image"
    />
  );
}

function ImageAttachmentPreview({
  attachment,
  slug,
  onOpenLightbox,
}: {
  attachment: NoteAttachment;
  slug: string;
  onOpenLightbox: (url: string, filename: string) => void;
}) {
  const t = useTranslations('notes.attachments');
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let currentUrl: string | null = null;
    setFailed(false);
    void fetchNoteAttachmentBlob(attachment.id, slug)
      .then((blob) => {
        if (cancelled) return;
        const typed = new Blob([blob], { type: attachment.contentType });
        currentUrl = URL.createObjectURL(typed);
        setObjectUrl(currentUrl);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      if (currentUrl) URL.revokeObjectURL(currentUrl);
    };
  }, [attachment.id, attachment.contentType, slug]);

  if (failed) {
    return <p className="text-xs text-subtle-foreground">{t('previewFailed')}</p>;
  }
  if (!objectUrl) {
    return (
      <div aria-busy="true" className="py-1">
        <span className="sr-only">{t('loadingPreview')}</span>
        <Skeleton className="h-32 w-48 max-w-full rounded-md" />
      </div>
    );
  }
  return (
    <button
      type="button"
      onClick={() => onOpenLightbox(objectUrl, attachment.filename)}
      aria-label={t('openImage', { name: attachment.filename })}
      className="flex items-center justify-center overflow-hidden rounded-md border bg-muted/30 max-md:min-h-11 max-md:min-w-11 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid="note-attachment-image-button"
    >
      <img
        src={objectUrl}
        alt={attachment.filename}
        className="max-h-56 w-auto max-w-full object-contain"
        data-testid="note-attachment-image"
      />
    </button>
  );
}

function AudioAttachmentPreview({ attachment, slug }: { attachment: NoteAttachment; slug: string }) {
  const t = useTranslations('notes.attachments');
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    let currentUrl: string | null = null;
    setFailed(false);
    void fetchNoteAttachmentBlob(attachment.id, slug)
      .then((blob) => {
        if (cancelled) return;
        const typed = new Blob([blob], { type: attachment.contentType });
        currentUrl = URL.createObjectURL(typed);
        setObjectUrl(currentUrl);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      if (currentUrl) URL.revokeObjectURL(currentUrl);
    };
  }, [attachment.id, attachment.contentType, slug]);

  if (failed) return <p className="text-xs text-subtle-foreground">{t('previewFailed')}</p>;
  if (!objectUrl) {
    return (
      <div aria-busy="true" className="py-1">
        <span className="sr-only">{t('loadingPreview')}</span>
        <Skeleton className="h-10 w-full max-w-md rounded-md" />
      </div>
    );
  }
  return (
    <audio
      controls
      preload="metadata"
      aria-label={attachment.filename}
      src={objectUrl}
      className="w-full max-w-md"
      data-testid="note-attachment-audio"
    />
  );
}

function PdfAttachmentPreview({ attachment, slug }: { attachment: NoteAttachment; slug: string }) {
  const t = useTranslations('notes.attachments');
  const [pdfBytes, setPdfBytes] = useState<Uint8Array | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [pageNumber, setPageNumber] = useState(1);
  const [pageCount, setPageCount] = useState(1);
  const [scale, setScale] = useState(1.0);
  // Stable, so the viewer does not reopen the document (and jump back to page 1) on every page or zoom change.
  const onPageCountDetected = useCallback((count: number) => {
    setPageCount(count);
    setPageNumber(1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setFailed(false);
    void fetchNoteAttachmentBlob(attachment.id, slug)
      .then(async (blob) => {
        const buffer = await blob.arrayBuffer();
        if (cancelled) return;
        setPdfBytes(new Uint8Array(buffer));
        setLoading(false);
      })
      .catch(() => {
        if (!cancelled) {
          setFailed(true);
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [attachment.id, slug]);

  if (failed) return <p className="text-xs text-subtle-foreground">{t('previewFailed')}</p>;
  if (loading) {
    return (
      <div aria-busy="true" className="py-1">
        <span className="sr-only">{t('loadingPreview')}</span>
        <Skeleton className="h-44 w-full rounded-md" />
      </div>
    );
  }
  return (
    <div data-testid="note-attachment-pdf-viewer" className="mt-2">
      <PdfCanvasViewer
        pdfBytes={pdfBytes}
        pageNumber={pageNumber}
        pageCount={pageCount}
        scale={scale}
        onPageChange={setPageNumber}
        onScaleChange={setScale}
        onPageCountDetected={onPageCountDetected}
      />
    </div>
  );
}

function ExtractStatusBadge({ status }: { status: NoteAttachment['extractStatus'] }) {
  const t = useTranslations('notes.attachments');
  if (status === 'skipped') return null;
  const variant = status === 'failed' ? 'destructive' : status === 'done' ? 'secondary' : 'outline';
  return (
    <Badge variant={variant} data-testid={`note-attachment-status-${status}`}>
      {t(`status.${status}`)}
    </Badge>
  );
}

export function NoteAttachments({
  attachments,
  slug,
  canUpload,
  canDelete,
  uploader,
  onInsertImage,
  onAttachmentDeleted,
}: {
  attachments: readonly NoteAttachment[];
  slug: string;
  canUpload: boolean;
  canDelete: boolean;
  uploader: NoteAttachmentUploader;
  onInsertImage?: ((attachment: NoteAttachment) => void) | undefined;
  onAttachmentDeleted?: ((attachmentId: string) => void) | undefined;
}) {
  const t = useTranslations('notes.attachments');
  const locale: Locale = useLocale() === 'en' ? 'en' : 'vi';
  const inputId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const api = useMemo(() => clientForOrg(slug), [slug]);
  const [dragActive, setDragActive] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [lightbox, setLightbox] = useState<{ url: string; filename: string } | null>(null);
  const [openPdfs, setOpenPdfs] = useState<Record<string, boolean>>({});

  // Poll with bounded exponential backoff while any attachment waits on crove-extract, then pause with manual recovery.
  const pendingIdsKey = attachments
    .filter((att) => att.extractStatus === 'pending')
    .map((att) => att.id)
    .sort()
    .join(',');
  const hasPending = pendingIdsKey !== '';
  const [pollCycle, setPollCycle] = useState(0);
  const [pollPaused, setPollPaused] = useState(false);
  const [retryingPoll, setRetryingPoll] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!hasPending) {
      setPollPaused((prev) => (prev ? false : prev));
      return;
    }
    setPollPaused((prev) => (prev ? false : prev));
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const scheduleNext = () => {
      if (cancelled) return;
      if (attempt >= NOTE_ATTACHMENT_POLL_MAX_ATTEMPTS) {
        setPollPaused(true);
        return;
      }
      const delay = nextNoteAttachmentPollDelayMs(attempt);
      attempt += 1;
      timer = setTimeout(() => {
        void runPoll();
      }, delay);
    };

    const runPoll = async () => {
      if (cancelled) return;
      try {
        await refreshNotes();
      } catch {
        // Transient refresh errors do not break the bounded backoff; manual retry surfaces errors if persistent.
      }
      scheduleNext();
    };

    scheduleNext();

    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [hasPending, pendingIdsKey, pollCycle]);

  const handleRetryPoll = async () => {
    if (retryingPoll || !mountedRef.current) return;
    setActionError(null);
    setRetryingPoll(true);
    try {
      await refreshNotes();
      if (!mountedRef.current) return;
      setPollPaused(false);
      setPollCycle((c) => c + 1);
    } catch (err) {
      if (!mountedRef.current) return;
      setActionError(err);
    } finally {
      if (mountedRef.current) {
        setRetryingPoll(false);
      }
    }
  };

  const removeMutation = useMutation({
    mutationFn: (attachmentId: string) => api.notes.attachments.delete({ attachmentId }),
    onSuccess: (_data, attachmentId) => {
      setActionError(null);
      evictInlineImageCacheEntry(slug, attachmentId);
      onAttachmentDeleted?.(attachmentId);
      toast(t('deletedToast'), 'success');
      void refreshNotes();
    },
    onError: (err) => setActionError(err),
  });

  const handleDownload = async (att: NoteAttachment) => {
    setActionError(null);
    setDownloadingId(att.id);
    try {
      const blob = await fetchNoteAttachmentBlob(att.id, slug);
      triggerBlobDownload(blob, att.filename);
    } catch (err) {
      setActionError(err);
    } finally {
      setDownloadingId(null);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    if (!canUpload) return;
    const dropped = Array.from(event.dataTransfer?.files ?? []);
    if (dropped.length > 0) {
      void uploader.uploadFiles(dropped, 'picker');
    }
  };

  if (!canUpload && attachments.length === 0) return null;

  return (
    <section className="space-y-3" aria-label={t('heading')} data-testid="note-attachments-section">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xs font-medium text-muted-foreground">
          {t('heading')} {attachments.length > 0 ? `(${attachments.length})` : ''}
        </h2>
        {canUpload && (
          <>
            <input
              id={inputId}
              ref={fileInputRef}
              type="file"
              multiple
              aria-label={t('attachButton')}
              className="sr-only"
              data-testid="note-attachment-file-input"
              onChange={(e) => {
                const selected = Array.from(e.target.files ?? []);
                e.currentTarget.value = '';
                if (selected.length > 0) void uploader.uploadFiles(selected, 'picker');
              }}
            />
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={uploader.uploadingName !== null}
              onClick={() => fileInputRef.current?.click()}
              data-testid="note-attachment-upload-button"
            >
              {t('attachButton')}
            </Button>
          </>
        )}
      </div>

      {canUpload && (
        <div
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
          data-testid="note-attachment-dropzone"
          className={`rounded-md border border-dashed px-3 py-2 text-xs transition-colors ${
            dragActive ? 'border-primary bg-muted text-foreground' : 'border-border bg-muted/20 text-subtle-foreground'
          }`}
        >
          {uploader.uploadingName ? (
            <span className="inline-flex items-center gap-2 text-foreground" role="status">
              <span className="size-2 animate-pulse rounded-full bg-primary" aria-hidden="true" />
              {t('uploading', { name: uploader.uploadingName })}
            </span>
          ) : dragActive ? (
            t('dropActive')
          ) : (
            t('dropHint')
          )}
        </div>
      )}

      {uploader.uploadError !== null && <ErrorText>{errorMessage(uploader.uploadError)}</ErrorText>}
      {actionError !== null && <ErrorText>{errorMessage(actionError)}</ErrorText>}

      {hasPending && (
        <div
          role="status"
          aria-live="polite"
          data-testid={pollPaused ? 'note-attachment-poll-paused' : 'note-attachment-poll-active'}
          className={
            pollPaused
              ? 'flex flex-wrap items-center justify-between gap-2 rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground'
              : 'sr-only'
          }
        >
          <span>{pollPaused ? t('extractPollPaused') : t('extractPolling')}</span>
          {pollPaused && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              loading={retryingPoll}
              disabled={retryingPoll}
              onClick={() => void handleRetryPoll()}
              data-testid="note-attachment-poll-retry"
            >
              {t('extractPollRetry')}
            </Button>
          )}
        </div>
      )}

      {attachments.length > 0 && (
        <ul className="space-y-3" data-testid="note-attachment-list">
          {attachments.map((att) => {
            const isPdf = isNotePdf(att.contentType);
            const pdfOpen = openPdfs[att.id] ?? att.sizeBytes <= AUTO_PREVIEW_PDF_MAX_BYTES;
            return (
              <li
                key={att.id}
                className="space-y-2 rounded-lg border bg-card p-3"
                data-testid="note-attachment-item"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-sm font-medium text-foreground" data-testid="note-attachment-filename">
                    {att.filename}
                  </span>
                  <span className="text-xs text-subtle-foreground">{formatAttachmentBytes(att.sizeBytes, locale)}</span>
                  <ExtractStatusBadge status={att.extractStatus} />
                  <div className="ml-auto flex flex-wrap items-center gap-1">
                    {canUpload && isSafeNoteRasterImage(att.contentType) && onInsertImage && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`${t('insertImage')}: ${att.filename}`}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => onInsertImage(att)}
                        data-testid="note-attachment-insert-image"
                      >
                        {t('insertImage')}
                      </Button>
                    )}
                    {isPdf && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`${pdfOpen ? t('hidePdf') : t('previewPdf')}: ${att.filename}`}
                        onClick={() => setOpenPdfs((prev) => ({ ...prev, [att.id]: !pdfOpen }))}
                        data-testid="note-attachment-toggle-pdf"
                      >
                        {pdfOpen ? t('hidePdf') : t('previewPdf')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      aria-label={`${t('download')}: ${att.filename}`}
                      loading={downloadingId === att.id}
                      disabled={downloadingId === att.id}
                      onClick={() => void handleDownload(att)}
                      data-testid="note-attachment-download"
                    >
                      {t('download')}
                    </Button>
                    {canDelete && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-label={`${t('delete')}: ${att.filename}`}
                        loading={removeMutation.isPending && removeMutation.variables === att.id}
                        disabled={removeMutation.isPending}
                        onClick={() => removeMutation.mutate(att.id)}
                        data-testid="note-attachment-delete"
                      >
                        {t('delete')}
                      </Button>
                    )}
                  </div>
                </div>

                {isSafeNoteRasterImage(att.contentType) && (
                  <ImageAttachmentPreview
                    attachment={att}
                    slug={slug}
                    onOpenLightbox={(url, filename) => setLightbox({ url, filename })}
                  />
                )}
                {isSafeNoteAudio(att.contentType) && <AudioAttachmentPreview attachment={att} slug={slug} />}
                {isPdf && pdfOpen && <PdfAttachmentPreview attachment={att} slug={slug} />}
              </li>
            );
          })}
        </ul>
      )}

      <Dialog open={lightbox !== null} onOpenChange={(open) => !open && setLightbox(null)}>
        <DialogContent className="max-w-4xl" closeLabel={t('closeLightbox')}>
          <DialogHeader>
            <DialogTitle>{lightbox?.filename ?? ''}</DialogTitle>
            <DialogDescription className="sr-only">{t('closeLightbox')}</DialogDescription>
          </DialogHeader>
          {lightbox && (
            <div className="flex max-h-[75vh] items-center justify-center overflow-auto rounded-md bg-muted/30 p-2">
              <img
                src={lightbox.url}
                alt={lightbox.filename}
                className="max-h-[70vh] w-auto max-w-full object-contain"
                data-testid="note-attachment-lightbox-image"
              />
            </div>
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}
