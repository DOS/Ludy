// SPDX-License-Identifier: AGPL-3.0-only
// Live /$slug/mail 3-pane business webmail route (#13558, Refs #13355, docs/plan/ludy-mail.md Sections 3-7).
// Connects MailWorkspace to live orpc.mail.* procedures, /api/mail/message-preview HMAC iframe tickets,
// mailbox connect/settings/shared-member dialogs, attachment finder/upload/download, 409 DRAFT_CONFLICT recovery,
// and explicit human R2 Gửi confirmation. 100% functional with AI off; strict Vy-only boundary (DESIGN.md 1.1).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate, useParams, useRouter, useSearch } from '@tanstack/react-router';
import { useLocale, useTranslations } from 'use-intl';
import {
  MAIL_ATTACHMENTS_MAX_BYTES,
  type MailAttachmentCursor,
  type MailAttachmentFinderItem,
  type MailMailboxView,
  type MailMessageView as ContractMailMessageView,
  type MailThreadCursor,
  type MailThreadSummaryView as ContractMailThreadSummaryView,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { MailHostedDomainsCard } from '../components/mail-hosted-domains.tsx';
import { MailAttachmentsPanel } from '../components/mail/mail-attachments-panel.tsx';
import {
  MailAttachmentPreviewDialog,
  base64ToBytes,
  classifyAttachmentPreview,
  verifyAttachmentMagicBytes,
  type MailAttachmentPreviewItem,
  type MailAttachmentPreviewKind,
} from '../components/mail/mail-attachment-preview.tsx';
import {
  addSessionAttachmentFailure,
  formatSessionAttachmentFailureSummary,
  hasSessionUploadFailureSince,
  partitionDroppedFilesBySize,
  remainingUnattachedSlice,
  type AttachmentFileIdentity,
  type UploadAttachmentOutcome,
} from '../components/mail/mail-composer-format.ts';
import {
  createAttachmentErrorStashState,
  reduceAttachmentErrorStash,
  type AttachmentErrorStashAction,
  type AttachmentErrorStashState,
} from '../lib/mail-attachment-error-stash.ts';
import { buildMailContactSuggestions } from '../components/mail/mail-contact-suggestions.ts';
import { buildEmlFilename, buildThreadEml, downloadEmlFile } from '../components/mail/mail-export.ts';
import {
  composeMailServerSearchQuery,
  composeMailServerSenderQuery,
  parseMailSearchQuery,
  resolveMailSearchScope,
  type MailSearchScope,
} from '../components/mail/mail-search-filters.ts';
import {
  allocateUndoSendRecordId,
  createUndoSendController,
  deleteFailedUndoSendForOrg,
  getFailedUndoSendsForOrg,
  MAIL_UNDO_SEND_DELAY_MS,
  mergeDraftWithSavedMetadata,
  pickNewerSavedDraft,
  saveFailedUndoSendForOrg,
  subscribeFailedUndoSends,
  type FailedUndoSendRecord,
  type MailUndoSendController,
} from '../components/mail/mail-undo-send.ts';
import {
  MailCreateTaskDialog,
  MailForwardToChatDialog,
  MailLinkCrmDialog,
  MailThreadLinksStrip,
} from '../components/mail/mail-cross-app-dialogs.tsx';
import {
  appendSignatureToBody,
  buildAutoMarkReadKey,
  buildMailboxSignatures,
  computePreviewTicketRefreshDelayMs,
  computePreviewTicketRetryDelayMs,
  extractDraftConflict,
  hasDraftContent,
  isSameMailView,
  mapAiDraftResultToComposer,
  mapFailedMessageToComposer,
  mapFolderToUi,
  mapMailboxToUi,
  mapServerDraftToComposer,
  mapThreadDetailToUi,
  mapThreadSummaryToUi,
  mergeComposerFieldChange,
  mergeSavedAttachments,
  mergeThreadPages,
  nextAttachmentCursor,
  planMailboxSwitchDraftTransition,
  quickFilterToThreadListInput,
  reconcileDiscardedDraftHeldThreads,
  reconcileMovedHeldThreads,
  recordDraftEdit,
  recordDraftSaved,
  resolveActiveThreadId,
  resolveDiscardTarget,
  resolveDraftReloadThreadId,
  resolveDraftSaveThreadId,
  resolveMailCrossAppCapabilities,
  resolveReplyThreadingHeaders,
  resolveServerDraftMode,
  shouldAbortSendAfterUploadWait,
  shouldApplyAiDraftToComposer,
  shouldAutoMarkRead,
  threadIdToReleaseFromHeldUnread,
  type MailComposerSnapshot,
  type MailDraftEdits,
  type ParkedMailDraft,
} from '../components/mail/mail-mappers.ts';
import { MailRecipientSearchProvider } from '../components/mail/mail-recipient-search.tsx';
import { MailReconnectNotice, canReconnectMailbox } from '../components/mail/mail-reconnect.tsx';
import { MailSettingsDialog, type MailSettingsTab } from '../components/mail/mail-settings-dialog.tsx';
import { isSafePreviewUrl, isWideMailLayout, sanitizeAttachmentFilename } from '../components/mail/mail-utils.ts';
import { MailWorkspace } from '../components/mail/mail-workspace.tsx';
import type {
  MailAiActionItem,
  MailAiSummaryDetail,
  MailAttachmentView,
  MailComposerDraft,
  MailDraftVisibility,
  MailComposerSendPayload,
  MailDraftConflict,
  MailQuickFilter,
  MailSyncStatus,
} from '../components/mail/types.ts';
import { PageSkeleton, ScreenTitle } from '../components/ui.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { client, clientForOrg, errorMessage, getCurrentOrg, isTrustedMailPreviewUrl, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import {
  createHoverPrefetchScheduler,
  defaultMailThreadGetInput,
  invalidateMailPrefetchMailbox,
  invalidateMailPrefetchOrg,
  mailThreadHoverKey,
  normalizeMailUuid,
  prefetchMailThread,
  scheduleIdleMailWarm,
  selectIdleWarmMailTargets,
  shouldSkipMailPrefetchForConnection,
  type HoverPrefetchScheduler,
  type MailThreadWarmTarget,
} from '../lib/mail-prefetch.ts';
import { useAppRailHidden } from '../lib/app-rail-prefs.ts';
import { uploadMailDraftAttachment } from '../lib/attachments.ts';
import { useAppRailPinControl } from '../lib/app-rail-pins-context.tsx';
import { getConfig } from '../lib/auth.ts';
import { toast } from '../lib/toast.ts';
import {
  useCrmAppEnabled,
  useFinanceAppEnabled,
  useMessengerAppEnabled,
  useProjectsAppEnabled,
} from '../lib/cross-app-modules.ts';

const MAIL_NAV_PATH = '/$slug/mail' as const;
const AUTOSAVE_DEBOUNCE_MS = 1500;
const SEARCH_DEBOUNCE_MS = 250;
const ATTACHMENTS_PAGE_SIZE = 50;

export interface MailRouteSearch {
  mailbox?: string | undefined;
  folder?: string | undefined;
  thread?: string | undefined;
  filter?: Exclude<MailQuickFilter, 'all'> | undefined;
  view?: 'attachments' | undefined;
}

interface QueuedUndoSend {
  recordId: number;
  userId: string | null;
  orgSlug: string;
  payload: MailComposerSendPayload;
  draftSnapshot: MailComposerDraft;
  originMailboxId: string;
  originReplyContext: {
    threadId: string | null;
    inReplyTo: string | undefined;
    referencesIds: string[] | undefined;
  } | null;
  originActiveThreadId: string | null;
  originThreadDetail:
    | {
        thread: { id: string; mailboxId: string };
        messages: ContractMailMessageView[];
      }
    | undefined;
  sessionId: number;
  chainToken: number | null;
  uploadFailuresBefore: number;
  signaturesSnapshot: ReturnType<typeof buildMailboxSignatures>;
}

function triggerBytesDownload(filename: string, contentType: string, bytes: Uint8Array<ArrayBuffer>): void {
  const blob = new Blob([bytes], { type: contentType || 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = sanitizeAttachmentFilename(filename);
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function triggerBase64Download(filename: string, contentType: string, contentBase64: string): void {
  triggerBytesDownload(filename, contentType, base64ToBytes(contentBase64));
}

export function MailPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const search = useSearch({ strict: false }) as MailRouteSearch;
  const navigate = useNavigate();
  const router = useRouter();
  const t = useTranslations('ludyMail');
  const tNav = useTranslations('nav');
  const locale = useLocale();
  const aiLanguage: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';
  const { unpinItem } = useAppRailPinControl();
  const deploymentAiOn = getConfig().aiEnabled === true;
  const aiAvailability = useAiAvailability('mail', { enabled: deploymentAiOn });
  const aiEnabled = deploymentAiOn && aiAvailability.status !== 'off';
  const messengerEnabled = useMessengerAppEnabled();
  const projectsEnabled = useProjectsAppEnabled();
  const crmEnabled = useCrmAppEnabled();
  const financeEnabled = useFinanceAppEnabled();

  const [searchInput, setSearchInput] = useState('');
  // What the person chose for the current search; null keeps the default of the open folder.
  const [chosenSearchScope, setChosenSearchScope] = useState<MailSearchScope | null>(null);
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [attachmentSearch, setAttachmentSearch] = useState('');
  const [debouncedAttachmentSearch, setDebouncedAttachmentSearch] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<MailSettingsTab>('connect');
  const [settingsReconnectId, setSettingsReconnectId] = useState<string | undefined>(undefined);
  const [extraThreads, setExtraThreads] = useState<ContractMailThreadSummaryView[]>([]);
  const [keptThreads, setKeptThreads] = useState<ContractMailThreadSummaryView[]>([]);
  const [cursorOverride, setCursorOverride] = useState<MailThreadCursor | null | undefined>(undefined);
  const [loadingMore, setLoadingMore] = useState(false);
  const [previewUrls, setPreviewUrls] = useState<Record<string, string>>({});
  const [remoteImagesMap, setRemoteImagesMap] = useState<Record<string, boolean>>({});
  const [composerDraft, setComposerDraft] = useState<MailComposerDraft | null>(null);
  const [restoredDraftNonce, setRestoredDraftNonce] = useState<number | null>(null);
  const [composerConflict, setComposerConflict] = useState<MailDraftConflict | null>(null);
  const [pendingSend, setPendingSend] = useState<{
    payload: MailComposerSendPayload;
    sessionId: number;
    uploadFailuresBefore: number;
  } | null>(null);
  // A draft the person asked to discard: one saved in the open conversation, or the one in the composer.
  const [pendingDiscard, setPendingDiscard] = useState<
    { kind: 'saved'; messageId: string; draftVersion: number } | { kind: 'composer'; sessionId: number } | null
  >(null);
  const [syncBanner, setSyncBanner] = useState<MailSyncStatus | undefined>(undefined);
  const [actionError, setActionError] = useState<string | null>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [downloadingAttachmentId, setDownloadingAttachmentId] = useState<string | null>(null);
  const [uploadingAttachmentCount, setUploadingAttachmentCount] = useState(0);
  const [sendingFinanceAttachmentId, setSendingFinanceAttachmentId] = useState<string | null>(null);
  const [previewState, setPreviewState] = useState<{
    attachment: MailAttachmentPreviewItem;
    previewKind: MailAttachmentPreviewKind;
    blobUrl: string | null;
    pdfBytes: Uint8Array<ArrayBuffer> | null;
    loading: boolean;
    error: string | null;
  } | null>(null);
  const [undoSendUi, setUndoSendUi] = useState<{
    id: number;
    secondsLeft: number;
    subject: string;
  } | null>(null);
  const [failedUndoSends, setFailedUndoSends] = useState<
    FailedUndoSendRecord<{
      draft: MailComposerDraft;
      replyContext: QueuedUndoSend['originReplyContext'];
      chainToken: number | null;
      conflict: MailDraftConflict | null;
    }>[]
  >([]);
  const [aiSummaryByThreadId, setAiSummaryByThreadId] = useState<
    Record<
      string,
      {
        detail: MailAiSummaryDetail;
        threadLastMessageAt: string | null;
        serverAiSummary: string | null;
      }
    >
  >({});
  const [forwardChatThreadId, setForwardChatThreadId] = useState<string | null>(null);
  const [createTaskModal, setCreateTaskModal] = useState<{
    threadId: string;
    title: string;
    description: string;
  } | null>(null);
  const [linkCrmThreadId, setLinkCrmThreadId] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const latestDraftRef = useRef<MailComposerDraft | null>(null);
  const composerSessionIdRef = useRef(0);
  const composerReplyContextRef = useRef<{
    threadId: string | null;
    inReplyTo: string | undefined;
    referencesIds: string[] | undefined;
  } | null>(null);
  const threadQueryKeyRef = useRef('');
  const activeThreadIdRef = useRef<string | null>(null);
  const prefetchSchedulerRef = useRef<HoverPrefetchScheduler | null>(null);
  const pendingPrefetchRef = useRef<{
    key: string;
    target: MailThreadWarmTarget;
    orgSlug: string;
    userId: string;
    mailboxId: string;
    epoch: number;
  } | null>(null);
  const visibleThreadsByIdRef = useRef<Map<string, ContractMailThreadSummaryView>>(new Map());
  const prevPrefetchScopeRef = useRef<{
    orgSlug: string;
    userId: string | null;
    mailboxId: string | null;
    folderId: string | null;
  } | null>(null);
  const [pageVisible, setPageVisible] = useState(
    () => typeof document === 'undefined' || document.visibilityState === 'visible',
  );
  const [warmGeneration, setWarmGeneration] = useState(0);
  const composerConflictRef = useRef<MailDraftConflict | null>(null);
  const savePendingRef = useRef(false);
  const sendInFlightRef = useRef(false);
  const draftEditsRef = useRef<MailDraftEdits>({ sessionId: 0, revision: 0, savedRevision: 0 });
  const draftOpQueueRef = useRef<Promise<void>>(Promise.resolve());
  const draftStateBySessionRef = useRef<
    Map<
      number,
      {
        draftId: string;
        threadId: string | null;
        draftVersion: number;
        draftContentHash: string;
        confirmedVisibility?: MailDraftVisibility;
        attachments: MailComposerDraft['attachments'];
      }
    >
  >(new Map());
  const activeAttachmentUploadsRef = useRef(0);
  const uploadFailuresBySessionRef = useRef(
    new Map<number, { count: number; lastError: string | null }>(),
  );
  const attachmentErrorStashRef = useRef<AttachmentErrorStashState>(
    createAttachmentErrorStashState(),
  );
  const attachmentDismissHintRef = useRef('');
  attachmentDismissHintRef.current = t('attachmentsDismissToSendHint');
  const inFlightFirstSaveBySessionRef = useRef(
    new Map<number, { count: number; mailboxId: string; chainToken: number | null }>(),
  );
  const applyAttachmentErrorStash = useCallback(
    (action: AttachmentErrorStashAction): AttachmentErrorStashState => {
      const prev = attachmentErrorStashRef.current;
      const next = reduceAttachmentErrorStash(prev, action);
      attachmentErrorStashRef.current = next;
      if (next.active !== prev.active || action.type === 'clearActive') {
        setAttachmentError(
          formatSessionAttachmentFailureSummary(
            next.active,
            composerSessionIdRef.current,
            attachmentDismissHintRef.current,
          ),
        );
      }
      return next;
    },
    [],
  );
  const pendingAutosaveSessionAfterUploadRef = useRef<number | null>(null);
  const autosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const requestedPreviewExpiryRef = useRef<Map<string, number>>(new Map());
  const inFlightPreviewKeysRef = useRef<Set<string>>(new Set());
  const previewRetryCountRef = useRef<Map<string, number>>(new Map());
  const previewRefreshTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const activePreviewKeysRef = useRef<Set<string>>(new Set());
  const mintPreviewTicketRef = useRef<(messageId: string, allowRemoteImages: boolean) => Promise<void>>(
    async () => undefined,
  );
  const autoMarkedReadRef = useRef<Map<string, string>>(new Map());
  // Threads the user marked unread: not marked read again by themselves until the user opens them again.
  const [heldUnreadIds, setHeldUnreadIds] = useState<ReadonlySet<string>>(new Set());
  const inFlightFinanceAttachmentsRef = useRef<Set<string>>(new Set());
  const activeMailboxIdRef = useRef<string | null>(null);
  const activeOrgSlugRef = useRef<string>(slug);
  activeOrgSlugRef.current = slug;
  const draftStateByTokenRef = useRef<
    Map<
      number,
      {
        draftId: string;
        threadId: string | null;
        draftVersion: number;
        draftContentHash: string;
        confirmedVisibility?: MailDraftVisibility;
        attachments: MailComposerDraft['attachments'];
      }
    >
  >(new Map());
  const parkedDraftsRef = useRef<Map<string, ParkedMailDraft>>(new Map());
  const nextParkedSaveTokenRef = useRef(1);
  const activeDraftTokenRef = useRef<number | null>(null);
  const activeChainTokenRef = useRef<number | null>(null);
  const removedAttachmentsByTokenRef = useRef<Map<number, Set<string>>>(new Map());
  const activeSendOriginSessionRef = useRef<number | null>(null);
  const inFlightSendSessionsRef = useRef<Set<number>>(new Set());
  const inFlightSendDraftIdsRef = useRef<Set<string>>(new Set());
  const parkedSendsRef = useRef<Map<number, { mailboxId: string; token: number; chainToken: number }>>(new Map());
  const prevSearchThreadRef = useRef<string | undefined>(search.thread);
  const prevActiveThreadIdRef = useRef<string | null>(null);
  const historyPopRef = useRef(false);
  const suppressNextPopRef = useRef(false);
  const previewBlobUrlRef = useRef<string | null>(null);
  const previewRequestIdRef = useRef(0);
  const undoSendControllerRef = useRef<MailUndoSendController<QueuedUndoSend> | null>(null);
  composerConflictRef.current = composerConflict;

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPopState = () => {
      if (suppressNextPopRef.current) {
        suppressNextPopRef.current = false;
        return;
      }
      historyPopRef.current = true;
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      const next = searchInput.trim();
      setDebouncedSearch(next);
      if (!next) setChosenSearchScope(null);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedAttachmentSearch(attachmentSearch.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [attachmentSearch]);

  const meQuery = useQuery(orpc.me.get.queryOptions());
  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions(),
    staleTime: 60_000,
  });

  const activeOrg = meQuery.data?.orgs.find((o) => o.slug === slug);
  const currentUserId = meQuery.data?.userId ?? null;
  const currentUserIdRef = useRef<string | null>(currentUserId);
  currentUserIdRef.current = currentUserId;
  const railOrgKey = activeOrg ? slug : null;
  const { hiddenSet: railHiddenSet, toggle: toggleRailHidden } = useAppRailHidden(railOrgKey);
  const isPinned = !railHiddenSet.has('mail');
  const handleToggleRailPin = () => {
    if (!railOrgKey) return;
    const willPin = !isPinned;
    toggleRailHidden('mail');
    if (!willPin) unpinItem?.(MAIL_NAV_PATH);
  };
  const orgRole = orgQuery.data?.role ?? activeOrg?.role ?? 'member';
  const canManageShared = orgRole === 'owner' || orgRole === 'admin';
  const canConnect = orgRole !== 'viewer';

  const providerStatusQuery = useQuery({
    ...orpc.mail.providerStatus.queryOptions({ input: {} }),
    staleTime: 60_000,
  });

  const wasSettingsOpenRef = useRef(false);
  useEffect(() => {
    const justOpened = settingsOpen && !wasSettingsOpenRef.current;
    wasSettingsOpenRef.current = settingsOpen;
    if (!justOpened || providerStatusQuery.isFetching) return;
    if (!providerStatusQuery.data || providerStatusQuery.isError) {
      void providerStatusQuery.refetch();
    }
  }, [
    settingsOpen,
    providerStatusQuery.data,
    providerStatusQuery.isError,
    providerStatusQuery.isFetching,
    providerStatusQuery.refetch,
  ]);

  const mailboxesQuery = useQuery({
    ...orpc.mail.mailboxList.queryOptions({ input: { includeDisconnected: false } }),
    staleTime: 10_000,
    refetchInterval: syncBanner?.state === 'syncing' ? 2_000 : 15_000,
  });

  const rawMailboxes: MailMailboxView[] = mailboxesQuery.data ?? [];
  const activeMailbox =
    (search.mailbox ? rawMailboxes.find((m) => m.id === search.mailbox) : undefined) ??
    rawMailboxes[0] ??
    null;
  const activeMailboxId = activeMailbox?.id ?? null;
  activeMailboxIdRef.current = activeMailboxId;

  const foldersQuery = useQuery({
    ...orpc.mail.folderList.queryOptions({
      input: { mailboxId: activeMailboxId ?? '00000000-0000-0000-0000-000000000000' },
    }),
    enabled: Boolean(activeMailboxId),
    staleTime: 10_000,
    refetchInterval: syncBanner?.state === 'syncing' ? 2_000 : 15_000,
  });

  const rawFolders = foldersQuery.data ?? [];
  const uiFolders = useMemo(() => rawFolders.map(mapFolderToUi), [rawFolders]);

  const activeFolder = useMemo(() => {
    if (rawFolders.length === 0) return null;
    if (search.folder) {
      const byId = rawFolders.find((f) => f.id === search.folder);
      if (byId) return byId;
      const byKind = rawFolders.find((f) => f.kind === search.folder);
      if (byKind) return byKind;
    }
    return rawFolders.find((f) => f.kind === 'inbox') ?? rawFolders[0] ?? null;
  }, [rawFolders, search.folder]);

  const activeFolderId = activeFolder?.id ?? null;
  const attachmentsViewActive = search.view === 'attachments';
  const quickFilter: MailQuickFilter = search.filter ?? 'all';
  const parsedSearch = useMemo(() => parseMailSearchQuery(debouncedSearch), [debouncedSearch]);
  const serverSearchQuery = useMemo(() => composeMailServerSearchQuery(parsedSearch), [parsedSearch]);
  const serverSenderQuery = useMemo(() => composeMailServerSenderQuery(parsedSearch), [parsedSearch]);
  const searchScope = resolveMailSearchScope({
    parsed: parsedSearch,
    chosen: chosenSearchScope,
    folderKind: activeFolder?.kind,
  });
  const searchThreadRef = useRef(search.thread);
  searchThreadRef.current = search.thread;
  const searchViewRef = useRef(search.view);
  searchViewRef.current = search.view;
  const activeFolderKind = activeFolder?.kind;
  const activeFolderKindRef = useRef(activeFolderKind);
  activeFolderKindRef.current = activeFolderKind;
  const rawFoldersRef = useRef(rawFolders);
  rawFoldersRef.current = rawFolders;
  const searchesMailbox = searchScope === 'mailbox';
  const searchesMailboxRef = useRef(searchesMailbox);
  searchesMailboxRef.current = searchesMailbox;
  const effectiveFilterFlags = useMemo(() => {
    const base = quickFilterToThreadListInput(quickFilter);
    return {
      ...(base.unreadOnly || parsedSearch.unreadOnly ? { unreadOnly: true } : {}),
      ...(base.flaggedOnly || parsedSearch.flaggedOnly ? { flaggedOnly: true } : {}),
      ...(base.importantOnly || parsedSearch.importantOnly ? { importantOnly: true } : {}),
      ...(base.attachmentsOnly || parsedSearch.attachmentsOnly ? { attachmentsOnly: true } : {}),
    };
  }, [parsedSearch, quickFilter]);
  const effectiveQuickFilter: MailQuickFilter =
    quickFilter !== 'all'
      ? quickFilter
      : parsedSearch.unreadOnly
        ? 'unread'
        : parsedSearch.flaggedOnly
          ? 'flagged'
          : parsedSearch.importantOnly
            ? 'important'
            : parsedSearch.attachmentsOnly
              ? 'attachments'
              : 'all';

  // Reset pagination when mailbox, folder, quick filter, or server search changes.
  useEffect(() => {
    setExtraThreads([]);
    setKeptThreads([]);
    setCursorOverride(undefined);
    setLoadingMore(false);
  }, [activeMailboxId, activeFolderId, debouncedSearch, quickFilter, searchesMailbox]);

  const threadListInput = useMemo(
    () => ({
      ...(activeMailboxId ? { mailboxId: activeMailboxId } : {}),
      ...(searchesMailbox ? { folder: 'all_mail' as const } : activeFolderId ? { folderId: activeFolderId } : {}),
      ...(serverSenderQuery ? { sender: serverSenderQuery } : {}),
      ...(serverSearchQuery ? { search: serverSearchQuery } : {}),
      ...effectiveFilterFlags,
      limit: 30,
    }),
    [activeFolderId, activeMailboxId, effectiveFilterFlags, searchesMailbox, serverSearchQuery, serverSenderQuery],
  );

  const threadsQuery = useQuery({
    ...orpc.mail.threadList.queryOptions({ input: threadListInput }),
    enabled: Boolean(activeMailboxId),
    staleTime: 5_000,
    refetchInterval: syncBanner?.state === 'syncing' ? 2_000 : 10_000,
  });

  const mergedContractThreads = useMemo(
    () =>
      mergeThreadPages({
        firstPage: threadsQuery.data?.items ?? [],
        laterPages: extraThreads,
        quickFilter,
        keptThreads,
        extraFlags: effectiveFilterFlags,
      }),
    [effectiveFilterFlags, extraThreads, keptThreads, quickFilter, threadsQuery.data?.items],
  );

  // Rows held on the client (later pages and the kept rows) are not refetched, so mutations patch them here.
  const patchHeldThreads = useCallback(
    (threadIds: string[], patch: Partial<Pick<ContractMailThreadSummaryView, 'unreadCount' | 'isFlagged' | 'isImportant'>>) => {
      const ids = new Set(threadIds);
      setExtraThreads((prev) => prev.map((item) => (ids.has(item.id) ? { ...item, ...patch } : item)));
      setKeptThreads((prev) => prev.map((item) => (ids.has(item.id) ? { ...item, ...patch } : item)));
    },
    [],
  );

  const uiThreads = useMemo(
    () => mergedContractThreads.map(mapThreadSummaryToUi),
    [mergedContractThreads],
  );

  const nextCursor = cursorOverride !== undefined ? cursorOverride : (threadsQuery.data?.nextCursor ?? null);

  const activeThreadId = useMemo(() => {
    if (attachmentsViewActive) return null;
    // Opening marks an email read, so typing never opens the first result of a search.
    if (searchScope !== null && !search.thread) return null;
    return resolveActiveThreadId({
      requestedThreadId: search.thread,
      threads: mergedContractThreads,
      quickFilter: effectiveQuickFilter,
    });
  }, [attachmentsViewActive, effectiveQuickFilter, mergedContractThreads, search.thread, searchScope]);
  activeThreadIdRef.current = activeThreadId;

  const keepOpenedThread = useCallback(
    (row: ContractMailThreadSummaryView | undefined) => {
      if (!row || (quickFilter === 'all' && !effectiveFilterFlags.unreadOnly && !effectiveFilterFlags.flaggedOnly && !effectiveFilterFlags.importantOnly && !effectiveFilterFlags.attachmentsOnly)) return;
      setKeptThreads((prev) => (prev.some((item) => item.id === row.id) ? prev : [...prev, row]));
    },
    [effectiveFilterFlags, quickFilter],
  );

  // Covers a thread opened by a link or from the attachments view. Reads the current first page only: the merged
  // list still holds the previous view's rows in the render where the filter changes. Must stay after the reset effect.
  useEffect(() => {
    if (!activeThreadId) return;
    keepOpenedThread(threadsQuery.data?.items.find((item) => item.id === activeThreadId));
  }, [activeThreadId, keepOpenedThread, threadsQuery.data?.items]);

  const threadDetailQuery = useQuery({
    ...orpc.mail.threadGet.queryOptions({
      input: defaultMailThreadGetInput(activeThreadId ?? '00000000-0000-0000-0000-000000000000'),
    }),
    enabled: Boolean(activeThreadId) && !attachmentsViewActive,
    staleTime: 5_000,
    refetchInterval: 10_000,
  });

  // A kept row is a copy: refresh it from the open thread, so a row taken from a cached page does not stay unread.
  const openThreadRow = threadDetailQuery.data?.thread;
  const openThreadKept = keptThreads.some((item) => item.id === openThreadRow?.id);
  useEffect(() => {
    if (!openThreadRow || !openThreadKept) return;
    setKeptThreads((prev) =>
      prev.map((item) =>
        item.id === openThreadRow.id
          ? { ...openThreadRow, ...(item.folderIds ? { folderIds: item.folderIds } : {}) }
          : item,
      ),
    );
  }, [openThreadKept, openThreadRow]);

  const threadLinksQuery = useQuery({
    ...orpc.mail.threadLinks.queryOptions({
      input: { threadId: activeThreadId ?? '00000000-0000-0000-0000-000000000000' },
    }),
    enabled: Boolean(activeThreadId) && !attachmentsViewActive,
    staleTime: 10_000,
  });

  const crossAppCaps = useMemo(
    () =>
      resolveMailCrossAppCapabilities({
        orgRole,
        mailboxRole: activeMailbox?.callerRole ?? null,
        messengerEnabled,
        crmEnabled,
        financeEnabled,
      }),
    [activeMailbox?.callerRole, crmEnabled, financeEnabled, messengerEnabled, orgRole],
  );

  const attachmentsQuery = useInfiniteQuery({
    ...orpc.mail.attachmentList.infiniteOptions({
      input: (cursor: MailAttachmentCursor | undefined) => ({
        mailboxId: activeMailboxId ?? '00000000-0000-0000-0000-000000000000',
        ...(debouncedAttachmentSearch ? { search: debouncedAttachmentSearch } : {}),
        ...(cursor ? { cursor } : {}),
        limit: ATTACHMENTS_PAGE_SIZE,
      }),
      initialPageParam: undefined as MailAttachmentCursor | undefined,
      getNextPageParam: (page) => nextAttachmentCursor(page, ATTACHMENTS_PAGE_SIZE),
    }),
    enabled: Boolean(activeMailboxId) && attachmentsViewActive,
    staleTime: 15_000,
  });
  const attachmentItems = useMemo(() => attachmentsQuery.data?.pages.flat() ?? [], [attachmentsQuery.data]);

  const inboxUnreadByMailbox = useMemo(() => {
    const map = new Map<string, number>();
    for (const folder of rawFolders) {
      if (folder.kind === 'inbox') {
        map.set(folder.mailboxId, folder.unreadCount);
      }
    }
    return map;
  }, [rawFolders]);

  const uiMailboxes = useMemo(
    () => rawMailboxes.map((mb) => mapMailboxToUi(mb, inboxUnreadByMailbox.get(mb.id) ?? 0)),
    [inboxUnreadByMailbox, rawMailboxes],
  );

  const signatures = useMemo(() => buildMailboxSignatures(activeMailbox), [activeMailbox]);

  const crmContactsQuery = useQuery({
    ...orpc.crm.contacts.list.queryOptions({
      input: { filters: { v: 1, all: [{ field: 'has_email', op: 'is', value: true }] }, limit: 100 },
    }),
    enabled: crmEnabled && Boolean(composerDraft),
    staleTime: 60_000,
  });

  const contactSuggestions = useMemo(
    () =>
      buildMailContactSuggestions({
        members: orgQuery.data?.members,
        crmContacts: crmContactsQuery.data?.items,
        recentParticipants: mergedContractThreads.flatMap((thread) =>
          thread.participants.map((p) => ({ address: p.email, name: p.name })),
        ),
      }),
    [crmContactsQuery.data?.items, mergedContractThreads, orgQuery.data?.members],
  );

  const clearPreviewRefreshTimer = useCallback((key: string) => {
    const existing = previewRefreshTimersRef.current.get(key);
    if (existing) {
      clearTimeout(existing);
      previewRefreshTimersRef.current.delete(key);
    }
  }, []);

  const schedulePreviewRefresh = useCallback(
    (key: string, messageId: string, allowRemoteImages: boolean, delayMs: number) => {
      clearPreviewRefreshTimer(key);
      if (!activePreviewKeysRef.current.has(key)) return;
      const timer = setTimeout(() => {
        previewRefreshTimersRef.current.delete(key);
        if (activePreviewKeysRef.current.has(key)) {
          void mintPreviewTicketRef.current(messageId, allowRemoteImages);
        }
      }, delayMs);
      previewRefreshTimersRef.current.set(key, timer);
    },
    [clearPreviewRefreshTimer],
  );

  const pruneExpiredPreviewKey = useCallback((key: string, now = Date.now()) => {
    const expiry = requestedPreviewExpiryRef.current.get(key);
    if (expiry === undefined || expiry <= now) {
      requestedPreviewExpiryRef.current.delete(key);
      setPreviewUrls((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  }, []);

  // Mint short-lived HMAC /api/mail/message-preview tickets for HTML messages in the open thread
  // and proactively refresh before ticket expiry (plus on message expand).
  const mintPreviewTicket = useCallback(
    async (messageId: string, allowRemoteImages: boolean) => {
      const key = `${messageId}:${allowRemoteImages ? '1' : '0'}`;
      if (inFlightPreviewKeysRef.current.has(key)) return;
      const now = Date.now();
      const existingExpiry = requestedPreviewExpiryRef.current.get(key);
      if (existingExpiry !== undefined && existingExpiry - 30_000 > now) {
        if (activePreviewKeysRef.current.has(key) && !previewRefreshTimersRef.current.has(key)) {
          schedulePreviewRefresh(
            key,
            messageId,
            allowRemoteImages,
            Math.max(1_000, existingExpiry - 30_000 - now),
          );
        }
        return;
      }
      if (existingExpiry === undefined || existingExpiry <= now) {
        pruneExpiredPreviewKey(key, now);
      }
      clearPreviewRefreshTimer(key);
      inFlightPreviewKeysRef.current.add(key);
      try {
        const res = await client.mail.messagePreviewTicket({ messageId, allowRemoteImages });
        if (!activePreviewKeysRef.current.has(key)) {
          requestedPreviewExpiryRef.current.delete(key);
          return;
        }
        if (isSafePreviewUrl(res.previewUrl) && isTrustedMailPreviewUrl(res.previewUrl)) {
          const ttlMs = Math.max(30, res.expiresInSeconds) * 1000;
          requestedPreviewExpiryRef.current.set(key, Date.now() + ttlMs);
          previewRetryCountRef.current.delete(key);
          setPreviewUrls((prev) => ({ ...prev, [key]: res.previewUrl }));
          schedulePreviewRefresh(
            key,
            messageId,
            allowRemoteImages,
            computePreviewTicketRefreshDelayMs(res.expiresInSeconds),
          );
        } else {
          requestedPreviewExpiryRef.current.delete(key);
        }
      } catch {
        const currentExpiry = requestedPreviewExpiryRef.current.get(key);
        if (currentExpiry !== undefined && currentExpiry <= Date.now()) {
          requestedPreviewExpiryRef.current.delete(key);
        }
        if (activePreviewKeysRef.current.has(key)) {
          const attempt = previewRetryCountRef.current.get(key) ?? 0;
          const retryDelayMs = computePreviewTicketRetryDelayMs(attempt);
          if (retryDelayMs !== null) {
            previewRetryCountRef.current.set(key, attempt + 1);
            schedulePreviewRefresh(key, messageId, allowRemoteImages, retryDelayMs);
          }
        }
      } finally {
        inFlightPreviewKeysRef.current.delete(key);
      }
    },
    [clearPreviewRefreshTimer, pruneExpiredPreviewKey, schedulePreviewRefresh],
  );
  mintPreviewTicketRef.current = mintPreviewTicket;

  useEffect(() => {
    const messages = threadDetailQuery.data?.messages ?? [];
    const now = Date.now();
    const nextActiveKeys = new Set<string>();
    for (const msg of messages) {
      if (!msg.hasSanitizedHtml) continue;
      nextActiveKeys.add(`${msg.id}:0`);
      if (remoteImagesMap[msg.id]) {
        nextActiveKeys.add(`${msg.id}:1`);
      }
    }
    activePreviewKeysRef.current = nextActiveKeys;
    for (const [key, timer] of previewRefreshTimersRef.current.entries()) {
      if (!nextActiveKeys.has(key)) {
        clearTimeout(timer);
        previewRefreshTimersRef.current.delete(key);
        previewRetryCountRef.current.delete(key);
      }
    }
    for (const key of previewRetryCountRef.current.keys()) {
      if (!nextActiveKeys.has(key)) {
        previewRetryCountRef.current.delete(key);
      }
    }
    for (const [key, expiry] of requestedPreviewExpiryRef.current.entries()) {
      if (!nextActiveKeys.has(key) || expiry <= now) {
        requestedPreviewExpiryRef.current.delete(key);
      }
    }
    setPreviewUrls((prev) => {
      let changed = false;
      const next: Record<string, string> = {};
      for (const [key, url] of Object.entries(prev)) {
        const expiry = requestedPreviewExpiryRef.current.get(key);
        if (nextActiveKeys.has(key) && expiry !== undefined && expiry > now) {
          next[key] = url;
        } else {
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    for (const msg of messages) {
      if (!msg.hasSanitizedHtml) continue;
      void mintPreviewTicket(msg.id, false);
      if (remoteImagesMap[msg.id]) {
        void mintPreviewTicket(msg.id, true);
      }
    }
  }, [mintPreviewTicket, remoteImagesMap, threadDetailQuery.data?.messages]);

  useEffect(() => {
    const timers = previewRefreshTimersRef.current;
    const retryCounts = previewRetryCountRef.current;
    return () => {
      activePreviewKeysRef.current.clear();
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
      retryCounts.clear();
    };
  }, []);

  const activeThreadDetail = useMemo(() => {
    if (!threadDetailQuery.data) return null;
    return mapThreadDetailToUi(threadDetailQuery.data, previewUrls);
  }, [previewUrls, threadDetailQuery.data]);

  // What the reader shows on top of the list (a thread id, or the attachment finder), and the same value when this page
  // added its history entry straight over that list (or, for the finder, over an open thread), so closing it steps back.
  const openedOverList = search.view ?? search.thread ?? null;
  const steppableRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    if (!openedOverList) steppableRef.current = null;
  }, [openedOverList]);

  // A view the user chooses adds a browser history entry. Pass `replace` when the app corrects or closes one.
  const updateSearch = useCallback(
    (patch: Partial<MailRouteSearch>, options: { replace?: boolean } = {}) => {
      const nextMailbox = 'mailbox' in patch ? patch.mailbox : (activeMailboxId ?? undefined);
      const nextFolder = 'folder' in patch ? patch.folder : search.folder;
      const nextThread = 'thread' in patch ? patch.thread : search.thread;
      const nextFilter = 'filter' in patch ? patch.filter : search.filter;
      const nextView = 'view' in patch ? patch.view : search.view;
      const replace =
        options.replace === true ||
        isSameMailView(
          { ...search, mailbox: activeMailboxId ?? undefined, folder: activeFolderId ?? undefined },
          {
            mailbox: nextMailbox,
            // The current address, whatever form its folder has, stands for the active folder; no folder is the inbox.
            folder:
              nextFolder === search.folder
                ? (activeFolderId ?? undefined)
                : (nextFolder ?? rawFolders.find((f) => f.kind === 'inbox')?.id),
            thread: nextThread,
            filter: nextFilter,
            view: nextView,
          },
        );
      const nextOpened = nextView ?? nextThread ?? null;
      historyPopRef.current = false;
      if (!replace) {
        const sameList =
          nextMailbox === (activeMailboxId ?? undefined) &&
          nextFolder === search.folder &&
          nextFilter === search.filter;
        const overCurrent = nextView ? !search.view : !openedOverList;
        steppableRef.current = overCurrent && sameList ? nextOpened : null;
      } else if (nextOpened !== openedOverList) {
        steppableRef.current = null;
      }
      void navigate({
        to: '/$slug/mail',
        params: { slug },
        search: {
          ...(nextMailbox ? { mailbox: nextMailbox } : {}),
          ...(nextFolder ? { folder: nextFolder } : {}),
          ...(nextThread ? { thread: nextThread } : {}),
          ...(nextFilter ? { filter: nextFilter } : {}),
          ...(nextView ? { view: nextView } : {}),
        },
        replace,
      });
    },
    [activeFolderId, activeMailboxId, navigate, openedOverList, rawFolders, search, slug],
  );

  // Closes the open thread or the attachment finder. Without stepping back, every email read and closed on a phone would
  // leave one more dead Back press.
  const closeOpened = useCallback(() => {
    // A move can finish after the user has left Mail: never step back from another page.
    if (!openedOverList || !mountedRef.current) return;
    historyPopRef.current = false;
    if (steppableRef.current === openedOverList) {
      steppableRef.current = null;
      suppressNextPopRef.current = true;
      router.history.back();
      return;
    }
    updateSearch(search.view ? { view: undefined } : { thread: undefined }, { replace: true });
  }, [openedOverList, router, search.view, updateSearch]);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    const onVisibilityChange = () => {
      setPageVisible(document.visibilityState === 'visible');
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  const cacheEpoch = getCacheEpoch(queryClient);

  const visibleThreadsMap = useMemo(() => {
    const map = new Map<string, ContractMailThreadSummaryView>();
    for (const row of mergedContractThreads) {
      const id = normalizeMailUuid(row.id);
      if (id) map.set(id, row);
    }
    return map;
  }, [mergedContractThreads]);
  visibleThreadsByIdRef.current = visibleThreadsMap;

  const toWarmTarget = useCallback((row: ContractMailThreadSummaryView): MailThreadWarmTarget | null => {
    const threadId = normalizeMailUuid(row.id);
    const mailboxId = normalizeMailUuid(row.mailboxId);
    if (!threadId || !mailboxId) return null;
    return {
      threadId,
      mailboxId,
      unreadCount: row.unreadCount,
      isFlagged: row.isFlagged,
      isImportant: row.isImportant,
      messageCount: row.messageCount,
      lastMessageAt: row.lastMessageAt,
      updatedAt: row.updatedAt,
    };
  }, []);

  const triggerMailThreadPrefetch = useCallback(
    (
      target: MailThreadWarmTarget,
      expectedOrg: string,
      expectedUserId: string,
      expectedMailboxId: string,
      expectedEpoch: number,
    ) => {
      if (!expectedOrg || !expectedUserId || !expectedMailboxId) return Promise.resolve();
      if (activeOrgSlugRef.current !== expectedOrg) return Promise.resolve();
      if (currentUserIdRef.current !== expectedUserId) return Promise.resolve();
      if (activeMailboxIdRef.current !== expectedMailboxId) return Promise.resolve();
      if (getCacheEpoch(queryClient) !== expectedEpoch) return Promise.resolve();
      if (searchViewRef.current === 'attachments') return Promise.resolve();

      return prefetchMailThread(
        {
          queryClient,
          orgSlug: expectedOrg,
          userId: expectedUserId,
          mailboxId: expectedMailboxId,
          getCurrentOrg: () => getCurrentOrg(),
          getQueryOptions: (threadId) =>
            orpc.mail.threadGet.queryOptions({ input: defaultMailThreadGetInput(threadId) }),
          isCancelled: () => {
            if (activeOrgSlugRef.current !== expectedOrg) return true;
            if (currentUserIdRef.current !== expectedUserId) return true;
            if (activeMailboxIdRef.current !== expectedMailboxId) return true;
            if (searchViewRef.current === 'attachments') return true;
            if (getCacheEpoch(queryClient) !== expectedEpoch) return true;
            return getCurrentOrg() !== expectedOrg;
          },
          getEpoch: () => getCacheEpoch(queryClient),
        },
        target,
      );
    },
    [],
  );

  useEffect(() => {
    const scheduler = createHoverPrefetchScheduler((key) => {
      const pending = pendingPrefetchRef.current;
      pendingPrefetchRef.current = null;
      if (!pending || pending.key !== key) return;
      const latestRow = visibleThreadsByIdRef.current.get(pending.target.threadId);
      const target = latestRow ? toWarmTarget(latestRow) : pending.target;
      if (!target || target.mailboxId !== pending.mailboxId) return;
      void triggerMailThreadPrefetch(
        target,
        pending.orgSlug,
        pending.userId,
        pending.mailboxId,
        pending.epoch,
      );
    });
    prefetchSchedulerRef.current = scheduler;
    return () => {
      pendingPrefetchRef.current = null;
      scheduler.dispose();
      if (prefetchSchedulerRef.current === scheduler) {
        prefetchSchedulerRef.current = null;
      }
    };
  }, [toWarmTarget, triggerMailThreadPrefetch]);

  useEffect(() => {
    const prev = prevPrefetchScopeRef.current;
    prevPrefetchScopeRef.current = {
      orgSlug: slug,
      userId: currentUserId,
      mailboxId: activeMailboxId,
      folderId: activeFolderId,
    };
    pendingPrefetchRef.current = null;
    prefetchSchedulerRef.current?.cancel();
    if (!prev) return;
    if (prev.orgSlug !== slug || prev.userId !== currentUserId) {
      invalidateMailPrefetchOrg(queryClient, prev.orgSlug);
    } else if (prev.mailboxId && prev.mailboxId !== activeMailboxId) {
      invalidateMailPrefetchMailbox(queryClient, prev.orgSlug, prev.mailboxId);
    }
  }, [slug, currentUserId, activeMailboxId, activeFolderId, cacheEpoch]);

  const handleThreadPrefetchStart = useCallback(
    (threadId: string) => {
      if (attachmentsViewActive) return;
      const userId = currentUserIdRef.current;
      const mailboxId = activeMailboxIdRef.current;
      const orgSlug = activeOrgSlugRef.current;
      if (!userId || !mailboxId || !orgSlug || getCurrentOrg() !== orgSlug) return;
      const normThread = normalizeMailUuid(threadId);
      if (!normThread || normThread === normalizeMailUuid(activeThreadIdRef.current)) return;
      const row = visibleThreadsByIdRef.current.get(normThread);
      if (!row) return;
      const target = toWarmTarget(row);
      if (!target || target.mailboxId !== normalizeMailUuid(mailboxId)) return;
      const key = mailThreadHoverKey(mailboxId, normThread);
      if (!key) return;
      pendingPrefetchRef.current = {
        key,
        target,
        orgSlug,
        userId,
        mailboxId: target.mailboxId,
        epoch: getCacheEpoch(queryClient),
      };
      prefetchSchedulerRef.current?.schedule(key);
    },
    [attachmentsViewActive, toWarmTarget],
  );

  const handleThreadPrefetchCancel = useCallback((threadId?: string) => {
    const mailboxId = activeMailboxIdRef.current;
    const key =
      threadId !== undefined ? mailThreadHoverKey(mailboxId, threadId) : undefined;
    if (threadId !== undefined && !key) return;
    if (key === undefined || pendingPrefetchRef.current?.key === key) {
      pendingPrefetchRef.current = null;
    }
    prefetchSchedulerRef.current?.cancel(key ?? undefined);
  }, []);

  const listReadyForWarm =
    Boolean(currentUserId) &&
    Boolean(activeMailboxId) &&
    !attachmentsViewActive &&
    !threadsQuery.isPending &&
    !threadsQuery.isPlaceholderData &&
    !threadsQuery.error &&
    mergedContractThreads.length > 0;
  const idleWarmTargets = useMemo(
    () => selectIdleWarmMailTargets(mergedContractThreads, activeThreadId),
    [activeThreadId, mergedContractThreads],
  );
  const idleWarmKey = idleWarmTargets
    .map(
      (target) =>
        `${target.mailboxId}:${target.threadId}@${target.updatedAt ?? ''}:${target.unreadCount ?? ''}:${target.isFlagged ? 1 : 0}:${target.isImportant ? 1 : 0}:${target.messageCount ?? ''}`,
    )
    .join(',');
  const idleWarmTargetsRef = useRef(idleWarmTargets);
  idleWarmTargetsRef.current = idleWarmTargets;

  // Idle-warm `mail.threadGet` for up to 2 visible unopened threads using the exact query options
  // read by MailPage, skipping hidden tabs, Save-Data/slow connections, and stale/invalidated entries.
  useEffect(() => {
    if (!listReadyForWarm || !pageVisible) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const originSlug = slug;
    const originUserId = currentUserId;
    const originMailboxId = normalizeMailUuid(activeMailboxId);
    if (!originSlug || !originUserId || !originMailboxId) return;
    if (getCurrentOrg() !== originSlug) return;
    if (document.visibilityState !== 'visible' || shouldSkipMailPrefetchForConnection()) return;
    const targets = idleWarmTargetsRef.current;
    if (targets.length === 0) return;
    const originEpoch = getCacheEpoch(queryClient);

    const handle = scheduleIdleMailWarm({
      targets,
      isCancelled: () => {
        if (activeOrgSlugRef.current !== originSlug) return true;
        if (currentUserIdRef.current !== originUserId) return true;
        if (normalizeMailUuid(activeMailboxIdRef.current) !== originMailboxId) return true;
        if (searchViewRef.current === 'attachments') return true;
        if (getCacheEpoch(queryClient) !== originEpoch) return true;
        return getCurrentOrg() !== originSlug;
      },
      onWarm: (target) =>
        triggerMailThreadPrefetch(target, originSlug, originUserId, originMailboxId, originEpoch),
    });
    return () => handle.cancel();
  }, [
    activeFolderId,
    activeMailboxId,
    cacheEpoch,
    currentUserId,
    idleWarmKey,
    listReadyForWarm,
    pageVisible,
    slug,
    triggerMailThreadPrefetch,
    warmGeneration,
  ]);

  const invalidateMailQueries = useCallback(() => {
    invalidateMailPrefetchMailbox(
      queryClient,
      activeOrgSlugRef.current,
      activeMailboxIdRef.current,
    );
    void queryClient.invalidateQueries({ queryKey: orpc.mail.folderList.key() });
    const listInvalidation = queryClient.invalidateQueries({ queryKey: orpc.mail.threadList.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.mail.threadGet.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.mail.mailboxList.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.mail.attachmentList.key() });
    void listInvalidation.finally(() => {
      if (mountedRef.current) {
        setWarmGeneration((prev) => prev + 1);
      }
    });
  }, []);

  // Mutations
  const syncNowMutation = useMutation({
    mutationFn: (mailboxId: string) => client.mail.mailboxSyncNow({ mailboxId }),
    onMutate: () => {
      setSyncBanner({ state: 'syncing', message: t('syncing') });
    },
    onSuccess: () => {
      setSyncBanner({ state: 'synced', message: t('syncQueued'), updatedAt: new Date().toISOString() });
      setTimeout(() => invalidateMailQueries(), 1200);
    },
    onError: (err) => {
      setSyncBanner({ state: 'error', message: errorMessage(err) || t('syncError') });
    },
  });

  const quickSandboxMutation = useMutation({
    mutationFn: () =>
      client.mail.mailboxConnectSandbox({
        scope: 'private',
        emailAddress: meQuery.data?.email || 'demo@sandbox.ludy.local',
        displayName: meQuery.data?.displayName || 'Hộp thư mẫu',
        seedDemoThread: true,
      }),
    onSuccess: (mailbox) => {
      setActionError(null);
      setSyncBanner({ state: 'syncing', message: t('syncing') });
      void queryClient.invalidateQueries({ queryKey: orpc.mail.mailboxList.key() });
      updateSearch({ mailbox: mailbox.id, folder: undefined, thread: undefined, view: undefined });
      setTimeout(() => invalidateMailQueries(), 1200);
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const toggleStarMutation = useMutation({
    mutationFn: ({ threadId, flagged }: { threadId: string; flagged: boolean }) =>
      client.mail.threadSetFlagged({ threadId, flagged }),
    onSuccess: (_, { threadId, flagged }) => {
      patchHeldThreads([threadId], { isFlagged: flagged });
      invalidateMailQueries();
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const toggleImportantMutation = useMutation({
    mutationFn: ({ threadId, important }: { threadId: string; important: boolean }) =>
      client.mail.threadSetImportant({ threadId, important }),
    onSuccess: (_, { threadId, important }) => {
      patchHeldThreads([threadId], { isImportant: important });
      invalidateMailQueries();
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const releaseHeldUnread = useCallback((threadIds: string[]) => {
    setHeldUnreadIds((prev) =>
      threadIds.some((id) => prev.has(id)) ? new Set([...prev].filter((id) => !threadIds.includes(id))) : prev,
    );
  }, []);

  const markUnreadMutation = useMutation({
    mutationFn: (threadIds: string[]) =>
      Promise.allSettled(threadIds.map((threadId) => client.mail.threadMarkRead({ threadId, read: false }))),
    onMutate: (threadIds) => {
      setHeldUnreadIds((prev) => new Set([...prev, ...threadIds]));
      // The counts can come back equal to the last automatic mark, which would then skip the next opening.
      for (const id of threadIds) autoMarkedReadRef.current.delete(id);
    },
    onSuccess: (results, threadIds) => {
      // One failure must not undo the threads that were marked: release only the failed ones.
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') {
          patchHeldThreads([result.value.id], { unreadCount: result.value.unreadCount });
          return;
        }
        releaseHeldUnread([threadIds[index]!]);
        setActionError(errorMessage(result.reason));
      });
      invalidateMailQueries();
    },
  });

  const markReadMutation = useMutation({
    mutationFn: async (threadIds: string[]) => {
      await Promise.all(threadIds.map((threadId) => client.mail.threadMarkRead({ threadId, read: true })));
    },
    onSuccess: (_, threadIds) => {
      patchHeldThreads(threadIds, { unreadCount: 0 });
      invalidateMailQueries();
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const moveThreadsMutation = useMutation({
    mutationFn: ({
      threadIds,
      targetFolderKind,
    }: {
      threadIds: string[];
      targetFolderKind: 'inbox' | 'archive' | 'spam' | 'trash';
    }) =>
      Promise.allSettled(threadIds.map((threadId) => client.mail.threadMove({ threadId, targetFolderKind }))),
    onSuccess: async (results, { threadIds, targetFolderKind }) => {
      // One failure must not keep the threads that did move in the list.
      const movedById = new Map<string, ContractMailThreadSummaryView>();
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') {
          movedById.set(threadIds[index]!, result.value);
        }
      });
      const initialStaysInView = searchesMailboxRef.current
        ? targetFolderKind === 'archive' || targetFolderKind === 'inbox'
        : activeFolderKindRef.current === targetFolderKind;
      let currentFolders = rawFoldersRef.current;
      const mailboxId = activeMailboxIdRef.current;
      if (initialStaysInView && mailboxId && !currentFolders.some((f) => f.kind === targetFolderKind)) {
        // The server lazily creates a missing default target folder on move; fetch it so kept paged rows show its badge.
        try {
          currentFolders = await queryClient.fetchQuery({
            ...orpc.mail.folderList.queryOptions({ input: { mailboxId } }),
            staleTime: 0,
          });
        } catch {
          // Keep currentFolders if refresh fails; invalidateMailQueries() retries below.
        }
      }
      const staysInView = searchesMailboxRef.current
        ? targetFolderKind === 'archive' || targetFolderKind === 'inbox'
        : activeFolderKindRef.current === targetFolderKind;
      setExtraThreads((prev) =>
        reconcileMovedHeldThreads({
          threads: prev,
          movedById,
          folders: currentFolders,
          targetFolderKind,
          staysInView,
        }),
      );
      setKeptThreads((prev) =>
        reconcileMovedHeldThreads({
          threads: prev,
          movedById,
          folders: currentFolders,
          targetFolderKind,
          staysInView,
        }),
      );
      // A filtered, searched or paged list keeps an unlisted thread open, so close the moved one when it leaves the view.
      if (!staysInView && searchThreadRef.current && !searchViewRef.current && movedById.has(searchThreadRef.current)) {
        closeOpened();
      }
      const failed = results.find((result) => result.status === 'rejected');
      if (failed) setActionError(errorMessage(failed.reason));
      invalidateMailQueries();
    },
  });

  const resendAmbiguousMutation = useMutation({
    mutationFn: ({ messageId, expectedSendAttempt }: { messageId: string; expectedSendAttempt: number }) =>
      client.mail.messageResendAmbiguous({ messageId, expectedSendAttempt }),
    onSuccess: () => {
      setSyncBanner({ state: 'synced', message: t('resendAmbiguousSuccess') });
      invalidateMailQueries();
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const aiSummarizeMutation = useMutation({
    mutationFn: (input: {
      threadId: string;
      threadLastMessageAt: string | null;
      serverAiSummary: string | null;
    }) =>
      client.mail.aiSummarizeThread({
        threadId: input.threadId,
        language: aiLanguage,
        persist: true,
      }),
    onSuccess: (res, vars) => {
      setActionError(null);
      setAiSummaryByThreadId((prev) => ({
        ...prev,
        [res.threadId]: {
          detail: {
            threadId: res.threadId,
            summary: res.summary,
            bullets: res.bullets,
            keyDecisions: res.keyDecisions,
            openQuestions: res.openQuestions,
            nextSteps: res.nextSteps,
            aiState: res.aiState,
            source: res.source,
            persisted: res.persisted,
          },
          threadLastMessageAt: vars.threadLastMessageAt,
          serverAiSummary: res.persisted ? res.summary : vars.serverAiSummary,
        },
      }));
      setSyncBanner({
        state: 'synced',
        message: res.source === 'ai' ? t('aiSummarizeSuccess') : t('aiSummarizeFallback'),
      });
      invalidateMailQueries();
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const aiDraftReplyMutation = useMutation({
    mutationFn: ({
      threadId,
      replyAll,
    }: {
      threadId: string;
      replyAll: boolean;
      sessionId: number;
      draftSnapshot: MailComposerSnapshot | null;
    }) =>
      client.mail.aiDraftReply({
        threadId,
        language: aiLanguage,
        replyAll,
      }),
    onSuccess: (res, vars) => {
      const canApply = shouldApplyAiDraftToComposer({
        requestedSessionId: vars.sessionId,
        currentSessionId: composerSessionIdRef.current,
        requestedThreadId: res.draft.threadId,
        currentThreadId: latestDraftRef.current?.threadId ?? activeThreadIdRef.current,
        requestedDraftSnapshot: vars.draftSnapshot,
        currentDraft: latestDraftRef.current,
        generatedTo: res.draft.message.toAddresses.map((a) => a.email),
        generatedCc: res.draft.message.ccAddresses.map((a) => a.email),
      });
      if (!canApply) {
        setSyncBanner({ state: 'synced', message: t('aiDraftReplySavedToBanner') });
        invalidateMailQueries();
        return;
      }
      if (autosaveTimerRef.current) {
        clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
      pendingAutosaveSessionAfterUploadRef.current = null;
      const outgoingSessionId = composerSessionIdRef.current;
      const outgoingDraftId =
        draftStateBySessionRef.current.get(outgoingSessionId)?.draftId ??
        latestDraftRef.current?.draftId ??
        null;
      const outgoingChainToken = activeChainTokenRef.current;
      const hasOutgoingFirstSave =
        !outgoingDraftId &&
        (inFlightFirstSaveBySessionRef.current.has(outgoingSessionId) ||
          activeDraftTokenRef.current !== null);
      const nextSessionId = outgoingSessionId + 1;
      composerSessionIdRef.current = nextSessionId;
      applyAttachmentErrorStash({
        type: 'park',
        outgoingSessionId,
        draftId: outgoingDraftId,
        mailboxId: activeMailboxIdRef.current,
        chainToken: outgoingChainToken,
        clearIfEmpty: Boolean(outgoingDraftId),
        allowMailboxFallback: hasOutgoingFirstSave,
      });
      const nextDraft = mapAiDraftResultToComposer(
        res,
        vars.replyAll ? 'reply_all' : 'reply',
        nextSessionId,
      );
      composerReplyContextRef.current = {
        threadId: res.draft.threadId,
        inReplyTo: res.draft.message.inReplyTo ?? undefined,
        referencesIds:
          res.draft.message.referencesIds.length > 0 ? res.draft.message.referencesIds : undefined,
      };
      setActionError(null);
      setComposerConflict(null);
      activeDraftTokenRef.current = null;
      activeChainTokenRef.current = null;
      activeSendOriginSessionRef.current = null;
      if (activeMailboxIdRef.current) parkedDraftsRef.current.delete(activeMailboxIdRef.current);
      applyAttachmentErrorStash({
        type: 'restore',
        nextSessionId,
        draftId: nextDraft.draftId,
        mailboxId: activeMailboxIdRef.current,
        allowMailboxFallback: false,
      });
      setComposerDraft(nextDraft);
      latestDraftRef.current = nextDraft;
      setSyncBanner({
        state: 'synced',
        message: res.source === 'ai' ? t('aiDraftReplySuccess') : t('aiDraftReplyFallback'),
      });
      invalidateMailQueries();
    },
    onError: (err) => setActionError(errorMessage(err)),
  });

  const sendAttachmentToFinanceMutation = useMutation({
    mutationFn: (att: Pick<MailAttachmentView, 'id' | 'filename'> | MailAttachmentFinderItem) =>
      client.mail.crossAppSendAttachmentToFinance({ attachmentId: att.id }),
    onSuccess: (res, att) => {
      inFlightFinanceAttachmentsRef.current.delete(att.id);
      setSendingFinanceAttachmentId((prev) =>
        prev === att.id ? (inFlightFinanceAttachmentsRef.current.values().next().value ?? null) : prev,
      );
      setActionError(null);
      const safeFilename = sanitizeAttachmentFilename(att.filename);
      setSyncBanner({
        state: 'synced',
        message: res.alreadySent
          ? t('financeAlreadySent', { filename: safeFilename })
          : t('financeSentSuccess', { filename: safeFilename }),
      });
      invalidateMailPrefetchMailbox(
        queryClient,
        activeOrgSlugRef.current,
        activeMailboxIdRef.current,
      );
      void queryClient.invalidateQueries({ queryKey: orpc.mail.threadGet.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.mail.threadLinks.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.mail.attachmentList.key() });
    },
    onError: (err, att) => {
      inFlightFinanceAttachmentsRef.current.delete(att.id);
      setSendingFinanceAttachmentId((prev) =>
        prev === att.id ? (inFlightFinanceAttachmentsRef.current.values().next().value ?? null) : prev,
      );
      setActionError(errorMessage(err));
    },
  });

  const handleSendAttachmentToFinance = useCallback(
    (att: Pick<MailAttachmentView, 'id' | 'filename'> | MailAttachmentFinderItem) => {
      if (inFlightFinanceAttachmentsRef.current.has(att.id)) return;
      inFlightFinanceAttachmentsRef.current.add(att.id);
      setSendingFinanceAttachmentId(att.id);
      sendAttachmentToFinanceMutation.mutate(att);
    },
    [sendAttachmentToFinanceMutation],
  );

  // Release a thread held unread when browser Back/Forward returns to it (never on app close or phone close-to-list).
  useEffect(() => {
    const isHistoryPop = historyPopRef.current;
    historyPopRef.current = false;
    const toRelease = threadIdToReleaseFromHeldUnread({
      prevSearchThread: prevSearchThreadRef.current,
      nextSearchThread: search.thread,
      prevActiveThreadId: prevActiveThreadIdRef.current,
      nextActiveThreadId: activeThreadId,
      wideLayout: isWideMailLayout(),
      isHistoryPop,
    });
    prevSearchThreadRef.current = search.thread;
    prevActiveThreadIdRef.current = activeThreadId;
    if (toRelease) releaseHeldUnread([toRelease]);
  }, [activeThreadId, releaseHeldUnread, search.thread]);

  // Auto-mark unread thread as read only when the reader pane is actually visible
  // (explicitly selected via search.thread or desktop >= 1024px split view).
  useEffect(() => {
    const thread = threadDetailQuery.data?.thread;
    if (!thread) return;
    if (!shouldAutoMarkRead({ thread, heldUnreadIds, lastMarkKey: autoMarkedReadRef.current.get(thread.id) })) return;
    if (!activeMailbox || activeMailbox.callerRole === 'viewer') return;
    // A link can name a thread of another mailbox: the reader does not show it, so it stays unread.
    if (thread.mailboxId !== activeMailbox.id) return;
    if (!isWideMailLayout() && search.thread !== thread.id) return;
    const markKey = buildAutoMarkReadKey(thread);
    autoMarkedReadRef.current.set(thread.id, markKey);
    void client.mail
      .threadMarkRead({ threadId: thread.id, read: true })
      .then(() => {
        patchHeldThreads([thread.id], { unreadCount: 0 });
        invalidateMailQueries();
      })
      .catch(() => {
        if (autoMarkedReadRef.current.get(thread.id) === markKey) {
          autoMarkedReadRef.current.delete(thread.id);
        }
      });
  }, [activeMailbox, heldUnreadIds, invalidateMailQueries, patchHeldThreads, search.thread, threadDetailQuery.data?.thread]);

  const recordSessionDraftState = useCallback(
    (
      sessionId: number,
      entry: {
        draftId: string;
        threadId: string | null;
        draftVersion: number;
        draftContentHash: string;
        confirmedVisibility?: MailDraftVisibility;
        attachments: MailComposerDraft['attachments'];
      },
    ) => {
      const map = draftStateBySessionRef.current;
      const existing = map.get(sessionId);
      if (existing && existing.draftId === entry.draftId && existing.draftVersion > entry.draftVersion) {
        return;
      }
      map.set(sessionId, entry);
      if (map.size > 8) {
        const oldestKey = map.keys().next().value;
        if (oldestKey !== undefined) map.delete(oldestKey);
      }
    },
    [],
  );

  // Save draft helper (used for manual save, debounced auto-save, overwrite, and pre-send freeze).
  const saveDraftMutation = useMutation({
    mutationFn: async ({
      draft,
      sessionId,
      ignoreExpectedVersion = false,
      applySignature = false,
      explicit = false,
      skipQueue = false,
      origin,
      parkedOrigin,
    }: {
      draft: MailComposerDraft;
      sessionId: number;
      ignoreExpectedVersion?: boolean;
      applySignature?: boolean;
      explicit?: boolean;
      background?: boolean;
      skipQueue?: boolean;
      /** Where the draft was written, when the mailbox on screen has already changed. */
      origin?: { mailboxId: string; reply: typeof composerReplyContextRef.current };
      /** Tracks a mailbox-switch background save so failures keep the draft parked until recovered (#13661). */
      parkedOrigin?: { mailboxId: string; saveToken: number; chainToken: number };
    }) => {
      const editsAtEnqueue = draftEditsRef.current;
      const mailboxId = origin?.mailboxId ?? activeMailboxId;
      if (!mailboxId) throw new Error('No active mailbox');
      const capturedReplyAtEnqueue = origin ? origin.reply : composerReplyContextRef.current;
      const activeThreadAtEnqueue = activeThreadId;
      const loadedDetailAtEnqueue = threadDetailQuery.data;
      const chainTokenAtEnqueue =
        parkedOrigin?.chainToken ??
        (sessionId === composerSessionIdRef.current ? activeChainTokenRef.current : null);
      const isFirstSaveRequest = !draft.draftId;
      let firstSaveSucceeded = false;
      if (isFirstSaveRequest) {
        const prevFirst = inFlightFirstSaveBySessionRef.current.get(sessionId);
        inFlightFirstSaveBySessionRef.current.set(sessionId, {
          count: (prevFirst?.count ?? 0) + 1,
          mailboxId,
          chainToken: chainTokenAtEnqueue ?? prevFirst?.chainToken ?? null,
        });
      }
      let releaseQueue: () => void = () => undefined;
      let previousQueue: Promise<void> | null = null;
      if (!skipQueue) {
        previousQueue = draftOpQueueRef.current;
        draftOpQueueRef.current = new Promise<void>((resolve) => {
          releaseQueue = resolve;
        });
      }
      try {
        if (previousQueue) {
          await previousQueue.catch(() => undefined);
        }
        if (!explicit && sessionId !== composerSessionIdRef.current) {
          throw new Error('Composer session changed');
        }
        const sameSession = sessionId === composerSessionIdRef.current;
        const latest = sameSession ? latestDraftRef.current : null;
        const effectiveChainToken =
          parkedOrigin?.chainToken ??
          (sameSession ? activeChainTokenRef.current : chainTokenAtEnqueue);
        const tokenRecorded =
          effectiveChainToken !== null ? draftStateByTokenRef.current.get(effectiveChainToken) : undefined;
        const recorded = !sameSession
          ? (draftStateBySessionRef.current.get(sessionId) ?? tokenRecorded)
          : tokenRecorded;
        const baseLatest =
          latest &&
          recorded &&
          (!latest.draftId ||
            (latest.draftId === recorded.draftId && recorded.draftVersion > latest.draftVersion))
            ? {
                ...latest,
                draftId: recorded.draftId,
                threadId: latest.threadId ?? recorded.threadId,
                draftVersion: recorded.draftVersion,
                draftContentHash: recorded.draftContentHash,
                confirmedVisibility: recorded.confirmedVisibility ?? latest.confirmedVisibility,
                attachments: mergeSavedAttachments(
                  latest.attachments,
                  recorded.attachments,
                  effectiveChainToken !== null
                    ? removedAttachmentsByTokenRef.current.get(effectiveChainToken)
                    : undefined,
                ),
              }
            : latest;
        const effectiveDraft =
          baseLatest &&
          (!draft.draftId || !baseLatest.draftId || draft.draftId === baseLatest.draftId)
            ? {
                ...draft,
                draftId: baseLatest.draftId ?? draft.draftId,
                threadId: baseLatest.threadId ?? draft.threadId ?? null,
                draftVersion: Math.max(draft.draftVersion, baseLatest.draftVersion),
                draftContentHash:
                  baseLatest.draftVersion >= draft.draftVersion
                    ? baseLatest.draftContentHash
                    : draft.draftContentHash,
                attachments:
                  baseLatest.draftVersion > draft.draftVersion ? baseLatest.attachments : draft.attachments,
              }
            : recorded &&
                (!draft.draftId || draft.draftId === recorded.draftId)
              ? {
                  ...draft,
                  draftId: recorded.draftId,
                  threadId: recorded.threadId ?? draft.threadId ?? null,
                  draftVersion: Math.max(draft.draftVersion, recorded.draftVersion),
                  draftContentHash:
                    recorded.draftVersion >= draft.draftVersion
                      ? recorded.draftContentHash
                      : draft.draftContentHash,
                  attachments:
                    recorded.draftVersion > draft.draftVersion
                      ? mergeSavedAttachments(
                          draft.attachments,
                          recorded.attachments,
                          effectiveChainToken !== null
                            ? removedAttachmentsByTokenRef.current.get(effectiveChainToken)
                            : undefined,
                        )
                      : draft.attachments,
                }
              : draft;

        const finalBody = applySignature
          ? appendSignatureToBody(effectiveDraft.bodyText, effectiveDraft.signatureId, signatures)
          : effectiveDraft.bodyText;
        const capturedReply = sameSession ? composerReplyContextRef.current : capturedReplyAtEnqueue;
        const resolvedThreadId = resolveDraftSaveThreadId(
          effectiveDraft,
          capturedReply?.threadId,
          sameSession ? activeThreadId : activeThreadAtEnqueue,
        );
        const { inReplyTo, referencesIds } = resolveReplyThreadingHeaders({
          mode: effectiveDraft.mode,
          draftId: effectiveDraft.draftId,
          replyToMessageId: effectiveDraft.replyToMessageId,
          resolvedThreadId,
          capturedReply,
          loadedThreadDetail: sameSession ? threadDetailQuery.data : loadedDetailAtEnqueue,
        });

        const attachmentsPayload = effectiveDraft.attachments
          .filter((a): a is typeof a & { sha256: string; storageKey: string } => Boolean(a.sha256 && a.storageKey))
          .map((a) => ({
            filename: a.filename,
            contentType: a.contentType,
            sizeBytes: a.sizeBytes,
            sha256: a.sha256,
            storageKey: a.storageKey,
            isInline: false,
            contentId: null,
          }));

        const saved = await client.mail.draftSave({
          mailboxId,
          ...(effectiveDraft.draftId ? { messageId: effectiveDraft.draftId } : {}),
          ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
          toAddresses: effectiveDraft.to.map((email) => ({ email })),
          ccAddresses: effectiveDraft.cc.map((email) => ({ email })),
          bccAddresses: effectiveDraft.bcc.map((email) => ({ email })),
          subject: effectiveDraft.subject,
          bodyText: finalBody,
          ...(inReplyTo ? { inReplyTo } : {}),
          ...(referencesIds ? { referencesIds } : {}),
          draftVisibility: effectiveDraft.visibility,
          ...(!ignoreExpectedVersion && effectiveDraft.draftId
            ? { expectedDraftVersion: effectiveDraft.draftVersion }
            : {}),
          ...(effectiveDraft.draftId || attachmentsPayload.length > 0
            ? { attachments: attachmentsPayload }
            : {}),
        });
        if (editsAtEnqueue.sessionId === sessionId) {
          draftEditsRef.current = recordDraftSaved(draftEditsRef.current, editsAtEnqueue);
        }
        const savedEntry = {
          draftId: saved.message.id,
          threadId: saved.threadId,
          draftVersion: saved.draftVersion,
          draftContentHash: saved.draftContentHash,
          confirmedVisibility: saved.draftVisibility,
          attachments: effectiveDraft.attachments,
        };
        recordSessionDraftState(sessionId, savedEntry);
        if (!effectiveDraft.draftId || parkedOrigin) {
          if (!effectiveDraft.draftId) firstSaveSucceeded = true;
          applyAttachmentErrorStash({
            type: 'promote',
            mailboxId,
            draftId: saved.message.id,
            originSessionId: sessionId,
            chainToken: effectiveChainToken,
            requireMatchingSession: true,
            activeSessionId: composerSessionIdRef.current,
            activeDraftId: latestDraftRef.current?.draftId ?? null,
            activeChainToken: activeChainTokenRef.current,
            activeHasLiveDraft: latestDraftRef.current !== null,
          });
        }
        if (parkedOrigin) {
          const tokenMap = draftStateByTokenRef.current;
          const prevToken = tokenMap.get(parkedOrigin.chainToken);
          if (!prevToken || prevToken.draftId !== savedEntry.draftId || prevToken.draftVersion <= savedEntry.draftVersion) {
            tokenMap.set(parkedOrigin.chainToken, savedEntry);
          }
          if (tokenMap.size > 8) {
            const oldestKey = tokenMap.keys().next().value;
            if (oldestKey !== undefined) tokenMap.delete(oldestKey);
          }
        }
        if (
          parkedOrigin &&
          activeMailboxIdRef.current === parkedOrigin.mailboxId &&
          activeDraftTokenRef.current === parkedOrigin.saveToken &&
          latestDraftRef.current
        ) {
          const current = latestDraftRef.current;
          const currentIsNewer =
            current.draftId === saved.message.id && current.draftVersion > saved.draftVersion;
          const removedKeys = removedAttachmentsByTokenRef.current.get(parkedOrigin.chainToken);
          latestDraftRef.current = {
            ...current,
            draftId: saved.message.id,
            threadId: current.threadId ?? saved.threadId,
            draftVersion: currentIsNewer ? current.draftVersion : saved.draftVersion,
            draftContentHash: currentIsNewer ? current.draftContentHash : saved.draftContentHash,
            confirmedVisibility: currentIsNewer ? current.confirmedVisibility : saved.draftVisibility,
            attachments: mergeSavedAttachments(current.attachments, effectiveDraft.attachments, removedKeys),
          };
        }
        if (sessionId === composerSessionIdRef.current && latestDraftRef.current) {
          latestDraftRef.current = {
            ...latestDraftRef.current,
            draftId: saved.message.id,
            threadId: saved.threadId,
            draftVersion: saved.draftVersion,
            draftContentHash: saved.draftContentHash,
            confirmedVisibility: saved.draftVisibility,
          };
        }
        return saved;
      } finally {
        if (isFirstSaveRequest) {
          const cur = inFlightFirstSaveBySessionRef.current.get(sessionId);
          if (cur) {
            if (cur.count <= 1) {
              inFlightFirstSaveBySessionRef.current.delete(sessionId);
              if (
                !firstSaveSucceeded &&
                !parkedOrigin &&
                sessionId !== composerSessionIdRef.current &&
                !parkedDraftsRef.current.has(mailboxId) &&
                !draftStateBySessionRef.current.get(sessionId)?.draftId
              ) {
                applyAttachmentErrorStash({
                  type: 'dropOrphanedMailbox',
                  mailboxId,
                  originSessionId: sessionId,
                  chainToken: chainTokenAtEnqueue ?? cur.chainToken,
                });
              }
            } else {
              inFlightFirstSaveBySessionRef.current.set(sessionId, { ...cur, count: cur.count - 1 });
            }
          }
        }
        releaseQueue();
      }
    },
    onSuccess: (res, vars) => {
      if (vars.parkedOrigin) {
        const parked = parkedDraftsRef.current.get(vars.parkedOrigin.mailboxId);
        if (parked && parked.inFlightSaveToken === vars.parkedOrigin.saveToken) {
          parkedDraftsRef.current.delete(vars.parkedOrigin.mailboxId);
        }
      }
      if (vars.sessionId !== composerSessionIdRef.current) {
        if (
          vars.parkedOrigin &&
          activeMailboxIdRef.current === vars.parkedOrigin.mailboxId &&
          activeDraftTokenRef.current === vars.parkedOrigin.saveToken &&
          latestDraftRef.current
        ) {
          activeDraftTokenRef.current = null;
          if (
            draftEditsRef.current.sessionId === composerSessionIdRef.current &&
            draftEditsRef.current.revision === 1 &&
            draftEditsRef.current.savedRevision === 0
          ) {
            draftEditsRef.current = { ...draftEditsRef.current, savedRevision: 1 };
          }
          setComposerDraft((prev) => {
            if (!prev) return prev;
            const current = latestDraftRef.current ?? prev;
            const currentIsNewer =
              current.draftId === res.message.id && current.draftVersion > res.draftVersion;
            const savedAtts =
              vars.parkedOrigin
                ? (draftStateByTokenRef.current.get(vars.parkedOrigin.chainToken)?.attachments ?? [])
                : [];
            const removedKeys = vars.parkedOrigin
              ? removedAttachmentsByTokenRef.current.get(vars.parkedOrigin.chainToken)
              : undefined;
            const next: MailComposerDraft = {
              ...prev,
              ...current,
              draftId: res.message.id,
              threadId: current.threadId ?? res.threadId,
              draftVersion: currentIsNewer ? current.draftVersion : res.draftVersion,
              draftContentHash: currentIsNewer ? current.draftContentHash : res.draftContentHash,
              confirmedVisibility: currentIsNewer ? current.confirmedVisibility : res.draftVisibility,
              attachments: mergeSavedAttachments(current.attachments, savedAtts, removedKeys),
            };
            latestDraftRef.current = next;
            return next;
          });
        }
        invalidateMailQueries();
        return;
      }
      activeDraftTokenRef.current = null;
      setComposerConflict(null);
      if (!vars.background) {
        setActionError(null);
      }
      setComposerDraft((prev) => {
        if (!prev) return prev;
        const current = latestDraftRef.current ?? prev;
        const currentIsNewer =
          current.draftId === res.message.id && current.draftVersion > res.draftVersion;
        const next: MailComposerDraft = {
          ...prev,
          ...current,
          draftId: res.message.id,
          threadId: current.threadId ?? res.threadId,
          draftVersion: currentIsNewer ? current.draftVersion : res.draftVersion,
          draftContentHash: currentIsNewer ? current.draftContentHash : res.draftContentHash,
          confirmedVisibility: currentIsNewer ? current.confirmedVisibility : res.draftVisibility,
        };
        latestDraftRef.current = next;
        return next;
      });
      if (vars.ignoreExpectedVersion) {
        setSyncBanner({ state: 'synced', message: t('draftConflictOverwritten') });
      } else if (!vars.background) {
        setSyncBanner({ state: 'synced', message: t('draftSavedAnnouncement') });
      }
      invalidateMailQueries();
    },
    onError: (err, vars) => {
      const msg = errorMessage(err);
      const conflict = extractDraftConflict(err, msg);
      if (vars.parkedOrigin) {
        const parked = parkedDraftsRef.current.get(vars.parkedOrigin.mailboxId);
        const latestSaved =
          draftStateByTokenRef.current.get(vars.parkedOrigin.chainToken) ??
          draftStateBySessionRef.current.get(vars.sessionId);
        const removedKeys = removedAttachmentsByTokenRef.current.get(vars.parkedOrigin.chainToken);
        const applyLatestSaved = (base: MailComposerDraft): MailComposerDraft => {
          if (!latestSaved || (base.draftId && base.draftId !== latestSaved.draftId)) return base;
          return {
            ...base,
            draftId: latestSaved.draftId,
            threadId: base.threadId ?? latestSaved.threadId,
            draftVersion: Math.max(base.draftVersion, latestSaved.draftVersion),
            draftContentHash:
              latestSaved.draftVersion >= base.draftVersion
                ? latestSaved.draftContentHash
                : base.draftContentHash,
            confirmedVisibility: latestSaved.confirmedVisibility ?? base.confirmedVisibility,
            attachments: mergeSavedAttachments(base.attachments, latestSaved.attachments, removedKeys),
          };
        };
        if (parked && parked.inFlightSaveToken === vars.parkedOrigin.saveToken) {
          parkedDraftsRef.current.set(vars.parkedOrigin.mailboxId, {
            ...parked,
            draft: applyLatestSaved(parked.draft),
            inFlightSaveToken: null,
            conflict: conflict ?? parked.conflict,
            saveError: msg,
          });
        }
        if (
          vars.sessionId !== composerSessionIdRef.current &&
          activeMailboxIdRef.current === vars.parkedOrigin.mailboxId &&
          activeDraftTokenRef.current === vars.parkedOrigin.saveToken &&
          latestDraftRef.current
        ) {
          setComposerDraft((prev) => {
            if (!prev) return prev;
            const next = applyLatestSaved(latestDraftRef.current ?? prev);
            latestDraftRef.current = next;
            return next;
          });
          if (latestSaved) {
            applyAttachmentErrorStash({
              type: 'promote',
              mailboxId: vars.parkedOrigin.mailboxId,
              draftId: latestSaved.draftId,
              originSessionId: vars.sessionId,
              chainToken: vars.parkedOrigin.chainToken,
              requireMatchingSession: true,
              activeSessionId: composerSessionIdRef.current,
              activeDraftId: latestSaved.draftId,
              activeChainToken: activeChainTokenRef.current,
              activeHasLiveDraft: true,
            });
          }
        }
      }
      if (vars.sessionId !== composerSessionIdRef.current) {
        if (
          vars.parkedOrigin &&
          activeMailboxIdRef.current === vars.parkedOrigin.mailboxId &&
          activeDraftTokenRef.current === vars.parkedOrigin.saveToken
        ) {
          activeDraftTokenRef.current = null;
          if (conflict) setComposerConflict(conflict);
        }
        if (vars.explicit) {
          setActionError(msg);
        }
        return;
      }
      if (conflict) {
        setComposerConflict(conflict);
      } else {
        setActionError(msg);
      }
    },
  });
  savePendingRef.current = saveDraftMutation.isPending;

  const scheduleDebouncedAutosave = useCallback(
    (sessionId: number, delayMs = AUTOSAVE_DEBOUNCE_MS) => {
      if (autosaveTimerRef.current) {
        clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
      const runAutosave = () => {
        autosaveTimerRef.current = null;
        if (sessionId !== composerSessionIdRef.current) return;
        if (inFlightSendSessionsRef.current.has(sessionId)) return;
        const snapshot = latestDraftRef.current;
        if (!snapshot || composerConflictRef.current) return;
        if (savePendingRef.current || activeAttachmentUploadsRef.current > 0) {
          autosaveTimerRef.current = setTimeout(runAutosave, 500);
          return;
        }
        saveDraftMutation.mutate({ draft: snapshot, sessionId, background: true });
      };
      autosaveTimerRef.current = setTimeout(runAutosave, delayMs);
    },
    [saveDraftMutation],
  );

  const sendMessageMutation = useMutation({
    mutationFn: async ({
      payload,
      sessionId,
      uploadFailuresBefore,
    }: {
      payload: MailComposerSendPayload;
      sessionId: number;
      uploadFailuresBefore: number;
    }) => {
      if (!activeMailboxId) throw new Error('No active mailbox');
      if (sessionId !== composerSessionIdRef.current) {
        throw new Error('Composer session changed');
      }
      inFlightSendSessionsRef.current.add(sessionId);
      activeSendOriginSessionRef.current = sessionId;
      sendInFlightRef.current = true;
      // Back can change the mailbox while this waits: the draft is still saved where it was written.
      const origin = { mailboxId: activeMailboxId, reply: composerReplyContextRef.current };
      const latestAtStart = latestDraftRef.current;
      const sendChainToken = activeChainTokenRef.current;
      pendingAutosaveSessionAfterUploadRef.current = null;
      if (autosaveTimerRef.current) {
        clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
      try {
        await draftOpQueueRef.current.catch(() => undefined);
        const sessionFailure = hasSessionUploadFailureSince(
          uploadFailuresBySessionRef.current,
          sessionId,
          uploadFailuresBefore,
        );
        const abortReason = shouldAbortSendAfterUploadWait({
          expectedSessionId: sessionId,
          currentSessionId: composerSessionIdRef.current,
          uploadFailuresBefore,
          uploadFailuresAfter: uploadFailuresBySessionRef.current.get(sessionId)?.count ?? 0,
        });
        if (abortReason === 'upload_failed') {
          throw new Error(sessionFailure.lastError || t('attachmentsUploadError'));
        }
        // Read chain state after the queue wait so a queued switch-save's draftId/version is picked up (#13694).
        const chainState =
          sendChainToken !== null ? draftStateByTokenRef.current.get(sendChainToken) : undefined;
        const rawLatest = abortReason === 'session_changed' ? latestAtStart : latestDraftRef.current;
        const latest =
          rawLatest && chainState && (!rawLatest.draftId || rawLatest.draftId === chainState.draftId)
            ? {
                ...rawLatest,
                draftId: chainState.draftId,
                threadId: rawLatest.threadId ?? chainState.threadId,
                draftVersion: Math.max(rawLatest.draftVersion, chainState.draftVersion),
                draftContentHash:
                  chainState.draftVersion >= rawLatest.draftVersion
                    ? chainState.draftContentHash
                    : rawLatest.draftContentHash,
                confirmedVisibility: chainState.confirmedVisibility ?? rawLatest.confirmedVisibility,
                attachments: mergeSavedAttachments(
                  rawLatest.attachments,
                  chainState.attachments,
                  sendChainToken !== null
                    ? removedAttachmentsByTokenRef.current.get(sendChainToken)
                    : undefined,
                ),
              }
            : rawLatest;
        const draftToSave: MailComposerDraft = {
          draftId: latest?.draftId ?? payload.draftId ?? null,
          threadId: latest?.threadId ?? composerDraft?.threadId ?? null,
          mode: payload.mode,
          replyToMessageId: payload.replyToMessageId ?? null,
          to: payload.to,
          cc: payload.cc,
          bcc: payload.bcc,
          subject: payload.subject,
          bodyText: payload.bodyText,
          attachments: latest?.attachments ?? payload.attachments,
          signatureId: payload.signatureId,
          draftVersion: latest?.draftId ? latest.draftVersion : payload.expectedDraftVersion,
          draftContentHash: latest?.draftId ? latest.draftContentHash : payload.expectedContentHash,
          visibility: latest?.visibility ?? composerDraft?.visibility ?? 'author_only',
        };
        const saved = await saveDraftMutation.mutateAsync({
          draft: draftToSave,
          sessionId,
          ignoreExpectedVersion: false,
          // A draft that will not be sent stays unsigned, so sending it later signs it once.
          applySignature: abortReason !== 'session_changed',
          explicit: true,
          origin,
        });
        if (sessionId !== composerSessionIdRef.current) {
          // Record the saved draft metadata on the parked/restored draft so retrying never duplicates or self-conflicts.
          const parkedSend = parkedSendsRef.current.get(sessionId);
          if (parkedSend) {
            const { mailboxId: parkedMailboxId, token: parkedToken, chainToken } = parkedSend;
            const savedAttachments =
              draftStateBySessionRef.current.get(sessionId)?.attachments ?? draftToSave.attachments;
            const removedKeys = removedAttachmentsByTokenRef.current.get(chainToken);
            const savedEntry = {
              draftId: saved.message.id,
              threadId: saved.threadId,
              draftVersion: saved.draftVersion,
              draftContentHash: saved.draftContentHash,
              confirmedVisibility: saved.draftVisibility,
              attachments: savedAttachments,
            };
            const tokenMap = draftStateByTokenRef.current;
            const prevToken = tokenMap.get(chainToken);
            if (!prevToken || prevToken.draftId !== savedEntry.draftId || prevToken.draftVersion <= savedEntry.draftVersion) {
              tokenMap.set(chainToken, savedEntry);
            }
            if (tokenMap.size > 8) {
              const oldestKey = tokenMap.keys().next().value;
              if (oldestKey !== undefined) tokenMap.delete(oldestKey);
            }
            const parked = parkedDraftsRef.current.get(parkedMailboxId);
            if (parked && parked.inFlightSaveToken === parkedToken) {
              parkedDraftsRef.current.set(parkedMailboxId, {
                ...parked,
                hasUnsavedEdits: false,
                draft: {
                  ...parked.draft,
                  draftId: saved.message.id,
                  threadId: parked.draft.threadId ?? saved.threadId,
                  draftVersion: saved.draftVersion,
                  draftContentHash: saved.draftContentHash,
                  confirmedVisibility: saved.draftVisibility,
                  attachments: mergeSavedAttachments(parked.draft.attachments, savedAttachments, removedKeys),
                },
              });
            }
            if (
              activeMailboxIdRef.current === parkedMailboxId &&
              activeDraftTokenRef.current === parkedToken &&
              latestDraftRef.current
            ) {
              setComposerDraft((prev) => {
                if (!prev) return prev;
                const current = latestDraftRef.current ?? prev;
                const next: MailComposerDraft = {
                  ...prev,
                  ...current,
                  draftId: saved.message.id,
                  threadId: current.threadId ?? saved.threadId,
                  draftVersion: saved.draftVersion,
                  draftContentHash: saved.draftContentHash,
                  confirmedVisibility: saved.draftVisibility,
                  attachments: mergeSavedAttachments(current.attachments, savedAttachments, removedKeys),
                };
                latestDraftRef.current = next;
                return next;
              });
            }
          }
          const abortErr = new Error('MAIL_SEND_ABORTED_SESSION_CHANGED');
          abortErr.name = 'MailSendAbortedError';
          throw abortErr;
        }
        return await client.mail.messageSend({
          messageId: saved.message.id,
          expectedDraftVersion: saved.draftVersion,
          expectedContentHash: saved.draftContentHash,
        });
      } finally {
        inFlightSendSessionsRef.current.delete(sessionId);
        if (activeSendOriginSessionRef.current === sessionId) {
          activeSendOriginSessionRef.current = null;
        }
        sendInFlightRef.current = inFlightSendSessionsRef.current.size > 0;
      }
    },
    onSuccess: (_, vars) => {
      setPendingSend((prev) => (prev?.sessionId === vars.sessionId ? null : prev));
      const parkedSend = parkedSendsRef.current.get(vars.sessionId) ?? null;
      if (parkedSend) {
        parkedSendsRef.current.delete(vars.sessionId);
        const parked = parkedDraftsRef.current.get(parkedSend.mailboxId);
        if (parked && parked.inFlightSaveToken === parkedSend.token) {
          parkedDraftsRef.current.delete(parkedSend.mailboxId);
        }
      }
      const returnedToSentDraft = Boolean(
        parkedSend &&
          vars.sessionId !== composerSessionIdRef.current &&
          activeMailboxIdRef.current === parkedSend.mailboxId &&
          activeDraftTokenRef.current === parkedSend.token,
      );
      if (vars.sessionId !== composerSessionIdRef.current && !returnedToSentDraft) {
        invalidateMailQueries();
        return;
      }
      if (autosaveTimerRef.current) {
        clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
      pendingAutosaveSessionAfterUploadRef.current = null;
      activeDraftTokenRef.current = null;
      activeChainTokenRef.current = null;
      activeSendOriginSessionRef.current = null;
      if (activeMailboxIdRef.current) {
        parkedDraftsRef.current.delete(activeMailboxIdRef.current);
      }
      composerSessionIdRef.current += 1;
      setComposerDraft(null);
      latestDraftRef.current = null;
      setComposerConflict(null);
      applyAttachmentErrorStash({ type: 'clearActive' });
      setActionError(null);
      setSyncBanner({ state: 'synced', message: t('sendQueuedAnnouncement') });
      invalidateMailQueries();
      setTimeout(() => invalidateMailQueries(), 1200);
    },
    onError: (err, vars) => {
      setPendingSend((prev) => (prev?.sessionId === vars.sessionId ? null : prev));
      const abortedOnSwitch = err instanceof Error && err.name === 'MailSendAbortedError';
      const msg = abortedOnSwitch ? t('sendFailedAnnouncement') : errorMessage(err);
      const conflict = abortedOnSwitch ? null : extractDraftConflict(err, msg);
      const parkedSend = parkedSendsRef.current.get(vars.sessionId) ?? null;
      if (parkedSend) {
        parkedSendsRef.current.delete(vars.sessionId);
        const failMessage = msg || t('sendFailedAnnouncement');
        const parked = parkedDraftsRef.current.get(parkedSend.mailboxId);
        if (parked && parked.inFlightSaveToken === parkedSend.token) {
          parkedDraftsRef.current.set(parkedSend.mailboxId, {
            ...parked,
            inFlightSaveToken: null,
            sendSessionId: null,
            conflict: conflict ?? parked.conflict,
            saveError: failMessage,
          });
        }
        if (
          vars.sessionId !== composerSessionIdRef.current &&
          activeMailboxIdRef.current === parkedSend.mailboxId &&
          activeDraftTokenRef.current === parkedSend.token
        ) {
          activeDraftTokenRef.current = null;
          activeSendOriginSessionRef.current = null;
          if (conflict) setComposerConflict(conflict);
        }
      }
      if (vars.sessionId !== composerSessionIdRef.current) {
        // Back can close the composer during a send: say that the email did not go out (never raw internal text).
        setActionError(msg || t('sendFailedAnnouncement'));
        return;
      }
      if (conflict) {
        setComposerConflict(conflict);
      } else {
        setActionError(msg || t('sendFailedAnnouncement'));
        if (autosaveTimerRef.current === null && latestDraftRef.current) {
          scheduleDebouncedAutosave(vars.sessionId);
        }
      }
    },
  });

  const discardDraftMutation = useMutation({
    mutationFn: async (
      target:
        | { kind: 'saved'; messageId: string; draftVersion: number }
        | { kind: 'composer'; sessionId: number; draft: MailComposerDraft | null; chainToken: number | null },
    ) => {
      if (target.kind === 'saved') {
        return client.mail.draftDiscard({ messageId: target.messageId, expectedDraftVersion: target.draftVersion });
      }
      // A save already running creates or updates the draft first; what it stored is then deleted.
      await draftOpQueueRef.current.catch(() => undefined);
      const saved = resolveDiscardTarget(target.draft, [
        draftStateBySessionRef.current.get(target.sessionId),
        target.chainToken !== null ? draftStateByTokenRef.current.get(target.chainToken) : undefined,
      ]);
      return saved ? client.mail.draftDiscard(saved) : null;
    },
    onSuccess: (res) => {
      setActionError(null);
      setSyncBanner({ state: 'synced', message: t('draftDiscarded') });
      if (res) {
        const currentSearchesMailbox = searchesMailboxRef.current;
        const currentFolderKind = activeFolderKindRef.current;
        const currentFolders = rawFoldersRef.current;
        // Rows held on the client are not refetched; in whole-mailbox search, keep non-empty threads even if Drafts is active (#13972).
        setExtraThreads((prev) =>
          reconcileDiscardedDraftHeldThreads({
            threads: prev,
            result: res,
            folders: currentFolders,
            searchesMailbox: currentSearchesMailbox,
            activeFolderKind: currentFolderKind,
          }),
        );
        setKeptThreads((prev) =>
          reconcileDiscardedDraftHeldThreads({
            threads: prev,
            result: res,
            folders: currentFolders,
            searchesMailbox: currentSearchesMailbox,
            activeFolderKind: currentFolderKind,
          }),
        );
      }
      if (res?.threadEmptied && searchThreadRef.current === res.threadId && !searchViewRef.current) closeOpened();
      invalidateMailQueries();
    },
    onError: (err) => {
      setActionError(t('draftDiscardFailed', { reason: errorMessage(err) }));
      invalidateMailQueries();
    },
    onSettled: () => setPendingDiscard(null),
  });

  const handleConfirmDiscard = () => {
    if (!pendingDiscard || discardDraftMutation.isPending) return;
    if (pendingDiscard.kind === 'saved') {
      discardDraftMutation.mutate(pendingDiscard);
      return;
    }
    // Only a send of this draft blocks it, not one still running for another mailbox.
    const sendSessionId = activeSendOriginSessionRef.current;
    const draftIsSending = sendSessionId !== null && inFlightSendSessionsRef.current.has(sendSessionId);
    if (pendingDiscard.sessionId !== composerSessionIdRef.current || draftIsSending) {
      setPendingDiscard(null);
      return;
    }
    const target = {
      ...pendingDiscard,
      draft: latestDraftRef.current,
      chainToken: activeChainTokenRef.current,
    };
    // End the composer session first, so no autosave or upload still waiting can write the draft again.
    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    pendingAutosaveSessionAfterUploadRef.current = null;
    const endingSessionId = composerSessionIdRef.current;
    const endingChainToken = target.chainToken;
    composerSessionIdRef.current += 1;
    composerReplyContextRef.current = null;
    activeDraftTokenRef.current = null;
    activeChainTokenRef.current = null;
    activeSendOriginSessionRef.current = null;
    if (activeMailboxId) parkedDraftsRef.current.delete(activeMailboxId);
    applyAttachmentErrorStash({
      type: 'discard',
      sessionId: endingSessionId,
      draftId: target.draft?.draftId ?? null,
      mailboxId: activeMailboxId,
      chainToken: endingChainToken,
    });
    setComposerDraft(null);
    latestDraftRef.current = null;
    setComposerConflict(null);
    discardDraftMutation.mutate(target);
  };

  const flushComposerDraftEdits = useCallback(() => {
    const latest = latestDraftRef.current;
    if (!latest) return;
    setComposerDraft((prev) => {
      if (!prev || prev === latest) return prev;
      return {
        ...prev,
        ...latest,
        cautionNote: latest.cautionNote ?? prev.cautionNote ?? null,
      };
    });
  }, []);

  // Back and Forward change the view without a click handler: keep the latest edits before the composer can remount.
  useLayoutEffect(() => {
    flushComposerDraftEdits();
  }, [flushComposerDraftEdits, search.folder, search.thread, search.view]);

  // An open draft belongs to its mailbox. However the mailbox changes (a click, a link, Back), hide the other
  // mailbox's draft immediately while keeping conflicted, unsaved, or in-flight drafts parked per origin mailbox (#13661).
  const { mutate: saveDraft } = saveDraftMutation;
  const flushPendingUndoSend = useCallback(() => {
    undoSendControllerRef.current?.flush();
  }, []);
  const composerMailboxIdRef = useRef(activeMailboxId);
  useLayoutEffect(() => {
    const previous = composerMailboxIdRef.current;
    composerMailboxIdRef.current = activeMailboxId;
    if (previous === null || previous === activeMailboxId) return;
    flushPendingUndoSend();
    const oldSessionId = composerSessionIdRef.current;
    const oldReplyContext = composerReplyContextRef.current;
    const saveToken = nextParkedSaveTokenRef.current;
    const currentSendSessionId = activeSendOriginSessionRef.current;
    const isCurrentDraftSending =
      currentSendSessionId !== null && inFlightSendSessionsRef.current.has(currentSendSessionId);
    const transition = planMailboxSwitchDraftTransition({
      previousMailboxId: previous,
      nextMailboxId: activeMailboxId,
      currentDraft: latestDraftRef.current,
      currentConflict: composerConflictRef.current,
      currentReplyContext: oldReplyContext,
      currentChainToken: activeChainTokenRef.current,
      edits: draftEditsRef.current,
      sessionId: oldSessionId,
      sendInFlight: isCurrentDraftSending,
      sendSessionId: isCurrentDraftSending ? currentSendSessionId : null,
      parkedByMailbox: parkedDraftsRef.current,
      nextSaveToken: saveToken,
    });
    if (transition.parkedToStore) {
      nextParkedSaveTokenRef.current = saveToken + 1;
      parkedDraftsRef.current.set(previous, transition.parkedToStore);
    }
    const parkedChainToken = transition.parkedToStore?.chainToken ?? activeChainTokenRef.current;
    if (transition.saveDraftOnSwitch && transition.parkedToStore) {
      const saveChainToken = transition.parkedToStore.chainToken ?? saveToken;
      saveDraft({
        draft: transition.parkedToStore.draft,
        sessionId: oldSessionId,
        explicit: true,
        background: true,
        origin: { mailboxId: previous, reply: oldReplyContext },
        parkedOrigin: { mailboxId: previous, saveToken, chainToken: saveChainToken },
      });
    } else if (isCurrentDraftSending && currentSendSessionId !== null && transition.parkedToStore) {
      // Keep the original send session id as the map key across A->B->A->B cycles.
      const sendChainToken = transition.parkedToStore.chainToken ?? saveToken;
      parkedSendsRef.current.set(currentSendSessionId, {
        mailboxId: previous,
        token: saveToken,
        chainToken: sendChainToken,
      });
    }
    const nextSessionId = oldSessionId + 1;
    composerSessionIdRef.current = nextSessionId;
    applyAttachmentErrorStash({
      type: 'park',
      outgoingSessionId: oldSessionId,
      draftId: latestDraftRef.current?.draftId ?? null,
      mailboxId: previous,
      chainToken: parkedChainToken,
      clearIfEmpty: true,
      allowMailboxFallback: true,
    });
    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    pendingAutosaveSessionAfterUploadRef.current = null;
    autoMarkedReadRef.current.clear();
    setPendingSend(null);
    setPendingDiscard(null);
    setForwardChatThreadId(null);
    setCreateTaskModal(null);
    setLinkCrmThreadId(null);
    if (transition.restoredDraft && activeMailboxId) {
      parkedDraftsRef.current.delete(activeMailboxId);
      activeDraftTokenRef.current = transition.restoredDraft.inFlightSaveToken;
      activeChainTokenRef.current = transition.restoredDraft.chainToken ?? null;
      const restoredSendSessionId = transition.restoredDraft.sendSessionId ?? null;
      activeSendOriginSessionRef.current =
        restoredSendSessionId !== null && inFlightSendSessionsRef.current.has(restoredSendSessionId)
          ? restoredSendSessionId
          : null;
      composerReplyContextRef.current = transition.restoredDraft.replyContext;
      draftEditsRef.current = transition.restoredDraft.hasUnsavedEdits
        ? { sessionId: nextSessionId, revision: 1, savedRevision: 0 }
        : { sessionId: nextSessionId, revision: 0, savedRevision: 0 };
      const restored: MailComposerDraft = {
        ...transition.restoredDraft.draft,
        resetNonce: nextSessionId,
      };
      setComposerDraft(restored);
      latestDraftRef.current = restored;
      setRestoredDraftNonce(nextSessionId);
      setComposerConflict(transition.restoredDraft.conflict);
      applyAttachmentErrorStash({
        type: 'restore',
        nextSessionId,
        draftId: restored.draftId,
        mailboxId: activeMailboxId,
        chainToken: transition.restoredDraft.chainToken ?? null,
        allowMailboxFallback: true,
      });
      setActionError(transition.restoredDraft.saveError ?? null);
    } else {
      activeDraftTokenRef.current = null;
      activeChainTokenRef.current = null;
      applyAttachmentErrorStash({ type: 'clearActive' });
      activeSendOriginSessionRef.current = null;
      composerReplyContextRef.current = null;
      setComposerDraft(null);
      latestDraftRef.current = null;
      setRestoredDraftNonce(null);
      setComposerConflict(null);
      setActionError(null);
    }
  }, [activeMailboxId, applyAttachmentErrorStash, flushPendingUndoSend, saveDraft]);

  const handleComposerFieldChange = useCallback(
    (nextDraft: MailComposerDraft) => {
      const mergedDraft = mergeComposerFieldChange(latestDraftRef.current, nextDraft);
      latestDraftRef.current = mergedDraft;
      draftEditsRef.current = recordDraftEdit(draftEditsRef.current, composerSessionIdRef.current);
      if (autosaveTimerRef.current) {
        clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
      if (composerConflict || inFlightSendSessionsRef.current.has(composerSessionIdRef.current)) return;
      if (!hasDraftContent(mergedDraft) && !mergedDraft.draftId) return;
      scheduleDebouncedAutosave(composerSessionIdRef.current);
    },
    [composerConflict, scheduleDebouncedAutosave],
  );

  useEffect(() => {
    return () => {
      if (autosaveTimerRef.current) {
        clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
    };
  }, []);

  const handleReloadDraft = useCallback(async () => {
    const current = latestDraftRef.current ?? composerDraft;
    if (!current?.draftId) {
      setComposerConflict(null);
      return;
    }
    const targetThreadId = resolveDraftReloadThreadId(
      current,
      composerReplyContextRef.current?.threadId ?? null,
      activeThreadId,
    );
    if (!targetThreadId) {
      setActionError(t('draftConflictNotFound'));
      return;
    }
    const sessionId = composerSessionIdRef.current;
    try {
      const fresh = await client.mail.threadGet({ threadId: targetThreadId });
      if (sessionId !== composerSessionIdRef.current) return;
      const serverDraft = fresh.messages.find((m) => m.id === current.draftId && m.status === 'draft');
      if (!serverDraft) {
        setActionError(t('draftConflictNotFound'));
        invalidateMailQueries();
        return;
      }
      if (autosaveTimerRef.current) {
        clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
      pendingAutosaveSessionAfterUploadRef.current = null;
      const previousChainToken = activeChainTokenRef.current;
      composerSessionIdRef.current += 1;
      const nextSessionId = composerSessionIdRef.current;
      const next = mapServerDraftToComposer(
        serverDraft,
        current.mode,
        current.signatureId,
        nextSessionId,
      );
      setComposerDraft(next);
      latestDraftRef.current = next;
      activeDraftTokenRef.current = null;
      activeChainTokenRef.current = null;
      activeSendOriginSessionRef.current = null;
      if (activeMailboxId) {
        parkedDraftsRef.current.delete(activeMailboxId);
      }
      setComposerConflict(null);
      applyAttachmentErrorStash({
        type: 'rebind',
        fromSessionId: sessionId,
        nextSessionId,
        draftId: current.draftId,
        mailboxId: activeMailboxId,
        chainToken: previousChainToken,
      });
      setActionError(null);
      setSyncBanner({ state: 'synced', message: t('draftConflictReloaded') });
      invalidateMailQueries();
    } catch (err) {
      if (sessionId !== composerSessionIdRef.current) return;
      setActionError(errorMessage(err));
    }
  }, [activeMailboxId, activeThreadId, applyAttachmentErrorStash, composerDraft, invalidateMailQueries, t]);

  const bumpSessionUploadFailure = useCallback((sessionId: number, summary: string) => {
    const prevEntry = uploadFailuresBySessionRef.current.get(sessionId);
    uploadFailuresBySessionRef.current.set(sessionId, {
      count: (prevEntry?.count ?? 0) + 1,
      lastError: summary,
    });
    if (uploadFailuresBySessionRef.current.size > 64) {
      const oldestKey = uploadFailuresBySessionRef.current.keys().next().value;
      if (oldestKey !== undefined) uploadFailuresBySessionRef.current.delete(oldestKey);
    }
  }, []);

  const recordAttachmentError = useCallback(
    (sessionId: number, file: AttachmentFileIdentity, reason: string) => {
      const isLive = sessionId === composerSessionIdRef.current;
      const nextState = isLive
        ? applyAttachmentErrorStash({
            type: 'record',
            sessionId,
            activeSessionId: composerSessionIdRef.current,
            file,
            reason,
          }).active
        : addSessionAttachmentFailure(null, sessionId, file, reason);
      const summary =
        formatSessionAttachmentFailureSummary(
          nextState,
          sessionId,
          t('attachmentsDismissToSendHint'),
        ) ?? reason;
      bumpSessionUploadFailure(sessionId, summary);
    },
    [applyAttachmentErrorStash, bumpSessionUploadFailure, t],
  );

  const clearAttachmentErrorForFile = useCallback(
    (sessionId: number, file: AttachmentFileIdentity) => {
      applyAttachmentErrorStash({
        type: 'clearFile',
        sessionId,
        activeSessionId: composerSessionIdRef.current,
        activeDraftId: latestDraftRef.current?.draftId ?? null,
        activeHasLiveDraft: latestDraftRef.current !== null,
        draftId: latestDraftRef.current?.draftId ?? null,
        mailboxId: activeMailboxId,
        file,
      });
    },
    [activeMailboxId, applyAttachmentErrorStash],
  );

  const stashUnattachedFilesForDraft = useCallback(
    (
      files: readonly AttachmentFileIdentity[],
      startSessionId: number,
      draftId: string | null | undefined,
      mailboxId: string | null | undefined,
    ) => {
      if (files.length === 0) return;
      const parkedForMailbox = mailboxId ? parkedDraftsRef.current.get(mailboxId) : undefined;
      const startChain = attachmentErrorStashRef.current.sessionChains.get(startSessionId) ?? null;
      const matchesParkedDraft = Boolean(
        parkedForMailbox &&
          parkedForMailbox.chainToken !== undefined &&
          startChain !== null &&
          parkedForMailbox.chainToken === startChain,
      );
      const allowMailboxStash =
        Boolean(draftId) ||
        composerSessionIdRef.current === startSessionId ||
        matchesParkedDraft ||
        inFlightFirstSaveBySessionRef.current.has(startSessionId);
      const prevActive = attachmentErrorStashRef.current.active;
      const activeSessionId = composerSessionIdRef.current;
      const nextStash = applyAttachmentErrorStash({
        type: 'stashUnattached',
        files,
        startSessionId,
        activeSessionId,
        activeDraftId: latestDraftRef.current?.draftId ?? null,
        activeChainToken: activeChainTokenRef.current,
        activeHasLiveDraft: latestDraftRef.current !== null,
        draftId,
        mailboxId,
        allowMailboxStash,
        reason: t('attachmentsUploadError'),
      });
      if (nextStash.active !== prevActive && nextStash.active?.sessionId === activeSessionId) {
        const summary =
          formatSessionAttachmentFailureSummary(
            nextStash.active,
            activeSessionId,
            t('attachmentsDismissToSendHint'),
          ) ?? t('attachmentsUploadError');
        bumpSessionUploadFailure(activeSessionId, summary);
      }
    },
    [applyAttachmentErrorStash, bumpSessionUploadFailure, t],
  );

  const uploadSingleAttachmentFile = useCallback(
    async (
      file: File,
      expectedSessionId?: number,
    ): Promise<UploadAttachmentOutcome> => {
      if (!activeMailboxId) return 'aborted';
      const sessionId = expectedSessionId ?? composerSessionIdRef.current;
      if (sessionId !== composerSessionIdRef.current) return 'aborted';
      const startChainToken = activeChainTokenRef.current;
      const reportError = (targetFile: AttachmentFileIdentity, reason: string) => {
        recordAttachmentError(sessionId, targetFile, reason);
      };
      if (file.size > MAIL_ATTACHMENTS_MAX_BYTES) {
        reportError(file, t('attachmentsUploadTooLarge'));
        return 'failed';
      }
      if (!latestDraftRef.current && !composerDraft) return 'aborted';
      if (autosaveTimerRef.current) {
        clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
        pendingAutosaveSessionAfterUploadRef.current = sessionId;
      }
      activeAttachmentUploadsRef.current += 1;
      setUploadingAttachmentCount(activeAttachmentUploadsRef.current);
      try {
        const previousOp = draftOpQueueRef.current;
        let releaseOp: () => void = () => undefined;
        draftOpQueueRef.current = new Promise<void>((resolve) => {
          releaseOp = resolve;
        });
        try {
          await previousOp.catch(() => undefined);
          if (sessionId !== composerSessionIdRef.current) return 'aborted';
          if (autosaveTimerRef.current) {
            clearTimeout(autosaveTimerRef.current);
            autosaveTimerRef.current = null;
            pendingAutosaveSessionAfterUploadRef.current = sessionId;
          }
          const currentDraft = latestDraftRef.current ?? composerDraft;
          if (!currentDraft) return 'aborted';
          if (composerConflictRef.current) {
            reportError(file, t('attachmentsUploadError'));
            return 'conflict';
          }

          const attachedBytes = currentDraft.attachments.reduce((sum, att) => sum + att.sizeBytes, 0);
          if (attachedBytes + file.size > MAIL_ATTACHMENTS_MAX_BYTES) {
            reportError(file, t('attachmentsUploadTotalTooLarge'));
            return 'failed';
          }

          let messageId = currentDraft.draftId ?? null;
          let draftVersion = currentDraft.draftVersion;
          let draftThreadId = currentDraft.threadId ?? null;
          if (!messageId) {
            const saved = await saveDraftMutation.mutateAsync({
              draft: currentDraft,
              sessionId,
              skipQueue: true,
              background: true,
            });
            if (sessionId !== composerSessionIdRef.current) return 'aborted';
            messageId = saved.message.id;
            draftVersion = saved.draftVersion;
            draftThreadId = saved.threadId;
          } else if (latestDraftRef.current && latestDraftRef.current.draftId === messageId) {
            draftVersion = latestDraftRef.current.draftVersion;
            draftThreadId = latestDraftRef.current.threadId ?? draftThreadId;
          }

          const uploaded = await uploadMailDraftAttachment(messageId, draftVersion, file, slug);
          const uploadedAttachment = {
            id: uploaded.attachment.id,
            filename: uploaded.attachment.filename,
            sizeBytes: uploaded.attachment.sizeBytes,
            contentType: uploaded.attachment.contentType,
            sha256: uploaded.attachment.sha256,
            storageKey: uploaded.attachment.storageKey,
          };
          // If the user explicitly re-uploads a previously removed file, unmark its removal key.
          if (sessionId === composerSessionIdRef.current && activeChainTokenRef.current !== null) {
            const removedKeys = removedAttachmentsByTokenRef.current.get(activeChainTokenRef.current);
            if (removedKeys) {
              removedKeys.delete(uploadedAttachment.id);
              if (uploadedAttachment.sha256 && uploadedAttachment.storageKey) {
                removedKeys.delete(`${uploadedAttachment.sha256}:${uploadedAttachment.storageKey}`);
              }
            }
          }
          const priorSessionAttachments =
            sessionId === composerSessionIdRef.current && latestDraftRef.current
              ? latestDraftRef.current.attachments
              : (draftStateBySessionRef.current.get(sessionId)?.attachments ??
                currentDraft.attachments);
          const mergedSessionAttachments = priorSessionAttachments.some(
            (a) => a.id === uploadedAttachment.id,
          )
            ? priorSessionAttachments
            : [...priorSessionAttachments, uploadedAttachment];
          recordSessionDraftState(sessionId, {
            draftId: messageId,
            threadId:
              draftThreadId ??
              draftStateBySessionRef.current.get(sessionId)?.threadId ??
              currentDraft.threadId ??
              null,
            draftVersion: uploaded.draftVersion,
            draftContentHash: uploaded.draftContentHash,
            attachments: mergedSessionAttachments,
          });
          // Upload RPC already succeeded and persisted to server draft state; report 'uploaded'
          // even if the user switched sessions so callers never flag a completed file as missing,
          // and clear any parked failure entry for this exact file on the draft.
          if (sessionId !== composerSessionIdRef.current) {
            applyAttachmentErrorStash({
              type: 'clearFile',
              sessionId,
              activeSessionId: composerSessionIdRef.current,
              activeDraftId: latestDraftRef.current?.draftId ?? null,
              activeChainToken: activeChainTokenRef.current,
              activeHasLiveDraft: latestDraftRef.current !== null,
              draftId: messageId,
              mailboxId: activeMailboxId,
              chainToken: startChainToken,
              file,
            });
            return 'uploaded';
          }
          if (latestDraftRef.current) {
            const hasAtt = latestDraftRef.current.attachments.some(
              (a) => a.id === uploadedAttachment.id,
            );
            const isNewer =
              latestDraftRef.current.draftId === messageId &&
              latestDraftRef.current.draftVersion > uploaded.draftVersion;
            latestDraftRef.current = {
              ...latestDraftRef.current,
              draftId: messageId,
              threadId: draftThreadId ?? latestDraftRef.current.threadId ?? null,
              draftVersion: isNewer ? latestDraftRef.current.draftVersion : uploaded.draftVersion,
              draftContentHash: isNewer
                ? latestDraftRef.current.draftContentHash
                : uploaded.draftContentHash,
              attachments: hasAtt
                ? latestDraftRef.current.attachments
                : [...latestDraftRef.current.attachments, uploadedAttachment],
            };
          }
          setComposerConflict(null);
          setComposerDraft((prev) => {
            if (!prev) return prev;
            const current = latestDraftRef.current ?? prev;
            const hasAttachment = current.attachments.some((a) => a.id === uploadedAttachment.id);
            const currentIsNewer =
              current.draftId === messageId && current.draftVersion > uploaded.draftVersion;
            const next: MailComposerDraft = {
              ...prev,
              ...current,
              draftId: messageId,
              threadId: draftThreadId ?? current.threadId ?? prev.threadId ?? null,
              draftVersion: currentIsNewer ? current.draftVersion : uploaded.draftVersion,
              draftContentHash: currentIsNewer
                ? current.draftContentHash
                : uploaded.draftContentHash,
              attachments: hasAttachment
                ? current.attachments
                : [...current.attachments, uploadedAttachment],
            };
            latestDraftRef.current = next;
            return next;
          });
          clearAttachmentErrorForFile(sessionId, file);
          setSyncBanner({
            state: 'synced',
            message: t('attachmentsUploaded', { filename: sanitizeAttachmentFilename(file.name) }),
          });
          return 'uploaded';
        } finally {
          releaseOp();
        }
      } catch (err) {
        if (sessionId !== composerSessionIdRef.current) return 'aborted';
        const msg = errorMessage(err);
        const conflict = extractDraftConflict(err, msg);
        if (conflict) {
          composerConflictRef.current = conflict;
          setComposerConflict(conflict);
          reportError(file, msg || t('attachmentsUploadError'));
          return 'conflict';
        }
        reportError(file, msg || t('attachmentsUploadError'));
        return 'failed';
      } finally {
        activeAttachmentUploadsRef.current = Math.max(0, activeAttachmentUploadsRef.current - 1);
        setUploadingAttachmentCount(activeAttachmentUploadsRef.current);
        if (activeAttachmentUploadsRef.current === 0) {
          const shouldResumeAutosave = pendingAutosaveSessionAfterUploadRef.current === sessionId;
          if (shouldResumeAutosave) {
            pendingAutosaveSessionAfterUploadRef.current = null;
          }
          if (
            shouldResumeAutosave &&
            !sendInFlightRef.current &&
            autosaveTimerRef.current === null &&
            sessionId === composerSessionIdRef.current &&
            !composerConflictRef.current &&
            latestDraftRef.current
          ) {
            scheduleDebouncedAutosave(sessionId, 500);
          }
        }
      }
    },
    [
      activeMailboxId,
      applyAttachmentErrorStash,
      clearAttachmentErrorForFile,
      composerDraft,
      recordAttachmentError,
      recordSessionDraftState,
      saveDraftMutation,
      scheduleDebouncedAutosave,
      slug,
      t,
    ],
  );

  const uploadAttachmentFiles = useCallback(
    async (files: readonly File[]) => {
      if (files.length === 0) return;
      const startSessionId = composerSessionIdRef.current;
      const startMailboxId = activeMailboxId;
      const startDraftId = latestDraftRef.current?.draftId ?? composerDraft?.draftId ?? null;
      const { accepted, oversized } = partitionDroppedFilesBySize(
        files,
        MAIL_ATTACHMENTS_MAX_BYTES,
      );
      for (const file of oversized) {
        recordAttachmentError(startSessionId, file, t('attachmentsUploadTooLarge'));
      }
      if (composerConflictRef.current) {
        for (const file of accepted) {
          recordAttachmentError(startSessionId, file, t('attachmentsUploadError'));
        }
        return;
      }
      for (let i = 0; i < accepted.length; i += 1) {
        const currentDraftId =
          draftStateBySessionRef.current.get(startSessionId)?.draftId ??
          parkedDraftsRef.current.get(startMailboxId ?? '')?.draft.draftId ??
          (composerSessionIdRef.current === startSessionId ? latestDraftRef.current?.draftId : null) ??
          startDraftId;
        if (composerSessionIdRef.current !== startSessionId) {
          stashUnattachedFilesForDraft(
            accepted.slice(i),
            startSessionId,
            currentDraftId,
            startMailboxId,
          );
          break;
        }
        if (composerConflictRef.current) {
          for (const skipped of accepted.slice(i)) {
            recordAttachmentError(startSessionId, skipped, t('attachmentsUploadError'));
          }
          break;
        }
        const outcome = await uploadSingleAttachmentFile(accepted[i]!, startSessionId);
        if (outcome === 'aborted' || composerSessionIdRef.current !== startSessionId) {
          const remaining = remainingUnattachedSlice(accepted, i, outcome);
          const resolvedDraftId =
            draftStateBySessionRef.current.get(startSessionId)?.draftId ??
            parkedDraftsRef.current.get(startMailboxId ?? '')?.draft.draftId ??
            startDraftId;
          stashUnattachedFilesForDraft(remaining, startSessionId, resolvedDraftId, startMailboxId);
          break;
        }
        if (outcome === 'conflict') {
          for (const skipped of accepted.slice(i + 1)) {
            recordAttachmentError(startSessionId, skipped, t('attachmentsUploadError'));
          }
          break;
        }
      }
    },
    [
      activeMailboxId,
      composerDraft?.draftId,
      recordAttachmentError,
      stashUnattachedFilesForDraft,
      t,
      uploadSingleAttachmentFile,
    ],
  );

  const handleFileInputChange = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (!file) return;
      const startSessionId = composerSessionIdRef.current;
      const startMailboxId = activeMailboxId;
      const startDraftId = latestDraftRef.current?.draftId ?? composerDraft?.draftId ?? null;
      const outcome = await uploadSingleAttachmentFile(file, startSessionId);
      if (outcome === 'aborted') {
        const resolvedDraftId =
          draftStateBySessionRef.current.get(startSessionId)?.draftId ??
          parkedDraftsRef.current.get(startMailboxId ?? '')?.draft.draftId ??
          startDraftId;
        stashUnattachedFilesForDraft([file], startSessionId, resolvedDraftId, startMailboxId);
      }
    },
    [activeMailboxId, composerDraft?.draftId, stashUnattachedFilesForDraft, uploadSingleAttachmentFile],
  );

  const mergeQueuedDraftWithLatest = useCallback((queued: QueuedUndoSend): MailComposerDraft => {
    const tokenEntry =
      queued.chainToken !== null ? draftStateByTokenRef.current.get(queued.chainToken) : undefined;
    const sessionEntry = draftStateBySessionRef.current.get(queued.sessionId);
    const latestSaved = pickNewerSavedDraft(tokenEntry, sessionEntry);
    const removedKeys =
      queued.chainToken !== null ? removedAttachmentsByTokenRef.current.get(queued.chainToken) : undefined;
    return mergeDraftWithSavedMetadata(queued.draftSnapshot, latestSaved, removedKeys);
  }, []);

  const restoreDraftIntoComposer = useCallback(
    (input: {
      draft: MailComposerDraft;
      replyContext: QueuedUndoSend['originReplyContext'];
      chainToken: number | null;
      conflict: MailDraftConflict | null;
      errMsg?: string | null | undefined;
      bannerMsg?: string | null | undefined;
    }) => {
      composerSessionIdRef.current += 1;
      const nextSessionId = composerSessionIdRef.current;
      const restored: MailComposerDraft = {
        ...input.draft,
        resetNonce: nextSessionId,
      };
      composerReplyContextRef.current = input.replyContext;
      activeChainTokenRef.current = input.chainToken;
      activeDraftTokenRef.current = null;
      draftEditsRef.current = {
        sessionId: nextSessionId,
        revision: 1,
        savedRevision: 0,
      };
      setComposerDraft(restored);
      latestDraftRef.current = restored;
      setRestoredDraftNonce(nextSessionId);
      setComposerConflict(input.conflict);
      if (input.conflict) {
        setActionError(null);
      } else {
        setActionError(input.errMsg ?? null);
        scheduleDebouncedAutosave(nextSessionId);
      }
      if (input.bannerMsg) {
        setSyncBanner({ state: 'synced', message: input.bannerMsg });
      }
    },
    [scheduleDebouncedAutosave],
  );

  const restoreOrParkFailedSend = useCallback(
    (queued: QueuedUndoSend, errMsg: string, conflict: MailDraftConflict | null) => {
      const recoveredDraft = mergeQueuedDraftWithLatest(queued);
      const subjectText = queued.payload.subject.trim() || t('sendConfirmNoSubject');
      if (
        mountedRef.current &&
        activeOrgSlugRef.current === queued.orgSlug &&
        !latestDraftRef.current &&
        activeMailboxIdRef.current === queued.originMailboxId
      ) {
        setSyncBanner(undefined);
        restoreDraftIntoComposer({
          draft: recoveredDraft,
          replyContext: queued.originReplyContext,
          chainToken: queued.chainToken,
          conflict,
          errMsg,
        });
        return;
      }

      saveFailedUndoSendForOrg(queued.userId, queued.orgSlug, {
        id: queued.recordId,
        mailboxId: queued.originMailboxId,
        subject: subjectText,
        errorMessage: errMsg,
        meta: {
          draft: recoveredDraft,
          replyContext: queued.originReplyContext,
          chainToken: queued.chainToken,
          conflict,
        },
      });
      if (!mountedRef.current || activeOrgSlugRef.current !== queued.orgSlug) {
        toast(t('undoSendFailedBanner', { subject: subjectText, reason: errMsg }), 'error');
        return;
      }
      setSyncBanner(undefined);
      setActionError(errMsg);
    },
    [mergeQueuedDraftWithLatest, restoreDraftIntoComposer, t],
  );

  const persistQueuedDraftSnapshot = useCallback(
    async (queued: QueuedUndoSend, applySignature: boolean) => {
      const effectiveDraft = mergeQueuedDraftWithLatest(queued);
      const bodyText = applySignature
        ? appendSignatureToBody(
            queued.payload.bodyText,
            queued.payload.signatureId,
            queued.signaturesSnapshot,
          )
        : queued.payload.bodyText;
      const resolvedThreadId = resolveDraftSaveThreadId(
        effectiveDraft,
        queued.originReplyContext?.threadId,
        queued.originActiveThreadId,
      );
      const { inReplyTo, referencesIds } = resolveReplyThreadingHeaders({
        mode: queued.payload.mode,
        draftId: effectiveDraft.draftId,
        replyToMessageId: queued.payload.replyToMessageId,
        resolvedThreadId,
        capturedReply: queued.originReplyContext,
        loadedThreadDetail: queued.originThreadDetail,
      });
      const attachmentsPayload = effectiveDraft.attachments
        .filter((a): a is typeof a & { sha256: string; storageKey: string } => Boolean(a.sha256 && a.storageKey))
        .map((a) => ({
          filename: a.filename,
          contentType: a.contentType,
          sizeBytes: a.sizeBytes,
          sha256: a.sha256,
          storageKey: a.storageKey,
          isInline: false,
          contentId: null,
        }));
      const api = clientForOrg(queued.orgSlug);
      const saved = await api.mail.draftSave({
        mailboxId: queued.originMailboxId,
        ...(effectiveDraft.draftId ? { messageId: effectiveDraft.draftId } : {}),
        ...(resolvedThreadId ? { threadId: resolvedThreadId } : {}),
        toAddresses: queued.payload.to.map((email) => ({ email })),
        ccAddresses: queued.payload.cc.map((email) => ({ email })),
        bccAddresses: queued.payload.bcc.map((email) => ({ email })),
        subject: queued.payload.subject,
        bodyText,
        ...(inReplyTo ? { inReplyTo } : {}),
        ...(referencesIds ? { referencesIds } : {}),
        draftVisibility: effectiveDraft.visibility,
        ...(effectiveDraft.draftId ? { expectedDraftVersion: effectiveDraft.draftVersion } : {}),
        ...(effectiveDraft.draftId || attachmentsPayload.length > 0
          ? { attachments: attachmentsPayload }
          : {}),
      });
      const savedEntry = {
        draftId: saved.message.id,
        threadId: saved.threadId,
        draftVersion: saved.draftVersion,
        draftContentHash: saved.draftContentHash,
        confirmedVisibility: saved.draftVisibility,
        attachments: effectiveDraft.attachments,
      };
      recordSessionDraftState(queued.sessionId, savedEntry);
      if (queued.chainToken !== null) {
        draftStateByTokenRef.current.set(queued.chainToken, savedEntry);
      }
      // If Undo restored this same logical draft while pre-save was in flight,
      // push the server draftId/version into the open composer so the next autosave updates in place.
      if (
        mountedRef.current &&
        queued.chainToken !== null &&
        activeChainTokenRef.current === queued.chainToken &&
        latestDraftRef.current &&
        (!latestDraftRef.current.draftId || latestDraftRef.current.draftId === savedEntry.draftId)
      ) {
        const removedKeys = removedAttachmentsByTokenRef.current.get(queued.chainToken);
        const synced = mergeDraftWithSavedMetadata(latestDraftRef.current, savedEntry, removedKeys);
        latestDraftRef.current = synced;
        setComposerDraft((prev) =>
          prev ? mergeDraftWithSavedMetadata(prev, savedEntry, removedKeys) : prev,
        );
      }
      return saved;
    },
    [mergeQueuedDraftWithLatest, recordSessionDraftState],
  );

  const executeQueuedSend = useCallback(
    async (queued: QueuedUndoSend) => {
      const trackedDraftIds = new Set<string>();
      const initialDraftId = mergeQueuedDraftWithLatest(queued).draftId;
      if (initialDraftId) {
        trackedDraftIds.add(initialDraftId);
        inFlightSendDraftIdsRef.current.add(initialDraftId);
      }
      inFlightSendSessionsRef.current.add(queued.sessionId);
      sendInFlightRef.current = true;
      try {
        await draftOpQueueRef.current.catch(() => undefined);
        const sessionFailure = hasSessionUploadFailureSince(
          uploadFailuresBySessionRef.current,
          queued.sessionId,
          queued.uploadFailuresBefore,
        );
        if (sessionFailure.failed) {
          restoreOrParkFailedSend(
            queued,
            sessionFailure.lastError || t('attachmentsUploadError'),
            null,
          );
          return;
        }
        const saved = await persistQueuedDraftSnapshot(queued, true);
        trackedDraftIds.add(saved.message.id);
        inFlightSendDraftIdsRef.current.add(saved.message.id);
        const api = clientForOrg(queued.orgSlug);
        await api.mail.messageSend({
          messageId: saved.message.id,
          expectedDraftVersion: saved.draftVersion,
          expectedContentHash: saved.draftContentHash,
        });
        if (mountedRef.current && activeOrgSlugRef.current === queued.orgSlug) {
          setActionError(null);
          setSyncBanner({ state: 'synced', message: t('sendQueuedAnnouncement') });
          invalidateMailQueries();
          setTimeout(() => invalidateMailQueries(), 1200);
        } else {
          toast(t('sendQueuedAnnouncement'), 'success');
        }
      } catch (err) {
        const msg = errorMessage(err) || t('sendFailedAnnouncement');
        const conflict = extractDraftConflict(err, msg);
        restoreOrParkFailedSend(queued, msg, conflict);
      } finally {
        for (const id of trackedDraftIds) {
          inFlightSendDraftIdsRef.current.delete(id);
        }
        inFlightSendSessionsRef.current.delete(queued.sessionId);
        if (activeSendOriginSessionRef.current === queued.sessionId) {
          activeSendOriginSessionRef.current = null;
        }
        sendInFlightRef.current = inFlightSendSessionsRef.current.size > 0;
      }
    },
    [invalidateMailQueries, mergeQueuedDraftWithLatest, persistQueuedDraftSnapshot, restoreOrParkFailedSend, t],
  );

  const scheduleUndoSend = useCallback(
    (pending: { payload: MailComposerSendPayload; sessionId: number; uploadFailuresBefore: number }) => {
      if (!activeMailboxId) return;
      const pendingUploadFailure = hasSessionUploadFailureSince(
        uploadFailuresBySessionRef.current,
        pending.sessionId,
        pending.uploadFailuresBefore,
      );
      const livePendingError = formatSessionAttachmentFailureSummary(
        attachmentErrorStashRef.current.active,
        pending.sessionId,
        t('attachmentsDismissToSendHint'),
      );
      if (pendingUploadFailure.failed || livePendingError) {
        setPendingSend(null);
        setAttachmentError(
          livePendingError || pendingUploadFailure.lastError || t('attachmentsUploadError'),
        );
        return;
      }
      // Flush any earlier queued email before replacing the controller so nothing is ever dropped.
      undoSendControllerRef.current?.flush();
      if (autosaveTimerRef.current) {
        clearTimeout(autosaveTimerRef.current);
        autosaveTimerRef.current = null;
      }
      pendingAutosaveSessionAfterUploadRef.current = null;

      const currentDraft = latestDraftRef.current ?? composerDraft;
      const draftSnapshot: MailComposerDraft = currentDraft
        ? {
            ...currentDraft,
            to: [...pending.payload.to],
            cc: [...pending.payload.cc],
            bcc: [...pending.payload.bcc],
            subject: pending.payload.subject,
            bodyText: pending.payload.bodyText,
            attachments: [...currentDraft.attachments],
            signatureId: pending.payload.signatureId,
          }
        : {
            draftId: pending.payload.draftId ?? null,
            threadId: activeThreadId,
            mode: pending.payload.mode,
            replyToMessageId: pending.payload.replyToMessageId ?? null,
            to: [...pending.payload.to],
            cc: [...pending.payload.cc],
            bcc: [...pending.payload.bcc],
            subject: pending.payload.subject,
            bodyText: pending.payload.bodyText,
            attachments: [...pending.payload.attachments],
            signatureId: pending.payload.signatureId,
            draftVersion: pending.payload.expectedDraftVersion,
            draftContentHash: pending.payload.expectedContentHash,
            visibility: 'author_only',
          };

      const chainToken =
        activeChainTokenRef.current ??
        (() => {
          const allocated = nextParkedSaveTokenRef.current;
          nextParkedSaveTokenRef.current += 1;
          return allocated;
        })();
      const queued: QueuedUndoSend = {
        recordId: allocateUndoSendRecordId(),
        userId: currentUserIdRef.current,
        orgSlug: slug,
        payload: pending.payload,
        draftSnapshot,
        originMailboxId: activeMailboxId,
        originReplyContext: composerReplyContextRef.current,
        originActiveThreadId: activeThreadId,
        originThreadDetail: threadDetailQuery.data
          ? {
              thread: {
                id: threadDetailQuery.data.thread.id,
                mailboxId: threadDetailQuery.data.thread.mailboxId,
              },
              messages: threadDetailQuery.data.messages,
            }
          : undefined,
        sessionId: pending.sessionId,
        chainToken,
        uploadFailuresBefore: pending.uploadFailuresBefore,
        signaturesSnapshot: signatures,
      };

      // Close composer cleanly and advance the session id while Undo Send holds the snapshot,
      // so stale AI replies or edits from the old session cannot hijack the closed composer.
      setPendingSend(null);
      composerSessionIdRef.current += 1;
      activeDraftTokenRef.current = null;
      activeChainTokenRef.current = null;
      activeSendOriginSessionRef.current = null;
      parkedDraftsRef.current.delete(activeMailboxId);
      setComposerDraft(null);
      latestDraftRef.current = null;
      setComposerConflict(null);
      applyAttachmentErrorStash({ type: 'clearActive' });
      setActionError(null);

      // Persist an unsigned copy into the server Drafts queue before the countdown begins
      // so leaving the page early never leaves edits solely in memory.
      const prevQueue = draftOpQueueRef.current;
      let releasePreSave: () => void = () => undefined;
      draftOpQueueRef.current = new Promise<void>((resolve) => {
        releasePreSave = resolve;
      });
      void prevQueue
        .catch(() => undefined)
        .then(() => persistQueuedDraftSnapshot(queued, false))
        .catch((err) => {
          if (mountedRef.current && activeOrgSlugRef.current === queued.orgSlug) {
            setActionError(errorMessage(err) || t('sendFailedAnnouncement'));
          }
        })
        .finally(() => releasePreSave());

      const controller = createUndoSendController<QueuedUndoSend>({
        payload: queued,
        delayMs: MAIL_UNDO_SEND_DELAY_MS,
        onFlush: (entry) => {
          if (undoSendControllerRef.current === controller) {
            undoSendControllerRef.current = null;
          }
          if (mountedRef.current) setUndoSendUi(null);
          void executeQueuedSend(entry);
        },
        onCancel: (entry) => {
          if (undoSendControllerRef.current === controller) {
            undoSendControllerRef.current = null;
          }
          if (!mountedRef.current) return;
          setUndoSendUi(null);
          const mergedDraft = mergeQueuedDraftWithLatest(entry);
          if (activeMailboxIdRef.current !== entry.originMailboxId || latestDraftRef.current) {
            saveFailedUndoSendForOrg(entry.userId, entry.orgSlug, {
              id: entry.recordId,
              mailboxId: entry.originMailboxId,
              subject: entry.payload.subject.trim() || t('sendConfirmNoSubject'),
              errorMessage: t('undoSendCancelled'),
              cancelled: true,
              meta: {
                draft: mergedDraft,
                replyContext: entry.originReplyContext,
                chainToken: entry.chainToken,
                conflict: null,
              },
            });
            setSyncBanner({ state: 'synced', message: t('undoSendCancelled') });
            return;
          }
          restoreDraftIntoComposer({
            draft: mergedDraft,
            replyContext: entry.originReplyContext,
            chainToken: entry.chainToken,
            conflict: null,
            bannerMsg: t('undoSendCancelled'),
          });
        },
      });
      undoSendControllerRef.current = controller;
      const initialSeconds = controller.remainingSeconds();
      setUndoSendUi({
        id: controller.entry.id,
        secondsLeft: initialSeconds,
        subject: pending.payload.subject.trim() || t('sendConfirmNoSubject'),
      });
      setSyncBanner({
        state: 'synced',
        message: t('undoSendCountdown', { seconds: initialSeconds }),
      });
    },
    [
      activeMailboxId,
      activeThreadId,
      composerDraft,
      executeQueuedSend,
      mergeQueuedDraftWithLatest,
      persistQueuedDraftSnapshot,
      restoreDraftIntoComposer,
      signatures,
      slug,
      t,
      threadDetailQuery.data,
    ],
  );

  // Keep failedUndoSends synchronized with the user+org scoped in-memory store across route unmounts and org switches.
  useEffect(() => {
    setFailedUndoSends(getFailedUndoSendsForOrg(currentUserId, slug));
    return subscribeFailedUndoSends(() => {
      setFailedUndoSends(getFailedUndoSendsForOrg(currentUserId, slug));
    });
  }, [currentUserId, slug]);

  // Tick visible Undo Send countdown every 250ms while active.
  useEffect(() => {
    if (!undoSendUi) return;
    const interval = setInterval(() => {
      const controller = undoSendControllerRef.current;
      if (!controller || controller.status() !== 'pending') {
        setUndoSendUi(null);
        return;
      }
      const next = controller.remainingSeconds();
      setUndoSendUi((prev) =>
        prev && prev.id === controller.entry.id && prev.secondsLeft !== next
          ? { ...prev, secondsLeft: next }
          : prev,
      );
    }, 250);
    return () => clearInterval(interval);
  }, [undoSendUi?.id]);

  // Warn on tab close/reload while an email is waiting in Undo Send; flush on SPA unmount so nothing is dropped.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (
        undoSendControllerRef.current?.status() === 'pending' ||
        inFlightSendSessionsRef.current.size > 0 ||
        // Text typed during an upload is saved after it.
        activeAttachmentUploadsRef.current > 0
      ) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
    };
  }, []);

  useEffect(() => {
    return () => {
      undoSendControllerRef.current?.dispose();
      undoSendControllerRef.current = null;
    };
  }, []);

  const revokeActivePreviewBlobUrl = useCallback(() => {
    const activeUrl = previewBlobUrlRef.current;
    if (activeUrl) {
      previewBlobUrlRef.current = null;
      URL.revokeObjectURL(activeUrl);
    }
  }, []);

  useEffect(() => {
    return () => {
      previewRequestIdRef.current += 1;
      revokeActivePreviewBlobUrl();
    };
  }, [revokeActivePreviewBlobUrl]);

  const handleCloseAttachmentPreview = useCallback(() => {
    previewRequestIdRef.current += 1;
    revokeActivePreviewBlobUrl();
    setPreviewState(null);
  }, [revokeActivePreviewBlobUrl]);

  const handleDownloadAttachment = useCallback(
    async (
      attachment: Pick<MailAttachmentView, 'id' | 'filename'> | MailAttachmentFinderItem,
      options?: { forcedFromPreview?: boolean | undefined },
    ) => {
      setDownloadingAttachmentId(attachment.id);
      setActionError(null);
      try {
        const res = await client.mail.attachmentDownload({ attachmentId: attachment.id });
        triggerBase64Download(res.filename, res.contentType, res.contentBase64);
        const safeName = sanitizeAttachmentFilename(res.filename);
        setSyncBanner({
          state: 'synced',
          message: options?.forcedFromPreview
            ? t('previewForcedDownload', { filename: safeName })
            : t('attachmentsDownloaded', { filename: safeName }),
        });
      } catch (err) {
        setActionError(errorMessage(err) || t('attachmentsDownloadError'));
      } finally {
        setDownloadingAttachmentId(null);
      }
    },
    [t],
  );

  const handlePreviewAttachment = useCallback(
    async (attachment: MailAttachmentPreviewItem) => {
      const initialKind = classifyAttachmentPreview(attachment.contentType, attachment.filename);
      if (initialKind === 'download_only') {
        void handleDownloadAttachment(attachment, { forcedFromPreview: true });
        return;
      }
      const reqId = previewRequestIdRef.current + 1;
      previewRequestIdRef.current = reqId;
      revokeActivePreviewBlobUrl();
      setPreviewState({
        attachment,
        previewKind: initialKind,
        blobUrl: null,
        pdfBytes: null,
        loading: true,
        error: null,
      });
      try {
        const res = await client.mail.attachmentDownload({ attachmentId: attachment.id });
        if (previewRequestIdRef.current !== reqId) return;
        const serverKind = classifyAttachmentPreview(res.contentType, res.filename);
        const bytes = base64ToBytes(res.contentBase64);
        const verifiedMime =
          serverKind === 'download_only' ? null : verifyAttachmentMagicBytes(serverKind, bytes);
        if (serverKind === 'download_only' || !verifiedMime) {
          // Force download only when server MIME or magic bytes are not a safe PDF/raster image.
          setPreviewState(null);
          triggerBytesDownload(res.filename, 'application/octet-stream', bytes);
          setSyncBanner({
            state: 'synced',
            message: t('previewForcedDownload', {
              filename: sanitizeAttachmentFilename(res.filename),
            }),
          });
          return;
        }
        const blobUrl =
          serverKind === 'image' ? URL.createObjectURL(new Blob([bytes], { type: verifiedMime })) : null;
        if (blobUrl) previewBlobUrlRef.current = blobUrl;
        setPreviewState({
          attachment: {
            id: attachment.id,
            filename: res.filename,
            contentType: verifiedMime,
            sizeBytes: bytes.byteLength,
          },
          previewKind: serverKind,
          blobUrl,
          pdfBytes: serverKind === 'pdf' ? bytes : null,
          loading: false,
          error: null,
        });
      } catch (err) {
        if (previewRequestIdRef.current !== reqId) return;
        setPreviewState({
          attachment,
          previewKind: initialKind,
          blobUrl: null,
          pdfBytes: null,
          loading: false,
          error: errorMessage(err) || t('attachmentsDownloadError'),
        });
      }
    },
    [handleDownloadAttachment, revokeActivePreviewBlobUrl, t],
  );

  threadQueryKeyRef.current = `${activeMailboxId ?? ''}:${activeFolderId ?? ''}:${quickFilter}:${searchScope ?? ''}:${debouncedSearch}`;

  const handleLoadMoreThreads = useCallback(async () => {
    if (!nextCursor || loadingMore || !activeMailboxId) return;
    const requestKey = threadQueryKeyRef.current;
    setLoadingMore(true);
    try {
      const page = await client.mail.threadList({
        ...threadListInput,
        cursor: nextCursor,
      });
      if (threadQueryKeyRef.current !== requestKey) return;
      setExtraThreads((prev) => [...prev, ...page.items]);
      setCursorOverride(page.nextCursor);
    } catch (err) {
      if (threadQueryKeyRef.current !== requestKey) return;
      setActionError(errorMessage(err));
    } finally {
      if (threadQueryKeyRef.current === requestKey) {
        setLoadingMore(false);
      }
    }
  }, [activeMailboxId, loadingMore, nextCursor, threadListInput]);

  const activeCachedSummary = useMemo<MailAiSummaryDetail | null>(() => {
    if (!activeThreadId) return null;
    const entry = aiSummaryByThreadId[activeThreadId];
    if (!entry) return null;
    const currentLastMessageAt = activeThreadDetail?.lastMessageAt ?? null;
    if (
      entry.threadLastMessageAt !== null &&
      currentLastMessageAt !== null &&
      entry.threadLastMessageAt !== currentLastMessageAt
    ) {
      return null;
    }
    const currentServerSummary = activeThreadDetail?.aiSummary ?? null;
    if (
      currentServerSummary !== null &&
      currentServerSummary !== entry.serverAiSummary &&
      currentServerSummary !== entry.detail.summary
    ) {
      return null;
    }
    return entry.detail;
  }, [activeThreadDetail?.aiSummary, activeThreadDetail?.lastMessageAt, activeThreadId, aiSummaryByThreadId]);

  // Shown only while the thread in the address has nothing to display. A thread of another mailbox is never displayed.
  // `isError` alone is reset by each background retry, so a dead link would flicker back to loading.
  const threadUnavailable =
    (threadDetailQuery.data === undefined && threadDetailQuery.errorUpdateCount > 0) ||
    (threadDetailQuery.data !== undefined && threadDetailQuery.data.thread.mailboxId !== activeMailboxId);
  // A reply to the thread the list opened by default keeps that thread when a search changes the list.
  const keepReplyThreadOpen = () => {
    const replyThreadId =
      composerDraft && composerDraft.mode !== 'new' ? (composerDraft.threadId ?? undefined) : undefined;
    if (replyThreadId && !search.thread && !search.view && isWideMailLayout()) {
      updateSearch({ thread: replyThreadId }, { replace: true });
    }
  };

  const pendingThreadState = !search.thread ? undefined : threadUnavailable ? 'unavailable' : 'loading';

  // Starts a composer session from a stored message, keeping the reply headers it was written with.
  const openMessageInComposer = (
    source: ContractMailMessageView,
    toDraft: (resetNonce: number) => MailComposerDraft,
  ) => {
    flushPendingUndoSend();
    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
    pendingAutosaveSessionAfterUploadRef.current = null;
    const outgoingSessionId = composerSessionIdRef.current;
    const outgoingDraftId =
      draftStateBySessionRef.current.get(outgoingSessionId)?.draftId ??
      latestDraftRef.current?.draftId ??
      null;
    const outgoingChainToken = activeChainTokenRef.current;
    const hasOutgoingFirstSave =
      !outgoingDraftId &&
      (inFlightFirstSaveBySessionRef.current.has(outgoingSessionId) ||
        activeDraftTokenRef.current !== null);
    const nextSessionId = outgoingSessionId + 1;
    composerSessionIdRef.current = nextSessionId;
    const next = toDraft(nextSessionId);
    applyAttachmentErrorStash({
      type: 'park',
      outgoingSessionId,
      draftId: outgoingDraftId,
      mailboxId: activeMailboxId,
      chainToken: outgoingChainToken,
      clearIfEmpty: Boolean(outgoingDraftId),
      allowMailboxFallback: hasOutgoingFirstSave,
    });
    composerReplyContextRef.current =
      next.mode === 'new'
        ? null
        : {
            threadId: source.threadId,
            inReplyTo: source.inReplyTo ?? undefined,
            referencesIds: source.referencesIds.length > 0 ? source.referencesIds : undefined,
          };
    setComposerConflict(null);
    activeDraftTokenRef.current = null;
    activeChainTokenRef.current = null;
    activeSendOriginSessionRef.current = null;
    if (activeMailboxId) parkedDraftsRef.current.delete(activeMailboxId);
    applyAttachmentErrorStash({
      type: 'restore',
      nextSessionId,
      draftId: next.draftId,
      mailboxId: activeMailboxId,
      allowMailboxFallback: false,
    });
    setComposerDraft(next);
    latestDraftRef.current = next;
  };

  const openSettings = (tab: MailSettingsTab, reconnectId?: string) => {
    setSettingsTab(tab);
    setSettingsReconnectId(reconnectId);
    setSettingsOpen(true);
  };

  if (mailboxesQuery.isPending && rawMailboxes.length === 0) {
    return (
      <div className="relative flex h-[calc(100dvh-var(--shell-topbar-h))] flex-col overflow-y-auto bg-background p-6 md:h-auto md:min-h-0 md:flex-1 group-data-[vy-dock-floating=true]/main:pb-20 group-data-[vy-dock-floating=true]/main:scroll-pb-20">
        <ScreenTitle name={t('pageTitle')} />
        <PageSkeleton />
      </div>
    );
  }

  return (
    <div
      className="relative flex h-[calc(100dvh-var(--shell-topbar-h))] min-h-0 w-full flex-col overflow-hidden bg-background text-foreground md:h-auto md:flex-1"
      data-testid="mail-route-shell"
    >
      <ScreenTitle name={t('pageTitle')} />
      <input
        ref={fileInputRef}
        type="file"
        aria-label={t('attachmentsNav')}
        className="sr-only"
        onChange={handleFileInputChange}
        data-testid="mail-attachment-file-input"
      />

      {failedUndoSends.filter((item) => item.mailboxId === activeMailboxId).map((item) => (
        <Alert
          key={item.id}
          variant={item.cancelled ? 'default' : 'destructive'}
          className="rounded-none border-x-0 border-t-0"
          data-testid={`mail-failed-undo-send-${item.id}`}
        >
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {item.cancelled
                ? `${item.errorMessage} (${item.subject})`
                : t('undoSendFailedBanner', { subject: item.subject, reason: item.errorMessage })}
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={Boolean(composerDraft)}
                className="max-md:min-h-11"
                data-testid={`mail-failed-undo-reopen-${item.id}`}
                onClick={() => {
                  if (latestDraftRef.current) return;
                  deleteFailedUndoSendForOrg(currentUserId, slug, item.id);
                  restoreDraftIntoComposer({
                    draft: item.meta.draft,
                    replyContext: item.meta.replyContext,
                    chainToken: null,
                    conflict: item.meta.conflict,
                    errMsg: item.cancelled ? null : item.errorMessage,
                  });
                }}
              >
                {t('undoSendFailedReopen')}
              </Button>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="max-md:min-h-11"
                data-testid={`mail-failed-undo-dismiss-${item.id}`}
                onClick={() => deleteFailedUndoSendForOrg(currentUserId, slug, item.id)}
              >
                {t('undoSendFailedDismiss')}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ))}

      {actionError && (
        <Alert
          variant="destructive"
          className="rounded-none border-x-0 border-t-0"
          data-testid="mail-route-error-banner"
        >
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{actionError}</span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={t('closeError')}
              className="max-md:min-h-11 max-md:min-w-11"
              onClick={() => setActionError(null)}
            >
              <NavIcon name="close" className="size-3.5" />
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {attachmentError && (
        <Alert
          variant="destructive"
          className="rounded-none border-x-0 border-t-0"
          data-testid="mail-attachment-error-banner"
        >
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{attachmentError}</span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              aria-label={t('closeError')}
              className="max-md:min-h-11 max-md:min-w-11"
              onClick={() => {
                applyAttachmentErrorStash({ type: 'clearActive' });
              }}
            >
              <NavIcon name="close" className="size-3.5" />
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {activeMailbox && (
        <MailReconnectNotice
          mailbox={activeMailbox}
          canReconnect={canReconnectMailbox(activeMailbox, canManageShared, canConnect)}
          onReconnect={() => openSettings('mailboxes', activeMailbox.id)}
        />
      )}

      {rawMailboxes.length === 0 ? (
        <section
          aria-label={t('pageTitle')}
          data-testid="mail-empty-onboarding"
          className="flex flex-1 flex-col items-center justify-center overflow-y-auto p-6 group-data-[vy-dock-floating=true]/main:pb-20 group-data-[vy-dock-floating=true]/main:scroll-pb-20"
        >
          <Card className="w-full max-w-lg space-y-5 p-6">
            <div className="space-y-2">
              <div className="inline-flex size-10 items-center justify-center rounded-xl bg-primary/10 text-primary">
                <NavIcon name="mail" className="size-5" />
              </div>
              <h1 className="text-xl font-semibold text-foreground">{t('emptyTitle')}</h1>
              <p className="text-sm leading-relaxed text-muted-foreground">
                {t('emptyDescription')}
              </p>
            </div>

            {!canConnect ? (
              <p className="text-sm text-muted-foreground">{t('emptyViewerNote')}</p>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="default"
                  onClick={() => openSettings('connect')}
                  data-testid="mail-empty-connect-btn"
                  className="max-md:min-h-11"
                >
                  <NavIcon name="add" />
                  <span>{t('emptyConnectCta')}</span>
                </Button>
                {providerStatusQuery.data?.sandboxAvailable && (
                  <Button
                    type="button"
                    variant="outline"
                    loading={quickSandboxMutation.isPending}
                    onClick={() => quickSandboxMutation.mutate()}
                    data-testid="mail-empty-sandbox-btn"
                    className="max-md:min-h-11"
                  >
                    <span>{t('emptySandboxCta')}</span>
                  </Button>
                )}
              </div>
            )}

            {railOrgKey && (
              <div className="border-t border-border pt-3">
                <Button
                  type="button"
                  size="sm"
                  variant={isPinned ? 'secondary' : 'ghost'}
                  aria-pressed={isPinned}
                  onClick={handleToggleRailPin}
                  data-testid="mail-empty-pin-rail-btn"
                  className="max-md:min-h-11"
                >
                  <NavIcon name="mail" />
                  <span>{isPinned ? t('unpinFromRail') : t('pinToRail')}</span>
                </Button>
              </div>
            )}
          </Card>
        </section>
      ) : (
        // The first page already holds every contact of a small CRM: search the server only when there are more.
        <MailRecipientSearchProvider
          key={slug}
          enabled={crmEnabled && Boolean(composerDraft) && Boolean(crmContactsQuery.data?.next)}
        >
          <MailWorkspace
            className="min-h-0 flex-1"
            resizeFoldersLabel={tNav('sidebarResize.mail')}
            attachmentSlot={
              uploadingAttachmentCount > 0 ? (
                <p role="status" className="text-xs text-muted-foreground" data-testid="mail-composer-uploading">
                  {t('attachmentsUploading')}
                </p>
              ) : undefined
            }
            mailboxes={uiMailboxes}
            selectedMailboxId={activeMailboxId}
            folders={uiFolders}
            selectedFolderId={activeFolderId}
            threads={uiThreads}
            selectedThreadId={activeThreadId}
            addressThreadId={search.thread ?? null}
            pendingThreadState={pendingThreadState}
            onCloseThread={closeOpened}
            activeThreadDetail={activeThreadDetail}
            forwardLanguage={aiLanguage}
            aiEnabled={aiEnabled}
            aiSummaryDetail={activeCachedSummary}
            aiSummaryLoading={
              aiSummarizeMutation.isPending && aiSummarizeMutation.variables?.threadId === activeThreadId
            }
            aiDraftLoading={
              aiDraftReplyMutation.isPending &&
              aiDraftReplyMutation.variables?.threadId === (composerDraft?.threadId ?? activeThreadId)
            }
            aiSummarizeLabel={t('aiSummarizeBtn')}
            aiSummarizeRefreshLabel={t('aiSummarizeRefreshBtn')}
            aiDraftLabel={t('aiDraftReplyBtn')}
            sendingFinanceAttachmentId={sendingFinanceAttachmentId}
            syncStatus={syncBanner}
            signatures={signatures}
            contactSuggestions={contactSuggestions}
            composerDraft={composerDraft}
            currentUserId={currentUserId}
            restoredDraftNonce={restoredDraftNonce}
            composerConflict={composerConflict}
            composerSending={sendMessageMutation.isPending}
            composerSaving={saveDraftMutation.isPending}
            threadLinksSlot={
              activeThreadId && (threadLinksQuery.data?.length ?? 0) > 0 ? (
                <MailThreadLinksStrip
                  slug={slug}
                  links={threadLinksQuery.data ?? []}
                  messengerEnabled={messengerEnabled}
                  crmEnabled={crmEnabled}
                  financeEnabled={financeEnabled}
                />
              ) : undefined
            }
            onRequestAiSummary={
              aiEnabled && activeThreadId
                ? (threadId) =>
                    aiSummarizeMutation.mutate({
                      threadId,
                      threadLastMessageAt: activeThreadDetail?.lastMessageAt ?? null,
                      serverAiSummary: activeThreadDetail?.aiSummary ?? null,
                    })
                : undefined
            }
            onRequestAiDraft={
              aiEnabled &&
              (composerDraft?.threadId ?? activeThreadId) &&
              composerDraft?.mode !== 'new' &&
              composerDraft?.mode !== 'forward'
                ? () => {
                    const targetThreadId = composerDraft?.threadId ?? activeThreadId;
                    if (!targetThreadId) return;
                    const snapshot = latestDraftRef.current;
                    const hasUserContent = Boolean(
                      snapshot &&
                        (snapshot.bodyText.trim().length > 0 ||
                          snapshot.attachments.length > 0 ||
                          snapshot.bcc.length > 0),
                    );
                    if (snapshot && hasUserContent && !composerConflict && !savePendingRef.current) {
                      if (autosaveTimerRef.current) {
                        clearTimeout(autosaveTimerRef.current);
                        autosaveTimerRef.current = null;
                      }
                      saveDraftMutation.mutate({ draft: snapshot, sessionId: composerSessionIdRef.current });
                    }
                    aiDraftReplyMutation.mutate({
                      threadId: targetThreadId,
                      replyAll: composerDraft?.mode === 'reply_all',
                      sessionId: composerSessionIdRef.current,
                      draftSnapshot: snapshot
                        ? {
                            to: [...snapshot.to],
                            cc: [...snapshot.cc],
                            bcc: [...snapshot.bcc],
                            subject: snapshot.subject,
                            bodyText: snapshot.bodyText,
                            attachmentIds: snapshot.attachments.map((a) => a.id),
                          }
                        : null,
                    });
                  }
                : undefined
            }
            onForwardToChat={
              crossAppCaps.canForwardToChat
                ? (threadId) => setForwardChatThreadId(threadId)
                : undefined
            }
            onCreateTask={
              crossAppCaps.canCreateTask
                ? (threadId, actionItem?: MailAiActionItem) =>
                    setCreateTaskModal({
                      threadId,
                      title: (actionItem?.title ?? activeThreadDetail?.subject ?? '').trim().slice(0, 300),
                      description: (activeThreadDetail?.snippet ?? '').trim().slice(0, 8000),
                    })
                : undefined
            }
            onLinkCrm={
              crossAppCaps.canLinkCrm
                ? (threadId) => setLinkCrmThreadId(threadId)
                : undefined
            }
            onSendAttachmentToFinance={
              crossAppCaps.canSendToFinance ? handleSendAttachmentToFinance : undefined
            }
            searchQuery={searchInput}
            onSearchChange={(query) => {
              flushComposerDraftEdits();
              setSearchInput(query);
              if (!query.trim()) return;
              keepReplyThreadOpen();
            }}
            searchScope={searchScope}
            onSearchScopeChange={(scope) => {
              flushComposerDraftEdits();
              keepReplyThreadOpen();
              setChosenSearchScope(scope);
            }}
            quickFilter={quickFilter}
            onQuickFilterChange={(filter) => {
              flushComposerDraftEdits();
              const replyThreadId =
                composerDraft && composerDraft.mode !== 'new' ? (composerDraft.threadId ?? undefined) : undefined;
              updateSearch({
                filter: filter === 'all' ? undefined : filter,
                // On a phone the list covers the reply, and an address with a thread would leave the list.
                thread: search.thread ?? (isWideMailLayout() ? replyThreadId : undefined),
              });
            }}
            threadsLoading={Boolean(activeMailboxId) && threadsQuery.isPending}
            hasMoreThreads={Boolean(nextCursor)}
            loadingMoreThreads={loadingMore}
            onLoadMoreThreads={() => void handleLoadMoreThreads()}
            onSyncNow={
              activeMailboxId ? () => syncNowMutation.mutate(activeMailboxId) : undefined
            }
            onConnectMailbox={canConnect ? () => openSettings('connect') : undefined}
            onOpenSettings={() => openSettings('mailboxes')}
            onOpenAttachments={() => {
              flushComposerDraftEdits();
              updateSearch({ view: 'attachments' });
            }}
            attachmentsViewActive={attachmentsViewActive}
            isPinned={isPinned}
            onTogglePin={railOrgKey ? handleToggleRailPin : undefined}
            onSelectMailbox={(mailboxId) => {
              // The composer closes when the mailbox changes (see the layout effect above).
              handleThreadPrefetchCancel();
              if (activeMailboxId && mailboxId !== activeMailboxId) {
                invalidateMailPrefetchMailbox(queryClient, slug, activeMailboxId);
              }
              setChosenSearchScope(null);
              updateSearch({ mailbox: mailboxId, folder: undefined, thread: undefined, view: undefined });
            }}
            onSelectFolder={(folderId) => {
              flushComposerDraftEdits();
              handleThreadPrefetchCancel();
              if (searchInput.trim()) setChosenSearchScope('folder');
              updateSearch({ folder: folderId, thread: undefined, view: undefined });
            }}
            onSelectThread={(threadId) => {
              flushComposerDraftEdits();
              handleThreadPrefetchCancel(threadId);
              releaseHeldUnread([threadId]);
              keepOpenedThread(mergedContractThreads.find((item) => item.id === threadId));
              // With all panes visible, the first thread is already open before it is in the address.
              updateSearch(
                { thread: threadId, view: undefined },
                { replace: threadId === activeThreadId && isWideMailLayout() },
              );
            }}
            onThreadPrefetchStart={handleThreadPrefetchStart}
            onThreadPrefetchCancel={handleThreadPrefetchCancel}
            onToggleStar={(threadId, nextFlagged) => {
              toggleStarMutation.mutate({ threadId, flagged: nextFlagged });
            }}
            onToggleImportant={(threadId, nextImportant) => {
              toggleImportantMutation.mutate({ threadId, important: nextImportant });
            }}
            onMarkThreadsRead={(threadIds) => {
              releaseHeldUnread(threadIds);
              markReadMutation.mutate(threadIds);
            }}
            onMarkThreadsUnread={(threadIds) => {
              markUnreadMutation.mutate(threadIds);
            }}
            onRestoreThreads={(threadIds) => {
              flushComposerDraftEdits();
              moveThreadsMutation.mutate({ threadIds, targetFolderKind: 'inbox' });
            }}
            onSpamThreads={(threadIds) => {
              flushComposerDraftEdits();
              moveThreadsMutation.mutate({ threadIds, targetFolderKind: 'spam' });
            }}
            onArchiveThreads={(threadIds) => {
              flushComposerDraftEdits();
              moveThreadsMutation.mutate({ threadIds, targetFolderKind: 'archive' });
            }}
            onTrashThreads={(threadIds) => {
              flushComposerDraftEdits();
              moveThreadsMutation.mutate({ threadIds, targetFolderKind: 'trash' });
            }}
            onComposerDraftChange={(draft) => {
              if (draft) flushPendingUndoSend();
              if (autosaveTimerRef.current) {
                clearTimeout(autosaveTimerRef.current);
                autosaveTimerRef.current = null;
              }
              pendingAutosaveSessionAfterUploadRef.current = null;
              const outgoingSessionId = composerSessionIdRef.current;
              const outgoingDraftId =
                draftStateBySessionRef.current.get(outgoingSessionId)?.draftId ??
                latestDraftRef.current?.draftId ??
                null;
              const outgoingChainToken = activeChainTokenRef.current;
              const hasOutgoingFirstSave =
                !outgoingDraftId &&
                (inFlightFirstSaveBySessionRef.current.has(outgoingSessionId) ||
                  activeDraftTokenRef.current !== null);
              composerSessionIdRef.current += 1;
              applyAttachmentErrorStash({
                type: 'park',
                outgoingSessionId,
                draftId: outgoingDraftId,
                mailboxId: activeMailboxId,
                chainToken: outgoingChainToken,
                clearIfEmpty: Boolean(outgoingDraftId),
                allowMailboxFallback: hasOutgoingFirstSave,
              });
              const nextDraft = draft
                ? {
                    ...draft,
                    threadId: draft.threadId ?? (draft.mode !== 'new' ? activeThreadId : null),
                    resetNonce: composerSessionIdRef.current,
                  }
                : null;
              if (!nextDraft || nextDraft.mode === 'new') {
                composerReplyContextRef.current = null;
              } else {
                const replyThreadId = nextDraft.threadId ?? activeThreadId;
                const { inReplyTo, referencesIds } = resolveReplyThreadingHeaders({
                  mode: nextDraft.mode,
                  draftId: nextDraft.draftId,
                  replyToMessageId: nextDraft.replyToMessageId,
                  resolvedThreadId: replyThreadId,
                  capturedReply: null,
                  loadedThreadDetail: threadDetailQuery.data,
                });
                composerReplyContextRef.current = {
                  threadId: replyThreadId,
                  inReplyTo,
                  referencesIds,
                };
              }
              setComposerDraft(nextDraft);
              latestDraftRef.current = nextDraft;
              activeDraftTokenRef.current = null;
              activeChainTokenRef.current = null;
              activeSendOriginSessionRef.current = null;
              if (activeMailboxId) parkedDraftsRef.current.delete(activeMailboxId);
              setComposerConflict(null);
            }}
            onEditDraft={(messageId) => {
              if (inFlightSendDraftIdsRef.current.has(messageId)) return;
              const pendingCtrl = undoSendControllerRef.current;
              if (
                pendingCtrl &&
                pendingCtrl.status() === 'pending' &&
                mergeQueuedDraftWithLatest(pendingCtrl.entry.payload).draftId === messageId
              ) {
                pendingCtrl.cancel();
                return;
              }
              const serverDraft = threadDetailQuery.data?.messages.find(
                (m) => m.id === messageId && m.status === 'draft',
              );
              if (!serverDraft) return;
              openMessageInComposer(serverDraft, (resetNonce) =>
                mapServerDraftToComposer(
                  serverDraft,
                  resolveServerDraftMode(serverDraft),
                  serverDraft.tainted ? null : (signatures[0]?.id ?? null),
                  resetNonce,
                ),
              );
            }}
            onDiscardDraft={(messageId) => {
              if (inFlightSendDraftIdsRef.current.has(messageId)) return;
              const saved = threadDetailQuery.data?.messages.find((m) => m.id === messageId && m.status === 'draft');
              if (!saved) return;
              const pendingCtrl = undoSendControllerRef.current;
              if (pendingCtrl && pendingCtrl.status() === 'pending') {
                const pendingMerged = mergeQueuedDraftWithLatest(pendingCtrl.entry.payload);
                if (pendingMerged.draftId === messageId) {
                  pendingCtrl.cancel();
                  if (latestDraftRef.current?.draftId === messageId) {
                    setPendingDiscard({ kind: 'composer', sessionId: composerSessionIdRef.current });
                    return;
                  }
                  setPendingDiscard({
                    kind: 'saved',
                    messageId,
                    draftVersion: Math.max(saved.draftVersion, pendingMerged.draftVersion),
                  });
                  return;
                }
              }
              setPendingDiscard({ kind: 'saved', messageId, draftVersion: saved.draftVersion });
            }}
            onDiscardComposer={() =>
              setPendingDiscard({ kind: 'composer', sessionId: composerSessionIdRef.current })
            }
            onReopenFailed={(messageId) => {
              if (!threadDetailQuery.data || threadDetailQuery.data.thread.mailboxId !== activeMailboxId) {
                return;
              }
              const failed = threadDetailQuery.data.messages.find(
                (m) => m.id === messageId && m.status === 'failed',
              );
              // An open composer is never replaced: the button is off while one is open.
              if (!failed || latestDraftRef.current) return;
              openMessageInComposer(failed, (resetNonce) => mapFailedMessageToComposer(failed, resetNonce));
            }}
            onComposerFieldChange={handleComposerFieldChange}
            onSaveDraft={(draft) => {
              if (autosaveTimerRef.current) {
                clearTimeout(autosaveTimerRef.current);
                autosaveTimerRef.current = null;
              }
              const merged = mergeComposerFieldChange(latestDraftRef.current, draft);
              latestDraftRef.current = merged;
              draftEditsRef.current = recordDraftEdit(draftEditsRef.current, composerSessionIdRef.current);
              saveDraftMutation.mutate({
                draft: merged,
                sessionId: composerSessionIdRef.current,
                explicit: true,
              });
            }}
            onReloadDraft={() => void handleReloadDraft()}
            onOverwriteDraft={(draft) => {
              if (autosaveTimerRef.current) {
                clearTimeout(autosaveTimerRef.current);
                autosaveTimerRef.current = null;
              }
              const merged = mergeComposerFieldChange(latestDraftRef.current, draft);
              latestDraftRef.current = merged;
              saveDraftMutation.mutate({
                draft: merged,
                sessionId: composerSessionIdRef.current,
                ignoreExpectedVersion: true,
                explicit: true,
              });
            }}
            onAttachFiles={() => fileInputRef.current?.click()}
            onDropFiles={(files) => {
              void uploadAttachmentFiles(files);
            }}
            onRemoveAttachment={(attachmentId) => {
              const base = latestDraftRef.current ?? composerDraft;
              if (!base) return;
              const removed = base.attachments.find((item) => item.id === attachmentId);
              if (removed) {
                if (activeChainTokenRef.current === null) {
                  activeChainTokenRef.current = nextParkedSaveTokenRef.current;
                  nextParkedSaveTokenRef.current += 1;
                }
                const token = activeChainTokenRef.current;
                const set = removedAttachmentsByTokenRef.current.get(token) ?? new Set<string>();
                set.add(removed.id);
                if (removed.sha256 && removed.storageKey) {
                  set.add(`${removed.sha256}:${removed.storageKey}`);
                }
                removedAttachmentsByTokenRef.current.set(token, set);
                if (removedAttachmentsByTokenRef.current.size > 8) {
                  const oldestKey = removedAttachmentsByTokenRef.current.keys().next().value;
                  if (oldestKey !== undefined) removedAttachmentsByTokenRef.current.delete(oldestKey);
                }
              }
              const next: MailComposerDraft = {
                ...base,
                attachments: base.attachments.filter((item) => item.id !== attachmentId),
              };
              latestDraftRef.current = next;
              draftEditsRef.current = recordDraftEdit(draftEditsRef.current, composerSessionIdRef.current);
              setComposerDraft(next);
              if (next.draftId && !composerConflict) {
                if (autosaveTimerRef.current) {
                  clearTimeout(autosaveTimerRef.current);
                  autosaveTimerRef.current = null;
                }
                saveDraftMutation.mutate({ draft: next, sessionId: composerSessionIdRef.current });
              }
            }}
            onSendEmail={(payload) => {
              const pendingError = formatSessionAttachmentFailureSummary(
                attachmentErrorStashRef.current.active,
                composerSessionIdRef.current,
                t('attachmentsDismissToSendHint'),
              );
              if (pendingError) {
                setAttachmentError(pendingError);
                return;
              }
              if (autosaveTimerRef.current) {
                clearTimeout(autosaveTimerRef.current);
                autosaveTimerRef.current = null;
              }
              pendingAutosaveSessionAfterUploadRef.current = null;
              setPendingSend({
                payload,
                sessionId: composerSessionIdRef.current,
                uploadFailuresBefore:
                  uploadFailuresBySessionRef.current.get(composerSessionIdRef.current)?.count ?? 0,
              });
            }}
            onResendAmbiguous={(messageId, sendAttempt) => {
              resendAmbiguousMutation.mutate({ messageId, expectedSendAttempt: sendAttempt });
            }}
            onAllowRemoteImagesChange={(messageId, allow) => {
              setRemoteImagesMap((prev) => ({ ...prev, [messageId]: allow }));
              if (allow) {
                const imgKey = `${messageId}:1`;
                activePreviewKeysRef.current.add(imgKey);
                pruneExpiredPreviewKey(imgKey);
                void mintPreviewTicket(messageId, true);
              }
            }}
            onMessageExpand={(messageId) => {
              const msg = threadDetailQuery.data?.messages.find((m) => m.id === messageId);
              if (!msg?.hasSanitizedHtml) return;
              pruneExpiredPreviewKey(`${messageId}:0`);
              void mintPreviewTicket(messageId, false);
              if (remoteImagesMap[messageId]) {
                pruneExpiredPreviewKey(`${messageId}:1`);
                void mintPreviewTicket(messageId, true);
              }
            }}
            onExportEml={(thread) => {
              const filename = buildEmlFilename(thread.subject, thread.id);
              downloadEmlFile(filename, buildThreadEml(thread));
              const hasAttachments = thread.messages.some((msg) =>
                msg.attachments.some((att) => !att.isInline),
              );
              toast(
                t(hasAttachments ? 'exportEmlDoneWithAttachments' : 'exportEmlDone', { filename }),
                'success',
              );
            }}
            listLabels={{
              fromChip: t('searchFilterFromChip'),
              fromChipAria: t('searchFilterFromChipAria'),
              removeFilterAria: (label) => t('searchFilterRemoveAria', { label }),
              activeFiltersAria: t('searchFilterActiveAria'),
              tokenHasAttachment: t('searchTokenHasAttachment'),
              tokenUnread: t('searchTokenUnread'),
              tokenFlagged: t('searchTokenFlagged'),
              tokenImportant: t('searchTokenImportant'),
              markImportant: t('markImportantAria'),
              tokenFromPrefix: t('searchTokenFromPrefix'),
              searchResultsTitle: t('searchResultsTitle'),
              searchScopeAria: t('searchScopeAria'),
              searchScopeMailbox: t('searchScopeMailbox'),
              searchScopeMailboxNote: t('searchScopeMailboxNote'),
              searchScopeFolderEmpty: t('searchScopeFolderEmpty'),
            }}
            readerLabels={{
              expandAll: t('expandAllMessages'),
              collapseAll: t('collapseAllMessages'),
              messagesCount: (count) => t('threadMessagesCount', { count }),
              printThread: t('printThreadBtn'),
              printThreadAria: t('printThreadAria'),
              exportEml: t('exportEmlBtn'),
              exportEmlAria: t('exportEmlAria'),
              important: t('searchTokenImportant'),
              markImportant: t('markImportantAria'),
            }}
            printLabels={{
              title: t('printDialogTitle'),
              description: t('printDialogDescription'),
              printAction: t('printDialogAction'),
              close: t('printDialogClose'),
              noSubject: t('printDialogNoSubject'),
              emptyBody: t('printDialogEmptyBody'),
              emptyRecipients: t('printDialogEmptyRecipients'),
              safeNote: t('printDialogSafeNote'),
              mailboxLabel: t('printDialogMailboxLabel'),
              messagesCountLabel: t('printDialogMessagesCountLabel'),
              fromLabel: t('printDialogFromLabel'),
              toLabel: t('printDialogToLabel'),
              ccLabel: t('printDialogCcLabel'),
              replyToLabel: t('printDialogReplyToLabel'),
              attachmentsLabel: t('printDialogAttachmentsLabel'),
              invoiceBadge: t('invoiceBadge'),
              draftBadge: t('printDialogDraftBadge'),
              queuedBadge: t('printDialogQueuedBadge'),
              sendingBadge: t('printDialogSendingBadge'),
              failedBadge: t('printDialogFailedBadge'),
              ambiguousBadge: t('printDialogAmbiguousBadge'),
            }}
            composerLabels={{
              formatToolbarLabel: t('composerFormatToolbarLabel'),
              bulletListLabel: t('composerBulletListLabel'),
              bulletListAria: t('composerBulletListAria'),
              numberedListLabel: t('composerNumberedListLabel'),
              numberedListAria: t('composerNumberedListAria'),
              insertLinkLabel: t('composerInsertLinkLabel'),
              insertLinkAria: t('composerInsertLinkAria'),
              plainTextNote: t('composerPlainTextNote'),
              linkPanelLabel: t('composerLinkPanelLabel'),
              linkUrlLabel: t('composerLinkUrlLabel'),
              linkUrlPlaceholder: t('composerLinkUrlPlaceholder'),
              linkTextLabel: t('composerLinkTextLabel'),
              linkTextPlaceholder: t('composerLinkTextPlaceholder'),
              linkInsertSubmit: t('composerLinkInsertSubmit'),
              linkCancel: t('composerLinkCancel'),
              linkErrorEmpty: t('composerLinkErrorEmpty'),
              linkErrorControlChars: t('composerLinkErrorControlChars'),
              linkErrorInvalidScheme: t('composerLinkErrorInvalidScheme'),
              linkErrorInvalidUrl: t('composerLinkErrorInvalidUrl'),
              dropzoneTitle: t('composerDropzoneTitle'),
              dropzoneHint: t('composerDropzoneHint'),
            }}
            onDownloadAttachment={(att) => void handleDownloadAttachment(att)}
            onPreviewAttachment={(att) => void handlePreviewAttachment(att)}
            readerOverrideSlot={
              attachmentsViewActive ? (
                <MailAttachmentsPanel
                  items={attachmentItems}
                  loading={attachmentsQuery.isPending}
                  error={attachmentsQuery.isError ? errorMessage(attachmentsQuery.error) : null}
                  nextPageFailed={attachmentsQuery.isFetchNextPageError}
                  hasMore={attachmentsQuery.hasNextPage}
                  fetching={attachmentsQuery.isFetching}
                  loadingMore={attachmentsQuery.isFetchingNextPage}
                  onLoadMore={() => void attachmentsQuery.fetchNextPage()}
                  onRetry={() => void attachmentsQuery.refetch()}
                  downloadingId={downloadingAttachmentId}
                  sendingFinanceId={sendingFinanceAttachmentId}
                  search={attachmentSearch}
                  onSearchChange={setAttachmentSearch}
                  onOpenThread={(threadId) => {
                    flushComposerDraftEdits();
                    releaseHeldUnread([threadId]);
                    updateSearch({ thread: threadId, view: undefined });
                  }}
                  onDownload={(item) => void handleDownloadAttachment(item)}
                  onSendToFinance={
                    crossAppCaps.canSendToFinance ? handleSendAttachmentToFinance : undefined
                  }
                  onBack={() => {
                    flushComposerDraftEdits();
                    closeOpened();
                  }}
                />
              ) : undefined
            }
          />
        </MailRecipientSearchProvider>
      )}

      <MailSettingsDialog
        open={settingsOpen}
        initialTab={settingsTab}
        initialReconnectId={settingsReconnectId}
        slug={slug}
        mailboxes={rawMailboxes}
        providerStatus={providerStatusQuery.data ?? null}
        providerStatusLoading={
          providerStatusQuery.isPending || (providerStatusQuery.isFetching && !providerStatusQuery.data)
        }
        providerStatusError={providerStatusQuery.isError}
        onRetryProviderStatus={() => void providerStatusQuery.refetch()}
        orgMembers={orgQuery.data?.members ?? []}
        canManageShared={canManageShared}
        canConnect={canConnect}
        defaultEmail={meQuery.data?.email ?? ''}
        defaultDisplayName={meQuery.data?.displayName ?? ''}
        hostedDomainsSlot={
          <MailHostedDomainsCard
            slug={slug}
            role={orgRole}
            members={orgQuery.data?.members ?? []}
          />
        }
        onOpenChange={setSettingsOpen}
        onMailboxConnected={(mailbox) => {
          setSyncBanner({ state: 'syncing', message: t('syncing') });
          updateSearch({
            mailbox: mailbox.id,
            folder: undefined,
            thread: undefined,
            filter: undefined,
            view: undefined,
          });
          setTimeout(() => invalidateMailQueries(), 1200);
        }}
        onMailboxDisconnected={(mailboxId) => {
          if (activeMailboxId === mailboxId) {
            updateSearch(
              { mailbox: undefined, folder: undefined, thread: undefined, view: undefined },
              { replace: true },
            );
          }
          invalidateMailQueries();
        }}
        onStatusAnnouncement={(msg) => setSyncBanner({ state: 'synced', message: msg })}
      />

      <MailForwardToChatDialog
        open={Boolean(forwardChatThreadId)}
        slug={slug}
        threadId={forwardChatThreadId}
        threadSubject={activeThreadDetail?.subject ?? ''}
        messengerEnabled={messengerEnabled}
        onOpenChange={(open) => {
          if (!open) setForwardChatThreadId(null);
        }}
        onForwarded={(msg) => {
          setSyncBanner({ state: 'synced', message: msg });
        }}
      />

      <MailCreateTaskDialog
        open={Boolean(createTaskModal)}
        threadId={createTaskModal?.threadId ?? null}
        initialTitle={createTaskModal?.title ?? ''}
        initialDescription={createTaskModal?.description ?? ''}
        projectsEnabled={projectsEnabled}
        onOpenChange={(open) => {
          if (!open) setCreateTaskModal(null);
        }}
        onCreated={(msg) => setSyncBanner({ state: 'synced', message: msg })}
      />

      <MailLinkCrmDialog
        open={Boolean(linkCrmThreadId)}
        threadId={linkCrmThreadId}
        crmEnabled={crmEnabled}
        onOpenChange={(open) => {
          if (!open) setLinkCrmThreadId(null);
        }}
        onLinked={(msg) => setSyncBanner({ state: 'synced', message: msg })}
      />

      <Dialog
        open={Boolean(pendingDiscard)}
        onOpenChange={(open) => {
          if (!open && !discardDraftMutation.isPending) setPendingDiscard(null);
        }}
      >
        <DialogContent closeLabel={t('draftDiscardCancel')} data-testid="mail-discard-confirm-dialog">
          <DialogHeader>
            <DialogTitle>{t('draftDiscardTitle')}</DialogTitle>
            <DialogDescription>{t('draftDiscardDescription')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={discardDraftMutation.isPending}
              onClick={() => setPendingDiscard(null)}
              data-testid="mail-discard-cancel-btn"
              className="max-md:min-h-11"
            >
              {t('draftDiscardCancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              loading={discardDraftMutation.isPending}
              onClick={handleConfirmDiscard}
              data-testid="mail-discard-confirm-btn"
              className="max-md:min-h-11"
            >
              {t('draftDiscardSubmit')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Explicit human R2 outbound email confirmation dialog */}
      <Dialog
        open={Boolean(pendingSend)}
        onOpenChange={(open) => {
          if (!open && !sendMessageMutation.isPending) setPendingSend(null);
        }}
      >
        <DialogContent
          closeLabel={t('sendConfirmCancel')}
          data-testid="mail-send-confirm-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t('sendConfirmTitle')}</DialogTitle>
            <DialogDescription>{t('sendConfirmDescription')}</DialogDescription>
          </DialogHeader>
          {pendingSend && (
            <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3 text-xs">
              <div className="space-y-1">
                <div className="font-medium text-muted-foreground">
                  {t('sendConfirmRecipients', {
                    count:
                      pendingSend.payload.to.length +
                      pendingSend.payload.cc.length +
                      pendingSend.payload.bcc.length,
                  })}
                </div>
                <div className="flex flex-wrap gap-1">
                  {[
                    ...pendingSend.payload.to,
                    ...pendingSend.payload.cc,
                    ...pendingSend.payload.bcc,
                  ].map((addr, idx) => (
                    <Badge key={`${addr}-${idx}`} variant="secondary">
                      {addr}
                    </Badge>
                  ))}
                </div>
              </div>
              <div>
                <span className="font-medium text-muted-foreground">{t('sendConfirmSubject')}: </span>
                <span className="text-foreground">
                  {pendingSend.payload.subject.trim() || t('sendConfirmNoSubject')}
                </span>
              </div>
              {((composerDraft?.attachments.length ?? pendingSend.payload.attachments.length) > 0) && (
                <div className="text-muted-foreground">
                  {t('sendConfirmAttachments', {
                    count: composerDraft?.attachments.length ?? pendingSend.payload.attachments.length,
                  })}
                </div>
              )}
            </div>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={sendMessageMutation.isPending}
              onClick={() => setPendingSend(null)}
              data-testid="mail-send-confirm-cancel-btn"
              className="max-md:min-h-11"
            >
              {t('sendConfirmCancel')}
            </Button>
            <Button
              type="button"
              variant="default"
              loading={sendMessageMutation.isPending}
              disabled={uploadingAttachmentCount > 0}
              onClick={() => pendingSend && scheduleUndoSend(pendingSend)}
              data-testid="mail-send-confirm-btn"
              className="max-md:min-h-11"
            >
              {t('sendConfirmSubmit')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <MailAttachmentPreviewDialog
        open={Boolean(previewState)}
        attachment={previewState?.attachment ?? null}
        previewKind={previewState?.previewKind ?? 'download_only'}
        blobUrl={previewState?.blobUrl ?? null}
        pdfBytes={previewState?.pdfBytes ?? null}
        loading={previewState?.loading ?? false}
        error={previewState?.error ?? null}
        onOpenChange={(open) => {
          if (!open) handleCloseAttachmentPreview();
        }}
        onDownload={(att) => void handleDownloadAttachment(att)}
      />

      {undoSendUi && (
        <div
          role="region"
          aria-label={t('undoSendCountdown', { seconds: undoSendUi.secondsLeft })}
          data-testid="mail-undo-send-toast"
          className="fixed bottom-4 left-1/2 z-50 flex w-[calc(100%-2rem)] max-w-md -translate-x-1/2 flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-popover px-3.5 py-2.5 text-sm text-popover-foreground shadow-md"
        >
          <span aria-live="off" className="min-w-0 flex-1 truncate font-medium">
            {t('undoSendCountdown', { seconds: undoSendUi.secondsLeft })}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => undoSendControllerRef.current?.flush()}
              data-testid="mail-undo-send-now-btn"
              className="max-md:min-h-11"
            >
              {t('undoSendNowBtn')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="default"
              onClick={() => undoSendControllerRef.current?.cancel()}
              data-testid="mail-undo-send-btn"
              className="max-md:min-h-11"
            >
              {t('undoSendBtn')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
