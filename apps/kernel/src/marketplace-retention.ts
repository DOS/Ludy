// SPDX-License-Identifier: AGPL-3.0-only
// The nightly deletion of the original file of a decided marketplace report, the worker's side (#2516 step C-2b3, ADR-0045 point 8, modules/finance/src/marketplace-retention.ts).
//
// ludy_finance.marketplace_retention_due (worker only) lists the order and income reports a member decided more than MARKETPLACE_ORIGINAL_RETENTION_DAYS ago whose original is
// still there. For each, in its own org: the blob key is read (finance.marketplace_retention.key), the object is deleted unless another file row names the same key, and only then
// does finance.marketplace_retention.apply mark the original deleted and delete the staged extraction versions that hold the per-order amounts, and the object is deleted once more
// (closing the window of a same-bytes upload in between). What the store's delete does is the store's: on a versioned bucket (production, with Object Lock) it adds a delete marker and
// the noncurrent version stays until the storage-side fix (#2789), which is why every reader of a file's bytes refuses a marked file. The object goes first, so a crash
// between the two steps repeats the delete (a delete of a missing object is a no-op) and never leaves a file row marked deleted whose object still exists. Safe to run twice.
// A failing file is left for the next run and never holds the others behind it. Nothing here logs a filename, an order or an amount: ids and counts.
//
// The same pass, with another list, is the PURGE of what a disconnected connection's poll brought in and no member ever imported (#4284, runMarketplacePurge): ludy_finance.marketplace_purge_due lists
// the files whose connection was removed or revoked more than MARKETPLACE_PURGE_GRACE_DAYS ago (or expired more than MARKETPLACE_PURGE_EXPIRED_DAYS before that), and the two commands are asked with
// `disconnected: true` (the database re-checks that nothing a member imported is touched). The purge deletes the file row itself, so there the "marker" of the retention is the row's absence, and the
// second object delete closes the same window.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type { BlobStore, Runtime, SystemActor } from '@ludy/kernel-runtime';
import { MARKETPLACE_COLUMN_CHECK_RETENTION_DAYS, MARKETPLACE_ORIGINAL_RETENTION_DAYS, MARKETPLACE_PURGE_EXPIRED_DAYS, MARKETPLACE_PURGE_GRACE_DAYS } from '@ludy/kernel-contract';
import { opsAlert } from './ops-alert.ts';

const ACTOR: SystemActor = { type: 'system', component: 'finance.marketplace_retention' };
const TAG = '[marketplace-retention]';
const DUE_BATCH = 200;
const MAX_BATCHES = 50;

type Log = Pick<Console, 'log' | 'error'>;

export interface MarketplaceRetentionRun {
  deleted: number;
  objects: number;
  versions: number;
  failed: number;
}

interface SweepKind {
  tag: string;
  // The files due, as the worker login lists them.
  list: (workerDb: Db, limit: number) => Promise<Array<{ org_id: string; file_id: string }>>;
  // What is added to the two commands' input.
  input: { disconnected?: true };
  component: string;
}

const RETENTION: SweepKind = {
  tag: TAG,
  component: ACTOR.component,
  input: {},
  list: async (workerDb, limit) =>
    (await sql<{ org_id: string; file_id: string }>`SELECT org_id, file_id FROM ludy_finance.marketplace_retention_due(${MARKETPLACE_ORIGINAL_RETENTION_DAYS}::int, ${limit}::int)`.execute(workerDb)).rows,
};

const PURGE: SweepKind = {
  tag: '[marketplace-purge]',
  component: 'finance.marketplace_purge',
  input: { disconnected: true },
  list: async (workerDb, limit) =>
    (await sql<{ org_id: string; file_id: string }>`SELECT org_id, file_id FROM ludy_finance.marketplace_purge_due(${MARKETPLACE_PURGE_GRACE_DAYS}::int, ${MARKETPLACE_PURGE_EXPIRED_DAYS}::int, ${limit}::int)`.execute(workerDb)).rows,
};

type SweepDeps = { runtime: Runtime; workerDb: Db; store: BlobStore; log?: Log; batch?: number };

/** One pass over the decided marketplace reports whose original is due. */
export function runMarketplaceRetention(deps: SweepDeps): Promise<MarketplaceRetentionRun> {
  return sweep(deps, RETENTION);
}

/** One pass over the never-booked files of connections gone longer ago than the grace (#4284). */
export function runMarketplacePurge(deps: SweepDeps): Promise<MarketplaceRetentionRun> {
  return sweep(deps, PURGE);
}

async function deleteSecondPass(store: BlobStore, storageKey: string): Promise<void> {
  try {
    await store.delete(storageKey, { retention: 'expire' });
  } catch {
    // Bounded single retry for a transient failure after apply already deleted the row or marked original_deleted_at;
    // if the worker crashes or this retry also fails after purge apply removed the file row, sweepOrgOrphanBlobs sweeps the unreferenced org/ key.
    await store.delete(storageKey, { retention: 'expire' });
  }
}

async function sweep(deps: SweepDeps, kind: SweepKind): Promise<MarketplaceRetentionRun> {
  const log = deps.log ?? console;
  const run: MarketplaceRetentionRun = { deleted: 0, objects: 0, versions: 0, failed: 0 };
  const actor: SystemActor = { type: 'system', component: kind.component };
  // Files left in this run, because they failed or were skipped (not due any more, or still referenced by another table): asked for again past them, so a few such rows never stall the others (the next run
  // tries them again).
  const failedNow = new Set<string>();
  for (let pass = 0; pass < MAX_BATCHES; pass++) {
    const size = deps.batch ?? DUE_BATCH;
    const limit = Math.min(size + failedNow.size, 1000);
    const listed = await kind.list(deps.workerDb, limit);
    const rows = listed.filter((r) => !failedNow.has(r.file_id));
    for (const row of rows) {
      const options = { actor, orgId: row.org_id };
      try {
        const key = await deps.runtime.query<{ storageKey: string; shared: boolean } | null>('finance.marketplace_retention.key', { fileId: row.file_id, ...kind.input }, options);
        if (key) {
          // An object another file row also names is left; only this file's original is marked gone. The tag is per version: a same-bytes upload that dedupes onto the object just before this
          // delete is deleted with it (the file row clears its marker and the next run deletes again), and a version written after the delete is untagged until a run tags and deletes it.
          if (!key.shared) {
            await deps.store.delete(key.storageKey, { retention: 'expire' });
            run.objects += 1;
          }
          const objectDeleted = Boolean(kind.input.disconnected && !key.shared);
          const out = await deps.runtime.execute<{ applied: boolean; versions: number; originalDeleted?: boolean }>(
            'finance.marketplace_retention.apply',
            { fileId: row.file_id, ...kind.input, ...(objectDeleted ? { objectDeleted: true } : {}) },
            options,
          );
          if (out.applied) {
            run.deleted += 1;
            run.versions += out.versions;
            // The same bytes uploaded between the first delete and the marker are stored under the same key (the file was still unmarked, so nothing cleared or refused it): deleting once more
            // after the marker closes that window. From here on a duplicate upload clears the marker (file_original_restore) and the next run deletes it again.
            if (!key.shared) await deleteSecondPass(deps.store, key.storageKey);
          } else {
            // In purge mode, if the object was deleted and apply returned false (for example, a member imported the file in between), apply marked original_deleted_at on the file row;
            // delete once more to close any same-bytes upload window before the marker was set.
            if (out.originalDeleted && !key.shared) await deleteSecondPass(deps.store, key.storageKey);
            failedNow.add(row.file_id);
          }
        } else {
          failedNow.add(row.file_id);
        }
      } catch (error) {
        run.failed += 1;
        failedNow.add(row.file_id);
        // Ids and the error's name only.
        log.error(`${kind.tag} file ${row.file_id.slice(0, 8)} in org ${row.org_id.slice(0, 8)} not removed`, error instanceof Error ? error.name : typeof error);
      }
    }
    // Nothing new in this batch (every row was already left in this run): they are tried on the next run. A full batch of skipped rows does not hide the newer ones behind it: the next list is asked for
    // that many more.
    if (rows.length === 0 || listed.length < limit) break;
  }
  log.log(`${kind.tag} originals=${run.deleted} objects=${run.objects} versions=${run.versions} failed=${run.failed}`);
  if (run.failed > 0) opsAlert(`${kind.tag} ALERT ${run.failed} original file(s) could not be removed (the tag or the delete failed); the next run tries the ones not yet marked again, and for one whose second delete failed after its marker the object may remain, so check the bucket`);
  return run;
}

/** The checks of a column mapping on an unrecognised report that finished more than a week ago, deleted with their masked sheet and their preview of parsed lines (#4036; personal data kept seven days at most).
 * One call to the database's own worker-only function; it logs the count and nothing else. */
export async function pruneMarketplaceColumnChecks(deps: { workerDb: Db; log?: Log }): Promise<number> {
  const { rows } = await sql<{ n: number }>`SELECT ludy_finance.marketplace_column_check_prune(${MARKETPLACE_COLUMN_CHECK_RETENTION_DAYS}::int) AS n`.execute(deps.workerDb);
  const n = Number(rows[0]?.n ?? 0);
  (deps.log ?? console).log(`${TAG} column checks=${n}`);
  return n;
}
