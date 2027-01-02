// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only query for Ludy Flows Wave 50-3 (#14386):
// sign.flow.scheduled_send_missed_eval surfaces recent (30d) scheduled_send_failed
// events on still-draft unscheduled envelopes and overdue stuck scheduled_send_at
// drafts (> SIGN_SCHEDULE_GRACE_HOURS past due).
// - Strictly enforces source_kind IN ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST,
//   source_kind NOT IN ('hr_contract', 'meeting_minutes'), and
//   retained_org_visible IS DISTINCT FROM false in BOTH SQL and JS, even for owners/admins.
// - Enforces org_app_on(org_id, 'sign') and live DB clock (pg_catalog.now()).
// - Emits strictly aggregate counts and age buckets: zero envelope titles, signer emails,
//   envelope/user UUIDs, or raw error_code free text.
// - Zero nested R0 audit_event writes (#14104).
import { sql } from 'kysely';
import { z } from 'zod';
import {
  SIGN_FLOW_ALLOWED_SOURCE_KINDS,
  SIGN_FLOW_CONFIDENTIAL_SOURCE_KINDS,
  SIGN_SCHEDULE_GRACE_HOURS,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { assertAllowedFlowSourceKind } from './flow-draft.ts';
import type { SignQueryList } from './shared.ts';

const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const PERIOD_YM_RE = /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/;
// Guard payload_json.scheduledFor against PG special literals ('now', 'infinity', 'epoch')
// before validating calendar correctness with pg_catalog.pg_input_is_valid.
const ISO_TIMESTAMPTZ_RE_SQL =
  '^[0-9]{4}-[0-9]{2}-[0-9]{2}([T ][0-9]{2}:[0-9]{2}(:[0-9]{2}(\\.[0-9]+)?)?(Z|[+-][0-9]{2}(:?[0-9]{2})?)?)?$';
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const SCHEDULED_SEND_FAILED_WINDOW_DAYS = 30;

const CONFIDENTIAL_SOURCE_KIND_SET: ReadonlySet<string> = new Set(
  SIGN_FLOW_CONFIDENTIAL_SOURCE_KINDS,
);
export const ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST = [
  ...SIGN_FLOW_ALLOWED_SOURCE_KINDS,
  'external_archived',
] as const;
const ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS: ReadonlySet<string> = new Set(
  ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST,
);
// Retained_org_visible IS DISTINCT FROM false admits only true and NULL, so grouping by
// (source_kind, retained_org_visible) yields at most sourceKinds * 2 summary rows.
const AGG_GROUP_LIMIT = ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST.length * 2;

export const SCHEDULED_SEND_MISSED_BUCKET_KEYS = [
  'd7_plus',
  'h72_168',
  'h24_72',
  'failed_recent',
] as const;
export type ScheduledSendMissedBucketKey = (typeof SCHEDULED_SEND_MISSED_BUCKET_KEYS)[number];

export interface FlowScheduledSendMissedEntry {
  readonly asOfDate: string;
  readonly period: string;
  readonly bucket: ScheduledSendMissedBucketKey;
  readonly totalAffectedCount: number;
  readonly missedCount: number;
  readonly stuckOverdueCount: number;
  readonly missedFailedCount: number;
  readonly failedOtherCount: number;
  readonly oldestAgeHours: number;
  readonly lt24hCount: number;
  readonly h24_72Count: number;
  readonly d3_7Count: number;
  readonly d7PlusCount: number;
  readonly truncated: boolean;
  readonly needsReview: boolean;
  readonly runKey: string;
}

export interface FlowScheduledSendMissedCandidate {
  readonly hasData: boolean;
  readonly status: 'active';
  readonly asOfDate: string;
  readonly period: string;
  readonly bucket: ScheduledSendMissedBucketKey;
  readonly matchingBuckets: readonly ScheduledSendMissedBucketKey[];
  readonly matchingEntries: readonly FlowScheduledSendMissedEntry[];
  readonly totalAffectedCount: number;
  readonly missedCount: number;
  readonly stuckOverdueCount: number;
  readonly missedFailedCount: number;
  readonly failedOtherCount: number;
  readonly oldestAgeHours: number;
  readonly lt24hCount: number;
  readonly h24_72Count: number;
  readonly d3_7Count: number;
  readonly d7PlusCount: number;
  readonly truncated: boolean;
  readonly needsReview: boolean;
  readonly runKey: string;
}

interface StuckOverdueAggregateRow {
  source_kind: string;
  retained_org_visible: boolean | null;
  total_count: string;
  d7_plus_count: string;
  d3_7_count: string;
  h24_72_count: string;
  lt24h_count: string;
  oldest_age_hours: string;
}

interface FailedScheduledAggregateRow {
  source_kind: string;
  retained_org_visible: boolean | null;
  missed_failed_count: string;
  failed_other_count: string;
  d7_plus_count: string;
  d3_7_count: string;
  h24_72_count: string;
  lt24h_count: string;
  oldest_age_hours: string;
}

export function isScheduledSendConfidentialEnvelopeRow(row: {
  source_kind: string;
  retained_org_visible: boolean | null;
}): boolean {
  if (CONFIDENTIAL_SOURCE_KIND_SET.has(row.source_kind)) return true;
  if (row.retained_org_visible === false) return true;
  if (!ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS.has(row.source_kind)) return true;
  try {
    if (row.source_kind !== 'external_archived') {
      assertAllowedFlowSourceKind(row.source_kind);
    }
  } catch {
    return true;
  }
  return false;
}

function isValidUtcIsoDate(raw: string): boolean {
  if (!ISO_DATE_RE.test(raw)) return false;
  const [y, m, d] = raw.split('-').map(Number) as [number, number, number];
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return parsed.toISOString().slice(0, 10) === raw;
}

function parseUtcIsoDateStart(raw: string): Date {
  const [y, m, d] = raw.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0));
}

function parseSqlCount(raw: string | null | undefined): number {
  const n = Number.parseInt(String(raw ?? '0'), 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

export function classifyScheduledSendMissedBucket(
  totalAffectedCount: number,
  oldestAgeHours: number,
): ScheduledSendMissedBucketKey | null {
  if (totalAffectedCount <= 0) return null;
  if (oldestAgeHours >= 168) return 'd7_plus';
  if (oldestAgeHours >= 72) return 'h72_168';
  if (oldestAgeHours >= 24) return 'h24_72';
  return 'failed_recent';
}

// Compact org UUID + escalation bucket + YYYY-MM period run key (<= 54 chars,
// fitting sched:<flowId>:schedsend:<runKey> <= 108 <= 160 chars) with zero
// envelope IDs, titles, signer emails, or error free text.
// Same-bucket alerts dedup within a calendar month while escalations
// (failed_recent -> h24_72 -> h72_168 -> d7_plus) emit immediately.
export function compactScheduledSendMissedRunKey(
  orgId: string,
  bucket: ScheduledSendMissedBucketKey,
  periodKey: string,
): string {
  const compactOrg = orgId.replace(/-/g, '').toLowerCase();
  return `${compactOrg}:${bucket}:${periodKey}`;
}

const flowScheduledSendMissedInput = z.strictObject({
  period: z.string().regex(PERIOD_YM_RE, 'Invalid YYYY-MM period').optional(),
  asOfDate: z.string().refine(isValidUtcIsoDate, 'Invalid UTC ISO date').optional(),
  preferredBucket: z.enum(SCHEDULED_SEND_MISSED_BUCKET_KEYS).nullable().optional(),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
});

async function evaluateScheduledSendMissed(
  ctx: QueryContext,
  input: z.infer<typeof flowScheduledSendMissedInput>,
): Promise<FlowScheduledSendMissedCandidate | null> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Only system workers can evaluate missed scheduled sends',
    );
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
    SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'sign') AS enabled`.execute(ctx.trx);
  if (appRows[0]?.enabled !== true) {
    return null;
  }

  let now: Date;
  let asOfDate: string;
  if (input.asOfDate) {
    now = parseUtcIsoDateStart(input.asOfDate);
    asOfDate = input.asOfDate;
  } else {
    const { rows: nowRows } = await sql<{ now: Date | string }>`SELECT pg_catalog.now() AS now`.execute(ctx.trx);
    const rawNow = nowRows[0]?.now;
    now = rawNow instanceof Date ? rawNow : rawNow ? new Date(rawNow) : new Date();
    asOfDate = now.toISOString().slice(0, 10);
  }
  const period = input.period ?? asOfDate.slice(0, 7);
  const nowMs = now.getTime();
  const overdueCutoff = new Date(nowMs - SIGN_SCHEDULE_GRACE_HOURS * HOUR_MS);
  const failedWindowStart = new Date(nowMs - SCHEDULED_SEND_FAILED_WINDOW_DAYS * DAY_MS);

  // Aggregate bucket presence and counts in SQL before any row cap so a backlog of >500 older
  // d7_plus drafts or failures can never hide newer failed_recent or h24_72 rows (#14447).
  // Grouping by (source_kind, retained_org_visible) yields at most AGG_GROUP_LIMIT summary rows
  // while preserving JS defense-in-depth confidentiality checks.
  // Zero envelope IDs, titles, scheduled_by user IDs, created_by IDs, signer emails, or raw
  // error_code free text leave PostgreSQL.
  const { rows: stuckAggRows } = await sql<StuckOverdueAggregateRow>`
    SELECT
      sub.source_kind,
      sub.retained_org_visible,
      pg_catalog.count(*)::text AS total_count,
      pg_catalog.count(*) FILTER (WHERE sub.age_hours >= 168)::text AS d7_plus_count,
      pg_catalog.count(*) FILTER (WHERE sub.age_hours >= 72 AND sub.age_hours < 168)::text AS d3_7_count,
      pg_catalog.count(*) FILTER (WHERE sub.age_hours >= 24 AND sub.age_hours < 72)::text AS h24_72_count,
      pg_catalog.count(*) FILTER (WHERE sub.age_hours < 24)::text AS lt24h_count,
      COALESCE(pg_catalog.max(sub.age_hours), 0)::text AS oldest_age_hours
    FROM (
      SELECT
        e.source_kind,
        e.retained_org_visible,
        GREATEST(
          0,
          pg_catalog.floor(EXTRACT(EPOCH FROM (${now}::timestamptz - e.scheduled_send_at)) / 3600)
        )::bigint AS age_hours
      FROM ludy_sign.envelope e
      WHERE e.org_id = ${ctx.orgId}::uuid
        AND ludy_kernel.org_app_on(e.org_id, 'sign')
        AND e.status = 'draft'
        AND e.scheduled_send_at IS NOT NULL
        AND e.scheduled_send_at < ${overdueCutoff}::timestamptz
        AND e.source_kind = ANY(${sql.val([...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])}::text[])
        AND e.source_kind <> ALL(${sql.val([...SIGN_FLOW_CONFIDENTIAL_SOURCE_KINDS])}::text[])
        AND e.retained_org_visible IS DISTINCT FROM false
    ) sub
    GROUP BY sub.source_kind, sub.retained_org_visible
    LIMIT ${AGG_GROUP_LIMIT}`.execute(ctx.trx);

  // Reuse latestFailedScheduledBase pattern from vy-ops-dispatch.ts:
  // count recent (30d) scheduled_send_failed events on still-draft unscheduled envelopes
  // unless superseded by a later send_scheduled or send_schedule_cancelled event.
  const { rows: failedAggRows } = await sql<FailedScheduledAggregateRow>`
    WITH latest_failed AS (
      SELECT DISTINCT ON (se.envelope_id)
        e.source_kind,
        e.retained_org_visible,
        (se.payload_json ->> 'errorCode' = 'SIGN_SCHEDULE_MISSED') IS TRUE AS is_schedule_missed,
        se.occurred_at,
        se.payload_json ->> 'scheduledFor' AS scheduled_for
      FROM ludy_sign.signing_event se
      INNER JOIN ludy_sign.envelope e
        ON e.org_id = se.org_id AND e.id = se.envelope_id
      WHERE se.org_id = ${ctx.orgId}::uuid
        AND se.event_type = 'scheduled_send_failed'
        AND se.occurred_at >= ${failedWindowStart}::timestamptz
        AND ludy_kernel.org_app_on(e.org_id, 'sign')
        AND e.status = 'draft'
        AND e.scheduled_send_at IS NULL
        AND e.source_kind = ANY(${sql.val([...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])}::text[])
        AND e.source_kind <> ALL(${sql.val([...SIGN_FLOW_CONFIDENTIAL_SOURCE_KINDS])}::text[])
        AND e.retained_org_visible IS DISTINCT FROM false
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_sign.signing_event AS se_later
          WHERE se_later.org_id = se.org_id
            AND se_later.envelope_id = se.envelope_id
            AND se_later.event_type IN ('send_scheduled', 'send_schedule_cancelled')
            AND se_later.seq > se.seq
        )
      ORDER BY se.envelope_id ASC, se.seq DESC
    ),
    scored AS (
      SELECT
        lf.source_kind,
        lf.retained_org_visible,
        lf.is_schedule_missed,
        GREATEST(
          0,
          pg_catalog.floor(
            EXTRACT(
              EPOCH FROM (
                ${now}::timestamptz - CASE
                  WHEN lf.scheduled_for IS NOT NULL
                    AND pg_catalog.octet_length(lf.scheduled_for) <= 64
                    AND lf.scheduled_for ~ ${ISO_TIMESTAMPTZ_RE_SQL}
                    AND pg_catalog.pg_input_is_valid(lf.scheduled_for, 'timestamptz')
                  THEN lf.scheduled_for::timestamptz
                  ELSE lf.occurred_at
                END
              )
            ) / 3600
          )
        )::bigint AS age_hours
      FROM latest_failed lf
    )
    SELECT
      s.source_kind,
      s.retained_org_visible,
      pg_catalog.count(*) FILTER (WHERE s.is_schedule_missed)::text AS missed_failed_count,
      pg_catalog.count(*) FILTER (WHERE NOT s.is_schedule_missed)::text AS failed_other_count,
      pg_catalog.count(*) FILTER (WHERE s.age_hours >= 168)::text AS d7_plus_count,
      pg_catalog.count(*) FILTER (WHERE s.age_hours >= 72 AND s.age_hours < 168)::text AS d3_7_count,
      pg_catalog.count(*) FILTER (WHERE s.age_hours >= 24 AND s.age_hours < 72)::text AS h24_72_count,
      pg_catalog.count(*) FILTER (WHERE s.age_hours < 24)::text AS lt24h_count,
      COALESCE(pg_catalog.max(s.age_hours), 0)::text AS oldest_age_hours
    FROM scored s
    GROUP BY s.source_kind, s.retained_org_visible
    LIMIT ${AGG_GROUP_LIMIT}`.execute(ctx.trx);

  const truncated = false;

  let stuckOverdueCount = 0;
  let missedFailedCount = 0;
  let failedOtherCount = 0;
  let oldestAgeHours = 0;
  let lt24hCount = 0;
  let h24_72Count = 0;
  let d3_7Count = 0;
  let d7PlusCount = 0;

  for (const row of stuckAggRows) {
    if (isScheduledSendConfidentialEnvelopeRow(row)) continue;
    const rowOldest = parseSqlCount(row.oldest_age_hours);
    if (rowOldest > oldestAgeHours) oldestAgeHours = rowOldest;
    stuckOverdueCount += parseSqlCount(row.total_count);
    lt24hCount += parseSqlCount(row.lt24h_count);
    h24_72Count += parseSqlCount(row.h24_72_count);
    d3_7Count += parseSqlCount(row.d3_7_count);
    d7PlusCount += parseSqlCount(row.d7_plus_count);
  }

  for (const row of failedAggRows) {
    if (isScheduledSendConfidentialEnvelopeRow(row)) continue;
    const rowOldest = parseSqlCount(row.oldest_age_hours);
    if (rowOldest > oldestAgeHours) oldestAgeHours = rowOldest;
    missedFailedCount += parseSqlCount(row.missed_failed_count);
    failedOtherCount += parseSqlCount(row.failed_other_count);
    lt24hCount += parseSqlCount(row.lt24h_count);
    h24_72Count += parseSqlCount(row.h24_72_count);
    d3_7Count += parseSqlCount(row.d3_7_count);
    d7PlusCount += parseSqlCount(row.d7_plus_count);
  }

  const missedCount = stuckOverdueCount + missedFailedCount;
  const totalAffectedCount = missedCount + failedOtherCount;
  if (totalAffectedCount <= 0) {
    return null;
  }

  const bucketCounts: Readonly<Record<ScheduledSendMissedBucketKey, number>> = {
    d7_plus: d7PlusCount,
    h72_168: d3_7Count,
    h24_72: h24_72Count,
    failed_recent: lt24hCount,
  };
  const allActiveBuckets = SCHEDULED_SEND_MISSED_BUCKET_KEYS.filter(
    (candidateBucket) => bucketCounts[candidateBucket] > 0,
  );
  if (allActiveBuckets.length === 0) {
    return null;
  }

  const buildEntry = (bucket: ScheduledSendMissedBucketKey): FlowScheduledSendMissedEntry => ({
    asOfDate,
    period,
    bucket,
    totalAffectedCount,
    missedCount,
    stuckOverdueCount,
    missedFailedCount,
    failedOtherCount,
    oldestAgeHours,
    lt24hCount,
    h24_72Count,
    d3_7Count,
    d7PlusCount,
    truncated,
    needsReview: true,
    runKey: compactScheduledSendMissedRunKey(ctx.orgId, bucket, period),
  });

  const excluded = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));
  if (input.preferredBucket != null) {
    if (!allActiveBuckets.includes(input.preferredBucket)) {
      return null;
    }
    const preferredEntry = buildEntry(input.preferredBucket);
    if (excluded.has(preferredEntry.runKey.toLowerCase())) {
      return null;
    }
    return {
      hasData: true,
      status: 'active',
      asOfDate,
      period,
      bucket: preferredEntry.bucket,
      matchingBuckets: [preferredEntry.bucket],
      matchingEntries: [preferredEntry],
      totalAffectedCount: preferredEntry.totalAffectedCount,
      missedCount: preferredEntry.missedCount,
      stuckOverdueCount: preferredEntry.stuckOverdueCount,
      missedFailedCount: preferredEntry.missedFailedCount,
      failedOtherCount: preferredEntry.failedOtherCount,
      oldestAgeHours: preferredEntry.oldestAgeHours,
      lt24hCount: preferredEntry.lt24hCount,
      h24_72Count: preferredEntry.h24_72Count,
      d3_7Count: preferredEntry.d3_7Count,
      d7PlusCount: preferredEntry.d7PlusCount,
      truncated: preferredEntry.truncated,
      needsReview: true,
      runKey: preferredEntry.runKey,
    };
  }

  // Return all active, non-excluded buckets in priority order so an older unresolved
  // d7_plus failure never hides newer failures or starves flows filtered on lower buckets.
  const nonExcludedBuckets = allActiveBuckets.filter(
    (candidateBucket) =>
      !excluded.has(
        compactScheduledSendMissedRunKey(ctx.orgId, candidateBucket, period).toLowerCase(),
      ),
  );
  if (nonExcludedBuckets.length === 0) {
    return null;
  }

  const matchingEntries = nonExcludedBuckets.map((candidateBucket) => buildEntry(candidateBucket));
  const primary = matchingEntries[0]!;

  return {
    hasData: true,
    status: 'active',
    asOfDate,
    period,
    bucket: primary.bucket,
    matchingBuckets: nonExcludedBuckets,
    matchingEntries,
    totalAffectedCount: primary.totalAffectedCount,
    missedCount: primary.missedCount,
    stuckOverdueCount: primary.stuckOverdueCount,
    missedFailedCount: primary.missedFailedCount,
    failedOtherCount: primary.failedOtherCount,
    oldestAgeHours: primary.oldestAgeHours,
    lt24hCount: primary.lt24hCount,
    h24_72Count: primary.h24_72Count,
    d3_7Count: primary.d3_7Count,
    d7PlusCount: primary.d7PlusCount,
    truncated: primary.truncated,
    needsReview: true,
    runKey: primary.runKey,
  };
}

// Read-only system query so scheduled sweeps and dispatch hydration never write nested
// R0 audit_event rows (#14104).
export const signFlowScheduledSendMissedQuery = defineQuery({
  name: 'sign.flow.scheduled_send_missed_eval',
  input: flowScheduledSendMissedInput,
  access: 'system',
  handler: evaluateScheduledSendMissed,
});

export const signScheduledSendFlowQueries: SignQueryList = [signFlowScheduledSendMissedQuery];
