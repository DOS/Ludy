// SPDX-License-Identifier: AGPL-3.0-only
// CSP-safe printable thread view dialog for Ludy Mail (#13864).
// Renders strictly plain text and sanitized metadata via React JSX (zero raw HTML injection,
// zero remote tracking images, zero inline scripts).
// Reuses `.note-print-sheet` A4 portrait rules from apps/app/src/styles.css so printing hides app chrome
// without modifying shared shell stylesheets.
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { usePrintInLight } from '../../lib/print.ts';
import { MailPrintIcon } from './mail-icons.tsx';
import {
  formatAttachmentSize,
  formatMailAddress,
  sanitizeAttachmentFilename,
} from './mail-utils.ts';
import type { MailThreadDetailView } from './types.ts';

/**
 * Formats an ISO timestamp with a full 4-digit year (`dd/MM/yyyy HH:mm`) for
 * accounting/audit print archives where omitting the year is ambiguous.
 */
export function formatMailPrintTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export interface MailThreadPrintLabels {
  title: string;
  description: string;
  printAction: string;
  close: string;
  noSubject: string;
  emptyBody: string;
  emptyRecipients: string;
  safeNote: string;
  mailboxLabel: string;
  messagesCountLabel: string;
  fromLabel: string;
  toLabel: string;
  ccLabel: string;
  replyToLabel: string;
  attachmentsLabel: string;
  invoiceBadge: string;
  draftBadge: string;
  queuedBadge: string;
  sendingBadge: string;
  failedBadge: string;
  ambiguousBadge: string;
}

const DEFAULT_PRINT_LABELS: MailThreadPrintLabels = {
  title: 'In hội thoại email',
  description: 'Bản in sạch dạng văn bản thuần để lưu trữ kế toán hoặc lưu PDF.',
  printAction: 'In / Lưu PDF',
  close: 'Đóng',
  noSubject: '(Không có tiêu đề)',
  emptyBody: '(Thư không có nội dung văn bản)',
  emptyRecipients: '(trống)',
  safeNote: 'Bản in chỉ hiển thị thông tin tiêu đề, nội dung văn bản thuần và danh sách tệp đính kèm. Mã HTML gốc và ảnh ngoài được lược bỏ để đảm bảo an toàn.',
  mailboxLabel: 'Hộp thư',
  messagesCountLabel: 'Số thư',
  fromLabel: 'Từ',
  toLabel: 'Đến',
  ccLabel: 'Cc',
  replyToLabel: 'Reply-To',
  attachmentsLabel: 'Tệp đính kèm',
  invoiceBadge: 'Hóa đơn',
  draftBadge: 'Nháp',
  queuedBadge: 'Đang chờ gửi',
  sendingBadge: 'Đang gửi',
  failedBadge: 'Gửi lỗi',
  ambiguousBadge: 'Chưa rõ trạng thái',
};

export interface MailThreadPrintDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  thread: MailThreadDetailView;
  mailboxEmail?: string | undefined;
  labels?: Partial<MailThreadPrintLabels> | undefined;
  onPrint?: (() => void) | undefined;
}

export function MailThreadPrintDialog({
  open,
  onOpenChange,
  thread,
  mailboxEmail,
  labels,
  onPrint,
}: MailThreadPrintDialogProps) {
  usePrintInLight();
  const l: MailThreadPrintLabels = { ...DEFAULT_PRINT_LABELS, ...labels };
  const subjectText = thread.subject.trim() || l.noSubject;

  const triggerPrint = () => {
    if (onPrint) {
      onPrint();
      return;
    }
    if (typeof window !== 'undefined' && typeof window.print === 'function') {
      window.print();
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={l.close}
        className="max-h-[90dvh] max-w-4xl overflow-y-auto print:static print:max-h-none print:max-w-none print:translate-x-0 print:translate-y-0 print:overflow-visible print:border-0 print:p-0 print:shadow-none print:ring-0"
        data-testid="mail-print-dialog"
      >
        <DialogHeader className="print:hidden">
          <DialogTitle>{l.title}</DialogTitle>
          <DialogDescription>{l.description}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-end gap-2 print:hidden">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => onOpenChange(false)}
              data-testid="mail-print-close-btn"
            >
              {l.close}
            </Button>
            <Button
              type="button"
              className="min-h-11"
              onClick={triggerPrint}
              data-testid="mail-print-trigger-btn"
            >
              <MailPrintIcon />
              <span>{l.printAction}</span>
            </Button>
          </div>

          <article
            className="note-print-sheet space-y-4 rounded-lg border border-border bg-background p-6 text-sm text-foreground print:rounded-none print:border-0 print:p-0"
            aria-label={subjectText}
            data-testid="mail-print-sheet"
          >
            <header className="space-y-2 border-b border-border pb-3">
              <h2 className="text-xl font-bold tracking-tight text-foreground" data-testid="mail-print-subject">
                {subjectText}
              </h2>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                {mailboxEmail && (
                  <span>
                    {l.mailboxLabel}: {mailboxEmail}
                  </span>
                )}
                <span>
                  {l.messagesCountLabel}: {thread.messages.length}
                </span>
              </div>
              <p className="text-xs text-muted-foreground" data-testid="mail-print-safe-note">
                {l.safeNote}
              </p>
            </header>

            <div className="space-y-4" data-testid="mail-print-messages">
              {thread.messages.map((msg) => {
                const visibleAttachments = msg.attachments.filter((att) => !att.isInline);
                return (
                  <section
                    key={msg.id}
                    data-testid={`mail-print-message-${msg.id}`}
                    className="space-y-2.5 rounded-lg border border-border p-4 break-inside-avoid print:rounded-none"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border/70 pb-2 text-xs">
                      <div className="space-y-0.5 text-foreground">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-semibold">
                            {l.fromLabel}: {formatMailAddress(msg.from)}
                          </span>
                          {msg.status === 'draft' && <Badge variant="outline">{l.draftBadge}</Badge>}
                          {msg.status === 'queued' && <Badge variant="secondary">{l.queuedBadge}</Badge>}
                          {msg.status === 'sending' && <Badge variant="secondary">{l.sendingBadge}</Badge>}
                          {msg.status === 'failed' && <Badge variant="destructive">{l.failedBadge}</Badge>}
                          {msg.status === 'ambiguous' && <Badge variant="warning">{l.ambiguousBadge}</Badge>}
                        </div>
                        <div className="text-muted-foreground">
                          {l.toLabel}: {msg.to.map(formatMailAddress).join(', ') || l.emptyRecipients}
                        </div>
                        {msg.cc.length > 0 && (
                          <div className="text-muted-foreground">
                            {l.ccLabel}: {msg.cc.map(formatMailAddress).join(', ')}
                          </div>
                        )}
                        {msg.replyTo && msg.replyTo.length > 0 && (
                          <div className="text-muted-foreground">
                            {l.replyToLabel}: {msg.replyTo.map(formatMailAddress).join(', ')}
                          </div>
                        )}
                      </div>
                      <span className="shrink-0 tabular-nums text-muted-foreground">
                        {formatMailPrintTimestamp(msg.sentAt)}
                      </span>
                    </div>

                    <pre className="whitespace-pre-wrap break-words font-sans text-sm leading-relaxed text-foreground">
                      {msg.bodyText || l.emptyBody}
                    </pre>

                    {visibleAttachments.length > 0 && (
                      <div className="border-t border-border/70 pt-2 text-xs text-muted-foreground">
                        <div className="font-medium text-foreground">
                          {l.attachmentsLabel} ({visibleAttachments.length})
                        </div>
                        <ul className="mt-1 space-y-0.5">
                          {visibleAttachments.map((att) => (
                            <li key={att.id} className="flex flex-wrap items-center gap-1.5">
                              <span className="text-foreground">{sanitizeAttachmentFilename(att.filename)}</span>
                              <span>({formatAttachmentSize(att.sizeBytes)})</span>
                              {att.invoiceCandidate && <Badge variant="secondary">{l.invoiceBadge}</Badge>}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </section>
                );
              })}
            </div>
          </article>
        </div>
      </DialogContent>
    </Dialog>
  );
}
