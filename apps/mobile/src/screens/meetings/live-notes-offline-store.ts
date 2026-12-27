// SPDX-License-Identifier: AGPL-3.0-only
// Crash-safe, tenant-scoped Keychain offline store for active live meeting recording notes
// and quick scratchpad drafts (issue #12747, Initiative 4H-3).
// Strictly scoped by (serverUrl, orgId, userId), chunked to <= 1600 UTF-8 bytes per key
// with generation/epoch isolation, fail-closed validation, and automatic wipe on stop/discard/
// scope-switch/sign-out (bound at module load via RecordMeetingScreen -> ensureDefaultLiveNotesSessionWipeBound).

import type { SessionState } from '../../auth/session.ts';
import type { KeyValue } from '../../auth/vault.ts';
import { isValidUuid } from '../conversations/model.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import { sanitizeLiveDraftText, truncateUtf16Safe } from './live-notes-model.ts';
import type { MeetingVisibility } from './model.ts';
import {
  isBuiltInSummaryTemplate,
  isLiveConsentMethod,
  isMeetingLanguage,
  isMeetingVisibility,
  MEETING_TITLE_MAX,
  sanitizePendingRecordingNotes,
  type BuiltInSummaryTemplate,
  type LiveConsentMethod,
  type MeetingConsentPolicy,
  type MeetingLanguage,
  type PendingRecordingNote,
} from './recording-model.ts';
import { splitUtf8Chunks } from './recording-queue.ts';

const META_KEY = 'ludy.meetings.liveNotes.meta.v1';
const STAGE_KEY = 'ludy.meetings.liveNotes.stage.v1';
const CLEANUP_KEY = 'ludy.meetings.liveNotes.cleanup.v1';
const WIPE_PENDING_KEY = 'ludy.meetings.liveNotes.wipePending.v1';
const CHUNK_PREFIX = 'ludy.meetings.liveNotes.chunk.v1.';

const STORE_VERSION = 1;
export const LIVE_NOTES_CHUNK_MAX_BYTES = 1600;
export const LIVE_NOTES_MAX_CHUNKS = 32;

const SCHEME_NO_HOST_RE = /^[a-z][a-z0-9+.-]*:\/*(?:[?#].*)?$/i;
const SCHEME_HOST_FALLBACK_RE = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]+)(.*)$/i;
const encoder = new TextEncoder();

export interface LiveRecordingNotesScope {
  serverUrl: string;
  orgId: string;
  userId: string;
}

export interface PersistedLiveRecordingNotes {
  startedAtMs: number;
  title: string;
  pendingNotes: PendingRecordingNote[];
  draftText: string;
  updatedAtMs: number;
  language?: MeetingLanguage;
  visibility?: MeetingVisibility;
  summaryTemplate?: BuiltInSummaryTemplate;
  consentMethod?: LiveConsentMethod;
  consentPolicy?: MeetingConsentPolicy;
  projectId?: string | null;
  partyId?: string | null;
  agendaId?: string | null;
}

export interface LiveNotesWriteOptions {
  expectedEpoch?: number;
  expectedQueueEpoch?: number;
  getQueueEpoch?: () => number;
  isSessionStillActive?: () => boolean;
  /**
   * When true and `draft.draftText` is empty, preserves any non-empty `draftText` already
   * stored in Keychain for the exact same `(scope, startedAtMs)` so pre-hydration marker taps
   * or orphan reconciliations never overwrite an unhydrated scratchpad draft with `""`.
   */
  preserveExistingDraftIfEmpty?: boolean;
  /**
   * When true and `draft.pendingNotes` is empty, preserves any non-empty `pendingNotes` already
   * stored in Keychain for the exact same `(scope, startedAtMs)` so pre-hydration orphan
   * reconciliations or failed stops never overwrite unhydrated live notes with `[]`.
   */
  preserveExistingNotesIfEmpty?: boolean;
}

export interface LiveRecordingNotesOfflineStore {
  epoch(): number;
  load(scope: LiveRecordingNotesScope): Promise<PersistedLiveRecordingNotes | null>;
  save(
    scope: LiveRecordingNotesScope,
    draft: PersistedLiveRecordingNotes,
    options?: LiveNotesWriteOptions,
  ): Promise<boolean>;
  clearScope(scope: LiveRecordingNotesScope): Promise<void>;
  clear(): Promise<void>;
}

export interface LiveNotesSessionLifecycleSource {
  state(): SessionState;
  boundUserId(): string | null;
  subscribe(listener: () => void): () => void;
}

interface StoredMeta {
  v: number;
  gen: number;
  chunks: number;
  serverUrl: string;
  orgId: string;
  userId: string;
  updatedAtMs: number;
}

interface StoredStage {
  v: number;
  gen: number;
  chunks: number;
}

interface CleanupEntry {
  gen: number;
  chunks: number;
}

interface StoredPayload {
  v: number;
  serverUrl: string;
  orgId: string;
  userId: string;
  startedAtMs: number;
  title: string;
  pendingNotes: PendingRecordingNote[];
  draftText: string;
  updatedAtMs: number;
  language?: MeetingLanguage;
  visibility?: MeetingVisibility;
  summaryTemplate?: BuiltInSummaryTemplate;
  consentMethod?: LiveConsentMethod;
  consentPolicy?: MeetingConsentPolicy;
  projectId?: string | null;
  partyId?: string | null;
  agendaId?: string | null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function normalizeNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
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

function canonicalizeScope(scope: unknown): LiveRecordingNotesScope | null {
  if (!isPlainRecord(scope)) return null;
  const serverUrl = canonicalizeServerUrl(ownProp(scope, 'serverUrl'));
  const orgId = normalizeNonEmptyString(ownProp(scope, 'orgId'));
  const userId = normalizeNonEmptyString(ownProp(scope, 'userId'));
  if (serverUrl === null || orgId === null || userId === null) return null;
  return { serverUrl, orgId, userId };
}

function scopesMatch(a: LiveRecordingNotesScope, b: LiveRecordingNotesScope): boolean {
  return (
    a.serverUrl === b.serverUrl &&
    a.orgId === b.orgId &&
    a.userId.toLowerCase() === b.userId.toLowerCase()
  );
}

function utf8ByteLength(text: string): number {
  return encoder.encode(text).length;
}

function chunkKey(gen: number, index: number): string {
  return `${CHUNK_PREFIX}${gen}.${index}`;
}

function isStoredMeta(raw: unknown): raw is StoredMeta {
  if (!isPlainRecord(raw)) return false;
  const v = ownProp(raw, 'v');
  const gen = ownProp(raw, 'gen');
  const chunks = ownProp(raw, 'chunks');
  const serverUrl = ownProp(raw, 'serverUrl');
  const orgId = ownProp(raw, 'orgId');
  const userId = ownProp(raw, 'userId');
  const updatedAtMs = ownProp(raw, 'updatedAtMs');
  return (
    v === STORE_VERSION &&
    isPositiveInt(gen) &&
    isPositiveInt(chunks) &&
    chunks <= LIVE_NOTES_MAX_CHUNKS &&
    typeof serverUrl === 'string' &&
    serverUrl.length > 0 &&
    typeof orgId === 'string' &&
    orgId.length > 0 &&
    typeof userId === 'string' &&
    userId.length > 0 &&
    isNonNegativeFinite(updatedAtMs)
  );
}

function isStoredStage(raw: unknown): raw is StoredStage {
  if (!isPlainRecord(raw)) return false;
  const v = ownProp(raw, 'v');
  const gen = ownProp(raw, 'gen');
  const chunks = ownProp(raw, 'chunks');
  return v === STORE_VERSION && isPositiveInt(gen) && isPositiveInt(chunks) && chunks <= LIVE_NOTES_MAX_CHUNKS;
}

function isCleanupList(raw: unknown): raw is CleanupEntry[] {
  if (!Array.isArray(raw)) return false;
  return raw.every((entry) => {
    if (!isPlainRecord(entry)) return false;
    const gen = ownProp(entry, 'gen');
    const chunks = ownProp(entry, 'chunks');
    return isPositiveInt(gen) && isPositiveInt(chunks) && chunks <= LIVE_NOTES_MAX_CHUNKS;
  });
}

function sanitizeTitle(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return truncateUtf16Safe(sanitizeHermesDisplayLine(raw), MEETING_TITLE_MAX).trim();
}

function normalizeOptionalUuid(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === 'string' && isValidUuid(value)) return value.toLowerCase();
  return null;
}

function isMeetingConsentPolicy(value: unknown): value is MeetingConsentPolicy {
  return value === 'standard' || value === 'strict';
}

function extractValidatedMetadata(raw: Record<string, unknown>): Pick<
  PersistedLiveRecordingNotes,
  | 'language'
  | 'visibility'
  | 'summaryTemplate'
  | 'consentMethod'
  | 'consentPolicy'
  | 'projectId'
  | 'partyId'
  | 'agendaId'
> {
  const out: Pick<
    PersistedLiveRecordingNotes,
    | 'language'
    | 'visibility'
    | 'summaryTemplate'
    | 'consentMethod'
    | 'consentPolicy'
    | 'projectId'
    | 'partyId'
    | 'agendaId'
  > = {};
  const language = ownProp(raw, 'language');
  if (isMeetingLanguage(language)) out.language = language;
  const visibility = ownProp(raw, 'visibility');
  if (isMeetingVisibility(visibility)) out.visibility = visibility;
  const summaryTemplate = ownProp(raw, 'summaryTemplate');
  if (isBuiltInSummaryTemplate(summaryTemplate)) out.summaryTemplate = summaryTemplate;
  const consentMethod = ownProp(raw, 'consentMethod');
  if (isLiveConsentMethod(consentMethod)) out.consentMethod = consentMethod;
  const consentPolicy = ownProp(raw, 'consentPolicy');
  if (isMeetingConsentPolicy(consentPolicy)) out.consentPolicy = consentPolicy;
  const projectId = normalizeOptionalUuid(ownProp(raw, 'projectId'));
  if (projectId !== undefined) out.projectId = projectId;
  const partyId = normalizeOptionalUuid(ownProp(raw, 'partyId'));
  if (partyId !== undefined) out.partyId = partyId;
  const agendaId = normalizeOptionalUuid(ownProp(raw, 'agendaId'));
  if (agendaId !== undefined) out.agendaId = agendaId;
  return out;
}

function validateAndSanitizePayload(
  raw: unknown,
  expectedScope: LiveRecordingNotesScope,
): PersistedLiveRecordingNotes | null {
  if (!isPlainRecord(raw)) return null;
  if (ownProp(raw, 'v') !== STORE_VERSION) return null;
  const payloadScope = canonicalizeScope({
    serverUrl: ownProp(raw, 'serverUrl'),
    orgId: ownProp(raw, 'orgId'),
    userId: ownProp(raw, 'userId'),
  });
  if (payloadScope === null || !scopesMatch(payloadScope, expectedScope)) {
    return null;
  }
  const startedAtMs = ownProp(raw, 'startedAtMs');
  const updatedAtMs = ownProp(raw, 'updatedAtMs');
  const rawTitle = ownProp(raw, 'title');
  const rawPendingNotes = ownProp(raw, 'pendingNotes');
  const rawDraftText = ownProp(raw, 'draftText');
  if (
    !isNonNegativeFinite(startedAtMs) ||
    !isNonNegativeFinite(updatedAtMs) ||
    typeof rawTitle !== 'string' ||
    !Array.isArray(rawPendingNotes) ||
    typeof rawDraftText !== 'string'
  ) {
    return null;
  }

  return {
    startedAtMs,
    title: sanitizeTitle(rawTitle),
    pendingNotes: sanitizePendingRecordingNotes(rawPendingNotes),
    draftText: sanitizeLiveDraftText(rawDraftText),
    updatedAtMs,
    ...extractValidatedMetadata(raw),
  };
}

export function createLiveRecordingNotesOfflineStore(kv: KeyValue): LiveRecordingNotesOfflineStore {
  let clearEpoch = 0;
  let wipePending = false;
  let lock: Promise<void> = Promise.resolve();

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = lock.then(fn, fn);
    lock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  function isWriteStale(options?: LiveNotesWriteOptions): boolean {
    if (options?.expectedEpoch !== undefined && options.expectedEpoch !== clearEpoch) {
      return true;
    }
    if (
      options?.expectedQueueEpoch !== undefined &&
      options.getQueueEpoch &&
      options.getQueueEpoch() !== options.expectedQueueEpoch
    ) {
      return true;
    }
    if (options?.isSessionStillActive && !options.isSessionStillActive()) {
      return true;
    }
    return false;
  }

  type KvReadResult<T> = { ok: true; value: T } | { ok: false; error: unknown };

  async function readMetaResult(): Promise<KvReadResult<StoredMeta | null>> {
    let raw: string | null;
    try {
      raw = await kv.get(META_KEY);
    } catch (error) {
      return { ok: false, error };
    }
    if (!raw) return { ok: true, value: null };
    try {
      const parsed: unknown = JSON.parse(raw);
      return { ok: true, value: isStoredMeta(parsed) ? parsed : null };
    } catch {
      return { ok: true, value: null };
    }
  }

  async function readStageResult(): Promise<KvReadResult<StoredStage | null>> {
    let raw: string | null;
    try {
      raw = await kv.get(STAGE_KEY);
    } catch (error) {
      return { ok: false, error };
    }
    if (!raw) return { ok: true, value: null };
    try {
      const parsed: unknown = JSON.parse(raw);
      return { ok: true, value: isStoredStage(parsed) ? parsed : null };
    } catch {
      return { ok: true, value: null };
    }
  }

  async function readCleanupResult(): Promise<KvReadResult<CleanupEntry[]>> {
    let raw: string | null;
    try {
      raw = await kv.get(CLEANUP_KEY);
    } catch (error) {
      return { ok: false, error };
    }
    if (!raw) return { ok: true, value: [] };
    try {
      const parsed: unknown = JSON.parse(raw);
      return { ok: true, value: isCleanupList(parsed) ? parsed : [] };
    } catch {
      return { ok: true, value: [] };
    }
  }

  async function removeChunks(gen: number, count: number): Promise<boolean> {
    if (count <= 0) return true;
    let allRemoved = true;
    await Promise.all(
      Array.from({ length: count }, (_, idx) =>
        kv.remove(chunkKey(gen, idx)).catch(() => {
          allRemoved = false;
        }),
      ),
    );
    return allRemoved;
  }

  async function flushCleanup(entries: readonly CleanupEntry[], skipGen?: number): Promise<boolean> {
    if (entries.length === 0) return true;
    const remaining: CleanupEntry[] = [];
    for (const entry of entries) {
      if (skipGen !== undefined && entry.gen === skipGen) {
        remaining.push(entry);
        continue;
      }
      const removed = await removeChunks(entry.gen, entry.chunks);
      if (!removed) {
        remaining.push(entry);
      }
    }
    if (remaining.length === 0) {
      try {
        await kv.remove(CLEANUP_KEY);
        return true;
      } catch {
        return false;
      }
    }
    await kv.set(CLEANUP_KEY, JSON.stringify(remaining)).catch(() => undefined);
    return false;
  }

  async function readExistingPayloadUnlocked(
    meta: StoredMeta,
    canonical: LiveRecordingNotesScope,
  ): Promise<PersistedLiveRecordingNotes | null> {
    const metaScope = canonicalizeScope({
      serverUrl: meta.serverUrl,
      orgId: meta.orgId,
      userId: meta.userId,
    });
    if (metaScope === null || !scopesMatch(metaScope, canonical)) {
      return null;
    }
    const parts: string[] = [];
    for (let i = 0; i < meta.chunks; i += 1) {
      const part = await kv.get(chunkKey(meta.gen, i));
      if (part === null || utf8ByteLength(part) > LIVE_NOTES_CHUNK_MAX_BYTES) {
        return null;
      }
      parts.push(part);
    }
    try {
      const parsed: unknown = JSON.parse(parts.join(''));
      return validateAndSanitizePayload(parsed, canonical);
    } catch {
      return null;
    }
  }

  async function wipeAllUnlocked(): Promise<boolean> {
    wipePending = true;
    await kv.set(WIPE_PENDING_KEY, '1').catch(() => undefined);

    const metaRes = await readMetaResult();
    const stageRes = await readStageResult();
    const cleanupRes = await readCleanupResult();
    // Never delete META_KEY or CLEANUP_KEY when Keychain reads fail, or chunks would be orphaned without their index.
    // Keep wipePending + WIPE_PENDING_KEY set so the wipe is retried before the next load or save.
    if (!metaRes.ok || !stageRes.ok || !cleanupRes.ok) {
      return false;
    }
    const meta = metaRes.value;
    const stage = stageRes.value;
    const toClean: CleanupEntry[] = [...cleanupRes.value];
    if (meta && !toClean.some((e) => e.gen === meta.gen)) {
      toClean.push({ gen: meta.gen, chunks: meta.chunks });
    }
    if (stage && !toClean.some((e) => e.gen === stage.gen)) {
      toClean.push({ gen: stage.gen, chunks: stage.chunks });
    }
    if (toClean.length > 0) {
      try {
        await kv.set(CLEANUP_KEY, JSON.stringify(toClean));
      } catch {
        // Keep META_KEY and WIPE_PENDING_KEY intact if CLEANUP_KEY could not be durably recorded first.
        return false;
      }
    }
    await kv.remove(STAGE_KEY).catch(() => undefined);
    const cleaned = await flushCleanup(toClean);
    let metaRemoved = true;
    try {
      await kv.remove(META_KEY);
    } catch {
      metaRemoved = false;
    }
    if (metaRemoved && cleaned) {
      try {
        await kv.remove(WIPE_PENDING_KEY);
        wipePending = false;
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  async function rollbackStagedWriteUnlocked(
    gen: number,
    writtenChunks: number,
    existingCleanup: readonly CleanupEntry[],
  ): Promise<void> {
    const removedAll = await removeChunks(gen, writtenChunks);
    if (removedAll) {
      await kv.remove(STAGE_KEY).catch(() => undefined);
      return;
    }
    // At least one staged chunk failed to delete: record it in CLEANUP_KEY before removing STAGE_KEY
    // (or leave STAGE_KEY intact if persisting CLEANUP_KEY also fails) so future wipes never orphan it.
    const nextCleanup: CleanupEntry[] = existingCleanup.some((e) => e.gen === gen)
      ? [...existingCleanup]
      : [...existingCleanup, { gen, chunks: writtenChunks }];
    try {
      await kv.set(CLEANUP_KEY, JSON.stringify(nextCleanup));
      await kv.remove(STAGE_KEY).catch(() => undefined);
    } catch {
      // Leave STAGE_KEY intact so the next wipe or save retries removing these chunks.
    }
  }

  async function retryPendingWipeIfNeeded(): Promise<'none' | 'completed' | 'failed'> {
    let hasTombstone = wipePending;
    if (!hasTombstone) {
      const raw = await kv.get(WIPE_PENDING_KEY);
      hasTombstone = raw !== null;
    }
    if (!hasTombstone) return 'none';
    const done = await wipeAllUnlocked();
    return done ? 'completed' : 'failed';
  }

  return {
    epoch() {
      return clearEpoch;
    },

    load(scope) {
      const canonical = canonicalizeScope(scope);
      if (canonical === null) return Promise.resolve(null);
      return serialize(async () => {
        let hasTombstone = wipePending;
        let metaRes: KvReadResult<StoredMeta | null> | null = null;
        let cleanupRes: KvReadResult<CleanupEntry[]> | null = null;
        if (!hasTombstone) {
          const [rawWipe, nextMetaRes, nextCleanupRes] = await Promise.all([
            kv.get(WIPE_PENDING_KEY),
            readMetaResult(),
            readCleanupResult(),
          ]);
          hasTombstone = rawWipe !== null;
          metaRes = nextMetaRes;
          cleanupRes = nextCleanupRes;
        }
        if (hasTombstone) {
          const done = await wipeAllUnlocked();
          if (!done) {
            throw new Error('pending live notes wipe incomplete');
          }
          return null;
        }
        if (!metaRes || !metaRes.ok) {
          throw metaRes?.error ?? new Error('live notes meta read failed');
        }
        const meta = metaRes.value;
        // Opportunistically retry any leftover chunk cleanup from a prior interrupted wipe.
        if (cleanupRes?.ok && cleanupRes.value.length > 0) {
          await flushCleanup(cleanupRes.value, meta?.gen);
        }
        if (!meta) return null;
        return readExistingPayloadUnlocked(meta, canonical);
      });
    },

    save(scope, draft, options) {
      const canonical = canonicalizeScope(scope);
      if (canonical === null || !isPlainRecord(draft) || isWriteStale(options)) {
        return Promise.resolve(false);
      }
      const startedAtMs = isNonNegativeFinite(draft.startedAtMs) ? draft.startedAtMs : 0;
      const updatedAtMs = isNonNegativeFinite(draft.updatedAtMs) ? draft.updatedAtMs : 0;
      const sanitizedTitle = sanitizeTitle(draft.title);
      const sanitizedNotes = sanitizePendingRecordingNotes(draft.pendingNotes);
      const sanitizedDraft = sanitizeLiveDraftText(draft.draftText);
      const validatedMeta = extractValidatedMetadata(draft as unknown as Record<string, unknown>);

      return serialize(async () => {
        if (isWriteStale(options)) return false;
        let wipeStatus: 'none' | 'completed' | 'failed';
        try {
          wipeStatus = await retryPendingWipeIfNeeded();
        } catch {
          return false;
        }
        if (wipeStatus === 'failed') {
          return false;
        }
        const metaRes = await readMetaResult();
        const stageRes = await readStageResult();
        const cleanupRes = await readCleanupResult();
        if (!metaRes.ok || !stageRes.ok || !cleanupRes.ok) {
          return false;
        }
        const previous = metaRes.value;
        const staged = stageRes.value;
        const pendingCleanup = cleanupRes.value;

        let effectiveDraft = sanitizedDraft;
        let effectiveNotes = sanitizedNotes;
        const needPreserveDraft =
          Boolean(options?.preserveExistingDraftIfEmpty) && effectiveDraft.length === 0;
        const needPreserveNotes =
          Boolean(options?.preserveExistingNotesIfEmpty) && effectiveNotes.length === 0;
        if ((needPreserveDraft || needPreserveNotes) && previous) {
          try {
            const existing = await readExistingPayloadUnlocked(previous, canonical);
            if (
              existing &&
              (startedAtMs === 0 || existing.startedAtMs === 0 || existing.startedAtMs === startedAtMs)
            ) {
              if (needPreserveDraft && existing.draftText.length > 0) {
                effectiveDraft = existing.draftText;
              }
              if (needPreserveNotes && existing.pendingNotes.length > 0) {
                effectiveNotes = existing.pendingNotes;
              }
            }
          } catch {
            // If we cannot read the existing payload to preserve unhydrated draft/notes, fail closed
            // rather than clobbering Keychain with empty state.
            return false;
          }
        }

        const payload: StoredPayload = {
          v: STORE_VERSION,
          serverUrl: canonical.serverUrl,
          orgId: canonical.orgId,
          userId: canonical.userId,
          startedAtMs,
          title: sanitizedTitle,
          pendingNotes: effectiveNotes,
          draftText: effectiveDraft,
          updatedAtMs,
          ...validatedMeta,
        };
        const json = JSON.stringify(payload);
        const chunks = splitUtf8Chunks(json, LIVE_NOTES_CHUNK_MAX_BYTES);
        if (chunks.length === 0 || chunks.length > LIVE_NOTES_MAX_CHUNKS) {
          return false;
        }
        for (const chunk of chunks) {
          if (utf8ByteLength(chunk) > LIVE_NOTES_CHUNK_MAX_BYTES) {
            return false;
          }
        }

        const maxCleanupGen = pendingCleanup.reduce((acc, entry) => Math.max(acc, entry.gen), 0);
        const nextGen = Math.max(previous?.gen ?? 0, staged?.gen ?? 0, maxCleanupGen) + 1;

        if (staged && staged.gen !== previous?.gen) {
          await removeChunks(staged.gen, staged.chunks);
        }

        if (isWriteStale(options)) {
          await kv.remove(STAGE_KEY).catch(() => undefined);
          return false;
        }

        const nextMeta: StoredMeta = {
          v: STORE_VERSION,
          gen: nextGen,
          chunks: chunks.length,
          serverUrl: canonical.serverUrl,
          orgId: canonical.orgId,
          userId: canonical.userId,
          updatedAtMs,
        };
        const metaJson = JSON.stringify(nextMeta);
        if (utf8ByteLength(metaJson) > LIVE_NOTES_CHUNK_MAX_BYTES) {
          return false;
        }

        const nextStage: StoredStage = { v: STORE_VERSION, gen: nextGen, chunks: chunks.length };
        let writtenChunks = 0;
        try {
          await kv.set(STAGE_KEY, JSON.stringify(nextStage));
          for (let i = 0; i < chunks.length; i += 1) {
            const chunk = chunks[i];
            if (chunk === undefined) {
              await rollbackStagedWriteUnlocked(nextGen, writtenChunks, pendingCleanup);
              return false;
            }
            await kv.set(chunkKey(nextGen, i), chunk);
            writtenChunks = i + 1;
          }

          if (isWriteStale(options)) {
            await rollbackStagedWriteUnlocked(nextGen, writtenChunks, pendingCleanup);
            return false;
          }

          const toClean: CleanupEntry[] = [...pendingCleanup];
          if (previous && previous.gen !== nextGen && !toClean.some((e) => e.gen === previous.gen)) {
            toClean.push({ gen: previous.gen, chunks: previous.chunks });
          }
          if (toClean.length > 0) {
            await kv.set(CLEANUP_KEY, JSON.stringify(toClean));
          }

          await kv.set(META_KEY, metaJson);
          await kv.remove(STAGE_KEY).catch(() => undefined);
          await flushCleanup(toClean, nextGen);
          return true;
        } catch {
          await rollbackStagedWriteUnlocked(nextGen, writtenChunks, pendingCleanup);
          return false;
        }
      });
    },

    clearScope(scope) {
      const canonical = canonicalizeScope(scope);
      if (canonical === null) return Promise.resolve();
      clearEpoch += 1;
      return serialize(async () => {
        const metaRes = await readMetaResult();
        if (!metaRes.ok) return;
        const meta = metaRes.value;
        if (!meta) {
          return;
        }
        const metaScope = canonicalizeScope({
          serverUrl: meta.serverUrl,
          orgId: meta.orgId,
          userId: meta.userId,
        });
        if (metaScope !== null && scopesMatch(metaScope, canonical)) {
          await wipeAllUnlocked();
        }
      });
    },

    clear() {
      clearEpoch += 1;
      return serialize(async () => {
        await wipeAllUnlocked();
      });
    },
  };
}

/**
 * Binds session lifecycle transitions so sign-out or org/user/server switch immediately wipes
 * persisted active recording notes, while preserving drafts across biometric lock/unlock of
 * the same active account. Safe no-op if the provided session mock lacks subscribe/state.
 */
export function bindLiveNotesSessionWipe(
  sessionSource: Partial<LiveNotesSessionLifecycleSource> | null | undefined,
  store: Pick<LiveRecordingNotesOfflineStore, 'clear'>,
  onClear?: () => void,
): () => void {
  if (
    !sessionSource ||
    typeof sessionSource.subscribe !== 'function' ||
    typeof sessionSource.state !== 'function'
  ) {
    return () => {};
  }

  const readSessionState = sessionSource.state;
  const readBoundUserId = (): string | null => {
    const raw = typeof sessionSource.boundUserId === 'function' ? sessionSource.boundUserId() : null;
    const normalized = normalizeNonEmptyString(raw);
    return normalized ? normalized.toLowerCase() : null;
  };
  const readCanonicalServerUrl = (raw: string): string | null =>
    canonicalizeServerUrl(raw) ?? normalizeNonEmptyString(raw);

  const initial = readSessionState.call(sessionSource);
  let prevServerUrl: string | null =
    initial.status === 'active' ? readCanonicalServerUrl(initial.serverUrl) : null;
  let prevOrgSlug: string | null =
    initial.status === 'active' ? normalizeNonEmptyString(initial.orgSlug) : null;
  let prevUserId: string | null = initial.status === 'active' ? readBoundUserId() : null;
  let lastStatus = initial.status;

  const triggerClear = () => {
    onClear?.();
    void store.clear().catch(() => undefined);
  };

  return sessionSource.subscribe(() => {
    const nextState = readSessionState.call(sessionSource);
    if (nextState.status === 'signed-out') {
      prevServerUrl = null;
      prevOrgSlug = null;
      prevUserId = null;
      if (lastStatus !== 'signed-out') {
        triggerClear();
      }
      lastStatus = nextState.status;
      return;
    }

    if (nextState.status === 'active') {
      const nextServerUrl = readCanonicalServerUrl(nextState.serverUrl);
      const nextOrgSlug = normalizeNonEmptyString(nextState.orgSlug);
      const nextUserId = readBoundUserId();

      const serverChanged =
        prevServerUrl !== null && nextServerUrl !== null && nextServerUrl !== prevServerUrl;
      const orgChanged =
        prevOrgSlug !== null && nextOrgSlug !== null && nextOrgSlug !== prevOrgSlug;
      const userChanged =
        prevUserId !== null && nextUserId !== null && nextUserId !== prevUserId;

      if (serverChanged || orgChanged || userChanged) {
        triggerClear();
        prevServerUrl = nextServerUrl;
        prevOrgSlug = nextOrgSlug;
        prevUserId = nextUserId;
      } else {
        if (nextServerUrl !== null) prevServerUrl = nextServerUrl;
        if (nextOrgSlug !== null) prevOrgSlug = nextOrgSlug;
        if (nextUserId !== null) prevUserId = nextUserId;
      }
    }
    lastStatus = nextState.status;
  });
}

const boundDefaultSessionSources = new WeakSet<object>();

/**
 * Permanently binds a session lifecycle source to the default Keychain-backed live notes store
 * once per process, so sign-out or org/user/server switch from another screen (such as
 * LockScreen, AccountPrivacyScreen, or HomeScreen) still wipes persisted live notes after
 * RecordMeetingScreen has unmounted.
 */
export function ensureDefaultLiveNotesSessionWipeBound(
  sessionSource: Partial<LiveNotesSessionLifecycleSource> | null | undefined,
  store: Pick<LiveRecordingNotesOfflineStore, 'clear'> = getDefaultLiveRecordingNotesOfflineStore(),
): boolean {
  if (
    !sessionSource ||
    typeof sessionSource !== 'object' ||
    typeof sessionSource.subscribe !== 'function' ||
    typeof sessionSource.state !== 'function'
  ) {
    return false;
  }
  if (boundDefaultSessionSources.has(sessionSource)) {
    return false;
  }
  boundDefaultSessionSources.add(sessionSource);
  bindLiveNotesSessionWipe(sessionSource, store);
  return true;
}

let cachedSecureKvPromise: Promise<KeyValue | null> | null = null;
let defaultOfflineStore: LiveRecordingNotesOfflineStore | null = null;

function isVitestRuntime(): boolean {
  return '__vitest_worker__' in globalThis;
}

function resolveSecureKeyValueLazy(): Promise<KeyValue | null> {
  if (isVitestRuntime()) {
    return Promise.resolve(null);
  }
  if (cachedSecureKvPromise === null) {
    cachedSecureKvPromise = import('../../platform/secure-store.ts')
      .then((mod) => {
        if (!mod.secureKeyValue) {
          cachedSecureKvPromise = null;
          return null;
        }
        return mod.secureKeyValue;
      })
      .catch(() => {
        cachedSecureKvPromise = null;
        return null;
      });
  }
  return cachedSecureKvPromise;
}

const lazySecureKeyValue: KeyValue = {
  get(key) {
    if (isVitestRuntime()) {
      return Promise.resolve(null);
    }
    return resolveSecureKeyValueLazy().then((kv) => {
      if (!kv) {
        throw new Error('secure-store unavailable');
      }
      return kv.get(key);
    });
  },
  set(key, value) {
    if (isVitestRuntime()) {
      return Promise.resolve();
    }
    return resolveSecureKeyValueLazy().then((kv) => {
      if (!kv) {
        throw new Error('secure-store unavailable');
      }
      return kv.set(key, value);
    });
  },
  remove(key) {
    if (isVitestRuntime()) {
      return Promise.resolve();
    }
    return resolveSecureKeyValueLazy().then((kv) => {
      if (!kv) {
        throw new Error('secure-store unavailable');
      }
      return kv.remove(key);
    });
  },
};

export function getDefaultLiveRecordingNotesOfflineStore(): LiveRecordingNotesOfflineStore {
  if (defaultOfflineStore === null) {
    defaultOfflineStore = createLiveRecordingNotesOfflineStore(lazySecureKeyValue);
  }
  return defaultOfflineStore;
}

// Pre-warm lazy secure-store resolution on native devices so initial recovery checks settle promptly.
if (!isVitestRuntime()) {
  void resolveSecureKeyValueLazy();
}
