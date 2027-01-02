// SPDX-License-Identifier: AGPL-3.0-only
// Attachment Finder panel for Ludy Mail (#13558): lists non-inline attachments across the active mailbox
// with search, invoice-candidate badge, thread jump, and authenticated download.
import { useTranslations } from 'use-intl';
import type { MailAttachmentFinderItem } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@ludy/ui/components/empty';
import { Input } from '@ludy/ui/components/input';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { MailArrowLeftIcon, MailPaperclipIcon } from './mail-icons.tsx';
import {
  formatAttachmentSize,
  formatMailTimestamp,
  sanitizeAttachmentFilename,
} from './mail-utils.ts';

export interface MailAttachmentsPanelProps {
  items: readonly MailAttachmentFinderItem[];
  loading?: boolean | undefined;
  error?: string | null | undefined;
  /** The error is about the next page only, so the listed files are still current. */
  nextPageFailed?: boolean | undefined;
  onRetry?: (() => void) | undefined;
  hasMore?: boolean | undefined;
  loadingMore?: boolean | undefined;
  /** Any read of the list is running; loading more then would cancel it. */
  fetching?: boolean | undefined;
  onLoadMore?: (() => void) | undefined;
  downloadingId?: string | null | undefined;
  sendingFinanceId?: string | null | undefined;
  search: string;
  onSearchChange: (next: string) => void;
  onOpenThread: (threadId: string) => void;
  onDownload: (item: MailAttachmentFinderItem) => void;
  onSendToFinance?: ((item: MailAttachmentFinderItem) => void) | undefined;
  onBack: () => void;
}

export function MailAttachmentsPanel({
  items,
  loading = false,
  error = null,
  nextPageFailed = false,
  onRetry,
  hasMore = false,
  loadingMore = false,
  fetching = false,
  onLoadMore,
  downloadingId = null,
  sendingFinanceId = null,
  search,
  onSearchChange,
  onOpenThread,
  onDownload,
  onSendToFinance,
  onBack,
}: MailAttachmentsPanelProps) {
  const t = useTranslations('ludyMail');

  return (
    <section
      aria-label={t('attachmentsTitle')}
      data-testid="mail-attachments-panel"
      className="flex h-full min-h-0 flex-1 flex-col bg-background text-foreground"
    >
      <header className="flex flex-col gap-3 border-b border-border bg-card px-4 py-3 text-card-foreground">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onBack}
              data-testid="mail-attachments-back-btn"
              className="max-md:min-h-11"
            >
              <MailArrowLeftIcon />
              <span>{t('attachmentsBackToInbox')}</span>
            </Button>
            <div className="min-w-0">
              <h2 className="truncate text-base font-semibold text-foreground">{t('attachmentsTitle')}</h2>
              <p className="truncate text-xs text-muted-foreground">{t('attachmentsSubtitle')}</p>
            </div>
          </div>
          <Badge variant="secondary" className="tabular-nums">
            {hasMore ? `${items.length}+` : items.length}
          </Badge>
        </div>

        <div className="relative flex items-center">
          <NavIcon
            name="search"
            className="pointer-events-none absolute left-2.5 size-4 text-muted-foreground"
          />
          <Input
            type="search"
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder={t('attachmentsSearchPlaceholder')}
            aria-label={t('attachmentsSearchAria')}
            data-testid="mail-attachments-search-input"
            className="pl-8"
          />
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-4 group-data-[vy-dock-floating=true]/main:pb-20 group-data-[vy-dock-floating=true]/main:scroll-pb-20">
        {loading ? (
          <div className="space-y-2" data-testid="mail-attachments-loading">
            <div className="h-14 animate-pulse rounded-xl bg-muted/60" />
            <div className="h-14 animate-pulse rounded-xl bg-muted/60" />
          </div>
        ) : items.length === 0 && error ? (
          <Alert variant="destructive" data-testid="mail-attachments-error">
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span>{error}</span>
              {onRetry && (
                <Button type="button" size="sm" variant="outline" onClick={onRetry} className="max-md:min-h-11">
                  {t('attachmentsRetry')}
                </Button>
              )}
            </AlertDescription>
          </Alert>
        ) : items.length === 0 ? (
          <Empty data-testid="mail-attachments-empty">
            <EmptyHeader>
              <EmptyTitle>{t('attachmentsTitle')}</EmptyTitle>
              <EmptyDescription>{t('attachmentsEmpty')}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <>
            <ul className="space-y-2" data-testid="mail-attachments-list">
              {items.map((item) => {
                const safeName = sanitizeAttachmentFilename(item.filename);
                const isDownloading = downloadingId === item.id;
                return (
                  <li
                    key={item.id}
                    data-testid={`mail-attachment-finder-row-${item.id}`}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-3.5 py-3 text-sm text-card-foreground"
                  >
                    <div className="flex min-w-0 flex-1 items-start gap-2.5">
                      <MailPaperclipIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="truncate font-medium text-foreground">{safeName}</span>
                          <span className="text-xs text-muted-foreground">
                            ({formatAttachmentSize(item.sizeBytes)})
                          </span>
                          {item.invoiceCandidate && !item.financeFileId && (
                            <Badge variant="secondary">{t('invoiceBadge')}</Badge>
                          )}
                          {item.financeFileId && (
                            <Badge
                              variant="success"
                              data-testid={`mail-attachment-finder-finance-sent-${item.id}`}
                            >
                              {t('financeSentBadge')}
                            </Badge>
                          )}
                        </div>
                        <div className="truncate text-xs text-muted-foreground">
                          {item.threadSubject || t('sendConfirmNoSubject')} - {item.fromName || item.fromAddress}
                        </div>
                        <div className="text-xs tabular-nums text-muted-foreground">
                          {formatMailTimestamp(item.sentAt ?? item.createdAt)}
                        </div>
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {!item.financeFileId && onSendToFinance && (
                        <Button
                          type="button"
                          size="sm"
                          variant={item.invoiceCandidate ? 'secondary' : 'ghost'}
                          loading={sendingFinanceId === item.id}
                          disabled={sendingFinanceId === item.id}
                          onClick={() => onSendToFinance(item)}
                          data-testid={`mail-attachment-finder-finance-${item.id}`}
                          className="max-md:min-h-11"
                        >
                          {item.invoiceCandidate ? t('financeSendInvoiceBtn') : t('financeSendAttachmentBtn')}
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => onOpenThread(item.threadId)}
                        data-testid={`mail-attachment-open-thread-${item.id}`}
                        className="max-md:min-h-11"
                      >
                        {t('attachmentsOpenThread')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        loading={isDownloading}
                        onClick={() => onDownload(item)}
                        data-testid={`mail-attachment-finder-download-${item.id}`}
                        className="max-md:min-h-11"
                      >
                        {isDownloading ? t('attachmentsDownloading') : t('attachmentsDownload')}
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
            {error && (
              <Alert variant="destructive" data-testid="mail-attachments-error" className="mt-3">
                <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                  <span>{error}</span>
                  {onRetry && !nextPageFailed && (
                    <Button type="button" size="sm" variant="outline" onClick={onRetry} className="max-md:min-h-11">
                      {t('attachmentsRetry')}
                    </Button>
                  )}
                </AlertDescription>
              </Alert>
            )}
            {hasMore && onLoadMore && (!error || nextPageFailed) && (
              <div className="mt-3 flex justify-center">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  loading={loadingMore}
                  disabled={loadingMore || fetching}
                  onClick={onLoadMore}
                  data-testid="mail-attachments-load-more"
                  className="max-md:min-h-11"
                >
                  {loadingMore ? t('loadingMore') : t('attachmentsLoadMore')}
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
