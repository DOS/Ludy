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
  cutUtf16,
  heldInSentSequence,
  holdsContactDetail,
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
import { minuteFactsHeldBack, type MinuteFact } from './minute-facts.ts';
import { vnDay } from './retention.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { clockNow, stripUnsafeUnicode, userOf } from './transcript.ts';

const QUOTE_CHECK_FEATURE = 'meetings.quote_check';
export const QUOTE_CHECK_START_LOCK_PREFIX = 'meetings.quote_check.start';
export const QUOTE_CHECK_DECISIONS_SCAN_MAX = 500;
// Matches zQuoteCheckMeeting.decisions[].index max(200) and zQuoteCheckCitation.decisionIndex max(200).
const QUOTE_CHECK_DECISION_INDEX_MAX = 200;
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
// Fixed UTF-8 byte overhead of the system instruction + nonce wrapper tags in `checkQuoteAgainstMinutes` (~1550 bytes).
const PROMPT_OVERHEAD_BYTES = 1600;
const SQL_WS = ' \t\r\n';
// Candidate published deal meetings are scanned in keyset-paginated batches (up to 12 * 10 = 120 candidates)
// so newer meetings holding only unflagged contact-detail items or control-char-only decisions never starve eligible older meetings.
const CANDIDATE_MEETINGS_BATCH_SIZE = 12;
const MAX_CANDIDATE_MEETING_BATCHES = 10;
// Sentinel above action_item.transcript_seconds CHECK (0..86400) so NULL values sort last cleanly in keyset tuples.
const NULL_TRANSCRIPT_SECONDS = 2_147_483_647;
// Per-meeting cap for the initial LATERAL action_item read (normal meetings hold at most ITEMS_PER_MEETING_MAX = 100);
// overflow meetings paginate in bounded 200-row batches (up to 20 extra pages) before a bounded SQL count fallback.
const ACTION_ITEMS_FETCH_PER_MEETING = 200;
const MAX_ACTION_ITEM_OVERFLOW_BATCHES = 20;
// Strip variation selectors (U+FE00..U+FE0F, U+E0100..U+E01EF), invisible Hangul/Mongolian/Braille fillers,
// and Mongolian free variation selectors (U+180B..U+180D kept outside [...] for lint) in addition to stripUnsafeUnicode.
const EXTRA_INVISIBLE_RE = /(?:[\u115f\u1160\u180e\u180f\u2800\u3164\uffa0]|[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]|\u180b|\u180c|\u180d)+/gu;
const COMBINING_MARK_RE = /^\p{M}$/u;
const QUOTE_CHECK_EVICTION_ROUNDS_MAX = 6;
const ASCII_SINGLE_LINE_RE = /^[\x20-\x7e]+$/;
// Mirrors the quote-check prompt normalizer (NFKC + invisible/control strip + UTF-16 cut at 500 chars)
// so NFKC ligature expansion + clipping is judged on the exact text sent to the model (#9110).
const PROMPT_LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const PROMPT_MARK_RUN_CUT_RE = /([\p{M}\uFF9E\uFF9F]{8})[\p{M}\uFF9E\uFF9F]+/gu;
const PROMPT_INVISIBLE_RE =
  /[\u00ad\u061c\u115f\u1160\u180b-\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\uffa0\ufeff\ufff9-\ufffb\u{1d173}-\u{1d17a}\u{e0000}-\u{e007f}]|\u034f/gu;

function quoteCheckPromptText(value: string, max: number): string {
  if (typeof value !== 'string' || value === '' || max <= 0) return '';
  if (ASCII_SINGLE_LINE_RE.test(value) && !value.includes('  ')) {
    const trimmed = value.trim();
    return trimmed.length <= max ? trimmed : trimmed.slice(0, max).trim();
  }
  const cleaned = value
    .replace(PROMPT_LONE_SURROGATE_RE, '')
    .replace(PROMPT_MARK_RUN_CUT_RE, '$1')
    .normalize('NFKC')
    .replace(/\p{Cf}+/gu, '')
    .replace(PROMPT_INVISIBLE_RE, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\P{Cc}\n]/gu, ' ')
    .replace(/\p{Zl}|\p{Zp}/gu, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s*\n+\s*/gu, ' ')
    .trim();
  if (cleaned === '') return '';
  return cutUtf16(cleaned, max).trim();
}

function cleanQuoteCheckText(value: string): string {
  return stripUnsafeUnicode(value)
    .replace(EXTRA_INVISIBLE_RE, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * Strips lone surrogates, controls, BiDi/zero-width format chars, tags, variation selectors, and invisible fillers,
 * normalizes to NFC, collapses whitespace, and truncates by code points (also respecting UTF-16 length <= max for
 * contract schemas) without splitting surrogate pairs or detaching trailing combining marks (\p{M}).
 */
export function clip(value: string, max: number): string {
  if (max <= 0 || typeof value !== 'string') return '';
  const cleaned = cleanQuoteCheckText(value);
  if (cleaned === '') return '';
  const points = Array.from(cleaned);
  if (points.length <= max && cleaned.length <= max) return cleaned;
  let end = 0;
  let utf16 = 0;
  while (end < points.length && end < max) {
    const unitLen = (points[end] as string).length;
    if (utf16 + unitLen > max) break;
    utf16 += unitLen;
    end += 1;
  }
  const nextPoint = points[end];
  if (nextPoint !== undefined && COMBINING_MARK_RE.test(nextPoint)) {
    while (end > 0 && COMBINING_MARK_RE.test(points[end - 1] ?? '')) end -= 1;
    if (end > 0) end -= 1;
  }
  return points.slice(0, end).join('').trim();
}

type QuoteCheckItemRow = { id: string; title: string; who_drafted: string | null; when_drafted: string | null };

/**
 * Guards the meetings of a quote check in the exact order and NFKC-clipped form `buildMinuteRefs` sends to the model
 * (meeting after meeting, each meeting's decisions then its items with title, owner, and due text as separate entries)
 * against contact details alone or across neighbours (#9110). A held decision or item title removes that line; a held
 * owner or due text is blanked while keeping the item; dropping a whole item that evicts an unflagged non-empty owner/due
 * re-checks newly adjacent survivors in a bounded loop (failing closed if still unsettled). Pure.
 */
export function guardSentQuoteMinutes(meetings: readonly QuoteCheckMeeting[]): QuoteCheckMeeting[] {
  let current: QuoteCheckMeeting[] = meetings.map((m) => ({
    ...m,
    decisions: [...m.decisions],
    items: m.items.map((item) => ({ ...item })),
  }));

  for (let round = 0; round < QUOTE_CHECK_EVICTION_ROUNDS_MAX; round += 1) {
    // Check both title-adjacent view (decisions + item titles directly beside each other) and field-flattened view
    // (decisions + item title/who/when) so non-empty owner/due fields neither hide title-to-title splits nor leak field splits.
    const titleTexts: string[] = [];
    const fieldTexts: string[] = [];
    const decisionSlots: Array<{ titleIdx: number; fieldIdx: number; promptText: string }> = [];
    const itemSlots: Array<{
      titleIdx: number;
      fieldTitleIdx: number;
      whoIdx: number;
      whenIdx: number;
      titlePrompt: string;
    }> = [];

    for (const meeting of current) {
      for (const decision of meeting.decisions) {
        const promptText = quoteCheckPromptText(decision.text, QUOTE_CHECK_LINE_CHARS_MAX);
        const titleIdx = titleTexts.length;
        titleTexts.push(promptText);
        const fieldIdx = fieldTexts.length;
        fieldTexts.push(promptText);
        decisionSlots.push({ titleIdx, fieldIdx, promptText });
      }
      for (const item of meeting.items) {
        const titlePrompt = quoteCheckPromptText(item.title, QUOTE_CHECK_LINE_CHARS_MAX);
        const whoPrompt = quoteCheckPromptText(item.who, 120);
        const whenPrompt = quoteCheckPromptText(item.when, 120);
        const titleIdx = titleTexts.length;
        titleTexts.push(titlePrompt);
        const fieldTitleIdx = fieldTexts.length;
        fieldTexts.push(titlePrompt);
        let whoIdx = -1;
        if (whoPrompt !== '') {
          whoIdx = fieldTexts.length;
          fieldTexts.push(whoPrompt);
        }
        let whenIdx = -1;
        if (whenPrompt !== '') {
          whenIdx = fieldTexts.length;
          fieldTexts.push(whenPrompt);
        }
        itemSlots.push({ titleIdx, fieldTitleIdx, whoIdx, whenIdx, titlePrompt });
      }
    }
    if (titleTexts.length === 0) return [];
    const titleHeld = heldInSentSequence(titleTexts);
    const fieldHeld = heldInSentSequence(fieldTexts);

    let dAt = 0;
    let iAt = 0;
    let needsRecheck = false;
    const out: QuoteCheckMeeting[] = [];
    for (const meeting of current) {
      const decisions = meeting.decisions.filter(() => {
        const slot = decisionSlots[dAt++] as (typeof decisionSlots)[number];
        const tFlag = slot.promptText === '' || titleHeld[slot.titleIdx] === true;
        const fFlag = slot.promptText === '' || fieldHeld[slot.fieldIdx] === true;
        if (tFlag || fFlag) {
          if (tFlag !== fFlag) needsRecheck = true;
          return false;
        }
        return true;
      });
      const items: QuoteCheckMeeting['items'] = [];
      for (const item of meeting.items) {
        const slot = itemSlots[iAt++] as (typeof itemSlots)[number];
        const tFlag = slot.titlePrompt === '' || titleHeld[slot.titleIdx] === true;
        const fTitleFlag = slot.titlePrompt === '' || fieldHeld[slot.fieldTitleIdx] === true;
        const whoFlag = slot.whoIdx === -1 || fieldHeld[slot.whoIdx] === true;
        const whenFlag = slot.whenIdx === -1 || fieldHeld[slot.whenIdx] === true;
        if (tFlag || fTitleFlag) {
          if (tFlag !== fTitleFlag || (slot.whoIdx !== -1 && !whoFlag) || (slot.whenIdx !== -1 && !whenFlag)) {
            needsRecheck = true;
          }
          continue;
        }
        items.push({ ...item, who: whoFlag ? '' : item.who, when: whenFlag ? '' : item.when });
      }
      if (decisions.length > 0 || items.length > 0) out.push({ ...meeting, decisions, items });
    }
    current = out;
    if (!needsRecheck) return current;
    if (round === QUOTE_CHECK_EVICTION_ROUNDS_MAX - 1) return [];
  }
  return current;
}

/**
 * The decisions (at most QUOTE_CHECK_DECISIONS_MAX, index <= QUOTE_CHECK_DECISION_INDEX_MAX) and action items
 * (at most QUOTE_CHECK_ITEMS_MAX) of one meeting for the model, each cut, and how many the caps leave out (#7623).
 * Decisions and all sent item fields (title, owner, due) are judged alone and across neighbours through `minuteFactsHeldBack`
 * in their final NFKC-clipped prompt form BEFORE capping (#9110); held facts are left out and not counted as cut. Pure.
 */
export function quoteCheckMeetingFacts(
  rawDecisions: readonly unknown[],
  rawItems: readonly QuoteCheckItemRow[],
): { decisions: QuoteCheckMeeting['decisions']; items: QuoteCheckMeeting['items']; cut: number } {
  const decisionScanLimit = Math.min(rawDecisions.length, QUOTE_CHECK_DECISIONS_SCAN_MAX);
  let cut =
    rawDecisions.length > decisionScanLimit
      ? Math.min(QUOTE_CHECK_CUT_MAX, rawDecisions.length - decisionScanLimit)
      : 0;

  type CandidateDecision = {
    raw: string;
    shown: string;
    promptShown: string;
    alsoHeld: boolean;
    index: number;
  };
  type CandidateItem = {
    id: string;
    rawTitle: string;
    titleShown: string;
    titlePrompt: string;
    titleBad: boolean;
    rawWho: string;
    whoShown: string;
    whoPrompt: string;
    whoBad: boolean;
    rawWhen: string;
    whenShown: string;
    whenPrompt: string;
    whenBad: boolean;
  };

  let candidateDecisions: CandidateDecision[] = [];
  for (let i = 0; i < decisionScanLimit; i += 1) {
    const raw = rawDecisions[i];
    if (typeof raw !== 'string') continue;
    const cleaned = cleanQuoteCheckText(raw);
    const shown = clip(cleaned, QUOTE_CHECK_LINE_CHARS_MAX);
    const promptShown = quoteCheckPromptText(shown, QUOTE_CHECK_LINE_CHARS_MAX);
    if (shown === '' || promptShown === '') continue;
    candidateDecisions.push({
      raw,
      shown,
      promptShown,
      alsoHeld:
        holdsContactDetail(cleaned) ||
        holdsContactDetail(cleaned.normalize('NFKC')) ||
        holdsContactDetail(shown) ||
        holdsContactDetail(promptShown),
      index: i + 1,
    });
  }

  let candidateItems: CandidateItem[] = [];
  for (const item of rawItems) {
    const cleanedTitle = cleanQuoteCheckText(item.title);
    const titleShown = clip(cleanedTitle, QUOTE_CHECK_LINE_CHARS_MAX);
    const titlePrompt = quoteCheckPromptText(titleShown, QUOTE_CHECK_LINE_CHARS_MAX);
    if (titleShown === '' || titlePrompt === '') continue;

    const rawWho = item.who_drafted ?? '';
    const cleanedWho = cleanQuoteCheckText(rawWho);
    const whoShown = clip(cleanedWho, 120);
    const whoPrompt = quoteCheckPromptText(whoShown, 120);

    const rawWhen = item.when_drafted ?? '';
    const cleanedWhen = cleanQuoteCheckText(rawWhen);
    const whenShown = clip(cleanedWhen, 120);
    const whenPrompt = quoteCheckPromptText(whenShown, 120);

    candidateItems.push({
      id: item.id,
      rawTitle: item.title,
      titleShown,
      titlePrompt,
      titleBad:
        holdsContactDetail(cleanedTitle) ||
        holdsContactDetail(cleanedTitle.normalize('NFKC')) ||
        holdsContactDetail(titleShown) ||
        holdsContactDetail(titlePrompt),
      rawWho,
      whoShown,
      whoPrompt,
      whoBad:
        whoPrompt !== '' &&
        (holdsContactDetail(cleanedWho) ||
          holdsContactDetail(cleanedWho.normalize('NFKC')) ||
          holdsContactDetail(whoShown) ||
          holdsContactDetail(whoPrompt)),
      rawWhen,
      whenShown,
      whenPrompt,
      whenBad:
        whenPrompt !== '' &&
        (holdsContactDetail(cleanedWhen) ||
          holdsContactDetail(cleanedWhen.normalize('NFKC')) ||
          holdsContactDetail(whenShown) ||
          holdsContactDetail(whenPrompt)),
    });
  }

  // Pass 1 (all decisions + all item titles directly adjacent): linear across large meetings and catches title-to-title splits
  // across any cap boundary even when every item carries non-empty `who`/`when` fields.
  if (candidateDecisions.length > 0 || candidateItems.length > 0) {
    const titleFacts: MinuteFact[] = [
      ...candidateDecisions.map((d) => ({ raw: d.raw, shown: d.promptShown, alsoHeld: d.alsoHeld })),
      ...candidateItems.map((item) => ({ raw: item.rawTitle, shown: item.titlePrompt, alsoHeld: item.titleBad })),
    ];
    const titleHeld = minuteFactsHeldBack(titleFacts);
    candidateDecisions = candidateDecisions.filter((_, index) => titleHeld[index] !== true);
    const itemsOffset = titleFacts.length - candidateItems.length;
    candidateItems = candidateItems.filter((_, index) => titleHeld[itemsOffset + index] !== true);
  }

  // Pass 2 (field-flattened window covering the caps plus lookahead, with bounded eviction convergence):
  // catches splits involving `who`/`when` (e.g. item 30's owner + item 31's title) before slicing to the caps,
  // while keeping 1000-item inputs strictly linear.
  const decisionWindowLimit = Math.min(candidateDecisions.length, QUOTE_CHECK_DECISIONS_MAX + 6);
  const itemWindowLimit = Math.min(candidateItems.length, QUOTE_CHECK_ITEMS_MAX + 6);
  let windowDecisions = candidateDecisions.slice(0, decisionWindowLimit);
  let tailDecisions = candidateDecisions.slice(decisionWindowLimit);
  let windowItems = candidateItems.slice(0, itemWindowLimit);
  let tailItems = candidateItems.slice(itemWindowLimit);

  for (let round = 0; round < QUOTE_CHECK_EVICTION_ROUNDS_MAX; round += 1) {
    if (windowDecisions.length === 0 && windowItems.length === 0) break;
    const titleFacts: MinuteFact[] = [
      ...windowDecisions.map((d) => ({ raw: d.raw, shown: d.promptShown, alsoHeld: d.alsoHeld })),
      ...windowItems.map((item) => ({ raw: item.rawTitle, shown: item.titlePrompt, alsoHeld: item.titleBad })),
    ];
    const fieldFacts: MinuteFact[] = [];
    for (const d of windowDecisions) {
      fieldFacts.push({ raw: d.raw, shown: d.promptShown, alsoHeld: d.alsoHeld });
    }
    const itemSlots: Array<{ titleIdx: number; whoIdx: number; whenIdx: number }> = [];
    for (const item of windowItems) {
      const titleIdx = fieldFacts.length;
      fieldFacts.push({ raw: item.rawTitle, shown: item.titlePrompt, alsoHeld: item.titleBad });
      let whoIdx = -1;
      if (item.whoPrompt !== '') {
        whoIdx = fieldFacts.length;
        fieldFacts.push({ raw: item.rawWho, shown: item.whoPrompt, alsoHeld: item.whoBad });
      }
      let whenIdx = -1;
      if (item.whenPrompt !== '') {
        whenIdx = fieldFacts.length;
        fieldFacts.push({ raw: item.rawWhen, shown: item.whenPrompt, alsoHeld: item.whenBad });
      }
      itemSlots.push({ titleIdx, whoIdx, whenIdx });
    }
    const titleHeld = minuteFactsHeldBack(titleFacts);
    const fieldHeld = minuteFactsHeldBack(fieldFacts);

    let needsRecheck = false;
    const nextDecisions: CandidateDecision[] = [];
    for (let i = 0; i < windowDecisions.length; i += 1) {
      const tFlag = titleHeld[i] === true;
      const fFlag = fieldHeld[i] === true;
      if (tFlag || fFlag) {
        if (tFlag !== fFlag) needsRecheck = true;
        continue;
      }
      nextDecisions.push(windowDecisions[i] as CandidateDecision);
    }
    const nextItems: CandidateItem[] = [];
    for (let i = 0; i < windowItems.length; i += 1) {
      const item = windowItems[i] as CandidateItem;
      const slot = itemSlots[i] as { titleIdx: number; whoIdx: number; whenIdx: number };
      const tFlag = titleHeld[windowDecisions.length + i] === true;
      const fTitleFlag = fieldHeld[slot.titleIdx] === true;
      const whoFlag = slot.whoIdx === -1 || fieldHeld[slot.whoIdx] === true;
      const whenFlag = slot.whenIdx === -1 || fieldHeld[slot.whenIdx] === true;
      if (tFlag || fTitleFlag) {
        if (tFlag !== fTitleFlag || (slot.whoIdx !== -1 && !whoFlag) || (slot.whenIdx !== -1 && !whenFlag)) {
          needsRecheck = true;
        }
        continue;
      }
      nextItems.push({
        ...item,
        rawWho: whoFlag ? '' : item.rawWho,
        whoShown: whoFlag ? '' : item.whoShown,
        whoPrompt: whoFlag ? '' : item.whoPrompt,
        whoBad: false,
        rawWhen: whenFlag ? '' : item.rawWhen,
        whenShown: whenFlag ? '' : item.whenShown,
        whenPrompt: whenFlag ? '' : item.whenPrompt,
        whenBad: false,
      });
    }
    if (nextDecisions.length < QUOTE_CHECK_DECISIONS_MAX + 4 && tailDecisions.length > 0) {
      const refill = QUOTE_CHECK_DECISIONS_MAX + 4 - nextDecisions.length;
      nextDecisions.push(...tailDecisions.slice(0, refill));
      tailDecisions = tailDecisions.slice(refill);
      needsRecheck = true;
    }
    if (nextItems.length < QUOTE_CHECK_ITEMS_MAX + 4 && tailItems.length > 0) {
      const refill = QUOTE_CHECK_ITEMS_MAX + 4 - nextItems.length;
      nextItems.push(...tailItems.slice(0, refill));
      tailItems = tailItems.slice(refill);
      needsRecheck = true;
    }
    windowDecisions = nextDecisions;
    windowItems = nextItems;
    if (!needsRecheck) break;
    if (round === QUOTE_CHECK_EVICTION_ROUNDS_MAX - 1) {
      return { decisions: [], items: [], cut };
    }
  }

  candidateDecisions = [...windowDecisions, ...tailDecisions];
  candidateItems = [...windowItems, ...tailItems];

  const decisions: QuoteCheckMeeting['decisions'] = [];
  for (const d of candidateDecisions) {
    if (decisions.length >= QUOTE_CHECK_DECISIONS_MAX || d.index > QUOTE_CHECK_DECISION_INDEX_MAX) {
      cut = Math.min(QUOTE_CHECK_CUT_MAX, cut + 1);
      continue;
    }
    decisions.push({ index: d.index, text: d.shown });
  }
  const items: QuoteCheckMeeting['items'] = [];
  for (const item of candidateItems) {
    if (items.length >= QUOTE_CHECK_ITEMS_MAX) {
      cut = Math.min(QUOTE_CHECK_CUT_MAX, cut + 1);
      continue;
    }
    items.push({
      id: item.id,
      title: item.titleShown,
      who: item.whoShown,
      when: item.whenShown,
    });
  }
  const [guarded] = guardSentQuoteMinutes([{ meetingId: '', heldOn: '', decisions, items }]);
  return { decisions: guarded?.decisions ?? [], items: guarded?.items ?? [], cut };
}

/** Canonical case-folded advisory lock key serializing concurrent `meetings.quote_check.start` calls per (org, quote). */
export function quoteCheckStartLockKey(orgId: string, quoteId: string): string {
  return `${QUOTE_CHECK_START_LOCK_PREFIX}:${orgId.toLowerCase()}:${quoteId.toLowerCase()}`;
}

async function lockQuoteCheckStart(trx: QueryContext['trx'], orgId: string, quoteId: string): Promise<void> {
  const key = quoteCheckStartLockKey(orgId, quoteId);
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

async function assertVyReady(ctx: Pick<QueryContext, 'trx' | 'orgId'>): Promise<void> {
  if (!isSummaryEnabled()) {
    throw new DomainError('SUMMARY_OFF', 422, 'Vy hiện chưa được bật ở đây');
  }
  const vy = await vyReason(ctx);
  if (vy === 'off') {
    throw new DomainError('SUMMARY_OFF', 422, 'Vy hiện chưa được bật ở đây');
  }
  if (vy === 'forbidden') {
    throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
  }
  if (vy === 'paused' || vy === 'budget') {
    throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy đang tạm dừng hoặc đã hết ngân sách AI tháng này');
  }
  if (vy !== null) {
    throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy hiện không sẵn sàng để chạy');
  }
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
    if (error instanceof DomainError && (error.code === 'MODULE_OFF' || error.code === 'FORBIDDEN')) {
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

interface ActionItemRow {
  meeting_id: string;
  id: string;
  title: string;
  who_drafted: string | null;
  when_drafted: string | null;
  sort_seconds: number;
  created_at_raw: string;
}

async function loadDealPublishedMeetings(
  ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined },
  dealId: string,
): Promise<DealMeetingsResult> {
  const today = vnDay(clockNow(ctx));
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

  let meetings: QuoteCheckMeeting[] = [];
  const meetingLanguages = new Map<string, 'vi' | 'en'>();
  // The decisions and items the caps below leave out, counted so the screen can say that "no discrepancy" does not cover them (#7623).
  let cut = 0;
  let cursor: { heldAtRaw: string; id: string } | null = null;

  for (let batch = 0; batch < MAX_CANDIDATE_MEETING_BATCHES && meetings.length < QUOTE_CHECK_MEETINGS_MAX; batch += 1) {
    // Filter eligible published content (non-expired, non-empty published decisions or non-contact published items)
    // in keyset-paginated batches so 1-3 newer meetings holding only unflagged contact-detail items or control-char-only
    // decisions never starve eligible older deal meetings.
    let candidateQuery = ctx.trx
      .selectFrom('ludy_meetings.meeting_link as l')
      .innerJoin('ludy_meetings.meeting as m', (join) => join.onRef('m.org_id', '=', 'l.org_id').onRef('m.id', '=', 'l.meeting_id'))
      .select([
        'm.id',
        'm.language',
        sql<string>`pg_catalog.to_char(coalesce(m.started_at, m.created_at) AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD')`.as('held_on'),
        sql<string>`coalesce(m.started_at, m.created_at)::text`.as('held_at_raw'),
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
                WHERE pg_catalog.btrim(d.val, ${SQL_WS}) <> ''
              )
          )
          OR EXISTS (
            SELECT 1
            FROM ludy_meetings.action_item ai
            WHERE ai.org_id = m.org_id
              AND ai.meeting_id = m.id
              AND ai.stage = 'published'
              AND NOT pg_catalog.jsonb_exists(ai.flags, 'contact_in_title')
              AND pg_catalog.btrim(ai.title, ${SQL_WS}) <> ''
          )
        )`,
      )
      .orderBy(sql`coalesce(m.started_at, m.created_at)`, 'desc')
      .orderBy('m.id', 'desc')
      .limit(CANDIDATE_MEETINGS_BATCH_SIZE);

    if (cursor !== null) {
      candidateQuery = candidateQuery.where(
        sql<boolean>`(coalesce(m.started_at, m.created_at), m.id) < (${cursor.heldAtRaw}::timestamptz, ${cursor.id}::uuid)`,
      );
    }

    const linked = await candidateQuery.execute();
    if (linked.length === 0) break;

    const ids = linked.map((m) => m.id);
    const results = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select(['meeting_id', 'decisions'])
      .where('org_id', '=', ctx.orgId)
      .where('stage', '=', 'published')
      .where('meeting_id', 'in', ids)
      .execute();

    const decisionsByMeeting = new Map<string, unknown>();
    for (const r of results) {
      decisionsByMeeting.set(r.meeting_id, r.decisions);
    }

    const itemRows = (
      await sql<ActionItemRow>`
        SELECT
          m_ids.meeting_id,
          a.id,
          a.title,
          a.who_drafted,
          a.when_drafted,
          a.sort_seconds,
          a.created_at_raw
        FROM pg_catalog.unnest(${sql.val(ids)}::uuid[]) WITH ORDINALITY AS m_ids(meeting_id, ord)
        CROSS JOIN LATERAL (
          SELECT
            ai.id,
            ai.title,
            ai.who_drafted,
            ai.when_drafted,
            coalesce(ai.transcript_seconds, ${NULL_TRANSCRIPT_SECONDS}::int) AS sort_seconds,
            ai.created_at,
            ai.created_at::text AS created_at_raw
          FROM ludy_meetings.action_item ai
          WHERE ai.org_id = ${ctx.orgId}::uuid
            AND ai.stage = 'published'
            AND ai.meeting_id = m_ids.meeting_id
            AND NOT pg_catalog.jsonb_exists(ai.flags, 'contact_in_title')
            AND pg_catalog.btrim(ai.title, ${SQL_WS}) <> ''
          ORDER BY coalesce(ai.transcript_seconds, ${NULL_TRANSCRIPT_SECONDS}::int), ai.created_at, ai.id
          LIMIT ${ACTION_ITEMS_FETCH_PER_MEETING + 1}
        ) AS a
        ORDER BY m_ids.ord, a.sort_seconds, a.created_at, a.id
      `.execute(ctx.trx)
    ).rows;

    const itemsByMeeting = new Map<string, ActionItemRow[]>();
    const overflowedMeetings = new Set<string>();
    for (const item of itemRows) {
      let list = itemsByMeeting.get(item.meeting_id);
      if (!list) {
        list = [];
        itemsByMeeting.set(item.meeting_id, list);
      }
      if (list.length >= ACTION_ITEMS_FETCH_PER_MEETING) {
        overflowedMeetings.add(item.meeting_id);
        continue;
      }
      list.push(item);
    }

    for (const row of linked) {
      const rawDecisionsValue = decisionsByMeeting.get(row.id);
      const rawDecisions = Array.isArray(rawDecisionsValue) ? (rawDecisionsValue as unknown[]) : [];
      const initialItems = itemsByMeeting.get(row.id) ?? [];
      const allItems: ActionItemRow[] = [...initialItems];
      let lastItem = initialItems[initialItems.length - 1];
      let hitPageCap = false;

      if (overflowedMeetings.has(row.id)) {
        for (let itemPage = 0; itemPage < MAX_ACTION_ITEM_OVERFLOW_BATCHES && lastItem !== undefined; itemPage += 1) {
          const extraRows = (
            await sql<ActionItemRow>`
              SELECT
                ai.meeting_id,
                ai.id,
                ai.title,
                ai.who_drafted,
                ai.when_drafted,
                coalesce(ai.transcript_seconds, ${NULL_TRANSCRIPT_SECONDS}::int) AS sort_seconds,
                ai.created_at::text AS created_at_raw
              FROM ludy_meetings.action_item ai
              WHERE ai.org_id = ${ctx.orgId}::uuid
                AND ai.meeting_id = ${row.id}::uuid
                AND ai.stage = 'published'
                AND NOT pg_catalog.jsonb_exists(ai.flags, 'contact_in_title')
                AND pg_catalog.btrim(ai.title, ${SQL_WS}) <> ''
                AND (coalesce(ai.transcript_seconds, ${NULL_TRANSCRIPT_SECONDS}::int), ai.created_at, ai.id)
                  > (${Number(lastItem.sort_seconds)}::int, ${lastItem.created_at_raw}::timestamptz, ${lastItem.id}::uuid)
              ORDER BY coalesce(ai.transcript_seconds, ${NULL_TRANSCRIPT_SECONDS}::int), ai.created_at, ai.id
              LIMIT ${ACTION_ITEMS_FETCH_PER_MEETING}
            `.execute(ctx.trx)
          ).rows;
          if (extraRows.length === 0) break;
          for (const extra of extraRows) allItems.push(extra);
          lastItem = extraRows[extraRows.length - 1];
          if (extraRows.length < ACTION_ITEMS_FETCH_PER_MEETING) break;
          if (itemPage === MAX_ACTION_ITEM_OVERFLOW_BATCHES - 1) {
            hitPageCap = true;
          }
        }
      }

      const facts = quoteCheckMeetingFacts(rawDecisions, allItems);
      let meetingCut = facts.cut;
      const { decisions, items: meetingItems } = facts;

      // Extreme fallback (> 4,200 published rows on a single meeting): bound JS memory and count remaining rows
      // even when guards keep meetingItems below QUOTE_CHECK_ITEMS_MAX, capped at QUOTE_CHECK_CUT_MAX
      // (safe-side upper bound if unflagged contact items exist past row 4,200).
      if (hitPageCap && lastItem !== undefined && cut + meetingCut < QUOTE_CHECK_CUT_MAX) {
        const remainingCut = QUOTE_CHECK_CUT_MAX - (cut + meetingCut);
        const { rows: countRows } = await sql<{ n: number }>`
          SELECT pg_catalog.count(*)::int AS n
          FROM (
            SELECT 1
            FROM ludy_meetings.action_item ai
            WHERE ai.org_id = ${ctx.orgId}::uuid
              AND ai.meeting_id = ${row.id}::uuid
              AND ai.stage = 'published'
              AND NOT pg_catalog.jsonb_exists(ai.flags, 'contact_in_title')
              AND pg_catalog.btrim(ai.title, ${SQL_WS}) <> ''
              AND (coalesce(ai.transcript_seconds, ${NULL_TRANSCRIPT_SECONDS}::int), ai.created_at, ai.id)
                > (${Number(lastItem.sort_seconds)}::int, ${lastItem.created_at_raw}::timestamptz, ${lastItem.id}::uuid)
            LIMIT ${remainingCut}
          ) AS bounded
        `.execute(ctx.trx);
        meetingCut = Math.min(QUOTE_CHECK_CUT_MAX, meetingCut + Number(countRows[0]?.n ?? 0));
      }

      cut = Math.min(QUOTE_CHECK_CUT_MAX, cut + meetingCut);
      if (decisions.length === 0 && meetingItems.length === 0) continue;

      meetingLanguages.set(row.id, row.language === 'en' ? 'en' : 'vi');
      meetings.push({
        meetingId: row.id,
        heldOn: row.held_on,
        decisions,
        items: meetingItems,
      });
      if (meetings.length >= QUOTE_CHECK_MEETINGS_MAX) {
        // Re-check cross-meeting splits now so if one or more meetings empty out, pagination can still backfill older valid meetings (#9110).
        meetings = guardSentQuoteMinutes(meetings);
        if (meetings.length >= QUOTE_CHECK_MEETINGS_MAX) break;
      }
    }

    if (meetings.length >= QUOTE_CHECK_MEETINGS_MAX || linked.length < CANDIDATE_MEETINGS_BATCH_SIZE) break;
    const last = linked[linked.length - 1];
    if (!last) break;
    cursor = { heldAtRaw: last.held_at_raw, id: last.id };
  }

  // The meetings are joined in the prompt: judge what is actually sent as one sequence (#9110).
  const guarded = guardSentQuoteMinutes(meetings);
  if (guarded.length === 0) {
    return { reason: 'no_minutes', meetings: [], language: 'vi' };
  }
  const language: 'vi' | 'en' = meetingLanguages.get(guarded[0]!.meetingId) ?? 'vi';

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
    const normalizedQuoteId = input.quoteId.toLowerCase();
    const loadedQuote = await loadQuoteForCheck(ctx, normalizedQuoteId, input.quoteVersion);
    if (!loadedQuote.ok) {
      if (loadedQuote.reason === 'stale') {
        throw new DomainError('STALE_VERSION', 409, 'Báo giá này vừa được người khác sửa; hãy mở lại để xem bản mới');
      }
      return zQuoteCheckStatus.parse({
        quoteId: normalizedQuoteId,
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
        quoteId: normalizedQuoteId,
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
        quoteId: normalizedQuoteId,
        available: true,
        enabled: false,
        reason,
        meetingCount,
        estimate: null,
      });
    }

    const est = estimateTokens(loadedQuote.quote, loadedMeetings.meetings);
    return zQuoteCheckStatus.parse({
      quoteId: normalizedQuoteId,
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
  target: (input) => ({ type: 'crm.quote', id: input.quoteId.toLowerCase() }),
  handler: async (ctx, input): Promise<QuoteCheckFacts> => {
    userOf(ctx.actor);
    const normalizedQuoteId = input.quoteId.toLowerCase();
    await assertVyReady(ctx);
    if (!(await isConversationAutoDraftEnabled(ctx))) {
      throw new DomainError('QUOTE_CHECK_AUTO_DRAFT_OFF', 422, 'Tổ chức đang tắt tính năng cho AI đọc nội dung khách hàng');
    }
    const loadedQuote = await loadQuoteForCheck(ctx, normalizedQuoteId, input.quoteVersion);
    if (!loadedQuote.ok) {
      if (loadedQuote.reason === 'no_crm') {
        throw new DomainError('MODULE_OFF', 404, 'Ứng dụng crm chưa được bật cho công ty này', { module: 'crm' });
      }
      if (loadedQuote.reason === 'stale') {
        throw new DomainError('STALE_VERSION', 409, 'Báo giá này vừa được người khác sửa; hãy mở lại để xem bản mới');
      }
      throw new DomainError('QUOTE_NOT_DRAFT', 409, 'Báo giá đã gửi không kiểm tra được như bản nháp');
    }

    const loadedMeetings = await loadDealPublishedMeetings(ctx, loadedQuote.quote.dealId);
    const q = loadedQuote.quote;
    return zQuoteCheckFacts.parse({
      quoteId: q.id.toLowerCase(),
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
  target: (input) => ({ type: 'crm.quote', id: input.quoteId.toLowerCase() }),
  handler: async (ctx, input) => {
    userOf(ctx.actor);
    const normalizedQuoteId = input.quoteId.toLowerCase();
    // Pre-lock fail-fast checks so disallowed callers never contend on the advisory lock.
    await assertVyReady(ctx);
    if (!(await isConversationAutoDraftEnabled(ctx))) {
      throw new DomainError('QUOTE_CHECK_AUTO_DRAFT_OFF', 422, 'Tổ chức đang tắt tính năng cho AI đọc nội dung khách hàng');
    }
    await lockQuoteCheckStart(ctx.trx, ctx.orgId, normalizedQuoteId);
    // Post-lock re-checks so kill-switch, vy.use, budget, or auto-draft toggles cannot race past pre-lock checks.
    await assertVyReady(ctx);
    if (!(await isConversationAutoDraftEnabled(ctx))) {
      throw new DomainError('QUOTE_CHECK_AUTO_DRAFT_OFF', 422, 'Tổ chức đang tắt tính năng cho AI đọc nội dung khách hàng');
    }
    const loadedQuote = await loadQuoteForCheck(ctx, normalizedQuoteId, input.quoteVersion);
    if (!loadedQuote.ok) {
      if (loadedQuote.reason === 'no_crm') {
        throw new DomainError('MODULE_OFF', 404, 'Ứng dụng crm chưa được bật cho công ty này', { module: 'crm' });
      }
      if (loadedQuote.reason === 'stale') {
        throw new DomainError('STALE_VERSION', 409, 'Báo giá này vừa được người khác sửa; hãy mở lại để xem bản mới');
      }
      throw new DomainError('QUOTE_NOT_DRAFT', 409, 'Báo giá đã gửi không kiểm tra được như bản nháp');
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
      quoteId: normalizedQuoteId,
      dealId: loadedQuote.quote.dealId,
      meetingIds: loadedMeetings.meetings.map((m) => m.meetingId),
      runId: started.runId,
    });
    return zQuoteCheckStarted.parse({ quoteId: normalizedQuoteId, runId: started.runId });
  },
});

export const quoteCheckCommands = [quoteCheckStart];
export const quoteCheckQueries = [quoteCheckStatus, quoteCheckFacts];
