// SPDX-License-Identifier: AGPL-3.0-only
// Accessible in-app coworker chat drawer & panel (#5683, Refs #5673, #5682).
// Consumes the kernel's authenticated SSE relay, treats all AI output as untrusted plain text (ADR-0018),
// links directly to Ludy's human-approval Inbox, and degrades calmly when AI is off, unconfigured, or capped.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { useTranslations } from 'use-intl';
import type { AiMeter as AiMeterData } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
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
  resolveAvailableCoworkers,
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
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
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

export interface CoworkerChatPanelProps {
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
}

export function CoworkerChatPanel({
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
}: CoworkerChatPanelProps) {
  const t = useTranslations('coworkerChat');
  const queryClient = useQueryClient();
  const coworkerNames = useCoworkerNames();
  const internalComposerRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = composerRef ?? internalComposerRef;
  const inputId = useId();
  const statusId = useId();

  const [selectedKey, setSelectedKey] = useState<ChatCoworkerKey>('gm');
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [draftNewThread, setDraftNewThread] = useState(false);
  const [draftText, setDraftText] = useState('');
  const [chatState, setChatState] = useState<CoworkerChatState>(createInitialChatState);
  const [isStreaming, setIsStreaming] = useState(false);
  const [turnErrorCode, setTurnErrorCode] = useState<string | null>(null);
  const [actionError, setActionError] = useState<unknown>(null);
  const [interruptedNotice, setInterruptedNotice] = useState(false);
  const streamAbortRef = useRef<AbortController | null>(null);
  const hydratedThreadRef = useRef<string | null>(null);
  const scopeVersionRef = useRef(0);
  const activeScopeRef = useRef({ orgId, coworkerKey: selectedKey });
  activeScopeRef.current = { orgId, coworkerKey: selectedKey };

  useEffect(() => {
    if (!initialPrompt) return;
    if (activeScopeRef.current.coworkerKey !== 'gm') {
      scopeVersionRef.current += 1;
      streamAbortRef.current?.abort();
      streamAbortRef.current = null;
      hydratedThreadRef.current = null;
      setIsStreaming(false);
      setSelectedKey('gm');
      setActiveThreadId(null);
      setDraftNewThread(false);
      setChatState(createInitialChatState());
      setTurnErrorCode(null);
      setActionError(null);
      setInterruptedNotice(false);
      setDraftText(initialPrompt);
      return;
    }
    setDraftText((prev) => (prev.trim() === '' ? initialPrompt : prev));
  }, [initialPrompt]);

  useEffect(() => {
    return () => {
      scopeVersionRef.current += 1;
      streamAbortRef.current?.abort();
      streamAbortRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!open) {
      scopeVersionRef.current += 1;
      streamAbortRef.current?.abort();
      streamAbortRef.current = null;
      hydratedThreadRef.current = null;
      setIsStreaming(false);
      setTurnErrorCode(null);
      setActionError(null);
      setInterruptedNotice(false);
      setChatState((prev) =>
        prev.running || prev.streamingText !== '' || prev.streamingMessageId !== null || prev.streamError !== null
          ? { ...prev, running: false, activeRunId: null, streamingText: '', streamingMessageId: null, streamError: null }
          : prev,
      );
    }
  }, [open]);

  useEffect(() => {
    scopeVersionRef.current += 1;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    hydratedThreadRef.current = null;
    setIsStreaming(false);
    setSelectedKey('gm');
    setActiveThreadId(null);
    setDraftNewThread(false);
    setDraftText('');
    setChatState(createInitialChatState());
    setTurnErrorCode(null);
    setActionError(null);
    setInterruptedNotice(false);
  }, [orgId]);

  const canQueryCoworkers = open && Boolean(orgId) && (!permissionsLoaded || canUseVy);

  const coworkersQuery = useQuery({
    queryKey: ['coworker-chat', 'coworkers', orgId],
    queryFn: ({ signal }) => listCoworkers({ orgId, orgSlug: slug, signal }),
    enabled: canQueryCoworkers,
    staleTime: 30_000,
    retry: false,
  });

  const coworkerOptions = useMemo(
    () => resolveAvailableCoworkers(coworkersQuery.data?.coworkers, coworkerNames),
    [coworkersQuery.data?.coworkers, coworkerNames],
  );

  useEffect(() => {
    if (!coworkerOptions.some((opt) => opt.key === selectedKey)) {
      setSelectedKey('gm');
    }
  }, [coworkerOptions, selectedKey]);

  const selectedCoworker = coworkerOptions.find((opt) => opt.key === selectedKey) ?? coworkerOptions[0]!;
  const selectedName = selectedCoworker.name;
  const selectedEntitlement = coworkersQuery.data?.coworkers.find((c) => c.coworkerKey === selectedKey);
  const coworkersErrorCode = coworkersQuery.isError ? errorCodeOf(coworkersQuery.error) : null;

  const status: CoworkerChatStatus = resolveCoworkerChatStatus({
    canUseVy,
    permissionsLoaded,
    aiMeter,
    relayEnabled: coworkersQuery.data?.enabled,
    selectedEntitlement,
    errorCode: turnErrorCode ?? coworkersErrorCode,
  });

  const canLoadThreads = open && Boolean(orgId) && status === 'ready' && Boolean(selectedEntitlement);

  const threadsQuery = useQuery({
    queryKey: ['coworker-chat', 'threads', orgId, selectedKey],
    queryFn: ({ signal }) => listThreads({ orgId, orgSlug: slug, coworkerKey: selectedKey, limit: 20, signal }),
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
    queryKey: ['coworker-chat', 'events', orgId, selectedKey, activeThreadId],
    queryFn: ({ signal }) =>
      listEvents({
        orgId,
        orgSlug: slug,
        coworkerKey: selectedKey,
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
  }, [open, status, coworkersQuery.data?.enabled, selectedKey, textareaRef]);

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
        coworkerKey: selectedKey,
        threadId: input.threadId,
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
      }),
  });

  const handleSelectCoworker = (nextKey: string) => {
    const key = nextKey as ChatCoworkerKey;
    if (key === selectedKey) return;
    scopeVersionRef.current += 1;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    hydratedThreadRef.current = null;
    setIsStreaming(false);
    setSelectedKey(key);
    setActiveThreadId(null);
    setDraftNewThread(false);
    setChatState(createInitialChatState());
    setTurnErrorCode(null);
    setActionError(null);
    setInterruptedNotice(false);
  };

  const handleSelectThread = (threadId: string) => {
    if (threadId === activeThreadId && !draftNewThread) return;
    scopeVersionRef.current += 1;
    streamAbortRef.current?.abort();
    streamAbortRef.current = null;
    hydratedThreadRef.current = null;
    setIsStreaming(false);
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

  const submitMessage = async () => {
    const trimmed = draftText.trim();
    if (!trimmed || isStreaming || status !== 'ready' || coworkersQuery.data?.enabled !== true) return;
    setDraftText('');
    setActionError(null);
    setTurnErrorCode(null);
    setInterruptedNotice(false);
    setIsStreaming(true);

    const controller = new AbortController();
    streamAbortRef.current = controller;
    const submitScopeVersion = scopeVersionRef.current;
    const submitOrgId = orgId;
    const submitCoworkerKey = selectedKey;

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
      }
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitMessage();
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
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
      data-coworker={selectedKey}
      data-chat-status={status}
      className="space-y-3"
    >
      {/* Active coworker switcher */}
      {(!embedded || coworkerOptions.length > 1) && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CoworkerAttribution
              coworker={selectedKey}
              name={selectedName}
              role={t(`roles.${selectedKey}`)}
              badgeLabel={t('aiBadge', { name: selectedName })}
            />
          </div>
          {coworkerOptions.length > 1 && (
            <SegmentedControl
              size="sm"
              value={selectedKey}
              onValueChange={handleSelectCoworker}
              aria-label={t('switcherLabel')}
              data-testid="coworker-chat-switcher"
              className="flex-wrap"
            >
              {coworkerOptions.map((option) => (
                <SegmentedControlItem
                  key={option.key}
                  value={option.key}
                  data-testid={`coworker-switch-${option.key}`}
                >
                  {option.name}
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
          )}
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
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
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
            <Skeleton className="h-9 w-full" data-testid="coworker-chat-threads-loading" />
          ) : threads.length > 0 ? (
            <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('threadsLabel')} data-testid="coworker-chat-threads">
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
            <div data-testid="coworker-chat-threads-error">
              <ErrorText>{errorMessage(threadsQuery.error)}</ErrorText>
            </div>
          ) : null}

          {/* Transcript log: all AI output rendered strictly as plain text (ADR-0018) */}
          <div
            role="log"
            aria-live="polite"
            aria-label={t('title', { name: selectedName })}
            data-testid="coworker-chat-messages"
            className="max-h-80 space-y-2.5 overflow-y-auto rounded-xl border border-border bg-muted/20 p-3"
          >
            {eventsLoading ? (
              <div className="space-y-2" data-testid="coworker-chat-history-loading">
                <Skeleton className="h-4 w-3/4" />
                <Skeleton className="h-4 w-1/2" />
              </div>
            ) : chatState.messages.length === 0 && chatState.streamingText === '' && !isStreaming ? (
              <p className="text-xs text-muted-foreground" data-testid="coworker-chat-empty">
                {t('emptyHistory', { name: selectedName })}
              </p>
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
                      <p className="text-sm whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
                        {message.text}
                      </p>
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
                    <p className="text-sm whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">
                      {chatState.streamingText || (isStreaming ? t('streamingLabel', { name: selectedName }) : '')}
                    </p>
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

          {/* Composer */}
          <form onSubmit={handleSubmit} className="space-y-2" data-testid="coworker-chat-form">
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
              rows={2}
              data-testid="coworker-chat-input"
              className="min-h-16 resize-none"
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

          {/* ADR-0018 compact AI disclaimer & human approval Inbox link */}
          <p
            data-testid="coworker-chat-disclaimer"
            className="text-xs leading-relaxed text-muted-foreground"
          >
            <span>{t('disclaimer')}</span>{' '}
            <Link
              to="/o/$slug/inbox"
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
}

export interface CoworkerChatDrawerProps {
  orgId: string;
  slug: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  canUseVy: boolean;
  permissionsLoaded: boolean;
  aiMeter: AiMeterData | undefined;
  initialPrompt?: string | null | undefined;
  returnFocusRef?: RefObject<HTMLElement | null> | undefined;
}

export function CoworkerChatDrawer({
  orgId,
  slug,
  open,
  onOpenChange,
  canUseVy,
  permissionsLoaded,
  aiMeter,
  initialPrompt = null,
  returnFocusRef,
}: CoworkerChatDrawerProps) {
  const t = useTranslations('coworkerChat');
  const coworkerNames = useCoworkerNames();
  const titleId = useId();
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (wasOpenRef.current && !open) {
      returnFocusRef?.current?.focus({ preventScroll: true });
    }
    wasOpenRef.current = open;
  }, [open, returnFocusRef]);

  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen);
    if (!nextOpen) {
      globalThis.setTimeout(() => {
        returnFocusRef?.current?.focus({ preventScroll: true });
      }, 0);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      handleOpenChange(false);
    }
  };

  return (
    <Sheet open={open} onOpenChange={handleOpenChange}>
      <SheetContent
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        closeLabel={t('close')}
        className="sm:max-w-lg"
        data-testid="coworker-chat-drawer"
        onKeyDown={handleKeyDown}
      >
        <SheetHeader>
          <CoworkerAttribution coworker="gm" name={coworkerNames.gm} />
          <SheetTitle id={titleId}>{t('title', { name: coworkerNames.gm })}</SheetTitle>
          <SheetDescription>{t('subtitle')}</SheetDescription>
        </SheetHeader>
        <SheetBody className="space-y-4">
          <CoworkerChatPanel
            key={orgId}
            orgId={orgId}
            slug={slug}
            open={open}
            canUseVy={canUseVy}
            permissionsLoaded={permissionsLoaded}
            aiMeter={aiMeter}
            initialPrompt={initialPrompt}
            onClose={() => handleOpenChange(false)}
            composerRef={composerRef}
          />
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
