// SPDX-License-Identifier: AGPL-3.0-only
// Shared BlobStore doomed-queue sweep loop used by worker tasks (never logs storage keys or customer filenames).
import type { BlobDeleteOptions, BlobStore } from '@ludy/kernel-runtime';

export const BLOB_SWEEP_BATCH = 200;

export async function sweepBlobBatchQueue(deps: {
  store: BlobStore;
  label: string;
  claim: (limit: number) => Promise<readonly string[]>;
  markDone: (keys: string[]) => Promise<void>;
  deleteOptions?: BlobDeleteOptions;
}): Promise<number> {
  let deleted = 0;
  for (let pass = 0; pass < 10; pass++) {
    const keys = await deps.claim(BLOB_SWEEP_BATCH);
    if (keys.length === 0) break;
    const done: string[] = [];
    for (const key of keys) {
      try {
        if (deps.deleteOptions) {
          await deps.store.delete(key, deps.deleteOptions);
        } else {
          await deps.store.delete(key);
        }
        done.push(key);
      } catch {
        // Left to its 5-minute lease; keys are never logged.
      }
    }
    if (done.length > 0) {
      await deps.markDone(done);
    }
    deleted += done.length;
    if (done.length < keys.length) {
      console.error(`[${deps.label}] ${keys.length - done.length} blob(s) not deleted; claimed again after the lease`);
      break;
    }
    if (keys.length < BLOB_SWEEP_BATCH) break;
  }
  return deleted;
}
