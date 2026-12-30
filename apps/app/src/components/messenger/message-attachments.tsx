// SPDX-License-Identifier: AGPL-3.0-only
// Inline attachment rendering, draft chips, download cards, and lightbox image zoom modal
// for Ludy Messenger (#13802 Slice 2).
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { MESSENGER_INLINE_IMAGE_TYPES, type MessengerAttachmentView } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import type { Locale } from '../../i18n/locale.ts';
import { fetchMessengerAttachmentBlob, triggerBlobDownload } from '../../lib/attachments.ts';
import { formatFileSize } from '../../lib/format.ts';
import { toast } from '../../lib/toast.ts';

const SAFE_INLINE_IMAGE_SET: ReadonlySet<string> = new Set(MESSENGER_INLINE_IMAGE_TYPES);

export function isSafeMessengerInlineImage(contentType: string): boolean {
  return SAFE_INLINE_IMAGE_SET.has(contentType.trim().toLowerCase());
}

// Lightweight concurrency limiter so a 50-message page with many images never floods the server.
const MAX_CONCURRENT_THUMB_FETCHES = 6;
let activeThumbFetches = 0;
const thumbFetchWaiters: Array<() => void> = [];

function drainThumbWaiters(): void {
  while (activeThumbFetches < MAX_CONCURRENT_THUMB_FETCHES && thumbFetchWaiters.length > 0) {
    const next = thumbFetchWaiters.shift()!;
    next();
  }
}

export function runWithThumbConcurrency<T>(
  task: () => Promise<T>,
  isCancelled: () => boolean,
): Promise<T | null> {
  return new Promise((resolve, reject) => {
    const start = () => {
      if (isCancelled()) {
        resolve(null);
        return;
      }
      activeThumbFetches += 1;
      void task()
        .then(resolve, reject)
        .finally(() => {
          activeThumbFetches = Math.max(0, activeThumbFetches - 1);
          drainThumbWaiters();
        });
    };
    if (activeThumbFetches < MAX_CONCURRENT_THUMB_FETCHES) {
      start();
      if (isCancelled()) drainThumbWaiters();
    } else {
      thumbFetchWaiters.push(start);
    }
  });
}

export interface MessengerDraftAttachment {
  readonly id: string;
  readonly file: File;
  readonly filename: string;
  readonly sizeBytes: number;
  readonly contentType: string;
  readonly previewUrl: string | null;
  readonly status: 'uploading' | 'ready' | 'error';
  readonly uploaded?: MessengerAttachmentView | undefined;
  readonly errorText?: string | undefined;
}

export interface LightboxImageState {
  readonly filename: string;
  readonly channelId: string;
  readonly fileId: string;
  readonly contentType: string;
}

export function MessengerLightboxModal({
  image,
  slug,
  onClose,
}: {
  image: LightboxImageState | null;
  slug: string;
  onClose: () => void;
}) {
  const t = useTranslations('messenger.attachments');
  const [zoom, setZoom] = useState(1);
  const [downloading, setDownloading] = useState(false);
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  // Own a dedicated object URL inside the lightbox so unmounting the source thumbnail never breaks it.
  useEffect(() => {
    setZoom(1);
    setFailed(false);
    setObjectUrl(null);
    if (!image) return;
    if (!isSafeMessengerInlineImage(image.contentType)) {
      setFailed(true);
      return;
    }
    let cancelled = false;
    let currentUrl: string | null = null;

    void fetchMessengerAttachmentBlob(image.channelId, image.fileId, slug)
      .then((blob) => {
        if (cancelled) return;
        const actualType = blob.type.trim().toLowerCase();
        if (actualType && !isSafeMessengerInlineImage(actualType)) {
          setFailed(true);
          return;
        }
        const typed = new Blob([blob], { type: image.contentType });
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
  }, [image?.channelId, image?.fileId, image?.contentType, slug]);

  const handleDownload = async () => {
    if (!image) return;
    setDownloading(true);
    try {
      const blob = await fetchMessengerAttachmentBlob(image.channelId, image.fileId, slug);
      triggerBlobDownload(blob, image.filename);
    } catch {
      toast(t('downloadFailed'), 'error');
    } finally {
      setDownloading(false);
    }
  };

  return (
    <Dialog
      open={image !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="max-w-4xl border-border bg-background p-4" closeLabel={t('close')}>
        <div data-testid="messenger-lightbox-dialog">
          <DialogHeader className="flex flex-row items-center justify-between gap-2 pr-8">
          <div className="min-w-0">
            <DialogTitle className="truncate text-sm font-semibold text-foreground">
              {image?.filename ?? t('lightboxTitle')}
            </DialogTitle>
            <DialogDescription className="sr-only">
              {t('lightboxDescription')}
            </DialogDescription>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              disabled={zoom <= 0.5}
              onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
              aria-label={t('zoomOut')}
              className="min-h-11 min-w-11 md:min-h-8 md:min-w-8"
              data-testid="messenger-lightbox-zoom-out"
            >
              -
            </Button>
            <button
              type="button"
              onClick={() => setZoom(1)}
              aria-label={t('zoomReset')}
              className="inline-flex min-h-11 items-center justify-center rounded-md px-2 text-xs font-medium tabular-nums text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8"
              data-testid="messenger-lightbox-zoom-reset"
            >
              {Math.round(zoom * 100)}%
            </button>
            <Button
              type="button"
              variant="outline"
              size="icon-sm"
              disabled={zoom >= 3}
              onClick={() => setZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))))}
              aria-label={t('zoomIn')}
              className="min-h-11 min-w-11 md:min-h-8 md:min-w-8"
              data-testid="messenger-lightbox-zoom-in"
            >
              +
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={downloading}
              onClick={() => void handleDownload()}
              aria-label={t('download')}
              className="min-h-11 gap-1.5 px-3 text-xs md:min-h-8"
              data-testid="messenger-lightbox-download"
            >
              <ProjectIcon name="download" className="size-3.5" />
              <span className="sr-only sm:not-sr-only">{t('download')}</span>
            </Button>
          </div>
        </DialogHeader>

        {image ? (
          <div className="app-shell-scroll mt-2 flex max-h-[75vh] overflow-auto rounded-lg border border-border/70 bg-muted/30 p-2">
            {failed ? (
              <div className="m-auto flex flex-col items-center gap-2 py-12 text-xs text-muted-foreground">
                <ProjectIcon name="file" className="size-8" />
                <span>{t('downloadFailed')}</span>
              </div>
            ) : !objectUrl ? (
              <div aria-busy="true" className="m-auto py-8">
                <span className="sr-only">{t('loadingPreview')}</span>
                <Skeleton className="h-64 w-80 max-w-full rounded-lg" />
              </div>
            ) : (
              <img
                src={objectUrl}
                alt={image.filename}
                style={
                  zoom === 1
                    ? undefined
                    : { width: `${Math.round(zoom * 100)}%`, maxWidth: 'none' }
                }
                className={cn(
                  'm-auto h-auto rounded object-contain',
                  zoom === 1 && 'max-h-[70vh] w-auto max-w-full',
                )}
                data-testid="messenger-lightbox-image"
              />
            )}
          </div>
        ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function MessengerImageThumbnail({
  slug,
  channelId,
  attachment,
  compact = false,
  onOpenLightbox,
}: {
  slug: string;
  channelId: string;
  attachment: MessengerAttachmentView;
  compact?: boolean | undefined;
  onOpenLightbox: (image: LightboxImageState) => void;
}) {
  const t = useTranslations('messenger.attachments');
  const containerRef = useRef<HTMLDivElement>(null);
  const [inView, setInView] = useState(
    () => typeof window === 'undefined' || typeof IntersectionObserver === 'undefined',
  );
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (inView) return;
    const node = containerRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setInView(true);
          observer.disconnect();
        }
      },
      { rootMargin: '200px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [inView]);

  useEffect(() => {
    if (!inView) return;
    if (!isSafeMessengerInlineImage(attachment.contentType)) {
      setFailed(true);
      setObjectUrl(null);
      return;
    }
    let cancelled = false;
    let currentUrl: string | null = null;
    setFailed(false);
    setObjectUrl(null);

    void runWithThumbConcurrency(
      () => fetchMessengerAttachmentBlob(channelId, attachment.fileId, slug),
      () => cancelled,
    )
      .then((blob) => {
        if (cancelled || blob === null) return;
        const actualType = blob.type.trim().toLowerCase();
        if (actualType && !isSafeMessengerInlineImage(actualType)) {
          setFailed(true);
          return;
        }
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
  }, [inView, slug, channelId, attachment.fileId, attachment.contentType]);

  if (failed) {
    return (
      <div
        className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
        data-testid={`messenger-attachment-error-${attachment.fileId}`}
      >
        <ProjectIcon name="file" className="size-4 shrink-0" />
        <span className="truncate">{attachment.filename}</span>
      </div>
    );
  }

  if (!objectUrl) {
    return (
      <div ref={containerRef} aria-busy="true" className="inline-block">
        <span className="sr-only">{t('loadingPreview')}</span>
        <Skeleton className={cn('rounded-lg', compact ? 'size-12' : 'h-36 w-52 max-w-full')} />
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() =>
        onOpenLightbox({
          filename: attachment.filename,
          channelId,
          fileId: attachment.fileId,
          contentType: attachment.contentType,
        })
      }
      aria-label={t('openImage', { name: attachment.filename })}
      className={cn(
        'group/img relative overflow-hidden rounded-lg border border-border/70 bg-muted/30 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
        compact ? 'size-12 shrink-0 min-h-11 min-w-11' : 'flex max-w-xs items-center justify-center min-h-11 min-w-11',
      )}
      data-testid={`messenger-attachment-image-btn-${attachment.fileId}`}
    >
      <img
        src={objectUrl}
        alt={attachment.filename}
        loading="lazy"
        className={cn(
          compact ? 'size-full object-cover' : 'max-h-60 w-auto max-w-full object-contain',
        )}
        data-testid={`messenger-attachment-image-${attachment.fileId}`}
      />
    </button>
  );
}

export function MessengerFileCard({
  slug,
  channelId,
  attachment,
}: {
  slug: string;
  channelId: string;
  attachment: MessengerAttachmentView;
}) {
  const t = useTranslations('messenger.attachments');
  const locale: Locale = useLocale() === 'en' ? 'en' : 'vi';
  const [downloading, setDownloading] = useState(false);

  const handleDownload = async () => {
    setDownloading(true);
    try {
      const blob = await fetchMessengerAttachmentBlob(channelId, attachment.fileId, slug);
      triggerBlobDownload(blob, attachment.filename);
    } catch {
      toast(t('downloadFailed'), 'error');
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div
      className="flex max-w-sm items-center gap-2.5 rounded-lg border border-border/70 bg-background/80 px-3 py-2"
      data-testid={`messenger-attachment-file-${attachment.fileId}`}
    >
      <div className="flex size-9 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
        <ProjectIcon name="file" className="size-4" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-medium text-foreground">{attachment.filename}</p>
        <p className="text-xs tabular-nums text-muted-foreground">
          {formatFileSize(attachment.sizeBytes, locale)}
        </p>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        disabled={downloading}
        onClick={() => void handleDownload()}
        aria-label={t('downloadFile', { name: attachment.filename })}
        className="min-h-11 min-w-11 shrink-0 text-muted-foreground hover:text-foreground md:min-h-8 md:min-w-8"
        data-testid={`messenger-attachment-download-${attachment.fileId}`}
      >
        <ProjectIcon name="download" className="size-4" />
      </Button>
    </div>
  );
}

export function MessengerMessageAttachments({
  slug,
  channelId,
  attachments,
}: {
  slug: string;
  channelId: string;
  attachments: readonly MessengerAttachmentView[];
}) {
  const [lightbox, setLightbox] = useState<LightboxImageState | null>(null);
  if (attachments.length === 0) return null;

  const images = attachments.filter((att) => isSafeMessengerInlineImage(att.contentType));
  const files = attachments.filter((att) => !isSafeMessengerInlineImage(att.contentType));

  return (
    <div className="mt-2 space-y-2" data-testid="messenger-message-attachments">
      {images.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {images.map((att) => (
            <MessengerImageThumbnail
              key={att.fileId}
              slug={slug}
              channelId={channelId}
              attachment={att}
              onOpenLightbox={setLightbox}
            />
          ))}
        </div>
      ) : null}

      {files.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          {files.map((att) => (
            <MessengerFileCard
              key={att.fileId}
              slug={slug}
              channelId={channelId}
              attachment={att}
            />
          ))}
        </div>
      ) : null}

      <MessengerLightboxModal image={lightbox} slug={slug} onClose={() => setLightbox(null)} />
    </div>
  );
}

export function MessengerDraftAttachments({
  items,
  onRemove,
  testIdPrefix = 'messenger-composer',
}: {
  items: readonly MessengerDraftAttachment[];
  onRemove: (id: string) => void;
  testIdPrefix?: string | undefined;
}) {
  const t = useTranslations('messenger.attachments');
  const locale: Locale = useLocale() === 'en' ? 'en' : 'vi';
  if (items.length === 0) return null;

  return (
    <div
      className="flex flex-wrap gap-2 border-b border-border/60 px-2.5 py-2"
      data-testid={`${testIdPrefix}-draft-attachments`}
    >
      {items.map((item) => (
        <div
          key={item.id}
          className={cn(
            'relative flex max-w-52 items-center gap-2 rounded-lg border px-2 py-1.5 text-xs',
            item.status === 'error'
              ? 'border-destructive/50 bg-destructive/10 text-destructive'
              : 'border-border/70 bg-muted/40 text-foreground',
          )}
          data-testid={`${testIdPrefix}-draft-attachment-${item.id}`}
        >
          {item.previewUrl ? (
            <img
              src={item.previewUrl}
              alt={item.filename}
              className={cn('size-9 shrink-0 rounded object-cover', item.status === 'uploading' && 'opacity-50')}
            />
          ) : (
            <div className="flex size-9 shrink-0 items-center justify-center rounded bg-background text-muted-foreground">
              <ProjectIcon name="file" className="size-4" />
            </div>
          )}
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium">{item.filename}</p>
            <p className="truncate text-xs tabular-nums text-muted-foreground">
              {item.status === 'uploading'
                ? t('uploading')
                : item.status === 'error'
                  ? item.errorText ?? t('uploadFailed')
                  : formatFileSize(item.sizeBytes, locale)}
            </p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={() => onRemove(item.id)}
            aria-label={t('removeAttachment', { name: item.filename })}
            className="min-h-11 min-w-11 shrink-0 text-muted-foreground hover:text-foreground md:min-h-6 md:min-w-6"
            data-testid={`${testIdPrefix}-draft-remove-${item.id}`}
          >
            <NavIcon name="close" className="size-3.5" />
          </Button>
        </div>
      ))}
    </div>
  );
}
