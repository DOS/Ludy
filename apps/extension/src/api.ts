// SPDX-License-Identifier: AGPL-3.0-only
// The extension's only network path (ADR-0047 point 10, plan section 5.7). Every request goes to the configured Ludy
// address, built by `ludyUrl`, which refuses any other origin before a request is made; none carries cookies. The one
// exception is the staged upload of a recording to the storage address the configured Ludy server itself granted (a
// single-use signed form, https only), the same step the app takes. The bearer token is the extension token.
import { isLocalhost, ludyUrl } from './ludy-address.ts';
import type { Me } from './features.ts';
import { readAgendaNext, readAgendaPrep, type AgendaNext, type AgendaPrep } from './agenda.ts';
import {
  normalizeMeetingLanguage,
  normalizeMeetingVisibility,
  normalizeSummaryTemplate,
  type BuiltInSummaryTemplate,
  type ConsentMethod,
  type MeetingLanguage,
  type MeetingVisibility,
} from './consent.ts';
import type { MeetingServerStatus } from './recent-meetings.ts';
import type { RecordingStopReason } from '@ludy/meeting-recorder';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class LudyError extends Error {
  code: string;
  status: number;
  // What the server added to the refusal (a DomainError's details), when it did: the kind and time of CAPTURE_ALREADY_RUNNING.
  details: unknown;
  constructor(code: string, status: number, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

// The body of a refusal: the route's own `{code, message}`, or the RPC wire form `{json: {code, message, data}}` that the app's procedures answer in.
async function failure(response: Response): Promise<LudyError> {
  const raw = (await response.json().catch(() => null)) as { code?: unknown; message?: unknown; data?: unknown; json?: { code?: unknown; message?: unknown; data?: unknown } } | null;
  const body = raw?.json && typeof raw.json === 'object' ? raw.json : raw;
  return new LudyError(typeof body?.code === 'string' ? body.code : 'HTTP_ERROR', response.status, typeof body?.message === 'string' ? body.message : `HTTP ${response.status}`, body?.data);
}

// A signed form's address: https, no credentials. Plain http is accepted only when the configured Ludy address is itself
// plain http on localhost (a stack on the member's own machine), and then only for localhost.
export function assertGrantUrl(value: string, address: string): URL {
  const url = new URL(value);
  const local = isLocalhost(url.hostname) && isLocalhost(new URL(address).hostname) && new URL(address).protocol === 'http:';
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) || url.username !== '' || url.password !== '') {
    throw new Error('Refused: the upload address is not a plain https address');
  }
  return url;
}

export interface Uploaded {
  fileId: string;
}

export interface NoteClipInput {
  title: string;
  body?: string;
  tags?: readonly string[];
  sourceUrl?: string | null;
}

export interface NoteWritten {
  noteId: string;
  revision: number;
}

export interface TodoQuickCaptureInput {
  title: string;
  details?: string;
  dueOn?: string | null;
  sourceUrl?: string | null;
}

export interface TodoWritten {
  todoId: string;
  revision: number;
}

export interface LinkTargetOption {
  id: string;
  name: string;
}

export interface MeetingLinkTargets {
  projects: LinkTargetOption[];
  parties: LinkTargetOption[];
}

const MAX_LINK_TARGETS = 20;
const LINK_TARGET_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readLinkTargetList(raw: unknown): LinkTargetOption[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_LINK_TARGETS) return null;
  const out: LinkTargetOption[] = [];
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

export function readLinkTargets(raw: unknown): MeetingLinkTargets | null {
  const body = typeof raw === 'object' && raw !== null && 'json' in raw ? (raw as { json: unknown }).json : raw;
  if (typeof body !== 'object' || body === null) return null;
  const { projects, parties } = body as { projects?: unknown; parties?: unknown };
  const parsedProjects = readLinkTargetList(projects);
  const parsedParties = readLinkTargetList(parties);
  if (!parsedProjects || !parsedParties) return null;
  return { projects: parsedProjects, parties: parsedParties };
}

export interface MeetingCreate {
  title: string;
  language?: MeetingLanguage;
  visibility?: MeetingVisibility;
  keepVideo: boolean;
  consentMethod: ConsentMethod;
  // The version of the recording notice text this popup showed; the server stores it on the meeting (A1, #3159).
  consentNoticeVersion?: string;
  // Live notes (ADR-0052 L4a): the server defaults to off.
  liveNotes: boolean;
  // Built-in Vietnamese minutes template code (#8979); only the 5 built-in codes are accepted.
  summaryTemplate?: BuiltInSummaryTemplate;
  // The address of the tab being recorded, when the browser gave it (ADR-0055 slice 1, #4123): the server reads which call it names, so a second capture of the same call is refused. Never stored.
  joinUrl?: string;
  // Optional pre-tag links selected by the member before starting (#8723).
  projectId?: string;
  partyId?: string;
}

// The server's answer to a heartbeat: whether this capture still holds its call. False never stops the recording.
export interface CaptureBeat {
  open: boolean;
}

export interface NotesAppendInput {
  meetingId: string;
  elapsedSeconds: number;
  text?: string;
}

export interface NotesAppended {
  meetingId: string;
  saved: true;
  updatedAt: string;
}

export type ExtensionMeetingStatusResult =
  | {
      state: 'found';
      meetingId: string;
      status: MeetingServerStatus;
      keepVideo: boolean;
      liveNotes: boolean;
      hasAudio: boolean;
      hasVideo: boolean;
      lengthSeconds: number | null;
    }
  | { state: 'not_found' }
  | { state: 'unknown' };

const VALID_MEETING_SERVER_STATUSES: ReadonlySet<string> = new Set<MeetingServerStatus>([
  'ready',
  'processing',
  'completed',
  'error',
]);

export interface Client {
  config(options?: { signal?: AbortSignal }): Promise<{ uploads: 'presigned' | 'direct'; modules?: readonly string[] }>;
  exchangeCode(code: string, codeVerifier: string): Promise<{ token: string; tokenId?: string; orgId: string; scopes: string[]; expiresAt: string }>;
  me(options?: { signal?: AbortSignal }): Promise<Me>;
  // The member's next calendar meetings (B2, the agenda scope): null when the answer is not the expected shape. Throws LudyError with the HTTP status (403 when the token lacks the scope).
  agendaNext(): Promise<AgendaNext | null>;
  // Pre-meeting prep summary for the member's upcoming calendar meetings (#8914, agenda scope): up to 3 prior published decisions and 3 open actions per event.
  agendaPrep(): Promise<AgendaPrep | null>;
  // Active projects and recently linked customers the member may pre-tag a recording with (#8723). Returns null gracefully on older servers or errors.
  linkTargets(options?: { signal?: AbortSignal }): Promise<MeetingLinkTargets | null>;
  clipNote(input: NoteClipInput): Promise<NoteWritten>;
  quickCaptureTodo(input: TodoQuickCaptureInput): Promise<TodoWritten>;
  createMeeting(input: MeetingCreate): Promise<{ meetingId: string }>;
  // One piece of the audio of a live-notes meeting; throws LudyError with the HTTP status (the live sender retries or gives up by it).
  sendLiveChunk(input: { meetingId: string; seq: number; lengthSeconds: number; blob: Blob }): Promise<void>;
  // The capture is alive (every 30 seconds), or over when `end` is set because the member stopped (ADR-0055 slice 1, #4123). Callers never fail on it.
  captureHeartbeat(input: { meetingId: string; end?: boolean }): Promise<CaptureBeat>;
  // Reads the live server processing status of a meeting recorded by this extension token (#8684).
  extensionMeetingStatus(meetingId: string, options?: { signal?: AbortSignal }): Promise<ExtensionMeetingStatusResult>;
  // Verifies whether the active token owns an unscoped legacy meeting before showing local pending media (#4725).
  extensionMeetingOwned(meetingId: string, options?: { signal?: AbortSignal }): Promise<'owned' | 'not_owned' | 'unknown'>;
  // `stopReason`: the recording stopped without the member's click (A1, #3159); the server keeps the code on the meeting.
  // The recording ended and no media will reach the server (nothing saved, the upload failed, the capture failed to start): the meeting gets its end time
  // and the code, once, so the app's recording chip lets go (#3196). The server ignores it when the meeting already has a recording; callers never fail on it.
  recordingStopped(input: { meetingId: string; reason?: RecordingStopReason; lengthSeconds?: number }): Promise<void>;
  // Appends one timestamped quick note or bookmark line to the recorder's private notes of an active meeting this token created; write-only (#8827).
  appendMeetingNote(input: NotesAppendInput): Promise<NotesAppended>;
  uploadMedia(input: { meetingId: string; kind: 'audio' | 'video'; file: File; lengthSeconds: number; uploads: 'presigned' | 'direct'; stopReason?: RecordingStopReason }): Promise<Uploaded>;
}

export function createClient(apiAddress: string, token: string | null, fetchImpl: FetchLike = (input, init) => fetch(input, init)): Client {
  const call = async (path: string, init: RequestInit = {}, auth = true): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (auth) {
      if (token === null) throw new LudyError('NOT_SIGNED_IN', 401, 'Chưa đăng nhập');
      headers.set('authorization', `Bearer ${token}`);
    }
    // `redirect: 'error'`: a proxy that answers with a redirect must not send the token (or the request) to another
    // origin; older Chromium within minimum_chrome_version may forward Authorization across origins.
    const response = await fetchImpl(ludyUrl(apiAddress, path), { ...init, headers, credentials: 'omit', cache: 'no-store', redirect: 'error' });
    if (!response.ok) throw await failure(response);
    return response;
  };
  const json = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  // A busy server answers 429 or 503 with Retry-After: the same request is made again, a few times.
  const retryWhileBusy = async <T>(run: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await run();
      } catch (error) {
        if (!(error instanceof LudyError) || (error.status !== 429 && error.status !== 503) || attempt >= 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
      }
    }
  };
  const readExtensionMeetingStatus = async (
    meetingId: string,
    options?: { signal?: AbortSignal },
  ): Promise<ExtensionMeetingStatusResult> => {
    try {
      const res = await call('/api/rpc/meetings/extensionStatus', {
        ...json({ json: { meetingId } }),
        ...(options?.signal ? { signal: options.signal } : {}),
      });
      const body = (await res.json().catch(() => null)) as {
        json?: {
          meetingId?: unknown;
          status?: unknown;
          keepVideo?: unknown;
          liveNotes?: unknown;
          hasAudio?: unknown;
          hasVideo?: unknown;
          lengthSeconds?: unknown;
        };
      } | null;
      const status = body?.json;
      const valid =
        status !== null &&
        status !== undefined &&
        status.meetingId === meetingId &&
        typeof status.status === 'string' &&
        VALID_MEETING_SERVER_STATUSES.has(status.status) &&
        typeof status.keepVideo === 'boolean' &&
        typeof status.liveNotes === 'boolean' &&
        typeof status.hasAudio === 'boolean' &&
        typeof status.hasVideo === 'boolean';
      if (!valid) return { state: 'unknown' };
      const lengthSeconds =
        typeof status.lengthSeconds === 'number' && Number.isFinite(status.lengthSeconds) && status.lengthSeconds >= 0
          ? Math.round(status.lengthSeconds)
          : null;
      return {
        state: 'found',
        meetingId,
        status: status.status as MeetingServerStatus,
        keepVideo: status.keepVideo as boolean,
        liveNotes: status.liveNotes as boolean,
        hasAudio: status.hasAudio as boolean,
        hasVideo: status.hasVideo as boolean,
        lengthSeconds,
      };
    } catch (error) {
      if (error instanceof LudyError && (error.status === 404 || error.status === 403 || error.status === 401)) {
        return { state: 'not_found' };
      }
      return { state: 'unknown' };
    }
  };
  return {
    async config(options) {
      const body = (await (await call('/api/config', options?.signal ? { signal: options.signal } : {}, false)).json()) as { uploads?: unknown; modules?: unknown };
      const uploads = body.uploads === 'presigned' ? 'presigned' : 'direct';
      return Array.isArray(body.modules)
        ? { uploads, modules: body.modules.filter((m): m is string => typeof m === 'string') }
        : { uploads };
    },
    async exchangeCode(code, codeVerifier) {
      return (await (await call('/api/extension/token', json({ code, codeVerifier }), false)).json()) as { token: string; tokenId?: string; orgId: string; scopes: string[]; expiresAt: string };
    },
    async me(options) {
      return (await (await call('/api/extension/me', options?.signal ? { signal: options.signal } : {})).json()) as Me;
    },
    async agendaNext() {
      return readAgendaNext(await (await call('/api/rpc/meetings/agenda/next', json({ json: {} }))).json());
    },
    async agendaPrep() {
      return readAgendaPrep(await (await call('/api/rpc/meetings/agenda/prep', json({ json: {} }))).json());
    },
    async linkTargets(options) {
      try {
        const res = await call('/api/rpc/meetings/linkTargets', {
          ...json({ json: {} }),
          ...(options?.signal ? { signal: options.signal } : {}),
        });
        return readLinkTargets(await res.json().catch(() => null));
      } catch {
        return null;
      }
    },
    async clipNote(input) {
      const payload = {
        json: {
          title: input.title.trim(),
          ...(input.body !== undefined ? { body: input.body } : {}),
          ...(input.tags && input.tags.length > 0 ? { tags: [...input.tags] } : {}),
          ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
        },
      };
      const out = (await (await call('/api/rpc/notes/clip', json(payload))).json()) as { json?: { noteId?: unknown; revision?: unknown } };
      if (typeof out.json?.noteId !== 'string' || typeof out.json?.revision !== 'number') {
        throw new LudyError('BAD_RESPONSE', 502, 'Máy chủ trả lời không đúng dạng');
      }
      return { noteId: out.json.noteId, revision: out.json.revision };
    },
    async quickCaptureTodo(input) {
      const payload = {
        json: {
          title: input.title.trim(),
          ...(input.details !== undefined ? { details: input.details } : {}),
          ...(input.dueOn ? { dueOn: input.dueOn } : {}),
          ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
        },
      };
      const out = (await (await call('/api/rpc/notes/todos/quickCapture', json(payload))).json()) as { json?: { todoId?: unknown; revision?: unknown } };
      if (typeof out.json?.todoId !== 'string' || typeof out.json?.revision !== 'number') {
        throw new LudyError('BAD_RESPONSE', 502, 'Máy chủ trả lời không đúng dạng');
      }
      return { todoId: out.json.todoId, revision: out.json.revision };
    },
    async createMeeting(input) {
      // oRPC's wire format: the input in `json`. Language and visibility default to Vietnamese and attendees-only when omitted.
      const body = {
        json: {
          title: input.title.trim(),
          language: normalizeMeetingLanguage(input.language),
          visibility: normalizeMeetingVisibility(input.visibility),
          keepVideo: input.keepVideo,
          consentMethod: input.consentMethod,
          ...(input.consentNoticeVersion ? { consentNoticeVersion: input.consentNoticeVersion } : {}),
          liveNotes: input.liveNotes,
          ...(input.summaryTemplate !== undefined ? { summaryTemplate: normalizeSummaryTemplate(input.summaryTemplate) } : {}),
          ...(input.joinUrl ? { capture: { joinUrl: input.joinUrl } } : {}),
          ...(input.projectId ? { projectId: input.projectId } : {}),
          ...(input.partyId ? { partyId: input.partyId } : {}),
        },
      };
      const out = (await (await call('/api/rpc/meetings/create', json(body))).json()) as { json?: { meetingId?: unknown } };
      if (typeof out.json?.meetingId !== 'string') throw new LudyError('BAD_RESPONSE', 502, 'Máy chủ trả lời không đúng dạng');
      return { meetingId: out.json.meetingId };
    },
    async sendLiveChunk({ meetingId, seq, lengthSeconds, blob }) {
      const query = new URLSearchParams({ seq: String(seq), lengthSeconds: String(lengthSeconds) });
      // The recorder's type carries codecs ("audio/webm;codecs=opus"): the route wants the plain audio type.
      const base = blob.type.split(';')[0]!.trim();
      const type = /^audio\/[\w.+-]+$/.test(base) ? base : 'application/octet-stream';
      await call(`/api/meetings/${encodeURIComponent(meetingId)}/live-chunk?${query.toString()}`, { method: 'POST', headers: { 'content-type': type }, body: blob });
    },
    async captureHeartbeat({ meetingId, end }) {
      const out = (await (await call('/api/rpc/meetings/captureHeartbeat', json({ json: { meetingId, ...(end ? { end: true } : {}) } }))).json()) as { json?: { open?: unknown } };
      return { open: out.json?.open === true };
    },
    extensionMeetingStatus: readExtensionMeetingStatus,
    async extensionMeetingOwned(meetingId, options) {
      const result = await readExtensionMeetingStatus(meetingId, options);
      if (result.state === 'found') return 'owned';
      if (result.state === 'not_found') return 'not_owned';
      return 'unknown';
    },
    async recordingStopped({ meetingId, reason, lengthSeconds }) {
      await call('/api/rpc/meetings/recordingStopped', json({ json: { meetingId, ...(reason ? { reason } : {}), ...(lengthSeconds !== undefined ? { lengthSeconds } : {}) } }));
    },
    async appendMeetingNote({ meetingId, elapsedSeconds, text }) {
      const clampedSeconds = Math.min(86_400, Math.max(0, Math.floor(elapsedSeconds)));
      const payload = {
        json: {
          meetingId,
          elapsedSeconds: clampedSeconds,
          ...(text !== undefined ? { text } : {}),
        },
      };
      const out = (await (await retryWhileBusy(() => call('/api/rpc/meetings/notesAppend', json(payload)))).json()) as {
        json?: { meetingId?: unknown; saved?: unknown; updatedAt?: unknown };
      };
      if (
        typeof out.json?.meetingId !== 'string' ||
        out.json.saved !== true ||
        typeof out.json.updatedAt !== 'string'
      ) {
        throw new LudyError('BAD_RESPONSE', 502, 'Máy chủ trả lời không đúng dạng');
      }
      return { meetingId: out.json.meetingId, saved: true, updatedAt: out.json.updatedAt };
    },
    async uploadMedia({ meetingId, kind, file, lengthSeconds, uploads, stopReason }) {
      const purpose = kind === 'audio' ? 'meeting_audio' : 'meeting_video';
      if (uploads === 'presigned') {
        const grant = (await (await call('/api/files/uploads', json({ purpose }))).json()) as { uploadId: string; url: string; fields: Record<string, string> };
        const target = assertGrantUrl(grant.url, apiAddress);
        const form = new FormData();
        for (const [name, value] of Object.entries(grant.fields)) form.append(name, value);
        // The file goes last: S3 ignores fields after it.
        form.append('file', file);
        const stored = await fetchImpl(target.toString(), { method: 'POST', body: form, credentials: 'omit', redirect: 'error' }).catch(() => null);
        if (!stored?.ok) throw new LudyError('STORAGE_UPLOAD_FAILED', stored?.status ?? 0, 'Không tải được tệp lên kho lưu trữ');
        return (await (await retryWhileBusy(() => call(`/api/meetings/${encodeURIComponent(meetingId)}/media`, json({ uploadId: grant.uploadId, kind, lengthSeconds, ...(stopReason ? { stopReason } : {}) })))).json()) as Uploaded;
      }
      // The file itself as the body (#2780), sealed by the server as it arrives; the kind and length are in the query.
      const query = new URLSearchParams({ kind, lengthSeconds: String(lengthSeconds) });
      if (stopReason) query.set('stopReason', stopReason);
      const type = /^(?:audio|video)\/[\w.+-]+$/.test(file.type) ? file.type : 'application/octet-stream';
      return (await (await retryWhileBusy(() => call(`/api/meetings/${encodeURIComponent(meetingId)}/media?${query.toString()}`, { method: 'POST', headers: { 'content-type': type }, body: file }))).json()) as Uploaded;
    },
  };
}
