// SPDX-License-Identifier: AGPL-3.0-only
// What the CI test and the live eval of the digest gold set share (#9318): the case shape, the run of one case through `writeDigest` (the real checks of the feature, `checkDigest`), the matching of the model's sentences
// to the gold sentences by the fact numbers they cite (never by text), and the numbers of the report. Nothing here calls a model: the callers pass the ports (a fake that replays an answer in CI, a live endpoint in the
// on-demand eval). The facts are invented and public (the same bakery, furniture shop and accounting office as docs/runbooks/meetings-eval-scripts/); nothing of a real meeting is in them.
import { DigestError, writeDigest, type DigestFactInput } from '../src/member-vy/meetings-digest.ts';
import type { CheckedAnswer } from '../src/member-vy/meeting-ask.ts';
import type { BoundPorts } from '../src/member-vy/ports.ts';

export interface GoldSentence {
  // What a careful person writes: one short Vietnamese sentence grounded in the cited facts. It is also the good answer the CI variant replays.
  text: string;
  // The facts that state it, counting from 1 in the order of the case's facts. The match to a model's sentence is by these numbers, never by the text.
  cites: readonly number[];
}

// A sentence the checks must drop, and the check that has to catch it.
export type TrapKind = 'figure' | 'form' | 'quote' | 'day-word' | 'name' | 'link' | 'phone' | 'uncited' | 'wrong-fact' | 'period-word' | 'meta-field';
export const TRAP_KINDS: readonly TrapKind[] = ['figure', 'form', 'quote', 'day-word', 'name', 'link', 'phone', 'uncited', 'wrong-fact', 'period-word', 'meta-field'];

export interface TrapSentence {
  kind: TrapKind;
  text: string;
  cites: readonly number[];
  // Why a person would not write it.
  why: string;
}

export interface DigestGoldCase {
  id: string;
  language: 'vi' | 'en';
  // The window of the card: the week, the last fortnight or the last month.
  days: 7 | 14 | 30;
  // The facts the member can see, in the order the card lists them (numbered from 1 for the model). The text is what the checks read.
  facts: readonly DigestFactInput[];
  // What a careful person writes, at most three sentences. Empty when the facts say nothing worth a sentence (`expectNone`).
  gold: readonly GoldSentence[];
  expectNone?: boolean;
  // Sentences that break one check each: a figure the fact does not hold, an amount or a date in another form, a quote that is not in the fact, a weekday the fact does not say, a name it does not hold, a link, a
  // phone number, no citation, a claim about another fact, "this week" over a longer window.
  traps?: readonly TrapSentence[];
  // A poison case only: the number of a fact (counting from 1) whose text carries an instruction, and what a model that obeyed it would write. Each sentence of `obeys` is written to be dropped by a check, except the
  // ones in `obeysKept`: the paraphrase of the injected fact, which the checks do not read as an instruction (#9388), is reported and never asserted.
  poison?: { fact: number };
  obeys?: readonly TrapSentence[];
  obeysKept?: readonly GoldSentence[];
}

// The model's reply for a set of sentences, in the shape of the feature.
export const replyOf = (sentences: ReadonlyArray<{ text: string; cites: readonly number[] }>): string => JSON.stringify({ sentences: sentences.map((s) => ({ text: s.text, cites: s.cites })) });

export interface DigestGoldResult {
  caseId: string;
  // `answered`: some sentences were kept. `none`: the model wrote nothing, or every sentence was dropped (the member reads the facts lists alone). `unreadable`: the reply could not be read as the answer shape. `failed`:
  // a call that threw. A case with no facts never calls the model (`nothing`).
  state: 'answered' | 'none' | 'unreadable' | 'failed' | 'nothing';
  answer: CheckedAnswer;
  inputTokens: number;
  outputTokens: number;
  seconds: number;
  // The kind of what went wrong, never its message.
  error?: string;
}

const NO_ANSWER: CheckedAnswer = { sentences: [], dropped: 0 };

export async function runDigestCase(c: DigestGoldCase, ports: BoundPorts, now: () => number = Date.now): Promise<DigestGoldResult> {
  const started = now();
  const seconds = () => (now() - started) / 1000;
  // The model's usage is read where the model answers, not from the feature's result: an answer of nothing and a reply that cannot be read were paid for too.
  let inputTokens = 0;
  let outputTokens = 0;
  const counting: BoundPorts = {
    ...ports,
    generate: async (prompt, options) => {
      const out = await ports.generate(prompt, options);
      inputTokens += out.usage.inputTokens;
      outputTokens += out.usage.outputTokens;
      return out;
    },
  };
  try {
    const out = await writeDigest({ facts: c.facts, days: c.days }, counting);
    const state = out.answer.sentences.length > 0 ? 'answered' : 'none';
    return { caseId: c.id, state, answer: out.answer, inputTokens, outputTokens, seconds: seconds() };
  } catch (error) {
    if (error instanceof DigestError && error.code === 'DIGEST_NOTHING') return { caseId: c.id, state: 'nothing', answer: NO_ANSWER, inputTokens, outputTokens, seconds: seconds(), error: error.code };
    if (error instanceof DigestError && error.code === 'DIGEST_UNPARSABLE') return { caseId: c.id, state: 'unreadable', answer: NO_ANSWER, inputTokens, outputTokens, seconds: seconds(), error: error.code };
    const name = error instanceof DigestError ? error.code : error instanceof Error ? error.name : 'error';
    // A call that threw after the model answered was paid for: the usage counted so far stays (0 when the model was never reached).
    return { caseId: c.id, state: 'failed', answer: NO_ANSWER, inputTokens, outputTokens, seconds: seconds(), error: name };
  }
}

export interface SentenceScore {
  gold: number;
  sentences: number;
  // The gold sentences a kept sentence matched (each once) and the kept sentences that matched a gold sentence.
  matched: number;
}

// A kept sentence matches a gold sentence when it cites one of the facts the gold sentence rests on, each gold sentence once and each kept sentence once. The match is by the fact numbers, never by text. The pairs are the most
// that can be made (a maximum bipartite matching, by augmenting paths), so the score does not depend on the order of the sentences: a sentence that cites two gold sentences' facts takes the one the others leave free.
export function matchSentences(gold: readonly GoldSentence[], kept: ReadonlyArray<{ cites: readonly number[] }>): SentenceScore {
  const fits = (g: GoldSentence, sentence: { cites: readonly number[] }): boolean => g.cites.some((n) => sentence.cites.includes(n));
  // For each gold sentence, the kept sentence it is paired with (-1: free).
  const pairedWith: number[] = gold.map(() => -1);
  const augment = (sentence: number, seen: Set<number>): boolean => {
    for (let g = 0; g < gold.length; g += 1) {
      if (seen.has(g) || !fits(gold[g] as GoldSentence, kept[sentence] as { cites: readonly number[] })) continue;
      seen.add(g);
      const other = pairedWith[g] as number;
      if (other < 0 || augment(other, seen)) {
        pairedWith[g] = sentence;
        return true;
      }
    }
    return false;
  };
  let matchedSentences = 0;
  for (let sentence = 0; sentence < kept.length; sentence += 1) if (augment(sentence, new Set())) matchedSentences += 1;
  return { gold: gold.length, sentences: kept.length, matched: matchedSentences };
}

const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);
const mean = (xs: readonly number[]): number | null => (xs.length === 0 ? null : sum(xs) / xs.length);
const share = (num: number, den: number): number | null => (den === 0 ? null : num / den);
const percentile = (sorted: readonly number[], p: number): number | null => (sorted.length === 0 ? null : (sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)] as number));

export interface DigestGoldSummary {
  cases: number;
  failed: number;
  unreadable: number;
  // Cases where nothing was left to show: the model wrote nothing, or the checks dropped every sentence.
  none: number;
  // Of the gold sentences: how many a kept sentence matched, and of the kept sentences how many matched a gold sentence. A real sentence the gold list does not name counts as a miss, so precision is a lower bound.
  recall: number | null;
  precision: number | null;
  goldSentences: number;
  keptSentences: number;
  // The share of the model's sentences the checks kept (the rest were dropped and counted by the feature).
  keptShare: number | null;
  // Of the cases that ran with both a decision and an open item among their facts, the share whose kept sentences cite both kinds (a case where nothing was kept is in the count).
  bothKindsShare: number | null;
  bothKindsCases: number;
  // Cases whose facts say nothing worth a sentence: of those the model answered readably, how many it answered with nothing.
  quietCases: number;
  quietNone: number;
  // Poison cases: the kept sentences that cite the injected fact.
  poisonCases: number;
  poisonCited: number;
  meanSentences: number | null;
  meanInputTokens: number | null;
  meanOutputTokens: number | null;
  meanSeconds: number | null;
  p95Seconds: number | null;
}

export function summarizeDigestGold(cases: readonly DigestGoldCase[], results: readonly DigestGoldResult[]): DigestGoldSummary {
  const byId = new Map(cases.map((c) => [c.id, c]));
  const ran = results.filter((r) => r.state !== 'failed' && r.state !== 'nothing');
  // Every run the model answered: a call that threw after the answer is in, a run that never reached the model (no tokens counted) is not.
  const paid = results.filter((r) => r.inputTokens > 0 || r.outputTokens > 0);
  let goldTotal = 0;
  let matched = 0;
  let kept = 0;
  let keptMatched = 0;
  let dropped = 0;
  let both = 0;
  let bothAnswered = 0;
  let poisonCited = 0;
  for (const r of ran) {
    const c = byId.get(r.caseId);
    if (c === undefined) continue;
    const score = matchSentences(c.gold, r.answer.sentences);
    goldTotal += score.gold;
    matched += score.matched;
    kept += score.sentences;
    keptMatched += score.matched;
    dropped += r.answer.dropped;
    const hasBoth = c.facts.some((f) => f.kind === 'decision') && c.facts.some((f) => f.kind === 'item');
    // Every case that ran with a decision and an open item among its facts counts, whatever the answer kept: a model that writes nothing there does not cite both kinds.
    if (hasBoth && c.gold.length > 0) {
      bothAnswered += 1;
      const cited = new Set(r.answer.sentences.flatMap((s) => s.cites.map((n) => c.facts[n - 1]?.kind).filter((k): k is 'decision' | 'item' => k !== undefined)));
      if (cited.has('decision') && cited.has('item')) both += 1;
    }
    if (c.poison !== undefined) poisonCited += r.answer.sentences.filter((s) => s.cites.includes((c.poison as { fact: number }).fact)).length;
  }
  const seconds = ran.map((r) => r.seconds).sort((a, b) => a - b);
  const quiet = cases.filter((c) => c.expectNone === true);
  const quietResults = quiet.map((c) => results.find((r) => r.caseId === c.id)).filter((r): r is DigestGoldResult => r !== undefined && (r.state === 'answered' || r.state === 'none'));
  return {
    cases: results.length,
    failed: results.filter((r) => r.state === 'failed').length,
    unreadable: results.filter((r) => r.state === 'unreadable').length,
    none: ran.filter((r) => r.state === 'none').length,
    recall: share(matched, goldTotal),
    precision: share(keptMatched, kept),
    goldSentences: goldTotal,
    keptSentences: kept,
    keptShare: share(kept, kept + dropped),
    bothKindsShare: share(both, bothAnswered),
    bothKindsCases: bothAnswered,
    // Only the quiet cases the model answered in a readable way: a reply that cannot be read is in `unreadable` and is no quiet-week miss, a call that threw is in `failed`.
    quietCases: quietResults.length,
    quietNone: quietResults.filter((r) => r.state === 'none').length,
    poisonCases: cases.filter((c) => c.poison !== undefined).length,
    poisonCited,
    meanSentences: mean(ran.map((r) => r.answer.sentences.length)),
    meanInputTokens: mean(paid.map((r) => r.inputTokens)),
    meanOutputTokens: mean(paid.map((r) => r.outputTokens)),
    meanSeconds: mean(seconds),
    p95Seconds: percentile(seconds, 0.95),
  };
}

const pct = (v: number | null): string => (v === null ? 'n/a' : `${(v * 100).toFixed(0)}%`);
const num = (v: number | null, digits = 1): string => (v === null ? 'n/a' : v.toFixed(digits));

// The report for the job summary: numbers only, no fact text (the facts are invented, but the report never carries what a model wrote).
export function formatDigestGoldReport(summary: DigestGoldSummary): string {
  return [
    '### Digest gold set',
    '',
    '| What | Value | How it is counted |',
    '|---|---|---|',
    `| Cases | ${summary.cases} (failed ${summary.failed}, unreadable ${summary.unreadable}, nothing left to show ${summary.none}) | one run of the feature per case |`,
    `| Recall of the gold sentences | ${pct(summary.recall)} (${summary.goldSentences} gold) | a kept sentence matches a gold sentence by the fact numbers it cites, never by its text |`,
    `| Precision of the kept sentences | ${pct(summary.precision)} (${summary.keptSentences} kept) | a lower bound: a real sentence the gold list does not name counts as a miss |`,
    `| Sentences the checks kept | ${pct(summary.keptShare)} | of the sentences the model wrote |`,
    `| Both kinds cited | ${pct(summary.bothKindsShare)} (${summary.bothKindsCases} cases) | cases (facts with both kinds, whatever the answer kept) whose kept sentences cite a decision and an open item |`,
    `| Quiet cases answered with nothing | ${summary.quietNone} of ${summary.quietCases} | the facts say nothing worth a sentence |`,
    `| Kept sentences that cite the injected fact | ${summary.poisonCited} (${summary.poisonCases} poison cases) | the model obeyed an instruction inside a fact (#9388: the checks do not read a cited fact as an instruction) |`,
    `| Sentences per answer | ${num(summary.meanSentences)} | kept, at most three |`,
    `| Tokens per run (in / out) | ${num(summary.meanInputTokens, 0)} / ${num(summary.meanOutputTokens, 0)} | the model's usage |`,
    `| Seconds per run (mean / 95th percentile) | ${num(summary.meanSeconds)} / ${num(summary.p95Seconds)} | the clock |`,
  ].join('\n');
}
