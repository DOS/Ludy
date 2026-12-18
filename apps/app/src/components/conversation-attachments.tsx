// SPDX-License-Identifier: AGPL-3.0-only
// Customer conversation attachments UI (#2357, #9833): renders stored images, voice notes (audio player with duration),
// short videos (video player with poster), and PDF/Office document chips (name, size, download; never rendered inline),
// plus clear refusal cards for oversize or unsupported inbound attachments.
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'use-intl';
import type { ConversationAttachmentView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import type { Locale } from '../i18n/locale.ts';
import { client, errorMessage, fetchConversationImage } from '../lib/api.ts';
import { triggerBlobDownload } from '../lib/attachments.ts';
import { getConfig } from '../lib/auth.ts';
import { TOUCH_BUTTON } from '../lib/conversation-touch.ts';
import { formatFileSize } from '../lib/format.ts';
import { ErrorText } from './ui.tsx';

// Auto-load audio/video blobs up to 2 MiB on thread open; larger media loads on click so opening a thread never pulls 20 MiB eagerly.
const AUTO_LOAD_MEDIA_MAX_BYTES = 2 * 1024 * 1024;

// Static theme-aware poster SVG for <video poster=...> so every customer video shows a clean frame before metadata loads.
const VIDEO_POSTER_DATA_URI =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180"><rect width="320" height="180" fill="Canvas"/><circle cx="160" cy="90" r="28" fill="CanvasText" fill-opacity="0.14"/><polygon points="151,76 151,104 177,90" fill="CanvasText" fill-opacity="0.78"/></svg>',
  );

export function formatAttachmentDuration(seconds: number | null | undefined): string | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return null;
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function attachmentFileTypeBadge(contentType: string | null | undefined): string {
  switch (contentType) {
    case 'application/pdf':
      return 'PDF';
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      return 'DOCX';
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
      return 'XLSX';
    case 'application/vnd.openxmlformats-officedocument.presentationml.presentation':
      return 'PPTX';
    default:
      return 'FILE';
  }
}

const ALLOWED_EXT_BY_TYPE: Record<string, readonly string[]> = {
  'image/jpeg': ['jpg', 'jpeg'],
  'image/png': ['png'],
  'image/webp': ['webp'],
  'image/gif': ['gif'],
  'audio/ogg': ['ogg', 'oga', 'opus'],
  'audio/mpeg': ['mp3'],
  'audio/mp4': ['m4a', 'mp4'],
  'audio/aac': ['aac'],
  'audio/wav': ['wav'],
  'audio/webm': ['webm'],
  'audio/amr': ['amr'],
  'video/mp4': ['mp4', 'm4v'],
  'video/webm': ['webm'],
  'video/quicktime': ['mov'],
  'video/3gpp': ['3gp', '3gpp'],
  'application/pdf': ['pdf'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['xlsx'],
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': ['pptx'],
};

export function defaultDownloadFilename(attachment: ConversationAttachmentView): string {
  const allowed = (attachment.contentType && ALLOWED_EXT_BY_TYPE[attachment.contentType]) || null;
  const canonicalExt = allowed?.[0] ?? 'bin';
  // Strip control, zero-width, Unicode bidi overrides, and path separators from untrusted customer filenames.
  const cleaned = (attachment.fileName ?? '')
    // oxlint-disable-next-line no-control-regex
    .replaceAll(/[\u0000-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff/\\]+/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');
  if (cleaned === '') return `${attachment.mediaKind}.${canonicalExt}`;
  const extMatch = /\.([a-z0-9]{1,10})$/i.exec(cleaned);
  const actualExt = extMatch?.[1]?.toLowerCase() ?? '';
  if (allowed && actualExt !== '' && allowed.includes(actualExt)) return cleaned;
  return `${cleaned}.${canonicalExt}`;
}

function useAttachmentObjectUrl(attachmentId: string, mediaKind: ConversationAttachmentView['mediaKind'], enabled: boolean) {
  const query = useQuery({
    queryKey: [mediaKind === 'image' ? 'conversation-image' : 'conversation-attachment', attachmentId],
    queryFn: () => fetchConversationImage(attachmentId),
    enabled,
    staleTime: Infinity,
    retry: false,
  });
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!query.data) {
      setUrl(null);
      return;
    }
    const next = URL.createObjectURL(query.data);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [query.data]);
  return { url, isLoading: query.isLoading, isError: query.isError };
}

function useAttachmentDownload(attachment: ConversationAttachmentView) {
  return useMutation({
    mutationFn: async () => {
      const blob = await fetchConversationImage(attachment.id, { download: true });
      triggerBlobDownload(blob, defaultDownloadFilename(attachment));
    },
  });
}

function RefusedAttachment({ attachment }: { attachment: ConversationAttachmentView }) {
  const t = useTranslations('conversations.attachment');
  const reason =
    attachment.failureCode === 'TOO_LARGE'
      ? t('refusedTooLarge')
      : attachment.failureCode === 'UNSUPPORTED_TYPE'
        ? t('refusedUnsupported')
        : t('refusedGeneric');
  return (
    <div
      role="status"
      className="flex flex-col gap-0.5 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
      data-testid="conversation-attachment-refused"
      data-failure-code={attachment.failureCode ?? 'FAILED'}
    >
      {attachment.fileName && <span className="truncate font-medium text-foreground">{attachment.fileName}</span>}
      <span>{reason}</span>
    </div>
  );
}

function ImageAttachment({ attachment, enabled }: { attachment: ConversationAttachmentView; enabled: boolean }) {
  const t = useTranslations('conversations');
  const { url } = useAttachmentObjectUrl(attachment.id, 'image', enabled);
  if (!url) return null;
  return (
    <img
      src={url}
      alt={attachment.fileName || t('imageAlt')}
      width={attachment.width ?? undefined}
      height={attachment.height ?? undefined}
      loading="lazy"
      className="h-auto max-h-72 w-auto max-w-full rounded-md border border-border"
      data-testid="conversation-image"
    />
  );
}

function AttachmentAiSection({
  attachment,
  aiOn,
  canWrite,
  onAiRequested,
}: {
  attachment: ConversationAttachmentView;
  aiOn: boolean;
  canWrite: boolean;
  onAiRequested?: (() => void) | undefined;
}) {
  const t = useTranslations('conversations.attachment');
  const [queuedSince, setQueuedSince] = useState<number | null>(null);
  const onAiRequestedRef = useRef(onAiRequested);
  useEffect(() => {
    onAiRequestedRef.current = onAiRequested;
  }, [onAiRequested]);
  const requestAi = useMutation({
    mutationFn: (retry: boolean) =>
      client.conversations.attachmentAiRequest({ attachmentId: attachment.id, ...(retry ? { retry: true } : {}) }),
    onSuccess: (res) => {
      if (res.queued) setQueuedSince(Date.now());
      onAiRequestedRef.current?.();
    },
  });
  useEffect(() => {
    if (queuedSince === null) return;
    // Once server reflects requested/ready, server state + SSE stream hint take over.
    if (attachment.aiState === 'ready' || attachment.aiState === 'requested') {
      setQueuedSince(null);
      return;
    }
    const poll = setInterval(() => {
      onAiRequestedRef.current?.();
    }, 2_000);
    // Bound optimistic pending state so a fast retry returning straight to failed never traps the UI in a skeleton.
    const remaining = Math.max(0, 15_000 - (Date.now() - queuedSince));
    const cap = setTimeout(() => {
      setQueuedSince(null);
      onAiRequestedRef.current?.();
    }, remaining);
    return () => {
      clearInterval(poll);
      clearTimeout(cap);
    };
  }, [queuedSince, attachment.aiState]);

  const isAudio = attachment.mediaKind === 'audio';
  if (attachment.aiState === 'ready' && attachment.aiNote) {
    return (
      <DisclosureCard
        title={isAudio ? t('transcriptTitle') : t('summaryTitle')}
        badge={
          <Badge variant="secondary" data-testid="conversation-attachment-ai-badge">
            {t('aiTaintedBadge')}
          </Badge>
        }
        className="mt-1"
        data-testid="conversation-attachment-ai-card"
      >
        <p className="whitespace-pre-wrap break-words text-sm text-foreground" data-testid="conversation-attachment-ai-note">
          {attachment.aiNote}
        </p>
        <p className="mt-2 text-xs text-muted-foreground">{t('aiDisclaimer')}</p>
      </DisclosureCard>
    );
  }
  if (attachment.aiState === 'requested' || requestAi.isPending || queuedSince !== null) {
    return (
      <div
        className="mt-1 space-y-1.5 rounded-lg border border-border/70 bg-muted/30 px-3 py-2"
        aria-busy="true"
        data-testid="conversation-attachment-ai-pending"
      >
        <Skeleton className="h-3.5 w-3/4 rounded" />
        <Skeleton className="h-3.5 w-1/2 rounded" />
        <span className="sr-only">{isAudio ? t('transcriptPending') : t('summaryPending')}</span>
      </div>
    );
  }
  if (attachment.aiState === 'failed') {
    if (attachment.aiErrorCode === 'AI_OFF' && !aiOn) return null;
    const errorKey =
      attachment.aiErrorCode === 'AI_BUDGET' || attachment.aiErrorCode === 'AI_LIMIT'
        ? 'aiErrorBudget'
        : attachment.aiErrorCode === 'AI_OFF'
          ? 'aiErrorOff'
          : attachment.aiErrorCode === 'EMPTY_TRANSCRIPT'
            ? 'aiErrorEmptyAudio'
            : attachment.aiErrorCode === 'EMPTY_DOCUMENT'
              ? 'aiErrorEmptyFile'
              : attachment.aiErrorCode === 'SUMMARY_REFUSED'
                ? 'aiErrorRefused'
                : 'aiErrorGeneric';
    return (
      <div
        role="status"
        className="mt-1 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
        data-testid="conversation-attachment-ai-failed"
        data-ai-error-code={attachment.aiErrorCode ?? 'AI_ERROR'}
      >
        <span>{t(errorKey)}</span>
        {aiOn && canWrite && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={cn('shrink-0 text-xs', TOUCH_BUTTON)}
            onClick={() => requestAi.mutate(true)}
            data-testid="conversation-attachment-ai-retry"
          >
            {t('aiRetry')}
          </Button>
        )}
        {requestAi.error && <ErrorText>{errorMessage(requestAi.error)}</ErrorText>}
      </div>
    );
  }
  if (!aiOn || !canWrite) return null;
  return (
    <div className="mt-1 flex flex-col gap-1">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className={cn('self-start text-xs', TOUCH_BUTTON)}
        onClick={() => requestAi.mutate(false)}
        data-testid="conversation-attachment-ai-request"
      >
        {isAudio ? t('transcribeAction') : t('summarizeAction')}
      </Button>
      {requestAi.error && <ErrorText>{errorMessage(requestAi.error)}</ErrorText>}
    </div>
  );
}

function AudioAttachment({
  attachment,
  enabled,
  aiOn,
  canWrite,
  onAiRequested,
}: {
  attachment: ConversationAttachmentView;
  enabled: boolean;
  aiOn: boolean;
  canWrite: boolean;
  onAiRequested?: (() => void) | undefined;
}) {
  const t = useTranslations('conversations.attachment');
  const locale = useLocale() as Locale;
  const autoLoad = enabled && (attachment.sizeBytes === null || attachment.sizeBytes <= AUTO_LOAD_MEDIA_MAX_BYTES);
  const [requested, setRequested] = useState(false);
  const [measuredDuration, setMeasuredDuration] = useState<number | null>(null);
  const shouldLoad = enabled && (autoLoad || requested);
  const { url, isLoading, isError } = useAttachmentObjectUrl(attachment.id, 'audio', shouldLoad);
  const download = useAttachmentDownload(attachment);
  const durationLabel = formatAttachmentDuration(attachment.durationSeconds ?? measuredDuration);
  const sizeLabel = attachment.sizeBytes !== null ? formatFileSize(attachment.sizeBytes, locale) : null;
  const label = attachment.fileName || t('audioLabel');

  return (
    <div
      className="flex w-full min-w-56 max-w-sm flex-col gap-1.5 rounded-lg border border-border bg-background/80 p-2.5"
      data-testid="conversation-audio-card"
    >
      <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="truncate font-medium text-foreground">{label}</span>
        <span className="shrink-0 tabular-nums">
          {[durationLabel, sizeLabel].filter(Boolean).join(' · ')}
        </span>
      </div>
      {url ? (
        <audio
          controls
          preload="metadata"
          src={url}
          aria-label={t('audioPlayerAria', { name: label })}
          className="min-h-11 w-full"
          data-testid="conversation-audio"
          onLoadedMetadata={(e) => {
            const dur = e.currentTarget.duration;
            if (Number.isFinite(dur) && dur >= 0) setMeasuredDuration(dur);
          }}
        />
      ) : isLoading ? (
        <div className="flex min-h-11 items-center gap-2 text-xs text-muted-foreground" aria-busy="true">
          <Skeleton className="h-9 w-full rounded-md" />
          <span className="sr-only">{t('loading')}</span>
        </div>
      ) : isError ? (
        <span className="text-xs text-muted-foreground">{t('loadFailed')}</span>
      ) : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={cn('self-start', TOUCH_BUTTON)}
          onClick={() => setRequested(true)}
          data-testid="conversation-audio-load"
        >
          {t('playAudio')}
        </Button>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className={cn('text-xs', TOUCH_BUTTON)}
          loading={download.isPending}
          aria-label={t('downloadAria', { name: label })}
          onClick={() => download.mutate()}
          data-testid="conversation-attachment-download"
        >
          {t('download')}
        </Button>
      </div>
      {download.error && <ErrorText>{errorMessage(download.error)}</ErrorText>}
      <AttachmentAiSection attachment={attachment} aiOn={aiOn} canWrite={canWrite} onAiRequested={onAiRequested} />
    </div>
  );
}

function VideoAttachment({ attachment, enabled }: { attachment: ConversationAttachmentView; enabled: boolean }) {
  const t = useTranslations('conversations.attachment');
  const locale = useLocale() as Locale;
  const autoLoad = enabled && (attachment.sizeBytes === null || attachment.sizeBytes <= AUTO_LOAD_MEDIA_MAX_BYTES);
  const [requested, setRequested] = useState(false);
  const [measuredDuration, setMeasuredDuration] = useState<number | null>(null);
  const shouldLoad = enabled && (autoLoad || requested);
  const { url, isLoading, isError } = useAttachmentObjectUrl(attachment.id, 'video', shouldLoad);
  const download = useAttachmentDownload(attachment);
  const durationLabel = formatAttachmentDuration(attachment.durationSeconds ?? measuredDuration);
  const sizeLabel = attachment.sizeBytes !== null ? formatFileSize(attachment.sizeBytes, locale) : null;
  const label = attachment.fileName || t('videoLabel');

  return (
    <div
      className="flex w-full max-w-sm flex-col gap-1.5 rounded-lg border border-border bg-background/80 p-2"
      data-testid="conversation-video-card"
    >
      {url ? (
        <video
          controls
          preload="metadata"
          playsInline
          poster={VIDEO_POSTER_DATA_URI}
          src={url}
          aria-label={t('videoPlayerAria', { name: label })}
          className="max-h-72 w-full rounded-md border border-border bg-muted"
          data-testid="conversation-video"
          onLoadedMetadata={(e) => {
            const dur = e.currentTarget.duration;
            if (Number.isFinite(dur) && dur >= 0) setMeasuredDuration(dur);
          }}
        />
      ) : (
        <div className="relative flex aspect-video w-full flex-col items-center justify-center gap-2 overflow-hidden rounded-md border border-border bg-muted/60">
          <img src={VIDEO_POSTER_DATA_URI} alt="" aria-hidden="true" className="absolute inset-0 size-full object-cover" />
          <div className="relative z-10 flex flex-col items-center gap-1.5 px-3 text-center">
            {isLoading ? (
              <div className="flex items-center gap-2 rounded-md bg-background/90 px-3 py-1.5 text-xs text-foreground" aria-busy="true">
                <Skeleton className="h-3.5 w-24 rounded" />
                <span className="sr-only">{t('loading')}</span>
              </div>
            ) : isError ? (
              <span className="rounded-md bg-background/90 px-3 py-1.5 text-xs text-muted-foreground">{t('loadFailed')}</span>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className={cn(TOUCH_BUTTON)}
                onClick={() => setRequested(true)}
                data-testid="conversation-video-load"
              >
                {t('playVideo')}
              </Button>
            )}
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span className="truncate font-medium text-foreground">{label}</span>
        <div className="flex items-center gap-2">
          <span className="tabular-nums">{[durationLabel, sizeLabel].filter(Boolean).join(' · ')}</span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className={cn('text-xs', TOUCH_BUTTON)}
            loading={download.isPending}
            aria-label={t('downloadAria', { name: label })}
            onClick={() => download.mutate()}
            data-testid="conversation-attachment-download"
          >
            {t('download')}
          </Button>
        </div>
      </div>
      {download.error && <ErrorText>{errorMessage(download.error)}</ErrorText>}
    </div>
  );
}

function FileAttachment({
  attachment,
  aiOn,
  canWrite,
  onAiRequested,
}: {
  attachment: ConversationAttachmentView;
  aiOn: boolean;
  canWrite: boolean;
  onAiRequested?: (() => void) | undefined;
}) {
  const t = useTranslations('conversations.attachment');
  const locale = useLocale() as Locale;
  const download = useAttachmentDownload(attachment);
  const label = defaultDownloadFilename(attachment);
  const sizeLabel = attachment.sizeBytes !== null ? formatFileSize(attachment.sizeBytes, locale) : null;
  const badge = attachmentFileTypeBadge(attachment.contentType);

  return (
    <div
      className="flex w-full max-w-sm flex-col gap-1.5 rounded-lg border border-border bg-background/80 px-3 py-2"
      data-testid="conversation-file-chip"
    >
      <div className="flex items-center justify-between gap-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <Badge variant="outline" className="shrink-0 font-mono text-xs">
            {badge}
          </Badge>
          <div className="min-w-0">
            <p className="truncate text-sm font-medium text-foreground">{label}</p>
            {sizeLabel && <p className="text-xs tabular-nums text-muted-foreground">{sizeLabel}</p>}
          </div>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={cn('shrink-0', TOUCH_BUTTON)}
          loading={download.isPending}
          aria-label={t('downloadAria', { name: label })}
          onClick={() => download.mutate()}
          data-testid="conversation-attachment-download"
        >
          {t('download')}
        </Button>
      </div>
      {download.error && <ErrorText>{errorMessage(download.error)}</ErrorText>}
      <AttachmentAiSection attachment={attachment} aiOn={aiOn} canWrite={canWrite} onAiRequested={onAiRequested} />
    </div>
  );
}

export function MessageAttachment({
  attachment,
  enabled = true,
  aiOn,
  canWrite = false,
  onAiRequested,
}: {
  attachment: ConversationAttachmentView;
  enabled?: boolean | undefined;
  aiOn?: boolean | undefined;
  canWrite?: boolean | undefined;
  onAiRequested?: (() => void) | undefined;
}) {
  const effectiveAiOn = aiOn ?? getConfig().aiEnabled === true;
  if (attachment.state === 'failed') {
    return <RefusedAttachment attachment={attachment} />;
  }
  switch (attachment.mediaKind) {
    case 'audio':
      return <AudioAttachment attachment={attachment} enabled={enabled} aiOn={effectiveAiOn} canWrite={canWrite} onAiRequested={onAiRequested} />;
    case 'video':
      return <VideoAttachment attachment={attachment} enabled={enabled} />;
    case 'file':
      return <FileAttachment attachment={attachment} aiOn={effectiveAiOn} canWrite={canWrite} onAiRequested={onAiRequested} />;
    case 'image':
    default:
      return <ImageAttachment attachment={attachment} enabled={enabled} />;
  }
}
