// SPDX-License-Identifier: AGPL-3.0-only
// Responsive 3-pane Ludy Mail workspace orchestrator:
// - Desktop 1440px: 3-pane grid (MailFolderRail + MailThreadList + MailThreadReader/MailComposer).
// - Mobile 375px: single-pane drill-down (Folders -> Thread List -> Thread Reader / Composer) with >= 44px touch targets.
// - Strict mailbox isolation: folders, threads, detail, and drafts stay scoped to the active mailbox.
// - Keyboard navigation (j/k/r/a/f/e/s/#/c/Escape/?//) auto-suppressed inside editable fields & IME + WCAG 2.1 SC 2.1.4 toggle.
// - aria-live="polite" region announcing navigation, sync, remote-image, and composer state changes.
// - 100% functional with AI off; zero coworker chatbots or separate AI chat drawers.
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { resolveMailReplyRecipients } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Switch } from '@ludy/ui/components/switch';
import { cn } from '@ludy/ui/lib/utils';
import { hasOpenModalDialog } from '../../lib/quick-add.ts';
import { useResizableSidebar } from '../../lib/resizable-sidebar.ts';
import { SidebarResizeHandle } from '../sidebar-resize-handle.tsx';
import type { MailComposerLabels } from './mail-composer.tsx';
import { MailFolderRail } from './mail-folder-rail.tsx';
import type { MailContactSuggestion } from './mail-contact-suggestions.ts';
import {
  buildForwardContent,
  latestForwardableMessage,
  resolveThreadFolderKind,
  threadMatchesQuickFilter,
  type MailForwardLanguage,
} from './mail-mappers.ts';
import { MailThreadList, type MailThreadListLabels } from './mail-thread-list.tsx';
import type { MailThreadPrintLabels } from './mail-thread-print-dialog.tsx';
import { MailThreadReader, type MailThreadReaderLabels } from './mail-thread-reader.tsx';
import { parseMailSearchQuery, threadMatchesParsedSearch, type MailSearchScope } from './mail-search-filters.ts';
import {
  MAIL_FOLDER_LABELS,
  MAIL_SHORTCUTS,
  isEditableKeyboardTarget,
  isWideMailLayout,
} from './mail-utils.ts';
import type {
  MailAccountView,
  MailAiActionItem,
  MailAiReplyDraftProposal,
  MailAiSummaryDetail,
  MailAttachmentView,
  MailComposerDraft,
  MailComposerMode,
  MailComposerSendPayload,
  MailDraftConflict,
  MailFolderView,
  MailMobilePane,
  MailQuickFilter,
  MailSignatureOption,
  MailSyncStatus,
  MailThreadDetailView,
  MailThreadSummaryView,
} from './types.ts';

export interface MailWorkspaceProps {
  mailboxes: MailAccountView[];
  selectedMailboxId?: string | null | undefined;
  folders: MailFolderView[];
  selectedFolderId?: string | null | undefined;
  threads: MailThreadSummaryView[];
  selectedThreadId?: string | null | undefined;
  activeThreadDetail?: MailThreadDetailView | null | undefined;
  /** Language of the header lines put above a forwarded message. */
  forwardLanguage?: MailForwardLanguage | undefined;
  aiEnabled?: boolean | undefined;
  aiSummaryDetail?: MailAiSummaryDetail | null | undefined;
  aiSummaryLoading?: boolean | undefined;
  aiDraftLoading?: boolean | undefined;
  aiSummarizeLabel?: string | undefined;
  aiSummarizeRefreshLabel?: string | undefined;
  aiDraftLabel?: string | undefined;
  resizeFoldersLabel?: string | undefined;
  syncStatus?: MailSyncStatus | undefined;
  signatures?: MailSignatureOption[] | undefined;
  contactSuggestions?: readonly MailContactSuggestion[] | undefined;
  composerDraft?: MailComposerDraft | null | undefined;
  /** Incremented whenever a parked draft is restored on mailbox switch so mobile opens the composer (#13694). */
  restoredDraftNonce?: number | null | undefined;
  composerConflict?: MailDraftConflict | null | undefined;
  composerSending?: boolean | undefined;
  composerSaving?: boolean | undefined;
  initialMobilePane?: MailMobilePane | undefined;
  /**
   * Thread named in the page address (null when none). When set, the phone pane follows the address, so a link and the
   * browser's Back and Forward show the right pane. Leave undefined when the parent keeps no address.
   */
  addressThreadId?: string | null | undefined;
  /** Called on a phone when the user leaves the reader for the list, so the parent can clear the address. */
  onCloseThread?: (() => void) | undefined;
  pendingThreadState?: 'loading' | 'unavailable' | undefined;
  attachmentSlot?: ReactNode | undefined;
  threadLinksSlot?: ReactNode | undefined;
  sendingFinanceAttachmentId?: string | null | undefined;
  onRequestAiSummary?: ((threadId: string) => void) | undefined;
  onSelectMailbox?: ((mailboxId: string) => void) | undefined;
  onSelectFolder?: ((folderId: string) => void) | undefined;
  onSelectThread?: ((threadId: string) => void) | undefined;
  onThreadPrefetchStart?: ((threadId: string) => void) | undefined;
  onThreadPrefetchCancel?: ((threadId?: string) => void) | undefined;
  onToggleStar?: ((threadId: string, nextFlagged: boolean) => void) | undefined;
  onToggleImportant?: ((threadId: string, nextImportant: boolean) => void) | undefined;
  onArchiveThreads?: ((threadIds: string[]) => void) | undefined;
  onTrashThreads?: ((threadIds: string[]) => void) | undefined;
  onMarkThreadsRead?: ((threadIds: string[]) => void) | undefined;
  onMarkThreadsUnread?: ((threadIds: string[]) => void) | undefined;
  /** Moves threads out of Archive, Spam or Trash, back to the inbox. */
  onRestoreThreads?: ((threadIds: string[]) => void) | undefined;
  onSpamThreads?: ((threadIds: string[]) => void) | undefined;
  onSendEmail?: ((payload: MailComposerSendPayload) => void) | undefined;
  onSaveDraft?: ((draft: MailComposerDraft) => void) | undefined;
  onReloadDraft?: (() => void) | undefined;
  onOverwriteDraft?: ((draft: MailComposerDraft) => void) | undefined;
  onAttachFiles?: (() => void) | undefined;
  onDropFiles?: ((files: File[]) => void) | undefined;
  onRemoveAttachment?: ((attachmentId: string) => void) | undefined;
  onRequestAiDraft?: (() => void) | undefined;
  onComposerDraftChange?: ((draft: MailComposerDraft | null) => void) | undefined;
  onAllowRemoteImagesChange?: ((messageId: string, allow: boolean) => void) | undefined;
  onDownloadAttachment?: ((attachment: MailAttachmentView) => void) | undefined;
  onPreviewAttachment?: ((attachment: MailAttachmentView) => void) | undefined;
  onSendAttachmentToFinance?: ((attachment: MailAttachmentView) => void) | undefined;
  onForwardToChat?: ((threadId: string) => void) | undefined;
  onCreateTask?: ((threadId: string, actionItem?: MailAiActionItem) => void) | undefined;
  onLinkCrm?: ((threadId: string) => void) | undefined;
  onOpenSettings?: (() => void) | undefined;
  searchQuery?: string | undefined;
  onSearchChange?: ((query: string) => void) | undefined;
  /** Where the current search looks, when the parent searches on the server; null when nothing is searched. */
  searchScope?: MailSearchScope | null | undefined;
  onSearchScopeChange?: ((scope: MailSearchScope) => void) | undefined;
  /** Set together with onQuickFilterChange when the parent filters on the server: `threads` is then shown as given. */
  quickFilter?: MailQuickFilter | undefined;
  onQuickFilterChange?: ((filter: MailQuickFilter) => void) | undefined;
  threadsLoading?: boolean | undefined;
  hasMoreThreads?: boolean | undefined;
  loadingMoreThreads?: boolean | undefined;
  onLoadMoreThreads?: (() => void) | undefined;
  onSyncNow?: (() => void) | undefined;
  onConnectMailbox?: (() => void) | undefined;
  onOpenAttachments?: (() => void) | undefined;
  attachmentsViewActive?: boolean | undefined;
  isPinned?: boolean | undefined;
  onTogglePin?: (() => void) | undefined;
  onComposerFieldChange?: ((draft: MailComposerDraft) => void) | undefined;
  currentUserId?: string | null | undefined;
  onResendAmbiguous?: ((messageId: string, sendAttempt: number) => void) | undefined;
  onEditDraft?: ((messageId: string) => void) | undefined;
  onDiscardDraft?: ((messageId: string) => void) | undefined;
  onDiscardComposer?: (() => void) | undefined;
  onReopenFailed?: ((messageId: string) => void) | undefined;
  onMessageExpand?: ((messageId: string) => void) | undefined;
  onExportEml?: ((thread: MailThreadDetailView) => void) | undefined;
  listLabels?: Partial<MailThreadListLabels> | undefined;
  readerLabels?: Partial<MailThreadReaderLabels> | undefined;
  printLabels?: Partial<MailThreadPrintLabels> | undefined;
  composerLabels?: Partial<MailComposerLabels> | undefined;
  readerOverrideSlot?: ReactNode | undefined;
  className?: string | undefined;
}

function buildEmptyDraft(mode: MailComposerMode, defaultSignatureId: string | null): MailComposerDraft {
  return {
    draftId: null,
    threadId: null,
    mode,
    replyToMessageId: null,
    to: [],
    cc: [],
    bcc: [],
    subject: '',
    bodyText: '',
    attachments: [],
    signatureId: defaultSignatureId,
    draftVersion: 1,
    draftContentHash: '',
    visibility: 'author_only',
  };
}

function buildReplyDraft(
  thread: MailThreadDetailView | null,
  threadSummary: MailThreadSummaryView | null,
  mode: Exclude<MailComposerMode, 'new'>,
  currentMailboxEmail: string | null,
  defaultSignatureId: string | null,
  forwardLanguage: MailForwardLanguage,
): MailComposerDraft {
  const latestMessage =
    (mode === 'forward'
      ? latestForwardableMessage(thread)
      : thread?.messages.findLast((m) => m.status !== 'draft')) ?? null;
  const baseSubject = thread?.subject ?? threadSummary?.subject ?? '';
  const prefix = mode === 'forward' ? 'Fwd: ' : 'Re: ';
  const normalizedSubject = baseSubject.toLowerCase().startsWith(prefix.toLowerCase())
    ? baseSubject
    : `${prefix}${baseSubject}`.trim();

  const selfEmail = currentMailboxEmail?.trim().toLowerCase() ?? '';
  const toSet = new Set<string>();
  const ccSet = new Set<string>();

  if (mode !== 'forward') {
    if (latestMessage) {
      const recipients = resolveMailReplyRecipients({
        direction: latestMessage.direction,
        from: { email: latestMessage.from.address },
        to: latestMessage.to.map((addr) => ({ email: addr.address })),
        cc: latestMessage.cc.map((addr) => ({ email: addr.address })),
        replyTo: (latestMessage.replyTo ?? []).map((addr) => ({ email: addr.address })),
        selfEmail,
        replyAll: mode === 'reply_all',
      });
      for (const addr of recipients.to) toSet.add(addr.email);
      if (toSet.size === 0) {
        const fallback =
          threadSummary?.participants.find((p) => {
            const lower = p.address.trim().toLowerCase();
            return lower && lower !== selfEmail && lower !== 'redacted@erased.invalid';
          })?.address ??
          [...latestMessage.to, latestMessage.from].find((a) => {
            const lower = a.address.trim().toLowerCase();
            return lower && lower !== 'redacted@erased.invalid';
          })?.address;
        if (fallback) toSet.add(fallback.trim().toLowerCase());
      }
      for (const addr of recipients.cc) {
        if (!toSet.has(addr.email)) ccSet.add(addr.email);
      }
    } else if (threadSummary?.participants.length) {
      const nonSelf = threadSummary.participants
        .map((p) => p.address.trim().toLowerCase())
        .filter((addr) => addr && addr !== selfEmail);
      const firstRecipient = nonSelf[0] ?? threadSummary.participants[0]?.address.trim().toLowerCase();
      if (firstRecipient) toSet.add(firstRecipient);
      if (mode === 'reply_all') {
        for (const addr of nonSelf.slice(1)) {
          if (!toSet.has(addr)) ccSet.add(addr);
        }
      }
    }
  }

  const content =
    mode === 'forward' && latestMessage
      ? buildForwardContent(latestMessage, forwardLanguage)
      : { bodyText: '', attachments: [] };

  return {
    draftId: null,
    threadId: thread?.id ?? threadSummary?.id ?? null,
    mode,
    replyToMessageId: latestMessage?.id ?? null,
    to: [...toSet],
    cc: [...ccSet],
    bcc: [],
    subject: normalizedSubject,
    ...content,
    signatureId: defaultSignatureId,
    draftVersion: 1,
    draftContentHash: '',
    visibility: 'author_only',
  };
}

export function MailWorkspace({
  mailboxes,
  selectedMailboxId,
  folders,
  selectedFolderId,
  threads,
  selectedThreadId,
  activeThreadDetail = null,
  forwardLanguage = 'vi',
  aiEnabled = false,
  aiSummaryDetail = null,
  aiSummaryLoading = false,
  aiDraftLoading = false,
  aiSummarizeLabel,
  aiSummarizeRefreshLabel,
  aiDraftLabel,
  resizeFoldersLabel = 'Resize mail folders',
  syncStatus,
  signatures = [],
  contactSuggestions = [],
  composerDraft,
  restoredDraftNonce = null,
  composerConflict = null,
  composerSending = false,
  composerSaving = false,
  initialMobilePane = 'list',
  addressThreadId,
  onCloseThread,
  pendingThreadState,
  attachmentSlot,
  threadLinksSlot,
  sendingFinanceAttachmentId = null,
  onRequestAiSummary,
  onSelectMailbox,
  onSelectFolder,
  onSelectThread,
  onThreadPrefetchStart,
  onThreadPrefetchCancel,
  onToggleStar,
  onToggleImportant,
  onArchiveThreads,
  onTrashThreads,
  onMarkThreadsRead,
  onMarkThreadsUnread,
  onRestoreThreads,
  onSpamThreads,
  onSendEmail,
  onSaveDraft,
  onReloadDraft,
  onOverwriteDraft,
  onAttachFiles,
  onDropFiles,
  onRemoveAttachment,
  onRequestAiDraft,
  onComposerDraftChange,
  onAllowRemoteImagesChange,
  onDownloadAttachment,
  onPreviewAttachment,
  onSendAttachmentToFinance,
  onForwardToChat,
  onCreateTask,
  onLinkCrm,
  onOpenSettings,
  searchQuery: controlledSearchQuery,
  searchScope = null,
  onSearchScopeChange,
  onSearchChange,
  quickFilter: controlledQuickFilter,
  onQuickFilterChange,
  threadsLoading = false,
  hasMoreThreads = false,
  loadingMoreThreads = false,
  onLoadMoreThreads,
  onSyncNow,
  onConnectMailbox,
  onOpenAttachments,
  attachmentsViewActive = false,
  isPinned = false,
  onTogglePin,
  onComposerFieldChange,
  currentUserId,
  onResendAmbiguous,
  onEditDraft,
  onDiscardDraft,
  onDiscardComposer,
  onReopenFailed,
  onMessageExpand,
  onExportEml,
  listLabels,
  readerLabels,
  printLabels,
  composerLabels,
  readerOverrideSlot,
  className,
}: MailWorkspaceProps) {
  const [internalMailboxId, setInternalMailboxId] = useState<string | null>(mailboxes[0]?.id ?? null);
  const [internalFolderId, setInternalFolderId] = useState<string | null>(folders[0]?.id ?? null);
  const [internalThreadId, setInternalThreadId] = useState<string | null>(threads[0]?.id ?? null);
  const [internalSearchQuery, setInternalSearchQuery] = useState('');
  const searchQuery = controlledSearchQuery !== undefined ? controlledSearchQuery : internalSearchQuery;
  const handleSearchChange = useCallback(
    (nextQuery: string) => {
      if (controlledSearchQuery === undefined) setInternalSearchQuery(nextQuery);
      onSearchChange?.(nextQuery);
    },
    [controlledSearchQuery, onSearchChange],
  );
  const [internalQuickFilter, setInternalQuickFilter] = useState<MailQuickFilter>('all');
  const quickFilter = controlledQuickFilter ?? internalQuickFilter;
  const [selectedBulkIds, setSelectedBulkIds] = useState<string[]>([]);
  const [internalDraft, setInternalDraft] = useState<{
    mailboxId: string | null;
    threadId: string | null;
    draft: MailComposerDraft;
  } | null>(null);
  const [mobilePane, setMobilePane] = useState<MailMobilePane>(
    addressThreadId || (addressThreadId === null && attachmentsViewActive) ? 'reader' : initialMobilePane,
  );
  const [shortcutsEnabled, setShortcutsEnabled] = useState(true);
  const [showShortcutsHelp, setShowShortcutsHelp] = useState(false);
  const [announcement, setAnnouncement] = useState('');

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const composeNonceRef = useRef(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const focusRowThreadIdRef = useRef<string | null>(null);

  // The phone pane follows the address when it changes (a link, Back or Forward). The folder drawer and the composer
  // are not in the address, so a change never closes them.
  const prevAddressRef = useRef({ threadId: addressThreadId, attachments: attachmentsViewActive });
  useEffect(() => {
    const prev = prevAddressRef.current;
    if (prev.threadId === addressThreadId && prev.attachments === attachmentsViewActive) return;
    prevAddressRef.current = { threadId: addressThreadId, attachments: attachmentsViewActive };
    if (addressThreadId === undefined) return;
    if (addressThreadId || attachmentsViewActive) {
      setMobilePane('reader');
      return;
    }
    if (mobilePane !== 'reader') return;
    focusRowThreadIdRef.current = prev.threadId ?? null;
    setMobilePane('list');
  }, [addressThreadId, attachmentsViewActive, mobilePane]);

  // Back on the list, keyboard and screen reader users continue from the row they had opened.
  useEffect(() => {
    if (mobilePane !== 'list') return;
    const threadId = focusRowThreadIdRef.current;
    focusRowThreadIdRef.current = null;
    if (!threadId || isWideMailLayout()) return;
    const row =
      rootRef.current?.querySelector<HTMLElement>(`[data-testid="mail-thread-select-${threadId}"]`) ??
      rootRef.current?.querySelector<HTMLElement>(`button[data-testid="mail-thread-item-${threadId}"]`);
    row?.focus();
  }, [mobilePane]);

  const requestedMailboxId = selectedMailboxId !== undefined ? selectedMailboxId : internalMailboxId;
  const activeMailbox = mailboxes.find((m) => m.id === requestedMailboxId) ?? mailboxes[0] ?? null;
  const effectiveMailboxId = activeMailbox?.id ?? null;

  const activeFolderId = selectedFolderId !== undefined ? selectedFolderId : internalFolderId;
  const activeThreadId = selectedThreadId !== undefined ? selectedThreadId : internalThreadId;

  const canSend = activeMailbox !== null && activeMailbox.role !== 'viewer';
  const defaultSignatureId = signatures[0]?.id ?? null;

  const visibleFolders = useMemo(
    () => (effectiveMailboxId ? folders.filter((f) => f.mailboxId === effectiveMailboxId) : []),
    [folders, effectiveMailboxId],
  );

  const activeFolder =
    visibleFolders.find((f) => f.id === activeFolderId) ?? visibleFolders[0] ?? null;
  const folderTitle = activeFolder
    ? activeFolder.name.trim() || MAIL_FOLDER_LABELS[activeFolder.kind]
    : 'Hộp thư đến';

  // Offer only the moves that change something: never the folder the threads are already in.
  // The results of a search over the whole mailbox can be in any folder, so there every move is offered.
  const folderKind = activeFolder?.kind ?? 'inbox';
  const spansFolders = searchScope === 'mailbox';
  const canArchive = canSend && Boolean(onArchiveThreads) && (spansFolders || folderKind !== 'archive');
  const canTrash = canSend && Boolean(onTrashThreads) && (spansFolders || folderKind !== 'trash');
  const canRestore =
    canSend &&
    Boolean(onRestoreThreads) &&
    (spansFolders || folderKind === 'archive' || folderKind === 'spam' || folderKind === 'trash');
  const canMarkSpam =
    canSend &&
    Boolean(onSpamThreads) &&
    (spansFolders || (folderKind !== 'spam' && folderKind !== 'sent' && folderKind !== 'drafts'));
  const canMarkUnread = canSend && Boolean(onMarkThreadsUnread) && (spansFolders || folderKind !== 'drafts');
  const folderNames = useMemo(
    () => Object.fromEntries(visibleFolders.map((f) => [f.id, f.name.trim() || MAIL_FOLDER_LABELS[f.kind]])),
    [visibleFolders],
  );

  const mailboxThreads = useMemo(
    () => (effectiveMailboxId ? threads.filter((t) => t.mailboxId === effectiveMailboxId) : []),
    [threads, effectiveMailboxId],
  );

  const filteredThreads = useMemo(() => {
    const localFilter = controlledQuickFilter === undefined ? quickFilter : 'all';
    const parsed = onSearchChange ? null : parseMailSearchQuery(searchQuery);
    return mailboxThreads.filter((thread) => {
      if (!threadMatchesQuickFilter(thread, localFilter)) return false;
      if (!parsed) return true;
      return threadMatchesParsedSearch(thread, parsed);
    });
  }, [controlledQuickFilter, mailboxThreads, onSearchChange, quickFilter, searchQuery]);

  const visibleSelectedBulkIds = useMemo(() => {
    if (selectedBulkIds.length === 0) return [];
    const visibleIds = new Set(filteredThreads.map((t) => t.id));
    return selectedBulkIds.filter((id) => visibleIds.has(id));
  }, [filteredThreads, selectedBulkIds]);

  const selectedThreadSummary =
    (activeThreadId
      ? filteredThreads.find((t) => t.id === activeThreadId) ??
        mailboxThreads.find((t) => t.id === activeThreadId) ??
        // A thread opened before a filter or search hid its row can still be answered, starred and moved.
        (activeThreadDetail?.id === activeThreadId && activeThreadDetail.mailboxId === effectiveMailboxId
          ? activeThreadDetail
          : null)
      : null) ?? null;

  // Bind internal draft strictly to the mailbox (and thread for replies/forwards) that created it so
  // prop-driven selectedMailboxId or thread changes immediately stop showing a stale draft on the same render.
  const scopedInternalDraft =
    internalDraft &&
    internalDraft.mailboxId === effectiveMailboxId &&
    (internalDraft.draft.mode === 'new' || internalDraft.threadId === (selectedThreadSummary?.id ?? null))
      ? internalDraft.draft
      : null;
  const activeDraft = composerDraft !== undefined ? composerDraft : scopedInternalDraft;

  const prevMailboxIdRef = useRef<string | null>(effectiveMailboxId);
  useEffect(() => {
    if (prevMailboxIdRef.current !== effectiveMailboxId) {
      prevMailboxIdRef.current = effectiveMailboxId;
      setInternalDraft(null);
      setSelectedBulkIds([]);
      setMobilePane((prev) => (prev === 'compose' ? 'list' : prev));
    }
  }, [effectiveMailboxId]);

  // Must run AFTER the effectiveMailboxId reset effect so restoring a parked draft during a mailbox switch
  // keeps mobilePane on 'compose' instead of getting reset back to 'list' (#13694).
  const lastRestoredDraftNonceRef = useRef<number | null>(null);
  useEffect(() => {
    if (!restoredDraftNonce || restoredDraftNonce === lastRestoredDraftNonceRef.current) return;
    lastRestoredDraftNonceRef.current = restoredDraftNonce;
    if (!activeDraft) return;
    setMobilePane('compose');
  }, [activeDraft, restoredDraftNonce]);

  // The page can close the composer by itself (the email was sent, or the draft discarded): leave the phone's compose
  // pane then, as the close button does.
  const hadDraftRef = useRef(false);
  useEffect(() => {
    const hadDraft = hadDraftRef.current;
    hadDraftRef.current = Boolean(activeDraft);
    if (!hadDraft || activeDraft || mobilePane !== 'compose') return;
    const openThread = addressThreadId === undefined ? selectedThreadSummary : addressThreadId;
    setMobilePane(openThread ? 'reader' : 'list');
  }, [activeDraft, addressThreadId, mobilePane, selectedThreadSummary]);

  const resolvedThreadDetail = useMemo<MailThreadDetailView | null>(() => {
    if (!effectiveMailboxId || !activeThreadId) return null;
    if (
      activeThreadDetail &&
      activeThreadDetail.id === activeThreadId &&
      activeThreadDetail.mailboxId === effectiveMailboxId
    ) {
      return activeThreadDetail;
    }
    if (!selectedThreadSummary) return null;
    return {
      ...selectedThreadSummary,
      messages: [],
    };
  }, [activeThreadDetail, activeThreadId, effectiveMailboxId, selectedThreadSummary]);

  // Reader actions follow the open thread's real folder membership (from thread_folder), not the list's default folder (#13694).
  const readerFolderKind = resolveThreadFolderKind(resolvedThreadDetail?.folderIds, visibleFolders, folderKind);
  const readerCanArchive = canSend && Boolean(onArchiveThreads) && readerFolderKind !== 'archive';
  const readerCanTrash = canSend && Boolean(onTrashThreads) && readerFolderKind !== 'trash';
  const readerCanRestore =
    canSend &&
    Boolean(onRestoreThreads) &&
    (readerFolderKind === 'archive' || readerFolderKind === 'spam' || readerFolderKind === 'trash');
  const readerCanMarkSpam =
    canSend &&
    Boolean(onSpamThreads) &&
    readerFolderKind !== 'spam' &&
    readerFolderKind !== 'sent' &&
    readerFolderKind !== 'drafts';
  const readerCanMarkUnread = canSend && Boolean(onMarkThreadsUnread) && readerFolderKind !== 'drafts';

  const setDraft = useCallback(
    (next: MailComposerDraft | null, threadId: string | null = null) => {
      if (composerDraft === undefined) {
        setInternalDraft(next ? { mailboxId: effectiveMailboxId, threadId, draft: next } : null);
      }
      onComposerDraftChange?.(next);
    },
    [composerDraft, effectiveMailboxId, onComposerDraftChange],
  );

  const handleSelectMailbox = useCallback(
    (mailboxId: string) => {
      if (selectedMailboxId === undefined) setInternalMailboxId(mailboxId);
      if (selectedFolderId === undefined) {
        const nextFolder = folders.find((f) => f.mailboxId === mailboxId);
        setInternalFolderId(nextFolder?.id ?? null);
      }
      if (selectedThreadId === undefined) {
        const nextThread = threads.find((t) => t.mailboxId === mailboxId);
        setInternalThreadId(nextThread?.id ?? null);
      }
      if (composerDraft === undefined) setInternalDraft(null);
      setSelectedBulkIds([]);
      setMobilePane('list');
      onSelectMailbox?.(mailboxId);
      const mailbox = mailboxes.find((m) => m.id === mailboxId);
      if (mailbox) setAnnouncement(`Đã chuyển sang hộp thư ${mailbox.displayName || mailbox.emailAddress}.`);
    },
    [
      composerDraft,
      folders,
      mailboxes,
      onSelectMailbox,
      selectedFolderId,
      selectedMailboxId,
      selectedThreadId,
      threads,
    ],
  );

  const handleSelectFolder = useCallback(
    (folderId: string) => {
      if (selectedFolderId === undefined) setInternalFolderId(folderId);
      setSelectedBulkIds([]);
      setMobilePane('list');
      onSelectFolder?.(folderId);
      const folder = folders.find((f) => f.id === folderId);
      if (folder) {
        const label = folder.name.trim() || MAIL_FOLDER_LABELS[folder.kind];
        setAnnouncement(`Đang xem thư mục ${label}.`);
      }
    },
    [folders, onSelectFolder, selectedFolderId],
  );

  const handleSelectThread = useCallback(
    (threadId: string) => {
      if (selectedThreadId === undefined) setInternalThreadId(threadId);
      setMobilePane('reader');
      onSelectThread?.(threadId);
      const found = mailboxThreads.find((t) => t.id === threadId);
      if (found) {
        setAnnouncement(`Đang mở hội thoại: ${found.subject || 'Không có tiêu đề'}.`);
      }
    },
    [mailboxThreads, onSelectThread, selectedThreadId],
  );

  const handleStartCompose = useCallback(() => {
    if (!canSend) return;
    composeNonceRef.current += 1;
    setDraft({ ...buildEmptyDraft('new', defaultSignatureId), resetNonce: composeNonceRef.current }, null);
    setMobilePane('compose');
    setAnnouncement('Đã mở khung soạn thư mới.');
  }, [canSend, defaultSignatureId, setDraft]);

  const handleStartReply = useCallback(
    (mode: Exclude<MailComposerMode, 'new'>) => {
      if (!canSend || !selectedThreadSummary) return;
      if (mode === 'forward' && !latestForwardableMessage(resolvedThreadDetail)) {
        setAnnouncement('Chưa có nội dung thư để chuyển tiếp. Hãy đợi thư tải xong rồi thử lại.');
        return;
      }
      if (mode !== 'forward' && !resolvedThreadDetail?.messages.some((m) => m.status !== 'draft')) {
        setAnnouncement('Chưa có nội dung thư để trả lời. Hãy đợi thư tải xong rồi thử lại.');
        return;
      }
      composeNonceRef.current += 1;
      setDraft(
        {
          ...buildReplyDraft(
            resolvedThreadDetail,
            selectedThreadSummary,
            mode,
            activeMailbox?.emailAddress ?? null,
            defaultSignatureId,
            forwardLanguage,
          ),
          resetNonce: composeNonceRef.current,
        },
        selectedThreadSummary.id,
      );
      setMobilePane('reader');
      setAnnouncement(mode === 'forward' ? 'Đã mở khung chuyển tiếp email.' : 'Đã mở khung trả lời email.');
    },
    [
      activeMailbox?.emailAddress,
      canSend,
      defaultSignatureId,
      forwardLanguage,
      resolvedThreadDetail,
      selectedThreadSummary,
      setDraft,
    ],
  );

  const handleOpenAiDraft = useCallback(
    (proposal: MailAiReplyDraftProposal) => {
      if (!canSend || !selectedThreadSummary) return;
      if (
        onEditDraft &&
        resolvedThreadDetail?.messages.some((m) => m.id === proposal.id && m.status === 'draft')
      ) {
        onEditDraft(proposal.id);
        setMobilePane('reader');
        setAnnouncement('Đã mở bản nháp gợi ý AI để bạn kiểm tra trước khi gửi.');
        return;
      }
      composeNonceRef.current += 1;
      const fallbackMode =
        proposal.mode && proposal.mode !== 'new' ? proposal.mode : 'reply';
      const base = buildReplyDraft(
        resolvedThreadDetail,
        selectedThreadSummary,
        fallbackMode,
        activeMailbox?.emailAddress ?? null,
        defaultSignatureId,
        forwardLanguage,
      );
      setDraft(
        {
          ...base,
          draftId: proposal.id,
          mode: proposal.mode ?? base.mode,
          replyToMessageId:
            proposal.replyToMessageId !== undefined ? proposal.replyToMessageId : base.replyToMessageId,
          to: proposal.to !== undefined ? proposal.to : base.to,
          cc: proposal.cc !== undefined ? proposal.cc : base.cc,
          bcc: proposal.bcc !== undefined ? proposal.bcc : base.bcc,
          subject: proposal.subject || base.subject,
          bodyText: proposal.bodyText,
          attachments: proposal.attachments !== undefined ? proposal.attachments : base.attachments,
          signatureId: null,
          draftVersion: proposal.draftVersion,
          draftContentHash: proposal.draftContentHash,
          visibility: proposal.visibility,
          tainted: true,
          resetNonce: composeNonceRef.current,
        },
        selectedThreadSummary.id,
      );
      setMobilePane('reader');
      setAnnouncement('Đã mở bản nháp gợi ý AI để bạn kiểm tra trước khi gửi.');
    },
    [
      activeMailbox?.emailAddress,
      canSend,
      defaultSignatureId,
      forwardLanguage,
      onEditDraft,
      resolvedThreadDetail,
      selectedThreadSummary,
      setDraft,
    ],
  );

  const handleCloseComposer = useCallback(() => {
    setDraft(null);
    if (mobilePane === 'compose') {
      // With an address, the first thread can be selected without having been opened: go back to the list then.
      const openThread = addressThreadId === undefined ? selectedThreadSummary : addressThreadId;
      setMobilePane(openThread ? 'reader' : 'list');
    }
    setAnnouncement('Đã đóng khung soạn thư.');
  }, [addressThreadId, mobilePane, selectedThreadSummary, setDraft]);

  const handleBackToList = useCallback(() => {
    focusRowThreadIdRef.current = activeThreadId;
    setMobilePane('list');
    setAnnouncement('Đã quay lại danh sách email.');
    if (!isWideMailLayout()) onCloseThread?.();
  }, [activeThreadId, onCloseThread]);

  const handleToggleBulkSelect = useCallback((threadId: string, checked: boolean) => {
    setSelectedBulkIds((prev) => {
      if (checked) return prev.includes(threadId) ? prev : [...prev, threadId];
      return prev.filter((id) => id !== threadId);
    });
  }, []);

  const handleToggleSelectAll = useCallback(
    (checked: boolean) => {
      if (!checked) {
        setSelectedBulkIds([]);
        return;
      }
      setSelectedBulkIds(filteredThreads.map((t) => t.id));
    },
    [filteredThreads],
  );

  const handleArchive = useCallback(
    (ids: string[]) => {
      if (!canArchive || !onArchiveThreads || ids.length === 0) return;
      onArchiveThreads(ids);
      setSelectedBulkIds((prev) => prev.filter((id) => !ids.includes(id)));
      setAnnouncement(`Đã lưu trữ ${ids.length} hội thoại.`);
    },
    [canArchive, onArchiveThreads],
  );

  const handleTrash = useCallback(
    (ids: string[]) => {
      if (!canTrash || !onTrashThreads || ids.length === 0) return;
      onTrashThreads(ids);
      setSelectedBulkIds((prev) => prev.filter((id) => !ids.includes(id)));
      setAnnouncement(`Đã chuyển ${ids.length} hội thoại vào thùng rác.`);
    },
    [canTrash, onTrashThreads],
  );

  // Shared by the reader and the bulk bar, so only the threads acted on lose their tick.
  const untick = (ids: string[]) => setSelectedBulkIds((prev) => prev.filter((id) => !ids.includes(id)));

  const handleRestore = (ids: string[]) => {
    onRestoreThreads?.(ids);
    untick(ids);
    setAnnouncement(`Đã chuyển ${ids.length} hội thoại về hộp thư đến.`);
  };

  const handleSpam = (ids: string[]) => {
    onSpamThreads?.(ids);
    untick(ids);
    setAnnouncement(`Đã chuyển ${ids.length} hội thoại vào thư rác.`);
  };

  const handleMarkUnread = (ids: string[]) => {
    onMarkThreadsUnread?.(ids);
    untick(ids);
    setAnnouncement(`Đã đánh dấu chưa đọc ${ids.length} hội thoại.`);
  };

  const handleSend = useCallback(
    (payload: MailComposerSendPayload) => {
      onSendEmail?.(payload);
      setAnnouncement('Đang gửi email...');
    },
    [onSendEmail],
  );

  useEffect(() => {
    if (!syncStatus?.message) return;
    setAnnouncement(syncStatus.message);
  }, [syncStatus?.message]);

  useEffect(() => {
    if (pendingThreadState === 'unavailable' && !resolvedThreadDetail) setAnnouncement('Không mở được email này.');
  }, [pendingThreadState, resolvedThreadDetail]);

  useEffect(() => {
    if (composerConflict?.code === 'DRAFT_CONFLICT') {
      setAnnouncement('Xung đột phiên bản bản nháp (409 DRAFT_CONFLICT). Hãy tải lại hoặc ghi đè trước khi gửi.');
    }
  }, [composerConflict]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      // Settings, send confirmation and cross-app dialogs own the keyboard while they are open.
      if (hasOpenModalDialog(document)) return;

      if (event.key === 'Escape') {
        if (showShortcutsHelp) {
          event.preventDefault();
          setShowShortcutsHelp(false);
          return;
        }
        if (activeDraft) {
          event.preventDefault();
          handleCloseComposer();
          return;
        }
        if (mobilePane === 'reader') {
          event.preventDefault();
          handleBackToList();
        } else if (mobilePane === 'folders') {
          event.preventDefault();
          setMobilePane('list');
          setAnnouncement('Đã quay lại danh sách email.');
        }
        return;
      }

      if (!shortcutsEnabled) return;
      if (isEditableKeyboardTarget(event.target)) return;

      if (event.key === 'j' || event.key === 'k') {
        if (filteredThreads.length === 0) return;
        event.preventDefault();
        const idx = filteredThreads.findIndex((t) => t.id === activeThreadId);
        const nextIdx =
          event.key === 'j'
            ? idx < 0
              ? 0
              : Math.min(filteredThreads.length - 1, idx + 1)
            : idx <= 0
              ? 0
              : idx - 1;
        const target = filteredThreads[nextIdx];
        if (target) handleSelectThread(target.id);
        return;
      }

      const replyMode =
        event.key === 'r' ? 'reply' : event.key === 'a' ? 'reply_all' : event.key === 'f' ? 'forward' : null;
      if (replyMode && selectedThreadSummary && canSend && !activeDraft) {
        event.preventDefault();
        if (event.repeat) return;
        handleStartReply(replyMode);
        return;
      }

      // Move and star keys act only on a thread the user can see: open in the reader (hidden behind the list on a
      // narrow screen) and still listed (an archived thread can stay open after its row has gone).
      const allPanesVisible = isWideMailLayout();
      const openThread =
        (allPanesVisible || mobilePane === 'reader'
          ? filteredThreads.find((t) => t.id === selectedThreadSummary?.id)
          : undefined) ?? null;
      const tickedIds = allPanesVisible || mobilePane === 'list' ? visibleSelectedBulkIds : [];

      if ((event.key === 'e' || event.key === '#') && canSend && !activeDraft) {
        const targetIds =
          tickedIds.length > 0
            ? tickedIds
            : openThread
              ? [openThread.id]
              : [];
        if (targetIds.length === 0) return;
        event.preventDefault();
        // Holding the key would move one thread after another as the next one opens.
        if (event.repeat) return;
        if (event.key === 'e') handleArchive(targetIds);
        else handleTrash(targetIds);
        return;
      }

      if (event.key === 's' && openThread && canSend && onToggleStar && !activeDraft) {
        event.preventDefault();
        if (event.repeat) return;
        const nextFlagged = !openThread.isFlagged;
        onToggleStar(openThread.id, nextFlagged);
        setAnnouncement(nextFlagged ? 'Đã gắn sao hội thoại.' : 'Đã bỏ gắn sao hội thoại.');
        return;
      }

      if (event.key === 'c' && canSend && !activeDraft) {
        event.preventDefault();
        handleStartCompose();
        return;
      }

      if (event.key === '/') {
        event.preventDefault();
        searchInputRef.current?.focus();
        return;
      }

      if (event.key === '?') {
        event.preventDefault();
        setShowShortcutsHelp((prev) => !prev);
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [
    activeDraft,
    activeThreadId,
    canSend,
    filteredThreads,
    handleArchive,
    handleBackToList,
    handleCloseComposer,
    handleSelectThread,
    handleStartCompose,
    handleStartReply,
    handleTrash,
    mobilePane,
    onToggleStar,
    selectedThreadSummary,
    shortcutsEnabled,
    showShortcutsHelp,
    visibleSelectedBulkIds,
  ]);

  const showFoldersPane = mobilePane === 'folders';
  const showListPane = mobilePane === 'list';
  const showReaderPane = mobilePane === 'reader' || mobilePane === 'compose';
  const foldersResize = useResizableSidebar({
    id: 'mail-folders',
    minWidth: 180,
    defaultWidth: 232,
    maxWidth: 360,
    reservedViewportWidth: 200 + 340 + 300,
  });

  return (
    <div
      ref={rootRef}
      data-testid="mail-workspace"
      data-mobile-pane={mobilePane}
      data-ai-enabled={aiEnabled ? 'true' : 'false'}
      style={{ '--ludy-mail-folders-w': `${foldersResize.width}px` } as CSSProperties}
      className={cn(
        'relative grid h-full min-h-0 w-full grid-cols-1 overflow-hidden bg-background text-foreground lg:grid-cols-[var(--ludy-mail-folders-w)_340px_minmax(0,1fr)] xl:grid-cols-[var(--ludy-mail-folders-w)_360px_minmax(0,1fr)]',
        className,
      )}
    >
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="mail-live-region"
        className="sr-only"
      >
        {announcement}
      </div>

      <div className={cn('relative min-h-0 flex-col', showFoldersPane ? 'flex' : 'hidden lg:flex')}>
        <MailFolderRail
          mailboxes={mailboxes}
          selectedMailboxId={effectiveMailboxId}
          folders={visibleFolders}
          selectedFolderId={activeFolder?.id ?? null}
          canCompose={canSend}
          onSelectMailbox={handleSelectMailbox}
          onSelectFolder={handleSelectFolder}
          onCompose={handleStartCompose}
          onOpenSettings={onOpenSettings}
          onToggleShortcutsHelp={() => setShowShortcutsHelp((prev) => !prev)}
          onConnectMailbox={onConnectMailbox}
          onOpenAttachments={
            onOpenAttachments
              ? () => {
                  onOpenAttachments();
                  setMobilePane('reader');
                }
              : undefined
          }
          attachmentsViewActive={attachmentsViewActive}
          onSyncNow={onSyncNow}
          syncing={syncStatus?.state === 'syncing'}
          isPinned={isPinned}
          onTogglePin={onTogglePin}
        />
        <SidebarResizeHandle
          controller={foldersResize}
          label={resizeFoldersLabel}
          breakpoint="lg"
        />
      </div>

      <div className={cn('min-h-0 flex-col', showListPane ? 'flex' : 'hidden lg:flex')}>
        <MailThreadList
          folderTitle={folderTitle}
          threads={filteredThreads}
          selectedThreadId={selectedThreadSummary?.id ?? null}
          searchQuery={searchQuery}
          searchScope={searchScope}
          onSearchScopeChange={onSearchScopeChange}
          folderNames={folderNames}
          quickFilter={quickFilter}
          aiEnabled={aiEnabled}
          selectedIds={canSend ? visibleSelectedBulkIds : []}
          syncStatus={syncStatus}
          searchInputRef={searchInputRef}
          canCompose={canSend}
          onSearchChange={handleSearchChange}
          onQuickFilterChange={(filter) => {
            if (controlledQuickFilter === undefined) setInternalQuickFilter(filter);
            onQuickFilterChange?.(filter);
          }}
          loading={threadsLoading}
          onSelectThread={handleSelectThread}
          onThreadPrefetchStart={onThreadPrefetchStart}
          onThreadPrefetchCancel={onThreadPrefetchCancel}
          onToggleStar={canSend ? onToggleStar : undefined}
          onToggleImportant={canSend ? onToggleImportant : undefined}
          onToggleBulkSelect={canSend ? handleToggleBulkSelect : undefined}
          onToggleSelectAll={canSend ? handleToggleSelectAll : undefined}
          hasMore={hasMoreThreads}
          loadingMore={loadingMoreThreads}
          onLoadMore={onLoadMoreThreads}
          onBulkArchive={canArchive ? handleArchive : undefined}
          onBulkTrash={canTrash ? handleTrash : undefined}
          onBulkRestore={canRestore ? handleRestore : undefined}
          onBulkSpam={canMarkSpam ? handleSpam : undefined}
          onBulkMarkUnread={canMarkUnread ? handleMarkUnread : undefined}
          onBulkMarkRead={
            canSend && onMarkThreadsRead
              ? (ids) => {
                  onMarkThreadsRead(ids);
                  untick(ids);
                  setAnnouncement(`Đã đánh dấu đã đọc ${ids.length} hội thoại.`);
                }
              : undefined
          }
          onOpenFolders={() => setMobilePane('folders')}
          onCompose={handleStartCompose}
          labels={listLabels}
        />
      </div>

      <div className={cn('min-h-0 flex-col', showReaderPane ? 'flex' : 'hidden lg:flex')}>
        <MailThreadReader
          thread={activeDraft?.mode === 'new' ? null : resolvedThreadDetail}
          aiEnabled={aiEnabled}
          aiSummaryDetail={aiSummaryDetail}
          aiSummaryLoading={aiSummaryLoading}
          aiDraftLoading={aiDraftLoading}
          aiSummarizeLabel={aiSummarizeLabel}
          aiSummarizeRefreshLabel={aiSummarizeRefreshLabel}
          aiDraftLabel={aiDraftLabel}
          canSend={canSend}
          composerDraft={activeDraft}
          composerConflict={composerConflict}
          composerSending={composerSending}
          composerSaving={composerSaving}
          signatures={signatures}
          contactSuggestions={contactSuggestions}
          attachmentSlot={attachmentSlot}
          threadLinksSlot={threadLinksSlot}
          sendingFinanceAttachmentId={sendingFinanceAttachmentId}
          mailboxEmail={activeMailbox?.emailAddress}
          onBack={handleBackToList}
          onStartReply={handleStartReply}
          onOpenAiDraft={handleOpenAiDraft}
          onRequestAiSummary={onRequestAiSummary}
          onToggleStar={canSend ? onToggleStar : undefined}
          onToggleImportant={canSend ? onToggleImportant : undefined}
          // On a phone the reader covers the list: go back to it, so a second tap cannot hit the next thread.
          onArchiveThread={
            readerCanArchive && onArchiveThreads
              ? (id) => {
                  onArchiveThreads([id]);
                  setMobilePane('list');
                  setAnnouncement('Đã lưu trữ hội thoại.');
                }
              : undefined
          }
          onTrashThread={
            readerCanTrash && onTrashThreads
              ? (id) => {
                  onTrashThreads([id]);
                  setMobilePane('list');
                  setAnnouncement('Đã chuyển hội thoại vào thùng rác.');
                }
              : undefined
          }
          onRestoreThread={
            readerCanRestore
              ? (id) => {
                  handleRestore([id]);
                  setMobilePane('list');
                }
              : undefined
          }
          onSpamThread={
            readerCanMarkSpam
              ? (id) => {
                  handleSpam([id]);
                  setMobilePane('list');
                }
              : undefined
          }
          onMarkThreadUnread={
            readerCanMarkUnread
              ? (id) => {
                  handleMarkUnread([id]);
                  focusRowThreadIdRef.current = id;
                  setMobilePane('list');
                  if (!isWideMailLayout()) onCloseThread?.();
                }
              : undefined
          }
          onForwardToChat={onForwardToChat}
          onCreateTask={onCreateTask}
          onLinkCrm={onLinkCrm}
          onAllowRemoteImagesChange={(msgId, allow) => {
            onAllowRemoteImagesChange?.(msgId, allow);
            setAnnouncement(allow ? 'Đã hiển thị ảnh ngoài cho email.' : 'Đã chặn ảnh ngoài cho email.');
          }}
          onDownloadAttachment={onDownloadAttachment}
          onPreviewAttachment={onPreviewAttachment}
          onSendAttachmentToFinance={onSendAttachmentToFinance}
          onSendEmail={handleSend}
          onSaveDraft={onSaveDraft}
          onDraftChange={onComposerFieldChange}
          shareable={activeMailbox?.scope === 'shared' && canSend}
          currentUserId={currentUserId}
          onReloadDraft={onReloadDraft}
          onOverwriteDraft={onOverwriteDraft}
          onAttachFiles={onAttachFiles}
          onDropFiles={onDropFiles}
          onRemoveAttachment={onRemoveAttachment}
          onRequestAiDraft={onRequestAiDraft}
          onCloseComposer={handleCloseComposer}
          onResendAmbiguous={onResendAmbiguous}
          onEditDraft={onEditDraft}
          onDiscardDraft={onDiscardDraft}
          onDiscardComposer={onDiscardComposer}
          onReopenFailed={
            onReopenFailed
              ? (messageId) => {
                  onReopenFailed(messageId);
                  setAnnouncement('Đã mở lại email gửi lỗi trong khung soạn thư. Email chưa được gửi.');
                }
              : undefined
          }
          onMessageExpand={onMessageExpand}
          onExportEml={onExportEml}
          labels={readerLabels}
          printLabels={printLabels}
          composerLabels={composerLabels}
          overrideContent={readerOverrideSlot}
          pendingThreadState={pendingThreadState}
        />
      </div>

      {showShortcutsHelp && (
        <aside
          aria-label="Bảng phím tắt bàn phím"
          data-testid="mail-shortcuts-help"
          className="absolute right-4 bottom-4 z-40 w-80 max-w-[calc(100%-2rem)] rounded-xl border border-border bg-popover p-4 text-popover-foreground shadow-sm group-data-[vy-dock-floating=true]/main:bottom-20"
        >
          <div className="flex items-center justify-between gap-2 pb-2">
            <h2 className="text-sm font-semibold text-foreground">Phím tắt bàn phím</h2>
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label="Đóng bảng phím tắt"
              onClick={() => setShowShortcutsHelp(false)}
              data-testid="mail-shortcuts-close-btn"
            >
              <NavIcon name="close" />
            </Button>
          </div>
          <div className="mb-3 flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-2.5 py-2 text-xs">
            <span>Bật phím tắt đơn ký tự</span>
            <Switch
              checked={shortcutsEnabled}
              aria-label="Bật phím tắt đơn ký tự"
              data-testid="mail-shortcuts-toggle"
              onCheckedChange={(checked) => {
                setShortcutsEnabled(Boolean(checked));
                setAnnouncement(checked ? 'Đã bật phím tắt bàn phím.' : 'Đã tắt phím tắt bàn phím.');
              }}
            />
          </div>
          <dl className="space-y-1.5 text-xs">
            {MAIL_SHORTCUTS.map((item) => (
              <div key={item.key} className="flex items-center justify-between gap-2">
                <dt className="text-muted-foreground">{item.label}</dt>
                <dd className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-foreground">
                  {item.key}
                </dd>
              </div>
            ))}
          </dl>
        </aside>
      )}
    </div>
  );
}
