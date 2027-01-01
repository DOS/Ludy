// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 13 Package AV / Slice 62 (#8144): Completion rate & turnaround analytics by staff and template.
// Bounded, read-only query enforcing org_id, HR contract, and meeting-minutes visibility isolation.
// Uses decimal.js (via pulse.ts helpers) for exact percentage and turnaround hour arithmetic.
import { sql } from 'kysely';
import { Decimal } from '@ludy/l10n-vn';
import type { MemberRole, SignSourceKind } from '@ludy/db';
import {
  SIGN_FLOW_CONFIDENTIAL_SOURCE_KINDS,
  zSignAnalyticsSummaryInput,
  type SignAnalyticsMetrics,
  type SignAnalyticsStaffRow,
  type SignAnalyticsSummaryResult,
  type SignAnalyticsTemplateRow,
  type SignAnalyticsWindowDays,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { resolveMemberDisplayMap } from './approval.ts';
import { parseEventPayload } from './events.ts';
import { applyEnvelopeVisibilityFilter } from './hr-visibility.ts';
import { applyMeetingMinutesVisibilityFilter } from './meeting-visibility.ts';
import { computeConversionRatePct, computeTurnaroundMetrics } from './pulse.ts';
import type { SignQueryList } from './shared.ts';

const READERS: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ANALYTICS_SCAN_LIMIT = 2000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONFIDENTIAL_SOURCE_KIND_SET: ReadonlySet<string> = new Set(
  SIGN_FLOW_CONFIDENTIAL_SOURCE_KINDS,
);

export interface SignAnalyticsComputeOptions {
  readonly excludeConfidential?: boolean;
  readonly allowedSourceKinds?: readonly SignSourceKind[];
  readonly skipBreakdowns?: boolean;
}

type DecimalInstance = InstanceType<typeof Decimal>;

interface MetricsAccumulator {
  sentCount: number;
  completedCount: number;
  inProgressCount: number;
  declinedCount: number;
  expiredCount: number;
  turnaroundHours: DecimalInstance[];
}

function createAccumulator(): MetricsAccumulator {
  return {
    sentCount: 0,
    completedCount: 0,
    inProgressCount: 0,
    declinedCount: 0,
    expiredCount: 0,
    turnaroundHours: [],
  };
}

function addEnvelopeToAccumulator(
  acc: MetricsAccumulator,
  status: string,
  sentAt: Date | string | null,
  completedAt: Date | string | null,
): void {
  acc.sentCount += 1;
  if (status === 'completed') {
    acc.completedCount += 1;
    if (sentAt !== null && completedAt !== null) {
      const diffMs = new Date(completedAt).getTime() - new Date(sentAt).getTime();
      if (Number.isFinite(diffMs) && diffMs >= 0) {
        acc.turnaroundHours.push(new Decimal(diffMs).div(3_600_000));
      }
    }
  } else if (status === 'sent' || status === 'in_progress') {
    acc.inProgressCount += 1;
  } else if (status === 'declined') {
    acc.declinedCount += 1;
  } else if (status === 'expired') {
    acc.expiredCount += 1;
  }
}

function finalizeMetrics(acc: MetricsAccumulator): SignAnalyticsMetrics {
  const completionRatePct = computeConversionRatePct(acc.sentCount, acc.completedCount);
  const { avgTurnaroundHours, medianTurnaroundHours } = computeTurnaroundMetrics(
    acc.turnaroundHours,
  );
  return {
    sentCount: acc.sentCount,
    completedCount: acc.completedCount,
    inProgressCount: acc.inProgressCount,
    declinedCount: acc.declinedCount,
    expiredCount: acc.expiredCount,
    completionRatePct,
    avgTurnaroundHours,
    medianTurnaroundHours,
  };
}

function assertUser(ctx: QueryContext): void {
  if (ctx.actor.type !== 'user') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Only authenticated workspace members can run this query',
    );
  }
}

function extractTemplateIdFromEventPayload(raw: unknown): string | null {
  const payload = parseEventPayload(raw);
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return null;
  }
  const candidate = (payload as Record<string, unknown>)['templateId'];
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  return UUID_RE.test(trimmed) ? trimmed : null;
}

export async function computeSignAnalyticsSummary(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'actor' | 'role'>,
  windowDays: SignAnalyticsWindowDays,
  now: Date = new Date(),
  options: SignAnalyticsComputeOptions = {},
): Promise<SignAnalyticsSummaryResult> {
  const windowStart = new Date(now.getTime() - windowDays * 86_400_000);
  const excludeConfidential = options.excludeConfidential === true;
  const skipBreakdowns = options.skipBreakdowns === true;
  const hasExplicitAllowlist = options.allowedSourceKinds !== undefined;
  const allowedSourceKinds: SignSourceKind[] | null = hasExplicitAllowlist
    ? options.allowedSourceKinds!.filter((kind) => !CONFIDENTIAL_SOURCE_KIND_SET.has(kind))
    : null;
  if (excludeConfidential && hasExplicitAllowlist && allowedSourceKinds!.length === 0) {
    return {
      windowDays,
      truncated: false,
      scannedCount: 0,
      overall: finalizeMetrics(createAccumulator()),
      byStaff: [],
      byTemplate: [],
    };
  }
  const allowedSourceKindSet = allowedSourceKinds ? new Set<string>(allowedSourceKinds) : null;

  let q = ctx.trx
    .selectFrom('ludy_sign.envelope')
    .select([
      'id',
      'status',
      'created_by',
      'sent_at',
      'completed_at',
      'bulk_send_id',
      'source_kind',
      'retained_org_visible',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('sent_at', 'is not', null)
    .where('sent_at', '>=', windowStart)
    .where('status', '!=', 'draft');

  if (excludeConfidential) {
    q = q
      .where(sql<boolean>`ludy_kernel.org_app_on(org_id, 'sign')`)
      .where(sql<boolean>`retained_org_visible IS DISTINCT FROM false`);
    if (allowedSourceKinds) {
      q = q.where('source_kind', 'in', allowedSourceKinds);
    } else {
      q = q.where('source_kind', 'not in', [...SIGN_FLOW_CONFIDENTIAL_SOURCE_KINDS]);
    }
  } else {
    q = applyEnvelopeVisibilityFilter(q, ctx);
    q = applyMeetingMinutesVisibilityFilter(q, ctx);
  }

  const rawRows = await q
    .orderBy('sent_at', 'desc')
    .orderBy('id', 'desc')
    .limit(ANALYTICS_SCAN_LIMIT + 1)
    .execute();

  const truncated = rawRows.length > ANALYTICS_SCAN_LIMIT;
  const boundedRows = truncated ? rawRows.slice(0, ANALYTICS_SCAN_LIMIT) : rawRows;
  const rows = excludeConfidential
    ? boundedRows.filter((row) => {
        if (CONFIDENTIAL_SOURCE_KIND_SET.has(row.source_kind)) return false;
        if (row.retained_org_visible === false) return false;
        if (allowedSourceKindSet && !allowedSourceKindSet.has(row.source_kind)) return false;
        return true;
      })
    : boundedRows;

  if (rows.length === 0) {
    return {
      windowDays,
      truncated,
      scannedCount: 0,
      overall: finalizeMetrics(createAccumulator()),
      byStaff: [],
      byTemplate: [],
    };
  }

  if (skipBreakdowns) {
    const overallAcc = createAccumulator();
    for (const row of rows) {
      addEnvelopeToAccumulator(overallAcc, row.status, row.sent_at, row.completed_at);
    }
    return {
      windowDays,
      truncated,
      scannedCount: rows.length,
      overall: finalizeMetrics(overallAcc),
      byStaff: [],
      byTemplate: [],
    };
  }

  const envelopeIds = rows.map((r) => r.id);
  const creatorIds = Array.from(new Set(rows.map((r) => r.created_by)));
  const bulkSendIds = Array.from(
    new Set(
      rows
        .map((r) => r.bulk_send_id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0),
    ),
  );

  // Template attribution (zero migrations):
  // - ludy_sign.signing_event ('envelope_created' -> payload_json.templateId) covers template sends,
  //   direct-link envelopes (public_append_event writes templateId + directLinkId), and bulk sends.
  // - ludy_sign.bulk_send.template_id serves as a fallback for bulk-send envelopes.
  const [memberDisplayMap, genesisEvents, bulkSendRows] = await Promise.all([
    resolveMemberDisplayMap(ctx.trx, creatorIds),
    ctx.trx
      .selectFrom('ludy_sign.signing_event')
      .select(['envelope_id', 'payload_json'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', 'in', envelopeIds)
      .where('event_type', '=', 'envelope_created')
      .orderBy('seq', 'asc')
      .execute(),
    bulkSendIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_sign.bulk_send')
          .select(['id', 'template_id'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', bulkSendIds)
          .execute()
      : Promise.resolve([]),
  ]);

  const templateIdByEnvelope = new Map<string, string>();
  for (const ev of genesisEvents) {
    if (templateIdByEnvelope.has(ev.envelope_id)) continue;
    const tplId = extractTemplateIdFromEventPayload(ev.payload_json);
    if (tplId !== null) {
      templateIdByEnvelope.set(ev.envelope_id, tplId);
    }
  }

  const templateIdByBulkSend = new Map<string, string>();
  for (const bs of bulkSendRows) {
    templateIdByBulkSend.set(bs.id, bs.template_id);
  }

  const resolvedTemplateIds = new Set<string>();
  const envelopeTemplateId = new Map<string, string | null>();
  for (const row of rows) {
    let tplId = templateIdByEnvelope.get(row.id) ?? null;
    if (tplId === null && row.bulk_send_id !== null) {
      tplId = templateIdByBulkSend.get(row.bulk_send_id) ?? null;
    }
    envelopeTemplateId.set(row.id, tplId);
    if (tplId !== null) {
      resolvedTemplateIds.add(tplId);
    }
  }

  const templateTitleById = new Map<string, string>();
  if (resolvedTemplateIds.size > 0) {
    const templateRows = await ctx.trx
      .selectFrom('ludy_sign.template')
      .select(['id', 'title'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', Array.from(resolvedTemplateIds))
      .execute();
    for (const tpl of templateRows) {
      templateTitleById.set(tpl.id, tpl.title);
    }
  }

  const overallAcc = createAccumulator();
  const staffAccMap = new Map<string, MetricsAccumulator>();
  const templateAccMap = new Map<string, MetricsAccumulator>();
  const STANDALONE_KEY = '__standalone__';

  for (const row of rows) {
    addEnvelopeToAccumulator(overallAcc, row.status, row.sent_at, row.completed_at);

    let staffAcc = staffAccMap.get(row.created_by);
    if (!staffAcc) {
      staffAcc = createAccumulator();
      staffAccMap.set(row.created_by, staffAcc);
    }
    addEnvelopeToAccumulator(staffAcc, row.status, row.sent_at, row.completed_at);

    const tplId = envelopeTemplateId.get(row.id) ?? null;
    const tplKey = tplId ?? STANDALONE_KEY;
    let tplAcc = templateAccMap.get(tplKey);
    if (!tplAcc) {
      tplAcc = createAccumulator();
      templateAccMap.set(tplKey, tplAcc);
    }
    addEnvelopeToAccumulator(tplAcc, row.status, row.sent_at, row.completed_at);
  }

  const byStaff: SignAnalyticsStaffRow[] = Array.from(staffAccMap.entries())
    .map(([userId, acc]) => ({
      userId,
      displayName: memberDisplayMap.get(userId) ?? userId,
      ...finalizeMetrics(acc),
    }))
    .sort(
      (a, b) =>
        b.sentCount - a.sentCount ||
        b.completedCount - a.completedCount ||
        a.displayName.localeCompare(b.displayName) ||
        a.userId.localeCompare(b.userId),
    );

  const byTemplate: SignAnalyticsTemplateRow[] = Array.from(templateAccMap.entries())
    .map(([key, acc]) => {
      if (key === STANDALONE_KEY) {
        return {
          templateId: null,
          kind: 'standalone' as const,
          templateTitle: null,
          ...finalizeMetrics(acc),
        };
      }
      return {
        templateId: key,
        kind: 'template' as const,
        templateTitle: templateTitleById.get(key) ?? null,
        ...finalizeMetrics(acc),
      };
    })
    .sort(
      (a, b) =>
        b.sentCount - a.sentCount ||
        b.completedCount - a.completedCount ||
        (a.templateTitle ?? '').localeCompare(b.templateTitle ?? '') ||
        (a.templateId ?? '').localeCompare(b.templateId ?? ''),
    );

  return {
    windowDays,
    truncated,
    scannedCount: rows.length,
    overall: finalizeMetrics(overallAcc),
    byStaff,
    byTemplate,
  };
}

const signAnalyticsSummary = defineQuery({
  name: 'sign.analytics.summary',
  input: zSignAnalyticsSummaryInput,
  access: READERS,
  handler: async (ctx, input): Promise<SignAnalyticsSummaryResult> => {
    assertUser(ctx);
    const windowDays: SignAnalyticsWindowDays = input.windowDays ?? 30;
    return computeSignAnalyticsSummary(ctx, windowDays);
  },
});

export const signAnalyticsQueries: SignQueryList = [signAnalyticsSummary];
