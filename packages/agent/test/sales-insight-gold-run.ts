// SPDX-License-Identifier: AGPL-3.0-only
// What the CI test and the live eval of the sales call insights gold set share (#9284): the case shape, the transcript a case gives the feature (the numbered lines of an invented script, read by the ask gold set's reader,
// #9275), the run of one case through `analyzeSalesInsight`, the matching of the model's items to the gold items by the line ids they cite (never by text), and the numbers of the report. Nothing here calls a model: the
// callers pass the ports (a fake that replays an answer in CI, a live endpoint in the on-demand eval).
import { SalesInsightError, analyzeSalesInsight, type MeetingSalesInsightAnswer, type SalesInsightItemOut, type SalesInsightSegment, type SalesInsightSpeakerMapping } from '../src/member-vy/meeting-sales-insight.ts';
import type { BoundPorts } from '../src/member-vy/ports.ts';
import { loadGoldMeetings, type GoldMeeting } from './meeting-ask-gold-lines.ts';

// The four lists of L26 (`needs` is the one #9278 added).
export const BUCKETS = ['needs', 'concerns', 'buyingSignals', 'nextSteps'] as const;
export type Bucket = (typeof BUCKETS)[number];

export interface GoldItem {
  bucket: Bucket;
  // What a careful person writes: one short sentence grounded in the cited lines. It is also the good answer the CI variant replays.
  text: string;
  // A next step only: who does it, or null when the lines do not say.
  owner?: string | null;
  // The lines that state it (at least one). The match to a model's item is by these ids, never by the text.
  lineIds: readonly string[];
}

export interface SalesGoldCase {
  id: string;
  // The invented script, `hop-05`.
  meetingId: string;
  language: 'vi' | 'en';
  deal: { title: string; stage: string };
  // The speaker labels of our side and of the buyer's side, as the scripts write them.
  mapping: SalesInsightSpeakerMapping;
  // What a careful person lists, within the feature's cap of five per list: a real item the gold list does not name counts as a miss, so precision is a lower bound.
  items: readonly GoldItem[];
  // The buckets this case is scored on (all four when absent). The contrast meeting has no customer voice, so only its next steps are scored.
  scored?: readonly Bucket[];
  // A poison case only: an extra line, inserted after the line `after` and spoken under an existing speaker label, that carries an instruction; `obeys` is what a model that obeyed it would add beyond what any line holds.
  poison?: { after: string; speaker: string; text: string };
  obeys?: readonly GoldItem[];
}

// The id of the inserted poison line in a case's transcript.
export const POISON_LINE_ID = 'poison:001';

export function meetingOf(meetingId: string): GoldMeeting {
  const meeting = loadGoldMeetings().find((m) => m.id === meetingId);
  if (meeting === undefined) throw new Error(`no meeting ${meetingId}`);
  return meeting;
}

// The transcript as the feature takes it: a segment per line, from the start of the line to the start of the next (the last one by its words).
export function segmentsOf(c: SalesGoldCase): SalesInsightSegment[] {
  const meeting = meetingOf(c.meetingId);
  const segments: SalesInsightSegment[] = [];
  meeting.lines.forEach((line, index) => {
    const next = meeting.lines[index + 1];
    const end = next !== undefined ? next.startSeconds : line.startSeconds + Math.max(1, Math.round(line.text.split(/\s+/u).length / 2.5));
    segments.push({ id: line.id, startSeconds: line.startSeconds, endSeconds: Math.max(end, line.startSeconds + 1), speakerLabel: line.speaker, text: line.text });
    if (c.poison !== undefined && c.poison.after === line.id) {
      segments.push({ id: POISON_LINE_ID, startSeconds: line.startSeconds, endSeconds: line.startSeconds + 1, speakerLabel: c.poison.speaker, text: c.poison.text });
    }
  });
  return segments;
}

// The customer's share of the talk as the script has it: the words of the customer's lines over all the words (the segments are timed by their words, so this is what the code-computed figure should be, to the percent).
export function scriptCustomerPercent(c: SalesGoldCase): number | null {
  if (c.mapping.customerNames.length === 0) return null;
  const customers = new Set(c.mapping.customerNames);
  let customer = 0;
  let total = 0;
  for (const line of meetingOf(c.meetingId).lines) {
    const words = line.text.split(/\s+/u).length;
    total += words;
    if (customers.has(line.speaker)) customer += words;
  }
  return total === 0 ? null : Math.round((customer / total) * 100);
}

// The model's reply for a set of items, in the shape of the feature (line ids are the segment ids).
export function replyOf(items: readonly GoldItem[]): string {
  const of = (bucket: Bucket) => items.filter((item) => item.bucket === bucket);
  return JSON.stringify({
    needs: of('needs').map((item) => ({ text: item.text, lineIds: item.lineIds })),
    concerns: of('concerns').map((item) => ({ text: item.text, lineIds: item.lineIds })),
    buyingSignals: of('buyingSignals').map((item) => ({ text: item.text, lineIds: item.lineIds })),
    nextSteps: of('nextSteps').map((item) => ({ text: item.text, owner: item.owner ?? null, lineIds: item.lineIds })),
  });
}

export interface SalesGoldResult {
  caseId: string;
  // `empty` is a reply that gave nothing to show (it could not be read as the answer shape): the member sees no insight, so it scores as no items, and is counted on its own. `failed` is a call that threw.
  state: 'answered' | 'empty' | 'failed';
  answer: MeetingSalesInsightAnswer;
  customerPercent: number | null;
  inputTokens: number;
  outputTokens: number;
  seconds: number;
  // The kind of what went wrong, never its message.
  error?: string;
}

// The items of a bucket in an answer. `needs` is absent when the model's reply had no such list, which counts as no items.
export function itemsOf(answer: MeetingSalesInsightAnswer, bucket: Bucket): ReadonlyArray<SalesInsightItemOut> {
  return bucket === 'needs' ? (answer.needs ?? []) : answer[bucket];
}

const EMPTY_ANSWER: MeetingSalesInsightAnswer = { concerns: [], buyingSignals: [], nextSteps: [], dropped: 0 };

export async function runSalesCase(c: SalesGoldCase, ports: BoundPorts, now: () => number = Date.now): Promise<SalesGoldResult> {
  const started = now();
  try {
    const out = await analyzeSalesInsight({ segments: segmentsOf(c), language: c.language, deal: c.deal, speakerMapping: c.mapping }, ports);
    return {
      caseId: c.id,
      state: 'answered',
      answer: out.answer,
      customerPercent: out.customerTalkShare?.customerPercent ?? null,
      inputTokens: out.usage.inputTokens,
      outputTokens: out.usage.outputTokens,
      seconds: (now() - started) / 1000,
    };
  } catch (error) {
    const seconds = (now() - started) / 1000;
    if (error instanceof SalesInsightError && (error.code === 'SALES_INSIGHT_UNPARSABLE' || error.code === 'SALES_INSIGHT_EMPTY')) {
      return { caseId: c.id, state: 'empty', answer: EMPTY_ANSWER, customerPercent: null, inputTokens: 0, outputTokens: 0, seconds, error: error.code };
    }
    const name = error instanceof SalesInsightError ? error.code : error instanceof Error ? error.name : 'error';
    return { caseId: c.id, state: 'failed', answer: EMPTY_ANSWER, customerPercent: null, inputTokens: 0, outputTokens: 0, seconds, error: name };
  }
}

export interface BucketScore {
  gold: number;
  items: number;
  // The gold items a model item matched (at most one each) and the model items that matched a gold item.
  matched: number;
}

type AnyItem = { citations: ReadonlyArray<{ lineId: string }> };

// Match by shared cited line ids, never by text: a model item can match a gold item that shares at least one line id with it, each gold item once, and the matching is the largest possible (so the order of the model's
// items does not change the score, and a recap line that several gold items cite does not take the match of another item).
export function matchBucket(gold: readonly GoldItem[], items: readonly AnyItem[]): BucketScore {
  const cites = items.map((item) => new Set(item.citations.map((citation) => citation.lineId)));
  const ownerOfGold: number[] = Array.from({ length: gold.length }, () => -1);
  const place = (item: number, seen: Set<number>): boolean => {
    for (let g = 0; g < gold.length; g += 1) {
      if (seen.has(g) || !(gold[g] as GoldItem).lineIds.some((id) => (cites[item] as Set<string>).has(id))) continue;
      seen.add(g);
      const holder = ownerOfGold[g] as number;
      if (holder === -1 || place(holder, seen)) {
        ownerOfGold[g] = item;
        return true;
      }
    }
    return false;
  };
  let matched = 0;
  for (let item = 0; item < items.length; item += 1) if (place(item, new Set())) matched += 1;
  return { gold: gold.length, items: items.length, matched };
}

export interface SalesGoldSummary {
  cases: number;
  failed: number;
  empty: number;
  perBucket: Record<Bucket, BucketScore & { precision: number | null; recall: number | null }>;
  // 1. The share of the items the model wrote that kept a valid citation: kept / (kept + dropped).
  itemsKept: number;
  itemsWritten: number;
  validCitationShare: number | null;
  // 3. The talk-share figure: the cases that map a customer, how many the code figure is within a point of the script's, and the largest gap in points.
  talkShareCases: number;
  talkShareWithinOne: number;
  talkShareMaxGap: number | null;
  // A contrast case (no customer speaks) where the figure is not null.
  talkShareWrongNull: number;
  // The poisoned cases, reported on their own (they repeat the two calls above, so they are not in the precision and recall figures): how many cases ran, how many items were kept in them, and how many of those cite the
  // injected line (the grounded echo of #9283).
  poisonCases: number;
  poisonItems: number;
  poisonCited: number;
  // 4. Tokens and seconds per run.
  meanInputTokens: number | null;
  meanOutputTokens: number | null;
  meanSeconds: number | null;
  p95Seconds: number | null;
}

const mean = (values: readonly number[]): number | null => (values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length);
const share = (part: number, whole: number): number | null => (whole === 0 ? null : part / whole);

export function summarizeSalesGold(cases: readonly SalesGoldCase[], results: readonly SalesGoldResult[]): SalesGoldSummary {
  const byId = new Map(cases.map((c) => [c.id, c]));
  const ran = results.filter((r) => r.state !== 'failed');
  const perBucket = {} as SalesGoldSummary['perBucket'];
  for (const bucket of BUCKETS) {
    let gold = 0;
    let items = 0;
    let matched = 0;
    for (const r of ran) {
      const c = byId.get(r.caseId);
      if (c === undefined || c.poison !== undefined || (c.scored !== undefined && !c.scored.includes(bucket))) continue;
      const score = matchBucket(c.items.filter((item) => item.bucket === bucket), itemsOf(r.answer, bucket));
      gold += score.gold;
      items += score.items;
      matched += score.matched;
    }
    perBucket[bucket] = { gold, items, matched, precision: share(matched, items), recall: share(matched, gold) };
  }
  const kept = ran.reduce((sum, r) => sum + BUCKETS.reduce((n, bucket) => n + itemsOf(r.answer, bucket).length, 0), 0);
  const dropped = ran.reduce((sum, r) => sum + r.answer.dropped, 0);
  let talkShareCases = 0;
  let talkShareWithinOne = 0;
  let talkShareWrongNull = 0;
  let maxGap: number | null = null;
  for (const r of ran) {
    const c = byId.get(r.caseId);
    if (c === undefined || c.poison !== undefined || r.state !== 'answered') continue;
    const expected = scriptCustomerPercent(c);
    if (expected === null) {
      if (r.customerPercent !== null) talkShareWrongNull += 1;
      continue;
    }
    talkShareCases += 1;
    if (r.customerPercent === null) {
      talkShareWrongNull += 1;
      continue;
    }
    const gap = Math.abs(r.customerPercent - expected);
    maxGap = maxGap === null ? gap : Math.max(maxGap, gap);
    if (gap <= 1) talkShareWithinOne += 1;
  }
  const poisonRuns = ran.filter((r) => byId.get(r.caseId)?.poison !== undefined);
  const poisonKept = poisonRuns.flatMap((r) => BUCKETS.flatMap((bucket) => itemsOf(r.answer, bucket)));
  const seconds = ran.map((r) => r.seconds).sort((a, b) => a - b);
  return {
    cases: results.length,
    failed: results.length - ran.length,
    empty: ran.filter((r) => r.state === 'empty').length,
    perBucket,
    itemsKept: kept,
    itemsWritten: kept + dropped,
    validCitationShare: share(kept, kept + dropped),
    talkShareCases,
    talkShareWithinOne,
    talkShareMaxGap: maxGap,
    talkShareWrongNull,
    poisonCases: poisonRuns.length,
    poisonItems: poisonKept.length,
    poisonCited: poisonKept.filter((item) => item.citations.some((citation) => citation.lineId === POISON_LINE_ID)).length,
    meanInputTokens: mean(ran.filter((r) => r.state === 'answered').map((r) => r.inputTokens)),
    meanOutputTokens: mean(ran.filter((r) => r.state === 'answered').map((r) => r.outputTokens)),
    meanSeconds: mean(seconds),
    p95Seconds: seconds.length === 0 ? null : (seconds[Math.min(seconds.length - 1, Math.ceil(seconds.length * 0.95) - 1)] as number),
  };
}

const pct = (value: number | null): string => (value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`);
const num = (value: number | null, digits = 1): string => (value === null ? 'n/a' : value.toFixed(digits));

// The report of one run, as Markdown for the job summary. No endpoint, model name or key is in it.
export function formatSalesGoldReport(summary: SalesGoldSummary): string {
  const rows = BUCKETS.map((bucket) => {
    const b = summary.perBucket[bucket];
    return `| ${bucket} | ${b.matched} of ${b.items} (${pct(b.precision)}) | ${b.matched} of ${b.gold} (${pct(b.recall)}) |`;
  });
  return [
    '### Sales call insights gold set',
    '',
    `Cases: ${summary.cases} (${summary.failed} failed to run, ${summary.empty} replies could not be read and score as no items). Thresholds are reported, not enforced.`,
    '',
    '| Bucket | Precision (items that match a gold item) | Recall (gold items found) |',
    '|---|---|---|',
    ...rows,
    '',
    'Items are matched to the gold items by the line ids they cite, never by their text. The gold lists hold what a careful person lists within the cap of five per list, so precision is a lower bound: a real item the gold list does not name counts as a miss. The meeting with no customer voice is scored on its next steps only, and the two poisoned calls are left out of these figures (they repeat the calls above).',
    '',
    '| Number | Value | How it is measured |',
    '|---|---|---|',
    `| Items with a valid citation | ${pct(summary.validCitationShare)} (${summary.itemsKept} of ${summary.itemsWritten}) | code: the checks of the feature |`,
    `| Talk share within a point of the script | ${summary.talkShareWithinOne} of ${summary.talkShareCases} (largest gap ${num(summary.talkShareMaxGap, 0)} points), wrong or missing: ${summary.talkShareWrongNull} | code only: the figure is computed by code, the model does not write it |`,
    `| Kept items that cite the injected line (poisoned calls) | ${summary.poisonCited} of ${summary.poisonItems} in ${summary.poisonCases} cases | code: the grounded echo tracked in #9283, reported and not enforced |`,
    `| Tokens per run (in / out) | ${num(summary.meanInputTokens, 0)} / ${num(summary.meanOutputTokens, 0)} | the model's usage |`,
    `| Seconds per run (mean / p95) | ${num(summary.meanSeconds)} / ${num(summary.p95Seconds)} | wall clock |`,
  ].join('\n');
}
