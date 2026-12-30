// SPDX-License-Identifier: AGPL-3.0-only
// Pane 3 of Ludy Mail: Reading pane with collapsible message stack, sandboxed HTML frames,
// optional AI triage/summary/draft proposals (strictly gated on aiEnabled), cross-app action slots,
// and inline MailComposer.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@ludy/ui/components/empty';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { cn } from '@ludy/ui/lib/utils';
import { MailComposer, type MailComposerLabels } from './mail-composer.tsx';
import type { MailContactSuggestion } from './mail-contact-suggestions.ts';
import { buildEmlFilename, buildThreadEml, downloadEmlFile } from './mail-export.ts';
import {
  MailAlertIcon,
  MailArchiveIcon,
  MailArrowLeftIcon,
  MailCollapseAllIcon,
  MailDownloadIcon,
  MailExpandAllIcon,
  MailForwardIcon,
  MailImportantIcon,
  MailInboxIcon,
  MailPaperclipIcon,
  MailPrintIcon,
  MailReplyIcon,
  MailSpamIcon,
  MailStarIcon,
  MailTrashIcon,
  MailUnreadIcon,
} from './mail-icons.tsx';
import { MailMessageFrame } from './mail-message-frame.tsx';
import { MailThreadPrintDialog, type MailThreadPrintLabels } from './mail-thread-print-dialog.tsx';
import {
  MAIL_AI_CATEGORY_LABELS,
  differentReplyTo,
  formatMailAddress,
  formatMailTimestamp,
} from './mail-utils.ts';
import { latestForwardableMessage } from './mail-mappers.ts';
import type {
  MailAiActionItem,
  MailAiReplyDraftProposal,
  MailAiSummaryDetail,
  MailAttachmentView,
  MailComposerDraft,
  MailComposerMode,
  MailComposerSendPayload,
  MailDraftConflict,
  MailSignatureOption,
  MailThreadDetailView,
} from './types.ts';

export interface MailThreadReaderLabels {
  expandAll: string;
  collapseAll: string;
  messagesCount: (count: number) => string;
  printThread: string;
  printThreadAria: string;
  exportEml: string;
  exportEmlAria: string;
  important: string;
  markImportant: string;
  showQuote: string;
  hideQuote: string;
}

const DEFAULT_READER_LABELS: MailThreadReaderLabels = {
  expandAll: 'Mở rộng tất cả',
  collapseAll: 'Thu gọn tất cả',
  messagesCount: (count) => `${count} thư`,
  printThread: 'In',
  printThreadAria: 'Mở bản in hội thoại email',
  exportEml: 'Tải .eml',
  exportEmlAria: 'Tải xuống tệp .eml lưu trữ hội thoại',
  important: 'Quan trọng',
  markImportant: 'Đánh dấu hội thoại quan trọng',
  showQuote: 'Xem nội dung thư gốc',
  hideQuote: 'Ẩn nội dung thư gốc',
};

export interface MailThreadReaderProps {
  thread: MailThreadDetailView | null;
  /** The open mailbox's own address, which an answer never goes to. */
  mailboxEmail?: string | undefined;
  aiEnabled?: boolean | undefined;
  aiSummaryDetail?: MailAiSummaryDetail | null | undefined;
  aiSummaryLoading?: boolean | undefined;
  aiDraftLoading?: boolean | undefined;
  aiSummarizeLabel?: string | undefined;
  aiSummarizeRefreshLabel?: string | undefined;
  aiDraftLabel?: string | undefined;
  labels?: Partial<MailThreadReaderLabels> | undefined;
  printLabels?: Partial<MailThreadPrintLabels> | undefined;
  composerLabels?: Partial<MailComposerLabels> | undefined;
  canSend?: boolean | undefined;
  composerDraft?: MailComposerDraft | null | undefined;
  composerConflict?: MailDraftConflict | null | undefined;
  composerSending?: boolean | undefined;
  composerSaving?: boolean | undefined;
  signatures?: MailSignatureOption[] | undefined;
  contactSuggestions?: readonly MailContactSuggestion[] | undefined;
  attachmentSlot?: ReactNode | undefined;
  threadLinksSlot?: ReactNode | undefined;
  sendingFinanceAttachmentId?: string | null | undefined;
  onBack?: (() => void) | undefined;
  onStartReply?: ((mode: Exclude<MailComposerMode, 'new'>) => void) | undefined;
  onOpenAiDraft?: ((proposal: MailAiReplyDraftProposal) => void) | undefined;
  onRequestAiSummary?: ((threadId: string) => void) | undefined;
  onToggleStar?: ((threadId: string, nextFlagged: boolean) => void) | undefined;
  onToggleImportant?: ((threadId: string, nextImportant: boolean) => void) | undefined;
  onArchiveThread?: ((threadId: string) => void) | undefined;
  onTrashThread?: ((threadId: string) => void) | undefined;
  onRestoreThread?: ((threadId: string) => void) | undefined;
  onSpamThread?: ((threadId: string) => void) | undefined;
  onMarkThreadUnread?: ((threadId: string) => void) | undefined;
  onForwardToChat?: ((threadId: string) => void) | undefined;
  onCreateTask?: ((threadId: string, actionItem?: MailAiActionItem) => void) | undefined;
  onLinkCrm?: ((threadId: string) => void) | undefined;
  onAllowRemoteImagesChange?: ((messageId: string, allow: boolean) => void) | undefined;
  onDownloadAttachment?: ((attachment: MailAttachmentView) => void) | undefined;
  onPreviewAttachment?: ((attachment: MailAttachmentView) => void) | undefined;
  onSendAttachmentToFinance?: ((attachment: MailAttachmentView) => void) | undefined;
  onSendEmail?: ((payload: MailComposerSendPayload) => void) | undefined;
  onSaveDraft?: ((draft: MailComposerDraft) => void) | undefined;
  onDraftChange?: ((draft: MailComposerDraft) => void) | undefined;
  shareable?: boolean | undefined;
  currentUserId?: string | null | undefined;
  onReloadDraft?: (() => void) | undefined;
  onOverwriteDraft?: ((draft: MailComposerDraft) => void) | undefined;
  onAttachFiles?: (() => void) | undefined;
  onDropFiles?: ((files: File[]) => void) | undefined;
  onRemoveAttachment?: ((attachmentId: string) => void) | undefined;
  onRequestAiDraft?: (() => void) | undefined;
  onCloseComposer?: (() => void) | undefined;
  onResendAmbiguous?: ((messageId: string, sendAttempt: number) => void) | undefined;
  onEditDraft?: ((messageId: string) => void) | undefined;
  /** Asks to delete a saved draft of this conversation. */
  onDiscardDraft?: ((messageId: string) => void) | undefined;
  /** Asks to delete the draft open in the composer. */
  onDiscardComposer?: (() => void) | undefined;
  /** Opens a new draft with the content of an email that failed to send. */
  onReopenFailed?: ((messageId: string) => void) | undefined;
  onMessageExpand?: ((messageId: string) => void) | undefined;
  onExportEml?: ((thread: MailThreadDetailView) => void) | undefined;
  overrideContent?: ReactNode | undefined;
  /** Why no thread is shown, when the address names one: still loading, or it cannot be opened. */
  pendingThreadState?: 'loading' | 'unavailable' | undefined;
  className?: string | undefined;
}

export function MailThreadReader({
  thread,
  mailboxEmail = '',
  aiEnabled = false,
  aiSummaryDetail = null,
  aiSummaryLoading = false,
  aiDraftLoading = false,
  aiSummarizeLabel = 'Tóm tắt với Vy',
  aiSummarizeRefreshLabel = 'Tóm tắt lại với Vy',
  aiDraftLabel = 'Vy gợi ý trả lời',
  labels,
  printLabels,
  composerLabels,
  canSend = true,
  composerDraft = null,
  composerConflict = null,
  composerSending = false,
  composerSaving = false,
  signatures = [],
  contactSuggestions = [],
  attachmentSlot,
  threadLinksSlot,
  sendingFinanceAttachmentId = null,
  onBack,
  onStartReply,
  onOpenAiDraft,
  onRequestAiSummary,
  onToggleStar,
  onToggleImportant,
  onArchiveThread,
  onTrashThread,
  onRestoreThread,
  onSpamThread,
  onMarkThreadUnread,
  onForwardToChat,
  onCreateTask,
  onLinkCrm,
  onAllowRemoteImagesChange,
  onDownloadAttachment,
  onPreviewAttachment,
  onSendAttachmentToFinance,
  onSendEmail,
  onSaveDraft,
  onDraftChange,
  shareable,
  currentUserId,
  onReloadDraft,
  onOverwriteDraft,
  onAttachFiles,
  onDropFiles,
  onRemoveAttachment,
  onRequestAiDraft,
  onCloseComposer,
  onResendAmbiguous,
  onEditDraft,
  onDiscardDraft,
  onDiscardComposer,
  onReopenFailed,
  onMessageExpand,
  onExportEml,
  overrideContent,
  pendingThreadState,
  className,
}: MailThreadReaderProps) {
  const [expandedMap, setExpandedMap] = useState<Record<string, boolean>>({});
  const [aiSummaryOpen, setAiSummaryOpen] = useState(true);
  const [printOpen, setPrintOpen] = useState(false);
  const composerSlotRef = useRef<HTMLDivElement | null>(null);
  const focusReopenedRef = useRef(false);
  const readerLabels: MailThreadReaderLabels = { ...DEFAULT_READER_LABELS, ...labels };

  useEffect(() => {
    setPrintOpen(false);
  }, [thread?.id]);

  // The composer opens below every message: bring a reopened email into view and move focus to it.
  useEffect(() => {
    if (!composerDraft || !focusReopenedRef.current) return;
    focusReopenedRef.current = false;
    composerSlotRef.current?.scrollIntoView({ block: 'start' });
    if (!composerSlotRef.current?.contains(document.activeElement)) {
      composerSlotRef.current?.focus({ preventScroll: true });
    }
  }, [composerDraft]);

  if (overrideContent) {
    return (
      <main
        aria-label="Tệp đính kèm hộp thư"
        data-testid="mail-thread-reader-pane"
        className={cn('flex h-full min-h-0 flex-1 flex-col overflow-y-auto bg-background text-foreground', className)}
      >
        {overrideContent}
      </main>
    );
  }

  if (!thread && !(composerDraft && onSendEmail)) {
    return (
      <main
        aria-label="Nội dung hội thoại email"
        data-testid="mail-thread-reader-pane"
        className={cn('flex h-full min-h-0 flex-1 flex-col bg-background text-foreground', className)}
      >
        {onBack && (
          <div className="px-4 pt-4 lg:hidden">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="max-md:min-h-11"
              onClick={onBack}
              data-testid="mail-reader-back-btn"
            >
              <MailArrowLeftIcon />
              <span>Quay lại</span>
            </Button>
          </div>
        )}
        {pendingThreadState === 'loading' ? (
          <Empty data-testid="mail-reader-loading">
            <EmptyHeader>
              <EmptyTitle>Đang mở email...</EmptyTitle>
            </EmptyHeader>
          </Empty>
        ) : pendingThreadState === 'unavailable' ? (
          <Empty data-testid="mail-reader-unavailable">
            <EmptyHeader>
              <EmptyTitle>Không mở được email này</EmptyTitle>
              <EmptyDescription>
                Email có thể đã bị xóa, hoặc bạn không có quyền xem. Hãy tải lại trang hoặc chọn email khác.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <Empty data-testid="mail-reader-empty">
            <EmptyHeader>
              <EmptyTitle>Chọn một hội thoại để đọc</EmptyTitle>
              <EmptyDescription>
                Chọn email từ danh sách bên trái hoặc bấm Soạn thư để bắt đầu.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
      </main>
    );
  }

  const latestMessageId = thread?.messages[thread.messages.length - 1]?.id ?? null;
  const activeSummaryDetail =
    thread && aiSummaryDetail && aiSummaryDetail.threadId === thread.id ? aiSummaryDetail : null;
  const summaryText = activeSummaryDetail?.summary || thread?.aiSummary || null;
  const hasAiCard =
    Boolean(thread) &&
    aiEnabled &&
    Boolean(summaryText || (thread?.aiActionItems && thread.aiActionItems.length > 0));
  const canReopenFailed = canSend && Boolean(onReopenFailed);
  const ambiguousOrFailedMessages =
    thread?.messages.filter((msg) => msg.status === 'ambiguous' || msg.status === 'failed') ?? [];

  // A failed email stays in the conversation after it is sent again, so warn before it is sent twice.
  const hasLaterOutbound = (messageId: string) => {
    const messages = thread?.messages ?? [];
    return messages
      .slice(messages.findIndex((msg) => msg.id === messageId) + 1)
      .some((msg) => msg.direction === 'outbound' && ['queued', 'sending', 'sent', 'ambiguous'].includes(msg.status));
  };

  const isMessageExpanded = (messageId: string) => {
    if (messageId in expandedMap) return Boolean(expandedMap[messageId]);
    return messageId === latestMessageId;
  };

  const toggleMessageExpanded = (messageId: string) => {
    const nextExpanded = !isMessageExpanded(messageId);
    setExpandedMap((prev) => ({
      ...prev,
      [messageId]: nextExpanded,
    }));
    if (nextExpanded) {
      onMessageExpand?.(messageId);
    }
  };

  const hasMultipleMessages = Boolean(thread && thread.messages.length >= 2);
  const allMessagesExpanded = Boolean(
    thread &&
      thread.messages.length >= 2 &&
      thread.messages.every((msg) => isMessageExpanded(msg.id)),
  );

  const handleToggleExpandAll = () => {
    if (!thread || thread.messages.length < 2) return;
    const nextExpanded = !allMessagesExpanded;
    const nextPatch: Record<string, boolean> = {};
    const newlyExpandedIds: string[] = [];
    for (const msg of thread.messages) {
      if (nextExpanded && !isMessageExpanded(msg.id)) {
        newlyExpandedIds.push(msg.id);
      }
      nextPatch[msg.id] = nextExpanded;
    }
    setExpandedMap((prev) => ({ ...prev, ...nextPatch }));
    for (const id of newlyExpandedIds) {
      onMessageExpand?.(id);
    }
  };

  const handleExportEml = () => {
    if (!thread) return;
    if (onExportEml) {
      onExportEml(thread);
      return;
    }
    const eml = buildThreadEml(thread);
    downloadEmlFile(buildEmlFilename(thread.subject, thread.id), eml);
  };

  return (
    <main
      aria-label={thread ? 'Nội dung hội thoại email' : 'Soạn thư mới'}
      data-testid="mail-thread-reader-pane"
      className={cn('flex h-full min-h-0 flex-1 flex-col bg-background text-foreground', className)}
    >
      {thread ? (
        <header className="shrink-0 bg-card text-card-foreground">
        <div className="flex min-h-12 flex-wrap items-center justify-between gap-2 border-b border-border/70 px-4 py-1.5 lg:h-12 lg:flex-nowrap lg:py-0">
          <div className="flex min-w-0 flex-1 basis-full items-center gap-2 lg:basis-auto">
            {onBack && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="shrink-0 lg:hidden max-md:min-h-11"
                onClick={onBack}
                data-testid="mail-reader-back-btn"
              >
                <MailArrowLeftIcon />
                <span>Quay lại</span>
              </Button>
            )}
            <h2 className="truncate text-base font-semibold text-foreground" data-testid="mail-reader-subject">
              {thread.subject.trim() || '(Không có tiêu đề)'}
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-1 lg:shrink-0 lg:flex-nowrap">
            {!canSend && (
              <Badge variant="outline" data-testid="mail-reader-readonly-badge">
                Chỉ xem
              </Badge>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={thread.messages.length === 0}
              aria-label={readerLabels.printThreadAria}
              onClick={() => setPrintOpen(true)}
              data-testid="mail-reader-print-btn"
              className="print:hidden max-md:min-h-11 max-md:min-w-11"
            >
              <MailPrintIcon />
              <span className="hidden sm:inline lg:hidden 2xl:inline">{readerLabels.printThread}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={thread.messages.length === 0}
              aria-label={readerLabels.exportEmlAria}
              onClick={handleExportEml}
              data-testid="mail-reader-export-eml-btn"
              className="print:hidden max-md:min-h-11 max-md:min-w-11"
            >
              <MailDownloadIcon />
              <span className="hidden sm:inline lg:hidden 2xl:inline">{readerLabels.exportEml}</span>
            </Button>
            {onToggleStar && (
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={thread.isFlagged ? 'Bỏ gắn sao hội thoại' : 'Gắn sao hội thoại'}
                aria-pressed={thread.isFlagged}
                onClick={() => onToggleStar(thread.id, !thread.isFlagged)}
                data-testid="mail-reader-star-btn"
                className={thread.isFlagged ? 'text-warning' : 'text-muted-foreground'}
              >
                <MailStarIcon filled={thread.isFlagged} />
              </Button>
            )}
            {canSend && onToggleImportant && (
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label={readerLabels.markImportant}
                aria-pressed={thread.isImportant}
                onClick={() => onToggleImportant(thread.id, !thread.isImportant)}
                data-testid="mail-reader-important-btn"
                className={cn('max-md:min-h-11 max-md:min-w-11', thread.isImportant ? 'text-warning' : 'text-muted-foreground')}
              >
                <MailImportantIcon filled={thread.isImportant} />
              </Button>
            )}
            {canSend && onRestoreThread && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label="Chuyển hội thoại về hộp thư đến"
                onClick={() => onRestoreThread(thread.id)}
                data-testid="mail-reader-restore-btn"
                className="max-md:min-h-11 max-md:min-w-11"
              >
                <MailInboxIcon />
                <span className="hidden sm:inline lg:hidden 2xl:inline">Về hộp thư đến</span>
              </Button>
            )}
            {canSend && onMarkThreadUnread && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label="Đánh dấu hội thoại chưa đọc"
                onClick={() => onMarkThreadUnread(thread.id)}
                data-testid="mail-reader-unread-btn"
                className="max-md:min-h-11 max-md:min-w-11"
              >
                <MailUnreadIcon />
                <span className="hidden sm:inline lg:hidden 2xl:inline">Chưa đọc</span>
              </Button>
            )}
            {canSend && onArchiveThread && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label="Lưu trữ hội thoại"
                onClick={() => onArchiveThread(thread.id)}
                data-testid="mail-reader-archive-btn"
                className="max-md:min-h-11 max-md:min-w-11"
              >
                <MailArchiveIcon />
                <span className="hidden sm:inline lg:hidden 2xl:inline">Lưu trữ</span>
              </Button>
            )}
            {canSend && onSpamThread && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label="Chuyển hội thoại vào thư rác"
                onClick={() => onSpamThread(thread.id)}
                data-testid="mail-reader-spam-btn"
                className="max-md:min-h-11 max-md:min-w-11"
              >
                <MailSpamIcon />
                <span className="hidden sm:inline lg:hidden 2xl:inline">Thư rác</span>
              </Button>
            )}
            {canSend && onTrashThread && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                aria-label="Xóa hội thoại vào thùng rác"
                onClick={() => onTrashThread(thread.id)}
                data-testid="mail-reader-trash-btn"
                className="max-md:min-h-11 max-md:min-w-11"
              >
                <MailTrashIcon />
                <span className="hidden sm:inline lg:hidden 2xl:inline">Xóa</span>
              </Button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 px-4 py-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {thread.hasInvoiceCandidate && <Badge variant="secondary">Có hóa đơn</Badge>}
            {aiEnabled && thread.aiCategory && (
              <Badge variant="proposal" data-testid="mail-reader-ai-category">
                AI: {MAIL_AI_CATEGORY_LABELS[thread.aiCategory]}
              </Badge>
            )}
            {thread.isImportant && (
              <Badge variant="warning" data-testid="mail-reader-important">
                {readerLabels.important}
              </Badge>
            )}
            {thread.labels.map((label) => (
              <Badge key={label} variant="outline" className="max-w-full">
                <span className="truncate">{label}</span>
              </Badge>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {canSend && onStartReply && (
              <>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => onStartReply('reply')}
                  data-testid="mail-reader-reply-btn"
                  className="max-md:min-h-11"
                >
                  <MailReplyIcon />
                  <span>Trả lời</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => onStartReply('reply_all')}
                  data-testid="mail-reader-reply-all-btn"
                  className="max-md:min-h-11"
                >
                  <span>Trả lời tất cả</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={!latestForwardableMessage(thread)}
                  onClick={() => onStartReply('forward')}
                  data-testid="mail-reader-forward-btn"
                  className="max-md:min-h-11"
                >
                  <MailForwardIcon />
                  <span>Chuyển tiếp</span>
                </Button>
              </>
            )}
            {aiEnabled && onRequestAiSummary && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                loading={aiSummaryLoading}
                disabled={aiSummaryLoading}
                onClick={() => onRequestAiSummary(thread.id)}
                data-testid="mail-ai-summarize-btn"
                className="max-md:min-h-11"
              >
                <NavIcon name="appAi" className="size-3.5 text-proposal" />
                <span>{summaryText ? aiSummarizeRefreshLabel : aiSummarizeLabel}</span>
              </Button>
            )}
            {aiEnabled && canSend && onRequestAiDraft && !composerDraft && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                loading={aiDraftLoading}
                disabled={aiDraftLoading}
                onClick={onRequestAiDraft}
                data-testid="mail-reader-ai-draft-btn"
                className="max-md:min-h-11"
              >
                <NavIcon name="appAi" className="size-3.5 text-proposal" />
                <span>{aiDraftLabel}</span>
              </Button>
            )}
            {onForwardToChat && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onForwardToChat(thread.id)}
                data-testid="mail-action-forward-chat-btn"
                className="max-md:min-h-11"
              >
                <NavIcon name="messenger" className="size-3.5" />
                <span>Chuyển tiếp sang Chat</span>
              </Button>
            )}
            {onCreateTask && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onCreateTask(thread.id)}
                data-testid="mail-action-create-task-btn"
                className="max-md:min-h-11"
              >
                <NavIcon name="tasks" className="size-3.5" />
                <span>Tạo việc Teamwork</span>
              </Button>
            )}
            {onLinkCrm && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onLinkCrm(thread.id)}
                data-testid="mail-action-link-crm-btn"
                className="max-md:min-h-11"
              >
                <NavIcon name="contacts" className="size-3.5" />
                <span>Gắn CRM</span>
              </Button>
            )}
          </div>
        </div>
        {threadLinksSlot ? <div className="border-b border-border/60 px-4 py-1.5">{threadLinksSlot}</div> : null}
      </header>
      ) : onBack ? (
        <div className="px-4 pt-4 lg:hidden">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="max-md:min-h-11"
            onClick={onBack}
            data-testid="mail-reader-back-btn"
          >
            <MailArrowLeftIcon />
            <span>Quay lại</span>
          </Button>
        </div>
      ) : null}

      <div className="flex-1 space-y-4 overflow-y-auto p-4">
        {thread && (
          <>
        {ambiguousOrFailedMessages.map((msg) => (
          <Alert
            key={`status-${msg.id}`}
            variant="destructive"
            className="border-destructive/40 bg-destructive/10"
            data-testid={`mail-delivery-alert-${msg.id}`}
          >
            <MailAlertIcon />
            <AlertTitle>
              {msg.status === 'ambiguous'
                ? 'Chưa xác nhận được trạng thái gửi email'
                : 'Gửi email thất bại'}
            </AlertTitle>
            <AlertDescription className="flex flex-col gap-2">
              <span>
                {msg.status === 'ambiguous'
                  ? 'Kết nối bị gián đoạn trong lúc gửi. Hệ thống không tự động gửi lại để tránh gửi trùng; hãy kiểm tra thư mục Đã gửi trước khi thao tác lại.'
                  : `Thư không thể gửi đi${msg.errorCode ? ` (${msg.errorCode})` : ''}.${canReopenFailed ? ' Bấm Soạn lại để mở lại nội dung, sửa rồi gửi.' : ''}`}
              </span>
              {msg.status === 'failed' && hasLaterOutbound(msg.id) && (
                <span data-testid={`mail-failed-later-sent-${msg.id}`}>
                  Sau thư này đã có thư khác được gửi trong hội thoại. Hãy kiểm tra trước khi gửi lại.
                </span>
              )}
              {msg.status === 'failed' && canReopenFailed && (
                <div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={Boolean(composerDraft)}
                    onClick={() => {
                      focusReopenedRef.current = true;
                      onReopenFailed?.(msg.id);
                    }}
                    data-testid={`mail-reopen-failed-${msg.id}`}
                    className="max-md:min-h-11"
                  >
                    Soạn lại
                  </Button>
                </div>
              )}
              {msg.status === 'ambiguous' && canSend && onResendAmbiguous && (
                <div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => onResendAmbiguous(msg.id, msg.sendAttempt ?? 1)}
                    data-testid={`mail-resend-ambiguous-${msg.id}`}
                  >
                    Xác nhận gửi lại (R2)
                  </Button>
                </div>
              )}
            </AlertDescription>
          </Alert>
        ))}

        {hasAiCard && (
          <section
            aria-label="Tóm tắt với Vy"
            data-testid="mail-ai-summary-card"
            className="rounded-xl border border-dashed border-proposal/50 bg-proposal/5 p-3 text-sm"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="proposal">Tóm tắt với Vy</Badge>
                {activeSummaryDetail?.source === 'deterministic' && (
                  <Badge variant="outline" data-testid="mail-ai-summary-fallback-badge">
                    Tóm tắt nhanh
                  </Badge>
                )}
                <span className="text-xs text-muted-foreground">
                  Dữ liệu gợi ý chưa xác thực - hãy đối chiếu với nội dung thư gốc.
                </span>
              </div>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                aria-expanded={aiSummaryOpen}
                onClick={() => setAiSummaryOpen((prev) => !prev)}
                data-testid="mail-ai-summary-toggle"
                className="max-md:min-h-11"
              >
                {aiSummaryOpen ? 'Thu gọn' : 'Mở rộng'}
              </Button>
            </div>
            {aiSummaryOpen && (
              <div className="mt-2.5 space-y-2.5">
                {summaryText && (
                  <p className="text-sm leading-relaxed text-foreground" data-testid="mail-ai-summary-text">
                    {summaryText}
                  </p>
                )}
                {activeSummaryDetail && activeSummaryDetail.bullets.length > 0 && (
                  <div className="space-y-1 border-t border-border/70 pt-2">
                    <div className="text-xs font-medium text-muted-foreground">Điểm chính</div>
                    <ul className="list-disc space-y-1 pl-4 text-xs text-foreground">
                      {activeSummaryDetail.bullets.map((bullet, idx) => (
                        <li key={`bullet-${idx}`}>{bullet}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {activeSummaryDetail && activeSummaryDetail.keyDecisions.length > 0 && (
                  <div className="space-y-1 border-t border-border/70 pt-2">
                    <div className="text-xs font-medium text-muted-foreground">Quyết định chính</div>
                    <ul className="list-disc space-y-1 pl-4 text-xs text-foreground">
                      {activeSummaryDetail.keyDecisions.map((item, idx) => (
                        <li key={`decision-${idx}`}>{item}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {activeSummaryDetail && activeSummaryDetail.openQuestions.length > 0 && (
                  <div className="space-y-1 border-t border-border/70 pt-2">
                    <div className="text-xs font-medium text-muted-foreground">Câu hỏi mở</div>
                    <ul className="list-disc space-y-1 pl-4 text-xs text-foreground">
                      {activeSummaryDetail.openQuestions.map((item, idx) => (
                        <li key={`question-${idx}`}>{item}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {activeSummaryDetail && activeSummaryDetail.nextSteps.length > 0 && (
                  <div className="space-y-1.5 border-t border-border/70 pt-2">
                    <div className="text-xs font-medium text-muted-foreground">Bước tiếp theo</div>
                    <ul className="space-y-1">
                      {activeSummaryDetail.nextSteps.map((step, idx) => (
                        <li
                          key={`next-step-${idx}`}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-card/80 px-2.5 py-1.5 text-xs"
                        >
                          <span className="text-foreground">{step}</span>
                          {onCreateTask && (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              className="max-md:min-h-11"
                              onClick={() =>
                                onCreateTask(thread.id, { id: `next-step-${idx}`, title: step })
                              }
                            >
                              Tạo việc
                            </Button>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                {thread.aiActionItems && thread.aiActionItems.length > 0 && (
                  <div className="space-y-1.5 border-t border-border/70 pt-2">
                    <div className="text-xs font-medium text-muted-foreground">Việc cần làm gợi ý</div>
                    <ul className="space-y-1">
                      {thread.aiActionItems.map((item) => (
                        <li
                          key={item.id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-card/80 px-2.5 py-1.5 text-xs"
                        >
                          <span className="text-foreground">
                            {item.title}
                            {item.dueHint ? ` (${item.dueHint})` : ''}
                          </span>
                          {onCreateTask && (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              className="max-md:min-h-11"
                              onClick={() => onCreateTask(thread.id, item)}
                            >
                              Tạo việc
                            </Button>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {aiEnabled && canSend && thread.aiReplyDraft && !composerDraft && (
          <div
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-proposal/50 bg-proposal/5 px-3.5 py-2.5 text-sm"
            data-testid="mail-ai-draft-banner"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant="proposal">Bản nháp gợi ý AI</Badge>
              <span className="text-xs text-foreground">
                Có sẵn bản nháp trả lời{thread.aiReplyDraft.visibility === 'author_only' ? ' riêng tư' : ''} để bạn xem, chỉnh sửa và tự bấm Gửi email.
              </span>
            </div>
            {onOpenAiDraft && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => onOpenAiDraft(thread.aiReplyDraft!)}
                data-testid="mail-open-ai-draft-btn"
              >
                Xem &amp; sửa bản nháp
              </Button>
            )}
          </div>
        )}

        {hasMultipleMessages && thread && (
          <div className="flex items-center justify-between gap-2 print:hidden">
            <span className="text-xs tabular-nums text-muted-foreground">
              {readerLabels.messagesCount(thread.messages.length)}
            </span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-expanded={allMessagesExpanded}
              onClick={handleToggleExpandAll}
              data-testid="mail-toggle-expand-all-btn"
              className="max-md:min-h-11"
            >
              {allMessagesExpanded ? (
                <MailCollapseAllIcon className="size-3.5" />
              ) : (
                <MailExpandAllIcon className="size-3.5" />
              )}
              <span>{allMessagesExpanded ? readerLabels.collapseAll : readerLabels.expandAll}</span>
            </Button>
          </div>
        )}

        <div className="space-y-3" data-testid="mail-messages-stack">
          {(() => {
            const replyTargetId = thread.messages.findLast((m) => m.status !== 'draft')?.id ?? null;
            return thread.messages.map((message) => {
            const expanded = isMessageExpanded(message.id);
            const attachmentCount = message.attachments.filter((att) => !att.isInline).length;
            const replyTo = differentReplyTo(message, mailboxEmail);

            return (
              <article
                key={message.id}
                data-testid={`mail-message-card-${message.id}`}
                className="overflow-hidden rounded-xl border border-border bg-card text-card-foreground"
              >
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => toggleMessageExpanded(message.id)}
                  data-testid={`mail-message-toggle-${message.id}`}
                  className="flex w-full items-start justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/40 max-md:min-h-11 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
                >
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-semibold text-foreground">
                        {formatMailAddress(message.from)}
                      </span>
                      {message.status === 'draft' && <Badge variant="outline">Nháp</Badge>}
                      {message.status === 'queued' && <Badge variant="secondary">Đang chờ gửi</Badge>}
                      {message.status === 'sending' && <Badge variant="secondary">Đang gửi</Badge>}
                      {message.status === 'ambiguous' && <Badge variant="warning">Chưa rõ trạng thái</Badge>}
                      {message.status === 'failed' && <Badge variant="destructive">Gửi lỗi</Badge>}
                    </div>
                    {!expanded && (
                      <p className="truncate text-xs text-muted-foreground">
                        {message.bodyText.slice(0, 140)}
                      </p>
                    )}
                    {expanded && (
                      <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                        <span>Đến: {message.to.map(formatMailAddress).join(', ') || '(trống)'}</span>
                        {message.cc.length > 0 && (
                          <span>Cc: {message.cc.map(formatMailAddress).join(', ')}</span>
                        )}
                        {replyTo.length > 0 && (
                          <span
                            className="min-w-0 font-medium break-words text-foreground"
                            data-testid={`mail-message-reply-to-${message.id}`}
                          >
                            {message.id === replyTargetId ? 'Trả lời sẽ gửi đến: ' : 'Reply-To: '}
                            {replyTo.map(formatMailAddress).join(', ')}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2 text-xs tabular-nums text-muted-foreground">
                    {attachmentCount > 0 && (
                      <span className="inline-flex items-center gap-0.5" aria-label={`${attachmentCount} tệp đính kèm`}>
                        <MailPaperclipIcon className="size-3.5" />
                        <span>{attachmentCount}</span>
                      </span>
                    )}
                    <span>{formatMailTimestamp(message.sentAt)}</span>
                  </div>
                </button>

                {expanded && (
                  <div className="border-t border-border px-4 py-3">
                    {message.status === 'draft' &&
                      canSend &&
                      onEditDraft &&
                      composerDraft?.draftId !== message.id && (
                        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2">
                          <span className="text-xs text-muted-foreground">
                            Bản nháp đã lưu trên máy chủ.
                          </span>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {onDiscardDraft && (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() => onDiscardDraft(message.id)}
                                data-testid={`mail-discard-draft-${message.id}`}
                                className="max-md:min-h-11"
                              >
                                <MailTrashIcon />
                                <span>Bỏ nháp</span>
                              </Button>
                            )}
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              onClick={() => onEditDraft(message.id)}
                              data-testid={`mail-resume-draft-${message.id}`}
                              className="max-md:min-h-11"
                            >
                              Tiếp tục soạn
                            </Button>
                          </div>
                        </div>
                      )}
                    <MailMessageFrame
                      message={message}
                      sendingFinanceAttachmentId={sendingFinanceAttachmentId}
                      quoteShowLabel={readerLabels.showQuote}
                      quoteHideLabel={readerLabels.hideQuote}
                      onAllowRemoteImagesChange={onAllowRemoteImagesChange}
                      onDownloadAttachment={onDownloadAttachment}
                      onPreviewAttachment={onPreviewAttachment}
                      onSendAttachmentToFinance={
                        message.status === 'draft' ? undefined : onSendAttachmentToFinance
                      }
                    />
                  </div>
                )}
              </article>
            );
            });
          })()}
        </div>
          </>
        )}

        {composerDraft && onSendEmail && (
          <div ref={composerSlotRef} tabIndex={-1} className="outline-none">
            <MailComposer
              key={`${composerDraft.mode}-${composerDraft.replyToMessageId ?? 'none'}-${composerDraft.resetNonce ?? 0}`}
              initialDraft={composerDraft}
              signatures={signatures}
              contactSuggestions={contactSuggestions}
              conflict={composerConflict}
              aiEnabled={aiEnabled}
              aiDraftLoading={aiDraftLoading}
              aiDraftLabel={aiDraftLabel}
              sending={composerSending}
              saving={composerSaving}
              readOnly={!canSend}
              shareable={shareable}
              currentUserId={currentUserId}
              attachmentSlot={attachmentSlot}
              labels={composerLabels}
              onSend={onSendEmail}
              onSaveDraft={onSaveDraft}
              onDraftChange={onDraftChange}
              onReloadDraft={onReloadDraft}
              onOverwriteDraft={onOverwriteDraft}
              onAttachFiles={onAttachFiles}
              onDropFiles={onDropFiles}
              onRemoveAttachment={onRemoveAttachment}
              onRequestAiDraft={
                thread && (composerDraft.mode === 'reply' || composerDraft.mode === 'reply_all')
                  ? onRequestAiDraft
                  : undefined
              }
              onDiscard={onDiscardComposer}
              onClose={onCloseComposer}
            />
          </div>
        )}
      </div>

      {thread && printOpen && (
        <MailThreadPrintDialog
          open={printOpen}
          onOpenChange={setPrintOpen}
          thread={thread}
          mailboxEmail={mailboxEmail || undefined}
          labels={printLabels}
        />
      )}
    </main>
  );
}
