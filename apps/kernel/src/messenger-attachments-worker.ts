// SPDX-License-Identifier: AGPL-3.0-only
// Worker blob cleanup and abandoned-draft sweeps for isolated Messenger attachments (#13802 Slice 2).
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type { BlobStore } from '@ludy/kernel-runtime';
import { sweepBlobBatchQueue } from './blob-sweep.ts';

const BLOB_SWEEP_MS = 60_000;
const DRAFT_SWEEP_MS = 5 * 60_000;
let lastMessengerBlobSweep = 0;
let lastMessengerDraftSweep = 0;

export async function sweepMessengerAttachmentBlobs(deps: {
  workerDb: Db;
  store: BlobStore;
  now?: () => number;
  force?: boolean;
}): Promise<number> {
  const now = (deps.now ?? Date.now)();
  if (!deps.force && now - lastMessengerBlobSweep < BLOB_SWEEP_MS) return 0;
  lastMessengerBlobSweep = now;
  return sweepBlobBatchQueue({
    store: deps.store,
    label: 'messenger-attachments',
    deleteOptions: { retention: 'expire' },
    claim: async (limit) => {
      const { rows } = await sql<{ blob_key: string }>`
        SELECT blob_key FROM ludy_messenger.message_attachment_blob_claim(${limit}::int)
      `.execute(deps.workerDb);
      return rows.map((r) => r.blob_key);
    },
    markDone: async (keys) => {
      await sql`SELECT ludy_messenger.message_attachment_blob_done(${keys}::text[])`.execute(deps.workerDb);
    },
  });
}

export async function sweepMessengerDraftAttachments(deps: {
  workerDb: Db;
  now?: () => number;
  force?: boolean;
  ttlHours?: number;
  limit?: number;
}): Promise<number> {
  const now = (deps.now ?? Date.now)();
  if (!deps.force && now - lastMessengerDraftSweep < DRAFT_SWEEP_MS) return 0;
  lastMessengerDraftSweep = now;
  const ttlHours = deps.ttlHours ?? 24;
  const limit = deps.limit ?? 100;
  const { rows } = await sql<{ storage_key: string }>`
    SELECT storage_key FROM ludy_messenger.message_attachment_sweep_drafts(${ttlHours}::int, ${limit}::int)
  `.execute(deps.workerDb);
  return rows.length;
}
