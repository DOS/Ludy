// SPDX-License-Identifier: AGPL-3.0-only
// Worker sweep dispatching due scheduled and sending Email E7 campaigns (#544).
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type { Runtime } from '@ludy/kernel-runtime';
import { mailErrorCode } from './mail-queue.ts';

export const EMAIL_CAMPAIGN_SWEEP_MS = 10_000;
const CLAIM_LIMIT = 20;
const ACTOR = { type: 'system', component: 'email.campaign' } as const;

export async function sweepEmailCampaigns(workerDb: Db, runtime: Runtime): Promise<number> {
  if (!runtime.installed('email')) return 0;
  const { rows } = await sql<{ org_id: string; campaign_id: string }>`
    SELECT org_id, campaign_id FROM ludy_email.campaigns_due_claim(${CLAIM_LIMIT}::int)`.execute(workerDb);
  const { rows: capResumable } = await sql<{ org_id: string; campaign_id: string }>`
    SELECT c.org_id, c.id AS campaign_id
      FROM ludy_email.campaign c
      JOIN ludy_kernel.tenant t ON t.org_id = c.org_id AND t.status = 'active'
     WHERE ludy_kernel.org_app_on(c.org_id, 'email')
       AND c.status = 'paused'
       AND c.pause_reason = 'daily_cap'
       AND c.paused_at IS NOT NULL
       AND (c.paused_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date < (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date
     ORDER BY c.paused_at ASC
     LIMIT 10`.execute(workerDb);

  const seen = new Set<string>();
  let processed = 0;
  for (const row of [...rows, ...capResumable]) {
    if (seen.has(row.campaign_id)) continue;
    seen.add(row.campaign_id);
    try {
      await runtime.execute(
        'email.campaign.dispatch',
        { campaignId: row.campaign_id },
        { actor: ACTOR, orgId: row.org_id },
      );
      processed += 1;
    } catch (error) {
      console.error(`[email.campaign] sweep ${row.campaign_id.slice(0, 8)}: ${mailErrorCode(error)}`);
    }
  }
  return processed;
}
