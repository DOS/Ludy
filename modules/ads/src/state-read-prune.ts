// SPDX-License-Identifier: AGPL-3.0-only
// Retention pruning of ads object state-read rows in ludy_kernel.external_call (#3385, #3419).
// Runs per org in the system context through ads.object.prune_state_reads, called by the nightly
// retention sweep (apps/kernel/src/ads-state-prune.ts). Deletes settled ads.state:<launch>:<ms>
// rows older than ADS_STATE_READ_RETENTION_DAYS in bounded batches while always preserving the
// newest settled row of each launch and never touching unsettled rows or non-state-read ledger keys.
import { sql } from 'kysely';
import { z } from 'zod';
import { ADS_STATE_READ_PRUNE_BATCH, ADS_STATE_READ_PRUNE_MAX_BATCH, ADS_STATE_READ_RETENTION_DAYS } from '@ludy/kernel-contract';
import { defineCommand } from '@ludy/kernel-runtime';
import { requireSystem } from './launch-run.ts';

const DAY_MS = 86_400_000;

export function stateReadPruneBefore(now: Date): Date {
  return new Date(now.getTime() - ADS_STATE_READ_RETENTION_DAYS * DAY_MS);
}

export const adsObjectPruneStateReads = defineCommand({
  name: 'ads.object.prune_state_reads',
  input: z.strictObject({
    batchSize: z.number().int().min(1).max(ADS_STATE_READ_PRUNE_MAX_BATCH).default(ADS_STATE_READ_PRUNE_BATCH),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ removed: number }> => {
    requireSystem(ctx);
    const before = stateReadPruneBefore(ctx.now);
    const { rows } = await sql<{ removed: number }>`
      SELECT ludy_ads.state_read_prune_org(${ctx.orgId}::uuid, ${before}::timestamptz, ${input.batchSize}::int) AS removed`.execute(ctx.trx);
    const removed = Number(rows[0]?.removed ?? 0);
    ctx.audit({ before: before.toISOString(), batchSize: input.batchSize, removed });
    return { removed };
  },
});

export const stateReadPruneCommands = [adsObjectPruneStateReads];
