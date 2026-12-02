// SPDX-License-Identifier: AGPL-3.0-only
// What the phone keeps of a recording after the queue is done with it (#5867). At the start of the app, and again when the member signs in:
// (1) a recording that failed to upload more than seven days ago is removed from the queue and its audio file deleted (the screen shows the days left until then);
// (2) a file in the recorder's folder that no queue entry and no held recording names is deleted once it is older than the grace period.
// Never while a recording is being made or sent, never on a queue that cannot be read, and never on a time that is unknown or ahead of the clock.
import type { LocalAudioFilePort } from '../../platform/audio-recorder.ts';
import { isSafeLocalReceiptUri } from '../../platform/media.ts';
import {
  expiredFailedRecordings,
  FUTURE_SLACK_MS,
  type MeetingRecordingQueueStore,
  type MeetingRecordingScope,
  type QueuedMeetingRecording,
} from './recording-queue.ts';

// A file no entry names might be a recording held in memory when the app was killed: it gets this long before it goes.
export const ORPHAN_RECORDING_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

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

// The same path in the forms a platform may give it: with or without the scheme, percent-encoded or not, with or without a trailing slash.
export function fileKeyOf(uri: string): string {
  let path = uri.trim();
  try {
    path = decodeURIComponent(path);
  } catch {
    // Not valid percent-encoding: compared as it is.
  }
  return path.replace(/^file:\/\//i, '').replace(/\/+$/, '');
}

export function createRecordingSweeper(deps: RecordingSweepDeps): RecordingSweeper {
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? (() => undefined);
  let running = false;

  async function removeFile(uri: string | null): Promise<boolean> {
    if (!uri || !deps.port?.deleteFile || !isSafeLocalReceiptUri(uri)) return false;
    return deps
      .port.deleteFile(uri)
      .then(() => true)
      .catch(() => false);
  }

  async function expireScope(scope: MeetingRecordingScope): Promise<number> {
    let expired: QueuedMeetingRecording[] = [];
    const res = await deps.store.update(
      scope,
      (current) => {
        expired = expiredFailedRecordings(current, now());
        if (expired.length === 0) return { items: current, write: false, result: undefined };
        const gone = new Set(expired.map((item) => item.id));
        return { items: current.filter((item) => !gone.has(item.id)), write: true, result: undefined };
      },
      { expectedEpoch: deps.store.epoch() },
    );
    // The entry goes first, then its file: a failed delete leaves a file the orphan sweep finds, never an entry without a file.
    if (!res.saved) return 0;
    for (const item of expired) {
      deps.store.deleteMemoryBytes(scope, item.id);
      await removeFile(item.uri);
    }
    return expired.length;
  }

  return {
    async run() {
      const result: RecordingSweepResult = { skipped: false, expired: 0, orphansDeleted: 0 };
      if (running || deps.isBusy()) return { ...result, skipped: true };
      running = true;
      try {
        // A queue that cannot be read (the secure store locked) is not an empty one: nothing is judged, and the next start asks again.
        const scopes = await deps.store.listScopes();
        for (const scope of scopes) {
          if (deps.isBusy()) return { ...result, skipped: true };
          result.expired += await expireScope(scope);
        }

        if (result.expired > 0) deps.onChanged?.();

        const port = deps.port;
        if (!port?.listFiles || !port.deleteFile) return result;
        // The files are listed FIRST, then the queue and the held recording are read: an entry saved while the sweep runs (a held recording saved again, a recording just made)
        // is then always seen as named, never as an orphan.
        const files = await port.listFiles();
        const named = new Set<string>(deps.heldUris().map(fileKeyOf));
        const snapshot = await deps.store.snapshot();
        // An entry that cannot be read may still name a file: judge no file this time, the next start asks again.
        if (!snapshot.readable) return result;
        const waiting = new Set<string>();
        for (const { items } of snapshot.scopes) {
          for (const item of items) {
            if (!item.uri) continue;
            named.add(fileKeyOf(item.uri));
            if (item.status !== 'uploaded') waiting.add(fileKeyOf(item.uri));
          }
        }
        // A listing that shows none of the files the queue is waiting to upload is a listing in another form than the one the recorder stored, or a folder that is not the recorder's:
        // every file would look unnamed. Nothing is judged then.
        const listed = new Set(files.map((file) => fileKeyOf(file.uri)));
        if (waiting.size > 0 && ![...waiting].some((key) => listed.has(key))) {
          log('recording file sweep skipped: the listing names none of the queued files');
          return result;
        }
        for (const file of files) {
          if (deps.isBusy()) break;
          const at = file.modifiedMs;
          // Unknown, or ahead of the clock (the clock is wrong now): never judged. Inside the grace period: kept.
          if (at === null || !Number.isFinite(at) || at - now() > FUTURE_SLACK_MS) continue;
          if (now() - at <= ORPHAN_RECORDING_GRACE_MS) continue;
          if (named.has(fileKeyOf(file.uri))) continue;
          if (await removeFile(file.uri)) result.orphansDeleted += 1;
        }
        return result;
      } catch (error) {
        log(`recording file sweep failed: ${error instanceof Error ? error.name : 'error'}`);
        return result;
      } finally {
        running = false;
      }
    },
  };
}
