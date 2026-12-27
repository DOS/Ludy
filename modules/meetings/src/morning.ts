// SPDX-License-Identifier: AGPL-3.0-only
// The opt-in morning notice and daily briefing of the day's meetings, the module's side (#3955 part B, #5080). A member who turns it on gets, once a day at the time they chose in their own time zone,
// one in-app notice and one mail. Count-only mode ('count') sends only the count and link; full mode ('full', optional 'vyLines') queues non-sensitive metadata (`{ lang, org, path, day }`) and fetches
// briefing content at render time inside the read-only `member_briefing` context.
//
// meetings.morning.get          the caller's own setting (off until they turn it on). Private: the row policy shows a member their own row only.
// meetings.morning.set          the caller turns the notice on (time of day, time zone, language, content mode, optional vyLines) or off (row deleted).
// meetings.morning.notice       the worker's dispatch, in the system's context, deriving the due row through ludy_meetings.morning_notices_due and queuing v1 or v2 mail.
// meetings.morning.mail_content the render-time read-only query inside member_briefing, reading calendar_agenda, readable meetings, org reader display names, previous published decisions,
//                               live open/overdue/mine action item flags via worker definer, O5 open CRM deals via crm queries, and gated 36h Vy prep lines.
import { sql } from 'kysely';
import { createMailMessage, notifyMembers, uploaderEntity } from '@ludy/kernel';
import {
  MORNING_BRIEFING_CAPS,
  MORNING_COUNT_MAX,
  MORNING_DEFAULT_MINUTE,
  MORNING_KIND,
  MORNING_MAIL_CONTENT_COMMAND,
  MORNING_MAIL_SOURCE,
  MORNING_MAIL_TEMPLATE,
  SIGNAL_PARTIAL_VIEW_CODE,
  followupClean,
  zDealAmount,
  zMorningBriefingContent,
  zMorningBriefingMail,
  zMorningCountMail,
  zMorningEmpty,
  zMorningMailContentInput,
  zMorningNotice,
  zMorningSet,
  zMorningState,
  zTimeZoneName,
  type MorningBriefingContent,
  type MorningBriefingDeal,
  type MorningBriefingMeeting,
  type MorningBriefingOpenItem,
  type MorningState,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type Lookup, type QueryContext } from '@ludy/kernel-runtime';
import { dayText, vnDay } from './retention.ts';
import { ROLES, clockNow, userOf } from './transcript.ts';

export { clockNow };

// Fixed mail subjects, one line: never carries a meeting title or count (it says events: the count is of calendar events, #7527).
const SUBJECT = { vi: 'Hôm nay bạn có sự kiện trong lịch', en: 'You have events on your calendar today' } as const;
const BRIEFING_SUBJECT = { vi: 'Lịch họp trong ngày', en: 'Daily meeting briefing' } as const;
const DEFAULT_ZONE = 'Asia/Ho_Chi_Minh';
const ORG_NAME_MAX = 200;

// Explicit per-meeting query and JSONB scan bounds scaled cleanly to MORNING_BRIEFING_CAPS (#11150).
export const MORNING_BRIEFING_READ_LIMITS = {
  meetingLinksPerMeeting: 20,
  meetingLinksMax: MORNING_BRIEFING_CAPS.meetingsMax * 2 * 20,
  readersPerMeeting: MORNING_BRIEFING_CAPS.orgNamesMax * 8,
  readersCountCap: MORNING_BRIEFING_CAPS.orgNamesMax * 8 + MORNING_COUNT_MAX,
  readersMax: MORNING_BRIEFING_CAPS.meetingsMax * MORNING_BRIEFING_CAPS.orgNamesMax * 8,
  resultsPerMeeting: 1,
  resultsMax: MORNING_BRIEFING_CAPS.meetingsMax,
  decisionsJsonbMax: MORNING_BRIEFING_CAPS.decisionsPerMeetingMax * 20,
  actionItemsPerMeeting: MORNING_BRIEFING_CAPS.actionItemsPerMeetingMax * 15,
  actionItemsMax: MORNING_BRIEFING_CAPS.meetingsMax * MORNING_BRIEFING_CAPS.actionItemsPerMeetingMax * 15,
  vyRowsPerMeeting: 1,
  vyRowsMax: MORNING_BRIEFING_CAPS.meetingsMax * 2,
  vyLinesJsonbMax: MORNING_BRIEFING_CAPS.vyLinesPerMeetingMax * 10,
} as const;

const CRM_UNAVAILABLE_CODES = new Set<string>(['MODULE_OFF', 'FORBIDDEN', SIGNAL_PARTIAL_VIEW_CODE]);
const CRM_MISSING_CODES = new Set<string>(['DEAL_NOT_FOUND', 'NOT_FOUND', 'PARTY_NOT_FOUND']);
const STRICT_DECIMAL_RE = /^([+-])?(\d+)(?:\.(\d+))?$/;

const agendaLinkRank = (row: { meeting_id: string | null; series_id: string | null }): number =>
  row.meeting_id !== null ? 2 : row.series_id !== null ? 1 : 0;

/**
 * Cleans text with followupClean (stripping lone UTF-16 surrogates, BiDi/format/control chars, and line breaks)
 * and truncates by whole Unicode code points (optionally also bounding UTF-16 code units without splitting surrogates).
 */
export function clampText(value: string, max: number, maxUtf16?: number): string {
  const cleaned = followupClean(value, true);
  if (max <= 0 || (maxUtf16 !== undefined && maxUtf16 <= 0)) return '';
  let out = '';
  let cpCount = 0;
  for (const ch of cleaned) {
    if (cpCount >= max) break;
    if (maxUtf16 !== undefined && out.length + ch.length > maxUtf16) break;
    out += ch;
    cpCount += 1;
  }
  return out.trimEnd();
}

/** Formats an org display name safely for morning mail payloads (BiDi/control/surrogate-safe, UTF-16 <= 200, slug fallback). */
export function formatOrgName(name: string, slug: string): string {
  const cleanedName = clampText(name, ORG_NAME_MAX, ORG_NAME_MAX);
  if (cleanedName !== '') return cleanedName;
  const cleanedSlug = clampText(slug, ORG_NAME_MAX, ORG_NAME_MAX);
  return cleanedSlug !== '' ? cleanedSlug : 'org';
}

/**
 * Normalizes a CRM deal amount string using pure decimal string parsing (never JS Number):
 * - trims whitespace and strips a leading '+'
 * - normalizes zero values (0, -0, +0, 0.00, -0.00, +0.00), negative amounts, and malformed/out-of-range strings to null
 * - strips redundant leading zeros and excess trailing zeros past 2 fractional digits (rejecting non-zero sub-cent precision)
 * - validates the result against zDealAmount so zMorningBriefingContent.parse never crashes.
 */
export function normalizeDealAmount(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > 64) return null;
  const match = STRICT_DECIMAL_RE.exec(trimmed);
  if (!match) return null;
  const sign = match[1] ?? '';
  const rawInt = match[2] ?? '';
  const rawFrac = match[3] ?? '';

  const isZero = !/[1-9]/.test(rawInt) && !/[1-9]/.test(rawFrac);
  if (isZero || sign === '-') return null;

  const intPart = rawInt.replace(/^0+(?=\d)/, '');
  let fracPart = rawFrac;
  if (fracPart.length > 2) {
    fracPart = fracPart.replace(/0+$/, '');
    if (fracPart.length > 2) return null;
  }

  const normalized = fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart;
  return zDealAmount.safeParse(normalized).success ? normalized : null;
}

function isCrmUnavailableError(error: unknown): boolean {
  return error instanceof DomainError && CRM_UNAVAILABLE_CODES.has(error.code);
}

function isCrmMissingError(error: unknown): boolean {
  return error instanceof DomainError && CRM_MISSING_CODES.has(error.code);
}

function safeTimeZone(value: string): string {
  return zTimeZoneName.safeParse(value).success ? value : DEFAULT_ZONE;
}

/**
 * The name the sweep serves for a zone the member's browser reported (#7312): the database's own spelling of it, or null when its list does not hold it.
 * The save checks the name with ICU (any letter case, names newer than the database's tzdata), but `morning_notices_due` keeps only a name that `pg_timezone_names` lists, spelled exactly as it lists it,
 * so a case variant or a newer name was saved, shown as saved, and never served. An exact match wins; otherwise the one name that differs in letter case only.
 */
export function servedZone(name: string, listed: readonly string[]): string | null {
  if (listed.includes(name)) return name;
  const folded = name.toLowerCase();
  return listed.find((candidate) => candidate.toLowerCase() === folded) ?? null;
}

/** The database's spelling of the zone the member's browser reported, read from pg_timezone_names inside the command's transaction, or null when the database does not list it (#7312). */
export async function servedZoneOf(trx: QueryContext['trx'], name: string): Promise<string | null> {
  const { rows } = await sql<{ name: string }>`
    SELECT z.name FROM pg_catalog.pg_timezone_names z WHERE pg_catalog.lower(z.name) = pg_catalog.lower(${name}::text)`.execute(trx);
  return servedZone(name, rows.map((row) => row.name));
}

export const morningGet = defineQuery({
  name: 'meetings.morning.get',
  input: zMorningEmpty,
  access: ROLES,
  handler: async (ctx): Promise<MorningState> => {
    const userId = userOf(ctx.actor);
    const row = await ctx.trx
      .selectFrom('ludy_meetings.morning_notice')
      .select(['enabled', 'send_minute', 'time_zone', 'language', 'content', 'vy_lines'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .executeTakeFirst();
    return zMorningState.parse({
      enabled: row !== undefined && row.enabled,
      minute: row?.send_minute ?? MORNING_DEFAULT_MINUTE,
      timeZone: row?.time_zone ?? DEFAULT_ZONE,
      language: row?.language === 'en' ? 'en' : 'vi',
      content: row?.content === 'full' ? 'full' : 'count',
      vyLines: row?.vy_lines === true,
    });
  },
});

export const morningSet = defineCommand({
  name: 'meetings.morning.set',
  input: zMorningSet,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx, input): Promise<MorningState> => {
    const userId = userOf(ctx.actor);
    if (!input.enabled) {
      await ctx.trx.deleteFrom('ludy_meetings.morning_notice').where('org_id', '=', ctx.orgId).where('user_id', '=', userId).execute();
      ctx.audit({ enabled: false });
      return zMorningState.parse({
        enabled: false,
        minute: input.minute,
        timeZone: input.timeZone,
        language: input.language,
        content: 'count',
        vyLines: false,
      });
    }
    const vyLines = input.content === 'full' ? input.vyLines : false;
    // The member's own membership row, locked FOR KEY SHARE until this command commits: a removal of the member (a DELETE of that row, whose trigger deletes the setting) waits for the save, so the save cannot land
    // after the trigger and leave a setting for a departed member; and a save that meets a removal already committed finds no row and is refused. (A role change or a removal waits for the save to commit, for a moment; another save does not wait.)
    const member = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('user_id')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .forKeyShare()
      .executeTakeFirst();
    if (member === undefined) throw new DomainError('FORBIDDEN', 403, 'Bạn không còn là thành viên của tổ chức này');
    // The zone is kept as the database spells it, or the save is refused with a reason: a zone the sweep cannot serve would be saved, shown as saved, and never send anything (#7312).
    const timeZone = await servedZoneOf(ctx.trx, input.timeZone);
    if (timeZone === null) {
      throw new DomainError(
        'TIME_ZONE_NOT_SERVED',
        422,
        `Hệ thống chưa gửi được thông báo theo múi giờ "${input.timeZone}" của thiết bị bạn nên chưa bật thông báo buổi sáng; hãy đặt múi giờ thiết bị về múi giờ thông dụng gần bạn rồi thử lại`,
      );
    }
    const now = clockNow(ctx);
    await ctx.trx
      .insertInto('ludy_meetings.morning_notice')
      .values({
        org_id: ctx.orgId,
        user_id: userId,
        send_minute: input.minute,
        time_zone: timeZone,
        language: input.language,
        enabled: true,
        content: input.content,
        vy_lines: vyLines,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'user_id']).doUpdateSet({
          send_minute: input.minute,
          time_zone: timeZone,
          language: input.language,
          enabled: true,
          content: input.content,
          vy_lines: vyLines,
          updated_at: now,
        }),
      )
      .execute();
    // Never store the zone name beside the member in the audit row: audit metadata records the notice preferences only.
    ctx.audit({ enabled: true, minute: input.minute, language: input.language, content: input.content, vyLines });
    return zMorningState.parse({
      enabled: true,
      minute: input.minute,
      timeZone,
      language: input.language,
      content: input.content,
      vyLines,
    });
  },
});

export const morningNotice = defineCommand({
  name: 'meetings.morning.notice',
  input: zMorningNotice,
  // A mail is queued (an effect outside Ludy), so the command is R2 as the weekly status mail is; it runs only in the system's context.
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  handler: async (ctx, input): Promise<{ notified: boolean; mailed: boolean; notificationId?: string | null }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới báo cuộc họp trong ngày');
    const { rows: found } = await sql<{ events: number; english: boolean }>`
      SELECT events, english FROM ludy_meetings.morning_notices_due(1::int, ${ctx.orgId}::uuid, ${input.userId}::uuid, ${input.day}::date)`.execute(ctx.trx);
    const due = found[0];
    // Nothing due any more (no meeting that day, turned off, muted, told already): nothing is written, not even an audit row.
    if (!due) return { notified: false, mailed: false };
    // The count the notice and the mail carry never passes the mail's own bound, so a day with more events than that is still told (and the mail still parses) instead of rolling back and being retried.
    const events = Math.min(due.events, MORNING_COUNT_MAX);
    const sent = await notifyMembers(ctx, {
      kind: MORNING_KIND,
      users: [input.userId],
      key: `morning:${input.day}`,
      // Nothing but the count: no title, no event, no subject (the line opens the meetings page).
      detail: { count: String(events) },
      legalEntityId: await uploaderEntity(ctx, input.userId),
    });
    // Turned off, left the org, or told already for this day: no in-app line, so no mail either.
    if (sent === 0) return { notified: false, mailed: false };
    // Read back the newly inserted notification id in the same transaction so the worker can queue browser push (#4082).
    const notice = await ctx.trx
      .selectFrom('ludy_kernel.notification')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', input.userId)
      .where('kind', '=', MORNING_KIND)
      .where('dedupe_key', '=', `morning:${input.day}`)
      .executeTakeFirst();
    const org = await ctx.trx.selectFrom('ludy_kernel.tenant').select(['slug', 'name']).where('org_id', '=', ctx.orgId).executeTakeFirstOrThrow();
    // The member's address while they are a member with an account that is not disabled (the worker's member_emails: no name, no other account column).
    const { rows } = await sql<{ email: string | null }>`SELECT email FROM ludy_kernel.member_emails(${[input.userId]}::uuid[])`.execute(ctx.trx);
    const email = rows[0]?.email ?? null;
    // The function returns a flag, not the language's text (no text leaves a definer of ludy_meetings, meetings-readers.db.test.ts).
    const lang = due.english ? 'en' : 'vi';
    let mail: { status: 'sending' | 'queued' | 'suppressed' } | null = null;
    if (email) {
      const { rows: modeRows } = await sql<{ full: boolean }>`
        SELECT ludy_meetings.morning_notice_is_full(${ctx.orgId}::uuid, ${input.userId}::uuid) AS full`.execute(ctx.trx);
      const orgName = formatOrgName(org.name, org.slug);
      const meetingsPath = `/${org.slug}/meetings`;
      if (modeRows[0]?.full === true) {
        mail = await createMailMessage(ctx, {
          stream: 'transactional',
          source: MORNING_MAIL_SOURCE,
          sourceId: input.userId,
          templateKey: MORNING_MAIL_TEMPLATE,
          to: email,
          subject: BRIEFING_SUBJECT[lang],
          payload: zMorningBriefingMail.parse({ lang, org: orgName, path: meetingsPath, day: input.day }),
          status: 'queued',
        });
      } else {
        mail = await createMailMessage(ctx, {
          stream: 'transactional',
          source: MORNING_MAIL_SOURCE,
          templateKey: MORNING_MAIL_TEMPLATE,
          to: email,
          subject: SUBJECT[lang],
          payload: zMorningCountMail.parse({ lang, org: orgName, count: events, path: meetingsPath }),
          status: 'queued',
        });
      }
    }
    const mailed = mail?.status === 'queued';
    // A day and a flag only: no address and no per-member calendar count in the owner-visible audit row (#5018).
    ctx.audit({ day: input.day, mailed });
    return { notified: true, mailed, notificationId: notice?.id ?? null };
  },
});

type BriefingDealListResult = {
  items: Array<{ id: string; title: string; amount: string; stageId: string; stageKind: string; expectedClose: string | null }>;
};

async function loadBriefingDeals(
  ctx: QueryContext,
  sliceMeetings: ReadonlyArray<{ agendaId: string; readableMeetingId: string | null; previousMeetingId: string | null }>,
  allMeetingIds: readonly string[],
): Promise<{ deals: Map<string, MorningBriefingDeal[]>; more: Set<string> }> {
  const out = new Map<string, MorningBriefingDeal[]>();
  // The agenda rows whose related deals were cut at the cap (#7528): one more deal is read than shown, so a deal past the cap is seen.
  const more = new Set<string>();
  const boundedMeetingIds = allMeetingIds.slice(0, MORNING_BRIEFING_CAPS.meetingsMax * 2);
  if (boundedMeetingIds.length === 0) return { deals: out, more };
  const linkRows = (
    await sql<{ meeting_id: string; party_id: string | null; deal_id: string | null }>`
      SELECT m_ids.meeting_id, l.party_id, l.deal_id
      FROM pg_catalog.unnest(${sql.val(boundedMeetingIds)}::uuid[]) WITH ORDINALITY AS m_ids(meeting_id, ord)
      CROSS JOIN LATERAL (
        SELECT ml.party_id, ml.deal_id, ml.created_at, ml.id
        FROM ludy_meetings.meeting_link ml
        WHERE ml.org_id = ${ctx.orgId}::uuid
          AND ml.meeting_id = m_ids.meeting_id
          AND (ml.party_id IS NOT NULL OR ml.deal_id IS NOT NULL)
        ORDER BY ml.created_at, ml.id
        LIMIT ${MORNING_BRIEFING_READ_LIMITS.meetingLinksPerMeeting}
      ) AS l
      ORDER BY m_ids.ord, l.created_at, l.id`.execute(ctx.trx)
  ).rows;
  const linksByMeeting = new Map<string, Array<{ party_id: string | null; deal_id: string | null }>>();
  for (const row of linkRows) {
    const list = linksByMeeting.get(row.meeting_id) ?? [];
    list.push({ party_id: row.party_id, deal_id: row.deal_id });
    linksByMeeting.set(row.meeting_id, list);
  }

  let crmAvailable = true;
  const dealPartyById = new Map<string, string | null>();
  const resolvePartyForMeeting = async (meetingId: string): Promise<string | null> => {
    const links = linksByMeeting.get(meetingId);
    if (!links || links.length === 0) return null;
    const directParty = links.find((l) => l.party_id !== null)?.party_id ?? null;
    if (directParty !== null) return directParty;
    if (!crmAvailable) return null;
    for (const l of links) {
      if (l.deal_id === null) continue;
      if (dealPartyById.has(l.deal_id)) {
        const cached = dealPartyById.get(l.deal_id) ?? null;
        if (cached !== null) return cached;
        continue;
      }
      try {
        const deal = await ctx.query<{ partyId: string }>('crm.deal.get', { dealId: l.deal_id });
        if (deal.status === 'not_installed') {
          crmAvailable = false;
          return null;
        }
        const rawPartyId = deal.value?.partyId;
        const partyId = typeof rawPartyId === 'string' && rawPartyId !== '' ? rawPartyId : null;
        dealPartyById.set(l.deal_id, partyId);
        if (partyId !== null) return partyId;
      } catch (error) {
        if (isCrmUnavailableError(error)) {
          crmAvailable = false;
          return null;
        }
        if (isCrmMissingError(error)) {
          dealPartyById.set(l.deal_id, null);
          continue;
        }
        throw error;
      }
    }
    return null;
  };

  const partyByAgendaId = new Map<string, string>();
  for (const item of sliceMeetings) {
    for (const candidateId of [item.readableMeetingId, item.previousMeetingId]) {
      if (!candidateId) continue;
      const partyId = await resolvePartyForMeeting(candidateId);
      if (partyId !== null) {
        partyByAgendaId.set(item.agendaId, partyId);
        break;
      }
    }
  }
  if (!crmAvailable || partyByAgendaId.size === 0) return { deals: out, more };

  let stageNames: Map<string, string> | null = null;
  const getStageNames = async (): Promise<Map<string, string>> => {
    if (stageNames !== null) return stageNames;
    try {
      const stages = await ctx.query<Array<{ id: string; name: string }>>('crm.stage.list', {});
      if (stages.status === 'not_installed') {
        crmAvailable = false;
        return new Map<string, string>();
      }
      stageNames = new Map(stages.value.map((s) => [s.id, s.name] as const));
      return stageNames;
    } catch (error) {
      if (isCrmUnavailableError(error) || isCrmMissingError(error)) {
        crmAvailable = false;
        return new Map<string, string>();
      }
      throw error;
    }
  };

  const dealsByParty = new Map<string, MorningBriefingDeal[]>();
  const partiesWithMore = new Set<string>();
  for (const partyId of new Set(partyByAgendaId.values())) {
    if (!crmAvailable) break;
    let listed: Lookup<BriefingDealListResult>;
    try {
      listed = await ctx.query<BriefingDealListResult>('crm.deal.list', {
        partyId,
        status: 'open',
        limit: MORNING_BRIEFING_CAPS.dealsPerMeetingMax + 1,
      });
    } catch (error) {
      if (isCrmUnavailableError(error)) {
        crmAvailable = false;
        break;
      }
      if (isCrmMissingError(error)) {
        dealsByParty.set(partyId, []);
        continue;
      }
      throw error;
    }
    if (listed.status === 'not_installed') {
      crmAvailable = false;
      break;
    }
    const allOpen = listed.value.items.filter((d) => d.stageKind === 'open');
    const openDeals = allOpen.slice(0, MORNING_BRIEFING_CAPS.dealsPerMeetingMax);
    if (openDeals.length === 0) {
      dealsByParty.set(partyId, []);
      continue;
    }
    const stages = await getStageNames();
    if (!crmAvailable) break;
    if (allOpen.length > MORNING_BRIEFING_CAPS.dealsPerMeetingMax) partiesWithMore.add(partyId);
    const mapped: MorningBriefingDeal[] = [];
    for (const deal of openDeals) {
      const title = clampText(deal.title, MORNING_BRIEFING_CAPS.dealTitleMax);
      if (title === '') continue;
      mapped.push({
        id: deal.id,
        title,
        stage: clampText(stages.get(deal.stageId) ?? '', MORNING_BRIEFING_CAPS.dealStageMax),
        stageKind: 'open',
        amount: normalizeDealAmount(deal.amount),
        expectedClose: deal.expectedClose,
      });
    }
    dealsByParty.set(partyId, mapped);
  }

  for (const [agendaId, partyId] of partyByAgendaId) {
    out.set(agendaId, dealsByParty.get(partyId) ?? []);
    if (partiesWithMore.has(partyId)) more.add(agendaId);
  }
  return { deals: out, more };
}

export const morningMailContent = defineQuery({
  name: MORNING_MAIL_CONTENT_COMMAND,
  input: zMorningMailContentInput,
  access: ROLES,
  memberBriefing: { reads: ['crm.stage.list', 'crm.deal.get', 'crm.deal.list'] },
  handler: async (ctx, input): Promise<MorningBriefingContent> => {
    if (!ctx.memberBriefing) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ ngữ cảnh bản tin sáng mới được chạy truy vấn này');
    }
    const memberUserId = ctx.memberBriefing.memberUserId;
    const { rows: windowRows } = await sql<{
      window_from: Date;
      window_to: Date;
      today: string;
      vy_lines: boolean;
    }>`
      SELECT window_from, window_to, today::text AS today, vy_lines
      FROM ludy_meetings.morning_briefing_window(${input.day}::date)`.execute(ctx.trx);
    const window = windowRows[0];
    if (!window) {
      return zMorningBriefingContent.parse({ day: input.day, totalMeetings: 0, meetings: [] });
    }
    const { rows: connRows } = await sql<{ id: string }>`
      SELECT id FROM ludy_meetings.morning_briefing_active_connections() AS t(id)`.execute(ctx.trx);
    const connectionIds = connRows.map((r) => r.id);
    if (connectionIds.length === 0) {
      return zMorningBriefingContent.parse({ day: input.day, totalMeetings: 0, meetings: [] });
    }

    const agendaRows = await ctx.trx
      .selectFrom('ludy_meetings.calendar_agenda')
      .select(['id', 'external_id', 'title', 'starts_at', 'ends_at', 'time_zone', 'invitee_count', 'meeting_id', 'series_id'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', memberUserId)
      .where('connection_id', 'in', connectionIds)
      .where('all_day', '=', false)
      .where('rsvp_status', '<>', 'declined')
      .where('starts_at', '>=', new Date(window.window_from))
      .where('starts_at', '<', new Date(window.window_to))
      .orderBy('starts_at')
      .orderBy('id')
      .limit(MORNING_COUNT_MAX)
      .execute();

    const deduped = new Map<string, (typeof agendaRows)[number]>();
    for (const row of agendaRows) {
      const key = `${row.external_id}\0${new Date(row.starts_at).toISOString()}`;
      const existing = deduped.get(key);
      if (!existing || agendaLinkRank(row) > agendaLinkRank(existing)) {
        deduped.set(key, row);
      }
    }
    const uniqueAgenda = [...deduped.values()];
    const totalMeetings = Math.min(uniqueAgenda.length, MORNING_COUNT_MAX);
    const slice = uniqueAgenda.slice(0, MORNING_BRIEFING_CAPS.meetingsMax);
    if (slice.length === 0) {
      return zMorningBriefingContent.parse({ day: input.day, totalMeetings: 0, meetings: [] });
    }

    const now = clockNow(ctx);
    const todayVn = vnDay(now);
    const linkedMeetingIds = [...new Set(slice.flatMap((r) => (r.meeting_id !== null ? [r.meeting_id] : [])))];
    const readableMeetingRows =
      linkedMeetingIds.length === 0
        ? []
        : await ctx.trx
            .selectFrom('ludy_meetings.meeting')
            .select([
              'id',
              'recorder_user_id',
              'series_id',
              sql<string | null>`text_retention_date::text`.as('text_day'),
              sql<Date>`coalesce(started_at, created_at)`.as('at'),
            ])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', linkedMeetingIds)
            .orderBy('id')
            .limit(linkedMeetingIds.length)
            .execute();
    const readableMeetingsById = new Map<string, { id: string; recorderUserId: string; seriesId: string | null; at: Date }>();
    for (const m of readableMeetingRows) {
      if (m.text_day !== null && dayText(m.text_day) <= todayVn) continue;
      readableMeetingsById.set(m.id, {
        id: m.id,
        recorderUserId: m.recorder_user_id,
        seriesId: m.series_id,
        at: new Date(m.at),
      });
    }

    const seriesTargets: Array<{ agendaId: string; seriesId: string; beforeAt: Date; excludeId: string | null }> = [];
    for (const row of slice) {
      const readable = row.meeting_id !== null ? readableMeetingsById.get(row.meeting_id) ?? null : null;
      const seriesId = readable?.seriesId ?? row.series_id;
      if (seriesId !== null) {
        seriesTargets.push({
          agendaId: row.id,
          seriesId,
          beforeAt: readable ? readable.at : new Date(row.starts_at),
          excludeId: readable?.id ?? null,
        });
      }
    }
    const previousRows =
      seriesTargets.length === 0
        ? []
        : (
            await sql<{ agenda_id: string; previous_meeting_id: string }>`
              SELECT q.agenda_id, p.id AS previous_meeting_id
              FROM ROWS FROM (
                pg_catalog.unnest(${sql.val(seriesTargets.map((s) => s.agendaId))}::uuid[]),
                pg_catalog.unnest(${sql.val(seriesTargets.map((s) => s.seriesId))}::uuid[]),
                pg_catalog.unnest(${sql.val(seriesTargets.map((s) => s.beforeAt.toISOString()))}::timestamptz[]),
                pg_catalog.unnest(${sql.val(seriesTargets.map((s) => s.excludeId))}::uuid[])
              ) AS q(agenda_id, series_id, before_at, exclude_id)
              CROSS JOIN LATERAL (
                SELECT m.id
                FROM ludy_meetings.meeting m
                WHERE m.org_id = ${ctx.orgId}::uuid
                  AND m.series_id = q.series_id
                  AND coalesce(m.started_at, m.created_at) < q.before_at
                  AND (m.text_retention_date IS NULL OR m.text_retention_date > ${todayVn}::date)
                  AND (q.exclude_id IS NULL OR m.id <> q.exclude_id)
                ORDER BY coalesce(m.started_at, m.created_at) DESC, m.id DESC
                LIMIT 1
              ) AS p`.execute(ctx.trx)
          ).rows;
    const previousByAgendaId = new Map(previousRows.map((r) => [r.agenda_id, r.previous_meeting_id]));

    const readableMeetingIds = [...readableMeetingsById.keys()];
    const readerRows =
      readableMeetingIds.length === 0
        ? []
        : (
            await sql<{ meeting_id: string; user_id: string; total_readers: number | string }>`
              SELECT m_ids.meeting_id, r.user_id, c.total_readers
              FROM pg_catalog.unnest(${sql.val(readableMeetingIds)}::uuid[]) WITH ORDINALITY AS m_ids(meeting_id, ord)
              CROSS JOIN LATERAL (
                SELECT pg_catalog.count(*)::integer AS total_readers
                FROM (
                  SELECT 1
                  FROM ludy_meetings.meeting_reader mr_count
                  WHERE mr_count.org_id = ${ctx.orgId}::uuid
                    AND mr_count.meeting_id = m_ids.meeting_id
                  LIMIT ${MORNING_BRIEFING_READ_LIMITS.readersCountCap}
                ) AS capped
              ) AS c
              CROSS JOIN LATERAL (
                SELECT mr.user_id
                FROM ludy_meetings.meeting_reader mr
                WHERE mr.org_id = ${ctx.orgId}::uuid
                  AND mr.meeting_id = m_ids.meeting_id
                ORDER BY mr.user_id
                LIMIT ${MORNING_BRIEFING_READ_LIMITS.readersPerMeeting}
              ) AS r
              ORDER BY m_ids.ord, r.user_id`.execute(ctx.trx)
          ).rows;
    const userIdsByMeeting = new Map<string, Set<string>>();
    const fetchedReadersByMeeting = new Map<string, number>();
    const totalReadersByMeeting = new Map<string, number>();
    for (const [id, m] of readableMeetingsById) {
      userIdsByMeeting.set(id, new Set([m.recorderUserId]));
    }
    for (const r of readerRows) {
      userIdsByMeeting.get(r.meeting_id)?.add(r.user_id);
      fetchedReadersByMeeting.set(r.meeting_id, (fetchedReadersByMeeting.get(r.meeting_id) ?? 0) + 1);
      if (!totalReadersByMeeting.has(r.meeting_id)) {
        const parsedTotal = typeof r.total_readers === 'number' ? r.total_readers : Number.parseInt(String(r.total_readers), 10);
        if (Number.isFinite(parsedTotal) && parsedTotal >= 0) totalReadersByMeeting.set(r.meeting_id, parsedTotal);
      }
    }
    const allReaderUserIds = [...new Set([...userIdsByMeeting.values()].flatMap((set) => [...set]))];
    const dirRows =
      allReaderUserIds.length === 0
        ? []
        : (
            await sql<{ user_id: string; display_name: string | null }>`
              SELECT user_id, display_name
              FROM ludy_kernel.member_briefing_directory
              WHERE user_id = ANY (${allReaderUserIds}::uuid[])`.execute(ctx.trx)
          ).rows;
    const nameByUserId = new Map<string, string>();
    for (const d of dirRows) {
      if (!d.display_name) continue;
      const cleaned = clampText(d.display_name, MORNING_BRIEFING_CAPS.nameMax);
      if (cleaned !== '') nameByUserId.set(d.user_id, cleaned);
    }

    const previousMeetingIds = [...new Set(previousByAgendaId.values())];
    // meeting_result_stage_uq UNIQUE (org_id, meeting_id, stage) guarantees at most one published row per meeting.
    const resultsLimit = Math.min(previousMeetingIds.length, MORNING_BRIEFING_READ_LIMITS.resultsMax);
    const resultRows =
      previousMeetingIds.length === 0
        ? []
        : await ctx.trx
            .selectFrom('ludy_meetings.meeting_result')
            .select(['meeting_id', 'decisions'])
            .where('org_id', '=', ctx.orgId)
            .where('meeting_id', 'in', previousMeetingIds)
            .where('stage', '=', 'published')
            .orderBy('meeting_id')
            .orderBy('id')
            .limit(resultsLimit)
            .execute();
    const decisionsByMeeting = new Map<string, string[]>();
    // The decisions past the cap are counted and not kept (#7528), so the mail can say how many it left out.
    const decisionsCutByMeeting = new Map<string, number>();
    for (const r of resultRows) {
      const list = decisionsByMeeting.get(r.meeting_id) ?? [];
      const raw = Array.isArray(r.decisions) ? (r.decisions as unknown[]) : [];
      const scanLimit = Math.min(raw.length, MORNING_BRIEFING_READ_LIMITS.decisionsJsonbMax);
      for (let i = 0; i < scanLimit; i += 1) {
        const d = raw[i];
        if (typeof d !== 'string') continue;
        const cleaned = clampText(d, MORNING_BRIEFING_CAPS.decisionTextMax);
        if (cleaned === '') continue;
        if (list.length < MORNING_BRIEFING_CAPS.decisionsPerMeetingMax) list.push(cleaned);
        else decisionsCutByMeeting.set(r.meeting_id, (decisionsCutByMeeting.get(r.meeting_id) ?? 0) + 1);
      }
      decisionsByMeeting.set(r.meeting_id, list);
    }

    const actionItemRows =
      previousMeetingIds.length === 0
        ? []
        : (
            await sql<{ id: string; meeting_id: string; title: string }>`
              SELECT a.id, m_ids.meeting_id, a.title
              FROM pg_catalog.unnest(${sql.val(previousMeetingIds)}::uuid[]) WITH ORDINALITY AS m_ids(meeting_id, ord)
              CROSS JOIN LATERAL (
                SELECT ai.id, ai.title, ai.transcript_seconds, ai.created_at
                FROM ludy_meetings.action_item ai
                WHERE ai.org_id = ${ctx.orgId}::uuid
                  AND ai.meeting_id = m_ids.meeting_id
                  AND ai.stage = 'published'
                  AND ai.status <> 'dismissed'
                ORDER BY ai.transcript_seconds, ai.created_at, ai.id
                LIMIT ${MORNING_BRIEFING_READ_LIMITS.actionItemsPerMeeting}
              ) AS a
              ORDER BY m_ids.ord, a.transcript_seconds, a.created_at, a.id`.execute(ctx.trx)
          ).rows;
    const flagRows =
      previousMeetingIds.length === 0 || actionItemRows.length === 0
        ? []
        : (
            await sql<{
              action_item_id: string;
              is_open: boolean;
              is_overdue: boolean;
              is_mine: boolean;
              due_on: string | null;
            }>`
              SELECT action_item_id, is_open, is_overdue, is_mine, due_on::text AS due_on
              FROM ludy_meetings.morning_briefing_task_flags(${previousMeetingIds}::uuid[], ${window.today}::date)`.execute(ctx.trx)
          ).rows;
    const flagsByItemId = new Map(flagRows.map((f) => [f.action_item_id, f]));
    const openItemsByMeeting = new Map<string, MorningBriefingOpenItem[]>();
    const openItemsCutByMeeting = new Map<string, number>();
    for (const item of actionItemRows) {
      const list = openItemsByMeeting.get(item.meeting_id) ?? [];
      const flag = flagsByItemId.get(item.id);
      if (!flag || !flag.is_open) continue;
      const text = clampText(item.title, MORNING_BRIEFING_CAPS.actionItemTextMax);
      if (text === '') continue;
      // An open item past the cap is counted and not kept (#7528).
      if (list.length >= MORNING_BRIEFING_CAPS.actionItemsPerMeetingMax) {
        openItemsCutByMeeting.set(item.meeting_id, (openItemsCutByMeeting.get(item.meeting_id) ?? 0) + 1);
        continue;
      }
      list.push({
        text,
        dueOn: flag.due_on,
        overdue: flag.is_overdue,
        mine: flag.is_mine,
      });
      openItemsByMeeting.set(item.meeting_id, list);
    }

    const allMeetingIds = [...new Set([...readableMeetingIds, ...previousMeetingIds])];
    const slicePairs = slice.map((row) => ({
      agendaId: row.id,
      readableMeetingId: row.meeting_id !== null && readableMeetingsById.has(row.meeting_id) ? row.meeting_id : null,
      previousMeetingId: previousByAgendaId.get(row.id) ?? null,
    }));
    const { deals: dealsByAgendaId, more: moreDealsAgendaIds } = await loadBriefingDeals(ctx, slicePairs, allMeetingIds);

    const vyLinesByMeeting = new Map<string, string[]>();
    if (window.vy_lines && allMeetingIds.length > 0) {
      const boundedVyMeetingIds = allMeetingIds.slice(0, MORNING_BRIEFING_READ_LIMITS.vyRowsMax);
      // Bounded per meeting (LIMIT 1 latest non-expired row per meeting, matching morning_brief_lines_user_meeting_uq).
      const vyRows = (
        await sql<{ meeting_id: string; lines: unknown }>`
          SELECT m_ids.meeting_id, b.lines
          FROM pg_catalog.unnest(${sql.val(boundedVyMeetingIds)}::uuid[]) WITH ORDINALITY AS m_ids(meeting_id, ord)
          CROSS JOIN LATERAL (
            SELECT bl.lines, bl.expires_at, bl.id
            FROM ludy_meetings.morning_brief_lines bl
            WHERE bl.org_id = ${ctx.orgId}::uuid
              AND bl.user_id = ${memberUserId}::uuid
              AND bl.meeting_id = m_ids.meeting_id
              AND bl.expires_at > ${now}::timestamptz
            ORDER BY bl.expires_at DESC, bl.id
            LIMIT ${MORNING_BRIEFING_READ_LIMITS.vyRowsPerMeeting}
          ) AS b
          ORDER BY m_ids.ord, b.expires_at DESC, b.id`.execute(ctx.trx)
      ).rows;
      for (const vyRow of vyRows) {
        const raw = Array.isArray(vyRow.lines) ? (vyRow.lines as unknown[]) : [];
        const cleaned: string[] = [];
        const scanLimit = Math.min(raw.length, MORNING_BRIEFING_READ_LIMITS.vyLinesJsonbMax);
        for (let i = 0; i < scanLimit && cleaned.length < MORNING_BRIEFING_CAPS.vyLinesPerMeetingMax; i += 1) {
          const line = raw[i];
          if (typeof line !== 'string') continue;
          const text = clampText(line, MORNING_BRIEFING_CAPS.vyLineTextMax);
          if (text !== '') cleaned.push(text);
        }
        if (cleaned.length > 0 && !vyLinesByMeeting.has(vyRow.meeting_id)) vyLinesByMeeting.set(vyRow.meeting_id, cleaned);
      }
    }

    let vyMeetingsUsed = 0;
    const meetings: MorningBriefingMeeting[] = slice.map((row) => {
      const readableMeetingId = row.meeting_id !== null && readableMeetingsById.has(row.meeting_id) ? row.meeting_id : null;
      const previousMeetingId = previousByAgendaId.get(row.id) ?? null;

      let readerNames: string[] = [];
      let extraReadersCount = 0;
      if (readableMeetingId !== null) {
        const names = [
          ...new Set(
            [...(userIdsByMeeting.get(readableMeetingId) ?? [])]
              .map((uid) => nameByUserId.get(uid) ?? '')
              .filter((name) => name !== ''),
          ),
        ].sort((a, b) => a.localeCompare(b, 'vi') || (a < b ? -1 : a > b ? 1 : 0));
        const fetchedReaders = fetchedReadersByMeeting.get(readableMeetingId) ?? 0;
        const totalReaders = totalReadersByMeeting.get(readableMeetingId) ?? fetchedReaders;
        const unfetchedReaders = Math.max(0, totalReaders - fetchedReaders);
        readerNames = names.slice(0, MORNING_BRIEFING_CAPS.orgNamesMax);
        extraReadersCount = Math.min(
          Math.max(0, names.length - MORNING_BRIEFING_CAPS.orgNamesMax) + unfetchedReaders,
          MORNING_COUNT_MAX,
        );
      }

      let vyLines: string[] | undefined;
      if (window.vy_lines && vyMeetingsUsed < MORNING_BRIEFING_CAPS.vyMeetingsMax) {
        const key = readableMeetingId ?? previousMeetingId;
        const candidateLines =
          (key ? vyLinesByMeeting.get(key) : undefined) ??
          (readableMeetingId && previousMeetingId ? vyLinesByMeeting.get(previousMeetingId) : undefined);
        if (candidateLines && candidateLines.length > 0) {
          vyLines = candidateLines;
          vyMeetingsUsed += 1;
        }
      }

      return {
        id: readableMeetingId ?? row.id,
        path: readableMeetingId ? `${input.orgPrefix}/meetings/${readableMeetingId}` : `${input.orgPrefix}/meetings/record`,
        title: clampText(row.title, MORNING_BRIEFING_CAPS.titleMax),
        startAt: new Date(row.starts_at).toISOString(),
        endAt: new Date(row.ends_at).toISOString(),
        timeZone: safeTimeZone(row.time_zone),
        inviteeCount: Math.min(Math.max(0, row.invitee_count), MORNING_COUNT_MAX),
        readerNames,
        extraReadersCount,
        previousDecisions: previousMeetingId ? (decisionsByMeeting.get(previousMeetingId) ?? []) : [],
        openItems: previousMeetingId ? (openItemsByMeeting.get(previousMeetingId) ?? []) : [],
        deals: dealsByAgendaId.get(row.id) ?? [],
        ...(previousMeetingId && (decisionsCutByMeeting.get(previousMeetingId) ?? 0) > 0 ? { moreDecisions: Math.min(decisionsCutByMeeting.get(previousMeetingId) as number, MORNING_COUNT_MAX) } : {}),
        ...(previousMeetingId && (openItemsCutByMeeting.get(previousMeetingId) ?? 0) > 0 ? { moreOpenItems: Math.min(openItemsCutByMeeting.get(previousMeetingId) as number, MORNING_COUNT_MAX) } : {}),
        ...(moreDealsAgendaIds.has(row.id) ? { moreDeals: 1 } : {}),
        ...(vyLines ? { vyLines } : {}),
      };
    });

    return zMorningBriefingContent.parse({
      day: input.day,
      totalMeetings,
      meetings,
    });
  },
});

export const morningCommands = [morningSet, morningNotice];
export const morningQueries = [morningGet, morningMailContent];
