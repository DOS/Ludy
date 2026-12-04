// SPDX-License-Identifier: AGPL-3.0-only
// Worker blob cleanup sweep for isolated project task attachments (Projects Software Core Slice 2, #6340, ADR-0064).
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type { BlobStore } from '@ludy/kernel-runtime';
import { sweepBlobBatchQueue } from './blob-sweep.ts';

const BLOB_SWEEP_MS = 60_000;
let lastProjectBlobSweep = 0;

export async function sweepProjectTaskAttachmentBlobs(deps: {
  workerDb: Db;
  store: BlobStore;
  now?: () => number;
  force?: boolean;
}): Promise<number> {
  const now = (deps.now ?? Date.now)();
  if (!deps.force && now - lastProjectBlobSweep < BLOB_SWEEP_MS) return 0;
  lastProjectBlobSweep = now;
  return sweepBlobBatchQueue({
    store: deps.store,
    label: 'project-attachments',
    claim: async (limit) => {
      const { rows } = await sql<{ blob_key: string }>`
        SELECT blob_key FROM ludy_projects.task_attachment_blob_claim(${limit}::int)
      `.execute(deps.workerDb);
      return rows.map((r) => r.blob_key);
    },
    markDone: async (keys) => {
      await sql`SELECT ludy_projects.task_attachment_blob_done(${keys}::text[])`.execute(deps.workerDb);
    },
  });
}
