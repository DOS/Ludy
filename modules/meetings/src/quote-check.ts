// SPDX-License-Identifier: AGPL-3.0-only
// Vy checking a draft quote against the published minutes of the deal's meetings before sending (#6337, Proposal 3 on #932):
//   meetings.quote_check.status   readiness and dynamic token estimate for the draft quote card (auto_draft, vy.use, kill switch, budget, readable published meetings)
//   meetings.quote_check.facts    sensitive read of the draft quote (via crm.quote.get) and up to 3 newest readable published meetings on quote.dealId
//                                 (excluding drafts, contact_in_title items, expired text_retention_date, transcripts, notes, and meeting titles)
//   meetings.quote_check.start    R1 command that starts the member's own Vy run under meetings.quote_check; audits ids only.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  QUOTE_CHECK_CUT_MAX,
  QUOTE_CHECK_DECISIONS_MAX,
  QUOTE_CHECK_ITEMS_MAX,
  QUOTE_CHECK_LINE_CHARS_MAX,
  QUOTE_CHECK_MEETINGS_MAX,
  QUOTE_CHECK_OUTPUT_TOKENS,
  heldInSentSequence,
  zQuoteCheckFacts,
  zQuoteCheckInput,
  zQuoteCheckStarted,
  zQuoteCheckStatus,
  type Quote,
  type QuoteCheckFacts,
  type QuoteCheckMeeting,
  type QuoteCheckStatus,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { vnDay } from './retention.ts';
import { minuteFactsHeldBack, type MinuteFact } from './minute-facts.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { userOf } from './transcript.ts';

const QUOTE_CHECK_FEATURE = 'meetings.quote_check';
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
// Fixed UTF-8 byte overhead of the system instruction + nonce wrapper tags in `checkQuoteAgainstMinutes` (~1550 bytes).
const PROMPT_OVERHEAD_BYTES = 1600;

function clip(value: string, max: number): string {
  const cleaned = value.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  if (cleaned.length <= max) return cleaned;
  const end = cleaned.charCodeAt(max - 1) >= 0xd800 && cleaned.charCodeAt(max - 1) <= 0xdbff ? max - 1 : max;
  return cleaned.slice(0, end).trim();
}

type QuoteCheckItemRow = { id: string; title: string; who_drafted: string | null; when_drafted: string | null };

/**
 * The decisions (at most QUOTE_CHECK_DECISIONS_MAX) and action items (at most QUOTE_CHECK_ITEMS_MAX) of one meeting for the model, each cut, and how many the caps leave out (#7623). A decision or an item
 * that holds a contact detail, or holds one together with its neighbours (a number or an address broken over two or three of them, #9110), is left out and not counted as cut: it is held back, not capped.
 * The stored flag keeps an item out in SQL; the rule of today judges the title again (#8989), the raw one as well as the cut one. Pure.
 */
export function quoteCheckMeetingFacts(
  rawDecisions: readonly unknown[],
  rawItems: readonly QuoteCheckItemRow[],
): { decisions: QuoteCheckMeeting['decisions']; items: QuoteCheckMeeting['items']; cut: number } {
  const facts: Array<MinuteFact & { decision: number | null; item: QuoteCheckItemRow | null }> = [];
  rawDecisions.forEach((raw, i) => {
    if (typeof raw !== 'string') return;
    const shown = clip(raw, QUOTE_CHECK_LINE_CHARS_MAX);
    if (shown !== '') facts.push({ raw, shown, decision: i + 1, item: null });
  });
  for (const item of rawItems) {
    const shown = clip(item.title, QUOTE_CHECK_LINE_CHARS_MAX);
    if (shown !== '') facts.push({ raw: item.title, shown, decision: null, item });
  }
  const held = minuteFactsHeldBack(facts);
  const decisions: QuoteCheckMeeting['decisions'] = [];
  const items: QuoteCheckMeeting['items'] = [];
  let cut = 0;
  facts.forEach((fact, index) => {
    if (held[index]) return;
    if (fact.item === null) {
      if (decisions.length >= QUOTE_CHECK_DECISIONS_MAX) {
        cut += 1;
        return;
      }
      decisions.push({ index: fact.decision as number, text: fact.shown });
      return;
    }
    if (items.length >= QUOTE_CHECK_ITEMS_MAX) {
      cut += 1;
      return;
    }
    items.push({
      id: fact.item.id,
      title: fact.shown,
      who: clip(fact.item.who_drafted ?? '', 120),
      when: clip(fact.item.when_drafted ?? '', 120),
    });
  });
  // The caps have made the last decision and the first item neighbours that were never compared, and the owner and the date go to the model next to the title: the SENT sequence is judged again (#9110).
  const [guarded] = guardSentQuoteMinutes([{ meetingId: '', heldOn: '', decisions, items }]);
  return { decisions: guarded?.decisions ?? [], items: guarded?.items ?? [], cut };
}

/**
 * The meetings of the quote check as the model reads them, without any text that holds a contact detail alone or with its neighbours: in the order sent (meeting after meeting, each meeting's decisions then its
 * items, and for each item its title, its owner and its date as facts of their own, as the prompt gives them), so a number split between two meetings, between the last decision and the first item or between a title
 * and an owner is held too (#9110). A held decision or title takes its line out; a held owner or date is blanked (the item stays). A meeting left with nothing is left out. Pure.
 */
export function guardSentQuoteMinutes(meetings: readonly QuoteCheckMeeting[]): QuoteCheckMeeting[] {
  const texts: string[] = [];
  for (const meeting of meetings) {
    for (const decision of meeting.decisions) texts.push(decision.text);
    for (const item of meeting.items) texts.push(item.title, item.who, item.when);
  }
  const held = heldInSentSequence(texts);
  let at = 0;
  const out: QuoteCheckMeeting[] = [];
  for (const meeting of meetings) {
    const decisions = meeting.decisions.filter(() => held[at++] !== true);
    const items: QuoteCheckMeeting['items'] = [];
    for (const item of meeting.items) {
      const titleHeld = held[at++] === true;
      const who = held[at++] === true ? '' : item.who;
      const when = held[at++] === true ? '' : item.when;
      if (!titleHeld) items.push({ ...item, who, when });
    }
    if (decisions.length > 0 || items.length > 0) out.push({ ...meeting, decisions, items });
  }
  return out;
}

async function isConversationAutoDraftEnabled(ctx: Pick<QueryContext, 'query'>): Promise<boolean> {
  const res = await ctx.query<{ autoDraft: boolean }>('kernel.conversation.auto_draft', {});
  return res.status === 'ok' && res.value.autoDraft === true;
}

type QuoteLoadResult =
  | { ok: true; quote: Quote }
  | { ok: false; reason: 'no_crm' | 'not_draft' | 'stale' };

async function loadQuoteForCheck(
  ctx: Pick<QueryContext, 'query'>,
  quoteId: string,
  expectedVersion?: number,
): Promise<QuoteLoadResult> {
  let res;
  try {
    res = await ctx.query<Quote>('crm.quote.get', { quoteId });
  } catch (error: unknown) {
    if (error instanceof DomainError && error.code === 'MODULE_OFF') {
      return { ok: false, reason: 'no_crm' };
    }
    throw error;
  }
  if (res.status !== 'ok') {
    return { ok: false, reason: 'no_crm' };
  }
  if (res.value.status !== 'draft') {
    return { ok: false, reason: 'not_draft' };
  }
  if (expectedVersion !== undefined && res.value.version !== expectedVersion) {
    return { ok: false, reason: 'stale' };
  }
  return { ok: true, quote: res.value };
}

type DealMeetingsResult =
  | { reason: 'no_meetings' | 'no_minutes'; meetings: []; language: 'vi'; cut?: undefined }
  // `cut`: the decisions and items the caps left out (#7623), set only when above zero.
  | { reason: null; meetings: QuoteCheckMeeting[]; language: 'vi' | 'en'; cut?: number };

async function loadDealPublishedMeetings(ctx: Pick<QueryContext, 'trx' | 'orgId'>, dealId: string): Promise<DealMeetingsResult> {
  const today = vnDay(new Date());
  const anyLinked = await ctx.trx
    .selectFrom('ludy_meetings.meeting_link as l')
    .select('l.id')
    .where('l.org_id', '=', ctx.orgId)
    .where('l.deal_id', '=', dealId)
    .limit(1)
    .executeTakeFirst();

  if (!anyLinked) {
    return { reason: 'no_meetings', meetings: [], language: 'vi' };
  }

  // Filter eligible published content (non-expired, non-empty published decisions or non-contact published items) BEFORE taking the newest 3.
  const linked = await ctx.trx
    .selectFrom('ludy_meetings.meeting_link as l')
    .innerJoin('ludy_meetings.meeting as m', (join) => join.onRef('m.org_id', '=', 'l.org_id').onRef('m.id', '=', 'l.meeting_id'))
    .select([
      'm.id',
      'm.language',
      sql<string>`pg_catalog.to_char(coalesce(m.started_at, m.created_at) AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')`.as('held_on'),
    ])
    .where('l.org_id', '=', ctx.orgId)
    .where('l.deal_id', '=', dealId)
    .where((eb) => eb.or([eb('m.text_retention_date', 'is', null), eb('m.text_retention_date', '>', today)]))
    .where(
      sql<boolean>`(
        EXISTS (
          SELECT 1
          FROM ludy_meetings.meeting_result mr
          WHERE mr.org_id = m.org_id
            AND mr.meeting_id = m.id
            AND mr.stage = 'published'
            AND pg_catalog.jsonb_typeof(mr.decisions) = 'array'
            AND EXISTS (
              SELECT 1
              FROM pg_catalog.jsonb_array_elements_text(mr.decisions) AS d(val)
              WHERE pg_catalog.btrim(d.val) <> ''
            )
        )
        OR EXISTS (
          SELECT 1
          FROM ludy_meetings.action_item ai
          WHERE ai.org_id = m.org_id
            AND ai.meeting_id = m.id
            AND ai.stage = 'published'
            AND NOT pg_catalog.jsonb_exists(ai.flags, 'contact_in_title')
            AND pg_catalog.btrim(ai.title) <> ''
        )
      )`,
    )
    .orderBy(sql`coalesce(m.started_at, m.created_at)`, 'desc')
    .orderBy('m.id', 'desc')
    .limit(QUOTE_CHECK_MEETINGS_MAX)
    .execute();

  if (linked.length === 0) {
    return { reason: 'no_minutes', meetings: [], language: 'vi' };
  }

  const ids = linked.map((m) => m.id);
  const results = await ctx.trx
    .selectFrom('ludy_meetings.meeting_result')
    .select(['meeting_id', 'decisions'])
    .where('org_id', '=', ctx.orgId)
    .where('stage', '=', 'published')
    .where('meeting_id', 'in', ids)
    .execute();

  const items = await ctx.trx
    .selectFrom('ludy_meetings.action_item')
    .select(['id', 'meeting_id', 'title', 'who_drafted', 'when_drafted'])
    .where('org_id', '=', ctx.orgId)
    .where('stage', '=', 'published')
    .where('meeting_id', 'in', ids)
    .where(sql<boolean>`NOT pg_catalog.jsonb_exists(flags, 'contact_in_title')`)
    .orderBy('transcript_seconds')
    .orderBy('created_at')
    .orderBy('id')
    .execute();

  const meetings: QuoteCheckMeeting[] = [];
  let language: 'vi' | 'en' = 'vi';
  // The decisions and items the caps below leave out, counted so the screen can say that "no discrepancy" does not cover them (#7623).
  let cut = 0;

  for (const row of linked) {
    const res = results.find((r) => r.meeting_id === row.id);
    const rawDecisions = res && Array.isArray(res.decisions) ? (res.decisions as unknown[]) : [];
    const facts = quoteCheckMeetingFacts(
      rawDecisions,
      items.filter((item) => item.meeting_id === row.id),
    );
    cut += facts.cut;
    const { decisions, items: meetingItems } = facts;

    if (decisions.length === 0 && meetingItems.length === 0) continue;
    if (meetings.length === 0) {
      language = row.language === 'en' ? 'en' : 'vi';
    }
    meetings.push({
      meetingId: row.id,
      heldOn: row.held_on,
      decisions,
      items: meetingItems,
    });
    if (meetings.length >= QUOTE_CHECK_MEETINGS_MAX) break;
  }

  // The meetings are joined in the prompt: what is sent is judged as one sequence (#9110).
  const guarded = guardSentQuoteMinutes(meetings);
  if (guarded.length === 0) {
    return { reason: 'no_minutes', meetings: [], language: 'vi' };
  }

  return { reason: null, meetings: guarded, language, ...(cut > 0 ? { cut: Math.min(cut, QUOTE_CHECK_CUT_MAX) } : {}) };
}

function estimateTokens(quote: Quote, meetings: readonly QuoteCheckMeeting[]): { inputTokens: number; outputTokens: number } {
  // Mirror `serializeQuoteCheckSubject` line labels + `buildInstruction` overhead so pre-click estimates match metered projection.
  const quoteLines = quote.lines.map(
    (l) =>
      `  - lineNo=${l.lineNo} | kind=${l.kind} | description=${l.description} | qty=${l.quantity ?? '(none)'} | unit=${l.unit ?? '(none)'} | unitPrice=${l.unitPrice ?? '(none)'} | discountPercent=${l.discountPercent} | vatRate=${l.vatRate ?? '(none)'} | amount=${l.amount}`,
  );
  const quoteBlock = [
    `validUntil: ${quote.validUntil}`,
    `subtotal: ${quote.subtotal} | vatAmount: ${quote.vatAmount} | total: ${quote.total}`,
    `notes: ${quote.notes ?? '(none)'}`,
    `terms: ${quote.terms ?? '(none)'}`,
    `lines:\n${quoteLines.length > 0 ? quoteLines.join('\n') : '  (none)'}`,
  ].join('\n');
  const minutesBlock = meetings
    .flatMap((m) => [
      `Meeting held on ${m.heldOn}:`,
      ...m.decisions.map((d, idx) => `  [D${idx + 1}] Decision: ${d.text}`),
      ...m.items.map((i, idx) => `  [I${idx + 1}] Action item: ${i.title} (who: ${i.who}, when: ${i.when})`),
    ])
    .join('\n');
  const promptBytes = PROMPT_OVERHEAD_BYTES + Buffer.byteLength(quoteBlock, 'utf8') + Buffer.byteLength(minutesBlock, 'utf8');
  return {
    inputTokens: Math.max(400, Math.ceil(promptBytes / 2)),
    outputTokens: QUOTE_CHECK_OUTPUT_TOKENS,
  };
}

export const quoteCheckStatus = defineQuery({
  name: 'meetings.quote_check.status',
  input: zQuoteCheckInput,
  access: EDITORS,
  handler: async (ctx, input): Promise<QuoteCheckStatus> => {
    userOf(ctx.actor);
    const loadedQuote = await loadQuoteForCheck(ctx, input.quoteId, input.quoteVersion);
    if (!loadedQuote.ok) {
      if (loadedQuote.reason === 'stale') {
        throw new DomainError('STALE_VERSION', 409, 'Báo giá này vừa được người khác sửa; hãy mở lại để xem bản mới');
      }
      return zQuoteCheckStatus.parse({
        quoteId: input.quoteId,
        available: false,
        enabled: false,
        reason: loadedQuote.reason,
        meetingCount: 0,
        estimate: null,
      });
    }

    const loadedMeetings = await loadDealPublishedMeetings(ctx, loadedQuote.quote.dealId);
    if (loadedMeetings.reason !== null) {
      return zQuoteCheckStatus.parse({
        quoteId: input.quoteId,
        available: false,
        enabled: false,
        reason: loadedMeetings.reason,
        meetingCount: 0,
        estimate: null,
      });
    }

    const meetingCount = loadedMeetings.meetings.length;
    let reason: QuoteCheckStatus['reason'] = null;
    if (!isSummaryEnabled()) {
      reason = 'off';
    } else if (!(await isConversationAutoDraftEnabled(ctx))) {
      reason = 'off';
    } else {
      reason = await vyReason(ctx);
    }

    if (reason !== null) {
      return zQuoteCheckStatus.parse({
        quoteId: input.quoteId,
        available: true,
        enabled: false,
        reason,
        meetingCount,
        estimate: null,
      });
    }

    const est = estimateTokens(loadedQuote.quote, loadedMeetings.meetings);
    return zQuoteCheckStatus.parse({
      quoteId: input.quoteId,
      available: true,
      enabled: true,
      reason: null,
      meetingCount,
      estimate: {
        inputTokens: est.inputTokens,
        outputTokens: est.outputTokens,
        cost: null,
      },
    });
  },
});

export const quoteCheckFacts = defineQuery({
  name: 'meetings.quote_check.facts',
  input: zQuoteCheckInput,
  access: EDITORS,
  sensitive: true,
  target: (input) => ({ type: 'crm.quote', id: input.quoteId }),
  handler: async (ctx, input): Promise<QuoteCheckFacts> => {
    userOf(ctx.actor);
    const loadedQuote = await loadQuoteForCheck(ctx, input.quoteId, input.quoteVersion);
    if (!loadedQuote.ok) {
      if (loadedQuote.reason === 'no_crm') {
        throw new DomainError('MODULE_OFF', 404, 'Ứng dụng crm chưa được bật cho công ty này', { module: 'crm' });
      }
      if (loadedQuote.reason === 'stale') {
        throw new DomainError('STALE_VERSION', 409, 'Báo giá này vừa được người khác sửa; hãy mở lại để xem bản mới');
      }
      throw new DomainError('QUOTE_NOT_DRAFT', 409, 'Báo giá đã gửi không kiểm tra được như bản nháp');
    }
    if (!(await isConversationAutoDraftEnabled(ctx))) {
      throw new DomainError('QUOTE_CHECK_AUTO_DRAFT_OFF', 422, 'Tổ chức đang tắt tính năng cho AI đọc nội dung khách hàng');
    }

    const loadedMeetings = await loadDealPublishedMeetings(ctx, loadedQuote.quote.dealId);
    const q = loadedQuote.quote;
    return zQuoteCheckFacts.parse({
      quoteId: q.id,
      dealId: q.dealId,
      language: loadedMeetings.language,
      quote: {
        validUntil: q.validUntil,
        subtotal: q.subtotal,
        vatAmount: q.vatAmount,
        total: q.total,
        notes: q.notes,
        terms: q.terms,
        lines: q.lines.map((line) => ({
          lineNo: line.lineNo,
          kind: line.kind,
          description: line.description,
          unit: line.unit,
          quantity: line.quantity,
          unitPrice: line.unitPrice,
          discountPercent: line.discountPercent,
          vatRate: line.vatRate,
          amount: line.amount,
        })),
      },
      meetings: loadedMeetings.meetings,
      ...(loadedMeetings.cut !== undefined ? { cut: loadedMeetings.cut } : {}),
    });
  },
});

export const quoteCheckStart = defineCommand({
  name: 'meetings.quote_check.start',
  input: zQuoteCheckInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.quote', id: input.quoteId }),
  handler: async (ctx, input) => {
    userOf(ctx.actor);
    if (!isSummaryEnabled()) {
      throw new DomainError('SUMMARY_OFF', 422, 'Vy hiện chưa được bật ở đây');
    }
    const loadedQuote = await loadQuoteForCheck(ctx, input.quoteId, input.quoteVersion);
    if (!loadedQuote.ok) {
      if (loadedQuote.reason === 'no_crm') {
        throw new DomainError('MODULE_OFF', 404, 'Ứng dụng crm chưa được bật cho công ty này', { module: 'crm' });
      }
      if (loadedQuote.reason === 'stale') {
        throw new DomainError('STALE_VERSION', 409, 'Báo giá này vừa được người khác sửa; hãy mở lại để xem bản mới');
      }
      throw new DomainError('QUOTE_NOT_DRAFT', 409, 'Báo giá đã gửi không kiểm tra được như bản nháp');
    }
    if (!(await isConversationAutoDraftEnabled(ctx))) {
      throw new DomainError('QUOTE_CHECK_AUTO_DRAFT_OFF', 422, 'Tổ chức đang tắt tính năng cho AI đọc nội dung khách hàng');
    }
    const loadedMeetings = await loadDealPublishedMeetings(ctx, loadedQuote.quote.dealId);
    if (loadedMeetings.reason !== null) {
      throw new DomainError('QUOTE_CHECK_NO_MINUTES', 422, 'Cơ hội này chưa có biên bản họp đã công bố để đối chiếu');
    }

    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', {
      feature: QUOTE_CHECK_FEATURE,
      subjectType: QUOTE_CHECK_FEATURE,
      subjectId: randomUUID(),
    });
    ctx.audit({
      quoteId: input.quoteId,
      dealId: loadedQuote.quote.dealId,
      meetingIds: loadedMeetings.meetings.map((m) => m.meetingId),
      runId: started.runId,
    });
    return zQuoteCheckStarted.parse({ quoteId: input.quoteId, runId: started.runId });
  },
});

export const quoteCheckCommands = [quoteCheckStart];
export const quoteCheckQueries = [quoteCheckStatus, quoteCheckFacts];
