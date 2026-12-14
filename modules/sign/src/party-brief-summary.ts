// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic read-only eSign summary for pre-meeting briefs (#6675):
// returns up to 3 active or recently completed envelopes and up to 3 confirmed non-superseded post-signature
// obligations/renewals matched to a party dedup group (via non-empty party/signer emails or bulk_send_recipient.crm_party_id).
// Enforces SIGN_WRITERS, user-only actor, org_app_on('sign'), hr_contract & meeting_minutes confidentiality
// (SQL filters + JS defense-in-depth), excludes unconfirmed proposal_json drafts, and emits zero PII.
import { sql } from 'kysely';
import {
  BRIEF_CONTRACTS_MAX,
  BRIEF_OBLIGATIONS_MAX,
  BRIEF_SIGN_OBLIGATION_ITEMS_MAX,
  vietnamToday,
  zBriefSignSummaryInput,
  zBriefSignSummaryOutput,
  type BriefSignContract,
  type BriefSignObligation,
  type BriefSignObligationItem,
  type BriefSignSummaryOutput,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { isValidCalendarDate, money, type DecimalValue } from '@ludy/l10n-vn';
import { applyEnvelopeVisibilityFilter, canAccessEnvelopeRow } from './hr-visibility.ts';
import { applyMeetingMinutesVisibilityFilter, canAccessMeetingMinutesEnvelopeRow } from './meeting-visibility.ts';
import { OBLIGATION_DUE_SOON_DAYS, RENEWAL_NOTICE_ALERT_WINDOW_DAYS, addDaysIso, dayEpochDays } from './obligations.ts';
import { SIGN_WRITERS, type SignQueryList } from './shared.ts';

const CANDIDATE_LIMIT = 24;
const CONTROL_WHITESPACE_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu;

function cleanLine(value: string, max: number): string {
  const one = value.replace(CONTROL_WHITESPACE_RE, ' ').trim();
  const points = Array.from(one);
  return points.length <= max ? one : points.slice(0, max).join('').trimEnd();
}

function isoOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return new Date(value).toISOString();
}

function dateOrNull(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(trimmed) && isValidCalendarDate(trimmed) ? trimmed : null;
}

function canonicalDecimal(value: DecimalValue): string {
  return value.isZero() ? '0' : value.toFixed();
}

function formatContractValue(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim();
  if (!text) return null;
  try {
    const dec = money(text);
    if (!dec.isFinite() || dec.isNegative()) return null;
    return canonicalDecimal(dec);
  } catch {
    return null;
  }
}

function parsePendingObligationItems(
  raw: unknown,
  todayEpoch: number,
): { pendingCount: number; overdueCount: number; pendingItems: BriefSignObligationItem[] } {
  let list: unknown = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw) as unknown;
    } catch {
      return { pendingCount: 0, overdueCount: 0, pendingItems: [] };
    }
  }
  if (!Array.isArray(list)) return { pendingCount: 0, overdueCount: 0, pendingItems: [] };

  const pending: Array<BriefSignObligationItem & { dueEpoch: number }> = [];
  let overdueCount = 0;

  for (const [idx, entry] of list.entries()) {
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const rawStatus = typeof obj.status === 'string' ? obj.status.trim() : 'pending';
    if (rawStatus !== 'pending') continue;
    const title = typeof obj.title === 'string' ? cleanLine(obj.title, 300) : '';
    if (!title) continue;
    const rawId = typeof obj.id === 'string' ? cleanLine(obj.id, 80) : '';
    const id = rawId || `item-${idx + 1}`;
    const rawDue = typeof obj.dueDate === 'string' ? obj.dueDate.trim() : null;
    const dueDate = rawDue && isValidCalendarDate(rawDue) ? rawDue : null;
    const dueEpoch = dueDate !== null ? dayEpochDays(dueDate) : Number.POSITIVE_INFINITY;
    const overdue = dueDate !== null && dueEpoch < todayEpoch;
    if (overdue) overdueCount += 1;
    pending.push({ id, title, dueDate, overdue, dueEpoch });
  }

  pending.sort(
    (a, b) =>
      (a.dueEpoch === b.dueEpoch ? 0 : a.dueEpoch < b.dueEpoch ? -1 : 1) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  return {
    pendingCount: pending.length,
    overdueCount,
    pendingItems: pending.slice(0, BRIEF_SIGN_OBLIGATION_ITEMS_MAX).map(({ id, title, dueDate, overdue }) => ({
      id,
      title,
      dueDate,
      overdue,
    })),
  };
}

function visiblePartyEnvelopesQuery(
  db: Pick<QueryContext['trx'], 'selectFrom'>,
  ctx: Pick<QueryContext, 'orgId' | 'actor' | 'role'>,
  keptId: string,
) {
  let q = db
    .selectFrom('ludy_sign.envelope')
    .where('org_id', '=', ctx.orgId)
    .where((eb) =>
      eb.or([
        sql<boolean>`EXISTS (
          SELECT 1
            FROM ludy_sign.signer s
            JOIN ludy_kernel.party p
              ON p.org_id = ${eb.ref('ludy_sign.envelope.org_id')}
             AND (p.id = ${keptId}::uuid OR p.duplicate_of = ${keptId}::uuid)
           WHERE s.org_id = ${eb.ref('ludy_sign.envelope.org_id')}
             AND s.envelope_id = ${eb.ref('ludy_sign.envelope.id')}
             AND s.email IS NOT NULL
             AND pg_catalog.btrim(s.email) <> ''
             AND p.email IS NOT NULL
             AND pg_catalog.btrim(p.email) <> ''
             AND pg_catalog.lower(pg_catalog.btrim(p.email)) = pg_catalog.lower(pg_catalog.btrim(s.email))
        )`,
        sql<boolean>`EXISTS (
          SELECT 1
            FROM ludy_sign.bulk_send_recipient bsr
            JOIN ludy_kernel.party p
              ON p.org_id = ${eb.ref('ludy_sign.envelope.org_id')}
             AND p.id = bsr.crm_party_id
           WHERE bsr.org_id = ${eb.ref('ludy_sign.envelope.org_id')}
             AND bsr.envelope_id = ${eb.ref('ludy_sign.envelope.id')}
             AND (p.id = ${keptId}::uuid OR p.duplicate_of = ${keptId}::uuid)
        )`,
      ]),
    );
  q = applyEnvelopeVisibilityFilter(q, ctx);
  q = applyMeetingMinutesVisibilityFilter(q, ctx);
  return q;
}

async function isEnvelopeVisibleDefenseInDepth(
  ctx: QueryContext,
  row: {
    source_kind: string;
    source_id: string | null;
    created_by: string;
    status: string;
    retained_org_visible: boolean | null;
    retained_reader_ids: readonly string[] | null;
  },
): Promise<boolean> {
  if (!canAccessEnvelopeRow(ctx, row)) return false;
  if (row.source_kind === 'meeting_minutes' && !(await canAccessMeetingMinutesEnvelopeRow(ctx, row))) {
    return false;
  }
  return true;
}

function obligationUrgency(
  expiryDate: string | null,
  renewalNoticeDays: number | null,
  pendingCount: number,
  overdueCount: number,
  nextPendingDueDate: string | null,
  todayEpoch: number,
): { renewalNoticeDate: string | null; rank: number; dayEpoch: number } {
  let renewalNoticeDate: string | null = null;
  let daysUntilNotice: number | null = null;
  let daysUntilExpiry: number | null = null;

  if (expiryDate !== null) {
    const noticeDays = renewalNoticeDays ?? 0;
    renewalNoticeDate = addDaysIso(expiryDate, -noticeDays);
    daysUntilNotice = dayEpochDays(renewalNoticeDate) - todayEpoch;
    daysUntilExpiry = dayEpochDays(expiryDate) - todayEpoch;
  }

  const earliestPendingEpoch =
    nextPendingDueDate !== null ? dayEpochDays(nextPendingDueDate) : Number.POSITIVE_INFINITY;

  let rank = 4;
  if (overdueCount > 0 || (daysUntilExpiry !== null && daysUntilExpiry >= 0 && daysUntilNotice !== null && daysUntilNotice <= 0)) {
    rank = 0;
  } else if (
    (daysUntilExpiry !== null && daysUntilExpiry >= 0 && daysUntilNotice !== null && daysUntilNotice <= RENEWAL_NOTICE_ALERT_WINDOW_DAYS) ||
    (Number.isFinite(earliestPendingEpoch) && earliestPendingEpoch - todayEpoch <= OBLIGATION_DUE_SOON_DAYS)
  ) {
    rank = 1;
  } else if (pendingCount > 0 || (daysUntilExpiry !== null && daysUntilExpiry >= 0)) {
    rank = 2;
  }

  const noticeEpoch = renewalNoticeDate !== null ? dayEpochDays(renewalNoticeDate) : Number.POSITIVE_INFINITY;
  return { renewalNoticeDate, rank, dayEpoch: Math.min(earliestPendingEpoch, noticeEpoch) };
}

const signPartyBriefSummaryQuery = defineQuery({
  name: 'sign.party.brief_summary',
  input: zBriefSignSummaryInput,
  access: SIGN_WRITERS,
  handler: async (ctx, input): Promise<BriefSignSummaryOutput> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Only authenticated workspace members can read party eSign summaries');
    }

    const { rows: appRows } = await sql<{ enabled: boolean }>`
      SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'sign') AS enabled
    `.execute(ctx.trx);
    if (!appRows[0]?.enabled) {
      return zBriefSignSummaryOutput.parse({ sign: null });
    }

    const { rows: partyRows } = await sql<{ kept: string }>`
      SELECT COALESCE(a.duplicate_of, a.id)::text AS kept
        FROM ludy_kernel.party a
       WHERE a.org_id = ${ctx.orgId}::uuid
         AND a.id = ${input.partyId}::uuid`.execute(ctx.trx);
    const keptId = partyRows[0]?.kept;
    if (!keptId) {
      return zBriefSignSummaryOutput.parse({ sign: null });
    }

    const now = new Date();
    const todayVn = vietnamToday(now);
    const todayEpoch = dayEpochDays(todayVn);

    const candidateContracts = await visiblePartyEnvelopesQuery(ctx.trx, ctx, keptId)
      .select([
        'id',
        'title',
        'status',
        'source_kind',
        'source_id',
        'created_by',
        'retained_org_visible',
        'retained_reader_ids',
        'expires_at',
        'completed_at',
      ])
      .where((eb) =>
        eb.or([
          eb.and([
            eb('status', 'in', ['sent', 'in_progress']),
            eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', now)]),
          ]),
          eb('status', '=', 'completed'),
        ]),
      )
      .orderBy(sql`CASE WHEN status IN ('sent', 'in_progress') THEN 0 ELSE 1 END`, 'asc')
      .orderBy(sql`CASE WHEN status IN ('sent', 'in_progress') THEN expires_at END ASC NULLS LAST`)
      .orderBy(sql`CASE WHEN status = 'completed' THEN completed_at END DESC NULLS LAST`)
      .orderBy('updated_at', 'desc')
      .orderBy('id', 'asc')
      .limit(CANDIDATE_LIMIT)
      .execute();

    const visibleContracts: typeof candidateContracts = [];
    for (const row of candidateContracts) {
      if (await isEnvelopeVisibleDefenseInDepth(ctx, row)) {
        visibleContracts.push(row);
        if (visibleContracts.length >= BRIEF_CONTRACTS_MAX) break;
      }
    }

    const contractCounts = new Map<string, { total: number; signed: number }>();
    if (visibleContracts.length > 0) {
      const signerRows = await ctx.trx
        .selectFrom('ludy_sign.signer')
        .select(['envelope_id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where(
          'envelope_id',
          'in',
          visibleContracts.map((c) => c.id),
        )
        .where('signer_role', '!=', 'cc')
        .execute();

      for (const s of signerRows) {
        let entry = contractCounts.get(s.envelope_id);
        if (!entry) {
          entry = { total: 0, signed: 0 };
          contractCounts.set(s.envelope_id, entry);
        }
        entry.total += 1;
        if (s.status === 'signed') entry.signed += 1;
      }
    }

    const contracts: BriefSignContract[] = visibleContracts.map((c) => {
      const counts = contractCounts.get(c.id);
      return {
        id: c.id,
        title: cleanLine(c.title, 300) || 'Untitled',
        status: c.status as 'sent' | 'in_progress' | 'completed',
        signedCount: counts?.signed ?? 0,
        signerCount: counts?.total ?? 0,
        expiresAt: isoOrNull(c.expires_at),
        completedAt: isoOrNull(c.completed_at),
      };
    });

    // Confirmed non-superseded obligations on completed envelopes only (never read o.proposal_json).
    const candidateObligations = await ctx.trx
      .with('visible_envelopes', (db) =>
        visiblePartyEnvelopesQuery(db, ctx, keptId)
          .select([
            'id',
            'org_id',
            'title',
            'status',
            'source_kind',
            'source_id',
            'created_by',
            'retained_org_visible',
            'retained_reader_ids',
          ])
          .where('status', '=', 'completed'),
      )
      .selectFrom('visible_envelopes as ve')
      .innerJoin('ludy_sign.envelope_obligation as o', (join) =>
        join.onRef('o.org_id', '=', 've.org_id').onRef('o.envelope_id', '=', 've.id'),
      )
      .select([
        've.id as envelope_id',
        've.title as title',
        've.status as status',
        've.source_kind as source_kind',
        've.source_id as source_id',
        've.created_by as created_by',
        've.retained_org_visible as retained_org_visible',
        've.retained_reader_ids as retained_reader_ids',
        'o.expiry_date as expiry_date',
        'o.renewal_notice_days as renewal_notice_days',
        'o.auto_renew as auto_renew',
        'o.contract_value as contract_value',
        'o.currency as currency',
        'o.obligations_json as obligations_json',
      ])
      .where('o.org_id', '=', ctx.orgId)
      .where('o.status', '=', 'confirmed')
      .where('o.superseded_by_envelope_id', 'is', null)
      .orderBy(
        sql`CASE
          WHEN o.obligations_json @> '[{"status":"pending"}]'::jsonb THEN 0
          WHEN o.expiry_date IS NOT NULL AND o.expiry_date >= ${todayVn}::date THEN 1
          ELSE 2
        END`,
        'asc',
      )
      .orderBy(sql`(o.expiry_date - COALESCE(o.renewal_notice_days, 0)) ASC NULLS LAST`)
      .orderBy('o.updated_at', 'desc')
      .orderBy('ve.id', 'asc')
      .limit(CANDIDATE_LIMIT)
      .execute();

    const rankedObligations: Array<{ rank: number; dayEpoch: number; item: BriefSignObligation }> = [];
    for (const row of candidateObligations) {
      if (!(await isEnvelopeVisibleDefenseInDepth(ctx, row))) continue;
      const expiryDate = dateOrNull(row.expiry_date);
      const { pendingCount, overdueCount, pendingItems } = parsePendingObligationItems(row.obligations_json, todayEpoch);
      const nextDueDate = pendingItems.find((p) => p.dueDate !== null)?.dueDate ?? null;
      const urgency = obligationUrgency(
        expiryDate,
        row.renewal_notice_days ?? null,
        pendingCount,
        overdueCount,
        nextDueDate,
        todayEpoch,
      );
      const rawCurrency = typeof row.currency === 'string' ? row.currency.trim().toUpperCase() : '';
      const currency = /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : 'VND';
      rankedObligations.push({
        rank: urgency.rank,
        dayEpoch: urgency.dayEpoch,
        item: {
          envelopeId: row.envelope_id,
          title: cleanLine(row.title, 300) || 'Untitled',
          expiryDate,
          renewalNoticeDate: urgency.renewalNoticeDate,
          autoRenew: Boolean(row.auto_renew),
          contractValue: formatContractValue(row.contract_value),
          currency,
          pendingCount,
          overdueCount,
          pendingItems,
        },
      });
    }

    rankedObligations.sort(
      (a, b) =>
        a.rank - b.rank ||
        (a.dayEpoch === b.dayEpoch ? 0 : a.dayEpoch < b.dayEpoch ? -1 : 1) ||
        (a.item.envelopeId < b.item.envelopeId ? -1 : a.item.envelopeId > b.item.envelopeId ? 1 : 0),
    );
    const obligations = rankedObligations.slice(0, BRIEF_OBLIGATIONS_MAX).map((r) => r.item);

    if (contracts.length === 0 && obligations.length === 0) {
      return zBriefSignSummaryOutput.parse({ sign: null });
    }

    return zBriefSignSummaryOutput.parse({
      sign: {
        partyId: input.partyId,
        contracts,
        obligations,
      },
    });
  },
});

export const signPartyBriefQueries: SignQueryList = [signPartyBriefSummaryQuery];
