// SPDX-License-Identifier: AGPL-3.0-only
// What the phone keeps of a recording after the queue is done with it (#5867). At the start of the app, and again when the member signs in:
// (1) a recording that failed to upload more than seven days ago is removed from the queue and its audio file deleted (the screen shows the days left until then); the seven days
//     count from the day this version first ran at the earliest, and no entry expires on a run that follows a gap longer than the seven days (a clock that jumped ahead);
// (2) a recorder audio file, in the recorder's own folder, that no queue entry and no held recording names is deleted once it is older than the grace period.
// Never while a recording is being made or sent, never when anything stored could not be read, never when the queue is empty and files are there (a lost queue looks like that),
// never on a file the recorder did not make, and never on a time that is unknown or ahead of the clock. Files are told apart by their name, not their path.
import type { LocalAudioFileEntry, LocalAudioFilePort } from '../../platform/audio-recorder.ts';
import { isSafeLocalReceiptUri } from '../../platform/media.ts';
import {
  expiredFailedRecordings,
  FAILED_RECORDING_MAX_AGE_MS,
  fileKeyOf,
  FUTURE_SLACK_MS,
  type MeetingRecordingQueueStore,
  type MeetingRecordingScope,
  type MeetingRecordingSnapshot,
  type QueuedMeetingRecording,
  RecordingQueueUnreadableError,
} from './recording-queue.ts';

// A file no entry names might be a recording held in memory when the app was killed: it gets this long before it goes.
export const ORPHAN_RECORDING_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
// The file port reads the modified time as milliseconds since 1970, but the unit was not checked on a device and an older expo API returned seconds (about 1.7e9 today, which as milliseconds is a day in
// January 1970). Below this a time is seconds or garbage, not a moment in milliseconds (1e11 ms is March 1973, and no file the recorder makes is older than the app): the file's age is unknown, and a file of
// unknown age is never judged (#5987). Without this, a seconds value would lose the file's own age and the grace period would end seven days after the first run for every file.
export const MIN_PLAUSIBLE_MODIFIED_MS = 1e11;
// The audio files the recorder makes: nothing else in the folder (a receipt photo, a cache file) is ever judged. The adapter of #5869 also confines the listing to the recorder's
// own folder; the extension check is the second wall.
const RECORDER_FILE = /\.(m4a|mp4|aac|caf|wav|3gp|webm|ogg|mp3)$/i;
// The folders the recorder writes to (the port's recordingSubdirs). A file is judged only when its PARENT folder is one of these, whatever an adapter lists: an audio file in the cache root,
// or in any other folder, belongs to something else and is never deleted by this sweep.
export const RECORDER_FOLDERS: ReadonlySet<string> = new Set(['ExpoAudio', 'Audio']);
const SCHEME_AUTHORITY_RE = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i;
// oxlint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function isPlausibleClockMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= MIN_PLAUSIBLE_MODIFIED_MS;
}

// Normalize file keys to NFC so iOS APFS NFD directory listings always match NFC queue/held entries.
function normalizedFileKey(uri: unknown): string {
  if (typeof uri !== 'string') return '';
  return fileKeyOf(uri).normalize('NFC');
}

function collectHeldKeys(getHeldUris?: () => readonly string[]): Set<string> {
  const keys = new Set<string>();
  const raw = getHeldUris?.();
  if (!Array.isArray(raw)) return keys;
  for (const uri of raw) {
    if (typeof uri !== 'string') continue;
    const key = normalizedFileKey(uri);
    if (key) keys.add(key);
  }
  return keys;
}

// The name of the folder a file sits in ('' when there is none or the URI contains traversal, encoded separators, or control characters), compared as the phone spells it.
function parentFolderOf(uri: unknown): string {
  if (typeof uri !== 'string') return '';
  const trimmed = uri.trim();
  if (trimmed.length === 0 || CONTROL_CHAR_RE.test(trimmed)) return '';
  const rawPath = (trimmed.split(/[?#]/, 1)[0] ?? '').replace(SCHEME_AUTHORITY_RE, '');
  if (rawPath.includes('\\')) return '';
  const rawParts = rawPath.split('/').filter((part) => part !== '');
  const decodedParts: string[] = [];
  for (const part of rawParts) {
    if (part === '.' || part === '..') return '';
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return '';
    }
    if (
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      CONTROL_CHAR_RE.test(decoded)
    ) {
      return '';
    }
    decodedParts.push(decoded);
  }
  return decodedParts.length >= 2 ? (decodedParts[decodedParts.length - 2] as string).normalize('NFC') : '';
}

export { fileKeyOf };

export interface RecordingSweepDeps {
  store: MeetingRecordingQueueStore;
  // Undefined while the phone has no file port (#5869): the entries still expire, but no file is touched.
  port: LocalAudioFilePort | undefined;
  // True while a recording is being made, or an upload pass runs.
  isBusy(): boolean;
  // The audio files of recordings held in memory (a full queue at Stop).
  heldUris(): string[];
  // Told when the sweep removed an entry, so a screen that is open lists the queue again.
  onChanged?: () => void;
  now?: () => number;
  log?: (message: string) => void;
}

export interface RecordingSweepResult {
  skipped: boolean;
  expired: number;
  orphansDeleted: number;
}

export interface RecordingSweeper {
  run(): Promise<RecordingSweepResult>;
}

// What the queue does with an entry it dropped on its own (an uploaded one cut to make room): its file goes, unless an entry of any account still names it, a recording held in
// memory names it, the queue cannot be read to tell, or a recording is being made or sent (#9994: the file then waits for the orphan sweep). Only a file in the app's own storage is
// ever deleted. Runs after the store call that reported it, never inside it.
export function createDroppedFileCleaner(deps: {
  snapshot(): Promise<MeetingRecordingSnapshot>;
  deleteFile(uri: string): Promise<void>;
  heldUris?: () => readonly string[];
  isBusy?: () => boolean;
}): (items: readonly QueuedMeetingRecording[]) => void {
  return (items) => {
    if (!Array.isArray(items) || items.length === 0) return;
    const candidates: { uri: string; key: string }[] = [];
    const seenKeys = new Set<string>();
    for (const item of items) {
      if (!item || typeof item !== 'object' || typeof item.uri !== 'string') continue;
      if (!isSafeLocalReceiptUri(item.uri)) continue;
      const key = normalizedFileKey(item.uri);
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      candidates.push({ uri: item.uri, key });
    }
    if (candidates.length === 0) return;
    void (async () => {
      if (deps.isBusy?.()) return;
      const heldBeforeSnapshot = collectHeldKeys(deps.heldUris);
      const snapshot = await deps.snapshot();
      if (!snapshot?.readable) return;
      const named = new Set<string>(heldBeforeSnapshot);
      if (Array.isArray(snapshot.names)) {
        for (const name of snapshot.names) {
          const key = normalizedFileKey(name);
          if (key) named.add(key);
        }
      }
      if (Array.isArray(snapshot.scopes)) {
        for (const scopeEntry of snapshot.scopes) {
          if (!scopeEntry || !Array.isArray(scopeEntry.items)) continue;
          for (const item of scopeEntry.items) {
            if (!item || typeof item.uri !== 'string') continue;
            const key = normalizedFileKey(item.uri);
            if (key) named.add(key);
          }
        }
      }
      for (const key of collectHeldKeys(deps.heldUris)) named.add(key);
      for (const { uri, key } of candidates) {
        if (named.has(key)) continue;
        // A recording may have started, or been held, while the queue was read or an earlier file was deleted.
        if (deps.isBusy?.()) return;
        if (collectHeldKeys(deps.heldUris).has(key)) continue;
        await deps.deleteFile(uri).catch(() => undefined);
      }
    })().catch(() => undefined);
  };
}

export function createRecordingSweeper(deps: RecordingSweepDeps): RecordingSweeper {
  const now = deps.now ?? (() => Date.now());
  let running = false;

  function safeLog(message: string): void {
    if (!deps.log) return;
    try {
      deps.log(message);
    } catch {
      // Logging must never abort cleanup or cause run() to reject.
    }
  }

  function safeOnChanged(): void {
    if (!deps.onChanged) return;
    try {
      deps.onChanged();
    } catch {
      // Listener errors must never abort recordSweep, file deletion, or orphan cleanup.
    }
  }

  async function removeFile(uri: string | null): Promise<boolean> {
    if (!uri || !deps.port?.deleteFile || !isSafeLocalReceiptUri(uri)) return false;
    return deps
      .port.deleteFile(uri)
      .then(() => true)
      .catch(() => false);
  }

  async function expireScope(scope: MeetingRecordingScope, notBefore: number, runNow: number): Promise<QueuedMeetingRecording[]> {
    let expired: QueuedMeetingRecording[] = [];
    const res = await deps.store.update(
      scope,
      (current) => {
        expired = expiredFailedRecordings(current, runNow, notBefore);
        if (expired.length === 0) return { items: current, write: false, result: undefined };
        const gone = new Set(expired.map((item) => item.id));
        return { items: current.filter((item) => !gone.has(item.id)), write: true, result: undefined };
      },
      { expectedEpoch: deps.store.epoch() },
    );
    // The entry goes first (the files follow, once, after every account was done): a failed delete leaves a file the orphan sweep finds, never an entry without a file.
    if (!res.saved) return [];
    for (const item of expired) {
      try {
        deps.store.deleteMemoryBytes(scope, item.id);
      } catch {
        // Isolate per-item buffer cleanup so remaining expired items still release memory.
      }
    }
    return expired;
  }

  return {
    async run() {
      const result: RecordingSweepResult = { skipped: false, expired: 0, orphansDeleted: 0 };
      if (running) return { ...result, skipped: true };
      running = true;
      let busyCheckFailed = false;
      const safeIsBusy = (): boolean => {
        try {
          return Boolean(deps.isBusy());
        } catch {
          busyCheckFailed = true;
          return true;
        }
      };
      try {
        if (safeIsBusy()) return { ...result, skipped: true };
        const rawNow = now();
        if (!isPlausibleClockMs(rawNow)) {
          safeLog('recording sweep skipped: clock time is not plausible');
          return { ...result, skipped: true };
        }
        const runNow = rawNow;

        // A queue that cannot be read (the secure store locked) is not an empty one: nothing is judged, the run is not recorded (a gap longer than the retention still counts
        // as one on the run after it, #9994), and the next start asks again.
        let scopes: MeetingRecordingScope[];
        try {
          scopes = await deps.store.listScopes({ requireReadable: true });
        } catch (error) {
          if (!(error instanceof RecordingQueueUnreadableError)) throw error;
          safeLog('recording sweep skipped: the queue cannot be read');
          return { ...result, skipped: true };
        }
        const state = await deps.store.sweepState(runNow);
        const rawEpoch = state?.expiryEpoch;
        const rawLastSweepAt = state?.lastSweepAt ?? null;
        const invalidEpoch = !isPlausibleClockMs(rawEpoch) || rawEpoch - runNow > FUTURE_SLACK_MS;
        const invalidLastSweep = rawLastSweepAt !== null && !isPlausibleClockMs(rawLastSweepAt);
        // A gap longer than the retention since the last sweep is a phone that was off for long, or a clock that jumped ahead (or back beyond slack): this run expires nothing, and the next one counts again.
        const gap = rawLastSweepAt === null || invalidLastSweep ? 0 : runNow - rawLastSweepAt;
        const forwardJump = gap > FAILED_RECORDING_MAX_AGE_MS;
        const backwardJump = gap < -FUTURE_SLACK_MS;
        const longGap = invalidEpoch || invalidLastSweep || forwardJump || backwardJump;
        let epoch = isPlausibleClockMs(rawEpoch) ? rawEpoch : runNow;
        const expiredEntries: QueuedMeetingRecording[] = [];
        // The entries that expired are gone from the queue whatever happens next (a recording that starts between two accounts stops the run): the screen is told, and their files
        // follow, on every way out of this run.
        const announceExpired = (): void => {
          result.expired = expiredEntries.length;
          if (result.expired > 0) safeOnChanged();
        };
        const deleteExpiredFiles = async (options: { stopIfBusy: boolean }): Promise<void> => {
          if (expiredEntries.length === 0) return;
          if (options.stopIfBusy && safeIsBusy()) return;
          const heldBeforeSnapshot = collectHeldKeys(deps.heldUris);
          // One look at the whole queue for all of them: a file any entry of any account still names stays, and so does every file when the queue cannot be read to tell.
          const after = await deps.store.snapshot();
          if (!after?.readable) return;
          // A recording held in memory for a retry keeps its file too (#9994).
          const stillNamed = new Set<string>(heldBeforeSnapshot);
          for (const key of collectHeldKeys(deps.heldUris)) stillNamed.add(key);
          if (Array.isArray(after.names)) {
            for (const name of after.names) {
              const key = normalizedFileKey(name);
              if (key) stillNamed.add(key);
            }
          }
          if (Array.isArray(after.scopes)) {
            for (const scopeEntry of after.scopes) {
              if (!scopeEntry || !Array.isArray(scopeEntry.items)) continue;
              for (const item of scopeEntry.items) {
                if (!item || typeof item.uri !== 'string') continue;
                const key = normalizedFileKey(item.uri);
                if (key) stillNamed.add(key);
              }
            }
          }
          const seenKeys = new Set<string>();
          for (const item of expiredEntries) {
            if (!item || typeof item.uri !== 'string' || !isSafeLocalReceiptUri(item.uri)) continue;
            const key = normalizedFileKey(item.uri);
            if (!key || seenKeys.has(key) || stillNamed.has(key)) continue;
            seenKeys.add(key);
            if (options.stopIfBusy && safeIsBusy()) break;
            if (collectHeldKeys(deps.heldUris).has(key)) continue;
            await removeFile(item.uri);
          }
        };
        if (!longGap) {
          for (const scope of scopes) {
            if (safeIsBusy()) {
              announceExpired();
              if (!busyCheckFailed) await deleteExpiredFiles({ stopIfBusy: false });
              return { ...result, skipped: true };
            }
            expiredEntries.push(...(await expireScope(scope, epoch, runNow)));
          }
        } else {
          // The retention clocks start again from now (for the entries and for the files), so a clock that is still wrong does not expire anything on the run after this one either.
          epoch = runNow;
          await deps.store.restartExpiry(epoch);
          if (forwardJump) {
            safeLog('recording sweep: no entry expired after a long gap');
          } else if (backwardJump) {
            safeLog('recording sweep: no entry expired after a backward clock jump');
          } else {
            safeLog('recording sweep: no entry expired due to untrusted sweep state');
          }
        }
        announceExpired();
        await deps.store.recordSweep(runNow);
        // Stop deleting expired files if a recording or upload started in the meantime: any leftover file waits safely for the orphan sweep.
        await deleteExpiredFiles({ stopIfBusy: true });

        const port = deps.port;
        if (!port?.listFiles || !port.deleteFile) return result;
        // The same gap makes every file look old: no file is judged on that run either.
        if (longGap) return result;
        if (safeIsBusy()) return result;
        // The files are listed FIRST, then the queue and the held recording are read: an entry saved while the sweep runs (a held recording saved again, a recording just made)
        // is then always seen as named, never as an orphan.
        const rawFiles = await port.listFiles();
        if (!Array.isArray(rawFiles)) return result;
        const files = rawFiles.filter(
          (file): file is LocalAudioFileEntry =>
            Boolean(file) &&
            typeof file === 'object' &&
            typeof file.uri === 'string' &&
            RECORDER_FILE.test(normalizedFileKey(file.uri)) &&
            RECORDER_FOLDERS.has(parentFolderOf(file.uri)),
        );
        const named = collectHeldKeys(deps.heldUris);
        const snapshot = await deps.store.snapshot();
        // An entry that cannot be read (or was found unreadable not long ago) may still name a file: judge no file this time, the next start asks again.
        if (!snapshot?.readable || !Array.isArray(snapshot.scopes)) return result;
        // No account has any entry, and recording files are there: a lost queue looks like this, and so does a queue that was never written. Nothing is judged.
        if (snapshot.scopes.length === 0 && files.length > 0) {
          safeLog('recording file sweep skipped: files are there and the queue names none');
          return result;
        }
        const waiting = new Set<string>();
        if (Array.isArray(snapshot.names)) {
          for (const name of snapshot.names) {
            const key = normalizedFileKey(name);
            if (key) named.add(key);
          }
        }
        for (const scopeEntry of snapshot.scopes) {
          if (!scopeEntry || !Array.isArray(scopeEntry.items)) continue;
          for (const item of scopeEntry.items) {
            if (!item || typeof item.uri !== 'string' || !item.uri) continue;
            const key = normalizedFileKey(item.uri);
            if (!key) continue;
            named.add(key);
            if (item.status !== 'uploaded') waiting.add(key);
          }
        }
        // A listing that shows none of the files the queue is waiting to upload is a listing in another form than the one the recorder stored, or a folder that is not the recorder's:
        // every file would look unnamed. Nothing is judged then.
        const listed = new Set(files.map((file) => normalizedFileKey(file.uri)).filter(Boolean));
        if (waiting.size > 0 && ![...waiting].some((key) => listed.has(key))) {
          safeLog('recording file sweep skipped: the listing names none of the queued files');
          return result;
        }
        const deletedOrphans = new Set<string>();
        for (const file of files) {
          if (safeIsBusy()) break;
          const at = file.modifiedMs;
          // Unknown (null, not a number, or a value too small to be milliseconds: seconds or garbage), or ahead of the clock (the clock is wrong now): never judged. Inside the grace period: kept.
          if (at === null || !isPlausibleClockMs(at) || at - runNow > FUTURE_SLACK_MS) continue;
          // The grace counts from the file's own time or from the day this version first ran, whichever is later: no file is deleted before seven days after the first run.
          if (!isPlausibleClockMs(epoch) || runNow - Math.max(at, epoch) <= ORPHAN_RECORDING_GRACE_MS) continue;
          const key = normalizedFileKey(file.uri);
          const dedupeKey = `${parentFolderOf(file.uri)}/${key}`;
          if (!key || named.has(key) || deletedOrphans.has(dedupeKey)) continue;
          // Re-check held URIs and busy state immediately before deletion to close TOCTOU races across snapshot() or prior deleteFile() awaits.
          if (collectHeldKeys(deps.heldUris).has(key)) continue;
          if (safeIsBusy()) break;
          if (await removeFile(file.uri)) {
            deletedOrphans.add(dedupeKey);
            result.orphansDeleted += 1;
          }
        }
        return result;
      } catch (error) {
        safeLog(`recording file sweep failed: ${error instanceof Error ? error.name : 'error'}`);
        return result;
      } finally {
        running = false;
      }
    },
  };
}
