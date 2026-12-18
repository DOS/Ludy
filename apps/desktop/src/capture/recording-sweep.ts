// SPDX-License-Identifier: AGPL-3.0-only
// The recordings left on the disk (#5860): one whose upload failed, and one a crash or a kill cut short. At the start of the app, when the member signs in, and when
// the member asks from the tray, each folder under <userData>/recordings is either uploaded (a bounded number of tries, only while signed in as the org and the
// user that recorded it), or deleted: older than seven days, no meeting to upload it to, a meeting the server no longer has or refuses, or a copy that can never be
// read. Nothing is kept forever and nothing is sent to another account. No Electron here: main.ts wires the store, the session and the upload.
import type { RecordingStopReason } from '../server-api.ts';
import type { LocalRecordingStore, RecordingMeta, StoredRecording } from './live-sender.ts';

export const RECORDING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const UPLOAD_ATTEMPTS = 3;
// The wait before the second and the third try.
export const UPLOAD_BACKOFF_MS: readonly number[] = [2_000, 10_000];
const MAX_LENGTH_SECONDS = 24 * 3600;
const STOP_REASONS: readonly RecordingStopReason[] = ['user', 'tab_closed', 'mic_lost', 'permission_lost', 'storage_full', 'left_screen', 'unknown'];

// The answers of the media route that will not change on another try, by code (not by status: a gateway or the storage host answers 404 or 413 too, and that says nothing about the
// meeting): the meeting is not there (erased, never made, not this account's), it already has its recording, the recording joined from live pieces is in use, the retention day passed, the file is too large.
const GONE_CODES: readonly string[] = ['MEETING_NOT_FOUND', 'MEDIA_ALREADY_RECORDED', 'MEDIA_JOINED_IN_USE', 'MEDIA_RETENTION_PASSED', 'FILE_TOO_LARGE'];
// A start time more than this ahead of the clock means the clock is wrong now: the recording is skipped, not deleted and not sent.
const FUTURE_SLACK_MS = 10 * 60 * 1000;
// A copy that can never be opened: a piece that does not authenticate, missing pieces, or a key of another user.
const UNREADABLE_FOREVER = ['RECORDING_PIECE_INVALID', 'RECORDING_KEY_INVALID', 'RECORDING_PIECES_MISSING'];

export interface SweepSession {
  ludyUrl: string;
  apiUrl?: string | undefined;
  token: string;
  orgId: string | null;
  userId: string | null;
  uploads: 'presigned' | 'direct';
}

export interface SweepUploadInput {
  meetingId: string;
  bytes: Uint8Array;
  mimeType: string;
  lengthSeconds: number;
  uploads: 'presigned' | 'direct';
  stopReason?: RecordingStopReason;
}

export interface SweepDeps {
  store: LocalRecordingStore;
  getSession(): SweepSession | null;
  // Throws an error with a numeric `status` when the server answered; any other error is the network.
  upload(session: SweepSession, input: SweepUploadInput): Promise<unknown>;
  // True while a recording is being made or sent: nothing is touched then.
  isBusy(): boolean;
  // Told how many recordings are still waiting (the tray line).
  onPending(count: number): void;
  onUnauthorized?: () => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

export interface SweepResult {
  skipped: boolean;
  uploaded: number;
  deleted: number;
  pending: number;
}

export interface RecordingSweeper {
  // Sweeps once; a sweep that is running makes the next call a no-op.
  run(): Promise<SweepResult>;
  // The member's "delete": every kept recording, whatever its state, unless one is being made.
  deleteAll(): Promise<{ skipped: boolean; deleted: number }>;
}

// The same account as the one that recorded it: the same deployment, and the same org and the same user, both known.
export function sameAccount(meta: RecordingMeta, session: SweepSession): boolean {
  if (meta.ludyUrl !== session.ludyUrl) return false;
  if ((meta.ludyApiUrl ?? meta.ludyUrl) !== (session.apiUrl ?? session.ludyUrl)) return false;
  if (meta.orgId === null || session.orgId === null || meta.orgId !== session.orgId) return false;
  // A user that is not known on either side is not "the same user": the recording is kept (until the age limit), never sent to whoever is signed in.
  return meta.userId !== null && session.userId !== null && meta.userId === session.userId;
}

// A recording the app never stopped says 'unknown'; one that was stopped says why, when the file holds a reason the server knows.
function stopReasonOf(meta: RecordingMeta): RecordingStopReason | null {
  if (meta.stopReason !== null) return STOP_REASONS.find((reason) => reason === meta.stopReason) ?? 'unknown';
  return meta.state === 'recording' ? 'unknown' : null;
}

function statusOf(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status > 0 ? status : null;
}

function codeOf(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : null;
}

// The length of a recording the app never stopped: from its start to its last piece, within the limits the server takes.
function lengthOf(meta: RecordingMeta, entry: StoredRecording): number {
  if (meta.lengthSeconds !== null) return Math.min(MAX_LENGTH_SECONDS, Math.max(1, Math.round(meta.lengthSeconds)));
  const end = entry.lastPieceMs ?? entry.modifiedMs;
  return Math.min(MAX_LENGTH_SECONDS, Math.max(1, Math.round((end - meta.startedAtMs) / 1000)));
}

export function createRecordingSweeper(deps: SweepDeps): RecordingSweeper {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const log = deps.log ?? (() => undefined);
  let running = false;
  let rerunRequested = false;

  async function drop(recordingId: string): Promise<boolean> {
    return deps.store
      .remove(recordingId)
      .then(() => true)
      .catch(() => false);
  }

  async function tryUpload(entry: StoredRecording, meta: RecordingMeta): Promise<'uploaded' | 'gone' | 'unreadable' | 'waiting' | 'signed-out' | 'busy'> {
    let bytes: Uint8Array;
    try {
      bytes = await deps.store.assemble(entry.recordingId);
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      return UNREADABLE_FOREVER.includes(code) ? 'unreadable' : 'waiting';
    }
    if (bytes.byteLength === 0) return 'unreadable';
    const input: SweepUploadInput = {
      meetingId: meta.meetingId,
      bytes,
      mimeType: meta.mimeType,
      lengthSeconds: lengthOf(meta, entry),
      // The way it was meant to go when it was made, not the session's default at the moment of the sweep (which is only known once the session was checked).
      uploads: meta.uploads,
      ...(stopReasonOf(meta) !== null ? { stopReason: stopReasonOf(meta) as RecordingStopReason } : {}),
    };
    try {
      for (let attempt = 0; attempt < UPLOAD_ATTEMPTS; attempt += 1) {
        if (attempt > 0 && deps.isBusy()) return 'busy';
        const latest = deps.getSession();
        if (latest === null || !sameAccount(meta, latest)) return 'waiting';
        try {
          await deps.upload(latest, input);
          return 'uploaded';
        } catch (error) {
          if (statusOf(error) === 401) return 'signed-out';
          const code = codeOf(error);
          if (code !== null && GONE_CODES.includes(code)) return 'gone';
          // The network, a 429, a 5xx or any other answer: another try, then it waits.
          const wait = UPLOAD_BACKOFF_MS[attempt];
          if (attempt < UPLOAD_ATTEMPTS - 1 && wait !== undefined) {
            if (deps.isBusy()) return 'busy';
            const beforeWait = deps.getSession();
            if (beforeWait === null || !sameAccount(meta, beforeWait)) return 'waiting';
            await sleep(wait);
          }
        }
      }
      return 'waiting';
    } finally {
      // The decrypted audio is wiped once the attempts are over, where the runtime lets it be.
      bytes.fill(0);
    }
  }

  async function runSweep(): Promise<SweepResult> {
    const total: SweepResult = { skipped: false, uploaded: 0, deleted: 0, pending: 0 };
    if (running) {
      rerunRequested = true;
      return { ...total, skipped: true };
    }
    if (deps.isBusy()) return { ...total, skipped: true };

    for (let pass = 0; pass < 2; pass += 1) {
      if (pass > 0 && (running || deps.isBusy())) break;
      running = true;
      const passResult: SweepResult = { skipped: false, uploaded: 0, deleted: 0, pending: 0 };
      let completedCleanly = false;
      let interruptedByBusy = false;
      try {
        let entries = await deps.store.list();
        let stopSending = false;
        for (const entry of entries) {
          // A recording is made or sent while the sweep waits on the network: stop the moment one starts.
          if (deps.isBusy()) {
            interruptedByBusy = true;
            break;
          }
          // A meta that cannot be read or opened now (a lock, no permission, the key store) is not "no meta": the folder is kept and asked again at the next sweep.
          if (entry.metaStatus === 'unavailable') continue;
          const meta = entry.meta;
          const startedAt = meta?.startedAtMs ?? entry.modifiedMs;
          // A start time far ahead of the clock is a clock that is wrong now (before the network time arrived): the recording is skipped, never judged by it, and looked at again at the next sweep.
          if (meta !== null && startedAt - now() > FUTURE_SLACK_MS) continue;
          if (meta === null || now() - startedAt > RECORDING_MAX_AGE_MS) {
            // No meeting to send it to (a recording of an older build has none, and its pieces are plain files), or too old to be worth keeping.
            if (await drop(entry.recordingId)) passResult.deleted += 1;
            continue;
          }
          const current = deps.getSession();
          if (stopSending || current === null || !sameAccount(meta, current)) continue;
          const outcome = await tryUpload(entry, meta);
          if (outcome === 'busy') {
            interruptedByBusy = true;
            break;
          }
          if (outcome === 'uploaded') {
            if (await drop(entry.recordingId)) passResult.uploaded += 1;
          } else if (outcome === 'gone' || outcome === 'unreadable') {
            log(`kept recording removed: ${outcome}`);
            if (await drop(entry.recordingId)) passResult.deleted += 1;
          } else if (outcome === 'signed-out') {
            stopSending = true;
            deps.onUnauthorized?.();
          }
        }
        if (!interruptedByBusy && deps.isBusy()) {
          interruptedByBusy = true;
        }
        if (!interruptedByBusy) {
          entries = await deps.store.list();
          if (deps.isBusy()) {
            interruptedByBusy = true;
          } else {
            passResult.pending = entries.length;
            completedCleanly = true;
          }
        }
      } catch (error) {
        total.uploaded += passResult.uploaded;
        total.deleted += passResult.deleted;
        rerunRequested = false;
        log(`recording sweep failed: ${error instanceof Error ? error.name : 'error'}`);
        return total;
      } finally {
        running = false;
      }

      total.uploaded += passResult.uploaded;
      total.deleted += passResult.deleted;
      if (completedCleanly && !interruptedByBusy) {
        total.pending = passResult.pending;
        deps.onPending(passResult.pending);
      }
      const shouldRerun = !interruptedByBusy && rerunRequested;
      rerunRequested = false;
      if (!shouldRerun) break;
    }
    return total;
  }

  return {
    run: runSweep,

    async deleteAll() {
      if (running || deps.isBusy()) return { skipped: true, deleted: 0 };
      running = true;
      let deleted = 0;
      let pending = 0;
      let completedCleanly = false;
      let interruptedByBusy = false;
      try {
        for (const entry of await deps.store.list()) {
          if (deps.isBusy()) {
            interruptedByBusy = true;
            break;
          }
          if (await drop(entry.recordingId)) deleted += 1;
        }
        if (!interruptedByBusy && deps.isBusy()) {
          interruptedByBusy = true;
        }
        if (!interruptedByBusy) {
          pending = (await deps.store.list()).length;
          if (deps.isBusy()) {
            interruptedByBusy = true;
          } else {
            completedCleanly = true;
          }
        }
      } catch (error) {
        log(`recording delete failed: ${error instanceof Error ? error.name : 'error'}`);
        return { skipped: false, deleted };
      } finally {
        running = false;
      }
      if (completedCleanly && !interruptedByBusy) {
        deps.onPending(pending);
      }
      return { skipped: false, deleted };
    },
  };
}
