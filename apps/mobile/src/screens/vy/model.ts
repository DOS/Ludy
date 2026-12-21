// SPDX-License-Identifier: AGPL-3.0-only
// Pure model and authenticated relay client for the mobile Vy tab (Today Brief + live Vy chat, issue #11057).
// Strict Vy-only policy (DESIGN.md 1.1): only `gm` (Vy) is exposed for conversational Q&A and task dispatch.
// Today Brief is 100% deterministic and works when AI is off or `canUseVy === false`.

import { requestHeaders, type LudyClient } from '@ludy/client';
import type { MessageKey } from '../../i18n.ts';

export const VY_COWORKER_KEY = 'gm' as const;
export const VY_USE_PERMISSION = 'vy.use' as const;

export type TodayListResult = Awaited<ReturnType<LudyClient['today']['list']>>;
export type TodayItem = TodayListResult['items'][number];
export type TodayKind = TodayItem['kind'];
export type TodayApp = TodayItem['app'];
export type TodaySeverity = NonNullable<TodayItem['severity']>;
export type AiMeterResult = Awaited<ReturnType<LudyClient['ai']['meter']>>;

export type GreetingPeriod = 'morning' | 'afternoon' | 'evening';

export type VyEntitlementStatus = 'active' | 'disabled' | 'suspended';

export interface VyCoworkerEntitlement {
  id: string;
  coworkerKey: string;
  status: VyEntitlementStatus;
  externalAgentId: string | null;
  externalGrantId: string | null;
  updatedAt: string;
  updatedBy: string | null;
}

export interface VyCoworkerListResponse {
  enabled: boolean;
  coworkers: VyCoworkerEntitlement[];
}

export interface VyThreadView {
  id: string;
  coworkerKey: string;
  externalAgentId: string;
  externalSessionId: string;
  title: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type VyMessageRole = 'coworker' | 'user' | 'system';

export type VyStreamEvent =
  | {
      type: 'session.status_running';
      sessionId: string;
      runId?: string;
      eventId?: string;
    }
  | {
      type: 'agent.message_delta';
      sessionId: string;
      delta: string;
      messageId?: string;
      runId?: string;
      eventId?: string;
    }
  | {
      type: 'agent.message_snapshot';
      sessionId: string;
      text: string;
      messageId?: string;
      runId?: string;
      eventId?: string;
    }
  | {
      type: 'agent.message';
      sessionId: string;
      messageId: string;
      role: VyMessageRole;
      text: string;
      createdAt?: string;
      runId?: string;
      eventId?: string;
    }
  | {
      type: 'session.status_idle';
      sessionId: string;
      runId?: string;
      eventId?: string;
    }
  | {
      type: 'session.error';
      sessionId: string;
      code: string;
      message: string;
      retryable?: boolean;
      runId?: string;
      eventId?: string;
    };

export interface VyChatMessage {
  id: string;
  role: VyMessageRole;
  text: string;
  createdAt?: string;
  runId?: string;
  tainted: boolean;
}

export interface VyChatState {
  messages: VyChatMessage[];
  streamingText: string;
  streamingMessageId: string | null;
  running: boolean;
  activeRunId: string | null;
  streamError: { code: string; message: string; retryable: boolean } | null;
}

export type VyChatStatus =
  | 'loading'
  | 'ready'
  | 'noPermission'
  | 'aiOff'
  | 'budgetStop'
  | 'unconfigured'
  | 'killSwitch'
  | 'oauthRequired'
  | 'coworkerInactive';

export interface TodayBriefSummary {
  totalCount: number;
  urgentCount: number;
  topItems: TodayItem[];
  kindCounts: Record<TodayKind, number>;
  period: GreetingPeriod;
  hasItems: boolean;
}

export class VyApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message?: string) {
    super(message || code);
    this.name = 'VyApiError';
    this.code = code;
    this.status = status;
  }
}

const TODAY_KIND_ORDER: readonly TodayKind[] = ['flag', 'proposal', 'message', 'deadline'];
const SEVERITY_RANK: Record<TodaySeverity, number> = { block: 0, warn: 1, info: 2 };

export function canUseVy(permissions: readonly string[] | undefined): boolean {
  return Boolean(permissions?.includes(VY_USE_PERMISSION));
}

export function timeOfDayGreetingPeriod(now: Date = new Date()): GreetingPeriod {
  const hour = now.getHours();
  if (hour < 12) return 'morning';
  if (hour < 18) return 'afternoon';
  return 'evening';
}

export function isTodayAnnotation(item: Pick<TodayItem, 'annotates'>): boolean {
  return item.annotates !== undefined;
}

export function countTodayItems(items: readonly Pick<TodayItem, 'annotates' | 'count'>[]): number {
  return items.reduce((sum, item) => (isTodayAnnotation(item) ? sum : sum + (item.count ?? 1)), 0);
}

export function sortTodayItems(items: readonly TodayItem[]): TodayItem[] {
  const due = (item: TodayItem) => (item.dueAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(item.dueAt));
  return [...items].sort(
    (a, b) =>
      TODAY_KIND_ORDER.indexOf(a.kind) - TODAY_KIND_ORDER.indexOf(b.kind) ||
      SEVERITY_RANK[a.severity ?? 'info'] - SEVERITY_RANK[b.severity ?? 'info'] ||
      (due(a) === due(b) ? 0 : due(a) < due(b) ? -1 : 1) ||
      (b.count ?? 1) - (a.count ?? 1) ||
      (a.app < b.app ? -1 : a.app > b.app ? 1 : 0) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/**
 * Deterministic Today Brief summary from `today.list` items.
 * Works identically when AI is off or `canUseVy === false`, with zero filler copy.
 */
export function buildTodayBriefSummary(
  items: readonly TodayItem[],
  options?: { maxItems?: number; now?: Date },
): TodayBriefSummary {
  const maxItems = Math.max(0, options?.maxItems ?? 3);
  const nonAnnotations = items.filter((item) => !isTodayAnnotation(item));
  const sorted = sortTodayItems(nonAnnotations);
  const kindCounts: Record<TodayKind, number> = {
    flag: 0,
    proposal: 0,
    message: 0,
    deadline: 0,
  };
  let urgentCount = 0;

  for (const item of sorted) {
    const itemCount = item.count ?? 1;
    kindCounts[item.kind] += itemCount;
    if (item.kind === 'flag' || item.severity === 'block' || item.severity === 'warn') {
      urgentCount += itemCount;
    }
  }

  const totalCount = countTodayItems(items);
  return {
    totalCount,
    urgentCount,
    topItems: sorted.slice(0, maxItems),
    kindCounts,
    period: timeOfDayGreetingPeriod(options?.now),
    hasItems: totalCount > 0,
  };
}

const TODAY_KIND_LABEL_KEYS: Record<TodayKind, MessageKey> = {
  flag: 'vy.brief.kind.flag',
  proposal: 'vy.brief.kind.proposal',
  message: 'vy.brief.kind.message',
  deadline: 'vy.brief.kind.deadline',
};

const TODAY_APP_LABEL_KEYS: Record<TodayApp, MessageKey> = {
  finance: 'vy.brief.app.finance',
  crm: 'vy.brief.app.crm',
  notes: 'vy.brief.app.notes',
  projects: 'vy.brief.app.projects',
  social: 'vy.brief.app.social',
  ads: 'vy.brief.app.ads',
  conversations: 'vy.brief.app.conversations',
  sign: 'vy.brief.app.sign',
  hr: 'vy.brief.app.hr',
  meetings: 'vy.brief.app.meetings',
};

export function todayKindLabelKey(kind: TodayKind): MessageKey {
  return TODAY_KIND_LABEL_KEYS[kind];
}

export function todayAppLabelKey(app: TodayApp): MessageKey {
  return TODAY_APP_LABEL_KEYS[app];
}

/**
 * Extracts strictly the `gm` (Vy) entitlement from the org coworker list.
 * Enforces the Vy-only conversational policy (DESIGN.md 1.1).
 */
export function extractVyEntitlement(
  coworkers: readonly VyCoworkerEntitlement[] | undefined,
): VyCoworkerEntitlement | undefined {
  if (!coworkers) return undefined;
  return coworkers.find((item) => item.coworkerKey === VY_COWORKER_KEY);
}

/**
 * Resolves the calm non-blocking status of Vy chat matching #11002:
 * `relayEnabled === true` unlocks Vy chat even when legacy `aiMeter.aiOn === false`,
 * while strictly enforcing `noPermission`, `killSwitch`, `budgetStop`, `unconfigured`,
 * `oauthRequired`, and `coworkerInactive`.
 */
export function resolveVyChatStatus(input: {
  canUseVy: boolean;
  permissionsLoaded: boolean;
  aiMeter: Pick<AiMeterResult, 'aiOn' | 'state'> | undefined;
  relayEnabled: boolean | undefined;
  relayLoading?: boolean;
  relayError?: boolean;
  vyEntitlement: VyCoworkerEntitlement | undefined;
  errorCode?: string | null;
}): VyChatStatus {
  if (input.permissionsLoaded && !input.canUseVy) return 'noPermission';
  if (input.errorCode === 'VY_NOT_ALLOWED') return 'noPermission';
  if (input.errorCode === 'KILL_SWITCH_ON') return 'killSwitch';
  if (input.errorCode === 'AI_BUDGET_EXHAUSTED') return 'budgetStop';
  if (input.errorCode === 'OAUTH_IDENTITY_REQUIRED') return 'oauthRequired';
  if (input.errorCode === 'EXTERNAL_AGENT_NOT_CONFIGURED' || input.relayEnabled === false) return 'unconfigured';
  if (input.aiMeter?.state === 'stop') return 'budgetStop';
  if (input.relayEnabled === undefined && (input.relayLoading || input.relayError)) return 'loading';
  if (input.relayEnabled !== true && input.aiMeter && !input.aiMeter.aiOn) return 'aiOff';
  if (input.errorCode === 'COWORKER_NOT_ACTIVE') return 'coworkerInactive';
  if (input.relayEnabled === undefined) return 'loading';
  if (
    input.vyEntitlement === undefined ||
    input.vyEntitlement.coworkerKey !== VY_COWORKER_KEY ||
    input.vyEntitlement.status !== 'active' ||
    !input.vyEntitlement.externalAgentId ||
    !input.vyEntitlement.externalGrantId
  ) {
    return 'coworkerInactive';
  }
  return 'ready';
}

export function readVyErrorCode(error: unknown): string | null {
  if (error instanceof VyApiError) return error.code;
  if (!error || typeof error !== 'object') return null;
  const record = error as Record<string, unknown>;
  if (typeof record['code'] === 'string' && record['code'].length > 0) return record['code'];
  const data = record['data'];
  if (data && typeof data === 'object') {
    const nested = (data as Record<string, unknown>)['code'];
    if (typeof nested === 'string' && nested.length > 0) return nested;
  }
  return null;
}

export function buildVyEndpointUrl(serverUrl: string, path: string): string {
  const base = serverUrl.replace(/\/+$/, '');
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${base}${cleanPath}`;
}

export function buildVyThreadsPath(orgId: string): string {
  return `/api/orgs/${encodeURIComponent(orgId)}/coworkers/${VY_COWORKER_KEY}/threads`;
}

export function buildVyThreadEventsPath(orgId: string, threadId: string): string {
  return `${buildVyThreadsPath(orgId)}/${encodeURIComponent(threadId)}/events`;
}

export function buildVyThreadMessagesPath(orgId: string, threadId: string): string {
  return `${buildVyThreadsPath(orgId)}/${encodeURIComponent(threadId)}/messages`;
}

export function buildVyThreadInterruptPath(orgId: string, threadId: string): string {
  return `${buildVyThreadsPath(orgId)}/${encodeURIComponent(threadId)}/interrupt`;
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function normalizeMessageRole(rawRole: unknown): VyMessageRole {
  if (rawRole === 'user') return 'user';
  if (rawRole === 'system') return 'system';
  return 'coworker';
}

export function parseVyStreamEvent(
  raw: unknown,
  eventName?: string,
  eventId?: string,
): VyStreamEvent | null {
  const obj = asObject(raw);
  if (!obj) return null;
  const type = optionalString(obj['type']) ?? optionalString(eventName);
  const sessionId = typeof obj['sessionId'] === 'string' ? obj['sessionId'] : '';
  const resolvedEventId = optionalString(obj['eventId']) ?? optionalString(eventId);
  const runId = optionalString(obj['runId']);

  switch (type) {
    case 'session.status_running':
      return {
        type,
        sessionId,
        ...(runId !== undefined ? { runId } : {}),
        ...(resolvedEventId !== undefined ? { eventId: resolvedEventId } : {}),
      };
    case 'agent.message_delta': {
      const delta = typeof obj['delta'] === 'string' ? obj['delta'] : '';
      const messageId = optionalString(obj['messageId']);
      return {
        type,
        sessionId,
        delta,
        ...(messageId !== undefined ? { messageId } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(resolvedEventId !== undefined ? { eventId: resolvedEventId } : {}),
      };
    }
    case 'agent.message_snapshot': {
      const text = typeof obj['text'] === 'string' ? obj['text'] : '';
      const messageId = optionalString(obj['messageId']);
      return {
        type,
        sessionId,
        text,
        ...(messageId !== undefined ? { messageId } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(resolvedEventId !== undefined ? { eventId: resolvedEventId } : {}),
      };
    }
    case 'agent.message': {
      const messageId = optionalString(obj['messageId']) ?? resolvedEventId ?? `msg-${Date.now()}`;
      const text = typeof obj['text'] === 'string' ? obj['text'] : '';
      const createdAt = optionalString(obj['createdAt']);
      return {
        type,
        sessionId,
        messageId,
        role: normalizeMessageRole(obj['role']),
        text,
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(resolvedEventId !== undefined ? { eventId: resolvedEventId } : {}),
      };
    }
    case 'session.status_idle':
      return {
        type,
        sessionId,
        ...(runId !== undefined ? { runId } : {}),
        ...(resolvedEventId !== undefined ? { eventId: resolvedEventId } : {}),
      };
    case 'session.error': {
      const code = optionalString(obj['code']) ?? 'EXTERNAL_AGENT_STREAM_ERROR';
      const message = typeof obj['message'] === 'string' ? obj['message'] : '';
      const retryable = typeof obj['retryable'] === 'boolean' ? obj['retryable'] : undefined;
      return {
        type,
        sessionId,
        code,
        message,
        ...(retryable !== undefined ? { retryable } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(resolvedEventId !== undefined ? { eventId: resolvedEventId } : {}),
      };
    }
    default:
      return null;
  }
}

export function parseVySseText(rawText: string): VyStreamEvent[] {
  const events: VyStreamEvent[] = [];
  let eventName = '';
  let eventId = '';
  let dataLines: string[] = [];

  const flush = () => {
    const currentEvent = eventName;
    const currentId = eventId;
    const lines = dataLines;
    eventName = '';
    eventId = '';
    dataLines = [];
    if (lines.length === 0) return;
    const rawData = lines.join('\n').trim();
    if (rawData === '' || rawData === '[DONE]') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      throw new VyApiError('EXTERNAL_AGENT_STREAM_ERROR', 503);
    }
    const event = parseVyStreamEvent(parsed, currentEvent || undefined, currentId || undefined);
    if (event) events.push(event);
  };

  for (const rawLine of rawText.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      flush();
      continue;
    }
    if (line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value;
    else if (field === 'data') dataLines.push(value);
    else if (field === 'id' && !value.includes('\0')) eventId = value;
  }
  flush();
  return events;
}

export async function* parseVySseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncIterable<VyStreamEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let eventName = '';
  let eventId = '';
  let dataLines: string[] = [];
  let completed = false;
  let aborted = false;

  const onAbort = () => {
    aborted = true;
    void reader.cancel(signal?.reason).catch(() => undefined);
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  const flushFrame = (): VyStreamEvent | null => {
    const currentEvent = eventName;
    const currentId = eventId;
    const lines = dataLines;
    eventName = '';
    eventId = '';
    dataLines = [];
    if (lines.length === 0) return null;
    const rawData = lines.join('\n').trim();
    if (rawData === '' || rawData === '[DONE]') return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      throw new VyApiError('EXTERNAL_AGENT_STREAM_ERROR', 503);
    }
    return parseVyStreamEvent(parsed, currentEvent || undefined, currentId || undefined);
  };

  const processLine = (rawLine: string): VyStreamEvent | null => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') return flushFrame();
    if (line.startsWith(':')) return null;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') eventName = value;
    else if (field === 'data') dataLines.push(value);
    else if (field === 'id' && !value.includes('\0')) eventId = value;
    return null;
  };

  try {
    if (aborted) throw new Error('AbortError');
    while (true) {
      const { value, done } = await reader.read();
      if (aborted) throw new Error('AbortError');
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        const event = processLine(line);
        if (event !== null) yield event;
        newlineIdx = buffer.indexOf('\n');
      }
    }
    buffer += decoder.decode();
    if (buffer !== '') {
      for (const line of buffer.split('\n')) {
        const event = processLine(line);
        if (event !== null) yield event;
      }
    }
    const trailing = flushFrame();
    if (trailing !== null) yield trailing;
    completed = true;
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
    if (!completed) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}

export function createInitialVyChatState(): VyChatState {
  return {
    messages: [],
    streamingText: '',
    streamingMessageId: null,
    running: false,
    activeRunId: null,
    streamError: null,
  };
}

export function applyVyStreamEvent(state: VyChatState, event: VyStreamEvent): VyChatState {
  switch (event.type) {
    case 'session.status_running':
      return {
        ...state,
        running: true,
        activeRunId: event.runId ?? state.activeRunId,
        streamError: null,
      };
    case 'agent.message_delta':
      return {
        ...state,
        running: true,
        activeRunId: event.runId ?? state.activeRunId,
        streamingMessageId: event.messageId ?? state.streamingMessageId,
        streamingText: `${state.streamingText}${event.delta}`,
      };
    case 'agent.message_snapshot':
      return {
        ...state,
        running: true,
        activeRunId: event.runId ?? state.activeRunId,
        streamingMessageId: event.messageId ?? state.streamingMessageId,
        streamingText: event.text,
      };
    case 'agent.message': {
      const existingIndex = state.messages.findIndex((m) => m.id === event.messageId);
      const nextMessage: VyChatMessage = {
        id: event.messageId,
        role: event.role,
        text: event.text,
        ...(event.createdAt !== undefined ? { createdAt: event.createdAt } : {}),
        ...(event.runId !== undefined ? { runId: event.runId } : {}),
        tainted: event.role === 'coworker',
      };
      const messages =
        existingIndex >= 0
          ? state.messages.map((m, idx) => (idx === existingIndex ? nextMessage : m))
          : [...state.messages, nextMessage];
      const clearStreaming =
        event.role !== 'user' &&
        (state.streamingMessageId === null || state.streamingMessageId === event.messageId);
      return {
        ...state,
        messages,
        ...(clearStreaming ? { streamingText: '', streamingMessageId: null } : {}),
      };
    }
    case 'session.status_idle': {
      let messages = state.messages;
      if (state.streamingText.length > 0) {
        const fallbackId = state.streamingMessageId ?? event.eventId ?? event.runId ?? `stream-${messages.length + 1}`;
        if (!messages.some((m) => m.id === fallbackId)) {
          messages = [
            ...messages,
            {
              id: fallbackId,
              role: 'coworker',
              text: state.streamingText,
              ...(event.runId !== undefined ? { runId: event.runId } : {}),
              tainted: true,
            },
          ];
        }
      }
      return {
        ...state,
        messages,
        streamingText: '',
        streamingMessageId: null,
        running: false,
        activeRunId: null,
      };
    }
    case 'session.error':
      return {
        ...state,
        running: false,
        activeRunId: null,
        streamError: {
          code: event.code,
          message: event.message,
          retryable: Boolean(event.retryable),
        },
      };
  }
}

export function replayVyEventsToChatState(events: readonly VyStreamEvent[]): VyChatState {
  let state = createInitialVyChatState();
  for (const event of events) {
    state = applyVyStreamEvent(state, event);
  }
  return {
    ...state,
    running: false,
    activeRunId: null,
  };
}

export interface VyRelayRequestOptions {
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  getAccessToken: () => Promise<string | null>;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

async function vyErrorFromResponse(response: Response): Promise<VyApiError> {
  try {
    const body = (await response.json()) as { code?: unknown; message?: unknown; error?: { code?: unknown; message?: unknown } };
    const code =
      typeof body?.code === 'string' && body.code.length > 0
        ? body.code
        : typeof body?.error?.code === 'string' && body.error.code.length > 0
          ? body.error.code
          : `HTTP_${response.status}`;
    const message =
      typeof body?.message === 'string'
        ? body.message
        : typeof body?.error?.message === 'string'
          ? body.error.message
          : undefined;
    return new VyApiError(code, response.status, message);
  } catch {
    return new VyApiError(`HTTP_${response.status}`, response.status);
  }
}

async function authorizedVyFetch(
  path: string,
  opts: VyRelayRequestOptions,
  init: RequestInit = {},
): Promise<Response> {
  const token = await opts.getAccessToken();
  if (!token) throw new VyApiError('UNAUTHENTICATED', 401);
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const baseHeaders = requestHeaders(token, opts.orgSlug);
  const initHeaders = init.headers as Record<string, string> | undefined;
  const response = await fetchFn(buildVyEndpointUrl(opts.serverUrl, path), {
    ...init,
    headers: { ...baseHeaders, ...initHeaders },
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
  });
  if (!response.ok) throw await vyErrorFromResponse(response);
  return response;
}

export async function fetchVyCoworkerStatus(
  opts: VyRelayRequestOptions,
): Promise<{ enabled: boolean; vyEntitlement: VyCoworkerEntitlement | undefined }> {
  const response = await authorizedVyFetch(`/api/orgs/${encodeURIComponent(opts.orgId)}/coworkers`, opts);
  const payload = (await response.json()) as VyCoworkerListResponse;
  return {
    enabled: Boolean(payload?.enabled),
    vyEntitlement: extractVyEntitlement(payload?.coworkers),
  };
}

export async function listVyThreads(
  opts: VyRelayRequestOptions & { limit?: number },
): Promise<VyThreadView[]> {
  const qs = opts.limit !== undefined ? `?limit=${encodeURIComponent(String(opts.limit))}` : '';
  const response = await authorizedVyFetch(`${buildVyThreadsPath(opts.orgId)}${qs}`, opts);
  const payload = (await response.json()) as { threads?: VyThreadView[] };
  return Array.isArray(payload?.threads) ? payload.threads : [];
}

export async function createVyThread(
  opts: VyRelayRequestOptions & { title?: string | null },
): Promise<VyThreadView> {
  const body = opts.title !== undefined ? { title: opts.title } : {};
  const response = await authorizedVyFetch(buildVyThreadsPath(opts.orgId), opts, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const payload = (await response.json()) as { thread: VyThreadView };
  return payload.thread;
}

export async function listVyThreadEvents(
  opts: VyRelayRequestOptions & { threadId: string; limit?: number },
): Promise<VyStreamEvent[]> {
  const qs = opts.limit !== undefined ? `?limit=${encodeURIComponent(String(opts.limit))}` : '';
  const response = await authorizedVyFetch(`${buildVyThreadEventsPath(opts.orgId, opts.threadId)}${qs}`, opts);
  const payload = (await response.json()) as { events?: unknown[] };
  const events: VyStreamEvent[] = [];
  for (const raw of payload?.events ?? []) {
    const parsed = parseVyStreamEvent(raw);
    if (parsed) events.push(parsed);
  }
  return events;
}

export async function* sendVyMessage(
  opts: VyRelayRequestOptions & {
    threadId: string;
    text: string;
    idempotencyKey: string;
  },
): AsyncIterable<VyStreamEvent> {
  const response = await authorizedVyFetch(buildVyThreadMessagesPath(opts.orgId, opts.threadId), opts, {
    method: 'POST',
    headers: {
      accept: 'text/event-stream',
      'content-type': 'application/json',
    },
    body: JSON.stringify({ text: opts.text, idempotencyKey: opts.idempotencyKey }),
  });

  if (response.body && typeof response.body.getReader === 'function') {
    yield* parseVySseStream(response.body, opts.signal);
    return;
  }

  const rawText = await response.text();
  for (const event of parseVySseText(rawText)) {
    yield event;
  }
}

export async function interruptVyRun(
  opts: VyRelayRequestOptions & { threadId: string; runId?: string },
): Promise<void> {
  const body = opts.runId !== undefined ? { runId: opts.runId } : {};
  await authorizedVyFetch(buildVyThreadInterruptPath(opts.orgId, opts.threadId), opts, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/**
 * Helper used on org switch and sign-out to wipe all Vy and Messenger query caches cleanly.
 */
export function wipeVyAndMessengerQueries(removeQueries: (filter: { queryKey: readonly unknown[] }) => void): void {
  removeQueries({ queryKey: ['vy'] });
  removeQueries({ queryKey: ['messenger'] });
}
