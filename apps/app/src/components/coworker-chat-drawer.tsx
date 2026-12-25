// SPDX-License-Identifier: AGPL-3.0-only
// Accessible in-app coworker chat drawer & panel (#5683, Refs #5673, #5682).
// Consumes the kernel's authenticated SSE relay, treats all AI output as untrusted plain text (ADR-0018),
// links directly to Ludy's human-approval Inbox, and degrades calmly when AI is off, unconfigured, or capped.
import { isImeComposing } from '../lib/ime.ts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, forwardRef, useImperativeHandle, type FormEvent, type KeyboardEvent, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
import { COWORKER_ROSTER, type AiMeter as AiMeterData } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { errorMessage } from '../lib/api.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import {
  applyStreamEventToChatState,
  createIdempotencyKey,
  createInitialChatState,
  createThread,
  interruptRun,
  listCoworkers,
  listEvents,
  listThreads,
  replayEventsToChatState,
  resolveCoworkerChatStatus,
  streamMessage,
  type ChatCoworkerKey,
  type CoworkerChatState,
  type CoworkerChatStatus,
  type CoworkerThreadView,
} from '../lib/coworker-chat.ts';
import { ApiError } from '../lib/errors.ts';
import { isKernelErrorCode } from '../lib/kernel-errors.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import type { VyBackgroundRunStatus } from '../lib/vy-floating-dock.ts';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { SafeChatMarkdown } from './safe-chat-markdown.tsx';
import { ErrorText } from './ui.tsx';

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

const VY_COWORKER_KEY: ChatCoworkerKey = 'gm';
const BACKGROUND_PROMPT_MAX_CHARS = 40;

function formatBackgroundPromptLabel(text: string): string | null {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  if (normalized.length <= BACKGROUND_PROMPT_MAX_CHARS) return normalized;
  return `${normalized.slice(0, BACKGROUND_PROMPT_MAX_CHARS - 1).trimEnd()}\u2026`;
}

export interface CoworkerChatPanelHandle {
  submitMessage: (text: string) => void;
  interrupt: () => void;
}

export interface CoworkerChatStarterPrompt {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
}

export interface CoworkerChatPanelProps {
  hideComposer?: boolean;
  orgId: string;
  slug: string;
  open: boolean;
  canUseVy: boolean;
  permissionsLoaded: boolean;
  aiMeter: AiMeterData | undefined;
  initialPrompt?: string | null | undefined;
  onClose?: (() => void) | undefined;
  composerRef?: RefObject<HTMLTextAreaElement | null> | undefined;
  embedded?: boolean | undefined;
  layout?: 'drawer' | 'workspace' | undefined;
  starterPrompts?: readonly CoworkerChatStarterPrompt[] | undefined;
  onReadyChange?: ((isReady: boolean) => void) | undefined;
  onStreamingChange?: ((isStreaming: boolean) => void) | undefined;
  keepStreamAliveWhenClosed?: boolean | undefined;
  onBackgroundStatusChange?: ((status: VyBackgroundRunStatus) => void) | undefined;
}

export const CoworkerChatPanel = forwardRef<CoworkerChatPanelHandle, CoworkerChatPanelProps>(function CoworkerChatPanel({
  orgId,
  slug,
  open,
  canUseVy,
  permissionsLoaded,
  aiMeter,
  initialPrompt = null,
  onClose,
  composerRef,
  embedded = false,
  layout = 'drawer',
  starterPrompts,
  hideComposer = false,
  onReadyChange,
  onStreamingChange,
  keepStreamAliveWhenClosed = false,
  onBackgroundStatusChange,
}, ref) {
  const t = useTranslations('coworkerChat');
  const queryClient = useQueryClient();
  const coworkerNames = useCoworkerNames();
  const internalComposerRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = composerRef ?? internalComposerRef;
  const inputId = useId();
  const statusId = useId();

  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [draftNewThread, setDraftNewThread] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [chatState, setChatState] = useState<CoworkerChatState>(createInitialChatState);
  const [isStreaming, setIsStreaming] = useState(false);
  const [activePromptSnippet, setActivePromptSnippet] = useState<string | null>(null);
  const [turnErrorCode, setTurnErrorCode] = useState<string | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [interruptedNotice, setInterruptedNotice] = useState(false);
  const streamAbortRef = useRef<AbortController | null>(null);
  const hydratedThreadRef = useRef<string | null>(null);
  const scopeVersionRef = useRef(0);
  const prevInitialPromptRef = useRef<string | null>(null);
  const onBackgroundStatusChangeRef = useRef(onBackgroundStatusChange);
  onBackgroundStatusChangeRef.current = onBackgroundStatusChange;
  const activeScopeRef = useRef({ orgId, coworkerKey: VY_COWORKER_KEY });
  activeScopeRef.current = { orgId, coworkerKey: VY_COWORKER_KEY };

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
      onBackgroundStatusChangeRef.current?.({ running: false, label: null });
    };
  }, []);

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
      setIsStreaming(false);
      setActivePromptSnippet(null);
      setTurnErrorCode(null);
      setActionError(null);
      setInterruptedNotice(false);
      setChatState((prev) =>
        prev.running || prev.streamingText !== '' || prev.streamingMessageId !== null || prev.streamError !== null
          ? { ...prev, running: false, activeRunId: null, streamingText: '', streamingMessageId: null, streamError: null }
          : prev,
      );
    }
  }, [open, keepStreamAliveWhenClosed]);

  useEffect(() => {
    scopeVersionRef.current += 1;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    hydratedThreadRef.current = null;
    setIsStreaming(false);
    setActivePromptSnippet(null);
    setActiveThreadId(null);
    setDraftText('');
    setDraftNewThread(false);
    setChatState(createInitialChatState());
    setTurnErrorCode(null);
    setActionError(null);
    setInterruptedNotice(false);
    onBackgroundStatusChangeRef.current?.({ running: false, label: null });
  }, [orgId]);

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

  const canLoadThreads = open && Boolean(orgId) && status === 'ready' && Boolean(selectedEntitlement);

  const threadsQuery = useQuery({
    queryKey: ['coworker-chat', 'threads', orgId, VY_COWORKER_KEY],
    queryFn: ({ signal }) => listThreads({ orgId, orgSlug: slug, coworkerKey: VY_COWORKER_KEY, limit: 20, signal }),
    enabled: canLoadThreads,
    staleTime: 10_000,
    retry: false,
  });

  const threads: readonly CoworkerThreadView[] = threadsQuery.data?.threads ?? [];

  useEffect(() => {
    if (draftNewThread) return;
    if (activeThreadId && threads.some((th) => th.id === activeThreadId)) return;
    setActiveThreadId(threads[0]?.id ?? null);
  }, [threads, activeThreadId, draftNewThread]);

  const eventsQuery = useQuery({
    queryKey: ['coworker-chat', 'events', orgId, VY_COWORKER_KEY, activeThreadId],
    queryFn: ({ signal }) =>
      listEvents({
        orgId,
        orgSlug: slug,
        coworkerKey: VY_COWORKER_KEY,
        threadId: activeThreadId!,
        limit: 200,
        signal,
      }),
    enabled: canLoadThreads && activeThreadId !== null && !isStreaming && hydratedThreadRef.current !== activeThreadId,
    staleTime: 5_000,
    retry: false,
  });

  useEffect(() => {
    if (isStreaming) return;
    if (activeThreadId === null) {
      hydratedThreadRef.current = null;
      setChatState(createInitialChatState());
      return;
    }
    if (eventsQuery.isSuccess && hydratedThreadRef.current !== activeThreadId) {
      hydratedThreadRef.current = activeThreadId;
      setChatState(replayEventsToChatState(eventsQuery.data.events));
    }
  }, [activeThreadId, eventsQuery.isSuccess, eventsQuery.data, isStreaming]);

  useEffect(() => {
    if (!open || status !== 'ready' || coworkersQuery.data?.enabled !== true) return;
    const timer = globalThis.setTimeout(() => {
      textareaRef.current?.focus({ preventScroll: true });
    }, 0);
    return () => globalThis.clearTimeout(timer);
  }, [open, status, coworkersQuery.data?.enabled, textareaRef]);

  const createThreadMutation = useMutation({
    mutationFn: (input: {
      title?: string | null | undefined;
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
      hydratedThreadRef.current = thread.id;
      setDraftNewThread(false);
      setActiveThreadId(thread.id);
      setChatState(createInitialChatState());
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
    if (threadId === activeThreadId && !draftNewThread) return;
    scopeVersionRef.current += 1;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    hydratedThreadRef.current = null;
    setIsStreaming(false);
    setActivePromptSnippet(null);
    setDraftNewThread(false);
    setActiveThreadId(threadId);
    setChatState(createInitialChatState());
    setActionError(null);
    setTurnErrorCode(null);
    setInterruptedNotice(false);
  };

  const handleStartNewThread = () => {
    scopeVersionRef.current += 1;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    hydratedThreadRef.current = null;
    setIsStreaming(false);
    setActivePromptSnippet(null);
    setDraftNewThread(true);
    setActiveThreadId(null);
    setChatState(createInitialChatState());
    setActionError(null);
    setTurnErrorCode(null);
    setInterruptedNotice(false);
    textareaRef.current?.focus({ preventScroll: true });
  };

  const handleInterrupt = async () => {
    const threadId = activeThreadId;
    const runId = chatState.activeRunId ?? undefined;
    scopeVersionRef.current += 1;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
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
    try {
      await interruptMutation.mutateAsync({ threadId, runId });
    } catch {
      // Stream is already aborted client-side; ignore transient interrupt race.
    }
  };

  const submitMessage = async (overrideText?: string) => {
    const trimmed = (overrideText ?? draftText).trim();
    if (!trimmed || isStreaming || status !== 'ready' || coworkersQuery.data?.enabled !== true) return;
    if (!overrideText) setDraftText('');
    setActionError(null);
    setTurnErrorCode(null);
    setInterruptedNotice(false);
    setActivePromptSnippet(formatBackgroundPromptLabel(trimmed));
    setIsStreaming(true);

    const controller = new AbortController();
    streamAbortRef.current = controller;
    const submitScopeVersion = scopeVersionRef.current;
    const submitOrgId = orgId;
    const submitCoworkerKey = VY_COWORKER_KEY;

    try {
      let threadId = activeThreadId;
      if (!threadId) {
        const created = await createThreadMutation.mutateAsync({
          title: trimmed.slice(0, 80),
          orgId: submitOrgId,
          coworkerKey: submitCoworkerKey,
          signal: controller.signal,
          scopeVersion: submitScopeVersion,
        });
        if (controller.signal.aborted || scopeVersionRef.current !== submitScopeVersion) return;
        threadId = created.thread.id;
      }

      const localMessageId = `user-${createIdempotencyKey()}`;
      setChatState((prev) => ({
        ...prev,
        running: true,
        streamError: null,
        messages: [
          ...prev.messages,
          {
            id: localMessageId,
            role: 'user',
            text: trimmed,
            tainted: false,
          },
        ],
      }));

      for await (const event of streamMessage({
        orgId: submitOrgId,
        orgSlug: slug,
        coworkerKey: submitCoworkerKey,
        threadId,
        text: trimmed,
        signal: controller.signal,
      })) {
        if (controller.signal.aborted || scopeVersionRef.current !== submitScopeVersion) break;
        setChatState((prev) => applyStreamEventToChatState(prev, event));
        if (event.type === 'session.error' && PROMOTABLE_STATUS_CODES.has(event.code)) {
          setTurnErrorCode(event.code);
        }
      }

      if (!controller.signal.aborted && scopeVersionRef.current === submitScopeVersion) {
        void queryClient.invalidateQueries({ queryKey: ['coworker-chat', 'threads', submitOrgId, submitCoworkerKey] });
      }
    } catch (err) {
      if (!isAbortError(err) && !controller.signal.aborted && scopeVersionRef.current === submitScopeVersion) {
        const code = errorCodeOf(err);
        if (code && PROMOTABLE_STATUS_CODES.has(code)) {
          setTurnErrorCode(code);
        } else {
          setActionError(err);
        }
      }
    } finally {
      if (streamAbortRef.current === controller) {
        streamAbortRef.current = null;
        setIsStreaming(false);
        setActivePromptSnippet(null);
      }
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitMessage();
  };

  const isReady = status === 'ready' && coworkersQuery.data?.enabled === true;

  useEffect(() => {
    onReadyChange?.(isReady);
  }, [isReady, onReadyChange]);

  useEffect(() => {
    onStreamingChange?.(isStreaming);
  }, [isStreaming, onStreamingChange]);

  useEffect(() => {
    onBackgroundStatusChangeRef.current?.({
      running: isStreaming,
      label: isStreaming ? activePromptSnippet : null,
    });
  }, [isStreaming, activePromptSnippet]);

  useImperativeHandle(ref, () => ({
    submitMessage,
    interrupt: () => void handleInterrupt(),
  }), [submitMessage, handleInterrupt]);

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
  const threadListLoading = threadsQuery.isLoading && canLoadThreads;
  const eventsLoading =
    eventsQuery.isLoading &&
    canLoadThreads &&
    activeThreadId !== null &&
    !isStreaming &&
    hydratedThreadRef.current !== activeThreadId;

  return (
    <section
      aria-label={t('title', { name: selectedName })}
      data-testid="coworker-chat-panel"
      data-coworker={VY_COWORKER_KEY}
      data-chat-status={status}
      data-layout={layout}
      className={cn(isWorkspace ? 'flex h-full min-h-0 flex-1 flex-col gap-3' : 'space-y-3')}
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
      ) : null}

      {coworkersQuery.isError && !blockedMessage ? (
        <div data-testid="coworker-chat-load-error">
          <ErrorText>{errorMessage(coworkersQuery.error)}</ErrorText>
        </div>
      ) : null}

      {status === 'loading' && !coworkersQuery.isError && canQueryCoworkers ? (
        <div className="space-y-2" data-testid="coworker-chat-loading">
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : null}

      {/* Thread controls and interactive chat area when ready */}
      {status === 'ready' && coworkersQuery.data?.enabled === true && (
        <div className={cn(isWorkspace ? 'flex min-h-0 flex-1 flex-col gap-3' : 'space-y-3')}>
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
              className={cn('flex shrink-0 flex-wrap gap-1.5', isWorkspace && 'max-h-24 overflow-y-auto')}
              role="group"
              aria-label={t('threadsLabel')}
              data-testid="coworker-chat-threads"
            >
              {threads.map((thread, index) => {
                const selected = !draftNewThread && activeThreadId === thread.id;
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

          {threadsQuery.isError ? (
            <div className="shrink-0" data-testid="coworker-chat-threads-error">
              <ErrorText>{errorMessage(threadsQuery.error)}</ErrorText>
            </div>
          ) : null}

          {/* Transcript log: user/system as plain text; Vy replies via strictly XSS-safe React Markdown (ADR-0018) */}
          <div
            role="log"
            aria-live="polite"
            aria-label={t('title', { name: selectedName })}
            data-testid="coworker-chat-messages"
            className={cn(
              'space-y-2.5 overflow-y-auto border border-border',
              isWorkspace
                ? 'min-h-0 flex-1 rounded-2xl bg-muted/15 p-4 md:p-6'
                : 'max-h-80 rounded-xl bg-muted/20 p-3',
            )}
          >
            {eventsLoading ? (
              <div className="space-y-2" data-testid="coworker-chat-history-loading">
                <Skeleton className="h-4 w-3/4" />
                <Skeleton className="h-4 w-1/2" />
              </div>
            ) : chatState.messages.length === 0 && chatState.streamingText === '' && !isStreaming ? (
              isWorkspace ? (
                <div
                  className="flex h-full min-h-56 flex-col items-center justify-center gap-4 px-2 py-8 text-center"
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
              ) : (
                <p className="text-xs text-muted-foreground" data-testid="coworker-chat-empty">
                  {t('emptyHistory', { name: selectedName })}
                </p>
              )
            ) : (
              <>
                {chatState.messages.map((message) =>
                  message.role === 'user' ? (
                    <div
                      key={message.id}
                      data-testid="coworker-message-user"
                      className="ml-auto max-w-[85%] rounded-xl bg-primary px-3 py-2 text-sm text-primary-foreground"
                    >
                      <p className="sr-only">{t('youLabel')}</p>
                      <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{message.text}</p>
                    </div>
                  ) : (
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
                      {message.role === 'system' ? (
                        <p className="text-sm whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
                          {message.text}
                        </p>
                      ) : (
                        <SafeChatMarkdown text={message.text} />
                      )}
                    </ProposalSurface>
                  ),
                )}
                {(isStreaming || chatState.streamingText !== '') && (
                  <ProposalSurface proposed className="space-y-1.5 p-3" data-testid="coworker-chat-streaming">
                    <div className="flex items-center justify-between gap-2">
                      <Badge variant="proposal">{t('aiBadge', { name: selectedName })}</Badge>
                      {isStreaming && (
                        <span className="text-xs text-muted-foreground">{t('streamingLabel', { name: selectedName })}</span>
                      )}
                    </div>
                    {chatState.streamingText ? (
                      <SafeChatMarkdown text={chatState.streamingText} />
                    ) : isStreaming ? (
                      <p className="text-sm whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
                        {t('streamingLabel', { name: selectedName })}
                      </p>
                    ) : null}
                  </ProposalSurface>
                )}
              </>
            )}
          </div>

          {interruptedNotice && (
            <p className="text-xs text-muted-foreground" data-testid="coworker-chat-interrupted">
              {t('interruptedNotice')}
            </p>
          )}

          {chatState.streamError && (
            <div data-testid="coworker-chat-stream-error">
              <ErrorText>
                {isKernelErrorCode(chatState.streamError.code)
                  ? errorMessage(new ApiError(chatState.streamError.code, 503, null))
                  : t('errorFallback')}
              </ErrorText>
            </div>
          )}

          {actionError !== null && (
            <div data-testid="coworker-chat-action-error">
              <ErrorText>{errorMessage(actionError)}</ErrorText>
            </div>
          )}

          {!hideComposer && (
          <>
          <form
            onSubmit={handleSubmit}
            className={cn(
              'space-y-2',
              isWorkspace && 'shrink-0 rounded-2xl border border-border bg-card p-3 shadow-xs',
            )}
            data-testid="coworker-chat-form"
          >
            <label htmlFor={inputId} className="sr-only">
              {t('inputLabel', { name: selectedName })}
            </label>
            <Textarea
              ref={textareaRef}
              id={inputId}
              value={draftText}
              onChange={(event) => setDraftText(event.target.value)}
              onKeyDown={handleComposerKeyDown}
              placeholder={t('inputPlaceholder', { name: selectedName })}
              disabled={isStreaming}
              rows={isWorkspace ? 3 : 2}
              data-testid="coworker-chat-input"
              className={cn('resize-none', isWorkspace ? 'min-h-20' : 'min-h-16')}
            />
            <div className="flex flex-wrap items-center justify-end gap-2">
              {isStreaming ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void handleInterrupt()}
                  loading={interruptMutation.isPending}
                  data-testid="coworker-chat-interrupt"
                  className={cn('max-md:min-w-11', PHONE_TARGET)}
                >
                  {interruptMutation.isPending ? t('interrupting') : t('interrupt')}
                </Button>
              ) : (
                <Button
                  type="submit"
                  size="sm"
                  disabled={draftText.trim() === '' || createThreadMutation.isPending}
                  loading={createThreadMutation.isPending}
                  data-testid="coworker-chat-send"
                  className={cn('max-md:min-w-11', PHONE_TARGET)}
                >
                  {createThreadMutation.isPending ? t('sending') : t('send')}
                </Button>
              )}
            </div>
          </form>

          </>
        )}

        {/* ADR-0018 compact AI disclaimer & human approval Inbox link */}
          <p
            data-testid="coworker-chat-disclaimer"
            className={cn('text-xs leading-relaxed text-muted-foreground', isWorkspace && 'shrink-0')}
          >
            <span>{t('disclaimer')}</span>{' '}
            <Link
              to="/$slug/inbox"
              params={{ slug }}
              onClick={onClose}
              data-testid="coworker-chat-inbox-link"
              className={cn(
                'inline-flex items-center font-medium text-link underline underline-offset-4 hover:opacity-80 max-md:min-w-11',
                PHONE_TARGET,
              )}
            >
              {t('openApprovalInbox')}
            </Link>
          </p>
        </div>
      )}
    </section>
  );
});

