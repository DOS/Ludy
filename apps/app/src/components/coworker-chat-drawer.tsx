// SPDX-License-Identifier: AGPL-3.0-only
// Accessible in-app coworker chat drawer & panel (#5683, Refs #5673, #5682).
// Consumes the kernel's authenticated SSE relay, treats all AI output as untrusted plain text (ADR-0018),
// links directly to Ludy's human-approval Inbox, and degrades calmly when AI is off, unconfigured, or capped.
import { isImeComposing } from '../lib/ime.ts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  forwardRef,
  useImperativeHandle,
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { useTranslations } from 'use-intl';
import { COWORKER_ROSTER, type AiMeter as AiMeterData } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { errorMessage } from '../lib/api.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import {
  applyStreamEventToChatState,
  createIdempotencyKey,
  createInitialChatState,
  createThread,
  deleteCoworkerAttachment,
  dispatchCoworkerAttachment,
  interruptRun,
  listCoworkerAttachments,
  listCoworkers,
  listEvents,
  listThreads,
  replayEventsToChatState,
  resolveCoworkerChatStatus,
  streamMessage,
  uploadCoworkerAttachment,
  type ChatCoworkerKey,
  type CoworkerAttachmentView,
  type CoworkerAttachmentWorkflowTarget,
  type CoworkerChatState,
  type CoworkerChatStatus,
  type CoworkerEventsPage,
  type CoworkerStreamEvent,
  type CoworkerThreadView,
  type MessageAttachmentPill,
} from '../lib/coworker-chat.ts';
import {
  areCoworkerChatStatesEquivalent,
  readLastActiveVyThreadId,
  writeLastActiveVyThreadId,
} from '../lib/coworker-chat-cache.ts';
import {
  VY_ATTACHMENT_MAX_PER_TURN,
  VY_ATTACHMENT_POLL_MAX_ATTEMPTS,
  VY_ATTACHMENT_USER_TEXT_MAX_BYTES,
  isSafePreviewImageMime,
  nextAttachmentPollDelayMs,
  utf8ByteLength,
  validateVyAttachmentBatch,
  type VyAttachmentValidationIssue,
} from '../lib/coworker-chat-attachments.ts';
import { ApiError } from '../lib/errors.ts';
import { isKernelErrorCode } from '../lib/kernel-errors.ts';
import type { Role } from '../lib/members.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import type { VyBackgroundRunStatus } from '../lib/vy-floating-dock.ts';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { SafeChatMarkdown } from './safe-chat-markdown.tsx';
import { ErrorText } from './ui.tsx';
import {
  VyChatComposer,
  VyMessageAttachments,
  type PendingVyAttachment,
  type VyAttachmentBridgeState,
} from './vy-chat-attachments.tsx';
import { entityRefsOf, missingConnectorsOf, type VyEntityRef } from '../lib/vy-tool-trace.ts';
import { VyEntityChip, type VyKnownEntity } from './vy/vy-entity-chip.tsx';
import { VyInlineConnectCard } from './vy/vy-inline-connect-card.tsx';
import { VyToolTrace, type VyToolTraceHandoff } from './vy/vy-tool-trace.tsx';

function errorCodeOf(error: unknown): string | null {
  if (error instanceof ApiError) return error.code;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && code.length > 0 ? code : null;
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === 'AbortError'
    : (error as { name?: unknown } | null)?.name === 'AbortError';
}

const PROMOTABLE_STATUS_CODES = new Set([
  'VY_NOT_ALLOWED',
  'KILL_SWITCH_ON',
  'AI_BUDGET_EXHAUSTED',
  'OAUTH_IDENTITY_REQUIRED',
  'EXTERNAL_AGENT_NOT_CONFIGURED',
  'COWORKER_NOT_ACTIVE',
]);

const RECOVERABLE_THREAD_ERROR_CODES = new Set([
  'EXTERNAL_AGENT_REJECTED',
  'EXTERNAL_AGENT_NOT_FOUND',
]);

const VY_COWORKER_KEY: ChatCoworkerKey = 'gm';
const THREAD_LIST_LIMIT = 20;
const BACKGROUND_PROMPT_MAX_CHARS = 40;
// Kernel enforces at most 2 concurrent attachment uploads per member (apps/kernel/src/coworker-chat.ts).
const MAX_CONCURRENT_ATTACHMENT_UPLOADS = 2;
const EMPTY_THREADS: readonly CoworkerThreadView[] = Object.freeze([]);

function readCachedThreadsForOrg(
  queryClient: ReturnType<typeof useQueryClient>,
  targetOrgId: string,
): readonly CoworkerThreadView[] | undefined {
  if (!targetOrgId) return undefined;
  const cached = queryClient.getQueryData<{ threads?: readonly CoworkerThreadView[] }>([
    'coworker-chat',
    'threads',
    targetOrgId,
    VY_COWORKER_KEY,
  ]);
  return Array.isArray(cached?.threads) ? cached.threads : undefined;
}

function resolveInitialActiveThreadId(
  queryClient: ReturnType<typeof useQueryClient>,
  targetOrgId: string,
  controlledThreadId: string | null | undefined,
): string | null {
  if (controlledThreadId !== undefined) return controlledThreadId;
  if (!targetOrgId) return null;
  const cachedThreads = readCachedThreadsForOrg(queryClient, targetOrgId);
  const rememberedId = readLastActiveVyThreadId(targetOrgId);
  if (rememberedId) {
    if (
      cachedThreads === undefined ||
      cachedThreads.length >= THREAD_LIST_LIMIT ||
      cachedThreads.some((th) => th.id === rememberedId)
    ) {
      return rememberedId;
    }
  }
  return cachedThreads?.[0]?.id ?? null;
}

function readCachedChatStateForThread(
  queryClient: ReturnType<typeof useQueryClient>,
  targetOrgId: string,
  targetThreadId: string | null,
): CoworkerChatState | null {
  if (!targetOrgId || !targetThreadId) return null;
  const cachedEvents = queryClient.getQueryData<CoworkerEventsPage>([
    'coworker-chat',
    'events',
    targetOrgId,
    VY_COWORKER_KEY,
    targetThreadId,
  ]);
  return cachedEvents ? replayEventsToChatState(cachedEvents.events) : null;
}

function formatBackgroundPromptLabel(text: string): string | null {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  if (normalized.length <= BACKGROUND_PROMPT_MAX_CHARS) return normalized;
  return `${normalized.slice(0, BACKGROUND_PROMPT_MAX_CHARS - 1).trimEnd()}\u2026`;
}

function safeCreatePreviewUrl(file: File): string | null {
  if (!isSafePreviewImageMime(file.type)) return null;
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
  try {
    return URL.createObjectURL(file);
  } catch {
    return null;
  }
}

function safeRevokePreviewUrl(url: string | null): void {
  if (!url) return;
  if (typeof URL === 'undefined' || typeof URL.revokeObjectURL !== 'function') return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // Ignore revoke errors in synthetic DOM tests.
  }
}

function viewToPendingAttachment(view: CoworkerAttachmentView): PendingVyAttachment {
  return {
    localId: `server-${view.id}`,
    serverId: view.id,
    filename: view.filename,
    contentType: view.contentType,
    sizeBytes: view.sizeBytes,
    status: view.extractionStatus,
    previewUrl: null,
    suggestedWorkflows: view.suggestedWorkflows,
    errorText: null,
  };
}

export interface CoworkerChatPanelHandle {
  submitMessage: (text?: string) => boolean;
  canSendNow: () => boolean;
  sendToThread: (threadId: string, text: string) => Promise<boolean>;
  /** Scrolls the transcript to its latest message once the thread's messages are on screen (#13586). */
  revealLatest: (threadId: string) => void;
  interrupt: () => void;
  attachFiles: (files: readonly File[]) => void;
  removeAttachment: (localId: string) => void;
  dispatchAttachment: (attachmentId: string, target: CoworkerAttachmentWorkflowTarget) => void;
}

export interface CoworkerChatStarterPrompt {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
}

export interface CoworkerChatThreadsSnapshot {
  readonly threads: readonly CoworkerThreadView[];
  readonly isLoading: boolean;
  readonly isError: boolean;
  readonly error: unknown;
  readonly canCreate: boolean;
}

export interface CoworkerChatPanelProps {
  hideComposer?: boolean;
  orgId: string;
  slug: string;
  open: boolean;
  canUseVy: boolean;
  permissionsLoaded: boolean;
  aiMeter: AiMeterData | undefined;
  role?: Role | undefined;
  initialPrompt?: string | null | undefined;
  onClose?: (() => void) | undefined;
  composerRef?: RefObject<HTMLTextAreaElement | null> | undefined;
  embedded?: boolean | undefined;
  layout?: 'drawer' | 'workspace' | undefined;
  starterPrompts?: readonly CoworkerChatStarterPrompt[] | undefined;
  /** Optional handler invoked when clicking a starter prompt chip (defaults to submitting the prompt). */
  onSelectStarterPrompt?: ((prompt: string) => void) | undefined;
  /** Optional accessible label for the starter prompt group in embedded empty state. */
  starterPromptsAriaLabel?: string | undefined;
  /** Optional test ID override for the starter prompt container. */
  starterPromptsTestId?: string | undefined;
  /** Optional test ID prefix override for individual starter prompt buttons. */
  starterPromptTestIdPrefix?: string | undefined;
  /** Optional controlled active channel ID to scope thread listing and newly created threads (#13588). */
  channelId?: string | null | undefined;
  /** Optional controlled active thread ID (pass null for a fresh draft, omit for uncontrolled mode). */
  activeThreadId?: string | null | undefined;
  /** Optional controlled draft-new-thread flag paired with activeThreadId. */
  draftNewThread?: boolean | undefined;
  /** Optional monotonic counter bumped when triggering a fresh new-thread reset from outside. */
  newThreadNonce?: number | undefined;
  /** Notified when a thread is selected, auto-selected, or newly created. */
  onSelectThread?: ((threadId: string | null) => void) | undefined;
  /** Notified when a new thread is created by this panel. */
  onThreadCreated?: ((thread: CoworkerThreadView) => void) | undefined;
  /** Notified when an attachment upload, extraction, or removal settles so Outputs can refresh. */
  onAttachmentsMutated?: (() => void) | undefined;
  /** Notified when the user starts a new conversation from inside the panel. */
  onNewThread?: (() => void) | undefined;
  /** Notified when the panel's thread list or loading/error state changes (for external sidebars). */
  onThreadsChange?: ((snapshot: CoworkerChatThreadsSnapshot) => void) | undefined;
  /** Hides the inline thread selector bar & new-thread CTA (e.g. when VyLeftSidebar owns thread navigation). */
  hideThreadBar?: boolean | undefined;
  onReadyChange?: ((isReady: boolean) => void) | undefined;
  onLoadingChange?: ((isLoading: boolean) => void) | undefined;
  onStreamingChange?: ((isStreaming: boolean) => void) | undefined;
  onAttachmentsStateChange?: ((state: VyAttachmentBridgeState) => void) | undefined;
  onSubmitFailed?: ((text: string) => void) | undefined;
  keepStreamAliveWhenClosed?: boolean | undefined;
  onBackgroundStatusChange?: ((status: VyBackgroundRunStatus) => void) | undefined;
  onChatActivity?: (() => void) | undefined;
  /** Opens a task or proposal a reply refers to; without it no chips are shown (#13586). */
  onOpenEntity?: ((entity: VyEntityRef) => void) | undefined;
  /** Title and status of a record the member already sees, or null. */
  resolveEntity?: ((entity: VyEntityRef) => VyKnownEntity | null) | undefined;
}

export const CoworkerChatPanel = forwardRef<CoworkerChatPanelHandle, CoworkerChatPanelProps>(function CoworkerChatPanel({
  orgId,
  slug,
  open,
  canUseVy,
  permissionsLoaded,
  aiMeter,
  role,
  initialPrompt = null,
  onClose,
  composerRef,
  embedded = false,
  layout = 'drawer',
  starterPrompts,
  onSelectStarterPrompt,
  starterPromptsAriaLabel,
  starterPromptsTestId,
  starterPromptTestIdPrefix,
  hideComposer = false,
  channelId = null,
  activeThreadId: controlledActiveThreadId,
  draftNewThread: controlledDraftNewThread,
  newThreadNonce = 0,
  onSelectThread,
  onThreadCreated,
  onAttachmentsMutated,
  onNewThread,
  onThreadsChange,
  hideThreadBar = false,
  onReadyChange,
  onLoadingChange,
  onStreamingChange,
  onAttachmentsStateChange,
  onSubmitFailed,
  keepStreamAliveWhenClosed = false,
  onBackgroundStatusChange,
  onChatActivity,
  onOpenEntity,
  resolveEntity,
}, ref) {
  const t = useTranslations('coworkerChat');
  const queryClient = useQueryClient();
  const coworkerNames = useCoworkerNames();
  const internalComposerRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = composerRef ?? internalComposerRef;
  const inputId = useId();
  const statusId = useId();

  const modulesVersion = useModulesVersion();
  const orgInstalledModules = useMemo<readonly string[]>(() => {
    void modulesVersion;
    try {
      return installedModules();
    } catch {
      return [];
    }
  }, [modulesVersion]);

  const isControlledThread = controlledActiveThreadId !== undefined;
  const [internalActiveThreadId, setInternalActiveThreadId] = useState<string | null>(() => {
    if (!open || !orgId) return null;
    return resolveInitialActiveThreadId(queryClient, orgId, undefined);
  });
  const [internalDraftNewThread, setInternalDraftNewThread] = useState(false);
  const activeThreadId = isControlledThread ? controlledActiveThreadId : internalActiveThreadId;
  const draftNewThread = controlledDraftNewThread !== undefined ? controlledDraftNewThread : internalDraftNewThread;
  const initialHydratedThreadId = open && orgId && !draftNewThread
    ? resolveInitialActiveThreadId(queryClient, orgId, controlledActiveThreadId)
    : null;
  const [draftText, setDraftText] = useState('');
  const [chatState, setChatState] = useState<CoworkerChatState>(() => {
    if (!open || !orgId || draftNewThread) return createInitialChatState();
    return readCachedChatStateForThread(queryClient, orgId, initialHydratedThreadId) ?? createInitialChatState();
  });
  const [chatScope, setChatScope] = useState<{ orgId: string; threadId: string | null }>(() => ({
    orgId,
    threadId: initialHydratedThreadId,
  }));
  const [isStreaming, setIsStreaming] = useState(false);
  const [activePromptSnippet, setActivePromptSnippet] = useState<string | null>(null);
  const [turnErrorCode, setTurnErrorCode] = useState<string | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [interruptedNotice, setInterruptedNotice] = useState(false);
  const [pendingAttachments, setPendingAttachments] = useState<PendingVyAttachment[]>([]);
  const [attachmentErrorText, setAttachmentErrorText] = useState<string | null>(null);
  const [attachmentLiveAnnouncement, setAttachmentLiveAnnouncement] = useState('');
  const [dispatchedTargets, setDispatchedTargets] = useState<Record<string, CoworkerAttachmentWorkflowTarget>>({});
  const [dispatchingKey, setDispatchingKey] = useState<string | null>(null);
  const [, setEventsResyncTick] = useState(0);
  const [revealThreadId, setRevealThreadId] = useState<string | null>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const traceHandoffRef = useRef<VyToolTraceHandoff>({ open: false, focused: false });

  const streamAbortRef = useRef<AbortController | null>(null);
  const uploadControllersRef = useRef<Map<string, AbortController>>(new Map());
  const removedLocalIdsRef = useRef<Set<string>>(new Set());
  const pollAttemptsByIdRef = useRef<Map<string, number>>(new Map());
  const uploadQueueRef = useRef<Array<() => Promise<void>>>([]);
  const activeUploadCountRef = useRef(0);
  const previewUrlsRef = useRef<Map<string, string>>(new Map());
  const creatingThreadPromiseRef = useRef<Promise<string> | null>(null);
  const threadCreateControllerRef = useRef<AbortController | null>(null);
  const activeThreadIdRef = useRef<string | null>(null);
  activeThreadIdRef.current = activeThreadId;
  const isStreamingRef = useRef(false);
  isStreamingRef.current = isStreaming;
  const pendingAttachmentsRef = useRef<PendingVyAttachment[]>([]);
  pendingAttachmentsRef.current = pendingAttachments;
  const hydratedThreadRef = useRef<string | null>(null);
  const minEventsUpdateCountRef = useRef<{ threadId: string; minCount: number } | null>(null);
  const appliedEventsRef = useRef<{ threadId: string; updateCount: number } | null>(null);
  const pendingServerResyncThreadRef = useRef<string | null>(null);
  const prevOrgIdRef = useRef(orgId);
  const hydratedAttachmentsThreadRef = useRef<string | null>(null);
  const threadSelectedAtRef = useRef(0);
  const scopeVersionRef = useRef(0);
  const prevInitialPromptRef = useRef<string | null>(null);
  const onLoadingChangeRef = useRef(onLoadingChange);
  useEffect(() => {
    onLoadingChangeRef.current = onLoadingChange;
  }, [onLoadingChange]);
  const onBackgroundStatusChangeRef = useRef(onBackgroundStatusChange);
  onBackgroundStatusChangeRef.current = onBackgroundStatusChange;
  const onAttachmentsStateChangeRef = useRef(onAttachmentsStateChange);
  onAttachmentsStateChangeRef.current = onAttachmentsStateChange;
  const onSubmitFailedRef = useRef(onSubmitFailed);
  onSubmitFailedRef.current = onSubmitFailed;
  const onChatActivityRef = useRef(onChatActivity);
  onChatActivityRef.current = onChatActivity;
  const onSelectThreadRef = useRef(onSelectThread);
  onSelectThreadRef.current = onSelectThread;
  const onThreadCreatedRef = useRef(onThreadCreated);
  onThreadCreatedRef.current = onThreadCreated;
  const onAttachmentsMutatedRef = useRef(onAttachmentsMutated);
  onAttachmentsMutatedRef.current = onAttachmentsMutated;
  const activeChannelIdRef = useRef<string | null>(channelId ?? null);
  activeChannelIdRef.current = channelId ?? null;
  const onNewThreadRef = useRef(onNewThread);
  onNewThreadRef.current = onNewThread;
  const onThreadsChangeRef = useRef(onThreadsChange);
  onThreadsChangeRef.current = onThreadsChange;
  const lastSyncedThreadIdRef = useRef<string | null>(activeThreadId);
  const lastSyncedDraftNewRef = useRef<boolean>(draftNewThread);
  const lastSyncedNewNonceRef = useRef<number>(newThreadNonce);
  const lastSyncedChannelIdRef = useRef<string | null>(channelId ?? null);
  const programmaticFocusRef = useRef(false);
  const notifiedExistingThreadsRef = useRef(false);
  const activeScopeRef = useRef({ orgId, coworkerKey: VY_COWORKER_KEY });
  activeScopeRef.current = { orgId, coworkerKey: VY_COWORKER_KEY };

  const resetPendingAttachmentResources = useCallback(() => {
    uploadQueueRef.current = [];
    removedLocalIdsRef.current.clear();
    pollAttemptsByIdRef.current.clear();
    for (const controller of uploadControllersRef.current.values()) {
      controller.abort();
    }
    uploadControllersRef.current.clear();
    for (const url of previewUrlsRef.current.values()) {
      safeRevokePreviewUrl(url);
    }
    previewUrlsRef.current.clear();
    threadCreateControllerRef.current?.abort();
    threadCreateControllerRef.current = null;
    creatingThreadPromiseRef.current = null;
  }, []);

  const drainUploadQueue = useCallback(() => {
    while (activeUploadCountRef.current < MAX_CONCURRENT_ATTACHMENT_UPLOADS && uploadQueueRef.current.length > 0) {
      const nextTask = uploadQueueRef.current.shift()!;
      activeUploadCountRef.current += 1;
      void nextTask().finally(() => {
        activeUploadCountRef.current = Math.max(0, activeUploadCountRef.current - 1);
        drainUploadQueue();
      });
    }
  }, []);

  const enqueueUploadTask = useCallback(
    (task: () => Promise<void>) => {
      uploadQueueRef.current.push(task);
      drainUploadQueue();
    },
    [drainUploadQueue],
  );

  const clearPendingAttachmentsState = useCallback(() => {
    resetPendingAttachmentResources();
    hydratedAttachmentsThreadRef.current = null;
    pendingAttachmentsRef.current = [];
    setPendingAttachments([]);
    setAttachmentErrorText(null);
    setAttachmentLiveAnnouncement('');
  }, [resetPendingAttachmentResources]);

  useEffect(() => {
    if (!initialPrompt) {
      prevInitialPromptRef.current = null;
      return;
    }
    const prevPrompt = prevInitialPromptRef.current;
    prevInitialPromptRef.current = initialPrompt;
    setDraftText((prev) => (prev.trim() === '' || prev === prevPrompt ? initialPrompt : prev));
    textareaRef.current?.focus({ preventScroll: true });
  }, [initialPrompt, textareaRef]);

  useEffect(() => {
    return () => {
      scopeVersionRef.current += 1;
      streamAbortRef.current?.abort();
      streamAbortRef.current = null;
      resetPendingAttachmentResources();
      onBackgroundStatusChangeRef.current?.({ running: false, label: null });
    };
  }, [resetPendingAttachmentResources]);

  useEffect(() => {
    if (!open) {
      if (keepStreamAliveWhenClosed && streamAbortRef.current !== null) {
        setTurnErrorCode(null);
        setActionError(null);
        setInterruptedNotice(false);
        return;
      }
      scopeVersionRef.current += 1;
      streamAbortRef.current?.abort();
      streamAbortRef.current = null;
      hydratedThreadRef.current = null;
      minEventsUpdateCountRef.current = null;
      appliedEventsRef.current = null;
      pendingServerResyncThreadRef.current = null;
      clearPendingAttachmentsState();
      isStreamingRef.current = false;
      setIsStreaming(false);
      setActivePromptSnippet(null);
      setTurnErrorCode(null);
      setActionError(null);
      setInterruptedNotice(false);
      setChatState((prev) =>
        prev.running || prev.streamingText !== '' || prev.streamingMessageId !== null || prev.streamError !== null
          ? { ...prev, running: false, activeRunId: null, streamingText: '', streamingMessageId: null, streamingTools: undefined, streamError: null }
          : prev,
      );
    }
  }, [open, keepStreamAliveWhenClosed, clearPendingAttachmentsState]);

  useEffect(() => {
    if (prevOrgIdRef.current === orgId) return;
    prevOrgIdRef.current = orgId;
    scopeVersionRef.current += 1;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    hydratedThreadRef.current = null;
    minEventsUpdateCountRef.current = null;
    appliedEventsRef.current = null;
    pendingServerResyncThreadRef.current = null;
    clearPendingAttachmentsState();
    setDispatchedTargets({});
    setDispatchingKey(null);
    isStreamingRef.current = false;
    setIsStreaming(false);
    setActivePromptSnippet(null);
    const nextDraftNew = isControlledThread ? Boolean(controlledDraftNewThread) : false;
    const nextThreadId = open && orgId ? resolveInitialActiveThreadId(queryClient, orgId, controlledActiveThreadId) : null;
    const nextCachedState =
      open && orgId && !nextDraftNew ? readCachedChatStateForThread(queryClient, orgId, nextThreadId) : null;
    lastSyncedThreadIdRef.current = nextThreadId;
    lastSyncedDraftNewRef.current = nextDraftNew;
    lastSyncedNewNonceRef.current = newThreadNonce;
    setInternalActiveThreadId(nextThreadId);
    setDraftText('');
    setInternalDraftNewThread(false);
    setChatState(nextCachedState ?? createInitialChatState());
    setChatScope({ orgId, threadId: nextDraftNew ? null : nextThreadId });
    setTurnErrorCode(null);
    setActionError(null);
    setInterruptedNotice(false);
    notifiedExistingThreadsRef.current = false;
    onBackgroundStatusChangeRef.current?.({ running: false, label: null });
    onThreadsChangeRef.current?.({
      threads: EMPTY_THREADS,
      isLoading: false,
      isError: false,
      error: null,
      canCreate: false,
    });
  }, [orgId, clearPendingAttachmentsState]); // oxlint-disable-line react-hooks/exhaustive-deps

  // Always query listCoworkers regardless of legacy aiMeter.aiOn so DOS Claw relayEnabled is discovered (#11002).
  const canQueryCoworkers = open && Boolean(orgId) && (!permissionsLoaded || canUseVy);

  const coworkersQuery = useQuery({
    queryKey: ['coworker-chat', 'coworkers', orgId],
    queryFn: ({ signal }) => listCoworkers({ orgId, orgSlug: slug, signal }),
    enabled: canQueryCoworkers,
    staleTime: 30_000,
    retry: false,
  });

  // User-facing Q&A and task dispatch is locked strictly to Vy (gm) per owner decision 2026-12-12 (#8434).
  const selectedName = coworkerNames.gm || COWORKER_ROSTER.gm;
  const selectedEntitlement = coworkersQuery.data?.coworkers.find((c) => c.coworkerKey === VY_COWORKER_KEY);
  const coworkersErrorCode = coworkersQuery.isError ? errorCodeOf(coworkersQuery.error) : null;

  const status: CoworkerChatStatus = resolveCoworkerChatStatus({
    canUseVy,
    permissionsLoaded,
    aiMeter,
    relayEnabled: coworkersQuery.data?.enabled,
    relayLoading: coworkersQuery.isLoading,
    relayError: coworkersQuery.isError,
    selectedEntitlement,
    errorCode: turnErrorCode ?? coworkersErrorCode,
  });

  // Kick off threads (and remembered active thread events) in parallel with GET /coworkers so initial
  // Vy load avoids the 3-hop serial waterfall (coworkers -> threads -> events). Mutations and composer
  // remain strictly gated on `isReady` (`status === 'ready' && coworkersQuery.data?.enabled === true`) (#13507).
  const hasCoworkersData = coworkersQuery.data !== undefined;
  const canQueryChatData =
    canQueryCoworkers &&
    !(coworkersQuery.isError && !hasCoworkersData) &&
    (status === 'ready' || status === 'loading') &&
    (!hasCoworkersData || (coworkersQuery.data.enabled === true && Boolean(selectedEntitlement)));

  const activeChannelId = channelId ?? null;
  const threadsQueryKey = useMemo(
    () =>
      activeChannelId
        ? (['coworker-chat', 'threads', orgId, VY_COWORKER_KEY, activeChannelId] as const)
        : (['coworker-chat', 'threads', orgId, VY_COWORKER_KEY] as const),
    [orgId, activeChannelId],
  );

  const threadsQuery = useQuery({
    queryKey: threadsQueryKey,
    queryFn: ({ signal }) =>
      listThreads({
        orgId,
        orgSlug: slug,
        coworkerKey: VY_COWORKER_KEY,
        ...(activeChannelId ? { channelId: activeChannelId } : {}),
        limit: THREAD_LIST_LIMIT,
        signal,
      }),
    enabled: canQueryChatData,
    staleTime: 30_000,
    retry: false,
  });

  const threads: readonly CoworkerThreadView[] = Array.isArray(threadsQuery.data?.threads)
    ? threadsQuery.data.threads
    : EMPTY_THREADS;

  // Derive the active thread synchronously (zero extra effect tick) from the explicit selection,
  // remembered (user, org)-scoped last thread, or threads[0] once loaded (#13507).
  const effectiveActiveThreadId = useMemo<string | null>(() => {
    if (draftNewThread) return null;
    if (activeThreadId !== null) {
      if (
        isStreaming ||
        !threadsQuery.isSuccess ||
        threads.length >= THREAD_LIST_LIMIT ||
        threads.some((th) => th.id === activeThreadId)
      ) {
        return activeThreadId;
      }
    }
    if (activeThreadId === null && !isControlledThread && open && orgId) {
      const remembered = readLastActiveVyThreadId(orgId);
      if (
        remembered &&
        (!threadsQuery.isSuccess ||
          threads.length >= THREAD_LIST_LIMIT ||
          threads.some((th) => th.id === remembered))
      ) {
        return remembered;
      }
    }
    return threads[0]?.id ?? null;
  }, [draftNewThread, activeThreadId, isStreaming, threadsQuery.isSuccess, threads, isControlledThread, open, orgId]);
  activeThreadIdRef.current = effectiveActiveThreadId;

  useEffect(() => {
    if (!open || !orgId || !canQueryChatData || draftNewThread || isStreaming) return;
    // Wait for threadsQuery to resolve (or cached threads to exist) before overwriting a remembered thread ID.
    if (!threadsQuery.isSuccess && threads.length === 0) return;
    if (activeThreadId && threads.some((th) => th.id === activeThreadId)) {
      if (!activeChannelId) writeLastActiveVyThreadId(orgId, activeThreadId);
      return;
    }
    // Keep the currently open thread when the bounded thread list is full (e.g. >= 20 pinned threads pushing a
    // newer unpinned thread past the limit) unless the active thread itself returned NOT_FOUND.
    if (activeThreadId && threads.length >= THREAD_LIST_LIMIT) {
      if (!activeChannelId) writeLastActiveVyThreadId(orgId, activeThreadId);
      return;
    }
    let fallbackId = threads[0]?.id ?? null;
    if (activeThreadId === null && !isControlledThread && !activeChannelId) {
      const remembered = readLastActiveVyThreadId(orgId);
      if (remembered && (threads.length >= THREAD_LIST_LIMIT || threads.some((th) => th.id === remembered))) {
        fallbackId = remembered;
      }
    }
    if (!activeChannelId) writeLastActiveVyThreadId(orgId, fallbackId);
    if (fallbackId === activeThreadId) return;
    lastSyncedThreadIdRef.current = fallbackId;
    if (isControlledThread) {
      onSelectThreadRef.current?.(fallbackId);
    } else {
      setInternalActiveThreadId(fallbackId);
    }
  }, [open, orgId, canQueryChatData, threads, threadsQuery.isSuccess, activeThreadId, draftNewThread, isStreaming, isControlledThread, activeChannelId]);

  // Synchronize external controlled thread selection, channel switches, and new-thread triggers from VyLeftSidebar.
  useEffect(() => {
    if (controlledActiveThreadId === undefined) return;
    const threadChanged = controlledActiveThreadId !== lastSyncedThreadIdRef.current;
    const draftChanged = draftNewThread !== lastSyncedDraftNewRef.current;
    const nonceChanged = newThreadNonce !== lastSyncedNewNonceRef.current;
    const channelChanged = activeChannelId !== lastSyncedChannelIdRef.current;
    if (!threadChanged && !draftChanged && !nonceChanged && !channelChanged) return;

    lastSyncedThreadIdRef.current = controlledActiveThreadId;
    lastSyncedDraftNewRef.current = draftNewThread;
    lastSyncedNewNonceRef.current = newThreadNonce;
    lastSyncedChannelIdRef.current = activeChannelId;

    scopeVersionRef.current += 1;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    hydratedThreadRef.current = null;
    minEventsUpdateCountRef.current = null;
    appliedEventsRef.current = null;
    pendingServerResyncThreadRef.current = null;
    clearPendingAttachmentsState();
    isStreamingRef.current = false;
    setIsStreaming(false);
    setActivePromptSnippet(null);
    const cachedState = !draftNewThread
      ? readCachedChatStateForThread(queryClient, orgId, controlledActiveThreadId)
      : null;
    setChatState(cachedState ?? createInitialChatState());
    setChatScope({ orgId, threadId: draftNewThread ? null : controlledActiveThreadId });
    setActionError(null);
    setTurnErrorCode(null);
    setInterruptedNotice(false);

    if (controlledActiveThreadId !== null && !draftNewThread) {
      if (!activeChannelIdRef.current) {
        writeLastActiveVyThreadId(orgId, controlledActiveThreadId);
      }
      threadSelectedAtRef.current = Date.now();
      void queryClient.invalidateQueries({ queryKey: ['coworker-chat', 'attachments', orgId, controlledActiveThreadId] });
    } else if (draftNewThread) {
      textareaRef.current?.focus({ preventScroll: true });
    }
  }, [
    controlledActiveThreadId,
    draftNewThread,
    newThreadNonce,
    activeChannelId,
    orgId,
    queryClient,
    clearPendingAttachmentsState,
    textareaRef,
  ]);

  useEffect(() => {
    if (!orgId || layout !== 'workspace' || threads.length === 0 || notifiedExistingThreadsRef.current) return;
    notifiedExistingThreadsRef.current = true;
    onChatActivityRef.current?.();
  }, [orgId, layout, threads.length]);

  const eventsQueryKey = useMemo(
    () => ['coworker-chat', 'events', orgId, VY_COWORKER_KEY, effectiveActiveThreadId] as const,
    [orgId, effectiveActiveThreadId],
  );

  const eventsQuery = useQuery({
    queryKey: eventsQueryKey,
    queryFn: ({ signal }) =>
      listEvents({
        orgId,
        orgSlug: slug,
        coworkerKey: VY_COWORKER_KEY,
        threadId: effectiveActiveThreadId!,
        limit: 200,
        signal,
      }),
    enabled:
      canQueryChatData &&
      effectiveActiveThreadId !== null &&
      !isStreaming &&
      hydratedThreadRef.current !== effectiveActiveThreadId,
    staleTime: 60_000,
    retry: false,
  });

  const attachmentsQuery = useQuery({
    queryKey: ['coworker-chat', 'attachments', orgId, effectiveActiveThreadId],
    queryFn: ({ signal }) =>
      listCoworkerAttachments({
        orgId,
        orgSlug: slug,
        threadId: effectiveActiveThreadId!,
        signal,
      }),
    enabled: canQueryChatData && effectiveActiveThreadId !== null && !isStreaming,
    staleTime: 30_000,
    retry: false,
  });

  // If a remembered thread ID outside the bounded thread list no longer exists on the server, clear it and fall back.
  useEffect(() => {
    if (!eventsQuery.isError || !effectiveActiveThreadId || draftNewThread) return;
    const isNotFound =
      errorCodeOf(eventsQuery.error) === 'NOT_FOUND' ||
      (eventsQuery.error instanceof ApiError && eventsQuery.error.status === 404);
    if (!isNotFound) return;
    if (threads.some((th) => th.id === effectiveActiveThreadId)) return;
    const fallbackId = threads[0]?.id ?? null;
    if (!activeChannelIdRef.current) {
      writeLastActiveVyThreadId(orgId, fallbackId);
    }
    if (fallbackId === effectiveActiveThreadId) return;
    lastSyncedThreadIdRef.current = fallbackId;
    if (isControlledThread) {
      onSelectThreadRef.current?.(fallbackId);
    } else {
      setInternalActiveThreadId(fallbackId);
    }
    if (fallbackId === activeThreadId) {
      setEventsResyncTick((n) => n + 1);
    }
  }, [eventsQuery.isError, eventsQuery.error, effectiveActiveThreadId, draftNewThread, threads, orgId, activeThreadId, isControlledThread]);

  const threadAttachmentsById = useMemo(() => {
    const map = new Map<string, CoworkerAttachmentView>();
    for (const att of attachmentsQuery.data?.attachments ?? []) {
      map.set(att.id, att);
    }
    return map;
  }, [attachmentsQuery.data]);

  const cachedReplayedState = useMemo<CoworkerChatState | null>(
    () => (effectiveActiveThreadId !== null && eventsQuery.data ? replayEventsToChatState(eventsQuery.data.events) : null),
    [effectiveActiveThreadId, eventsQuery.data],
  );

  useEffect(() => {
    if (isStreaming || !open || !canQueryChatData) return;
    if (effectiveActiveThreadId === null) {
      hydratedThreadRef.current = null;
      hydratedAttachmentsThreadRef.current = null;
      minEventsUpdateCountRef.current = null;
      appliedEventsRef.current = null;
      pendingServerResyncThreadRef.current = null;
      setChatState((prev) => (prev.messages.length === 0 && prev.streamingText === '' && !prev.running && prev.streamError === null ? prev : createInitialChatState()));
      setChatScope((prev) => (prev.orgId === orgId && prev.threadId === null ? prev : { orgId, threadId: null }));
      return;
    }
    if (eventsQuery.isError && minEventsUpdateCountRef.current?.threadId === effectiveActiveThreadId) {
      // Do not keep the post-send resync gate wedged if the resync fetch fails so retries can hydrate (#13280).
      minEventsUpdateCountRef.current = null;
      return;
    }
    if (eventsQuery.isSuccess && hydratedThreadRef.current !== effectiveActiveThreadId) {
      const state = queryClient.getQueryState<CoworkerEventsPage>(eventsQueryKey);
      const updateCount = state?.dataUpdateCount ?? 0;
      const events = state?.data?.events ?? eventsQuery.data.events;
      const minGate = minEventsUpdateCountRef.current;
      if (minGate && minGate.threadId === effectiveActiveThreadId && updateCount < minGate.minCount) {
        // Post-send server resync in flight: never replay the pre-send snapshot over the live turn (#13280).
        return;
      }
      const alreadyApplied =
        appliedEventsRef.current?.threadId === effectiveActiveThreadId &&
        appliedEventsRef.current.updateCount === updateCount;
      if (!alreadyApplied) {
        appliedEventsRef.current = { threadId: effectiveActiveThreadId, updateCount };
        const nextState = replayEventsToChatState(events);
        setChatState((prev) => (areCoworkerChatStatesEquivalent(prev, nextState) ? prev : nextState));
        setChatScope({ orgId, threadId: effectiveActiveThreadId });
      }
      // Lock hydration once a live server fetch completes since mount/selection, OR when returning
      // to a thread with fresh in-session server data (not IDB-hydrated and not invalidated) (#13280, #13507).
      const isFreshInSessionServerCache =
        !eventsQuery.isFetching &&
        !eventsQuery.isStale &&
        state?.isInvalidated !== true;
      if ((eventsQuery.isFetchedAfterMount && !eventsQuery.isFetching) || isFreshInSessionServerCache) {
        if (minGate && minGate.threadId === effectiveActiveThreadId) {
          minEventsUpdateCountRef.current = null;
        }
        hydratedThreadRef.current = effectiveActiveThreadId;
      }
    }
  }, [
    effectiveActiveThreadId,
    eventsQueryKey,
    eventsQuery.isError,
    eventsQuery.isSuccess,
    eventsQuery.isFetchedAfterMount,
    eventsQuery.isFetching,
    eventsQuery.isStale,
    eventsQuery.data,
    eventsQuery.dataUpdatedAt,
    isStreaming,
    open,
    canQueryChatData,
    orgId,
    queryClient,
  ]);

  const hasUploadingAttachment = pendingAttachments.some((item) => item.status === 'uploading');

  useEffect(() => {
    if (isStreaming || hasUploadingAttachment || effectiveActiveThreadId === null || !attachmentsQuery.isSuccess || attachmentsQuery.isFetching) return;
    if (attachmentsQuery.dataUpdatedAt < threadSelectedAtRef.current) return;
    if (hydratedAttachmentsThreadRef.current === effectiveActiveThreadId) return;
    hydratedAttachmentsThreadRef.current = effectiveActiveThreadId;
    const unattached = attachmentsQuery.data.attachments
      .filter((att) => att.attachedMessageId === null)
      .slice(0, VY_ATTACHMENT_MAX_PER_TURN);
    if (unattached.length === 0) return;
    setPendingAttachments((prev) => {
      const existingServerIds = new Set(prev.map((item) => item.serverId).filter(Boolean));
      const additions = unattached
        .filter((att) => !existingServerIds.has(att.id))
        .map(viewToPendingAttachment);
      if (additions.length === 0) return prev;
      return [...prev, ...additions].slice(0, VY_ATTACHMENT_MAX_PER_TURN);
    });
  }, [effectiveActiveThreadId, attachmentsQuery.isSuccess, attachmentsQuery.isFetching, attachmentsQuery.dataUpdatedAt, attachmentsQuery.data, isStreaming, hasUploadingAttachment]);

  // Bounded backoff poll when split API/worker topology returns 202 (extractionStatus === 'pending').
  const hasExtractingAttachment = pendingAttachments.some((item) => item.status === 'pending' && item.serverId !== null);
  useEffect(() => {
    if (!hasExtractingAttachment || !effectiveActiveThreadId || !open) return;
    let cancelled = false;
    let timer: ReturnType<typeof globalThis.setTimeout> | undefined;
    const pollScopeVersion = scopeVersionRef.current;

    const tick = async () => {
      if (cancelled || scopeVersionRef.current !== pollScopeVersion) return;
      const pendingBefore = pendingAttachmentsRef.current.filter(
        (item): item is PendingVyAttachment & { serverId: string } =>
          item.status === 'pending' && item.serverId !== null,
      );
      if (pendingBefore.length === 0) return;

      const nextAttempts = new Map<string, number>();
      for (const item of pendingBefore) {
        const count = (pollAttemptsByIdRef.current.get(item.serverId) ?? 0) + 1;
        pollAttemptsByIdRef.current.set(item.serverId, count);
        nextAttempts.set(item.serverId, count);
      }

      const timeoutMsg = errorMessage(new ApiError('ATTACHMENT_EXTRACTING', 409, null));
      const missingMsg = errorMessage(new ApiError('ATTACHMENT_FILE_MISSING', 404, null));
      const invalidMsg = errorMessage(new ApiError('ATTACHMENT_INVALID', 422, null));

      try {
        const res = await listCoworkerAttachments({
          orgId,
          orgSlug: slug,
          threadId: effectiveActiveThreadId,
        });
        if (cancelled || scopeVersionRef.current !== pollScopeVersion) return;
        const byId = new Map(res.attachments.map((att) => [att.id, att]));
        // Kernel lists up to 50 oldest rows; if the list is saturated, avoid falsely marking newer rows missing.
        const listSaturated = res.attachments.length >= 50;

        let minRemainingAttempt = Number.POSITIVE_INFINITY;
        let timedOutAny = false;
        let settledAny = false;
        for (const item of pendingBefore) {
          const latest = byId.get(item.serverId);
          const itemAttempt = nextAttempts.get(item.serverId) ?? 1;
          const reachedLimit = itemAttempt >= VY_ATTACHMENT_POLL_MAX_ATTEMPTS;
          if (!latest) {
            if (listSaturated && !reachedLimit) {
              minRemainingAttempt = Math.min(minRemainingAttempt, itemAttempt);
            } else {
              pollAttemptsByIdRef.current.delete(item.serverId);
              settledAny = true;
              if (listSaturated) timedOutAny = true;
            }
          } else if (latest.extractionStatus === 'pending') {
            if (reachedLimit) {
              pollAttemptsByIdRef.current.delete(item.serverId);
              settledAny = true;
              timedOutAny = true;
            } else {
              minRemainingAttempt = Math.min(minRemainingAttempt, itemAttempt);
            }
          } else {
            pollAttemptsByIdRef.current.delete(item.serverId);
            settledAny = true;
          }
        }
        if (settledAny) {
          onAttachmentsMutatedRef.current?.();
        }

        setPendingAttachments((prev) =>
          prev.map((item) => {
            if (!item.serverId || item.status !== 'pending') return item;
            const latest = byId.get(item.serverId);
            const itemAttempt = nextAttempts.get(item.serverId) ?? 0;
            const reachedLimit = itemAttempt >= VY_ATTACHMENT_POLL_MAX_ATTEMPTS;
            if (!latest) {
              if (listSaturated && !reachedLimit) return item;
              return {
                ...item,
                status: 'failed',
                errorText: listSaturated ? timeoutMsg : missingMsg,
              };
            }
            if (latest.extractionStatus === 'pending') {
              if (reachedLimit) {
                return {
                  ...item,
                  status: 'failed',
                  errorText: timeoutMsg,
                };
              }
              return item;
            }
            return {
              ...item,
              status: latest.extractionStatus,
              suggestedWorkflows: latest.suggestedWorkflows,
              errorText: latest.extractionStatus === 'failed' ? invalidMsg : null,
            };
          }),
        );

        if (timedOutAny) {
          setAttachmentErrorText(timeoutMsg);
          setAttachmentLiveAnnouncement(timeoutMsg);
        }
        // Account for any new pending attachments that arrived while this poll request was in flight.
        for (const item of pendingAttachmentsRef.current) {
          if (item.status === 'pending' && item.serverId && !nextAttempts.has(item.serverId)) {
            const existingAttempt = pollAttemptsByIdRef.current.get(item.serverId) ?? 0;
            minRemainingAttempt = Math.min(minRemainingAttempt, existingAttempt);
          }
        }
        if (Number.isFinite(minRemainingAttempt)) {
          timer = globalThis.setTimeout(() => void tick(), nextAttachmentPollDelayMs(minRemainingAttempt));
        }
      } catch {
        if (cancelled || scopeVersionRef.current !== pollScopeVersion) return;
        let minRemainingAttempt = Number.POSITIVE_INFINITY;
        const timedOutIds = new Set<string>();
        for (const item of pendingBefore) {
          const itemAttempt = nextAttempts.get(item.serverId) ?? 1;
          if (itemAttempt >= VY_ATTACHMENT_POLL_MAX_ATTEMPTS) {
            timedOutIds.add(item.serverId);
            pollAttemptsByIdRef.current.delete(item.serverId);
          } else {
            minRemainingAttempt = Math.min(minRemainingAttempt, itemAttempt);
          }
        }
        for (const item of pendingAttachmentsRef.current) {
          if (item.status === 'pending' && item.serverId && !nextAttempts.has(item.serverId)) {
            const existingAttempt = pollAttemptsByIdRef.current.get(item.serverId) ?? 0;
            minRemainingAttempt = Math.min(minRemainingAttempt, existingAttempt);
          }
        }
        if (timedOutIds.size > 0) {
          setPendingAttachments((prev) =>
            prev.map((item) =>
              item.serverId && timedOutIds.has(item.serverId) && item.status === 'pending'
                ? { ...item, status: 'failed', errorText: timeoutMsg }
                : item,
            ),
          );
          setAttachmentErrorText(timeoutMsg);
          setAttachmentLiveAnnouncement(timeoutMsg);
        }
        if (Number.isFinite(minRemainingAttempt)) {
          timer = globalThis.setTimeout(() => void tick(), nextAttachmentPollDelayMs(minRemainingAttempt));
        }
      }
    };

    timer = globalThis.setTimeout(() => void tick(), nextAttachmentPollDelayMs(0));
    return () => {
      cancelled = true;
      if (timer !== undefined) globalThis.clearTimeout(timer);
    };
  }, [hasExtractingAttachment, effectiveActiveThreadId, open, orgId, slug]);

  useEffect(() => {
    if (!open || status !== 'ready' || coworkersQuery.data?.enabled !== true) return;
    const timer = globalThis.setTimeout(() => {
      programmaticFocusRef.current = true;
      try {
        textareaRef.current?.focus({ preventScroll: true });
      } finally {
        programmaticFocusRef.current = false;
      }
    }, 0);
    return () => globalThis.clearTimeout(timer);
  }, [open, status, coworkersQuery.data?.enabled, textareaRef]);

  const createThreadMutation = useMutation({
    mutationFn: (input: {
      title?: string | null | undefined;
      channelId?: string | null | undefined;
      orgId: string;
      coworkerKey: ChatCoworkerKey;
      signal: AbortSignal;
      scopeVersion: number;
    }) =>
      createThread({
        orgId: input.orgId,
        orgSlug: slug,
        coworkerKey: input.coworkerKey,
        signal: input.signal,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.channelId ? { channelId: input.channelId } : {}),
      }),
    onSuccess: ({ thread }, variables) => {
      if (
        variables.signal.aborted ||
        scopeVersionRef.current !== variables.scopeVersion ||
        activeScopeRef.current.orgId !== variables.orgId ||
        activeScopeRef.current.coworkerKey !== variables.coworkerKey
      ) {
        return;
      }
      queryClient.setQueryData<{ threads: CoworkerThreadView[] }>(
        ['coworker-chat', 'threads', variables.orgId, variables.coworkerKey],
        (prev) => ({
          threads: [thread, ...(prev?.threads ?? []).filter((item) => item.id !== thread.id)],
        }),
      );
      if (variables.channelId) {
        queryClient.setQueryData<{ threads: CoworkerThreadView[] }>(
          ['coworker-chat', 'threads', variables.orgId, variables.coworkerKey, variables.channelId],
          (prev) => ({
            threads: [thread, ...(prev?.threads ?? []).filter((item) => item.id !== thread.id)],
          }),
        );
      }
      // If the user switched channels while createThread was in flight, keep the cache updated
      // without hijacking the newly selected channel's active thread.
      if ((variables.channelId ?? null) !== activeChannelIdRef.current) {
        onThreadCreatedRef.current?.(thread);
        return;
      }
      hydratedThreadRef.current = thread.id;
      minEventsUpdateCountRef.current = null;
      appliedEventsRef.current = null;
      pendingServerResyncThreadRef.current = null;
      activeThreadIdRef.current = thread.id;
      lastSyncedThreadIdRef.current = thread.id;
      lastSyncedDraftNewRef.current = false;
      if (!variables.channelId) {
        writeLastActiveVyThreadId(variables.orgId, thread.id);
      }
      if (!isControlledThread) {
        setInternalDraftNewThread(false);
        setInternalActiveThreadId(thread.id);
      }
      onSelectThreadRef.current?.(thread.id);
      onThreadCreatedRef.current?.(thread);
      setChatState(createInitialChatState());
      setChatScope({ orgId: variables.orgId, threadId: thread.id });
      setActionError(null);
      setTurnErrorCode(null);
      setInterruptedNotice(false);
    },
    onError: (err, variables) => {
      if (
        isAbortError(err) ||
        variables.signal.aborted ||
        scopeVersionRef.current !== variables.scopeVersion ||
        activeScopeRef.current.orgId !== variables.orgId ||
        activeScopeRef.current.coworkerKey !== variables.coworkerKey
      ) {
        return;
      }
      const code = errorCodeOf(err);
      if (code && PROMOTABLE_STATUS_CODES.has(code)) {
        setTurnErrorCode(code);
      } else {
        setActionError(err);
      }
    },
  });

  const interruptMutation = useMutation({
    mutationFn: async (input: { threadId: string; runId?: string | undefined }) =>
      interruptRun({
        orgId,
        orgSlug: slug,
        coworkerKey: VY_COWORKER_KEY,
        threadId: input.threadId,
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
      }),
  });

  const handleSelectThread = (threadId: string) => {
    onChatActivityRef.current?.();
    if (threadId === effectiveActiveThreadId && !draftNewThread) return;
    scopeVersionRef.current += 1;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    hydratedThreadRef.current = null;
    minEventsUpdateCountRef.current = null;
    appliedEventsRef.current = null;
    pendingServerResyncThreadRef.current = null;
    clearPendingAttachmentsState();
    threadSelectedAtRef.current = Date.now();
    void queryClient.invalidateQueries({ queryKey: ['coworker-chat', 'attachments', orgId, threadId] });
    isStreamingRef.current = false;
    setIsStreaming(false);
    setActivePromptSnippet(null);
    lastSyncedThreadIdRef.current = threadId;
    lastSyncedDraftNewRef.current = false;
    if (!activeChannelIdRef.current) {
      writeLastActiveVyThreadId(orgId, threadId);
    }
    if (!isControlledThread) {
      setInternalDraftNewThread(false);
      setInternalActiveThreadId(threadId);
    }
    onSelectThreadRef.current?.(threadId);
    const cachedState = readCachedChatStateForThread(queryClient, orgId, threadId);
    setChatState(cachedState ?? createInitialChatState());
    setChatScope({ orgId, threadId });
    setActionError(null);
    setTurnErrorCode(null);
    setInterruptedNotice(false);
  };

  const handleStartNewThread = () => {
    onChatActivityRef.current?.();
    scopeVersionRef.current += 1;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    hydratedThreadRef.current = null;
    minEventsUpdateCountRef.current = null;
    appliedEventsRef.current = null;
    pendingServerResyncThreadRef.current = null;
    clearPendingAttachmentsState();
    isStreamingRef.current = false;
    setIsStreaming(false);
    setActivePromptSnippet(null);
    lastSyncedThreadIdRef.current = null;
    lastSyncedDraftNewRef.current = true;
    if (!isControlledThread) {
      setInternalDraftNewThread(true);
      setInternalActiveThreadId(null);
    }
    onNewThreadRef.current?.();
    setChatState(createInitialChatState());
    setChatScope({ orgId, threadId: null });
    setActionError(null);
    setTurnErrorCode(null);
    setInterruptedNotice(false);
    textareaRef.current?.focus({ preventScroll: true });
  };

  const formatValidationIssue = useCallback(
    (issue: VyAttachmentValidationIssue): string => {
      switch (issue.code) {
        case 'empty':
          return t('attachments.emptyFile', { name: issue.filename });
        case 'unsupportedType':
          return t('attachments.unsupportedType', { name: issue.filename });
        case 'tooLarge':
          return t('attachments.tooLarge', { name: issue.filename, maxMb: String(issue.maxMb) });
        case 'maxCount':
          return t('attachments.maxCountReached', { max: String(issue.maxCount) });
      }
    },
    [t],
  );

  const ensureThreadForAttachment = useCallback(
    async (initialTitle: string, scopeVersion: number): Promise<string> => {
      if (activeThreadIdRef.current) return activeThreadIdRef.current;
      if (creatingThreadPromiseRef.current) return creatingThreadPromiseRef.current;
      // Tie thread creation to a panel-scope controller rather than a single upload batch so concurrent
      // attachment batches sharing this promise are never aborted by an unrelated batch's lifecycle.
      const controller = new AbortController();
      threadCreateControllerRef.current = controller;
      const promise = createThreadMutation
        .mutateAsync({
          title: initialTitle.slice(0, 80),
          ...(activeChannelIdRef.current ? { channelId: activeChannelIdRef.current } : {}),
          orgId,
          coworkerKey: VY_COWORKER_KEY,
          signal: controller.signal,
          scopeVersion,
        })
        .then((created) => {
          activeThreadIdRef.current = created.thread.id;
          return created.thread.id;
        })
        .finally(() => {
          if (threadCreateControllerRef.current === controller) {
            threadCreateControllerRef.current = null;
          }
          if (creatingThreadPromiseRef.current === promise) {
            creatingThreadPromiseRef.current = null;
          }
        });
      creatingThreadPromiseRef.current = promise;
      return promise;
    },
    [createThreadMutation, orgId],
  );

  const handleAttachFiles = useCallback(
    async (files: readonly File[]) => {
      if (files.length === 0 || isStreaming || status !== 'ready' || coworkersQuery.data?.enabled !== true) return;
      const currentCount = pendingAttachmentsRef.current.length;
      const { accepted, issues } = validateVyAttachmentBatch(files, currentCount, VY_ATTACHMENT_MAX_PER_TURN);
      if (issues.length > 0) {
        const msg = formatValidationIssue(issues[0]!);
        setAttachmentErrorText(msg);
        setAttachmentLiveAnnouncement(msg);
      } else {
        setAttachmentErrorText(null);
      }
      if (accepted.length === 0) return;

      const uploadScopeVersion = scopeVersionRef.current;
      const uploadOrgId = orgId;
      const pendingItems: Array<{ localId: string; file: File; controller: AbortController }> = accepted.map((file) => {
        const localId = `att-${createIdempotencyKey()}`;
        const previewUrl = safeCreatePreviewUrl(file);
        if (previewUrl) previewUrlsRef.current.set(localId, previewUrl);
        const controller = new AbortController();
        uploadControllersRef.current.set(localId, controller);
        return { localId, file, controller };
      });

      setPendingAttachments((prev) => [
        ...prev,
        ...pendingItems.map(({ localId, file }) => ({
          localId,
          serverId: null,
          filename: (file.name || '').trim() || 'attachment',
          contentType: file.type || 'application/octet-stream',
          sizeBytes: file.size,
          status: 'uploading' as const,
          previewUrl: previewUrlsRef.current.get(localId) ?? null,
          suggestedWorkflows: [],
          errorText: null,
        })),
      ]);

      let threadId: string;
      try {
        threadId = await ensureThreadForAttachment(
          pendingItems[0]!.file.name || 'attachment',
          uploadScopeVersion,
        );
      } catch (err) {
        if (isAbortError(err) || scopeVersionRef.current !== uploadScopeVersion) return;
        const msg = errorMessage(err);
        const code = errorCodeOf(err);
        if (code && PROMOTABLE_STATUS_CODES.has(code)) {
          setTurnErrorCode(code);
        } else {
          setAttachmentErrorText(msg);
          setAttachmentLiveAnnouncement(msg);
        }
        const failedIds = new Set(pendingItems.map((item) => item.localId));
        for (const item of pendingItems) {
          uploadControllersRef.current.delete(item.localId);
          safeRevokePreviewUrl(previewUrlsRef.current.get(item.localId) ?? null);
          previewUrlsRef.current.delete(item.localId);
        }
        setPendingAttachments((prev) => prev.filter((item) => !failedIds.has(item.localId)));
        return;
      }

      if (scopeVersionRef.current !== uploadScopeVersion || activeScopeRef.current.orgId !== uploadOrgId) return;

      for (const { localId, file, controller } of pendingItems) {
        enqueueUploadTask(async () => {
          if (
            controller.signal.aborted ||
            removedLocalIdsRef.current.has(localId) ||
            scopeVersionRef.current !== uploadScopeVersion ||
            activeScopeRef.current.orgId !== uploadOrgId
          ) {
            uploadControllersRef.current.delete(localId);
            return;
          }
          try {
            const { attachment } = await uploadCoworkerAttachment({
              orgId: uploadOrgId,
              orgSlug: slug,
              threadId,
              file,
              signal: controller.signal,
            });
            // If user removed the chip while the upload was already in flight on the server, delete the persisted row.
            if (removedLocalIdsRef.current.has(localId)) {
              removedLocalIdsRef.current.delete(localId);
              void deleteCoworkerAttachment({
                orgId: uploadOrgId,
                orgSlug: slug,
                threadId,
                attachmentId: attachment.id,
              }).catch(() => {
                // Ignore best-effort cleanup error if already gone.
              });
              void queryClient.invalidateQueries({ queryKey: ['coworker-chat', 'attachments', uploadOrgId, threadId] });
              return;
            }
            if (
              controller.signal.aborted ||
              scopeVersionRef.current !== uploadScopeVersion ||
              activeScopeRef.current.orgId !== uploadOrgId
            ) {
              return;
            }
            setPendingAttachments((prev) =>
              prev
                .filter((item) => item.localId === localId || item.serverId !== attachment.id)
                .map((item) =>
                  item.localId === localId
                    ? {
                        ...item,
                        serverId: attachment.id,
                        filename: attachment.filename,
                        contentType: attachment.contentType,
                        sizeBytes: attachment.sizeBytes,
                        status: attachment.extractionStatus,
                        suggestedWorkflows: attachment.suggestedWorkflows,
                        errorText: null,
                      }
                    : item,
                ),
            );
            setAttachmentLiveAnnouncement(t('attachments.announceUploaded', { name: attachment.filename }));
            void queryClient.invalidateQueries({ queryKey: ['coworker-chat', 'attachments', uploadOrgId, threadId] });
            onAttachmentsMutatedRef.current?.();
          } catch (err) {
            if (
              removedLocalIdsRef.current.has(localId) ||
              isAbortError(err) ||
              controller.signal.aborted ||
              scopeVersionRef.current !== uploadScopeVersion ||
              activeScopeRef.current.orgId !== uploadOrgId
            ) {
              removedLocalIdsRef.current.delete(localId);
              return;
            }
            const code = errorCodeOf(err);
            const msg = errorMessage(err);
            if (code && PROMOTABLE_STATUS_CODES.has(code)) {
              setTurnErrorCode(code);
              setPendingAttachments((prev) => prev.filter((item) => item.localId !== localId));
              return;
            }
            setAttachmentErrorText(msg);
            setAttachmentLiveAnnouncement(msg);
            setPendingAttachments((prev) =>
              prev.map((item) =>
                item.localId === localId
                  ? {
                      ...item,
                      status: 'failed',
                      errorText: msg,
                    }
                  : item,
              ),
            );
          } finally {
            uploadControllersRef.current.delete(localId);
          }
        });
      }
    },
    [
      isStreaming,
      status,
      coworkersQuery.data?.enabled,
      formatValidationIssue,
      orgId,
      ensureThreadForAttachment,
      enqueueUploadTask,
      slug,
      t,
      queryClient,
    ],
  );

  const handleRemoveAttachment = useCallback(
    async (localId: string) => {
      const target = pendingAttachmentsRef.current.find((item) => item.localId === localId);
      if (!target) return;
      // Keep an in-flight upload unmarked for abort so if the server already stored the row we delete its returned ID;
      // queued tasks check removedLocalIdsRef before starting and skip the POST entirely.
      if (target.serverId === null && uploadControllersRef.current.has(localId)) {
        removedLocalIdsRef.current.add(localId);
      }
      const previewUrl = previewUrlsRef.current.get(localId) ?? null;
      if (previewUrl) {
        safeRevokePreviewUrl(previewUrl);
        previewUrlsRef.current.delete(localId);
      }
      setPendingAttachments((prev) => prev.filter((item) => item.localId !== localId));
      setAttachmentErrorText(null);
      setAttachmentLiveAnnouncement(t('attachments.announceRemoved', { name: target.filename }));

      const threadId = activeThreadIdRef.current;
      if (target.serverId && threadId) {
        try {
          await deleteCoworkerAttachment({
            orgId,
            orgSlug: slug,
            threadId,
            attachmentId: target.serverId,
          });
          void queryClient.invalidateQueries({ queryKey: ['coworker-chat', 'attachments', orgId, threadId] });
          onAttachmentsMutatedRef.current?.();
        } catch (err) {
          if (!isAbortError(err)) {
            setAttachmentErrorText(errorMessage(err));
          }
        }
      }
    },
    [orgId, slug, t, queryClient],
  );

  const handleDispatchAttachment = useCallback(
    async (attachmentId: string, target: CoworkerAttachmentWorkflowTarget) => {
      const threadId = activeThreadIdRef.current;
      if (!threadId) return;
      const key = `${attachmentId}:${target}`;
      setDispatchingKey(key);
      setAttachmentErrorText(null);
      try {
        const dispatchResponse = await dispatchCoworkerAttachment({
          orgId,
          orgSlug: slug,
          threadId,
          attachmentId,
          target,
        });
        if (dispatchResponse.result.status === 'pending' && !dispatchResponse.result.fileId) {
          const pendingNotice = errorMessage(new ApiError('ATTACHMENT_EXTRACTING', 409, null));
          setAttachmentErrorText(pendingNotice);
          setAttachmentLiveAnnouncement(pendingNotice);
          return;
        }
        setDispatchedTargets((prev) => ({ ...prev, [attachmentId]: target }));
        const targetLabel = t(`attachments.workflowTargets.${target}`);
        const matching =
          pendingAttachmentsRef.current.find((item) => item.serverId === attachmentId)?.filename ??
          threadAttachmentsById.get(attachmentId)?.filename ??
          '';
        const notice = t('attachments.announceDispatchSuccess', {
          name: matching || targetLabel,
          target: targetLabel,
        });
        setAttachmentLiveAnnouncement(notice);
        toast(notice, 'success');
      } catch (err) {
        if (!isAbortError(err)) {
          const msg = errorMessage(err);
          setAttachmentErrorText(msg);
          setAttachmentLiveAnnouncement(msg);
        }
      } finally {
        setDispatchingKey((prev) => (prev === key ? null : prev));
      }
    },
    [orgId, slug, t, threadAttachmentsById],
  );

  const schedulePostSendEventsResync = (
    targetOrgId: string,
    targetCoworkerKey: ChatCoworkerKey,
    targetThreadId: string,
  ) => {
    if (activeScopeRef.current.orgId !== targetOrgId || activeThreadIdRef.current !== targetThreadId) return;
    const eventsQueryKey = ['coworker-chat', 'events', targetOrgId, targetCoworkerKey, targetThreadId] as const;
    const currentUpdateCount = queryClient.getQueryState(eventsQueryKey)?.dataUpdateCount ?? 0;
    minEventsUpdateCountRef.current = { threadId: targetThreadId, minCount: currentUpdateCount + 1 };
    pendingServerResyncThreadRef.current = null;
    hydratedThreadRef.current = null;
    void queryClient.invalidateQueries({ queryKey: eventsQueryKey });
    // Trigger a render so eventsQuery re-evaluates `enabled` immediately even when isStreaming is already false (e.g. after handleInterrupt) (#13280).
    setEventsResyncTick((n) => n + 1);
  };

  const handleInterrupt = async () => {
    const threadId = effectiveActiveThreadId;
    const interruptOrgId = orgId;
    const runId = chatState.activeRunId ?? undefined;
    const needsHistoryResync = threadId !== null && pendingServerResyncThreadRef.current === threadId;
    scopeVersionRef.current += 1;
    const interruptScopeVersion = scopeVersionRef.current;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    isStreamingRef.current = false;
    setIsStreaming(false);
    setActivePromptSnippet(null);
    setInterruptedNotice(true);
    setChatState((prev) =>
      applyStreamEventToChatState(prev, {
        type: 'session.status_idle',
        sessionId: threadId ?? '',
        ...(runId !== undefined ? { runId } : {}),
      }),
    );
    if (!threadId) return;
    hydratedAttachmentsThreadRef.current = null;
    threadSelectedAtRef.current = Date.now();
    void queryClient.invalidateQueries({ queryKey: ['coworker-chat', 'attachments', interruptOrgId, threadId] });
    if (!needsHistoryResync) {
      // Mark events stale before awaiting interruptMutation so switching threads mid-interrupt still revalidates (#13507).
      void queryClient.invalidateQueries({
        queryKey: ['coworker-chat', 'events', interruptOrgId, VY_COWORKER_KEY, threadId],
        exact: true,
        refetchType: 'none',
      });
    }
    try {
      await interruptMutation.mutateAsync({ threadId, runId });
    } catch {
      // Stream is already aborted client-side; ignore transient interrupt race.
    }
    if (
      scopeVersionRef.current !== interruptScopeVersion ||
      activeScopeRef.current.orgId !== interruptOrgId ||
      activeThreadIdRef.current !== threadId
    ) {
      return;
    }
    if (needsHistoryResync) {
      // User interrupted a turn sent before initial server history loaded: recover earlier history now (#13280).
      schedulePostSendEventsResync(interruptOrgId, VY_COWORKER_KEY, threadId);
    }
  };

  const runSubmitMessage = async (input: {
    trimmed: string;
    overrideText: string | undefined;
    readyAttachments: Array<PendingVyAttachment & { serverId: string }>;
    forceThreadId?: string | undefined;
    onAccepted?: ((accepted: boolean) => void) | undefined;
  }) => {
    const { trimmed, overrideText, readyAttachments, forceThreadId, onAccepted } = input;
    let settledAccepted = false;
    const settleAccepted = (ok: boolean) => {
      if (!settledAccepted) {
        settledAccepted = true;
        onAccepted?.(ok);
      }
    };
    const attachmentIds = readyAttachments.map((item) => item.serverId);
    const sentPills: MessageAttachmentPill[] = readyAttachments.map((item) => ({
      id: item.serverId,
      filename: item.filename,
      contentType: item.contentType,
      sizeBytes: item.sizeBytes,
      extractionStatus: item.status === 'image_no_text' ? 'image_no_text' : 'ready',
      suggestedWorkflows: item.suggestedWorkflows,
    }));

    if (!overrideText) setDraftText('');
    setActionError(null);
    setAttachmentErrorText(null);
    setTurnErrorCode(null);
    setInterruptedNotice(false);
    setActivePromptSnippet(formatBackgroundPromptLabel(trimmed || sentPills[0]?.filename || ''));
    isStreamingRef.current = true;
    setIsStreaming(true);

    if (attachmentIds.length > 0) {
      const sentLocalIds = new Set(readyAttachments.map((item) => item.localId));
      setPendingAttachments((prev) => prev.filter((item) => !sentLocalIds.has(item.localId)));
    }

    const controller = new AbortController();
    streamAbortRef.current = controller;
    const submitScopeVersion = scopeVersionRef.current;
    const submitOrgId = orgId;
    const submitCoworkerKey = VY_COWORKER_KEY;
    let localMessageId: string | null = null;
    let receivedStreamEvent = false;

    const revokeSentPreviews = () => {
      for (const item of readyAttachments) {
        const previewUrl = previewUrlsRef.current.get(item.localId) ?? null;
        if (previewUrl) {
          safeRevokePreviewUrl(previewUrl);
          previewUrlsRef.current.delete(item.localId);
        }
      }
    };

    let hadServerHydration = false;
    let submittedThreadId: string | null = null;
    try {
      let threadId = forceThreadId ?? activeThreadIdRef.current;
      let createdNewThread = false;
      if (!threadId) {
        const created = await createThreadMutation.mutateAsync({
          title: (trimmed || sentPills[0]?.filename || '').slice(0, 80),
          ...(activeChannelIdRef.current ? { channelId: activeChannelIdRef.current } : {}),
          orgId: submitOrgId,
          coworkerKey: submitCoworkerKey,
          signal: controller.signal,
          scopeVersion: submitScopeVersion,
        });
        if (controller.signal.aborted || scopeVersionRef.current !== submitScopeVersion) {
          settleAccepted(false);
          return;
        }
        threadId = created.thread.id;
        createdNewThread = true;
      }

      submittedThreadId = threadId;
      if (!activeChannelIdRef.current) {
        writeLastActiveVyThreadId(submitOrgId, threadId);
      }
      const eventsQueryKey = ['coworker-chat', 'events', submitOrgId, submitCoworkerKey, threadId] as const;
      hadServerHydration = createdNewThread || hydratedThreadRef.current === threadId;
      if (!hadServerHydration) {
        // Abort any pre-send in-flight listEvents request so a slow pre-turn response cannot resolve
        // after this turn finishes and hide the newly sent message (#13280).
        pendingServerResyncThreadRef.current = threadId;
        void queryClient.cancelQueries({ queryKey: eventsQueryKey });
      }

      // Lock thread hydration during streaming so an in-flight listEvents response cannot overwrite the live turn (#13280).
      hydratedThreadRef.current = threadId;
      if (hadServerHydration) {
        // Mark the hydrated snapshot stale BEFORE streaming starts so leaving or aborting mid-stream
        // still triggers canonical server revalidation when returning within the 60s staleTime (#13507).
        void queryClient.invalidateQueries({ queryKey: eventsQueryKey, exact: true, refetchType: 'none' });
      }

      localMessageId = `user-${createIdempotencyKey()}`;
      const optimisticUserEvent: CoworkerStreamEvent = {
        type: 'agent.message',
        sessionId: threadId,
        messageId: localMessageId,
        role: 'user',
        text: trimmed,
        createdAt: new Date().toISOString(),
      };
      const turnStreamEvents: CoworkerStreamEvent[] = [];
      traceHandoffRef.current = { open: false, focused: false };
      setChatScope({ orgId: submitOrgId, threadId });
      setChatState((prev) => ({
        ...prev,
        running: true,
        streamError: null,
        streamingTools: undefined,
        messages: [
          ...prev.messages,
          {
            id: localMessageId!,
            role: 'user',
            text: trimmed,
            tainted: false,
            ...(sentPills.length > 0 ? { attachments: sentPills } : {}),
          },
        ],
      }));

      for await (const event of streamMessage({
        orgId: submitOrgId,
        orgSlug: slug,
        coworkerKey: submitCoworkerKey,
        threadId,
        text: trimmed,
        ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        signal: controller.signal,
      })) {
        if (controller.signal.aborted || scopeVersionRef.current !== submitScopeVersion) break;
        if (!receivedStreamEvent) {
          receivedStreamEvent = true;
          revokeSentPreviews();
          settleAccepted(true);
        }
        turnStreamEvents.push(event);
        setChatState((prev) => applyStreamEventToChatState(prev, event));
        if (event.type === 'session.error' && PROMOTABLE_STATUS_CODES.has(event.code)) {
          setTurnErrorCode(event.code);
        }
      }

      if (receivedStreamEvent) {
        revokeSentPreviews();
      }
      if (!controller.signal.aborted && scopeVersionRef.current === submitScopeVersion) {
        settleAccepted(true);
        void queryClient.invalidateQueries({ queryKey: ['coworker-chat', 'threads', submitOrgId, submitCoworkerKey] });
        if (hadServerHydration) {
          // Optimistically append the completed text-only turn into the in-memory events cache so switching away
          // and back renders the turn immediately at 0ms, then mark invalidated without refetching mid-session
          // so remounting or re-selecting reconciles canonical server events & updates IndexedDB (#13280, #13507).
          // Skip optimistic append when attachments were sent so canonical framed attachment envelopes come from server.
          if (
            sentPills.length === 0 &&
            turnStreamEvents.length > 0 &&
            !turnStreamEvents.some((ev) => ev.type === 'session.error')
          ) {
            const hasEchoedUserMessage = turnStreamEvents.some(
              (ev) => ev.type === 'agent.message' && ev.role === 'user',
            );
            const optimisticDelta =
              trimmed !== '' && !hasEchoedUserMessage
                ? [optimisticUserEvent, ...turnStreamEvents]
                : turnStreamEvents;
            queryClient.setQueryData<CoworkerEventsPage>(eventsQueryKey, (prev) => ({
              events: [...(prev?.events ?? []), ...optimisticDelta],
              nextCursor: prev?.nextCursor ?? null,
            }));
          }
          void queryClient.invalidateQueries({ queryKey: eventsQueryKey, exact: true, refetchType: 'none' });
        } else {
          // Sent while initial server history was still revalidating: unlock after the stream and
          // fetch full server events without ever replaying the pre-send snapshot (#13280).
          schedulePostSendEventsResync(submitOrgId, submitCoworkerKey, threadId);
        }
        if (attachmentIds.length > 0) {
          void queryClient.invalidateQueries({ queryKey: ['coworker-chat', 'attachments', submitOrgId, threadId] });
        }
      } else {
        settleAccepted(false);
      }
    } catch (err) {
      settleAccepted(false);
      if (!isAbortError(err) && !controller.signal.aborted && scopeVersionRef.current === submitScopeVersion) {
        const code = errorCodeOf(err);
        const isPromotableStatus = code !== null && PROMOTABLE_STATUS_CODES.has(code);
        // If /messages failed before any stream event arrived, the kernel has not linked the attachments;
        // restore chips (keeping existing preview URLs intact) and composer draft text on transient failures
        // so the user does not lose their uploads or message.
        if (!receivedStreamEvent) {
          if (localMessageId !== null) {
            const dropId = localMessageId;
            setChatState((prev) => ({
              ...prev,
              running: false,
              messages: prev.messages.filter((m) => m.id !== dropId),
            }));
          }
          if (readyAttachments.length > 0) {
            setPendingAttachments((prev) => {
              const existingIds = new Set(prev.map((item) => item.serverId).filter(Boolean));
              const additions = readyAttachments.filter((item) => !existingIds.has(item.serverId));
              return [...additions, ...prev].slice(0, VY_ATTACHMENT_MAX_PER_TURN);
            });
          }
          if (trimmed !== '' && !isPromotableStatus) {
            if (!overrideText) {
              setDraftText((prev) => (prev === '' ? trimmed : prev));
            } else {
              onSubmitFailedRef.current?.(trimmed);
            }
          }
        }
        if (submittedThreadId !== null) {
          if (!hadServerHydration) {
            // Stream failed (before or after first event) while initial server history was unhydrated:
            // run post-send recovery so earlier thread history is never stranded (#13280).
            schedulePostSendEventsResync(submitOrgId, submitCoworkerKey, submittedThreadId);
          } else if (receivedStreamEvent) {
            void queryClient.invalidateQueries({
              queryKey: ['coworker-chat', 'events', submitOrgId, submitCoworkerKey, submittedThreadId],
              refetchType: 'none',
            });
          }
        }
        if (isPromotableStatus) {
          setTurnErrorCode(code);
        } else {
          setActionError(err);
        }
      }
    } finally {
      settleAccepted(false);
      if (streamAbortRef.current === controller) {
        streamAbortRef.current = null;
        isStreamingRef.current = false;
        setIsStreaming(false);
        setActivePromptSnippet(null);
      }
    }
  };

  const submitMessage = (overrideText?: string): boolean => {
    const trimmed = (overrideText ?? draftText).trim();
    const currentPending = pendingAttachmentsRef.current;
    const hasBusyAttachments = currentPending.some((item) => item.status === 'uploading' || item.status === 'pending');
    if (hasBusyAttachments) {
      const waitMsg = t('attachments.waitForExtract');
      setAttachmentErrorText(waitMsg);
      setAttachmentLiveAnnouncement(waitMsg);
      return false;
    }
    const readyAttachments = currentPending.filter(
      (item): item is PendingVyAttachment & { serverId: string } =>
        item.serverId !== null && (item.status === 'ready' || item.status === 'image_no_text'),
    );

    if (
      (trimmed === '' && readyAttachments.length === 0) ||
      isStreamingRef.current ||
      status !== 'ready' ||
      coworkersQuery.data?.enabled !== true
    ) {
      return false;
    }
    if (readyAttachments.length > 0 && utf8ByteLength(trimmed) > VY_ATTACHMENT_USER_TEXT_MAX_BYTES) {
      const msg = t('attachments.textTooLongWithAttachments');
      setAttachmentErrorText(msg);
      setAttachmentLiveAnnouncement(msg);
      return false;
    }

    onChatActivityRef.current?.();
    void runSubmitMessage({ trimmed, overrideText, readyAttachments });
    return true;
  };

  const handleComposerFocus = useCallback(() => {
    if (programmaticFocusRef.current) return;
    onChatActivityRef.current?.();
  }, []);

  const handleSubmit = (event?: FormEvent<HTMLFormElement>) => {
    event?.preventDefault();
    void submitMessage();
  };

  const isReady = status === 'ready' && coworkersQuery.data?.enabled === true;
  const isChatLoading = status === 'loading' && !coworkersQuery.isError && canQueryCoworkers;
  const hasBusyAttachments = pendingAttachments.some((item) => item.status === 'uploading' || item.status === 'pending');
  const hasReadyAttachments = pendingAttachments.some(
    (item) => item.serverId !== null && (item.status === 'ready' || item.status === 'image_no_text'),
  );
  const canSendComposer =
    !createThreadMutation.isPending &&
    !hasBusyAttachments &&
    (draftText.trim() !== '' || hasReadyAttachments);

  useEffect(() => {
    onReadyChange?.(isReady);
  }, [isReady, onReadyChange]);

  useEffect(() => {
    onLoadingChangeRef.current?.(isChatLoading);
  }, [isChatLoading]);

  useEffect(() => {
    onStreamingChange?.(isStreaming);
  }, [isStreaming, onStreamingChange]);

  useEffect(() => {
    onBackgroundStatusChangeRef.current?.({
      running: isStreaming,
      label: isStreaming ? activePromptSnippet : null,
    });
  }, [isStreaming, activePromptSnippet]);

  useEffect(() => {
    onAttachmentsStateChangeRef.current?.({
      pending: pendingAttachments,
      errorText: attachmentErrorText,
      liveAnnouncement: attachmentLiveAnnouncement,
      dispatchedTargets,
      dispatchingKey,
      installedModules: orgInstalledModules,
    });
  }, [
    pendingAttachments,
    attachmentErrorText,
    attachmentLiveAnnouncement,
    dispatchedTargets,
    dispatchingKey,
    orgInstalledModules,
  ]);

  useImperativeHandle(
    ref,
    () => ({
      submitMessage: (text?: string) => submitMessage(text),
      canSendNow: (): boolean => !isStreamingRef.current && status === 'ready' && coworkersQuery.data?.enabled === true,
      sendToThread: (threadId: string, text: string): Promise<boolean> => {
        const trimmed = text.trim();
        if (!trimmed) return Promise.resolve(false);
        if (isStreamingRef.current || status !== 'ready' || coworkersQuery.data?.enabled !== true) {
          return Promise.resolve(false);
        }
        if (activeThreadIdRef.current !== threadId || draftNewThread) {
          handleSelectThread(threadId);
          activeThreadIdRef.current = threadId;
        }
        onChatActivityRef.current?.();
        return new Promise<boolean>((resolve) => {
          void runSubmitMessage({
            trimmed,
            overrideText: trimmed,
            readyAttachments: [],
            forceThreadId: threadId,
            onAccepted: resolve,
          });
        });
      },
      revealLatest: (threadId: string) => setRevealThreadId(threadId),
      interrupt: () => void handleInterrupt(),
      attachFiles: (files: readonly File[]) => void handleAttachFiles(files),
      removeAttachment: (localId: string) => void handleRemoveAttachment(localId),
      dispatchAttachment: (attachmentId: string, target: CoworkerAttachmentWorkflowTarget) =>
        void handleDispatchAttachment(attachmentId, target),
    }),
    [submitMessage, handleSelectThread, draftNewThread, status, coworkersQuery.data?.enabled, runSubmitMessage, handleInterrupt, handleAttachFiles, handleRemoveAttachment, handleDispatchAttachment],
  );

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229 && !event.shiftKey && !isImeComposing(event)) {
      event.preventDefault();
      void submitMessage();
    }
  };

  const renderStatusMessage = () => {
    switch (status) {
      case 'noPermission':
        return t('states.noPermission', { name: selectedName });
      case 'aiOff':
        return t('states.aiOff');
      case 'budgetStop':
        return t('states.budgetStop', { name: selectedName });
      case 'unconfigured':
        return t('states.unconfigured');
      case 'killSwitch':
        return t('states.killSwitch');
      case 'oauthRequired':
        return t('states.oauthRequired');
      case 'coworkerInactive':
        return t('states.coworkerInactive', { name: selectedName });
      case 'loading':
      case 'ready':
        return null;
    }
  };

  const blockedMessage = renderStatusMessage();
  const isWorkspace = layout === 'workspace';
  const threadListLoading = threadsQuery.isLoading && canQueryChatData;
  const canCreateThread = isReady && !createThreadMutation.isPending;
  // Fail closed for external sidebars when Vy is blocked/unauthorized even if parallel threadsQuery errored or had cache.
  const exposedThreads = canQueryChatData ? threads : EMPTY_THREADS;
  const exposedThreadsError = isReady && threadsQuery.isError ? threadsQuery.error : null;

  useEffect(() => {
    onThreadsChangeRef.current?.({
      threads: exposedThreads,
      isLoading: threadListLoading,
      isError: exposedThreadsError !== null,
      error: exposedThreadsError,
      canCreate: canCreateThread,
    });
  }, [exposedThreads, threadListLoading, exposedThreadsError, canCreateThread]);

  const chatStateMatchesScope =
    chatScope.orgId === orgId && chatScope.threadId === effectiveActiveThreadId;
  const displayedChatState: CoworkerChatState = isStreaming
    ? chatState
    : effectiveActiveThreadId === null
      ? createInitialChatState()
      : chatStateMatchesScope
        ? chatState
        : (cachedReplayedState ?? createInitialChatState());

  const hasCachedEvents = eventsQuery.data !== undefined;
  const eventsLoading =
    eventsQuery.isLoading &&
    !hasCachedEvents &&
    canQueryChatData &&
    effectiveActiveThreadId !== null &&
    !isStreaming &&
    hydratedThreadRef.current !== effectiveActiveThreadId &&
    displayedChatState.messages.length === 0;
  const eventsRevalidating =
    !eventsLoading &&
    eventsQuery.isFetching &&
    hasCachedEvents &&
    canQueryChatData &&
    effectiveActiveThreadId !== null &&
    !isStreaming &&
    hydratedThreadRef.current !== effectiveActiveThreadId;

  const shownMessageCount = displayedChatState.messages.length;
  useEffect(() => {
    if (revealThreadId === null || revealThreadId !== effectiveActiveThreadId || shownMessageCount === 0) return;
    const transcript = transcriptRef.current;
    if (transcript) transcript.scrollTop = transcript.scrollHeight;
    setRevealThreadId(null);
  }, [revealThreadId, effectiveActiveThreadId, shownMessageCount]);

  const isEmptyTranscript =
    displayedChatState.messages.length === 0 && displayedChatState.streamingText === '' && !isStreaming;
  const actionErrorCode = actionError !== null ? errorCodeOf(actionError) : null;

  const transcriptInner = eventsLoading ? (
    <div className="space-y-2" data-testid="coworker-chat-history-loading">
      <Skeleton className="h-4 w-3/4" />
      <Skeleton className="h-4 w-1/2" />
    </div>
  ) : isEmptyTranscript ? (
    isWorkspace ? (
      <div
        className="flex h-full min-h-36 flex-col items-center justify-center gap-3 px-2 py-4 text-center"
        data-testid="coworker-chat-empty"
      >
        <div className="flex size-11 items-center justify-center rounded-2xl bg-primary/10 text-primary">
          <NavIcon name="appAi" className="size-5" />
        </div>
        <p className="max-w-md text-sm text-muted-foreground">
          {t('emptyHistory', { name: selectedName })}
        </p>
        {!hideComposer && starterPrompts && starterPrompts.length > 0 ? (
          <div
            className="flex max-w-2xl flex-wrap items-center justify-center gap-2"
            data-testid="vy-workspace-starter-prompts"
          >
            {starterPrompts.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => void submitMessage(item.prompt)}
                disabled={isStreaming || createThreadMutation.isPending}
                data-testid={`vy-starter-prompt-${item.id}`}
                className={cn(
                  'inline-flex items-center rounded-full border border-border bg-background px-3.5 py-2 text-xs font-medium text-foreground shadow-2xs hover:border-primary/40 hover:bg-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none motion-safe:transition-colors disabled:pointer-events-none disabled:opacity-50',
                  PHONE_TARGET,
                )}
              >
                {item.label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    ) : embedded && starterPrompts && starterPrompts.length > 0 ? (
      <div
        className="flex h-full min-h-36 flex-col items-center justify-center gap-3 px-2 py-6 text-center"
        data-testid="coworker-chat-empty"
      >
        <p className="max-w-xs text-xs text-muted-foreground">
          {t('emptyHistory', { name: selectedName })}
        </p>
        <div
          role="group"
          aria-label={starterPromptsAriaLabel}
          data-testid={starterPromptsTestId ?? 'vy-workspace-starter-prompts'}
          className="flex max-w-xs flex-wrap items-center justify-center gap-1.5"
        >
          {starterPrompts.map((item) => (
            <Button
              key={item.id}
              type="button"
              size="xs"
              variant="outline"
              onClick={() => {
                if (onSelectStarterPrompt) {
                  onSelectStarterPrompt(item.prompt);
                } else {
                  void submitMessage(item.prompt);
                }
              }}
              disabled={isStreaming || createThreadMutation.isPending}
              data-testid={`${starterPromptTestIdPrefix ?? 'vy-starter-prompt-'}${item.id}`}
              className={cn('max-md:min-w-11', PHONE_TARGET)}
            >
              {item.label}
            </Button>
          ))}
        </div>
      </div>
    ) : (
      <p className="text-xs text-muted-foreground" data-testid="coworker-chat-empty">
        {t('emptyHistory', { name: selectedName })}
      </p>
    )
  ) : (
    <>
      {displayedChatState.messages.map((message, messageIndex) => {
        if (message.role === 'user') {
          const enrichedPills: MessageAttachmentPill[] = (message.attachments ?? []).map((pill) => {
            const persisted = threadAttachmentsById.get(pill.id);
            if (!persisted) return pill;
            return {
              ...pill,
              sizeBytes: persisted.sizeBytes,
              extractionStatus: persisted.extractionStatus,
              suggestedWorkflows: persisted.suggestedWorkflows,
            };
          });
          return (
            <div
              key={message.id}
              data-testid="coworker-message-user"
              className={cn(
                'relative ml-auto max-w-[85%] bg-primary text-sm text-primary-foreground',
                isWorkspace ? 'rounded-2xl px-3.5 py-2' : 'rounded-xl px-3 py-2',
              )}
            >
              <p className="sr-only">{t('youLabel')}</p>
              {message.text ? (
                <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{message.text}</p>
              ) : enrichedPills.length > 0 ? (
                <p className="text-xs opacity-90">{t('attachments.sentWithoutText')}</p>
              ) : null}
              <VyMessageAttachments
                attachments={enrichedPills}
                slug={slug}
                installedModules={orgInstalledModules}
                dispatchedTargets={dispatchedTargets}
                dispatchingKey={dispatchingKey}
                onDispatch={(attachmentId, target) => void handleDispatchAttachment(attachmentId, target)}
                onNavigate={onClose}
              />
            </div>
          );
        }
        const isCoworkerReply = message.role === 'coworker';
        const entityRefs =
          isCoworkerReply && onOpenEntity
            ? entityRefsOf(message, (entity) => (resolveEntity?.(entity) ?? null) !== null)
            : [];
        // Only the end of the latest turn asks to connect (an older turn may have been answered already), for all its messages.
        const isLatest = messageIndex === displayedChatState.messages.length - 1;
        const connectors =
          isCoworkerReply && isLatest
            ? missingConnectorsOf(
                displayedChatState.messages
                  .slice(displayedChatState.messages.findLastIndex((m) => m.role === 'user') + 1)
                  .flatMap((m) => m.tools ?? []),
              )
            : [];
        return (
          <ProposalSurface
            key={message.id}
            proposed={message.tainted}
            data-testid={message.role === 'system' ? 'coworker-message-system' : 'coworker-message-reply'}
            className="space-y-1.5 p-3"
          >
            <div className="flex items-center justify-between gap-2">
              <Badge variant={message.role === 'system' ? 'outline' : 'proposal'}>
                {message.role === 'system' ? t('systemLabel') : t('aiBadge', { name: selectedName })}
              </Badge>
            </div>
            {isCoworkerReply ? <VyToolTrace steps={message.tools} handoff={isLatest ? traceHandoffRef : undefined} /> : null}
            {message.role === 'system' ? (
              <p className="text-sm whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
                {message.text}
              </p>
            ) : (
              <SafeChatMarkdown text={message.text} />
            )}
            {connectors.map((connector) => (
              <VyInlineConnectCard
                key={connector}
                connector={connector}
                slug={slug}
                installedModules={orgInstalledModules}
                canConnectPersonal={role !== undefined && role !== 'viewer'}
                onNavigate={onClose}
              />
            ))}
            {onOpenEntity && entityRefs.length > 0 ? (
              <div className="flex flex-wrap gap-1.5" data-testid="vy-entity-chips">
                {entityRefs.map((entity) => (
                  <VyEntityChip
                    key={`${entity.type}:${entity.id}`}
                    entity={entity}
                    known={resolveEntity?.(entity) ?? null}
                    onOpen={onOpenEntity}
                  />
                ))}
              </div>
            ) : null}
          </ProposalSurface>
        );
      })}
      {(isStreaming || displayedChatState.streamingText !== '') && (
        <ProposalSurface proposed className="space-y-1.5 p-3" data-testid="coworker-chat-streaming">
          <div className="flex items-center justify-between gap-2">
            <Badge variant="proposal">{t('aiBadge', { name: selectedName })}</Badge>
            {isStreaming && displayedChatState.streamingText !== '' && (
              <span className="text-xs text-muted-foreground">{t('streamingLabel', { name: selectedName })}</span>
            )}
          </div>
          <VyToolTrace steps={displayedChatState.streamingTools} live={isStreaming} handoff={traceHandoffRef} />
          {displayedChatState.streamingText ? (
            <SafeChatMarkdown text={displayedChatState.streamingText} />
          ) : isStreaming ? (
            <p role="status" className="flex items-center gap-2 text-sm text-foreground">
              <span
                aria-hidden="true"
                className="inline-block size-1.5 shrink-0 rounded-full bg-primary animate-pulse motion-reduce:animate-none"
              />
              <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
                {t('streamingLabel', { name: selectedName })}
              </span>
            </p>
          ) : null}
        </ProposalSurface>
      )}
    </>
  );

  const syncingNotice = eventsRevalidating ? (
    <p role="status" data-testid="coworker-chat-syncing" className="text-xs text-muted-foreground">
      {t('syncingHistory')}
    </p>
  ) : null;

  return (
    <section
      aria-label={t('title', { name: selectedName })}
      data-testid="coworker-chat-panel"
      data-coworker={VY_COWORKER_KEY}
      data-chat-status={status}
      data-layout={layout}
      className={cn(isWorkspace || embedded ? 'flex h-full min-h-0 flex-1 flex-col' : 'space-y-3')}
    >
      {/* Vy attribution when rendered standalone (embedded VyDrawer renders attribution in its header) */}
      {!embedded && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CoworkerAttribution
            coworker={VY_COWORKER_KEY}
            name={selectedName}
            role={t('roles.gm')}
            badgeLabel={t('aiBadge', { name: selectedName })}
          />
        </div>
      )}

      {/* Calm non-blocking unavailable state */}
      {blockedMessage ? (
        <div className={cn(isWorkspace ? 'mx-auto w-full max-w-3xl px-4 py-4 md:px-6' : embedded && 'px-4 py-3')}>
          <ProposalSurface
            proposed={false}
            className="space-y-2 p-3"
            data-testid="coworker-chat-status"
            data-status={status}
            id={statusId}
          >
            <p
              className={cn(
                'text-sm',
                status === 'budgetStop' || status === 'killSwitch' ? 'text-destructive' : 'text-muted-foreground',
              )}
            >
              {blockedMessage}
            </p>
          </ProposalSurface>
        </div>
      ) : null}

      {coworkersQuery.isError && !blockedMessage ? (
        <div
          className={cn(isWorkspace ? 'mx-auto w-full max-w-3xl px-4 py-4 md:px-6' : embedded && 'px-4 py-3')}
          data-testid="coworker-chat-load-error"
        >
          <ErrorText>{errorMessage(coworkersQuery.error)}</ErrorText>
        </div>
      ) : null}

      {status === 'loading' && !coworkersQuery.isError && canQueryCoworkers ? (
        <div
          className={cn('space-y-2', isWorkspace ? 'mx-auto w-full max-w-3xl px-4 py-4 md:px-6' : embedded && 'px-4 py-3')}
          data-testid="coworker-chat-loading"
        >
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : null}

      {/* Thread controls and interactive chat area when ready */}
      {status === 'ready' && coworkersQuery.data?.enabled === true && (
        <div className={cn(isWorkspace || embedded ? 'flex min-h-0 flex-1 flex-col' : 'space-y-3')}>
          {!hideThreadBar ? (
            isWorkspace ? (
              <div
                data-testid="coworker-chat-thread-bar"
                className="mx-auto flex w-full max-w-3xl shrink-0 items-center justify-between gap-2 px-4 pt-2 md:px-6"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span
                    className={cn(
                      'shrink-0 text-xs font-medium text-subtle-foreground',
                      (threads.length > 0 || threadListLoading) && 'hidden sm:inline',
                    )}
                  >
                    {t('threadsLabel')}
                  </span>
                  {threadListLoading ? (
                    <Skeleton className="h-7 min-w-0 max-w-40 flex-1" data-testid="coworker-chat-threads-loading" />
                  ) : threads.length > 0 ? (
                    <div
                      className="flex min-w-0 flex-1 flex-nowrap items-center gap-1.5 overflow-x-auto px-1 py-1"
                      role="group"
                      aria-label={t('threadsLabel')}
                      data-testid="coworker-chat-threads"
                    >
                      {threads.map((thread, index) => {
                        const selected = !draftNewThread && effectiveActiveThreadId === thread.id;
                        const label = thread.title?.trim() || t('untitledThread', { index: String(index + 1) });
                        return (
                          <Button
                            key={thread.id}
                            type="button"
                            size="xs"
                            variant={selected ? 'secondary' : 'outline'}
                            aria-pressed={selected}
                            onClick={() => handleSelectThread(thread.id)}
                            data-testid={`coworker-thread-${thread.id}`}
                            className={cn('max-w-44 shrink-0 truncate max-md:min-w-11', PHONE_TARGET)}
                          >
                            <span className="truncate">{label}</span>
                          </Button>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleStartNewThread}
                  disabled={createThreadMutation.isPending}
                  data-testid="coworker-chat-new-thread"
                  className={cn('shrink-0 max-md:min-w-11', PHONE_TARGET)}
                >
                  {t('newThread')}
                </Button>
              </div>
            ) : (
              <>
                <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-subtle-foreground">{t('threadsLabel')}</span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleStartNewThread}
                    disabled={createThreadMutation.isPending}
                    data-testid="coworker-chat-new-thread"
                    className={cn('max-md:min-w-11', PHONE_TARGET)}
                  >
                    {t('newThread')}
                  </Button>
                </div>

                {threadListLoading ? (
                  <Skeleton className="h-9 w-full shrink-0" data-testid="coworker-chat-threads-loading" />
                ) : threads.length > 0 ? (
                  <div
                    className="flex shrink-0 flex-wrap gap-1.5"
                    role="group"
                    aria-label={t('threadsLabel')}
                    data-testid="coworker-chat-threads"
                  >
                    {threads.map((thread, index) => {
                      const selected = !draftNewThread && effectiveActiveThreadId === thread.id;
                      const label = thread.title?.trim() || t('untitledThread', { index: String(index + 1) });
                      return (
                        <Button
                          key={thread.id}
                          type="button"
                          size="xs"
                          variant={selected ? 'secondary' : 'outline'}
                          aria-pressed={selected}
                          onClick={() => handleSelectThread(thread.id)}
                          data-testid={`coworker-thread-${thread.id}`}
                          className={cn('max-w-full truncate max-md:min-w-11', PHONE_TARGET)}
                        >
                          <span className="truncate">{label}</span>
                        </Button>
                      );
                    })}
                  </div>
                ) : null}
              </>
            )
          ) : null}

          {(embedded || !hideThreadBar) && threadsQuery.isError ? (
            <div className={cn('shrink-0', embedded && 'px-4 pt-2')} data-testid="coworker-chat-threads-error">
              <ErrorText>{errorMessage(threadsQuery.error)}</ErrorText>
            </div>
          ) : null}

          {/* Transcript log: user/system as plain text; Vy replies via strictly XSS-safe React Markdown (ADR-0018) */}
          <div
            ref={transcriptRef}
            role="log"
            aria-live="polite"
            aria-label={t('title', { name: selectedName })}
            data-testid="coworker-chat-messages"
            className={cn(
              'relative overflow-y-auto',
              isWorkspace
                ? 'app-shell-scroll min-h-0 flex-1 px-4 py-4 md:px-6'
                : embedded
                  ? 'app-shell-scroll min-h-0 flex-1 space-y-3 px-4 py-3'
                  : 'max-h-80 space-y-2.5 rounded-xl border border-border bg-muted/20 p-3',
            )}
          >
            {isWorkspace ? (
              <div
                data-testid="coworker-chat-stream"
                className={cn(
                  'mx-auto flex w-full max-w-3xl flex-col gap-3',
                  isEmptyTranscript && 'h-full',
                )}
              >
                {transcriptInner}
                {syncingNotice}
              </div>
            ) : (
              <>
                {transcriptInner}
                {syncingNotice}
              </>
            )}
          </div>

          <div
            className={cn(
              isWorkspace
                ? 'shrink-0 px-4 pt-1.5 pb-2 md:px-6 md:pb-3'
                : embedded
                  ? 'shrink-0'
                  : 'space-y-2',
            )}
          >
            <div
              className={cn(
                isWorkspace
                  ? 'mx-auto w-full max-w-3xl space-y-1.5'
                  : embedded
                    ? 'space-y-2 px-4 pb-2 empty:hidden'
                    : 'space-y-2',
              )}
            >
              {interruptedNotice && (
                <p className="text-xs text-muted-foreground" data-testid="coworker-chat-interrupted">
                  {t('interruptedNotice')}
                </p>
              )}

              {displayedChatState.streamError && (
                <div
                  data-testid="coworker-chat-stream-error"
                  className="flex flex-wrap items-center justify-between gap-2"
                >
                  <ErrorText>
                    {isKernelErrorCode(displayedChatState.streamError.code)
                      ? errorMessage(new ApiError(displayedChatState.streamError.code, 503, null))
                      : t('errorFallback')}
                  </ErrorText>
                  {RECOVERABLE_THREAD_ERROR_CODES.has(displayedChatState.streamError.code) ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleStartNewThread}
                      disabled={createThreadMutation.isPending}
                      data-testid="coworker-chat-error-new-thread"
                      className={cn('shrink-0 max-md:min-w-11', PHONE_TARGET)}
                    >
                      {t('startNewThreadRecovery')}
                    </Button>
                  ) : null}
                </div>
              )}

              {actionError !== null && (
                <div
                  data-testid="coworker-chat-action-error"
                  className="flex flex-wrap items-center justify-between gap-2"
                >
                  <ErrorText>{errorMessage(actionError)}</ErrorText>
                  {actionErrorCode !== null && RECOVERABLE_THREAD_ERROR_CODES.has(actionErrorCode) ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={handleStartNewThread}
                      disabled={createThreadMutation.isPending}
                      data-testid="coworker-chat-error-new-thread"
                      className={cn('shrink-0 max-md:min-w-11', PHONE_TARGET)}
                    >
                      {t('startNewThreadRecovery')}
                    </Button>
                  ) : null}
                </div>
              )}

              {!hideComposer && (
                <VyChatComposer
                  inputId={inputId}
                  textareaRef={textareaRef}
                  value={draftText}
                  onChange={setDraftText}
                  onKeyDown={handleComposerKeyDown}
                  onFocus={isWorkspace ? handleComposerFocus : undefined}
                  onSubmit={handleSubmit}
                  onInterrupt={() => void handleInterrupt()}
                  placeholder={t('inputPlaceholder', { name: selectedName })}
                  inputLabel={t('inputLabel', { name: selectedName })}
                  selectedName={selectedName}
                  slug={slug}
                  rows={isWorkspace ? 1 : 2}
                  isWorkspace={isWorkspace}
                  isStreaming={isStreaming}
                  isSubmitting={createThreadMutation.isPending}
                  isInterrupting={interruptMutation.isPending}
                  canSend={canSendComposer}
                  attachmentsEnabled={isReady}
                  attachments={pendingAttachments}
                  attachmentErrorText={attachmentErrorText}
                  liveAnnouncement={attachmentLiveAnnouncement}
                  installedModules={orgInstalledModules}
                  dispatchedTargets={dispatchedTargets}
                  dispatchingKey={dispatchingKey}
                  onAttachFiles={(files) => void handleAttachFiles(files)}
                  onRemoveAttachment={(localId) => void handleRemoveAttachment(localId)}
                  onDispatchAttachment={(attachmentId, target) => void handleDispatchAttachment(attachmentId, target)}
                  onNavigate={onClose}
                  sendLabel={t('send')}
                  sendingLabel={t('sending')}
                  interruptLabel={t('interrupt')}
                  interruptingLabel={t('interrupting')}
                />
              )}

              {/* ADR-0018 compact AI disclaimer & human approval Inbox link (omitted inside embedded VyDrawer to keep the stream clutter-free) */}
              {!embedded && (
                <p
                  data-testid="coworker-chat-disclaimer"
                  className={cn(
                    'text-xs text-muted-foreground',
                    isWorkspace ? 'shrink-0 text-center leading-tight' : 'leading-relaxed',
                  )}
                >
                  <span>{t('disclaimer')}</span>{' '}
                  <Link
                    to="/$slug/inbox"
                    params={{ slug }}
                    onClick={onClose}
                    data-testid="coworker-chat-inbox-link"
                    className={cn(
                      'inline-flex items-center whitespace-nowrap font-medium text-link underline underline-offset-4 hover:opacity-80 max-md:min-w-11',
                      PHONE_TARGET,
                    )}
                  >
                    {t('openApprovalInbox')}
                  </Link>
                </p>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
});

