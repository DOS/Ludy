// SPDX-License-Identifier: AGPL-3.0-only
// Vy's brief before a meeting, the module's side (#3543, plan docs/plan/meetings.md row L7, builds on the series of #3542). It reads no private Vy result row: the facts are read by code in the
// member's own transaction, and the start of the run is the member's own click.
//
// meetings.brief.facts    for a meeting the member reads, or a calendar event of their own agenda that is not recorded yet: the published decisions of the previous meeting of the series (only when the
//                         member reads it: row security, the same pick as the open items of #3542), the series' open items, the customer linked to the meeting (else to the previous meeting) and that
//                         customer's open deals with their stage, read through the CRM module's own queries (crm.deal.list and crm.stage.list: no table of another line is read). Nothing is stored. With no
//                         decision, no open item and no open deal the answer says `empty` and the page shows no brief.
// meetings.brief.status   whether Vy may write the few sentences now (the same switches as asking across meetings); the facts above work with AI off.
// meetings.brief.start    starts the member's own Vy run for one brief (the kernel's run.start checks vy.use, the kill switches and the budget).
// The model call, the checks of its sentences and the counts-only result row are in apps/kernel (member-vy-ports.ts) and packages/agent (member-vy/meeting-brief.ts).
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  AGENDA_LIST_MAX,
  BRIEF_DEALS_MAX,
  BRIEF_DECISIONS_MAX,
  BRIEF_ITEMS_MAX,
  DAILY_BRIEF_MEETINGS_MAX,
  SIGNAL_PARTIAL_VIEW_CODE,
  zAskStarted,
  zBriefEmpty,
  zBriefFacts,
  zBriefStatus,
  zBriefTarget,
  zDailyBriefFacts,
  zDailyBriefFactsInput,
  zDailyBriefStoreLinesInput,
  type BriefCustomerSummaryOutput,
  type BriefDeal,
  type BriefFacts,
  type BriefReceivable,
  type BriefSign,
  type BriefSignSummaryOutput,
  type BriefStatus,
  type BriefSupplier,
  type BriefSupplierSummaryOutput,
  type DailyBriefFacts,
  type DailyBriefItem,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type Lookup, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { openItemsOf, previousMeetingOf } from './series.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { ROLES, clockNow, openMeeting, stripUnsafeUnicode, userOf } from './transcript.ts';

export const BRIEF_FEATURE = 'meetings.brief';
export const BRIEF_LINKS_SCAN_MAX = 100;
export const BRIEF_PARTIES_BATCH_MAX = 50;
export const BRIEF_DEAL_PROBES_MAX = 20;
export const BRIEF_START_LOCK_PREFIX = 'meetings.brief.start';
export const BRIEF_STORE_LINES_LOCK_PREFIX = 'meetings.brief.store_lines';

type Trx = QueryContext['trx'];
type BriefClockCtx = { trx: Trx; orgId: string; now?: Date | undefined };
type BriefReadCtx = { trx: Trx; orgId: string; query: QueryContext['query']; now?: Date | undefined };

/** Canonical case-folded advisory lock key serializing concurrent `meetings.brief.start` calls per (org, user). */
export function briefStartLockKey(orgId: string, userId: string): string {
  return `${BRIEF_START_LOCK_PREFIX}:${orgId.trim().toLowerCase()}:${userId.trim().toLowerCase()}`;
}

/** Canonical case-folded advisory lock key serializing concurrent `meetings.brief.store_lines` calls per (org, user, meeting). */
export function briefStoreLinesLockKey(orgId: string, userId: string, meetingId: string): string {
  return `${BRIEF_STORE_LINES_LOCK_PREFIX}:${orgId.trim().toLowerCase()}:${userId.trim().toLowerCase()}:${meetingId.trim().toLowerCase()}`;
}

async function lockBriefStart(trx: Trx, orgId: string, userId: string): Promise<void> {
  const key = briefStartLockKey(orgId, userId);
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

async function lockBriefStoreLines(trx: Trx, orgId: string, userId: string, meetingId: string): Promise<void> {
  const key = briefStoreLinesLockKey(orgId, userId, meetingId);
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

/** Case-normalizes and deduplicates UUID lists while preserving first-seen order. */
export function dedupeUuidList(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const normalized = raw.trim().toLowerCase();
    if (normalized === '' || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

/** Parses a Date or ISO timestamp string into a finite Date, throwing registered DomainError('INVALID', 400) otherwise. */
export function parseFiniteTimestamp(raw: unknown, message: string): Date {
  const parsed = raw instanceof Date ? raw : typeof raw === 'string' && raw.trim() !== '' ? new Date(raw) : new Date(Number.NaN);
  if (!Number.isFinite(parsed.getTime())) {
    throw new DomainError('INVALID', 400, message);
  }
  return parsed;
}

/** Safely converts a Date or ISO timestamp string to an ISO string, returning null for non-finite or unparseable values. */
export function safeOptionalIso(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  const parsed = raw instanceof Date ? raw : typeof raw === 'string' && raw.trim() !== '' ? new Date(raw) : new Date(Number.NaN);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

/** Normalizes zero/signed-zero/blank decimal amount strings to null while preserving trimmed non-zero decimal strings. */
export function normalizeDealAmount(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '' || /^[+-]?0+(?:\.0+)?$/.test(trimmed)) return null;
  return trimmed;
}

// The meeting or the calendar event the brief is for: its series, when it starts (the previous meeting is the latest one before that) and the meeting itself when it is recorded.
async function targetOf(ctx: BriefClockCtx, target: { meetingId: string | null; agendaId: string | null }): Promise<{ meetingId: string | null; seriesId: string | null; at: Date }> {
  const now = clockNow(ctx);
  if (target.meetingId !== null) {
    await openMeeting(ctx.trx, ctx.orgId, target.meetingId, now);
    const row = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['series_id', sql<Date | string>`coalesce(started_at, created_at)`.as('at')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', target.meetingId)
      .executeTakeFirst();
    if (!row) throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    return { meetingId: target.meetingId, seriesId: row.series_id, at: parseFiniteTimestamp(row.at, 'Meeting has an invalid timestamp') };
  }
  if (target.agendaId === null) {
    throw new DomainError('AGENDA_NOT_FOUND', 404, 'That calendar event is not in your calendar any more');
  }
  // A calendar event is the member's own: row security shows no other member's.
  const event = await ctx.trx
    .selectFrom('ludy_meetings.calendar_agenda')
    .select(['series_id', 'starts_at', 'meeting_id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', target.agendaId)
    .executeTakeFirst();
  if (!event) throw new DomainError('AGENDA_NOT_FOUND', 404, 'That calendar event is not in your calendar any more');
  let meetingId = event.meeting_id;
  if (meetingId !== null) {
    try {
      await openMeeting(ctx.trx, ctx.orgId, meetingId, now);
    } catch (error) {
      if (error instanceof DomainError && error.code === 'MEETING_NOT_FOUND') {
        meetingId = null;
      } else {
        throw error;
      }
    }
  }
  return { meetingId, seriesId: event.series_id, at: parseFiniteTimestamp(event.starts_at, 'Calendar event has an invalid start time') };
}

export const briefFacts = defineQuery({
  name: 'meetings.brief.facts',
  input: zBriefTarget,
  access: ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<BriefFacts> => {
    userOf(ctx.actor);
    return briefFactsOf(ctx, input);
  },
});

/**
 * The facts of one brief, read in the caller's own transaction (row security on every one): shared by `meetings.brief.facts` and the Today view (#3955), so a day's briefs are exactly the briefs the member would open
 * one by one. Throws MEETING_NOT_FOUND for a meeting the caller does not read and AGENDA_NOT_FOUND for a calendar event that is not in their agenda.
 */
export async function briefFactsOf(ctx: BriefReadCtx, input: { meetingId: string | null; agendaId: string | null }, stageNames: StageNames = stageNamesOnce(ctx)): Promise<BriefFacts> {
  const { brief } = await briefFactsWithPartyVersion(ctx, input, stageNames);
  return brief;
}

function isForbiddenOrPartial(error: unknown): boolean {
  return error instanceof DomainError && (error.code === 'FORBIDDEN' || error.code === 'MODULE_OFF' || error.code === SIGNAL_PARTIAL_VIEW_CODE);
}

async function supplierSummaryOf(ctx: { query: QueryContext['query'] }, partyId: string): Promise<BriefSupplier | null> {
  try {
    const res = await ctx.query<BriefSupplierSummaryOutput>('finance.supplier.brief_summary', { partyId });
    return res.status === 'ok' ? res.value.supplier : null;
  } catch (error) {
    if (isForbiddenOrPartial(error)) {
      return null;
    }
    throw error;
  }
}

async function receivableSummaryOf(ctx: { query: QueryContext['query'] }, partyId: string): Promise<BriefReceivable | null> {
  try {
    const res = await ctx.query<BriefCustomerSummaryOutput>('finance.customer.brief_summary', { partyId });
    return res.status === 'ok' ? res.value.receivable : null;
  } catch (error) {
    if (isForbiddenOrPartial(error)) {
      return null;
    }
    throw error;
  }
}

async function signSummaryOf(ctx: { query: QueryContext['query'] }, partyId: string): Promise<BriefSign | null> {
  try {
    const res = await ctx.query<BriefSignSummaryOutput>('sign.party.brief_summary', { partyId });
    return res.status === 'ok' ? res.value.sign : null;
  } catch (error) {
    if (isForbiddenOrPartial(error)) {
      return null;
    }
    throw error;
  }
}

async function briefFactsWithPartyVersion(
  ctx: BriefReadCtx,
  input: { meetingId: string | null; agendaId: string | null },
  stageNames: StageNames,
  includeSupplier = true,
  includeReceivable = true,
  includeSign = true,
): Promise<{ brief: BriefFacts; partyVersion: number | null; digestDecisions: string[] }> {
  const now = clockNow(ctx);
  const target = await targetOf({ trx: ctx.trx, orgId: ctx.orgId, now }, input);
  const previous = target.seriesId === null ? undefined : await previousMeetingOf(ctx.trx, ctx.orgId, target.seriesId, target.at, target.meetingId, now);
  const previousAt = previous ? parseFiniteTimestamp(previous.at, 'Previous meeting has an invalid timestamp') : null;
  let decisions: string[] = [];
  let digestDecisions: string[] = [];
  let items: BriefFacts['items'] = [];
  // What the caps left out (#7309), told to the page so a cut list is not read as the whole list.
  let omittedDecisions = 0;
  let omittedItems = 0;
  if (previous) {
    // Published decisions only, read under the caller's own row security (a published result is read by the readers of its meeting).
    const result = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select('decisions')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', previous.id)
      .where('stage', '=', 'published')
      .orderBy('created_at')
      .orderBy('id')
      .limit(1)
      .executeTakeFirst();
    const allDecisions = sourceDecisionsOf(result?.decisions);
    decisions = allDecisions.slice(0, BRIEF_DECISIONS_MAX);
    omittedDecisions = allDecisions.length - decisions.length;
    digestDecisions = rawDigestDecisionsOf(result?.decisions);
    const openItems = await openItemsOf(ctx.trx, ctx.orgId, previous.id);
    items = openItems.slice(0, BRIEF_ITEMS_MAX);
    omittedItems = openItems.length - items.length;
  }
  const { customer, partyVersion, deals, moreDeals } = await customerOfWithVersion(ctx, target.meetingId, previous?.id ?? null, stageNames);
  const supplier = includeSupplier && customer !== null ? await supplierSummaryOf(ctx, customer.partyId) : null;
  const receivable = includeReceivable && customer !== null ? await receivableSummaryOf(ctx, customer.partyId) : null;
  const sign = includeSign && customer !== null ? await signSummaryOf(ctx, customer.partyId) : null;
  const brief = zBriefFacts.parse({
    previous: previous && previousAt ? { meetingId: previous.id, title: previous.title, startedAt: previousAt.toISOString() } : null,
    decisions,
    items,
    customer,
    deals,
    supplier,
    receivable,
    sign,
    empty: decisions.length === 0 && items.length === 0 && deals.length === 0 && supplier === null && receivable === null && sign === null,
    // Only when something was cut: a brief that shows everything it has carries nothing here.
    ...(omittedDecisions > 0 || omittedItems > 0 || moreDeals ? { omitted: { decisions: omittedDecisions, items: omittedItems, moreDeals } } : {}),
  });
  return { brief, partyVersion, digestDecisions };
}

async function readablePartiesOf(
  trx: Trx,
  orgId: string,
  partyIds: readonly string[],
): Promise<Map<string, { id: string; name: string; version: number }>> {
  const uniqueIds = dedupeUuidList(partyIds).slice(0, BRIEF_LINKS_SCAN_MAX);
  if (uniqueIds.length === 0) return new Map();
  const result = new Map<string, { id: string; name: string; version: number }>();
  for (let i = 0; i < uniqueIds.length; i += BRIEF_PARTIES_BATCH_MAX) {
    const batch = uniqueIds.slice(i, i + BRIEF_PARTIES_BATCH_MAX);
    const rows = await trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'name', 'version'])
      .where('org_id', '=', orgId)
      .where('id', 'in', batch)
      .where('erased_at', 'is', null)
      .limit(batch.length)
      .execute();
    for (const r of rows) {
      result.set(r.id.toLowerCase(), r);
    }
  }
  return result;
}

// The customer linked to the meeting, else to the previous meeting of the series (a party link, else the party of a linked deal), and that customer's open deals with their stage. A party is read under the
// caller's own policy; the deals and the stage names come from the CRM module's queries, which answer `not_installed` where the deployment has no CRM (then the customer is shown with no deals).
async function customerOfWithVersion(
  ctx: { trx: Trx; orgId: string; query: QueryContext['query'] },
  meetingId: string | null,
  previousId: string | null,
  stageNames: StageNames,
): Promise<{ customer: { partyId: string; name: string } | null; partyVersion: number | null; deals: BriefDeal[]; moreDeals: boolean }> {
  const none = { customer: null, partyVersion: null, deals: [], moreDeals: false };
  const triedParties = new Set<string>();
  const triedDeals = new Set<string>();
  const seenMeetings = new Set<string>();
  let crmInstalled = true;
  let dealProbes = 0;
  for (const id of [meetingId, previousId]) {
    if (id === null) continue;
    const meetingKey = id.toLowerCase();
    if (seenMeetings.has(meetingKey)) continue;
    seenMeetings.add(meetingKey);
    const links = await ctx.trx
      .selectFrom('ludy_meetings.meeting_link')
      .select(['party_id', 'deal_id'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', id)
      .where((eb) => eb.or([eb('party_id', 'is not', null), eb('deal_id', 'is not', null)]))
      .orderBy('created_at')
      .orderBy('id')
      .limit(BRIEF_LINKS_SCAN_MAX)
      .execute();
    const candidatePartyIds: string[] = [];
    for (const link of links) {
      if (link.party_id === null) continue;
      const partyKey = link.party_id.toLowerCase();
      if (triedParties.has(partyKey)) continue;
      triedParties.add(partyKey);
      candidatePartyIds.push(link.party_id);
    }
    for (let i = 0; i < candidatePartyIds.length; i += BRIEF_PARTIES_BATCH_MAX) {
      const batch = candidatePartyIds.slice(i, i + BRIEF_PARTIES_BATCH_MAX);
      // A party the caller may not read or that was erased is no customer for them; duplicate_of is intentionally not filtered so legacy links to merged parties still resolve.
      const parties = await readablePartiesOf(ctx.trx, ctx.orgId, batch);
      for (const candidateId of batch) {
        const party = parties.get(candidateId.toLowerCase());
        if (!party) continue;
        const { deals, more } = await openDealsOf(ctx, party.id, stageNames);
        return { customer: { partyId: party.id, name: party.name }, partyVersion: party.version, deals, moreDeals: more };
      }
    }
    if (!crmInstalled || dealProbes >= BRIEF_DEAL_PROBES_MAX) continue;
    for (const link of links) {
      if (link.deal_id === null) continue;
      const dealKey = link.deal_id.toLowerCase();
      if (triedDeals.has(dealKey)) continue;
      if (dealProbes >= BRIEF_DEAL_PROBES_MAX) break;
      triedDeals.add(dealKey);
      dealProbes += 1;
      let partyId: string | null = null;
      try {
        const deal = await ctx.query<{ partyId: string }>('crm.deal.get', { dealId: link.deal_id });
        if (deal.status === 'not_installed') {
          crmInstalled = false;
          break;
        }
        partyId = deal.value.partyId;
      } catch (error) {
        if (error instanceof DomainError && error.code === 'MODULE_OFF') {
          crmInstalled = false;
          break;
        }
        if ((error instanceof DomainError && error.code === 'DEAL_NOT_FOUND') || isForbiddenOrPartial(error)) {
          continue;
        }
        throw error;
      }
      if (partyId === null) continue;
      const partyKey = partyId.toLowerCase();
      if (triedParties.has(partyKey)) continue;
      triedParties.add(partyKey);
      const party = (await readablePartiesOf(ctx.trx, ctx.orgId, [partyId])).get(partyKey);
      if (!party) continue;
      const { deals, more } = await openDealsOf(ctx, party.id, stageNames);
      return { customer: { partyId: party.id, name: party.name }, partyVersion: party.version, deals, moreDeals: more };
    }
  }
  return none;
}

/** The names of the CRM stages by id, read when first asked for. */
export type StageNames = () => Promise<Map<string, string>>;

function crmStagesOnce(ctx: { query: QueryContext['query'] }): () => Promise<{ ok: boolean; names: Map<string, string> }> {
  let pending: Promise<{ ok: boolean; names: Map<string, string> }> | undefined;
  return () => {
    if (pending !== undefined) return pending;
    const run = (async () => {
      try {
        const stages = await ctx.query<Array<{ id: string; name: string }>>('crm.stage.list', {});
        return {
          ok: stages.status === 'ok',
          names: new Map(stages.status === 'ok' ? stages.value.map((s) => [s.id, s.name] as const) : []),
        };
      } catch (error) {
        if (isForbiddenOrPartial(error)) {
          return { ok: false, names: new Map<string, string>() };
        }
        throw error;
      }
    })();
    pending = run;
    run.catch(() => {
      if (pending === run) pending = undefined;
    });
    return run;
  };
}

/**
 * A reader of the CRM stage names that asks the CRM module at most once, however many times it is called: the Today view briefs up to 20 events in one transaction and the stages are the same for all of them.
 * Nothing is read until a brief has a deal to name (a day with no deal reads no stage). The module answers `not_installed` where the deployment has no CRM: no names then.
 */
export function stageNamesOnce(ctx: { query: QueryContext['query'] }): StageNames {
  const read = crmStagesOnce(ctx);
  return () => read().then((r) => r.names);
}

/** The first BRIEF_DEALS_MAX deals of a page of the CRM list, and whether there are more than those (the page holds more, or the CRM list has a cursor for the next one). */
export function capDeals<T>(items: readonly T[], next: unknown): { kept: T[]; more: boolean } {
  return { kept: items.slice(0, BRIEF_DEALS_MAX), more: items.length > BRIEF_DEALS_MAX || (next ?? null) !== null };
}

type OpenDealListResult = { items: Array<{ id: string; title: string; amount: string; stageId: string; expectedClose: string | null }>; next?: unknown };

// The open deals of the customer, the first BRIEF_DEALS_MAX, and whether there are more (the CRM list says so with its cursor: no second read, #7309).
async function openDealsOf(ctx: { query: QueryContext['query'] }, partyId: string, stageNames: StageNames): Promise<{ deals: BriefDeal[]; more: boolean }> {
  let listed: Lookup<OpenDealListResult>;
  try {
    listed = await ctx.query<OpenDealListResult>('crm.deal.list', { partyId, status: 'open', limit: BRIEF_DEALS_MAX });
  } catch (error) {
    if (isForbiddenOrPartial(error)) return { deals: [], more: false };
    throw error;
  }
  if (listed.status !== 'ok') return { deals: [], more: false };
  // No deal, no stage name to look up.
  if (listed.value.items.length === 0) return { deals: [], more: false };
  const names = await stageNames();
  const { kept, more } = capDeals(listed.value.items, listed.value.next);
  const deals = kept.map((d) => ({
    id: d.id,
    title: d.title,
    stage: names.get(d.stageId) ?? '',
    // A decimal string from the CRM module, kept as it is; a deal with no amount yet has "0" (or signed/padded zero).
    amount: normalizeDealAmount(d.amount),
    expectedClose: d.expectedClose,
  }));
  return { deals, more };
}

// Whether Vy may write the sentences now: the deployment's switch, the member's right to work with Vy, a kill switch of the org, the meetings module or the operator, and this month's budget of the org or
// the module. The kernel's run.start decides again at the click, so this is the answer for the button, not the gate. The expected cost is added by the route, which knows the prices.
export const briefStatus = defineQuery({
  name: 'meetings.brief.status',
  input: zBriefEmpty,
  access: ROLES,
  handler: async (ctx): Promise<BriefStatus> => {
    userOf(ctx.actor);
    const reason = await vyReason(ctx);
    return zBriefStatus.parse({ enabled: reason === null, reason, estimate: null });
  },
});

// Starts the member's own Vy run for one brief: any member with the deployment's switch on. The kernel's run.start then checks vy.use, the org, module and agent kill switches, the global ai switch and the
// budget, makes the member's Vy and this run, and binds the run to a fresh subject ('meetings.brief' and an id no screen sees). Nothing is read or sent here, and the run's result row will hold counts
// only (the route stores them), never a fact or a sentence.
export const briefStart = defineCommand({
  name: 'meetings.brief.start',
  input: zBriefEmpty,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx) => {
    const userId = userOf(ctx.actor);
    if (!isSummaryEnabled()) throw new DomainError('BRIEF_OFF', 422, 'Vy writing a brief is not turned on here');
    await lockBriefStart(ctx.trx, ctx.orgId, userId);
    if (!isSummaryEnabled()) throw new DomainError('BRIEF_OFF', 422, 'Vy writing a brief is not turned on here');
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', { feature: BRIEF_FEATURE, subjectType: BRIEF_FEATURE, subjectId: randomUUID() });
    ctx.audit({ runId: started.runId });
    return zAskStarted.parse({ runId: started.runId });
  },
});

const DAILY_BRIEF_SCAN_MAX = 20;

type SourceItemTuple = readonly [string, string, string, string, string, string, string];

// All the published decisions of a result, as text (the caller cuts them to BRIEF_DECISIONS_MAX and says how many it left out).
export function sourceDecisionsOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const cleaned = stripUnsafeUnicode(entry);
    if (cleaned === '') continue;
    out.push(cleaned);
  }
  return out;
}

// Raw published decision strings matching SQL ludy_meetings.morning_brief_lines_store (btrim on JS whitespace + FEFF, LIMIT BRIEF_DECISIONS_MAX)
// so morning_brief_digest_of stays in parity with stored JSONB rows even when a legacy decision holds leading/trailing spaces or NFD chars.
function rawDigestDecisionsOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((d): d is string => typeof d === 'string' && d.trim() !== '').slice(0, BRIEF_DECISIONS_MAX);
}

function uuidArraySql(ids: readonly string[]) {
  return ids.length > 0 ? sql`ARRAY[${sql.join(ids.map((id) => sql`${id}::uuid`))}]::uuid[]` : sql`ARRAY[]::uuid[]`;
}

function mapBriefLinesDefinerError(error: unknown): never {
  const msg = (error as { message?: string } | null)?.message ?? '';
  if (msg.includes('BRIEF_LINES_NOT_ELIGIBLE')) {
    throw new DomainError('BRIEF_LINES_NOT_ELIGIBLE', 403, 'Thành viên không còn đủ điều kiện nhận gợi ý buổi sáng');
  }
  // A meeting the member cannot read (#5799) answers like one that is missing: no word says which.
  if (msg.includes('BRIEF_LINES_MEETING_MISSING') || msg.includes('BRIEF_LINES_MEETING_NOT_READABLE')) {
    throw new DomainError('MEETING_NOT_FOUND', 404, 'Không tìm thấy cuộc họp');
  }
  if (msg.includes('BRIEF_LINES_INVALID') || msg.includes('BRIEF_LINES_EXPIRY_INVALID')) {
    const code = msg.includes('BRIEF_LINES_EXPIRY_INVALID') ? 'BRIEF_LINES_EXPIRY_INVALID' : 'BRIEF_LINES_INVALID';
    throw new DomainError(code, 422, 'Dữ liệu dòng chuẩn bị buổi sáng không hợp lệ');
  }
  throw error;
}

const agendaLinkRank = (row: { meeting_id: string | null; series_id: string | null }): number =>
  row.meeting_id !== null ? 2 : row.series_id !== null ? 1 : 0;

// Daily briefing facts for a member's own scheduled calendar window (#5073 Step 2b-1):
// queries ludy_meetings.calendar_agenda directly (calendar_connection RLS hides rows from member-scoped Vy),
// deduplicates identical provider occurrences across connections, and reuses briefFactsOf under the caller's RLS.
export const briefDailyFacts = defineQuery({
  name: 'meetings.brief.daily_facts',
  input: zDailyBriefFactsInput,
  access: ROLES,
  memberVy: { reads: ['crm.deal.get', 'crm.deal.list', 'crm.stage.list'] },
  handler: async (ctx, input): Promise<DailyBriefFacts> => {
    if (!ctx.memberVy) throw new DomainError('FORBIDDEN', 403, 'Chỉ Vy cá nhân mới được chạy truy vấn này');
    const fromDate = parseFiniteTimestamp(input.from, 'Invalid briefing window start');
    const toDate = parseFiniteTimestamp(input.to, 'Invalid briefing window end');
    if (fromDate.getTime() >= toDate.getTime()) {
      return zDailyBriefFacts.parse({ items: [] });
    }
    const connectionIds = input.connectionIds !== undefined ? dedupeUuidList(input.connectionIds) : undefined;
    if (connectionIds !== undefined && connectionIds.length === 0) {
      return zDailyBriefFacts.parse({ items: [] });
    }
    let query = ctx.trx
      .selectFrom('ludy_meetings.calendar_agenda')
      .select(['id', 'external_id', 'starts_at', 'meeting_id', 'series_id'])
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', ctx.memberVy.memberUserId)
      .where('all_day', '=', false)
      .where('rsvp_status', '<>', 'declined')
      .where('starts_at', '>=', fromDate)
      .where('starts_at', '<', toDate);
    if (connectionIds !== undefined) {
      query = query.where('connection_id', 'in', connectionIds);
    }
    if (input.agendaId !== undefined) {
      query = query.where('id', '=', input.agendaId);
    }
    const rows = await query.orderBy('starts_at').orderBy('id').limit(AGENDA_LIST_MAX).execute();

    const deduped = new Map<string, (typeof rows)[number] & { startsAtIso: string }>();
    for (const row of rows) {
      const startsAtIso = safeOptionalIso(row.starts_at);
      if (startsAtIso === null) continue;
      const key = `${row.external_id}\0${startsAtIso}`;
      const existing = deduped.get(key);
      if (!existing || agendaLinkRank(row) > agendaLinkRank(existing)) {
        deduped.set(key, { ...row, startsAtIso });
      }
    }

    const items: DailyBriefItem[] = [];
    const readStages = crmStagesOnce(ctx);
    const stageNames: StageNames = () => readStages().then((r) => r.names);
    for (const row of [...deduped.values()].slice(0, DAILY_BRIEF_SCAN_MAX)) {
      if (items.length >= DAILY_BRIEF_MEETINGS_MAX) break;
      let brief: BriefFacts;
      let partyVersion: number | null;
      let digestDecisions: string[];
      try {
        const res = await briefFactsWithPartyVersion(
          ctx,
          row.meeting_id !== null ? { meetingId: row.meeting_id, agendaId: null } : { meetingId: null, agendaId: row.id },
          stageNames,
          false,
          false,
          false,
        );
        brief = res.brief;
        partyVersion = res.partyVersion;
        digestDecisions = res.digestDecisions;
      } catch (error) {
        if (error instanceof DomainError && (error.code === 'MEETING_NOT_FOUND' || error.code === 'AGENDA_NOT_FOUND')) {
          continue;
        }
        throw error;
      }
      if (brief.empty) continue;

      const crmChecked = (await readStages()).ok;
      const itemIds = dedupeUuidList(brief.items.map((it) => it.id));
      let sourceItems: SourceItemTuple[] = [];
      if (brief.previous !== null && itemIds.length > 0) {
        const { rows: itemRows } = await sql<{
          id: string;
          title: string;
          who_drafted: string;
          when_drafted: string;
          status: string;
          task_status: string;
          task_due: string;
        }>`
          SELECT i.id::text AS id,
                 i.title,
                 COALESCE(i.who_drafted, '') AS who_drafted,
                 COALESCE(i.when_drafted, '') AS when_drafted,
                 i.status,
                 COALESCE(t.status, '') AS task_status,
                 COALESCE(pg_catalog.to_char(t.due AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), '') AS task_due
          FROM ludy_meetings.action_item i
          LEFT JOIN ludy_kernel.task t ON t.org_id = i.org_id AND t.id = i.task_id
          WHERE i.org_id = ${ctx.orgId}::uuid
            AND i.meeting_id = ${brief.previous.meetingId}::uuid
            AND i.stage = 'published'
            AND i.id = ANY (${uuidArraySql(itemIds)})
          ORDER BY i.transcript_seconds NULLS LAST, i.created_at, i.id`.execute(ctx.trx);
        sourceItems = itemRows.map((itemRow) => [
          itemRow.id,
          itemRow.title,
          itemRow.who_drafted,
          itemRow.when_drafted,
          itemRow.status,
          itemRow.task_status,
          itemRow.task_due,
        ]);
      }

      const dealsPayload = brief.deals.map((d) => [d.id, d.title, d.stage, d.amount, d.expectedClose ?? '']);
      const { rows: digestRows } = await sql<{ digest: string }>`
        SELECT pg_catalog.encode(
          ludy_meetings.morning_brief_digest_of(
            ${brief.previous?.meetingId ?? null}::uuid,
            ${brief.customer?.partyId ?? null}::uuid,
            ${partyVersion}::integer,
            ${crmChecked}::boolean,
            ${JSON.stringify(digestDecisions)}::jsonb,
            ${JSON.stringify(sourceItems)}::jsonb,
            ${brief.customer?.name ?? null}::text,
            ${JSON.stringify(dealsPayload)}::jsonb
          ),
          'hex'
        ) AS digest`.execute(ctx.trx);
      const sourceKey = digestRows[0]?.digest ?? '';

      items.push({
        agendaId: row.id,
        meetingId: row.meeting_id,
        startsAt: row.startsAtIso,
        brief,
        crmChecked,
        sourceKey,
      });
    }
    return zDailyBriefFacts.parse({ items });
  },
});

export const briefStoreLines = defineCommand({
  name: 'meetings.brief.store_lines',
  input: zDailyBriefStoreLinesInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<{ stored: boolean; lineCount: number }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới lưu được dòng chuẩn bị buổi sáng');
    }
    await lockBriefStoreLines(ctx.trx, ctx.orgId, input.userId, input.meetingId);
    const sourceItemIds = dedupeUuidList(input.sourceItemIds);
    let stored = false;
    try {
      const { rows } = await sql<{ stored: boolean }>`
        SELECT ludy_meetings.morning_brief_lines_store(
          ${ctx.orgId}::uuid,
          ${input.userId}::uuid,
          ${input.meetingId}::uuid,
          ${input.sourceMeetingId}::uuid,
          ${input.customerPartyId}::uuid,
          ${uuidArraySql(sourceItemIds)},
          ${input.checkCrm}::boolean,
          pg_catalog.decode(${input.sourceKey}, 'hex'),
          ${JSON.stringify(input.lines)}::jsonb,
          ${input.expiresAt}::timestamptz
        ) AS stored`.execute(ctx.trx);
      stored = rows[0]?.stored === true;
    } catch (error: unknown) {
      mapBriefLinesDefinerError(error);
    }
    if (!stored) {
      throw new DomainError('BRIEF_SOURCE_STALE', 409, 'Nguồn dữ liệu chuẩn bị buổi sáng đã thay đổi');
    }
    ctx.audit({ lineCount: input.lines.length });
    return { stored: true, lineCount: input.lines.length };
  },
});

export const briefCommands = [briefStart, briefStoreLines];
export const briefQueries = [briefFacts, briefDailyFacts, briefStatus];
