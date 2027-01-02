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
import { isScheduleMissed } from './scheduled-send.ts';
import type { SignQueryList } from './shared.ts';

const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const PERIOD_YM_RE = /^(20[0-9]{2}|2100)-(0[1-9]|1[0-2])$/;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const SCHEDULED_SEND_FAILED_WINDOW_DAYS = 30;
const SCHEDULED_SEND_SCAN_LIMIT = 500;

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

export const SCHEDULED_SEND_MISSED_BUCKET_KEYS = [
  'd7_plus',
  'h72_168',
  'h24_72',
  'failed_recent',
] as const;
export type ScheduledSendMissedBucketKey = (typeof SCHEDULED_SEND_MISSED_BUCKET_KEYS)[number];

export interface FlowScheduledSendMissedCandidate {
  readonly hasData: boolean;
  readonly status: 'active';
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

function ageHoursSince(raw: Date | string | null | undefined, nowMs: number): number {
  if (raw === null || raw === undefined) return 0;
  const ms = new Date(raw).getTime();
  if (!Number.isFinite(ms) || ms >= nowMs) return 0;
  return Math.floor((nowMs - ms) / HOUR_MS);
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

  // Zero envelope IDs, titles, scheduled_by user IDs, created_by IDs, or signer emails are selected.
  // Confidential source kinds (hr_contract, meeting_minutes) and retained_org_visible = false
  // are strictly excluded in SQL and JS even for owners/admins.
  const scheduledSendRows = await ctx.trx
    .selectFrom('ludy_sign.envelope as e')
    .select(['e.scheduled_send_at', 'e.source_kind', 'e.retained_org_visible'])
    .where('e.org_id', '=', ctx.orgId)
    .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
    .where('e.status', '=', 'draft')
    .where('e.scheduled_send_at', 'is not', null)
    .where('e.scheduled_send_at', '<', overdueCutoff)
    .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
    .where('e.source_kind', 'not in', [...SIGN_FLOW_CONFIDENTIAL_SOURCE_KINDS])
    .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
    .orderBy('e.scheduled_send_at', 'asc')
    .limit(SCHEDULED_SEND_SCAN_LIMIT + 1)
    .execute();

  // Reuse latestFailedScheduledBase pattern from vy-ops-dispatch.ts:
  // count recent (30d) scheduled_send_failed events on still-draft unscheduled envelopes
  // unless superseded by a later send_scheduled or send_schedule_cancelled event.
  const latestFailedScheduledBase = () =>
    ctx.trx
      .selectFrom('ludy_sign.signing_event as se')
      .innerJoin('ludy_sign.envelope as e', (join) =>
        join.onRef('e.org_id', '=', 'se.org_id').onRef('e.id', '=', 'se.envelope_id'),
      )
      .distinctOn('se.envelope_id')
      .select([
        'e.source_kind',
        'e.retained_org_visible',
        'se.occurred_at',
        sql<string | null>`se.payload_json ->> 'errorCode'`.as('error_code'),
        sql<string | null>`se.payload_json ->> 'scheduledFor'`.as('scheduled_for'),
      ])
      .where('se.org_id', '=', ctx.orgId)
      .where('se.event_type', '=', 'scheduled_send_failed')
      .where('se.occurred_at', '>=', failedWindowStart)
      .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
      .where('e.status', '=', 'draft')
      .where('e.scheduled_send_at', 'is', null)
      .where('e.source_kind', 'in', [...ALLOWED_NON_CONFIDENTIAL_SOURCE_KINDS_LIST])
      .where('e.source_kind', 'not in', [...SIGN_FLOW_CONFIDENTIAL_SOURCE_KINDS])
      .where(sql<boolean>`e.retained_org_visible IS DISTINCT FROM false`)
      .where(
        sql<boolean>`NOT EXISTS (
          SELECT 1
          FROM ludy_sign.signing_event AS se_later
          WHERE se_later.org_id = se.org_id
            AND se_later.envelope_id = se.envelope_id
            AND se_later.event_type IN ('send_scheduled', 'send_schedule_cancelled')
            AND se_later.seq > se.seq
        )`,
      )
      .orderBy('se.envelope_id', 'asc')
      .orderBy('se.seq', 'desc');

  const scheduledFailedRows = await ctx.trx
    .with('latest_failed', latestFailedScheduledBase)
    .selectFrom('latest_failed')
    .selectAll()
    .orderBy('occurred_at', 'asc')
    .limit(SCHEDULED_SEND_SCAN_LIMIT + 1)
    .execute();

  const truncated =
    scheduledSendRows.length > SCHEDULED_SEND_SCAN_LIMIT ||
    scheduledFailedRows.length > SCHEDULED_SEND_SCAN_LIMIT;

  let stuckOverdueCount = 0;
  let missedFailedCount = 0;
  let failedOtherCount = 0;
  let oldestAgeHours = 0;
  let lt24hCount = 0;
  let h24_72Count = 0;
  let d3_7Count = 0;
  let d7PlusCount = 0;

  const recordAge = (ageHours: number) => {
    if (ageHours > oldestAgeHours) {
      oldestAgeHours = ageHours;
    }
    if (ageHours >= 168) d7PlusCount += 1;
    else if (ageHours >= 72) d3_7Count += 1;
    else if (ageHours >= 24) h24_72Count += 1;
    else lt24hCount += 1;
  };

  for (const row of scheduledSendRows.slice(0, SCHEDULED_SEND_SCAN_LIMIT)) {
    if (isScheduledSendConfidentialEnvelopeRow(row) || row.scheduled_send_at === null) continue;
    const scheduledAt = new Date(row.scheduled_send_at);
    if (Number.isNaN(scheduledAt.getTime())) continue;
    if (!isScheduleMissed(scheduledAt, now)) continue;
    stuckOverdueCount += 1;
    recordAge(ageHoursSince(scheduledAt, nowMs));
  }

  for (const row of scheduledFailedRows.slice(0, SCHEDULED_SEND_SCAN_LIMIT)) {
    if (isScheduledSendConfidentialEnvelopeRow(row)) continue;
    // Never forward raw error_code strings; only compare against SIGN_SCHEDULE_MISSED.
    if (row.error_code === 'SIGN_SCHEDULE_MISSED') {
      missedFailedCount += 1;
    } else {
      failedOtherCount += 1;
    }
    const parsedFor = row.scheduled_for ? new Date(row.scheduled_for) : null;
    const refDate = parsedFor && !Number.isNaN(parsedFor.getTime()) ? parsedFor : row.occurred_at;
    recordAge(ageHoursSince(refDate, nowMs));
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
  const excluded = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));
  let bucket: ScheduledSendMissedBucketKey | null = null;
  let runKey = '';
  if (input.preferredBucket != null) {
    if (bucketCounts[input.preferredBucket] <= 0) {
      return null;
    }
    const candidateKey = compactScheduledSendMissedRunKey(ctx.orgId, input.preferredBucket, period);
    if (excluded.has(candidateKey.toLowerCase())) {
      return null;
    }
    bucket = input.preferredBucket;
    runKey = candidateKey;
  } else {
    // Pick the most severe non-empty bucket whose monthly run key has not fired yet,
    // so an older unresolved d7_plus failure never hides newer failures in the same month.
    for (const candidateBucket of SCHEDULED_SEND_MISSED_BUCKET_KEYS) {
      if (bucketCounts[candidateBucket] <= 0) continue;
      const candidateKey = compactScheduledSendMissedRunKey(ctx.orgId, candidateBucket, period);
      if (excluded.has(candidateKey.toLowerCase())) continue;
      bucket = candidateBucket;
      runKey = candidateKey;
      break;
    }
  }
  if (!bucket) {
    return null;
  }

  return {
    hasData: true,
    status: 'active',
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
    runKey,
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
