// SPDX-License-Identifier: AGPL-3.0-only
// Worker sweep for opt-in retainer cycle rollovers (Wave 29D Slice 2, #9792, Refs #9790):
// scans ludy_projects.retainer_cycles_due and generates billable cycle milestones via projects.retainer.rollover_cycle.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type { ProjectRetainerRolloverCycleResult } from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';

export const PROJECTS_RETAINER_SWEEP_MS = 15 * 60_000;
const SWEEP_PAGE_SIZE = 100;
const SWEEP_MAX_PAGES = 10;
const SYSTEM_ACTOR: Actor = { type: 'system', component: 'worker:projects-retainer' };

/**
 * Rolls over every due opt-in retainer project cycle across active orgs with the `projects` app enabled,
 * isolating per-org/per-project errors and logging only IDs/codes (never names or PII).
 */
export async function sweepProjectsRetainerCycles(deps: {
  runtime: Runtime;
  workerDb: Db;
  pageSize?: number;
}): Promise<number> {
  const pageSize = Math.max(1, Math.min(deps.pageSize ?? SWEEP_PAGE_SIZE, SWEEP_PAGE_SIZE));
  const seen = new Set<string>();
  let created = 0;

  for (let page = 0; page < SWEEP_MAX_PAGES; page += 1) {
    const { rows } = await sql<{
      org_id: string;
      project_id: string;
      retainer_next_cycle_on: string;
    }>`
      SELECT org_id, project_id, retainer_next_cycle_on::text AS retainer_next_cycle_on
        FROM ludy_projects.retainer_cycles_due(${pageSize}::int)`.execute(deps.workerDb);
    if (rows.length === 0) break;

    let progressed = 0;
    for (const row of rows) {
      const key = `${row.org_id}:${row.project_id}:${row.retainer_next_cycle_on}`;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'projects', { fresh: true }))) continue;
        const result = await deps.runtime.execute<ProjectRetainerRolloverCycleResult>(
          'projects.retainer.rollover_cycle',
          { projectId: row.project_id },
          { actor: SYSTEM_ACTOR, orgId: row.org_id },
        );
        if (result.created) {
          created += 1;
          progressed += 1;
        } else if (
          (result.reason === 'already_exists' || result.reason === 'overlaps_existing') &&
          result.nextCycleOn !== null &&
          result.nextCycleOn !== row.retainer_next_cycle_on
        ) {
          progressed += 1;
        }
      } catch (error) {
        if (error instanceof DomainError && error.code === 'MODULE_OFF') continue;
        console.warn(
          `[projects-retainer] project ${row.project_id.slice(0, 8)}`,
          error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
        );
      }
    }

    if (rows.length < pageSize || progressed === 0) break;
  }

  return created;
}
