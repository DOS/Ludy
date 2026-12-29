// SPDX-License-Identifier: AGPL-3.0-only
// Client and SSE stream consumer for Ludy's authenticated coworker chat relay (#5683, Refs #5673, #5682).
// Treats all streamed coworker text as untrusted data (ADR-0018) and surfaces kernel error codes cleanly.
import type { AiMeter, CoworkerKey } from '@ludy/kernel-contract';
import { apiUrl } from './api-base.ts';
import { accessToken } from './auth.ts';
import {
  stripFramedAttachmentEnvelope,
  validateVyAttachmentFile,
  type CoworkerAttachmentDispatchResult,
  type CoworkerAttachmentExtractionStatus,
  type CoworkerAttachmentView,
  type CoworkerAttachmentWorkflowTarget,
  type MessageAttachmentPill,
} from './coworker-chat-attachments.ts';
import { ApiError, apiErrorFromResponse } from './errors.ts';
import { requestHeaders } from './org-access.ts';
import {
  addToolCall,
  addToolResult,
  parseToolCall,
  parseToolResult,
  type VyToolCall,
  type VyToolResult,
  type VyToolStep,
} from './vy-tool-trace.ts';

export type {
  CoworkerAttachmentDispatchResult,
  CoworkerAttachmentExtractionStatus,
  CoworkerAttachmentView,
  CoworkerAttachmentWorkflowTarget,
  MessageAttachmentPill,
};

export const CHAT_COWORKER_KEYS = ['gm', 'finance', 'sales', 'marketing'] as const;
export type ChatCoworkerKey = Exclude<CoworkerKey, 'system'>;

export type CoworkerEntitlementStatus = 'active' | 'disabled' | 'suspended';

export interface CoworkerEntitlementView {
  id: string;
  coworkerKey: CoworkerKey;
  status: CoworkerEntitlementStatus;
  externalAgentId: string | null;
  externalGrantId: string | null;
  updatedAt: string;
  updatedBy: string | null;
}

export interface CoworkerThreadView {
  id: string;
  coworkerKey: CoworkerKey;
  externalAgentId: string;
  externalSessionId: string;
  title: string | null;
  archivedAt: string | null;
  pinnedAt?: string | null | undefined;
  taskId?: string | null | undefined;
  proposalId?: string | null | undefined;
  channelId?: string | null | undefined;
  createdAt: string;
  updatedAt: string;
}

export interface CoworkerListResponse {
  enabled: boolean;
  provisioningEnabled?: boolean;
  coworkers: CoworkerEntitlementView[];
  mcpConnected?: boolean | undefined;
  mcpStatusScope?: 'org' | 'member' | undefined;
}

export interface CoworkerUsage {
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
}

export type CoworkerMessageRole = 'coworker' | 'user' | 'system';

export type CoworkerStreamEvent =
  | {
      type: 'session.status_running';
      sessionId: string;
      runId?: string | undefined;
      eventId?: string | undefined;
    }
  | {
      type: 'agent.message_delta';
      sessionId: string;
      delta: string;
      messageId?: string | undefined;
      runId?: string | undefined;
      eventId?: string | undefined;
    }
  | {
      type: 'agent.message_snapshot';
      sessionId: string;
      text: string;
      messageId?: string | undefined;
      runId?: string | undefined;
      eventId?: string | undefined;
    }
  | {
      type: 'agent.message';
      sessionId: string;
      messageId: string;
      role: CoworkerMessageRole;
      text: string;
      createdAt?: string | undefined;
      runId?: string | undefined;
      eventId?: string | undefined;
      usage?: CoworkerUsage | undefined;
    }
  | ({
      type: 'agent.tool_call';
      sessionId: string;
      runId?: string | undefined;
      eventId?: string | undefined;
    } & VyToolCall)
  | ({
      type: 'agent.tool_result';
      sessionId: string;
      runId?: string | undefined;
      eventId?: string | undefined;
    } & VyToolResult)
  | {
      type: 'session.status_idle';
      sessionId: string;
      runId?: string | undefined;
      eventId?: string | undefined;
      usage?: CoworkerUsage | undefined;
    }
  | {
      type: 'session.error';
      sessionId: string;
      code: string;
      message: string;
      retryable?: boolean | undefined;
      runId?: string | undefined;
      eventId?: string | undefined;
    };

export interface CoworkerEventsPage {
  events: CoworkerStreamEvent[];
  nextCursor: string | null;
}

export interface CoworkerInterruptResult {
  sessionId: string;
  interrupted: boolean;
  runId?: string | undefined;
}

export interface CoworkerChatMessage {
  id: string;
  role: CoworkerMessageRole;
  text: string;
  createdAt?: string | undefined;
  runId?: string | undefined;
  tainted: boolean;
  attachments?: readonly MessageAttachmentPill[] | undefined;
  /** Tools used before this reply (#13586): tainted display data. */
  tools?: readonly VyToolStep[] | undefined;
}

export interface CoworkerChatState {
  messages: CoworkerChatMessage[];
  streamingText: string;
  streamingMessageId: string | null;
  /** Tools of the reply being written; they move onto its message when it lands. */
  streamingTools?: readonly VyToolStep[] | undefined;
  running: boolean;
  activeRunId: string | null;
  streamError: { code: string; message: string; retryable: boolean } | null;
}

export type CoworkerChatStatus =
  | 'loading'
  | 'ready'
  | 'noPermission'
  | 'aiOff'
  | 'budgetStop'
  | 'unconfigured'
  | 'killSwitch'
  | 'oauthRequired'
  | 'coworkerInactive';

export interface ClientRequestOptions {
  orgId: string;
  orgSlug?: string | null | undefined;
  signal?: AbortSignal | undefined;
  fetchImpl?: typeof fetch | undefined;
}

const IDEMPOTENCY_FALLBACK_RE = /[^A-Za-z0-9._:-]/g;

export function createIdempotencyKey(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const randomPart = Math.random().toString(36).slice(2, 12);
  return `ludy-${Date.now().toString(36)}-${randomPart}`.replace(IDEMPOTENCY_FALLBACK_RE, '');
}

function asObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function parseUsage(value: unknown): CoworkerUsage | undefined {
  const obj = asObject(value);
  if (!obj) return undefined;
  const inputTokens = typeof obj['inputTokens'] === 'number' && Number.isFinite(obj['inputTokens']) ? obj['inputTokens'] : undefined;
  const outputTokens = typeof obj['outputTokens'] === 'number' && Number.isFinite(obj['outputTokens']) ? obj['outputTokens'] : undefined;
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
  };
}

function normalizeMessageRole(rawRole: unknown): CoworkerMessageRole {
  if (rawRole === 'user') return 'user';
  if (rawRole === 'system') return 'system';
  return 'coworker';
}

/**
 * Parses a raw JSON payload from the kernel coworker-chat SSE stream or event replay endpoint.
 * Unknown event types return null so forward-compatible frames never break the UI.
 */
export function parseCoworkerStreamEvent(
  raw: unknown,
  eventName?: string,
  eventId?: string,
): CoworkerStreamEvent | null {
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
      const messageId = optionalString(obj['messageId']) ?? resolvedEventId ?? createIdempotencyKey();
      const text = typeof obj['text'] === 'string' ? obj['text'] : '';
      const createdAt = optionalString(obj['createdAt']);
      const usage = parseUsage(obj['usage']);
      return {
        type,
        sessionId,
        messageId,
        role: normalizeMessageRole(obj['role']),
        text,
        ...(createdAt !== undefined ? { createdAt } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(resolvedEventId !== undefined ? { eventId: resolvedEventId } : {}),
        ...(usage !== undefined ? { usage } : {}),
      };
    }
    case 'agent.tool_call':
    case 'agent.tool_result': {
      const ids = {
        sessionId,
        ...(runId !== undefined ? { runId } : {}),
        ...(resolvedEventId !== undefined ? { eventId: resolvedEventId } : {}),
      };
      if (type === 'agent.tool_call') {
        const call = parseToolCall(obj);
        return call ? { type, ...ids, ...call } : null;
      }
      const result = parseToolResult(obj);
      return result ? { type, ...ids, ...result } : null;
    }
    case 'session.status_idle': {
      const usage = parseUsage(obj['usage']);
      return {
        type,
        sessionId,
        ...(runId !== undefined ? { runId } : {}),
        ...(resolvedEventId !== undefined ? { eventId: resolvedEventId } : {}),
        ...(usage !== undefined ? { usage } : {}),
      };
    }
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

/**
 * Parses an SSE ReadableStream emitted by POST /api/orgs/:orgId/coworkers/:key/threads/:threadId/messages.
 */
export async function* parseCoworkerSseStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncIterable<CoworkerStreamEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let eventName = '';
  let eventId = '';
  let dataLines: string[] = [];
  let completed = false;
  let abortedBySignal = false;
  let cancelPromise: Promise<void> | null = null;

  const onAbort = () => {
    abortedBySignal = true;
    cancelPromise ??= reader.cancel(signal?.reason).catch(() => {});
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  const flushFrame = (): CoworkerStreamEvent | null => {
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
      throw new ApiError('EXTERNAL_AGENT_STREAM_ERROR', 503, null);
    }
    return parseCoworkerStreamEvent(parsed, currentEvent || undefined, currentId || undefined);
  };

  const processLine = (rawLine: string): CoworkerStreamEvent | null => {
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
    if (abortedBySignal) {
      throw signal?.reason ?? new DOMException('Aborted', 'AbortError');
    }
    while (true) {
      const { value, done } = await reader.read();
      if (abortedBySignal) {
        throw signal?.reason ?? new DOMException('Aborted', 'AbortError');
      }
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
      cancelPromise ??= reader.cancel().catch(() => {});
      await cancelPromise;
    }
    reader.releaseLock();
  }
}

async function authorizedFetch(
  path: string,
  opts: ClientRequestOptions,
  init: RequestInit = {},
): Promise<Response> {
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const baseHeaders = requestHeaders(await accessToken(), opts.orgSlug ?? null);
  const initHeaders = init.headers as Record<string, string> | undefined;
  const response = await fetchFn(apiUrl(path), {
    ...init,
    headers: { ...baseHeaders, ...initHeaders },
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
  });
  if (!response.ok) throw await apiErrorFromResponse(response);
  return response;
}

export async function listCoworkers(opts: ClientRequestOptions): Promise<CoworkerListResponse> {
  const response = await authorizedFetch(`/api/orgs/${encodeURIComponent(opts.orgId)}/coworkers`, opts);
  return (await response.json()) as CoworkerListResponse;
}

/** The bound of an external agent or grant id, as the server holds it. */
export const COWORKER_EXTERNAL_ID_MAX = 128;

/** Whether a typed external id is one the server accepts: 1 to 128 characters after trimming, no control characters. */
export function isValidExternalId(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > COWORKER_EXTERNAL_ID_MAX) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  return true;
}

/** A grant id for the screen: never in full, only the last four characters of one long enough to hide the rest. */
export function maskGrantId(value: string | null): string | null {
  if (value === null || value === '') return null;
  return value.length > 8 ? `••••${value.slice(-4)}` : '••••';
}

/** Turns a coworker on or off for the org (owners and admins; R1). Omit external ids for 1-click gateway provisioning (#7289). */
export async function setCoworkerEntitlement(
  opts: ClientRequestOptions & {
    coworkerKey: CoworkerKey;
    status: CoworkerEntitlementStatus;
    externalAgentId?: string | null | undefined;
    externalGrantId?: string | null | undefined;
  },
): Promise<{ entitlement: CoworkerEntitlementView }> {
  const response = await authorizedFetch(`/api/orgs/${encodeURIComponent(opts.orgId)}/coworkers/${encodeURIComponent(opts.coworkerKey)}`, opts, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      status: opts.status,
      ...(opts.externalAgentId !== undefined ? { externalAgentId: opts.externalAgentId } : {}),
      ...(opts.externalGrantId !== undefined ? { externalGrantId: opts.externalGrantId } : {}),
    }),
  });
  return (await response.json()) as { entitlement: CoworkerEntitlementView };
}

export async function listThreads(
  opts: ClientRequestOptions & {
    coworkerKey: ChatCoworkerKey;
    includeArchived?: boolean | undefined;
    taskId?: string | undefined;
    proposalId?: string | undefined;
    channelId?: string | undefined;
    limit?: number | undefined;
  },
): Promise<{ threads: CoworkerThreadView[] }> {
  const params = new URLSearchParams();
  if (opts.includeArchived) params.set('includeArchived', 'true');
  if (opts.taskId !== undefined) params.set('taskId', opts.taskId);
  if (opts.proposalId !== undefined) params.set('proposalId', opts.proposalId);
  if (opts.channelId !== undefined) params.set('channelId', opts.channelId);
  if (opts.limit !== undefined) params.set('limit', String(opts.limit));
  const qs = params.toString();
  const basePath = `/api/orgs/${encodeURIComponent(opts.orgId)}/coworkers/${encodeURIComponent(opts.coworkerKey)}/threads`;
  const response = await authorizedFetch(qs ? `${basePath}?${qs}` : basePath, opts);
  return (await response.json()) as { threads: CoworkerThreadView[] };
}

export async function createThread(
  opts: ClientRequestOptions & {
    coworkerKey: ChatCoworkerKey;
    title?: string | null | undefined;
    taskId?: string | null | undefined;
    proposalId?: string | null | undefined;
    channelId?: string | null | undefined;
  },
): Promise<{ thread: CoworkerThreadView }> {
  const body: Record<string, unknown> = {
    ...(opts.title !== undefined ? { title: opts.title } : {}),
    ...(opts.taskId !== undefined ? { taskId: opts.taskId } : {}),
    ...(opts.proposalId !== undefined ? { proposalId: opts.proposalId } : {}),
    ...(opts.channelId !== undefined ? { channelId: opts.channelId } : {}),
  };
  const response = await authorizedFetch(
    `/api/orgs/${encodeURIComponent(opts.orgId)}/coworkers/${encodeURIComponent(opts.coworkerKey)}/threads`,
    opts,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  return (await response.json()) as { thread: CoworkerThreadView };
}

export async function updateThread(
  opts: ClientRequestOptions & {
    coworkerKey: ChatCoworkerKey;
    threadId: string;
    title?: string | null | undefined;
    archived?: boolean | undefined;
    pinned?: boolean | undefined;
    taskId?: string | null | undefined;
    proposalId?: string | null | undefined;
    channelId?: string | null | undefined;
  },
): Promise<{ thread: CoworkerThreadView }> {
  const body: Record<string, unknown> = {
    ...(opts.title !== undefined ? { title: opts.title } : {}),
    ...(opts.archived !== undefined ? { archived: opts.archived } : {}),
    ...(opts.pinned !== undefined ? { pinned: opts.pinned } : {}),
    ...(opts.taskId !== undefined ? { taskId: opts.taskId } : {}),
    ...(opts.proposalId !== undefined ? { proposalId: opts.proposalId } : {}),
    ...(opts.channelId !== undefined ? { channelId: opts.channelId } : {}),
  };
  const response = await authorizedFetch(
    `/api/orgs/${encodeURIComponent(opts.orgId)}/coworkers/${encodeURIComponent(opts.coworkerKey)}/threads/${encodeURIComponent(opts.threadId)}`,
    opts,
    {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  return (await response.json()) as { thread: CoworkerThreadView };
}

export async function* streamMessage(
  opts: ClientRequestOptions & {
    coworkerKey: ChatCoworkerKey;
    threadId: string;
    text: string;
    attachmentIds?: readonly string[] | undefined;
    idempotencyKey?: string | undefined;
  },
): AsyncIterable<CoworkerStreamEvent> {
  const idempotencyKey = opts.idempotencyKey ?? createIdempotencyKey();
  const attachmentIds = opts.attachmentIds && opts.attachmentIds.length > 0 ? [...opts.attachmentIds] : undefined;
  const payload: Record<string, unknown> = {
    ...(opts.text !== '' || !attachmentIds ? { text: opts.text } : {}),
    ...(attachmentIds ? { attachmentIds } : {}),
    idempotencyKey,
  };
  const response = await authorizedFetch(
    `/api/orgs/${encodeURIComponent(opts.orgId)}/coworkers/${encodeURIComponent(opts.coworkerKey)}/threads/${encodeURIComponent(opts.threadId)}/messages`,
    opts,
    {
      method: 'POST',
      headers: {
        accept: 'text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    },
  );
  if (!response.body) {
    throw new ApiError('EXTERNAL_AGENT_STREAM_ERROR', 503, null);
  }
  yield* parseCoworkerSseStream(response.body, opts.signal);
}

function parseRetryAfterMs(header: string | null): number {
  if (!header) return 500;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(5_000, Math.max(200, Math.round(seconds * 1_000)));
  }
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) {
    return Math.min(5_000, Math.max(200, dateMs - Date.now()));
  }
  return 500;
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function uploadCoworkerAttachment(
  opts: ClientRequestOptions & {
    threadId: string;
    file: File;
  },
): Promise<{ attachment: CoworkerAttachmentView; accepted: boolean }> {
  const path = `/api/orgs/${encodeURIComponent(opts.orgId)}/coworkers/gm/threads/${encodeURIComponent(opts.threadId)}/attachments`;
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;

  const filename = (opts.file.name || '').trim() || 'attachment';
  let uploadPart: Blob = opts.file;
  if (!opts.file.type) {
    const validated = validateVyAttachmentFile(opts.file);
    if (validated.ok) {
      uploadPart =
        typeof File === 'function'
          ? new File([opts.file], filename, {
              type: validated.contentType,
              lastModified: opts.file.lastModified,
            })
          : new Blob([opts.file], { type: validated.contentType });
    }
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const form = new FormData();
    form.append('file', uploadPart, filename);
    const baseHeaders = requestHeaders(await accessToken(), opts.orgSlug ?? null);
    const response = await fetchFn(apiUrl(path), {
      method: 'POST',
      body: form,
      headers: baseHeaders,
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
    if (response.ok) {
      const data = (await response.json()) as { attachment: CoworkerAttachmentView };
      return { attachment: data.attachment, accepted: response.status === 202 };
    }
    if (response.status === 429 && attempt === 0) {
      const delayMs = parseRetryAfterMs(response.headers.get('retry-after'));
      await waitAbortable(delayMs, opts.signal);
      continue;
    }
    throw await apiErrorFromResponse(response);
  }
  throw new ApiError('RATE_LIMITED', 429, null);
}

export async function listCoworkerAttachments(
  opts: ClientRequestOptions & {
    threadId: string;
  },
): Promise<{ attachments: CoworkerAttachmentView[] }> {
  const response = await authorizedFetch(
    `/api/orgs/${encodeURIComponent(opts.orgId)}/coworkers/gm/threads/${encodeURIComponent(opts.threadId)}/attachments`,
    opts,
  );
  const raw = (await response.json().catch(() => null)) as { attachments?: unknown } | null;
  return {
    attachments: Array.isArray(raw?.attachments) ? (raw.attachments as CoworkerAttachmentView[]) : [],
  };
}

export async function deleteCoworkerAttachment(
  opts: ClientRequestOptions & {
    threadId: string;
    attachmentId: string;
  },
): Promise<void> {
  await authorizedFetch(
    `/api/orgs/${encodeURIComponent(opts.orgId)}/coworkers/gm/threads/${encodeURIComponent(opts.threadId)}/attachments/${encodeURIComponent(opts.attachmentId)}`,
    opts,
    { method: 'DELETE' },
  );
}

export async function dispatchCoworkerAttachment(
  opts: ClientRequestOptions & {
    threadId: string;
    attachmentId: string;
    target: CoworkerAttachmentWorkflowTarget;
    targetParams?:
      | {
          partyId?: string | undefined;
          dealId?: string | undefined;
          legalEntityId?: string | undefined;
          openingId?: string | undefined;
        }
      | undefined;
  },
): Promise<CoworkerAttachmentDispatchResult> {
  const body: Record<string, unknown> = { target: opts.target };
  if (opts.targetParams) {
    const cleanedParams = Object.fromEntries(
      Object.entries(opts.targetParams).filter(([, value]) => typeof value === 'string' && value.length > 0),
    );
    if (Object.keys(cleanedParams).length > 0) {
      body['targetParams'] = cleanedParams;
    }
  }
  const response = await authorizedFetch(
    `/api/orgs/${encodeURIComponent(opts.orgId)}/coworkers/gm/threads/${encodeURIComponent(opts.threadId)}/attachments/${encodeURIComponent(opts.attachmentId)}/dispatch`,
    opts,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  return (await response.json()) as CoworkerAttachmentDispatchResult;
}

export async function listEvents(
  opts: ClientRequestOptions & {
    coworkerKey: ChatCoworkerKey;
    threadId: string;
    cursor?: string | undefined;
    limit?: number | undefined;
  },
): Promise<CoworkerEventsPage> {
  const params = new URLSearchParams();
  if (opts.cursor !== undefined) params.set('cursor', opts.cursor);
  if (opts.limit !== undefined) params.set('limit', String(opts.limit));
  const qs = params.toString();
  const basePath = `/api/orgs/${encodeURIComponent(opts.orgId)}/coworkers/${encodeURIComponent(opts.coworkerKey)}/threads/${encodeURIComponent(opts.threadId)}/events`;
  const response = await authorizedFetch(qs ? `${basePath}?${qs}` : basePath, opts);
  const raw = (await response.json()) as { events?: unknown[]; nextCursor?: string | null };
  const events: CoworkerStreamEvent[] = [];
  for (const item of raw.events ?? []) {
    const parsed = parseCoworkerStreamEvent(item);
    if (parsed) events.push(parsed);
  }
  return {
    events,
    nextCursor: typeof raw.nextCursor === 'string' ? raw.nextCursor : null,
  };
}

export async function interruptRun(
  opts: ClientRequestOptions & {
    coworkerKey: ChatCoworkerKey;
    threadId: string;
    runId?: string | undefined;
  },
): Promise<CoworkerInterruptResult> {
  const body = opts.runId !== undefined ? { runId: opts.runId } : {};
  const response = await authorizedFetch(
    `/api/orgs/${encodeURIComponent(opts.orgId)}/coworkers/${encodeURIComponent(opts.coworkerKey)}/threads/${encodeURIComponent(opts.threadId)}/interrupt`,
    opts,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  return (await response.json()) as CoworkerInterruptResult;
}

export function createInitialChatState(): CoworkerChatState {
  return {
    messages: [],
    streamingText: '',
    streamingMessageId: null,
    running: false,
    activeRunId: null,
    streamError: null,
  };
}

/**
 * Ends a turn whose tools have no reply after them: they go to the turn's last reply, or to a reply with no text, so a
 * connect card is not lost and the tools never land on the next turn (the cache keeps no turn boundary, #13586).
 */
function settleStreamingTools(state: CoworkerChatState): CoworkerChatState {
  const pending = state.streamingTools;
  const rest = withoutStreamingTools(state);
  if (pending === undefined || pending.length === 0) return rest;
  const last = state.messages.at(-1);
  if (last?.role === 'coworker') {
    return { ...rest, messages: [...state.messages.slice(0, -1), { ...last, tools: [...(last.tools ?? []), ...pending] }] };
  }
  return {
    ...rest,
    messages: [...state.messages, { id: `tools-${state.messages.length}`, role: 'coworker', text: '', tainted: true, tools: pending }],
  };
}

function withoutStreamingTools(state: CoworkerChatState): CoworkerChatState {
  if (state.streamingTools === undefined) return state;
  const { streamingTools: _dropped, ...rest } = state;
  return rest;
}

/**
 * Pure reducer applying a single CoworkerStreamEvent to chat state.
 * Preserves deterministic snapshot replacement and deduplicates replayed message IDs.
 */
export function applyStreamEventToChatState(
  previous: CoworkerChatState,
  event: CoworkerStreamEvent,
): CoworkerChatState {
  const turnEnds =
    (event.type === 'agent.message' && event.role === 'user') ||
    (event.type === 'session.status_idle' && previous.streamingText.length === 0);
  const state = turnEnds ? settleStreamingTools(previous) : previous;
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
    case 'agent.tool_call':
      return {
        ...state,
        running: true,
        activeRunId: event.runId ?? state.activeRunId,
        streamingTools: addToolCall(state.streamingTools ?? [], event),
      };
    case 'agent.tool_result':
      return {
        ...state,
        running: true,
        activeRunId: event.runId ?? state.activeRunId,
        streamingTools: addToolResult(state.streamingTools ?? [], event),
      };
    case 'agent.message': {
      const existingIndex = state.messages.findIndex((m) => m.id === event.messageId);
      const earlier = state.messages[existingIndex]?.tools;
      const pending = state.streamingTools;
      // A reply sent again keeps its earlier steps; a replayed step replaces its first copy.
      const merged =
        earlier && pending
          ? [...earlier.filter((step) => !pending.some((next) => next.id === step.id)), ...pending]
          : (pending ?? earlier);
      const tools = event.role === 'coworker' ? merged : undefined;
      const parsedUser = event.role === 'user' ? stripFramedAttachmentEnvelope(event.text) : null;
      const nextMessage: CoworkerChatMessage = {
        id: event.messageId,
        role: event.role,
        text: parsedUser ? parsedUser.displayText : event.text,
        ...(event.createdAt !== undefined ? { createdAt: event.createdAt } : {}),
        ...(event.runId !== undefined ? { runId: event.runId } : {}),
        tainted: event.role === 'coworker',
        ...(parsedUser && parsedUser.attachments.length > 0 ? { attachments: parsedUser.attachments } : {}),
        ...(tools !== undefined ? { tools } : {}),
      };
      const messages =
        existingIndex >= 0
          ? state.messages.map((m, idx) => (idx === existingIndex ? nextMessage : m))
          : [...state.messages, nextMessage];
      const clearStreaming =
        event.role !== 'user' &&
        (state.streamingMessageId === null || state.streamingMessageId === event.messageId);
      return {
        ...(event.role === 'coworker' ? withoutStreamingTools(state) : state),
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
              ...(state.streamingTools !== undefined ? { tools: state.streamingTools } : {}),
            },
          ];
        }
      }
      return {
        ...withoutStreamingTools(state),
        messages,
        streamingText: '',
        streamingMessageId: null,
        running: false,
        activeRunId: null,
      };
    }
    case 'session.error':
      return {
        ...withoutStreamingTools(state),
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

export function replayEventsToChatState(events: readonly CoworkerStreamEvent[]): CoworkerChatState {
  let state = createInitialChatState();
  for (const event of events) {
    state = applyStreamEventToChatState(state, event);
  }
  return {
    ...settleStreamingTools(state),
    running: false,
    activeRunId: null,
  };
}

/**
 * Resolves the calm non-blocking status of coworker chat from permissions, AI meter, server config,
 * active entitlement, and any surfaced kernel error code.
 */
export function resolveCoworkerChatStatus(input: {
  canUseVy: boolean;
  permissionsLoaded: boolean;
  aiMeter: Pick<AiMeter, 'aiOn' | 'state'> | undefined;
  relayEnabled: boolean | undefined;
  relayLoading?: boolean | undefined;
  relayError?: boolean | undefined;
  selectedEntitlement: CoworkerEntitlementView | undefined;
  errorCode?: string | null | undefined;
}): CoworkerChatStatus {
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
    input.selectedEntitlement === undefined ||
    input.selectedEntitlement.status !== 'active' ||
    !input.selectedEntitlement.externalAgentId ||
    !input.selectedEntitlement.externalGrantId
  ) {
    return 'coworkerInactive';
  }
  return 'ready';
}
