// SPDX-License-Identifier: AGPL-3.0-only
// Nightly retention sweep for ads object state-read rows in ludy_kernel.external_call (#3385, #3419).
// Pages active orgs with prunable settled ads.state:<launch>:<ms> rows via ludy_ads.state_read_prune_due
// (worker login only, outside every context) and executes ads.object.prune_state_reads in each org's
// own system context in bounded batches so no org stalls others or holds long row locks.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import { ADS_STATE_READ_PRUNE_BATCH, ADS_STATE_READ_PRUNE_MAX_BATCH, ADS_STATE_READ_RETENTION_DAYS } from '@ludy/kernel-contract';
import { DomainError, moduleOffOf, type Runtime, type SystemActor } from '@ludy/kernel-runtime';
import { opsAlert } from './ops-alert.ts';

const ACTOR: SystemActor = { type: 'system', component: 'ads.state_prune' };
const TAG = '[ads-state-prune]';
const DAY_MS = 86_400_000;
const ORG_PAGE_SIZE = 500;
const MAX_ORG_PAGES = 100;
const DEFAULT_MAX_BATCHES_PER_ORG = 10;

type Log = Pick<Console, 'log' | 'error'>;

export interface AdsStateReadPruneRun {
  orgs: number;
  removed: number;
  skipped: number;
  failed: number;
}

export async function pruneAdsStateReads(deps: {
  runtime: Runtime;
  workerDb: Db;
  now?: () => Date;
  batchSize?: number;
  maxBatchesPerOrg?: number;
  pageSize?: number;
  log?: Log;
}): Promise<AdsStateReadPruneRun> {
  const log = deps.log ?? console;
  const now = (deps.now ?? (() => new Date()))();
  const before = new Date(now.getTime() - ADS_STATE_READ_RETENTION_DAYS * DAY_MS);
  const batchSize = Math.min(Math.max(Math.trunc(deps.batchSize ?? ADS_STATE_READ_PRUNE_BATCH), 1), ADS_STATE_READ_PRUNE_MAX_BATCH);
  const maxBatchesPerOrg = Math.max(Math.trunc(deps.maxBatchesPerOrg ?? DEFAULT_MAX_BATCHES_PER_ORG), 1);
  const pageSize = Math.min(Math.max(Math.trunc(deps.pageSize ?? ORG_PAGE_SIZE), 1), 1000);
  const run: AdsStateReadPruneRun = { orgs: 0, removed: 0, skipped: 0, failed: 0 };

  let after: string | null = null;
  let reachedPageCap = false;
  for (let page = 0; page < MAX_ORG_PAGES; page++) {
    const { rows } = await sql<{ org_id: string }>`
      SELECT org_id FROM ludy_ads.state_read_prune_due(${after}::uuid, ${before}::timestamptz, ${pageSize}::int)`.execute(deps.workerDb);
    for (const row of rows) {
      let orgRemoved = 0;
      let orgFailed = false;
      let orgSkipped = false;
      for (let batch = 0; batch < maxBatchesPerOrg; batch++) {
        try {
          const out = await deps.runtime.execute<{ removed: number }>(
            'ads.object.prune_state_reads',
            { batchSize },
            { actor: ACTOR, orgId: row.org_id },
          );
          orgRemoved += out.removed;
          if (out.removed < batchSize) break;
        } catch (error) {
          if (moduleOffOf(error) !== null || (error instanceof DomainError && error.code === 'FORBIDDEN')) {
            orgSkipped = true;
          } else {
            orgFailed = true;
            log.error(
              `${TAG} org ${row.org_id.slice(0, 8)} prune failed`,
              error instanceof DomainError ? error.code : error instanceof Error ? error.name : typeof error,
            );
          }
          break;
        }
      }
      run.removed += orgRemoved;
      if (orgSkipped) run.skipped += 1;
      else if (orgFailed) run.failed += 1;
      else run.orgs += 1;
    }
    if (rows.length < pageSize) {
      reachedPageCap = false;
      break;
    }
    after = rows[rows.length - 1]?.org_id ?? null;
    reachedPageCap = page === MAX_ORG_PAGES - 1;
  }

  if (reachedPageCap) {
    opsAlert(`${TAG} ALERT more than ${MAX_ORG_PAGES * pageSize} orgs to prune; the rest wait for the next night`);
  }
  if (run.removed > 0 || run.failed > 0) {
    log.log(`${TAG} orgs=${run.orgs} removed=${run.removed} skipped=${run.skipped} failed=${run.failed}`);
  }
  if (run.failed > 0) {
    opsAlert(`${TAG} ALERT ${run.failed} org(s) failed ads state-read ledger pruning; the next run tries again`);
  }
  return run;
}
