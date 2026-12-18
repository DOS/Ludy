// SPDX-License-Identifier: AGPL-3.0-only
// Wake-driven Dy pre-meeting brief drafts (#9751, docs/plan/crm.md §10.4):
// - Proactively stages verified pre-meeting briefs ahead of upcoming confirmed customer bookings and
//   org-visible CRM-linked meetings (15m..24h lead window), strictly outside DB transactions, idempotently,
//   and zero-cost-gated (skips already-briefed, cancelled, out-of-window, or PDPL-erased-party targets).
// - Works 100% deterministically with AI off (`origin: 'fallback'`, `tainted: false`) and enriches with
//   metered Dy words (`origin: 'ai'`, `tainted: true`) when AI is enabled and within budget.
// - Enforces meeting visibility boundaries (`org` vs `attendees`-only via caller RLS) and PDPL erasure guards.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  PRE_MEETING_BRIEF_BOOKING_LEAD_HOURS,
  PRE_MEETING_BRIEF_DEALS_MAX,
  PRE_MEETING_BRIEF_LEAD_HOURS,
  PRE_MEETING_BRIEF_LIST_MAX,
  PRE_MEETING_BRIEF_MIN_MINUTES,
  PRE_MEETING_BRIEF_ORIGINS,
  PRE_MEETING_BRIEF_POINTS_MAX,
  PRE_MEETING_BRIEF_TARGET_KINDS,
  QUIET_CUSTOMER_DAYS_MAX,
  QUIET_CUSTOMER_DAYS_MIN,
  vietnamDayOf,
  zId,
  zPreMeetingBriefDecideInput,
  zPreMeetingBriefDecideOutput,
  zPreMeetingBriefFacts,
  zPreMeetingBriefItem,
  zPreMeetingBriefListInput,
  zPreMeetingBriefListOutput,
  zonedDate,
  type DealNextStepReason,
  type PreMeetingBriefDecideOutput,
  type PreMeetingBriefFacts,
  type PreMeetingBriefItem,
  type PreMeetingBriefListOutput,
  type PreMeetingBriefOrigin,
  type PreMeetingBriefTargetKind,
  type PreMeetingBriefUpcomingMeeting,
  type PreMeetingBriefVisibleOutput,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { timeOf } from './meeting-brief.ts';
import { quietCustomerDays } from './quiet-customers.ts';

const ALL_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ZONE = 'Asia/Ho_Chi_Minh';
const DAY_MS = 86_400_000;
const EXPIRED_SENTINEL = '[đã hết hạn]';
const ERASED_SENTINEL = '[đã xóa]';

export const PRE_MEETING_BRIEF_PER_ORG = 20;

export interface PreMeetingBriefDueTarget {
  targetKind: PreMeetingBriefTargetKind;
  targetId: string;
  targetStartsAt: string;
  partyId: string;
  dealId: string | null;
}

export interface PreMeetingBriefAiInput {
  meeting: {
    title: string;
    startsOn: string;
    startsTime: string;
    timeZone: string;
    guestName: string | null;
  };
  deal: {
    title: string;
    stage: string;
    status: 'open' | 'won' | 'lost';
    amount: string | null;
    expectedClose: string | null;
    contactName: string;
  };
  nextSteps: Array<{ reason: DealNextStepReason; sinceOn: string }>;
  quote: {
    label: string;
    total: string;
    status: 'sent' | 'accepted' | 'declined' | 'superseded';
    validUntil: string;
    expired: boolean;
    sentOn: string | null;
  } | null;
}

export interface PreMeetingBriefSource {
  targetKind: PreMeetingBriefTargetKind;
  targetId: string;
  targetStartsAt: string;
  partyId: string;
  partyName: string;
  dealId: string | null;
  quietDays: number | null;
  quietThresholdDays: number;
  facts: PreMeetingBriefFacts;
  meetingBriefInput: PreMeetingBriefAiInput | null;
  // Reused AI words from booking_prep when sweepBookingPrep already prepared this exact booking start time (zero double LLM call).
  existingAiWords: { summary: string; points: string[] } | null;
  // True when booking_prep already attempted/decided for this start time so sweepPreMeetingBriefs must not call the model again.
  skipAi: boolean;
}

const cut = (value: string, max: number): string => {
  const clean = value.replace(/\s+/gu, ' ').trim();
  const chars = Array.from(clean);
  return chars.length <= max ? clean : `${chars.slice(0, Math.max(1, max - 1)).join('')}…`;
};

const isoOf = (value: Date | string): string => (value instanceof Date ? value : new Date(value)).toISOString();

function userOf(actor: QueryContext['actor'] | CommandContext['actor']): string {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  }
  return actor.userId;
}

const STEP_REASON_VI: Record<DealNextStepReason, string> = {
  no_activity: 'cơ hội lâu chưa cập nhật',
  past_close: 'đã quá ngày dự kiến chốt',
  quote_unanswered: 'báo giá chưa có phản hồi',
  quote_expiring: 'báo giá sắp hết hiệu lực',
};

// Deterministic Vietnamese pre-meeting brief fallback (zero LLM calls, works 100% with AI off).
export function buildFallbackPreMeetingBrief(source: PreMeetingBriefSource): {
  summary: string;
  points: string[];
} {
  const { facts, partyName } = source;
  const firstDeal = facts.deals[0];
  const summaryParts: string[] = [];
  if (firstDeal) {
    summaryParts.push(
      `Chuẩn bị gặp ${partyName} về cơ hội "${firstDeal.title}" (giai đoạn ${firstDeal.stage}${firstDeal.amount ? `, giá trị ${firstDeal.amount} VND` : ''}).`,
    );
  } else {
    summaryParts.push(`Chuẩn bị gặp khách hàng ${partyName} với lịch sử chăm sóc và hoạt động gần đây.`);
  }
  if (facts.quietCustomerAlert) {
    summaryParts.push(
      `Lưu ý: khách hàng đã im lặng ${facts.quietCustomerAlert.daysQuiet} ngày (ngưỡng ${facts.quietCustomerAlert.thresholdDays} ngày).`,
    );
  } else if (facts.openNextStepsCount > 0) {
    summaryParts.push(`Hiện có ${facts.openNextStepsCount} việc cần theo dõi đang mở.`);
  }

  const points: string[] = [];
  if (facts.quietCustomerAlert) {
    points.push(
      cut(
        `Rủi ro khách im lặng: đã ${facts.quietCustomerAlert.daysQuiet} ngày chưa có tương tác mới (vượt ngưỡng ${facts.quietCustomerAlert.thresholdDays} ngày), nên hỏi thăm lại nhu cầu hiện tại.`,
        300,
      ),
    );
  }
  if (firstDeal) {
    const closePart = firstDeal.expectedClose ? `, dự kiến chốt ${firstDeal.expectedClose}` : '';
    points.push(
      cut(
        `Rà soát tiến độ cơ hội "${firstDeal.title}" ở giai đoạn ${firstDeal.stage}${closePart} và thống nhất bước tiếp theo.`,
        300,
      ),
    );
  }
  if (facts.latestQuote) {
    const q = facts.latestQuote;
    const quoteState = q.expired ? 'đã hết hạn' : q.status === 'sent' ? 'đã gửi, chờ phản hồi' : q.status;
    points.push(
      cut(
        `Xác nhận báo giá ${q.label} (${q.total} VND, ${quoteState}, hiệu lực đến ${q.validUntil}).`,
        300,
      ),
    );
  }
  if (facts.openNextStepsCount > 0 && points.length < 3) {
    const reasons = [...new Set(facts.nextStepReasons)].map((r) => STEP_REASON_VI[r]).join(', ');
    points.push(
      cut(
        `Xử lý ${facts.openNextStepsCount} việc tiếp theo đang mở${reasons ? ` (${reasons})` : ''}.`,
        300,
      ),
    );
  }
  if (facts.recentActivity.count > 0 && points.length < 2) {
    points.push(
      cut(
        `Ghi nhận ${facts.recentActivity.count} hoạt động gần đây${facts.recentActivity.lastOn ? ` (gần nhất ${facts.recentActivity.lastOn})` : ''}; đối chiếu các cam kết trước đó.`,
        300,
      ),
    );
  }
  if (points.length === 0) {
    points.push(`Xác nhận mục tiêu cuộc họp và các đầu việc tiếp theo với ${partyName}.`);
  }

  return {
    summary: cut(summaryParts.join(' '), 600),
    points: points.slice(0, PRE_MEETING_BRIEF_POINTS_MAX),
  };
}

async function isBookingPrepEnabled(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<boolean> {
  const row = await ctx.trx
    .selectFrom('ludy_crm.deal_setting')
    .select('booking_prep_on')
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  return Boolean(row?.booking_prep_on);
}

// ---- System worker queries & commands ---------------------------------------------------------------------

export const preMeetingBriefDueQuery = defineQuery({
  name: 'crm.pre_meeting_brief.due',
  input: z.strictObject({
    now: z.iso.datetime({ offset: true }).optional(),
  }),
  access: 'system',
  handler: async (ctx, input): Promise<PreMeetingBriefDueTarget[]> => {
    // Respect org opt-in (ludy_crm.deal_setting.booking_prep_on, off by default per #6512): zero unsolicited AI spend or snapshot storage.
    if (!(await isBookingPrepEnabled(ctx))) return [];

    const nowMs = input.now ? Date.parse(input.now) : Date.now();
    const from = new Date(nowMs + PRE_MEETING_BRIEF_MIN_MINUTES * 60_000);
    const bookingTo = new Date(nowMs + PRE_MEETING_BRIEF_BOOKING_LEAD_HOURS * 3_600_000);
    const to = new Date(nowMs + PRE_MEETING_BRIEF_LEAD_HOURS * 3_600_000);

    // 1. Confirmed upcoming customer bookings with a verified, non-erased contact not yet briefed for this start time.
    const bookingRows = await sql<{
      id: string;
      starts_at: Date | string;
      party_id: string;
      deal_id: string | null;
    }>`
      SELECT b.id, b.starts_at, b.party_id, b.deal_id
      FROM ludy_crm.booking b
      JOIN ludy_kernel.party p
        ON p.org_id = b.org_id
       AND p.id = b.party_id
       AND p.erased_at IS NULL
      WHERE b.org_id = ${ctx.orgId}::uuid
        AND b.status = 'confirmed'
        AND b.party_id IS NOT NULL
        AND b.party_unverified = false
        AND b.starts_at > ${from}::timestamptz
        AND b.starts_at <= ${bookingTo}::timestamptz
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_crm.pre_meeting_brief pb
          WHERE pb.org_id = b.org_id
            AND pb.target_kind = 'booking'
            AND pb.target_id = b.id
            AND pb.target_starts_at = b.starts_at
        )
      ORDER BY b.starts_at ASC, b.id ASC
      LIMIT ${PRE_MEETING_BRIEF_PER_ORG}::int`.execute(ctx.trx);

    const targets: PreMeetingBriefDueTarget[] = bookingRows.rows.map((r) => ({
      targetKind: 'booking',
      targetId: r.id,
      targetStartsAt: isoOf(r.starts_at),
      partyId: r.party_id,
      dealId: r.deal_id,
    }));

    // 2. Upcoming org-visible CRM-linked meetings (via module-boundary query; private attendees-only meetings are never returned).
    if (targets.length < PRE_MEETING_BRIEF_PER_ORG && ctx.installed('meetings')) {
      let upcomingMeetings: PreMeetingBriefUpcomingMeeting[] = [];
      try {
        const res = await ctx.query<PreMeetingBriefUpcomingMeeting[]>('meetings.pre_meeting_brief.upcoming', {
          from: from.toISOString(),
          to: to.toISOString(),
          limit: 100,
        });
        if (res.status === 'ok') upcomingMeetings = res.value;
      } catch (error) {
        if (!(error instanceof DomainError && (error.code === 'APP_DISABLED' || error.code === 'NOT_FOUND'))) {
          throw error;
        }
      }

      if (upcomingMeetings.length > 0) {
        const dealIds = [...new Set(upcomingMeetings.map((m) => m.dealId).filter((id): id is string => id !== null))];
        const dealPartyMap = new Map<string, string>();
        if (dealIds.length > 0) {
          const dealRows = await sql<{ id: string; party_id: string }>`
            SELECT d.id, d.party_id
            FROM ludy_crm.deal d
            WHERE d.org_id = ${ctx.orgId}::uuid
              AND d.id = ANY(${dealIds}::uuid[])`.execute(ctx.trx);
          for (const d of dealRows.rows) dealPartyMap.set(d.id, d.party_id);
        }

        const resolvedMeetings = upcomingMeetings
          .map((m) => {
            const partyId = m.partyId ?? (m.dealId ? (dealPartyMap.get(m.dealId) ?? null) : null);
            return partyId ? { ...m, partyId } : null;
          })
          .filter((m): m is PreMeetingBriefUpcomingMeeting & { partyId: string } => m !== null);

        if (resolvedMeetings.length > 0) {
          const candidatePartyIds = [...new Set(resolvedMeetings.map((m) => m.partyId))];
          const liveParties = new Set(
            (
              await sql<{ id: string }>`
                SELECT p.id
                FROM ludy_kernel.party p
                WHERE p.org_id = ${ctx.orgId}::uuid
                  AND p.id = ANY(${candidatePartyIds}::uuid[])
                  AND p.erased_at IS NULL`.execute(ctx.trx)
            ).rows.map((r) => r.id),
          );

          const candidateMeetingIds = [...new Set(resolvedMeetings.map((m) => m.meetingId))];
          const existingBriefs = new Set(
            (
              await sql<{ target_id: string; target_starts_at: Date | string }>`
                SELECT pb.target_id, pb.target_starts_at
                FROM ludy_crm.pre_meeting_brief pb
                WHERE pb.org_id = ${ctx.orgId}::uuid
                  AND pb.target_kind = 'meeting'
                  AND pb.target_id = ANY(${candidateMeetingIds}::uuid[])`.execute(ctx.trx)
            ).rows.map((r) => `${r.target_id}:${isoOf(r.target_starts_at)}`),
          );

          for (const m of resolvedMeetings) {
            if (targets.length >= PRE_MEETING_BRIEF_PER_ORG) break;
            if (!liveParties.has(m.partyId)) continue;
            if (existingBriefs.has(`${m.meetingId}:${m.startsAt}`)) continue;
            targets.push({
              targetKind: 'meeting',
              targetId: m.meetingId,
              targetStartsAt: m.startsAt,
              partyId: m.partyId,
              dealId: m.dealId,
            });
          }
        }
      }
    }

    return targets
      .sort((a, b) => Date.parse(a.targetStartsAt) - Date.parse(b.targetStartsAt) || a.targetId.localeCompare(b.targetId))
      .slice(0, PRE_MEETING_BRIEF_PER_ORG);
  },
});

export const preMeetingBriefSourceQuery = defineQuery({
  name: 'crm.pre_meeting_brief.source',
  input: z.strictObject({
    targetKind: z.enum(PRE_MEETING_BRIEF_TARGET_KINDS),
    targetId: zId,
    targetStartsAt: z.iso.datetime({ offset: true }),
    partyId: zId,
    dealId: zId.nullable(),
    now: z.iso.datetime({ offset: true }).optional(),
  }),
  access: 'system',
  handler: async (ctx, input): Promise<PreMeetingBriefSource | null> => {
    if (!(await isBookingPrepEnabled(ctx))) return null;
    const nowMs = input.now ? Date.parse(input.now) : Date.now();
    const startsAtMs = Date.parse(input.targetStartsAt);
    if (!Number.isFinite(startsAtMs) || startsAtMs <= nowMs) return null;

    // Idempotency / zero-cost gate: skip immediately if already staged for this start time.
    const existing = await sql<{ id: string }>`
      SELECT id
      FROM ludy_crm.pre_meeting_brief
      WHERE org_id = ${ctx.orgId}::uuid
        AND target_kind = ${input.targetKind}
        AND target_id = ${input.targetId}::uuid
        AND target_starts_at = ${input.targetStartsAt}::timestamptz
      LIMIT 1`.execute(ctx.trx);
    if (existing.rows.length > 0) return null;

    let meetingTitle = 'Cuộc họp khách hàng';
    let timeZone = ZONE;
    let guestName: string | null = null;
    let verifiedPartyId = input.partyId;
    let verifiedDealId = input.dealId;
    let existingAiWords: { summary: string; points: string[] } | null = null;
    let skipAi = false;

    if (input.targetKind === 'booking') {
      const booking = await ctx.trx
        .selectFrom('ludy_crm.booking as b')
        .innerJoin('ludy_crm.event_type as e', (j) => j.onRef('e.org_id', '=', 'b.org_id').onRef('e.id', '=', 'b.event_type_id'))
        .select([
          'b.id',
          'b.starts_at',
          'b.status',
          'b.party_id',
          'b.party_unverified',
          'b.deal_id',
          'b.time_zone',
          'b.visitor_name',
          'b.prep_starts_at',
          'b.prep_state',
          'b.prep_summary',
          'b.prep_points',
          'e.title',
        ])
        .where('b.org_id', '=', ctx.orgId)
        .where('b.id', '=', input.targetId)
        .executeTakeFirst();
      if (!booking || booking.status !== 'confirmed' || booking.party_id === null || booking.party_unverified) return null;
      if (new Date(booking.starts_at).getTime() !== startsAtMs) return null;
      verifiedPartyId = booking.party_id;
      verifiedDealId = booking.deal_id ?? verifiedDealId;
      meetingTitle = booking.title;
      timeZone = booking.time_zone || ZONE;
      guestName = booking.visitor_name;
      // Avoid double metered LLM calls when sweepBookingPrep (#6512) already ran for this exact booking start time.
      if (booking.prep_starts_at && new Date(booking.prep_starts_at).getTime() === startsAtMs) {
        skipAi = true;
        if (booking.prep_state === 'ai' && booking.prep_summary && Array.isArray(booking.prep_points)) {
          const validPoints = booking.prep_points.filter(
            (p): p is string => typeof p === 'string' && p.length >= 1 && p.length <= 300,
          );
          if (booking.prep_summary.length >= 1 && booking.prep_summary.length <= 600 && validPoints.length >= 1 && validPoints.length <= 3) {
            existingAiWords = { summary: booking.prep_summary, points: validPoints };
          }
        }
      }
    } else if (ctx.installed('meetings')) {
      // Re-verify meeting is still upcoming & org-visible (never private/ended).
      let matches: PreMeetingBriefUpcomingMeeting[] = [];
      try {
        const res = await ctx.query<PreMeetingBriefUpcomingMeeting[]>('meetings.pre_meeting_brief.upcoming', {
          from: new Date(startsAtMs - 60_000).toISOString(),
          to: new Date(startsAtMs + 60_000).toISOString(),
          limit: 100,
        });
        if (res.status !== 'ok') return null;
        matches = res.value;
      } catch {
        return null;
      }
      const hit = matches.find((m) => m.meetingId === input.targetId && Date.parse(m.startsAt) === startsAtMs);
      if (!hit) return null;
      if (hit.dealId) verifiedDealId = hit.dealId;
    } else {
      return null;
    }

    // Resolve canonical non-erased party (strict PDPL erased_at IS NULL guard).
    const partyRes = await sql<{ id: string; name: string }>`
      SELECT kp.id, kp.name
      FROM ludy_kernel.party p
      JOIN ludy_kernel.party kp
        ON kp.org_id = p.org_id
       AND kp.id = COALESCE(p.duplicate_of, p.id)
       AND kp.duplicate_of IS NULL
       AND kp.erased_at IS NULL
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.id = ${verifiedPartyId}::uuid
        AND p.erased_at IS NULL
      LIMIT 1`.execute(ctx.trx);
    const party = partyRes.rows[0];
    if (!party) return null;

    // Gather party cluster (canonical + non-erased duplicates) for accurate history & quiet-customer calculation.
    const clusterRows = await sql<{ id: string }>`
      SELECT p.id
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.erased_at IS NULL
        AND (p.id = ${party.id}::uuid OR p.duplicate_of = ${party.id}::uuid)`.execute(ctx.trx);
    const partyIds = clusterRows.rows.map((r) => r.id);

    const openDealsRes = await sql<{
      id: string;
      title: string;
      amount: string;
      expected_close: string | null;
      stage: string;
      kind: 'open' | 'won' | 'lost';
    }>`
      SELECT d.id, d.title, d.amount::text AS amount, d.expected_close::text AS expected_close, s.name AS stage, s.kind
      FROM ludy_crm.deal d
      JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.party_id = ANY(${partyIds}::uuid[])
        AND d.closed_at IS NULL
      ORDER BY CASE WHEN d.id = ${verifiedDealId}::uuid THEN 0 ELSE 1 END, d.updated_at DESC, d.id ASC
      LIMIT ${PRE_MEETING_BRIEF_DEALS_MAX}::int`.execute(ctx.trx);

    const totalOpenDealsRes = await sql<{ n: number }>`
      SELECT count(*)::int AS n
      FROM ludy_crm.deal d
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.party_id = ANY(${partyIds}::uuid[])
        AND d.closed_at IS NULL`.execute(ctx.trx);
    const openDealsCount = totalOpenDealsRes.rows[0]?.n ?? 0;

    const dealFacts = openDealsRes.rows.map((r) => {
      const amt = money(r.amount);
      return {
        id: r.id,
        title: cut(r.title, 200),
        stage: cut(r.stage, 80),
        amount: amt.greaterThan(0) ? amt.toFixed() : null,
        expectedClose: r.expected_close,
      };
    });

    const primaryDealRow = openDealsRes.rows[0] ?? null;
    const openDealIds = openDealsRes.rows.map((r) => r.id);

    const nextStepsRows =
      openDealIds.length > 0
        ? (
            await sql<{ reason: DealNextStepReason; since_on: string }>`
              SELECT n.reason, n.since_on::text AS since_on
              FROM ludy_crm.deal_next_step n
              WHERE n.org_id = ${ctx.orgId}::uuid
                AND n.deal_id = ANY(${openDealIds}::uuid[])
                AND n.status = 'open'
                AND (n.snoozed_until IS NULL OR n.snoozed_until <= ${new Date(nowMs)}::timestamptz)
              ORDER BY n.since_on ASC, n.id ASC
              LIMIT 5`.execute(ctx.trx)
          ).rows
        : [];

    const quoteRes = await sql<{
      id: string;
      deal_id: string;
      number: string;
      revision: number;
      total: string;
      status: 'sent' | 'accepted' | 'declined' | 'superseded';
      valid_until: string;
      expired: boolean;
      sent_on: string | null;
    }>`
      SELECT q.id, q.deal_id, q.number, q.revision, q.total::text AS total, q.status,
             q.valid_until::text AS valid_until,
             (q.status = 'sent' AND q.valid_until < (${new Date(nowMs)}::timestamptz AT TIME ZONE 'Asia/Ho_Chi_Minh')::date) AS expired,
             ((coalesce(q.sent_at, q.created_at)) AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS sent_on
      FROM ludy_crm.quote q
      JOIN ludy_crm.deal d ON d.org_id = q.org_id AND d.id = q.deal_id AND d.closed_at IS NULL
      WHERE q.org_id = ${ctx.orgId}::uuid
        AND q.party_id = ANY(${partyIds}::uuid[])
        AND q.number IS NOT NULL
        AND q.status IN ('sent', 'accepted', 'declined')
      ORDER BY coalesce(q.sent_at, q.created_at) DESC, q.id DESC
      LIMIT 1`.execute(ctx.trx);
    const latestQuoteRow = quoteRes.rows[0] ?? null;

    // Recent activity counts and dates only (zero prose/PII).
    const activityRes = await sql<{ n: number; last_at: Date | string | null }>`
      SELECT count(*)::int AS n, max(a.occurred_at) AS last_at
      FROM ludy_kernel.activity a
      WHERE a.org_id = ${ctx.orgId}::uuid
        AND (
          (a.record_type = 'kernel.party' AND a.record_id = ANY(${partyIds}::uuid[]))
          OR (${verifiedDealId}::uuid IS NOT NULL AND a.record_type = 'crm.deal' AND a.record_id = ${verifiedDealId}::uuid)
        )`.execute(ctx.trx);
    const activityCount = activityRes.rows[0]?.n ?? 0;
    const activityLastAt = activityRes.rows[0]?.last_at ?? null;

    // Compute quiet-customer alert driven directly by the org's configurable quiet_customer_days (7..90, default 60).
    const { quietCustomerDays: quietThresholdDays } = await quietCustomerDays(ctx);
    const recencyRes = await sql<{ last_contact_at: Date | string | null }>`
      SELECT GREATEST(
        (SELECT max(COALESCE(c.last_message_at, c.last_inbound_at, c.opened_at))
           FROM ludy_kernel.conversation c
          WHERE c.org_id = ${ctx.orgId}::uuid
            AND c.party_id = ANY(${partyIds}::uuid[])),
        (SELECT max(d.closed_at)
           FROM ludy_crm.deal d
           JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
          WHERE d.org_id = ${ctx.orgId}::uuid
            AND d.party_id = ANY(${partyIds}::uuid[])
            AND s.kind = 'won'
            AND d.closed_at IS NOT NULL),
        (SELECT max(a.occurred_at)
           FROM ludy_kernel.activity a
          WHERE a.org_id = ${ctx.orgId}::uuid
            AND a.record_type = 'kernel.party'
            AND a.record_id = ANY(${partyIds}::uuid[]))
      ) AS last_contact_at`.execute(ctx.trx);
    const lastContactRaw = recencyRes.rows[0]?.last_contact_at ?? null;
    let quietDays: number | null = null;
    if (lastContactRaw !== null) {
      const lastMs = (lastContactRaw instanceof Date ? lastContactRaw : new Date(lastContactRaw)).getTime();
      const elapsedDays = Math.floor((nowMs - lastMs) / DAY_MS);
      if (elapsedDays >= quietThresholdDays) {
        quietDays = elapsedDays;
      }
    }

    // Zero-cost gate: skip contacts with no CRM context at all (no open deal, no activity, no quiet-customer alert).
    if (openDealsCount === 0 && activityCount === 0 && quietDays === null && !verifiedDealId) {
      return null;
    }

    const facts: PreMeetingBriefFacts = zPreMeetingBriefFacts.parse({
      openDealsCount,
      deals: dealFacts,
      openNextStepsCount: nextStepsRows.length,
      nextStepReasons: nextStepsRows.map((r) => r.reason),
      latestQuote: latestQuoteRow
        ? {
            id: latestQuoteRow.id,
            dealId: latestQuoteRow.deal_id,
            label: latestQuoteRow.revision > 1 ? `${latestQuoteRow.number}-R${latestQuoteRow.revision}` : latestQuoteRow.number,
            total: latestQuoteRow.total,
            status: latestQuoteRow.status,
            validUntil: latestQuoteRow.valid_until,
            expired: latestQuoteRow.expired,
          }
        : null,
      recentActivity: {
        count: activityCount,
        lastOn: activityLastAt ? vietnamDayOf(activityLastAt instanceof Date ? activityLastAt : new Date(activityLastAt)) : null,
      },
      quietCustomerAlert:
        quietDays !== null
          ? {
              daysQuiet: quietDays,
              thresholdDays: quietThresholdDays,
            }
          : null,
    });

    const primaryDealFact = dealFacts[0] ?? null;
    const meetingBriefInput: PreMeetingBriefAiInput | null =
      primaryDealRow && primaryDealFact
        ? {
            meeting: {
              title: meetingTitle,
              startsOn: zonedDate(timeZone, startsAtMs),
              startsTime: timeOf(timeZone, startsAtMs),
              timeZone,
              guestName,
            },
            deal: {
              title: primaryDealFact.title,
              stage: primaryDealFact.stage,
              status: primaryDealRow.kind,
              amount: primaryDealFact.amount,
              expectedClose: primaryDealFact.expectedClose,
              contactName: party.name,
            },
            nextSteps: nextStepsRows.slice(0, 3).map((r) => ({ reason: r.reason, sinceOn: r.since_on })),
            quote: latestQuoteRow
              ? {
                  label: latestQuoteRow.revision > 1 ? `${latestQuoteRow.number}-R${latestQuoteRow.revision}` : latestQuoteRow.number,
                  total: latestQuoteRow.total,
                  status: latestQuoteRow.status,
                  validUntil: latestQuoteRow.valid_until,
                  expired: latestQuoteRow.expired,
                  sentOn: latestQuoteRow.sent_on,
                }
              : null,
          }
        : null;

    return {
      targetKind: input.targetKind,
      targetId: input.targetId,
      targetStartsAt: input.targetStartsAt,
      partyId: party.id,
      partyName: party.name,
      dealId: verifiedDealId ?? primaryDealFact?.id ?? null,
      quietDays,
      quietThresholdDays,
      facts,
      meetingBriefInput,
      existingAiWords,
      skipAi,
    };
  },
});

export const preMeetingBriefStageCommand = defineCommand({
  name: 'crm.pre_meeting_brief.stage',
  input: z.strictObject({
    targetKind: z.enum(PRE_MEETING_BRIEF_TARGET_KINDS),
    targetId: zId,
    targetStartsAt: z.iso.datetime({ offset: true }),
    partyId: zId,
    dealId: zId.nullable(),
    origin: z.enum(PRE_MEETING_BRIEF_ORIGINS),
    summary: z.string().min(1).max(600),
    points: z.array(z.string().min(1).max(300)).min(1).max(PRE_MEETING_BRIEF_POINTS_MAX),
    facts: zPreMeetingBriefFacts,
    quietDays: z.number().int().min(0).nullable(),
    quietThresholdDays: z.number().int().min(QUIET_CUSTOMER_DAYS_MIN).max(QUIET_CUSTOMER_DAYS_MAX),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ staged: boolean; id: string | null }> => {
    if (!(await isBookingPrepEnabled(ctx))) {
      return { staged: false, id: null };
    }
    const startsAtMs = Date.parse(input.targetStartsAt);
    if (!Number.isFinite(startsAtMs) || startsAtMs <= ctx.now.getTime()) {
      return { staged: false, id: null };
    }

    // Re-check PDPL erased_at IS NULL under transaction right before committing.
    const party = await sql<{ id: string }>`
      SELECT id FROM ludy_kernel.party
      WHERE org_id = ${ctx.orgId}::uuid
        AND id = ${input.partyId}::uuid
        AND erased_at IS NULL
      LIMIT 1`.execute(ctx.trx);
    if (party.rows.length === 0) return { staged: false, id: null };

    // If booking target, re-verify booking is still confirmed and unmoved under row lock.
    if (input.targetKind === 'booking') {
      const booking = await ctx.trx
        .selectFrom('ludy_crm.booking')
        .select(['id', 'status', 'starts_at', 'party_id', 'party_unverified'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.targetId)
        .forUpdate()
        .executeTakeFirst();
      if (
        !booking ||
        booking.status !== 'confirmed' ||
        booking.party_id === null ||
        booking.party_unverified ||
        new Date(booking.starts_at).getTime() !== startsAtMs
      ) {
        return { staged: false, id: null };
      }
    } else if (ctx.installed('meetings')) {
      // Re-verify meeting is still upcoming and org-visible right before staging (prevents TOCTOU leak if switched to attendees-only during LLM call).
      let matches: PreMeetingBriefUpcomingMeeting[] = [];
      try {
        const res = await ctx.query<PreMeetingBriefUpcomingMeeting[]>('meetings.pre_meeting_brief.upcoming', {
          from: new Date(startsAtMs - 60_000).toISOString(),
          to: new Date(startsAtMs + 60_000).toISOString(),
          limit: 100,
        });
        if (res.status !== 'ok') return { staged: false, id: null };
        matches = res.value;
      } catch {
        return { staged: false, id: null };
      }
      const hit = matches.find((m) => m.meetingId === input.targetId && Date.parse(m.startsAt) === startsAtMs);
      if (!hit) return { staged: false, id: null };
    } else {
      return { staged: false, id: null };
    }

    // Re-check optional dealId existence so a concurrent deal delete never fails pre_meeting_brief_deal_fk.
    let validDealId: string | null = input.dealId;
    if (validDealId !== null) {
      const dealExists = await sql<{ id: string }>`
        SELECT id FROM ludy_crm.deal
        WHERE org_id = ${ctx.orgId}::uuid
          AND id = ${validDealId}::uuid
        LIMIT 1`.execute(ctx.trx);
      if (dealExists.rows.length === 0) validDealId = null;
    }

    // Bound expires_at strictly inside (created_at, created_at + 7 days] per DB trigger guard.
    const maxExpiryMs = ctx.now.getTime() + 6 * DAY_MS;
    const expiresAt = new Date(Math.min(maxExpiryMs, Math.max(ctx.now.getTime() + 3_600_000, startsAtMs + DAY_MS)));
    const tainted = input.origin === 'ai';

    // Expire any superseded pending briefs for this same target at an older start time (e.g., rescheduled booking/meeting).
    await sql`
      UPDATE ludy_crm.pre_meeting_brief
         SET status = 'expired',
             summary = ${EXPIRED_SENTINEL},
             points = ${JSON.stringify([EXPIRED_SENTINEL])}::jsonb,
             facts = '{}'::jsonb,
             updated_at = ${ctx.now}::timestamptz
       WHERE org_id = ${ctx.orgId}::uuid
         AND target_kind = ${input.targetKind}
         AND target_id = ${input.targetId}::uuid
         AND target_starts_at <> ${input.targetStartsAt}::timestamptz
         AND status = 'pending'`.execute(ctx.trx);

    const inserted = await sql<{ id: string }>`
      INSERT INTO ludy_crm.pre_meeting_brief (
        org_id, target_kind, target_id, target_starts_at, party_id, deal_id,
        status, origin, tainted, summary, points, facts,
        quiet_days, quiet_threshold_days, expires_at, created_at, updated_at
      )
      VALUES (
        ${ctx.orgId}::uuid,
        ${input.targetKind},
        ${input.targetId}::uuid,
        ${input.targetStartsAt}::timestamptz,
        ${input.partyId}::uuid,
        ${validDealId}::uuid,
        'pending',
        ${input.origin},
        ${tainted},
        ${input.summary},
        ${JSON.stringify(input.points)}::jsonb,
        ${JSON.stringify(input.facts)}::jsonb,
        ${input.quietDays},
        ${input.quietThresholdDays},
        ${expiresAt}::timestamptz,
        ${ctx.now}::timestamptz,
        ${ctx.now}::timestamptz
      )
      ON CONFLICT (org_id, target_kind, target_id, target_starts_at) DO NOTHING
      RETURNING id`.execute(ctx.trx);

    const row = inserted.rows[0];
    if (!row) return { staged: false, id: null };
    ctx.audit({ briefId: row.id, targetKind: input.targetKind, origin: input.origin });
    return { staged: true, id: row.id };
  },
});

export const preMeetingBriefExpireCommand = defineCommand({
  name: 'crm.pre_meeting_brief.expire',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx): Promise<{ expired: number; scrubbed: number }> => {
    const expiredRes = await sql`
      UPDATE ludy_crm.pre_meeting_brief
         SET status = 'expired',
             summary = ${EXPIRED_SENTINEL},
             points = ${JSON.stringify([EXPIRED_SENTINEL])}::jsonb,
             facts = '{}'::jsonb,
             updated_at = ${ctx.now}::timestamptz
       WHERE org_id = ${ctx.orgId}::uuid
         AND status = 'pending'
         AND expires_at <= ${ctx.now}::timestamptz`.execute(ctx.trx);
    const expired = Number(expiredRes.numAffectedRows ?? 0);

    // Data minimization: scrub acknowledged/dismissed briefs once target_starts_at + 1 day has passed, keeping status/decided_* intact.
    const scrubCutoff = new Date(ctx.now.getTime() - DAY_MS);
    const scrubbedRes = await sql`
      UPDATE ludy_crm.pre_meeting_brief
         SET summary = ${ERASED_SENTINEL},
             points = ${JSON.stringify([ERASED_SENTINEL])}::jsonb,
             facts = '{}'::jsonb,
             updated_at = ${ctx.now}::timestamptz
       WHERE org_id = ${ctx.orgId}::uuid
         AND status IN ('acknowledged', 'dismissed')
         AND summary <> ${ERASED_SENTINEL}
         AND target_starts_at <= ${scrubCutoff}::timestamptz`.execute(ctx.trx);
    const scrubbed = Number(scrubbedRes.numAffectedRows ?? 0);

    if (expired > 0 || scrubbed > 0) ctx.audit({ expired, scrubbed });
    return { expired, scrubbed };
  },
});

// ---- Visibility filtering for browser reads & human decisions ---------------------------------------------

async function filterVisibleBookingStarts(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'role'>,
  userId: string,
  bookingIds: readonly string[],
): Promise<Map<string, number>> {
  if (bookingIds.length === 0) return new Map();
  const isManager = ctx.role === 'owner' || ctx.role === 'admin';
  const { rows } = await sql<{ id: string; starts_at: Date | string }>`
    SELECT b.id, b.starts_at
    FROM ludy_crm.booking b
    JOIN ludy_crm.event_type e ON e.org_id = b.org_id AND e.id = b.event_type_id
    WHERE b.org_id = ${ctx.orgId}::uuid
      AND b.id = ANY(${[...new Set(bookingIds)]}::uuid[])
      AND b.status = 'confirmed'
      AND (
        ${isManager}::boolean
        OR e.host_user_id = ${userId}::uuid
        OR ${userId}::uuid = ANY(e.co_host_user_ids)
      )`.execute(ctx.trx);
  return new Map(rows.map((r) => [r.id, (r.starts_at instanceof Date ? r.starts_at : new Date(r.starts_at)).getTime()]));
}

async function filterVisibleMeetingStarts(
  ctx: Pick<QueryContext, 'installed' | 'query'>,
  meetingIds: readonly string[],
): Promise<Map<string, number>> {
  if (meetingIds.length === 0 || !ctx.installed('meetings')) return new Map();
  try {
    const res = await ctx.query<PreMeetingBriefVisibleOutput>('meetings.pre_meeting_brief.visible_for_user', {
      meetingIds: [...new Set(meetingIds)],
    });
    return res.status === 'ok' ? new Map(res.value.visible.map((m) => [m.id, Date.parse(m.startsAt)])) : new Map();
  } catch (error) {
    // Only treat disabled/missing meetings app as empty; surface real SQL/runtime errors instead of silently hiding meeting briefs.
    if (error instanceof DomainError && (error.code === 'APP_DISABLED' || error.code === 'NOT_FOUND')) {
      return new Map();
    }
    throw error;
  }
}

// ---- Browser queries & commands ---------------------------------------------------------------------------

interface BriefListRow {
  id: string;
  target_kind: PreMeetingBriefTargetKind;
  target_id: string;
  target_starts_at: Date | string;
  party_id: string;
  party_name: string;
  deal_id: string | null;
  deal_title: string | null;
  status: 'pending' | 'acknowledged' | 'dismissed' | 'expired';
  origin: PreMeetingBriefOrigin;
  tainted: boolean;
  summary: string;
  points: unknown;
  facts: unknown;
  quiet_days: number | null;
  quiet_threshold_days: number;
  decided_by: string | null;
  decided_at: Date | string | null;
  expires_at: Date | string;
  created_at: Date | string;
}

export const preMeetingBriefListQuery = defineQuery({
  name: 'crm.pre_meeting_brief.list',
  input: zPreMeetingBriefListInput,
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<PreMeetingBriefListOutput> => {
    const userId = userOf(ctx.actor);
    const isManager = ctx.role === 'owner' || ctx.role === 'admin';
    const limit = input.limit ?? PRE_MEETING_BRIEF_LIST_MAX;
    const onlyPending = (input.status ?? 'pending') === 'pending';
    const recentCutoff = new Date(Date.now() - DAY_MS);

    const { rows } = await sql<BriefListRow>`
      SELECT
        pb.id,
        pb.target_kind,
        pb.target_id,
        pb.target_starts_at,
        pb.party_id,
        p.name AS party_name,
        pb.deal_id,
        d.title AS deal_title,
        pb.status,
        pb.origin,
        pb.tainted,
        pb.summary,
        pb.points,
        pb.facts,
        pb.quiet_days,
        pb.quiet_threshold_days,
        pb.decided_by,
        pb.decided_at,
        pb.expires_at,
        pb.created_at
      FROM ludy_crm.pre_meeting_brief pb
      JOIN ludy_kernel.party p
        ON p.org_id = pb.org_id
       AND p.id = pb.party_id
       AND p.erased_at IS NULL
      LEFT JOIN ludy_crm.deal d
        ON d.org_id = pb.org_id
       AND d.id = pb.deal_id
      WHERE pb.org_id = ${ctx.orgId}::uuid
        AND pb.status <> 'expired'
        AND pb.summary <> ${ERASED_SENTINEL}
        AND pb.target_starts_at > ${recentCutoff}::timestamptz
        AND (${!onlyPending}::boolean OR pb.status = 'pending')
        AND (${input.dealId ?? null}::uuid IS NULL OR pb.deal_id = ${input.dealId ?? null}::uuid)
        AND (${input.partyId ?? null}::uuid IS NULL OR pb.party_id = ${input.partyId ?? null}::uuid)
        AND (${input.meetingId ?? null}::uuid IS NULL OR (pb.target_kind = 'meeting' AND pb.target_id = ${input.meetingId ?? null}::uuid))
        AND (${input.bookingId ?? null}::uuid IS NULL OR (pb.target_kind = 'booking' AND pb.target_id = ${input.bookingId ?? null}::uuid))
        AND (
          pb.target_kind <> 'booking'
          OR EXISTS (
            SELECT 1
            FROM ludy_crm.booking b
            JOIN ludy_crm.event_type e ON e.org_id = b.org_id AND e.id = b.event_type_id
            WHERE b.org_id = pb.org_id
              AND b.id = pb.target_id
              AND b.status = 'confirmed'
              AND b.starts_at = pb.target_starts_at
              AND (
                ${isManager}::boolean
                OR e.host_user_id = ${userId}::uuid
                OR ${userId}::uuid = ANY(e.co_host_user_ids)
              )
          )
        )
      ORDER BY pb.target_starts_at ASC, pb.id ASC
      LIMIT ${Math.min(limit * 3, 60)}::int`.execute(ctx.trx);

    const meetingIds = rows.filter((r) => r.target_kind === 'meeting').map((r) => r.target_id);
    const visibleMeetings = await filterVisibleMeetingStarts(ctx, meetingIds);

    const items: PreMeetingBriefItem[] = [];
    for (const r of rows) {
      if (items.length >= limit) break;
      const briefStartsMs = (r.target_starts_at instanceof Date ? r.target_starts_at : new Date(r.target_starts_at)).getTime();
      if (r.target_kind === 'meeting' && visibleMeetings.get(r.target_id) !== briefStartsMs) continue;
      const points = Array.isArray(r.points)
        ? r.points.filter((p): p is string => typeof p === 'string' && p.length > 0).slice(0, PRE_MEETING_BRIEF_POINTS_MAX)
        : [];
      if (points.length === 0) continue;
      const parsedFacts = zPreMeetingBriefFacts.safeParse(r.facts ?? {});
      items.push(
        zPreMeetingBriefItem.parse({
          id: r.id,
          targetKind: r.target_kind,
          targetId: r.target_id,
          targetStartsAt: isoOf(r.target_starts_at),
          partyId: r.party_id,
          partyName: r.party_name,
          dealId: r.deal_id,
          dealTitle: r.deal_title,
          status: r.status,
          origin: r.origin,
          tainted: r.tainted,
          summary: r.summary,
          points,
          facts: parsedFacts.success ? parsedFacts.data : zPreMeetingBriefFacts.parse({}),
          quietDays: r.quiet_days,
          quietThresholdDays: r.quiet_threshold_days,
          decidedBy: r.decided_by,
          decidedAt: r.decided_at ? isoOf(r.decided_at) : null,
          expiresAt: isoOf(r.expires_at),
          createdAt: isoOf(r.created_at),
        }),
      );
    }

    return zPreMeetingBriefListOutput.parse({ items });
  },
});

async function decidePreMeetingBrief(
  ctx: CommandContext,
  briefId: string,
  nextStatus: 'acknowledged' | 'dismissed',
): Promise<PreMeetingBriefDecideOutput> {
  const userId = userOf(ctx.actor);
  const row = await ctx.trx
    .selectFrom('ludy_crm.pre_meeting_brief')
    .select(['id', 'target_kind', 'target_id', 'target_starts_at', 'party_id', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', briefId)
    .forUpdate()
    .executeTakeFirst();
  if (!row) {
    throw new DomainError('PRE_MEETING_BRIEF_NOT_FOUND', 404, 'Không tìm thấy bản chuẩn bị trước cuộc họp này');
  }

  // Enforce target visibility and current start-time match before revealing existence or allowing state change.
  const briefStartsMs = new Date(row.target_starts_at).getTime();
  if (row.target_kind === 'booking') {
    const visible = await filterVisibleBookingStarts(ctx, userId, [row.target_id]);
    if (visible.get(row.target_id) !== briefStartsMs) {
      throw new DomainError('PRE_MEETING_BRIEF_NOT_FOUND', 404, 'Không tìm thấy bản chuẩn bị trước cuộc họp này');
    }
  } else {
    const visible = await filterVisibleMeetingStarts(ctx, [row.target_id]);
    if (visible.get(row.target_id) !== briefStartsMs) {
      throw new DomainError('PRE_MEETING_BRIEF_NOT_FOUND', 404, 'Không tìm thấy bản chuẩn bị trước cuộc họp này');
    }
  }

  if (row.status !== 'pending') {
    throw new DomainError('PRE_MEETING_BRIEF_ALREADY_DECIDED', 409, 'Bản chuẩn bị này đã được xử lý trước đó');
  }

  await ctx.trx
    .updateTable('ludy_crm.pre_meeting_brief')
    .set({
      status: nextStatus,
      decided_by: userId,
      decided_at: ctx.now,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', row.id)
    .execute();

  ctx.audit({ briefId: row.id, status: nextStatus });
  return zPreMeetingBriefDecideOutput.parse({
    id: row.id,
    status: nextStatus,
    decidedAt: ctx.now.toISOString(),
  });
}

export const preMeetingBriefAcknowledgeCommand = defineCommand({
  name: 'crm.pre_meeting_brief.acknowledge',
  input: zPreMeetingBriefDecideInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: (ctx, input) => decidePreMeetingBrief(ctx, input.briefId, 'acknowledged'),
});

export const preMeetingBriefDismissCommand = defineCommand({
  name: 'crm.pre_meeting_brief.dismiss',
  input: zPreMeetingBriefDecideInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: (ctx, input) => decidePreMeetingBrief(ctx, input.briefId, 'dismissed'),
});

export const preMeetingBriefCommands = [
  preMeetingBriefStageCommand,
  preMeetingBriefExpireCommand,
  preMeetingBriefAcknowledgeCommand,
  preMeetingBriefDismissCommand,
];

export const preMeetingBriefQueries = [
  preMeetingBriefDueQuery,
  preMeetingBriefSourceQuery,
  preMeetingBriefListQuery,
];
