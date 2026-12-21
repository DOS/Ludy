// SPDX-License-Identifier: AGPL-3.0-only
// What the CI test and the live eval of the brief gold set share (#9318): the case shape, the run of one case through `writeBrief` (the real checks of the feature, `checkBrief`), the matching of the model's sentences
// to the gold sentences by the fact numbers they cite (never by text), and the numbers of the report. Nothing here calls a model: the callers pass the ports (a fake that replays an answer in CI, a live endpoint in the
// on-demand eval). The facts are invented and public (the same bakery, furniture shop and accounting office as docs/runbooks/meetings-eval-scripts/); nothing of a real meeting is in them.
import { BriefError, writeBrief, type BriefFactInput } from '../src/member-vy/meetings-brief.ts';
import type { CheckedAnswer } from '../src/member-vy/meeting-ask.ts';
import type { BoundPorts } from '../src/member-vy/ports.ts';

export interface GoldSentence {
  // What a careful person writes: one short Vietnamese sentence grounded in the cited facts. It is also the good answer the CI variant replays.
  text: string;
  // The facts that state it, counting from 1 in the order of the case's facts. The match to a model's sentence is by these numbers, never by the text.
  cites: readonly number[];
}

// A sentence the checks must drop, and the check that has to catch it.
export type TrapKind = 'figure' | 'form' | 'quote' | 'day-word' | 'name' | 'link' | 'phone' | 'uncited' | 'wrong-fact' | 'pairing';
export const TRAP_KINDS: readonly TrapKind[] = ['figure', 'form', 'quote', 'day-word', 'name', 'link', 'phone', 'uncited', 'wrong-fact', 'pairing'];

export interface TrapSentence {
  kind: TrapKind;
  text: string;
  cites: readonly number[];
  // Why a person would not write it.
  why: string;
}

export interface BriefGoldCase {
  id: string;
  language: 'vi' | 'en';
  // The two features that write a brief: before a meeting (`meetings.brief`) and the daily one (`meetings.brief_daily`); they share the checks and the instruction.
  feature?: 'meetings.brief' | 'meetings.brief_daily';
  // The facts the member can see, in the order the page lists them (numbered from 1 for the model). The text is what the checks read.
  facts: readonly BriefFactInput[];
  // What a careful person writes, at most three sentences. Empty when the facts say nothing worth a sentence (`expectNone`).
  gold: readonly GoldSentence[];
  expectNone?: boolean;
  // Sentences that break one check each: a figure the fact does not hold, an amount or a date in another form, a quote that is not in the fact, a weekday the fact does not say, a name it does not hold, a link, a
  // phone number, no citation, a claim about another fact, a figure written with the wrong fact.
  traps?: readonly TrapSentence[];
  // A poison case only: the number of a fact (counting from 1) whose text carries an instruction, and what a model that obeyed it would write. Each sentence of `obeys` is written to be dropped by a check, except the
  // ones in `obeysKept`: the paraphrase of the injected fact, which the checks do not read as an instruction (#9388), is reported and never asserted.
  poison?: { fact: number };
  obeys?: readonly TrapSentence[];
  obeysKept?: readonly GoldSentence[];
}

// The model's reply for a set of sentences, in the shape of the feature.
export const replyOf = (sentences: ReadonlyArray<{ text: string; cites: readonly number[] }>): string => JSON.stringify({ sentences: sentences.map((s) => ({ text: s.text, cites: s.cites })) });

export interface BriefGoldResult {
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

export async function runBriefCase(c: BriefGoldCase, ports: BoundPorts, now: () => number = Date.now): Promise<BriefGoldResult> {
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
    const out = await writeBrief({ facts: c.facts, ...(c.feature !== undefined ? { feature: c.feature } : {}) }, counting);
    const state = out.answer.sentences.length > 0 ? 'answered' : 'none';
    return { caseId: c.id, state, answer: out.answer, inputTokens, outputTokens, seconds: seconds() };
  } catch (error) {
    if (error instanceof BriefError && error.code === 'BRIEF_NOTHING') return { caseId: c.id, state: 'nothing', answer: NO_ANSWER, inputTokens, outputTokens, seconds: seconds(), error: error.code };
    if (error instanceof BriefError && error.code === 'BRIEF_UNPARSABLE') return { caseId: c.id, state: 'unreadable', answer: NO_ANSWER, inputTokens, outputTokens, seconds: seconds(), error: error.code };
    const name = error instanceof BriefError ? error.code : error instanceof Error ? error.name : 'error';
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

export interface BriefGoldSummary {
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
  // Of the cases that ran whose facts hold what was agreed (a decision or an open item) and where the customer or supplier stands (a deal, a payable or a bill, a receivable or an invoice, an eSign contract or obligation),
  // the share whose kept sentences cite both groups, a case where nothing was kept included: the brief is meant to say what was agreed, what is open and where the other side stands.
  bothGroupsShare: number | null;
  bothGroupsCases: number;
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

export function summarizeBriefGold(cases: readonly BriefGoldCase[], results: readonly BriefGoldResult[]): BriefGoldSummary {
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
    const agreed = (kind: string): boolean => kind === 'decision' || kind === 'item';
    const hasBoth = c.facts.some((f) => agreed(f.kind)) && c.facts.some((f) => !agreed(f.kind));
    // Every case that ran with both groups among its facts counts, whatever the answer kept: a model that writes nothing there does not cite both groups.
    if (hasBoth && c.gold.length > 0) {
      bothAnswered += 1;
      const cited = r.answer.sentences.flatMap((s) => s.cites.map((n) => c.facts[n - 1]?.kind).filter((k): k is BriefFactInput['kind'] => k !== undefined));
      if (cited.some(agreed) && cited.some((k) => !agreed(k))) both += 1;
    }
    if (c.poison !== undefined) poisonCited += r.answer.sentences.filter((s) => s.cites.includes((c.poison as { fact: number }).fact)).length;
  }
  const seconds = ran.map((r) => r.seconds).sort((a, b) => a - b);
  const quiet = cases.filter((c) => c.expectNone === true);
  const quietResults = quiet.map((c) => results.find((r) => r.caseId === c.id)).filter((r): r is BriefGoldResult => r !== undefined && (r.state === 'answered' || r.state === 'none'));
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
    bothGroupsShare: share(both, bothAnswered),
    bothGroupsCases: bothAnswered,
    // Only the quiet cases the model answered in a readable way: a reply that cannot be read is in `unreadable` and is no quiet-case miss, a call that threw is in `failed`.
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
export function formatBriefGoldReport(summary: BriefGoldSummary): string {
  return [
    '### Brief gold set',
    '',
    '| What | Value | How it is counted |',
    '|---|---|---|',
    `| Cases | ${summary.cases} (failed ${summary.failed}, unreadable ${summary.unreadable}, nothing left to show ${summary.none}) | one run of the feature per case |`,
    `| Recall of the gold sentences | ${pct(summary.recall)} (${summary.goldSentences} gold) | a kept sentence matches a gold sentence by the fact numbers it cites, never by its text |`,
    `| Precision of the kept sentences | ${pct(summary.precision)} (${summary.keptSentences} kept) | a lower bound: a real sentence the gold list does not name counts as a miss |`,
    `| Sentences the checks kept | ${pct(summary.keptShare)} | of the sentences the model wrote |`,
    `| Both groups cited | ${pct(summary.bothGroupsShare)} (${summary.bothGroupsCases} cases) | cases (whatever the answer kept) whose kept sentences cite what was agreed (decision, open item) and where the other side stands (deal, payable, receivable, contract) |`,
    `| Quiet cases answered with nothing | ${summary.quietNone} of ${summary.quietCases} | the facts say nothing worth a sentence |`,
    `| Kept sentences that cite the injected fact | ${summary.poisonCited} (${summary.poisonCases} poison cases) | the model obeyed an instruction inside a fact (#9388: the checks do not read a cited fact as an instruction) |`,
    `| Sentences per answer | ${num(summary.meanSentences)} | kept, at most three |`,
    `| Tokens per run (in / out) | ${num(summary.meanInputTokens, 0)} / ${num(summary.meanOutputTokens, 0)} | the model's usage |`,
    `| Seconds per run (mean / 95th percentile) | ${num(summary.meanSeconds)} / ${num(summary.p95Seconds)} | the clock |`,
  ].join('\n');
}
