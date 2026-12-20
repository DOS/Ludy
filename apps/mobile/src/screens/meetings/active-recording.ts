// SPDX-License-Identifier: AGPL-3.0-only
// Runtime store for an active in-person meeting recording session, preserved across auto-lock unmounts and cleared on stop, org-switch, or sign-out (issue #4889, Slice 3b).

import type { RecordedMeetingAudio } from '../../platform/audio-recorder.ts';
import type { MeetingVisibility } from './model.ts';
import type {
  BuiltInSummaryTemplate,
  LiveConsentMethod,
  MeetingConsentPolicy,
  MeetingLanguage,
  PendingRecordingNote,
} from './recording-model.ts';

export interface ActiveRecordingSessionMeta {
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  title: string;
  language: MeetingLanguage;
  visibility: MeetingVisibility;
  summaryTemplate?: BuiltInSummaryTemplate;
  consentMethod: LiveConsentMethod;
  consentPolicy: MeetingConsentPolicy;
  projectId?: string | null;
  partyId?: string | null;
  agendaId?: string | null;
  pendingNotes?: PendingRecordingNote[];
  startedAtMs?: number;
}

export interface ActiveRecordingStore {
  get(): ActiveRecordingSessionMeta | null;
  set(meta: ActiveRecordingSessionMeta): void;
  update(updater: (current: ActiveRecordingSessionMeta) => ActiveRecordingSessionMeta): void;
  clear(): void;
  matchesScope(params: { serverUrl: string; orgSlug: string; userId: string | null }): boolean;
  subscribe(listener: () => void): () => void;
}

const SCHEME_NO_HOST_RE = /^[a-z][a-z0-9+.-]*:\/*(?:[?#].*)?$/i;
const SCHEME_HOST_FALLBACK_RE = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]+)(.*)$/i;
const HOLDABLE_REFUSAL_REASONS = new Set<string>(['queue_full', 'invalid_scope']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function clampNonNegativeFinite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function canonicalizeServerUrl(raw: unknown): string | null {
  const trimmed = normalizeNonEmptyString(raw);
  if (trimmed === null || SCHEME_NO_HOST_RE.test(trimmed)) return null;

  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (parsed.host) {
      const host = parsed.host.toLowerCase();
      const auth =
        parsed.username || parsed.password
          ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
          : '';
      const pathname = parsed.pathname.replace(/\/+$/, '');
      return `${protocol}//${auth}${host}${pathname}${parsed.search}${parsed.hash}`;
    }
    const stripped = parsed.href.replace(/\/+$/, '');
    return stripped.length > 0 && !SCHEME_NO_HOST_RE.test(stripped) ? stripped : null;
  } catch {
    const stripped = trimmed.replace(/\/+$/, '');
    if (stripped.length === 0 || SCHEME_NO_HOST_RE.test(stripped)) return null;
    const match = SCHEME_HOST_FALLBACK_RE.exec(stripped);
    if (match) {
      const scheme = match[1]?.toLowerCase() ?? '';
      const host = match[2]?.toLowerCase() ?? '';
      const rest = match[3] ?? '';
      return `${scheme}${host}${rest}`;
    }
    return stripped;
  }
}

function clonePendingNotes(raw: unknown): PendingRecordingNote[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const cloned: PendingRecordingNote[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const rawElapsed = entry['elapsedSeconds'];
    const elapsedSeconds =
      typeof rawElapsed === 'number' && Number.isFinite(rawElapsed) && rawElapsed > 0 ? Math.floor(rawElapsed) : 0;
    const note: PendingRecordingNote =
      typeof entry['text'] === 'string' ? { elapsedSeconds, text: entry['text'] } : { elapsedSeconds };
    cloned.push(Object.freeze(note));
  }
  return Object.freeze(cloned) as PendingRecordingNote[];
}

function cloneActiveRecordingMeta(raw: unknown): ActiveRecordingSessionMeta | null {
  if (!isRecord(raw)) return null;
  const serverUrl = canonicalizeServerUrl(raw['serverUrl']);
  const orgId = normalizeNonEmptyString(raw['orgId']);
  const orgSlug = normalizeNonEmptyString(raw['orgSlug']);
  const userId = normalizeNonEmptyString(raw['userId']);
  if (serverUrl === null || orgId === null || orgSlug === null || userId === null) {
    return null;
  }

  const meta = raw as unknown as ActiveRecordingSessionMeta;
  const cloned: ActiveRecordingSessionMeta = {
    serverUrl,
    orgId,
    orgSlug,
    userId,
    title: typeof meta.title === 'string' ? meta.title : '',
    language: meta.language,
    visibility: meta.visibility,
    consentMethod: meta.consentMethod,
    consentPolicy: meta.consentPolicy,
  };

  if (meta.summaryTemplate !== undefined) {
    cloned.summaryTemplate = meta.summaryTemplate;
  }
  if (meta.projectId !== undefined) {
    cloned.projectId = meta.projectId;
  }
  if (meta.partyId !== undefined) {
    cloned.partyId = meta.partyId;
  }
  if (meta.agendaId !== undefined) {
    cloned.agendaId = meta.agendaId;
  }
  if (meta.pendingNotes !== undefined) {
    const clonedNotes = clonePendingNotes(meta.pendingNotes);
    if (clonedNotes !== undefined) {
      cloned.pendingNotes = clonedNotes;
    }
  }
  if (meta.startedAtMs !== undefined) {
    cloned.startedAtMs = clampNonNegativeFinite(meta.startedAtMs);
  }

  return Object.freeze(cloned);
}

function isHoldableRefusalReason(reason: unknown): reason is HeldRecording['reason'] {
  return typeof reason === 'string' && HOLDABLE_REFUSAL_REASONS.has(reason);
}

// Held recordings reference local device audio files tracked by the runtime file sweeper via asset.uri (#10756).
function cloneRecordedAudioAsset(raw: unknown): RecordedMeetingAudio | null {
  if (!isRecord(raw)) return null;
  const uri = normalizeNonEmptyString(raw['uri']);
  if (uri === null) return null;
  const sizeBytes = raw['sizeBytes'];
  const durationMs = raw['durationMs'];
  if (!isFiniteNonNegativeNumber(sizeBytes) || !isFiniteNonNegativeNumber(durationMs)) {
    return null;
  }

  const filename = raw['filename'];
  const mimeType = raw['mimeType'];
  const asset: RecordedMeetingAudio = {
    uri,
    filename: typeof filename === 'string' ? filename : '',
    mimeType: typeof mimeType === 'string' ? mimeType : '',
    sizeBytes: sizeBytes === 0 ? 0 : sizeBytes,
    durationMs: durationMs === 0 ? 0 : durationMs,
  };

  if ('bytes' in raw) {
    const bytes = raw['bytes'];
    if (bytes === null) {
      asset.bytes = null;
    } else if (bytes instanceof Uint8Array) {
      asset.bytes = new Uint8Array(bytes);
    }
  }

  return Object.freeze(asset);
}

function cloneHeldRecording(raw: unknown): HeldRecording | null {
  if (!isRecord(raw)) return null;
  const reason = raw['reason'];
  if (!isHoldableRefusalReason(reason)) return null;
  const meta = cloneActiveRecordingMeta(raw['meta']);
  if (meta === null) return null;
  const asset = cloneRecordedAudioAsset(raw['asset']);
  if (asset === null) return null;
  return Object.freeze({
    meta,
    asset,
    reason,
  });
}

function emitListeners(listeners: Set<() => void>): void {
  for (const listener of Array.from(listeners)) {
    if (!listeners.has(listener)) continue;
    try {
      listener();
    } catch {
      // Isolate throwing subscribers so remaining listeners still run.
    }
  }
}

export function createActiveRecordingStore(): ActiveRecordingStore {
  let current: ActiveRecordingSessionMeta | null = null;
  const listeners = new Set<() => void>();

  function emit(): void {
    emitListeners(listeners);
  }

  return {
    get() {
      return current;
    },
    set(meta) {
      const cloned = cloneActiveRecordingMeta(meta);
      if (cloned === null) return;
      current = cloned;
      emit();
    },
    update(updater) {
      if (!current || typeof updater !== 'function') return;
      const snapshot = current;
      const next = updater(snapshot);
      if (current !== snapshot) return;
      if (!isRecord(next) || next === (snapshot as unknown)) return;
      const merged: Record<string, unknown> = {
        ...next,
        serverUrl: snapshot.serverUrl,
        orgId: snapshot.orgId,
        orgSlug: snapshot.orgSlug,
        userId: snapshot.userId,
        title: typeof next['title'] === 'string' ? next['title'] : snapshot.title,
        language: typeof next['language'] === 'string' ? next['language'] : snapshot.language,
        visibility: typeof next['visibility'] === 'string' ? next['visibility'] : snapshot.visibility,
        consentMethod: typeof next['consentMethod'] === 'string' ? next['consentMethod'] : snapshot.consentMethod,
        consentPolicy: typeof next['consentPolicy'] === 'string' ? next['consentPolicy'] : snapshot.consentPolicy,
      };
      const cloned = cloneActiveRecordingMeta(merged);
      if (cloned === null) return;
      current = cloned;
      emit();
    },
    clear() {
      if (current === null) return;
      current = null;
      emit();
    },
    matchesScope(params) {
      if (!current || !isRecord(params)) return false;
      return recordingBelongsTo(current, params);
    },
    subscribe(listener) {
      if (typeof listener !== 'function') {
        return () => {};
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

// A finished recording the queue refused (it was full, or the session was not the recording's at that moment). The audio file is kept, never deleted for that: the member
// saves it again once there is room, or discards it. Held in memory, so it survives the screen unmounting (the auto-lock), and cleared with the session.
export interface HeldRecording {
  meta: ActiveRecordingSessionMeta;
  asset: RecordedMeetingAudio;
  reason: 'queue_full' | 'invalid_scope';
}

export interface HeldRecordingStore {
  get(): HeldRecording | null;
  set(held: HeldRecording): void;
  clear(): void;
  subscribe(listener: () => void): () => void;
}

// Whose recording this is: the same deployment, org and signed-in user. A user that is not known is nobody's.
export function recordingBelongsTo(
  meta: Pick<ActiveRecordingSessionMeta, 'serverUrl' | 'orgSlug' | 'userId'>,
  who: { serverUrl: string; orgSlug: string; userId: string | null },
): boolean {
  if (!isRecord(meta) || !isRecord(who)) return false;
  if ('orgId' in meta && normalizeNonEmptyString(meta['orgId']) === null) {
    return false;
  }
  const metaServer = canonicalizeServerUrl(meta['serverUrl']);
  const whoServer = canonicalizeServerUrl(who['serverUrl']);
  if (metaServer === null || whoServer === null || metaServer !== whoServer) {
    return false;
  }
  const metaOrgSlug = normalizeNonEmptyString(meta['orgSlug']);
  const whoOrgSlug = normalizeNonEmptyString(who['orgSlug']);
  if (metaOrgSlug === null || whoOrgSlug === null || metaOrgSlug !== whoOrgSlug) {
    return false;
  }
  const metaUserId = normalizeNonEmptyString(meta['userId']);
  const whoUserId = normalizeNonEmptyString(who['userId']);
  if (metaUserId === null || whoUserId === null) {
    return false;
  }
  return metaUserId.toLowerCase() === whoUserId.toLowerCase();
}

export type RefusedRecordingRoute = 'hold' | 'delete';

// What becomes of a finished recording the queue refused. A refusal that may pass (a full queue, a session that was not the recording's at that moment) holds it: the member
// saves it again or discards it. Anything that can never succeed (too large, empty, no right to record) and a session that ended or moved while the save was in flight
// (the file belongs to an account that is gone) delete it.
export function routeRefusedRecording(reason: string, sessionMovedDuringSave: boolean): RefusedRecordingRoute {
  if (sessionMovedDuringSave !== false) return 'delete';
  return isHoldableRefusalReason(reason) ? 'hold' : 'delete';
}

// Preserves the existing void set() store contract (#10756); invalid payloads fail closed without poisoning held state.
export function createHeldRecordingStore(): HeldRecordingStore {
  let current: HeldRecording | null = null;
  const listeners = new Set<() => void>();

  function emit(): void {
    emitListeners(listeners);
  }

  return {
    get() {
      return current;
    },
    set(held) {
      const cloned = cloneHeldRecording(held);
      if (cloned === null) return;
      current = cloned;
      emit();
    },
    clear() {
      if (current === null) return;
      current = null;
      emit();
    },
    subscribe(listener) {
      if (typeof listener !== 'function') {
        return () => {};
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
