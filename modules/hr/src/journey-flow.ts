// SPDX-License-Identifier: AGPL-3.0-only
// Read-only system command backing Ludy Flows scheduled trigger hr.journey.overdue (#14048).
// Uses worker-only SECURITY DEFINER ludy_hr.flow_overdue_journey_candidates_snapshot so
// SystemActor sweeps never bypass RLS carelessly and strictly enforce:
// - is_sensitive = false
// - erased_at IS NULL
// - undisclosed exit rows excluded (journey_kind = 'exit' AND ended_on IS NULL, #13735)
// - legal_entity_id scope and org_id / hr app active checks
// Returns strictly non-PII fields ONLY (zero title, description, employeeId, names, salary, CCCD, BHXH).
import { sql } from 'kysely';
import {
  vietnamToday,
  zHrFlowOverdueJourneyCandidate,
  zHrFlowOverdueJourneyCandidatesInput,
  type HrFlowOverdueJourneyCandidate,
  type HrJourneyOverdueBucket,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';

interface OverdueJourneySnapshotRow {
  journey_item_id: string;
  legal_entity_id: string;
  journey_kind: string;
  milestone: string;
  owner_role: string;
  due_on: Date | string;
  days_overdue: number;
}

export function journeyDaysOverdueBucket(daysOverdue: number): HrJourneyOverdueBucket {
  if (daysOverdue >= 14) return 'd14';
  if (daysOverdue >= 7) return 'd7';
  return 'd1';
}

function normalizeSqlDateIso(val: Date | string): string {
  return typeof val === 'string' ? val.slice(0, 10) : new Date(val).toISOString().slice(0, 10);
}

async function findFlowOverdueJourneyCandidates(
  ctx: QueryContext,
  input: unknown,
): Promise<HrFlowOverdueJourneyCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Only the system actor may read overdue journey flow candidates',
    );
  }
  const parsed = zHrFlowOverdueJourneyCandidatesInput.parse(input);
  const asOfDate = parsed.asOfDate ?? vietnamToday();
  const { rows } = await sql<OverdueJourneySnapshotRow>`
    SELECT
      journey_item_id,
      legal_entity_id,
      journey_kind,
      milestone,
      owner_role,
      due_on,
      days_overdue
    FROM ludy_hr.flow_overdue_journey_candidates_snapshot(
      ${asOfDate}::date,
      ${parsed.legalEntityId ?? null}::uuid,
      ${parsed.minDaysOverdue}::integer,
      ${parsed.journeyKind ?? null}::text,
      ${parsed.limit}::integer,
      ${parsed.journeyItemId ?? null}::uuid,
      ${parsed.excludeRunKeys && parsed.excludeRunKeys.length > 0 ? sql.val(parsed.excludeRunKeys) : null}::text[],
      ${parsed.afterDueOn ?? null}::date,
      ${parsed.afterItemId ?? null}::uuid
    )
  `.execute(ctx.trx);

  return rows.map((row) => {
    const daysOverdue = Math.max(1, Number(row.days_overdue));
    return zHrFlowOverdueJourneyCandidate.parse({
      journeyItemId: row.journey_item_id,
      legalEntityId: row.legal_entity_id,
      journeyKind: row.journey_kind,
      milestone: row.milestone,
      ownerRole: row.owner_role,
      dueOn: normalizeSqlDateIso(row.due_on),
      daysOverdue,
      bucket: journeyDaysOverdueBucket(daysOverdue),
    });
  });
}

export const flowOverdueJourneyCandidates = defineCommand({
  name: 'hr.flow.overdue_journey_candidates',
  input: zHrFlowOverdueJourneyCandidatesInput,
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: findFlowOverdueJourneyCandidates,
});

// Read-only system query counterpart to hr.flow.overdue_journey_candidates so scheduled sweeps
// never write nested R0 audit_event rows (#14101).
export const flowOverdueJourneyCandidatesQuery = defineQuery({
  name: 'hr.flow.overdue_journey_candidates_eval',
  input: zHrFlowOverdueJourneyCandidatesInput,
  access: 'system',
  handler: findFlowOverdueJourneyCandidates,
});

export const hrJourneyFlowCommands = [flowOverdueJourneyCandidates];
export const hrJourneyFlowQueries = [flowOverdueJourneyCandidatesQuery];
