// SPDX-License-Identifier: AGPL-3.0-only
// Sandboxed email HTML reader (docs/plan/ludy-mail.md section 7):
// - Never injects untrusted email HTML into the host DOM.
// - Renders pre-sanitized preview URL strictly inside <iframe sandbox="allow-popups allow-popups-to-escape-sandbox" referrerPolicy="no-referrer">.
// - Blocks remote images by default with explicit per-message user opt-in banner.
// - Safe plain-text fallback and sanitized attachment strip.
import { useEffect, useId, useMemo, useState } from 'react';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import { MailImageOffIcon, MailPaperclipIcon } from './mail-icons.tsx';
import { splitReplyQuote } from './mail-reply-quote.ts';
import {
  MAIL_SANDBOX_POLICY,
  formatAttachmentSize,
  isSafePreviewUrl,
  resolvePreviewUrl,
  sanitizeAttachmentFilename,
} from './mail-utils.ts';
import type { MailAttachmentView, MailMessageView } from './types.ts';

export interface MailMessageFrameProps {
  message: MailMessageView;
  allowRemoteImages?: boolean | undefined;
  sendingFinanceAttachmentId?: string | null | undefined;
  onAllowRemoteImagesChange?: ((messageId: string, allow: boolean) => void) | undefined;
  onDownloadAttachment?: ((attachment: MailAttachmentView) => void) | undefined;
  onPreviewAttachment?: ((attachment: MailAttachmentView) => void) | undefined;
  onSendAttachmentToFinance?: ((attachment: MailAttachmentView) => void) | undefined;
  quoteShowLabel?: string | undefined;
  quoteHideLabel?: string | undefined;
  className?: string | undefined;
}

export function MailMessageFrame({
  message,
  allowRemoteImages,
  sendingFinanceAttachmentId = null,
  onAllowRemoteImagesChange,
  onDownloadAttachment,
  onPreviewAttachment,
  onSendAttachmentToFinance,
  quoteShowLabel = 'Xem nội dung thư gốc',
  quoteHideLabel = 'Ẩn nội dung thư gốc',
  className,
}: MailMessageFrameProps) {
  const [allowedMessageIds, setAllowedMessageIds] = useState<Record<string, boolean>>({});
  const isControlled = allowRemoteImages !== undefined;
  const showRemoteImages = isControlled ? allowRemoteImages : Boolean(allowedMessageIds[message.id]);

  const previewUrl = resolvePreviewUrl(message, showRemoteImages);
  const hasDedicatedImagesUrl =
    showRemoteImages && isSafePreviewUrl(message.htmlPreviewWithImagesUrl);
  const frameCacheKey = `${message.id}:${showRemoteImages ? (hasDedicatedImagesUrl ? '1:signed' : '1:fallback') : '0'}`;
  const [loadedFrame, setLoadedFrame] = useState<{ cacheKey: string; url: string } | null>(null);
  useEffect(() => {
    if (!previewUrl) {
      setLoadedFrame(null);
    }
  }, [previewUrl]);
  const iframeSrc =
    previewUrl && loadedFrame && loadedFrame.cacheKey === frameCacheKey
      ? loadedFrame.url
      : previewUrl;
  // A quoted original repeats an email shown above in the conversation, so it starts folded.
  const reply = useMemo(
    () => (previewUrl ? null : splitReplyQuote(message.bodyText)),
    [message.bodyText, previewUrl],
  );
  const [quoteOpen, setQuoteOpen] = useState(false);
  const quoteId = useId();
  const visibleAttachments = message.attachments.filter((att) => !att.isInline);

  const toggleRemoteImages = (nextAllow: boolean) => {
    if (!isControlled) {
      setAllowedMessageIds((prev) => ({ ...prev, [message.id]: nextAllow }));
    }
    onAllowRemoteImagesChange?.(message.id, nextAllow);
  };

  return (
    <div className={cn('flex flex-col gap-3', className)} data-testid={`mail-message-frame-${message.id}`}>
      {message.hasRemoteImages && !showRemoteImages && (
        <Alert
          className="border-warning/40 bg-warning/10 text-foreground"
          data-testid="mail-remote-images-banner"
        >
          <MailImageOffIcon className="text-warning" />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-foreground">
            <span className="text-xs">Ảnh ngoài đang được chặn để bảo vệ quyền riêng tư</span>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => toggleRemoteImages(true)}
              data-testid="mail-show-remote-images-btn"
            >
              Hiển thị ảnh ngoài
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {message.hasRemoteImages && showRemoteImages && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/50 px-3 py-1.5 text-xs text-muted-foreground"
          data-testid="mail-remote-images-allowed-note"
        >
          <span>Đã hiển thị ảnh ngoài cho thư này.</span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => toggleRemoteImages(false)}
            data-testid="mail-hide-remote-images-btn"
          >
            Chặn lại ảnh ngoài
          </Button>
        </div>
      )}

      {iframeSrc ? (
        <iframe
          data-testid="mail-message-iframe"
          aria-label={`Nội dung email: ${message.subject.trim() || 'Không có tiêu đề'}`}
          src={iframeSrc}
          sandbox={MAIL_SANDBOX_POLICY}
          referrerPolicy="no-referrer"
          loading="lazy"
          onLoad={() => {
            setLoadedFrame((prev) =>
              prev && prev.cacheKey === frameCacheKey && prev.url === iframeSrc
                ? prev
                : { cacheKey: frameCacheKey, url: iframeSrc },
            );
          }}
          className="min-h-72 w-full rounded-lg border border-border bg-image-surface"
        />
      ) : (
        <div
          data-testid="mail-message-plaintext"
          className="rounded-lg border border-border bg-background p-4"
        >
          {(!reply || reply.note.trim()) && (
            <pre className="whitespace-pre-wrap break-words font-sans text-sm leading-relaxed text-foreground">
              {(reply ? reply.note : message.bodyText) || '(Thư không có nội dung văn bản)'}
            </pre>
          )}
          {reply && (
            <div className="mt-2 flex flex-col items-start gap-2">
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-expanded={quoteOpen}
                aria-controls={quoteOpen ? quoteId : undefined}
                onClick={() => setQuoteOpen((open) => !open)}
                data-testid={`mail-message-quote-btn-${message.id}`}
                className="max-md:min-h-11"
              >
                {quoteOpen ? quoteHideLabel : quoteShowLabel}
              </Button>
              {quoteOpen && (
                <pre
                  id={quoteId}
                  className="w-full whitespace-pre-wrap break-words font-sans text-sm leading-relaxed text-muted-foreground"
                  data-testid={`mail-message-quote-${message.id}`}
                >
                  {reply.quote}
                </pre>
              )}
            </div>
          )}
        </div>
      )}

      {visibleAttachments.length > 0 && (
        <section
          aria-label="Tệp đính kèm"
          data-testid="mail-attachments-strip"
          className="flex flex-col gap-2 rounded-lg border border-border bg-muted/30 p-3"
        >
          <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <MailPaperclipIcon className="size-3.5" />
            <span>Tệp đính kèm ({visibleAttachments.length})</span>
          </div>
          <ul className="flex flex-wrap gap-2">
            {visibleAttachments.map((att) => {
              const safeName = sanitizeAttachmentFilename(att.filename);
              const sizeText = formatAttachmentSize(att.sizeBytes);
              return (
                <li
                  key={att.id}
                  data-testid={`mail-attachment-item-${att.id}`}
                  className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-2 text-xs text-card-foreground"
                >
                  <div className="flex min-w-0 flex-col">
                    <span className="max-w-52 truncate font-medium text-foreground">{safeName}</span>
                    <span className="text-xs text-muted-foreground">{sizeText}</span>
                  </div>
                  {att.invoiceCandidate && !att.financeFileId && (
                    <Badge variant="secondary">Hóa đơn</Badge>
                  )}
                  {att.financeFileId && (
                    <Badge variant="success" data-testid={`mail-attachment-finance-sent-${att.id}`}>
                      Đã gửi sang Tài chính
                    </Badge>
                  )}
                  <div className="flex flex-wrap items-center gap-1">
                    {onPreviewAttachment && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => onPreviewAttachment(att)}
                        data-testid={`mail-attachment-preview-${att.id}`}
                        className="max-md:min-h-11"
                      >
                        Xem
                      </Button>
                    )}
                    {onDownloadAttachment && (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => onDownloadAttachment(att)}
                        data-testid={`mail-attachment-download-${att.id}`}
                        className="max-md:min-h-11"
                      >
                        Tải xuống
                      </Button>
                    )}
                    {!att.financeFileId && onSendAttachmentToFinance && (
                      <Button
                        type="button"
                        size="xs"
                        variant={att.invoiceCandidate ? 'secondary' : 'ghost'}
                        loading={sendingFinanceAttachmentId === att.id}
                        disabled={sendingFinanceAttachmentId === att.id}
                        onClick={() => onSendAttachmentToFinance(att)}
                        data-testid={`mail-attachment-finance-${att.id}`}
                        className="max-md:min-h-11"
                      >
                        {att.invoiceCandidate ? 'Gửi hóa đơn sang Tài chính' : 'Gửi sang Tài chính'}
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
