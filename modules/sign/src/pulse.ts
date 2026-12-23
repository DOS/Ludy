// SPDX-License-Identifier: AGPL-3.0-only
// Signing conversion pulse & stuck >48h viewed-not-signed read queries (Slice 24, #7786).
// Bounded, read-only queries enforcing org_id, HR, and meeting-minutes visibility isolation.
// topStuckDeals and the Vy pipeline pulse brief strictly exclude hr_contract and meeting_minutes.
import { sql } from 'kysely';
import { z } from 'zod';
import { Decimal } from '@ludy/l10n-vn';
import type { MemberRole } from '@ludy/db';
import {
  buildDefaultSignPricingTableSelection,
  evaluateSignPricingTable,
  parseSignPricingTableComputed,
  zSignEnvelopePulseInput,
  zSignPricingTableConfig,
  type SignEnvelopePulseResult,
  type SignPulseStuckDeal,
  type SignPulseWindowDays,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { isSignAiStoppedOnTrx } from './ai.ts';
import { trimDepositDecimalString } from './deposit.ts';
import { applyEnvelopeVisibilityFilter } from './hr-visibility.ts';
import { applyMeetingMinutesVisibilityFilter } from './meeting-visibility.ts';
import { parseFieldOptions, type SignQueryList } from './shared.ts';

const READERS: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
type DecimalInstance = InstanceType<typeof Decimal>;

export const SIGN_STUCK_VIEWED_HOURS = 48;
export const SIGN_STUCK_VIEWED_MS = SIGN_STUCK_VIEWED_HOURS * 3_600_000;
const PULSE_METRICS_SCAN_LIMIT = 2000;
const PULSE_STUCK_CANDIDATE_LIMIT = 100;
const PULSE_TOP_STUCK_LIMIT = 10;

function assertUser(ctx: QueryContext): void {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Only authenticated workspace members can run this query');
  }
}

function normalizePositiveDecimal(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite() || dec.isNegative()) return null;
    return trimDepositDecimalString(dec.toFixed());
  } catch {
    return null;
  }
}

export function extractPricingTableDealValue(valueText: string | null, rawOptions: unknown): string | null {
  const computed = parseSignPricingTableComputed(valueText);
  if (computed) {
    return normalizePositiveDecimal(computed.grandTotal);
  }
  const parsedOptions = parseFieldOptions(rawOptions);
  const cfg = zSignPricingTableConfig.safeParse(parsedOptions);
  if (!cfg.success || cfg.data.packages.length === 0) {
    return null;
  }
  const fallbackSelection = buildDefaultSignPricingTableSelection(cfg.data, { fallbackToFirstPackage: true });
  if (!fallbackSelection) return null;
  const evaluated = evaluateSignPricingTable(cfg.data, fallbackSelection, Decimal);
  if (!evaluated.ok) return null;
  return normalizePositiveDecimal(evaluated.result.grandTotal);
}

export function computeTurnaroundMetrics(
  turnaroundHours: readonly DecimalInstance[],
): { medianTurnaroundHours: string | null; avgTurnaroundHours: string | null } {
  if (turnaroundHours.length === 0) {
    return { medianTurnaroundHours: null, avgTurnaroundHours: null };
  }
  const sorted = [...turnaroundHours].sort((a, b) => a.comparedTo(b));
  let sum = new Decimal(0);
  for (const h of sorted) {
    sum = sum.plus(h);
  }
  const avg = sum.div(sorted.length).toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
  const mid = Math.floor(sorted.length / 2);
  const medianDec =
    sorted.length % 2 === 1
      ? sorted[mid]!
      : sorted[mid - 1]!.plus(sorted[mid]!).div(2);
  const median = medianDec.toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
  return { medianTurnaroundHours: median, avgTurnaroundHours: avg };
}

export function computeConversionRatePct(sentCount: number, completedCount: number): string | null {
  if (sentCount <= 0) return null;
  return new Decimal(completedCount)
    .times(100)
    .div(sentCount)
    .toDecimalPlaces(1, Decimal.ROUND_HALF_UP)
    .toFixed(1);
}

export async function computeSignEnvelopePulse(
  ctx: QueryContext,
  windowDays: SignPulseWindowDays,
  now: Date = new Date(),
): Promise<SignEnvelopePulseResult> {
  const windowStart = new Date(now.getTime() - windowDays * 86_400_000);
  const stuckCutoff = new Date(now.getTime() - SIGN_STUCK_VIEWED_MS);

  let windowedQ = ctx.trx
    .selectFrom('ludy_sign.envelope')
    .select(['id', 'status', 'sent_at', 'completed_at'])
    .where('org_id', '=', ctx.orgId)
    .where('sent_at', 'is not', null)
    .where('sent_at', '>=', windowStart)
    .where('status', '!=', 'draft');
  windowedQ = applyEnvelopeVisibilityFilter(windowedQ, ctx);
  windowedQ = applyMeetingMinutesVisibilityFilter(windowedQ, ctx);

  let stuckCountQ = ctx.trx
    .selectFrom('ludy_sign.envelope')
    .where('org_id', '=', ctx.orgId)
    .where('status', 'in', ['sent', 'in_progress'])
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('ludy_sign.signer as st')
          .select(sql`1`.as('one'))
          .where('st.org_id', '=', ctx.orgId)
          .whereRef('st.envelope_id', '=', 'ludy_sign.envelope.id')
          .where('st.signer_role', '!=', 'cc')
          .where('st.status', '=', 'viewed')
          .where('st.viewed_at', 'is not', null)
          .where('st.viewed_at', '<=', stuckCutoff),
      ),
    );
  stuckCountQ = applyEnvelopeVisibilityFilter(stuckCountQ, ctx);
  stuckCountQ = applyMeetingMinutesVisibilityFilter(stuckCountQ, ctx);

  // Top stuck deals strictly exclude confidential hr_contract and meeting_minutes envelopes.
  const stuckCandidatesQ = ctx.trx
    .selectFrom('ludy_sign.envelope')
    .select(['id', 'title', 'status', 'source_kind', 'expires_at'])
    .where('org_id', '=', ctx.orgId)
    .where('status', 'in', ['sent', 'in_progress'])
    .where('source_kind', 'not in', ['hr_contract', 'meeting_minutes'])
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('ludy_sign.signer as st')
          .select(sql`1`.as('one'))
          .where('st.org_id', '=', ctx.orgId)
          .whereRef('st.envelope_id', '=', 'ludy_sign.envelope.id')
          .where('st.signer_role', '!=', 'cc')
          .where('st.status', '=', 'viewed')
          .where('st.viewed_at', 'is not', null)
          .where('st.viewed_at', '<=', stuckCutoff),
      ),
    )
    .orderBy('updated_at', 'asc')
    .orderBy('id', 'asc')
    .limit(PULSE_STUCK_CANDIDATE_LIMIT);

  const [windowedRows, stuckCountRow, stuckCandidates] = await Promise.all([
    windowedQ.orderBy('sent_at', 'desc').orderBy('id', 'desc').limit(PULSE_METRICS_SCAN_LIMIT).execute(),
    stuckCountQ.select(sql<string>`pg_catalog.count(*)::text`.as('cnt')).executeTakeFirst(),
    stuckCandidatesQ.execute(),
  ]);

  const sentCount = windowedRows.length;
  let completedCount = 0;
  const turnaroundHours: DecimalInstance[] = [];
  for (const row of windowedRows) {
    if (row.status === 'completed') {
      completedCount += 1;
      if (row.sent_at !== null && row.completed_at !== null) {
        const diffMs = new Date(row.completed_at).getTime() - new Date(row.sent_at).getTime();
        if (Number.isFinite(diffMs) && diffMs >= 0) {
          turnaroundHours.push(new Decimal(diffMs).div(3_600_000));
        }
      }
    }
  }

  const conversionRatePct = computeConversionRatePct(sentCount, completedCount);
  const { medianTurnaroundHours, avgTurnaroundHours } = computeTurnaroundMetrics(turnaroundHours);
  const stuckViewed48hCount = Number(stuckCountRow?.cnt ?? 0);

  if (stuckCandidates.length === 0) {
    return {
      windowDays,
      sentCount,
      completedCount,
      conversionRatePct,
      medianTurnaroundHours,
      avgTurnaroundHours,
      stuckViewed48hCount,
      topStuckDeals: [],
    };
  }

  const candidateIds = stuckCandidates.map((c) => c.id);
  const [stuckSigners, obligationRows, pricingFieldRows, depositRows] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['envelope_id', 'name', 'viewed_at'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', 'in', candidateIds)
      .where('signer_role', '!=', 'cc')
      .where('status', '=', 'viewed')
      .where('viewed_at', 'is not', null)
      .where('viewed_at', '<=', stuckCutoff)
      .orderBy('viewed_at', 'asc')
      .orderBy('id', 'asc')
      .execute(),
    ctx.trx
      .selectFrom('ludy_sign.envelope_obligation')
      .select(['envelope_id', 'contract_value', 'currency'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', 'in', candidateIds)
      .where('contract_value', 'is not', null)
      .execute(),
    ctx.trx
      .selectFrom('ludy_sign.field')
      .select(['envelope_id', 'value_text', 'options_json'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', 'in', candidateIds)
      .where('field_type', '=', 'pricing_table')
      .execute(),
    ctx.trx
      .selectFrom('ludy_sign.envelope_deposit')
      .select(['envelope_id', 'amount', 'currency'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', 'in', candidateIds)
      .execute(),
  ]);

  const oldestSignerByEnvelope = new Map<string, { name: string; viewedAt: Date }>();
  for (const s of stuckSigners) {
    if (!oldestSignerByEnvelope.has(s.envelope_id) && s.viewed_at !== null) {
      oldestSignerByEnvelope.set(s.envelope_id, {
        name: s.name,
        viewedAt: new Date(s.viewed_at),
      });
    }
  }

  const obligationByEnvelope = new Map<string, { value: string; currency: string }>();
  for (const ob of obligationRows) {
    const val = normalizePositiveDecimal(ob.contract_value);
    if (val !== null) {
      obligationByEnvelope.set(ob.envelope_id, { value: val, currency: ob.currency || 'VND' });
    }
  }

  const pricingByEnvelope = new Map<string, string>();
  for (const pf of pricingFieldRows) {
    const val = extractPricingTableDealValue(pf.value_text, pf.options_json);
    if (val !== null) {
      const existing = pricingByEnvelope.get(pf.envelope_id);
      if (!existing || new Decimal(val).greaterThan(new Decimal(existing))) {
        pricingByEnvelope.set(pf.envelope_id, val);
      }
    }
  }

  const depositByEnvelope = new Map<string, { value: string; currency: string }>();
  for (const dep of depositRows) {
    const val = normalizePositiveDecimal(dep.amount);
    if (val !== null) {
      depositByEnvelope.set(dep.envelope_id, { value: val, currency: dep.currency || 'VND' });
    }
  }

  const deals: SignPulseStuckDeal[] = [];
  for (const env of stuckCandidates) {
    const signer = oldestSignerByEnvelope.get(env.id);
    if (!signer) continue;

    const ob = obligationByEnvelope.get(env.id);
    const pricingVal = pricingByEnvelope.get(env.id);
    const dep = depositByEnvelope.get(env.id);

    let dealValue: string | null = null;
    let currency = 'VND';
    if (ob) {
      dealValue = ob.value;
      currency = ob.currency;
    } else if (pricingVal) {
      dealValue = pricingVal;
      currency = 'VND';
    } else if (dep) {
      dealValue = dep.value;
      currency = dep.currency;
    }

    const hoursSinceViewed = Math.max(
      SIGN_STUCK_VIEWED_HOURS,
      Math.floor((now.getTime() - signer.viewedAt.getTime()) / 3_600_000),
    );
    deals.push({
      envelopeId: env.id,
      title: env.title,
      status: env.status,
      sourceKind: env.source_kind,
      dealValue,
      currency,
      oldestViewedAt: signer.viewedAt.toISOString(),
      hoursSinceViewed,
      stuckSignerName: signer.name,
      expiresAt: env.expires_at === null ? null : new Date(env.expires_at).toISOString(),
    });
  }

  deals.sort((a, b) => {
    if (a.dealValue !== null && b.dealValue === null) return -1;
    if (a.dealValue === null && b.dealValue !== null) return 1;
    if (a.dealValue !== null && b.dealValue !== null) {
      const cmp = new Decimal(b.dealValue).comparedTo(new Decimal(a.dealValue));
      if (cmp !== 0) return cmp;
    }
    const timeCmp = a.oldestViewedAt.localeCompare(b.oldestViewedAt);
    if (timeCmp !== 0) return timeCmp;
    return a.envelopeId.localeCompare(b.envelopeId);
  });

  return {
    windowDays,
    sentCount,
    completedCount,
    conversionRatePct,
    medianTurnaroundHours,
    avgTurnaroundHours,
    stuckViewed48hCount,
    topStuckDeals: deals.slice(0, PULSE_TOP_STUCK_LIMIT),
  };
}

const envelopePulse = defineQuery({
  name: 'sign.envelope.pulse',
  input: zSignEnvelopePulseInput,
  access: READERS,
  handler: async (ctx, input): Promise<SignEnvelopePulseResult> => {
    assertUser(ctx);
    const windowDays: SignPulseWindowDays = input.windowDays ?? 30;
    return computeSignEnvelopePulse(ctx, windowDays);
  },
});

export interface SignPipelinePulseBriefSource {
  aiStopped: boolean;
  pulse: SignEnvelopePulseResult;
}

const signAiPipelinePulseBriefSource = defineQuery({
  name: 'sign.ai.pipeline_pulse_brief_source',
  input: z.strictObject({
    windowDays: z.union([z.literal(30), z.literal(90)]).optional(),
  }),
  access: READERS,
  handler: async (ctx, input): Promise<SignPipelinePulseBriefSource> => {
    assertUser(ctx);
    const windowDays: SignPulseWindowDays = input.windowDays ?? 30;
    const [aiStopped, pulse] = await Promise.all([
      isSignAiStoppedOnTrx(ctx.trx, ctx.orgId),
      computeSignEnvelopePulse(ctx, windowDays),
    ]);
    return { aiStopped, pulse };
  },
});

export const signPulseQueries: SignQueryList = [envelopePulse, signAiPipelinePulseBriefSource];
