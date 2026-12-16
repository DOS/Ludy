// SPDX-License-Identifier: AGPL-3.0-only
// The desktop client's HTTP calls to the configured Ludy origin: public config, token identity/features, capture event suggestion/detach,
// meeting creation (which writes the consent record), capture heartbeat, live audio chunks, upload grants and final media.
// Never sends the bearer token anywhere except ludyUrl (and presigned upload POSTs only to validated storage URLs).
import type { FetchLike } from './exchange.ts';
import {
  normalizeMeetingLanguage,
  normalizeMeetingVisibility,
  normalizeSummaryTemplate,
  type BuiltInSummaryTemplate,
  type CaptureHeld,
  type MeetingLanguage,
  type MeetingVisibility,
} from './capture/consent.ts';

export interface PublicDesktopConfig {
  desktopSignIn: boolean;
  meetingsDesktopCapture: boolean;
  uploads: 'presigned' | 'direct';
  modules: string[];
}

export interface DesktopFeatures {
  meetings: boolean;
  agenda: boolean;
  notes: boolean;
}

export interface DesktopMe {
  tokenId: string;
  orgId: string;
  userId?: string;
  client: 'desktop' | 'extension';
  scopes: string[];
  expiresAt: string;
  features: DesktopFeatures;
  orgFeatures?: { meetings: boolean };
}

export interface DesktopNotificationItem {
  id: string;
  kind: string;
  subjectType: string | null;
  subjectId: string | null;
  createdAt: string;
  read: boolean;
}

/** One calendar event the start window may offer (the recorder's own, running now or starting soon). */
export interface AgendaEvent {
  id: string;
  title: string;
  startsAt: string;
  endsAt: string;
  joinHost: string | null;
}

/** The answer of meetings.captureSuggest. `suggestedId` is the one event the window may ASK about, else null. */
export interface CaptureSuggestion {
  enabled: boolean;
  events: AgendaEvent[];
  suggestedId: string | null;
}

export const CAPTURE_EVENT_NOT_NEAR = 'CAPTURE_EVENT_NOT_NEAR';
export const LINK_TARGET_NOT_FOUND = 'LINK_TARGET_NOT_FOUND';
export const PROJECT_LINK_UNAVAILABLE = 'PROJECT_LINK_UNAVAILABLE';

export interface DesktopLinkTargetOption {
  id: string;
  name: string;
}

export interface DesktopLinkTargets {
  projects: DesktopLinkTargetOption[];
  parties: DesktopLinkTargetOption[];
}

export interface AgendaPrepActionItem {
  title: string;
  dueDate: string | null;
}

export interface AgendaPrepItem {
  agendaId: string;
  previousMeetingId: string;
  previousMeetingTitle: string;
  previousMeetingDate: string;
  decisions: string[];
  openActions: AgendaPrepActionItem[];
}

export interface AgendaPrep {
  enabled: boolean;
  items: AgendaPrepItem[];
}

export type RecordingStopReason = 'user' | 'tab_closed' | 'mic_lost' | 'permission_lost' | 'storage_full' | 'left_screen' | 'unknown';
export type ConsentMethod = 'told_at_start' | 'in_invite' | 'in_writing' | 'in_call_chat';

export class DesktopApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: unknown;
  constructor(code: string, status: number, message: string, details?: unknown) {
    super(message);
    this.name = 'DesktopApiError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const REQUEST_TIMEOUT_MS = 15_000;
const REVOKE_TIMEOUT_MS = 3_000;
const UPLOAD_TIMEOUT_MS = 120_000;

async function readFailure(response: Response): Promise<DesktopApiError> {
  const raw = (await response.json().catch(() => null)) as {
    code?: unknown;
    message?: unknown;
    data?: unknown;
    json?: { code?: unknown; message?: unknown; data?: unknown };
  } | null;
  const body = raw?.json && typeof raw.json === 'object' ? raw.json : raw;
  return new DesktopApiError(
    typeof body?.code === 'string' ? body.code : 'HTTP_ERROR',
    response.status,
    typeof body?.message === 'string' ? body.message : `HTTP ${response.status}`,
    body?.data,
  );
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

export function assertGrantUrl(value: string, ludyUrl: string): URL {
  const url = new URL(value);
  const base = new URL(ludyUrl);
  const local = isLoopbackHost(url.hostname) && isLoopbackHost(base.hostname) && base.protocol === 'http:';
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) || url.username !== '' || url.password !== '') {
    throw new Error('Refused: the upload address is not a plain https address');
  }
  return url;
}

function parseDesktopMeBody(raw: unknown): DesktopMe | null {
  if (raw === null || typeof raw !== 'object') return null;
  const body = raw as Record<string, unknown>;
  const client = body.client === 'extension' ? 'extension' : body.client === 'desktop' ? 'desktop' : null;
  if (client === null) return null;
  const scopes = Array.isArray(body.scopes) ? body.scopes.filter((s): s is string => typeof s === 'string') : [];
  const f = (body.features !== null && typeof body.features === 'object' ? body.features : {}) as Record<string, unknown>;
  const rawOrgFeatures = body.orgFeatures !== null && typeof body.orgFeatures === 'object' ? (body.orgFeatures as Record<string, unknown>) : null;
  const orgFeatures = rawOrgFeatures !== null && typeof rawOrgFeatures.meetings === 'boolean' ? { meetings: rawOrgFeatures.meetings } : undefined;
  return {
    tokenId: typeof body.tokenId === 'string' ? body.tokenId : '',
    orgId: typeof body.orgId === 'string' ? body.orgId : '',
    ...(typeof body.userId === 'string' && body.userId.length > 0 ? { userId: body.userId } : {}),
    client,
    scopes,
    expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : '',
    features: {
      meetings: f.meetings === true,
      agenda: f.agenda === true,
      notes: f.notes === true,
    },
    ...(orgFeatures !== undefined ? { orgFeatures } : {}),
  };
}

export function readDesktopNotifications(raw: unknown): DesktopNotificationItem[] {
  const body = typeof raw === 'object' && raw !== null && 'json' in raw ? (raw as { json: unknown }).json : raw;
  if (typeof body !== 'object' || body === null) return [];
  const { items } = body as { items?: unknown };
  if (!Array.isArray(items)) return [];
  const out: DesktopNotificationItem[] = [];
  for (const row of items) {
    if (typeof row !== 'object' || row === null) continue;
    const rec = row as Record<string, unknown>;
    if (
      typeof rec.id !== 'string' ||
      typeof rec.kind !== 'string' ||
      typeof rec.createdAt !== 'string' ||
      Number.isNaN(Date.parse(rec.createdAt)) ||
      typeof rec.read !== 'boolean'
    ) {
      continue;
    }
    const subjectType = rec.subjectType === null ? null : typeof rec.subjectType === 'string' ? rec.subjectType : null;
    const subjectId = rec.subjectId === null ? null : typeof rec.subjectId === 'string' ? rec.subjectId : null;
    out.push({
      id: rec.id,
      kind: rec.kind,
      subjectType,
      subjectId,
      createdAt: rec.createdAt,
      read: rec.read,
    });
  }
  return out;
}

const MAX_SUGGESTED_EVENTS = 5;
const MAX_EVENT_ID_LENGTH = 64;
const MAX_LINK_TARGETS = 20;
const MAX_PREP_DECISIONS = 3;
const MAX_PREP_ACTIONS = 3;
const MAX_PREP_TEXT_CODEPOINTS = 140;
const LINK_TARGET_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function trimCodePoints(value: string, max: number): string {
  return [...value.trim()].slice(0, max).join('').trim();
}

export function readAgendaPrep(raw: unknown): AgendaPrep | null {
  const body = typeof raw === 'object' && raw !== null && 'json' in raw ? (raw as { json: unknown }).json : raw;
  if (typeof body !== 'object' || body === null) return null;
  const { enabled, items } = body as { enabled?: unknown; items?: unknown };
  if (typeof enabled !== 'boolean' || !Array.isArray(items) || items.length > MAX_SUGGESTED_EVENTS) return null;
  const out: AgendaPrepItem[] = [];
  const seen = new Set<string>();
  for (const row of items) {
    if (typeof row !== 'object' || row === null) return null;
    const rec = row as Record<string, unknown>;
    if (typeof rec.agendaId !== 'string' || !LINK_TARGET_UUID_RE.test(rec.agendaId)) return null;
    if (typeof rec.previousMeetingId !== 'string' || !LINK_TARGET_UUID_RE.test(rec.previousMeetingId)) return null;
    if (typeof rec.previousMeetingTitle !== 'string' || typeof rec.previousMeetingDate !== 'string' || Number.isNaN(Date.parse(rec.previousMeetingDate))) return null;
    if (!Array.isArray(rec.decisions) || rec.decisions.length > MAX_PREP_DECISIONS) return null;
    if (!Array.isArray(rec.openActions) || rec.openActions.length > MAX_PREP_ACTIONS) return null;

    const decisions: string[] = [];
    for (const d of rec.decisions) {
      if (typeof d !== 'string') return null;
      const clean = trimCodePoints(d, MAX_PREP_TEXT_CODEPOINTS);
      if (clean !== '') decisions.push(clean);
    }

    const openActions: AgendaPrepActionItem[] = [];
    for (const a of rec.openActions) {
      if (typeof a !== 'object' || a === null) return null;
      const itemRec = a as Record<string, unknown>;
      if (typeof itemRec.title !== 'string') return null;
      if (itemRec.dueDate !== null && typeof itemRec.dueDate !== 'string') return null;
      const cleanTitle = trimCodePoints(itemRec.title, MAX_PREP_TEXT_CODEPOINTS);
      if (cleanTitle === '') continue;
      const dueDate = typeof itemRec.dueDate === 'string' && itemRec.dueDate.trim() !== '' ? itemRec.dueDate.trim().slice(0, 32) : null;
      openActions.push({ title: cleanTitle, dueDate });
    }

    const previousMeetingTitle = trimCodePoints(rec.previousMeetingTitle, MAX_PREP_TEXT_CODEPOINTS);
    if (previousMeetingTitle === '' || (decisions.length === 0 && openActions.length === 0)) continue;
    const agendaId = rec.agendaId.toLowerCase();
    if (seen.has(agendaId)) continue;
    seen.add(agendaId);
    out.push({
      agendaId,
      previousMeetingId: rec.previousMeetingId.toLowerCase(),
      previousMeetingTitle,
      previousMeetingDate: rec.previousMeetingDate,
      decisions,
      openActions,
    });
  }
  return { enabled, items: out };
}

function readLinkTargetList(raw: unknown): DesktopLinkTargetOption[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_LINK_TARGETS) return null;
  const out: DesktopLinkTargetOption[] = [];
  const seen = new Set<string>();
  for (const row of raw) {
    if (typeof row !== 'object' || row === null) return null;
    const { id, name } = row as Record<string, unknown>;
    if (typeof id !== 'string' || !LINK_TARGET_UUID_RE.test(id)) return null;
    if (typeof name !== 'string') return null;
    const trimmed = name.trim().slice(0, 200);
    if (trimmed === '' || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: trimmed });
  }
  return out;
}

export function readLinkTargets(raw: unknown): DesktopLinkTargets | null {
  const body = typeof raw === 'object' && raw !== null && 'json' in raw ? (raw as { json: unknown }).json : raw;
  if (typeof body !== 'object' || body === null) return null;
  const { projects, parties } = body as { projects?: unknown; parties?: unknown };
  const parsedProjects = readLinkTargetList(projects);
  const parsedParties = readLinkTargetList(parties);
  if (!parsedProjects || !parsedParties) return null;
  return { projects: parsedProjects, parties: parsedParties };
}

export function readCaptureSuggestion(raw: unknown): CaptureSuggestion | null {
  const body = typeof raw === 'object' && raw !== null && 'json' in raw ? (raw as { json: unknown }).json : raw;
  if (typeof body !== 'object' || body === null) return null;
  const { enabled, events, suggestedId } = body as { enabled?: unknown; events?: unknown; suggestedId?: unknown };
  if (typeof enabled !== 'boolean' || !Array.isArray(events) || events.length > MAX_SUGGESTED_EVENTS) return null;
  const out: AgendaEvent[] = [];
  for (const e of events) {
    if (typeof e !== 'object' || e === null) return null;
    const { id, title, startsAt, endsAt, joinHost } = e as Record<string, unknown>;
    if (typeof id !== 'string' || id.length === 0 || id.length > MAX_EVENT_ID_LENGTH) return null;
    if (typeof title !== 'string' || typeof startsAt !== 'string' || typeof endsAt !== 'string' || Number.isNaN(Date.parse(startsAt)) || Number.isNaN(Date.parse(endsAt))) return null;
    if (joinHost !== null && typeof joinHost !== 'string') return null;
    out.push({
      id,
      title: title.slice(0, 200),
      startsAt,
      endsAt,
      joinHost: joinHost === null ? null : joinHost.slice(0, 100),
    });
  }
  if (suggestedId !== null && suggestedId !== undefined && typeof suggestedId !== 'string') return null;
  // The suggestion only counts when it names one of the listed events.
  const suggested = typeof suggestedId === 'string' && out.some((e) => e.id === suggestedId) ? suggestedId : null;
  return { enabled, events: out, suggestedId: suggested };
}

export function parseCaptureHeld(details: unknown): CaptureHeld | null {
  if (typeof details !== 'object' || details === null) return null;
  const { kind, since, own } = details as { kind?: unknown; since?: unknown; own?: unknown };
  return (kind === 'extension' || kind === 'app' || kind === 'desktop') && typeof since === 'string' && !Number.isNaN(new Date(since).getTime())
    ? { kind, since, ...(own === true ? { own: true as const } : {}) }
    : null;
}

const CONNECT_META_TIMEOUT_MS = 2_000;

/**
 * Probes the configured Ludy App origin for `/assets/connect-meta.json` to confirm the unified `/connect`
 * and `/connect/done` routes are deployed before switching away from legacy `/-/extension/connect`.
 * Sends no credentials and accepts only the exact literal paths `'/connect'` and `'/connect/done'`.
 */
export async function probeUnifiedConnect(fetchImpl: FetchLike, ludyUrl: string): Promise<boolean> {
  try {
    const response = await fetchImpl(`${ludyUrl}/assets/connect-meta.json`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(CONNECT_META_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return false;
    }
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    return body?.connectPath === '/connect' && body?.donePath === '/connect/done';
  } catch {
    return false;
  }
}

export async function fetchPublicConfig(fetchImpl: FetchLike, ludyUrl: string): Promise<PublicDesktopConfig> {
  try {
    const response = await fetchImpl(`${ludyUrl}/api/config`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) return { desktopSignIn: true, meetingsDesktopCapture: false, uploads: 'direct', modules: [] };
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    return {
      desktopSignIn: body?.desktopSignIn !== false,
      meetingsDesktopCapture: body?.meetingsDesktopCapture === true,
      uploads: body?.uploads === 'presigned' ? 'presigned' : 'direct',
      modules: Array.isArray(body?.modules) ? body.modules.filter((m): m is string => typeof m === 'string') : [],
    };
  } catch {
    return { desktopSignIn: true, meetingsDesktopCapture: false, uploads: 'direct', modules: [] };
  }
}

export async function revokeDesktopToken(fetchImpl: FetchLike, ludyUrl: string, token: string): Promise<void> {
  const response = await fetchImpl(`${ludyUrl}/api/extension/revoke`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: '{}',
    redirect: 'error',
    signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
  });
  await response?.body?.cancel().catch(() => undefined);
}

export type DesktopMeResult = { status: 'valid'; me: DesktopMe } | { status: 'revoked' } | { status: 'unreachable' };

export async function fetchDesktopMe(fetchImpl: FetchLike, ludyUrl: string, token: string): Promise<DesktopMeResult> {
  try {
    const response = await fetchImpl(`${ludyUrl}/api/extension/me`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status === 401) return { status: 'revoked' };
    if (response.status !== 200) return { status: 'unreachable' };
    const body = await response.json().catch(() => null);
    const me = parseDesktopMeBody(body);
    return me ? { status: 'valid', me } : { status: 'unreachable' };
  } catch {
    return { status: 'unreachable' };
  }
}

export async function fetchCaptureSuggest(fetchImpl: FetchLike, ludyUrl: string, token: string): Promise<CaptureSuggestion | null> {
  const response = await fetchImpl(`${ludyUrl}/api/rpc/meetings/captureSuggest`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ json: {} }),
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw await readFailure(response);
  return readCaptureSuggestion(await response.json().catch(() => null));
}

export async function fetchAgendaPrep(fetchImpl: FetchLike, ludyUrl: string, token: string): Promise<AgendaPrep | null> {
  try {
    const response = await fetchImpl(`${ludyUrl}/api/rpc/meetings/agenda/prep`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ json: {} }),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    return readAgendaPrep(await response.json().catch(() => null));
  } catch {
    return null;
  }
}

export async function fetchLinkTargets(fetchImpl: FetchLike, ludyUrl: string, token: string): Promise<DesktopLinkTargets> {
  try {
    const response = await fetchImpl(`${ludyUrl}/api/rpc/meetings/linkTargets`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ json: {} }),
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { projects: [], parties: [] };
    }
    return readLinkTargets(await response.json().catch(() => null)) ?? { projects: [], parties: [] };
  } catch {
    return { projects: [], parties: [] };
  }
}

/** Takes the calendar event and address off the open capture of a meeting this token created; the capture keeps recording. True when the server answered: the event is off, or nothing was left to take off (the capture was ended or already detached), which is the same end state; an HTTP error throws. */
export async function detachCaptureEvent(fetchImpl: FetchLike, ludyUrl: string, token: string, input: { meetingId: string }): Promise<boolean> {
  const response = await fetchImpl(`${ludyUrl}/api/rpc/meetings/captureDetachEvent`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ json: { meetingId: input.meetingId } }),
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw await readFailure(response);
  const out = (await response.json().catch(() => null)) as { json?: { detached?: unknown } } | null;
  return typeof out?.json?.detached === 'boolean';
}

export interface DesktopMeetingCreateInput {
  title: string;
  language?: MeetingLanguage;
  visibility?: MeetingVisibility;
  consentMethod: ConsentMethod;
  consentNoticeVersion: string;
  liveNotes: boolean;
  summaryTemplate?: BuiltInSummaryTemplate;
  agendaId?: string;
  joinUrl?: string;
  projectId?: string;
  partyId?: string;
}

export async function createDesktopMeeting(
  fetchImpl: FetchLike,
  ludyUrl: string,
  token: string,
  input: DesktopMeetingCreateInput,
  options?: { signal?: AbortSignal },
): Promise<{ meetingId: string }> {
  const capture: { agendaId?: string; joinUrl?: string } = {};
  if (input.agendaId) capture.agendaId = input.agendaId;
  if (input.joinUrl) capture.joinUrl = input.joinUrl;
  const payload = {
    json: {
      title: input.title.trim(),
      language: normalizeMeetingLanguage(input.language),
      visibility: normalizeMeetingVisibility(input.visibility),
      keepVideo: false,
      consentMethod: input.consentMethod,
      consentNoticeVersion: input.consentNoticeVersion,
      liveNotes: input.liveNotes,
      ...(input.summaryTemplate !== undefined ? { summaryTemplate: normalizeSummaryTemplate(input.summaryTemplate) } : {}),
      ...(capture.agendaId || capture.joinUrl ? { capture } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.partyId ? { partyId: input.partyId } : {}),
    },
  };
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = options?.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;
  const response = await fetchImpl(`${ludyUrl}/api/rpc/meetings/create`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(payload),
    redirect: 'error',
    signal,
  });
  if (!response.ok) throw await readFailure(response);
  const out = (await response.json().catch(() => null)) as { json?: { meetingId?: unknown } } | null;
  if (typeof out?.json?.meetingId !== 'string') throw new DesktopApiError('BAD_RESPONSE', 502, 'Máy chủ trả lời không đúng dạng');
  return { meetingId: out.json.meetingId };
}

export async function sendCaptureHeartbeat(fetchImpl: FetchLike, ludyUrl: string, token: string, input: { meetingId: string; end?: boolean }): Promise<{ open: boolean }> {
  const response = await fetchImpl(`${ludyUrl}/api/rpc/meetings/captureHeartbeat`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ json: { meetingId: input.meetingId, ...(input.end ? { end: true } : {}) } }),
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw await readFailure(response);
  const out = (await response.json().catch(() => null)) as { json?: { open?: unknown } } | null;
  return { open: out?.json?.open === true };
}

export async function sendDesktopLiveChunk(
  fetchImpl: FetchLike,
  ludyUrl: string,
  token: string,
  input: { meetingId: string; seq: number; lengthSeconds: number; bytes: Uint8Array; mimeType: string },
): Promise<void> {
  const query = new URLSearchParams({ seq: String(input.seq), lengthSeconds: String(input.lengthSeconds) });
  const base = input.mimeType.split(';')[0]?.trim() ?? '';
  const contentType = /^audio\/[\w.+-]+$/.test(base) ? base : 'application/octet-stream';
  const bodyBytes = Uint8Array.from(input.bytes);
  const response = await fetchImpl(`${ludyUrl}/api/meetings/${encodeURIComponent(input.meetingId)}/live-chunk?${query.toString()}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': contentType, 'content-length': String(bodyBytes.byteLength) },
    body: bodyBytes,
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw await readFailure(response);
}

export async function sendDesktopRecordingStopped(
  fetchImpl: FetchLike,
  ludyUrl: string,
  token: string,
  input: { meetingId: string; reason?: RecordingStopReason; lengthSeconds?: number },
): Promise<void> {
  const response = await fetchImpl(`${ludyUrl}/api/rpc/meetings/recordingStopped`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ json: { meetingId: input.meetingId, ...(input.reason ? { reason: input.reason } : {}), ...(input.lengthSeconds !== undefined ? { lengthSeconds: input.lengthSeconds } : {}) } }),
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw await readFailure(response);
}

export interface AppendMeetingNoteInput {
  meetingId: string;
  elapsedSeconds: number;
  text?: string;
}

export interface AppendMeetingNoteResult {
  meetingId: string;
  saved: true;
  updatedAt: string;
}

export async function appendMeetingNote(
  fetchImpl: FetchLike,
  ludyUrl: string,
  token: string,
  input: AppendMeetingNoteInput,
  options?: { signal?: AbortSignal },
): Promise<AppendMeetingNoteResult> {
  const timeoutSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const signal = options?.signal ? AbortSignal.any([timeoutSignal, options.signal]) : timeoutSignal;
  const elapsedSeconds = Math.min(86_400, Math.max(0, Math.floor(input.elapsedSeconds)));
  const response = await fetchImpl(`${ludyUrl}/api/rpc/meetings/notesAppend`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      json: {
        meetingId: input.meetingId,
        elapsedSeconds,
        ...(input.text !== undefined ? { text: input.text } : {}),
      },
    }),
    redirect: 'error',
    signal,
  });
  if (!response.ok) throw await readFailure(response);
  const out = (await response.json().catch(() => null)) as {
    json?: { meetingId?: unknown; saved?: unknown; updatedAt?: unknown };
  } | null;
  if (
    typeof out?.json?.meetingId !== 'string' ||
    out.json.saved !== true ||
    typeof out.json.updatedAt !== 'string'
  ) {
    throw new DesktopApiError('BAD_RESPONSE', 502, 'Máy chủ trả lời không đúng dạng');
  }
  return { meetingId: out.json.meetingId, saved: true, updatedAt: out.json.updatedAt };
}

export interface UploadMediaOptions {
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  maxRetries?: number;
}

function combineRequestSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isBusyStatus(error: unknown): boolean {
  return error instanceof DesktopApiError && (error.status === 429 || error.status === 503);
}

function isTransientUploadError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return false;
  if (error instanceof DesktopApiError) {
    return error.status === 0 || error.status === 408 || error.status === 429 || (error.status >= 500 && error.status <= 599);
  }
  if (error instanceof Error && error.name === 'AbortError') return false;
  return true;
}

async function retryWhileBusy<T>(
  run: () => Promise<T>,
  options?: UploadMediaOptions & { shouldRetry?: (error: unknown) => boolean },
): Promise<T> {
  const maxRetries = options?.maxRetries ?? 4;
  const sleep = options?.sleep ?? defaultSleep;
  const shouldRetry = options?.shouldRetry ?? isBusyStatus;
  for (let attempt = 0; ; attempt += 1) {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error ? options.signal.reason : new DOMException('Aborted', 'AbortError');
    }
    try {
      return await run();
    } catch (error) {
      if (options?.signal?.aborted || !shouldRetry(error) || attempt >= maxRetries) throw error;
      await sleep(1000 * 2 ** attempt, options?.signal);
    }
  }
}

type DesktopMediaInput = { meetingId: string; bytes: Uint8Array; mimeType: string; lengthSeconds: number; uploads: 'presigned' | 'direct'; stopReason?: RecordingStopReason };

export async function uploadDesktopMedia(
  fetchImpl: FetchLike,
  ludyUrl: string,
  token: string,
  input: DesktopMediaInput,
  options?: UploadMediaOptions,
): Promise<{ fileId: string }> {
  // The request body is a copy of the audio; it is wiped when the upload (all its tries) is over, where the runtime lets it be.
  const bodyBytes = Uint8Array.from(input.bytes);
  try {
    return await uploadPreparedMedia(fetchImpl, ludyUrl, token, input, bodyBytes, options);
  } finally {
    bodyBytes.fill(0);
  }
}

async function uploadPreparedMedia(
  fetchImpl: FetchLike,
  ludyUrl: string,
  token: string,
  input: DesktopMediaInput,
  bodyBytes: Uint8Array<ArrayBuffer>,
  options?: UploadMediaOptions,
): Promise<{ fileId: string }> {
  const base = input.mimeType.split(';')[0]?.trim() ?? '';
  const type = /^audio\/[\w.+-]+$/.test(base) ? base : 'audio/webm';
  const ext = type.endsWith('/ogg') ? 'ogg' : 'webm';

  if (input.uploads === 'presigned') {
    const grant = await retryWhileBusy(
      async () => {
        const grantRes = await fetchImpl(`${ludyUrl}/api/files/uploads`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ purpose: 'meeting_audio' }),
          redirect: 'error',
          signal: combineRequestSignal(REQUEST_TIMEOUT_MS, options?.signal),
        });
        if (!grantRes.ok) throw await readFailure(grantRes);
        return (await grantRes.json()) as { uploadId: string; url: string; fields: Record<string, string> };
      },
      { ...options, shouldRetry: (err) => isTransientUploadError(err, options?.signal) },
    );
    const target = assertGrantUrl(grant.url, ludyUrl);
    await retryWhileBusy(
      async () => {
        const form = new FormData();
        for (const [k, v] of Object.entries(grant.fields)) form.append(k, v);
        form.append('file', new Blob([bodyBytes], { type }), `meeting-${input.meetingId}.${ext}`);
        let stored: Response;
        try {
          stored = await fetchImpl(target.toString(), {
            method: 'POST',
            body: form,
            redirect: 'error',
            signal: combineRequestSignal(UPLOAD_TIMEOUT_MS, options?.signal),
          });
        } catch (error) {
          if (options?.signal?.aborted) throw error;
          throw new DesktopApiError('STORAGE_UPLOAD_FAILED', 0, 'Không tải được tệp lên kho lưu trữ');
        }
        if (!stored.ok) {
          throw new DesktopApiError('STORAGE_UPLOAD_FAILED', stored.status, 'Không tải được tệp lên kho lưu trữ');
        }
      },
      { ...options, shouldRetry: (err) => isTransientUploadError(err, options?.signal) },
    );
    return retryWhileBusy(async () => {
      const finRes = await fetchImpl(`${ludyUrl}/api/meetings/${encodeURIComponent(input.meetingId)}/media`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ uploadId: grant.uploadId, kind: 'audio', lengthSeconds: input.lengthSeconds, ...(input.stopReason ? { stopReason: input.stopReason } : {}) }),
        redirect: 'error',
        signal: combineRequestSignal(REQUEST_TIMEOUT_MS, options?.signal),
      });
      if (!finRes.ok) throw await readFailure(finRes);
      return (await finRes.json()) as { fileId: string };
    }, options);
  }

  const query = new URLSearchParams({ kind: 'audio', lengthSeconds: String(input.lengthSeconds) });
  if (input.stopReason) query.set('stopReason', input.stopReason);
  return retryWhileBusy(async () => {
    const res = await fetchImpl(`${ludyUrl}/api/meetings/${encodeURIComponent(input.meetingId)}/media?${query.toString()}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': type, 'content-length': String(bodyBytes.byteLength) },
      body: bodyBytes,
      redirect: 'error',
      signal: combineRequestSignal(UPLOAD_TIMEOUT_MS, options?.signal),
    });
    if (!res.ok) throw await readFailure(res);
    return (await res.json()) as { fileId: string };
  }, options);
}

export type DesktopMeetingServerStatus = 'ready' | 'processing' | 'completed' | 'error';

export type DesktopMeetingStatusResult =
  | {
      state: 'found';
      meetingId: string;
      status: DesktopMeetingServerStatus;
      keepVideo: boolean;
      liveNotes: boolean;
      hasAudio: boolean;
      hasVideo: boolean;
      lengthSeconds: number | null;
    }
  | { state: 'not_found' }
  | { state: 'unauthorized' }
  | { state: 'unknown' };

const VALID_MEETING_SERVER_STATUSES: ReadonlySet<string> = new Set<DesktopMeetingServerStatus>([
  'ready',
  'processing',
  'completed',
  'error',
]);

export function readDesktopMeetingStatus(raw: unknown, expectedMeetingId: string): DesktopMeetingStatusResult {
  const body = typeof raw === 'object' && raw !== null && 'json' in raw ? (raw as { json: unknown }).json : raw;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { state: 'unknown' };
  const rec = body as Record<string, unknown>;
  const normalizedExpected = typeof expectedMeetingId === 'string' ? expectedMeetingId.trim().toLowerCase() : '';
  if (!LINK_TARGET_UUID_RE.test(normalizedExpected)) return { state: 'unknown' };
  if (typeof rec.meetingId !== 'string' || rec.meetingId.trim().toLowerCase() !== normalizedExpected) {
    return { state: 'unknown' };
  }
  if (
    typeof rec.status !== 'string' ||
    !VALID_MEETING_SERVER_STATUSES.has(rec.status) ||
    typeof rec.keepVideo !== 'boolean' ||
    typeof rec.liveNotes !== 'boolean' ||
    typeof rec.hasAudio !== 'boolean' ||
    typeof rec.hasVideo !== 'boolean'
  ) {
    return { state: 'unknown' };
  }
  const lengthSeconds =
    typeof rec.lengthSeconds === 'number' && Number.isFinite(rec.lengthSeconds) && rec.lengthSeconds >= 0
      ? Math.round(rec.lengthSeconds)
      : null;
  return {
    state: 'found',
    meetingId: normalizedExpected,
    status: rec.status as DesktopMeetingServerStatus,
    keepVideo: rec.keepVideo,
    liveNotes: rec.liveNotes,
    hasAudio: rec.hasAudio,
    hasVideo: rec.hasVideo,
    lengthSeconds,
  };
}

export async function fetchDesktopMeetingStatus(
  fetchImpl: FetchLike,
  ludyUrl: string,
  token: string,
  meetingId: string,
  options?: { signal?: AbortSignal },
): Promise<DesktopMeetingStatusResult> {
  const normalizedId = typeof meetingId === 'string' ? meetingId.trim().toLowerCase() : '';
  if (!LINK_TARGET_UUID_RE.test(normalizedId)) return { state: 'unknown' };
  try {
    const response = await fetchImpl(`${ludyUrl}/api/rpc/meetings/extensionStatus`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ json: { meetingId: normalizedId } }),
      redirect: 'error',
      signal: combineRequestSignal(REQUEST_TIMEOUT_MS, options?.signal),
    });
    if (response.status === 404) {
      await response.body?.cancel().catch(() => undefined);
      return { state: 'not_found' };
    }
    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      return { state: 'unauthorized' };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return { state: 'unknown' };
    }
    return readDesktopMeetingStatus(await response.json().catch(() => null), normalizedId);
  } catch {
    return { state: 'unknown' };
  }
}

export async function fetchDesktopNotifications(
  fetchImpl: FetchLike,
  ludyUrl: string,
  token: string,
): Promise<DesktopNotificationItem[]> {
  const response = await fetchImpl(`${ludyUrl}/api/rpc/notifications/desktopFeed`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ json: {} }),
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw await readFailure(response);
  return readDesktopNotifications(await response.json().catch(() => null));
}

export async function clipDesktopNote(
  fetchImpl: FetchLike,
  ludyUrl: string,
  token: string,
  input: { title: string; body: string; tags: string[] },
): Promise<{ noteId: string }> {
  const response = await fetchImpl(`${ludyUrl}/api/rpc/notes/clip`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ json: { title: input.title, body: input.body, tags: input.tags } }),
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw await readFailure(response);
  const out = (await response.json().catch(() => null)) as { json?: { noteId?: unknown } } | null;
  if (typeof out?.json?.noteId !== 'string') throw new DesktopApiError('BAD_RESPONSE', 502, 'Máy chủ trả lời không đúng dạng');
  return { noteId: out.json.noteId };
}

export async function quickCaptureDesktopTodo(
  fetchImpl: FetchLike,
  ludyUrl: string,
  token: string,
  input: { title: string; details: string; dueOn: string | null; dueTime: string | null; timeZone?: string },
): Promise<{ todoId: string }> {
  const response = await fetchImpl(`${ludyUrl}/api/rpc/notes/todos/quickCapture`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      json: {
        title: input.title,
        details: input.details,
        dueOn: input.dueOn,
        dueTime: input.dueTime,
        ...(input.timeZone ? { timeZone: input.timeZone } : {}),
      },
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw await readFailure(response);
  const out = (await response.json().catch(() => null)) as { json?: { todoId?: unknown } } | null;
  if (typeof out?.json?.todoId !== 'string') throw new DesktopApiError('BAD_RESPONSE', 502, 'Máy chủ trả lời không đúng dạng');
  return { todoId: out.json.todoId };
}
