// SPDX-License-Identifier: AGPL-3.0-only
// Worker sweep for scheduled project comms messages (Refs #8340): scans ludy_projects.comms_scheduled_due_orgs
// and publishes due messages through projects.comms.scheduled.publish_due.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type { ProjectCommsScheduledPublishDueResult } from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';

export const PROJECTS_COMMS_SCHEDULED_SWEEP_MS = 60_000;
const SWEEP_ORG_PAGE_SIZE = 100;
const SWEEP_MESSAGE_BATCH_LIMIT = 50;
const SWEEP_MAX_PAGES = 10;
const SYSTEM_ACTOR: Actor = { type: 'system', component: 'worker:projects-comms-scheduled' };

/**
 * Publishes every due scheduled project comms message across active orgs with the `projects` app enabled,
 * logging only IDs and error codes (never message content or PII).
 */
export async function sweepProjectsCommsScheduled(deps: {
  runtime: Runtime;
  workerDb: Db;
  pageSize?: number;
  batchLimit?: number;
}): Promise<number> {
  const pageSize = deps.pageSize ?? SWEEP_ORG_PAGE_SIZE;
  const batchLimit = deps.batchLimit ?? SWEEP_MESSAGE_BATCH_LIMIT;
  const seen = new Set<string>();
  let published = 0;

  for (let page = 0; page < SWEEP_MAX_PAGES; page += 1) {
    const { rows } = await sql<{ org_id: string }>`
      SELECT org_id
        FROM ludy_projects.comms_scheduled_due_orgs(${pageSize}::int)`.execute(deps.workerDb);
    if (rows.length === 0) break;

    let progressed = 0;
    for (const row of rows) {
      if (seen.has(row.org_id)) continue;
      seen.add(row.org_id);
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'projects'))) continue;
        const result = await deps.runtime.execute<ProjectCommsScheduledPublishDueResult>(
          'projects.comms.scheduled.publish_due',
          { limit: batchLimit },
          { actor: SYSTEM_ACTOR, orgId: row.org_id },
        );
        if (result.publishedCount > 0) {
          published += result.publishedCount;
          progressed += result.publishedCount;
        }
      } catch (error) {
        if (error instanceof DomainError && error.code === 'MODULE_OFF') continue;
        console.warn(
          `[projects-comms-scheduled] org ${row.org_id.slice(0, 8)}`,
          error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
        );
      }
    }

    if (rows.length < pageSize || progressed === 0) break;
  }

  return published;
}
