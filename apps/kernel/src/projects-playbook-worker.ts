// SPDX-License-Identifier: AGPL-3.0-only
// Worker sweep for opt-in recurring SOP playbooks (Wave 31B Slice 2, Refs #10200):
// scans ludy_projects.sop_playbooks_due in bounded batches and executes due playbooks via
// Runtime.execute('projects.sop_playbook.run_now') with deterministic idempotent run_key
// (`sched:<playbookId>:<periodKey>`) and system actor `worker:projects-sop-playbook`.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type { SopPlaybookRunNowResult } from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import { buildScheduledPlaybookRunKey } from '@ludy/l10n-vn';

export const PROJECTS_SOP_PLAYBOOK_SWEEP_MS = 15 * 60_000;
const SWEEP_PAGE_SIZE = 100;
const SWEEP_MAX_PAGES = 10;
const SYSTEM_ACTOR: Actor = { type: 'system', component: 'worker:projects-sop-playbook' };

/**
 * Executes due recurring SOP playbooks across active orgs with the `projects` app enabled,
 * isolating errors per playbook, bounding batch/page counts, and logging only truncated IDs/codes (zero PII).
 */
export async function sweepProjectsSopPlaybooks(deps: {
  runtime: Runtime;
  workerDb: Db;
  pageSize?: number;
  maxPages?: number;
}): Promise<number> {
  const pageSize = Math.max(1, Math.min(deps.pageSize ?? SWEEP_PAGE_SIZE, SWEEP_PAGE_SIZE));
  const maxPages = Math.max(1, Math.min(deps.maxPages ?? SWEEP_MAX_PAGES, SWEEP_MAX_PAGES));
  const seen = new Set<string>();
  let created = 0;
  let stuckCount = 0;

  for (let page = 0; page < maxPages; page += 1) {
    const fetchLimit = Math.min(SWEEP_PAGE_SIZE, pageSize + stuckCount);
    const { rows } = await sql<{
      org_id: string;
      playbook_id: string;
      cadence: string;
      next_run_on: string;
    }>`
      SELECT org_id, playbook_id, cadence, next_run_on::text AS next_run_on
        FROM ludy_projects.sop_playbooks_due(${fetchLimit}::int)`.execute(deps.workerDb);
    if (rows.length === 0) break;

    let progressed = 0;
    let newlyStuck = 0;
    for (const row of rows) {
      const key = `${row.org_id}:${row.playbook_id}:${row.next_run_on}`;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'projects', { fresh: true }))) {
          newlyStuck += 1;
          continue;
        }
        const runKey = buildScheduledPlaybookRunKey(row.playbook_id, row.cadence, row.next_run_on);
        const result = await deps.runtime.execute<SopPlaybookRunNowResult>(
          'projects.sop_playbook.run_now',
          {
            playbookId: row.playbook_id,
            runKey,
            baseDateOn: row.next_run_on,
          },
          { actor: SYSTEM_ACTOR, orgId: row.org_id },
        );
        if (result.created) {
          created += 1;
          progressed += 1;
        } else if (result.deduplicated) {
          progressed += 1;
        } else {
          newlyStuck += 1;
        }
      } catch (error) {
        newlyStuck += 1;
        if (
          error instanceof DomainError &&
          (error.code === 'MODULE_OFF' ||
            error.code === 'SOP_PLAYBOOK_INACTIVE' ||
            error.code === 'SOP_PLAYBOOK_PAUSED')
        ) {
          continue;
        }
        console.warn(
          `[projects-sop-playbook] playbook ${row.playbook_id.slice(0, 8)}`,
          error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
        );
      }
    }

    stuckCount += newlyStuck;
    if (rows.length < fetchLimit) break;
    if (progressed === 0 && (newlyStuck === 0 || fetchLimit >= SWEEP_PAGE_SIZE)) break;
  }

  return created;
}
