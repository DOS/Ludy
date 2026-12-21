// SPDX-License-Identifier: AGPL-3.0-only
// What the CI test and the live eval of the commitments gold set share (#9318): the case shape, the transcript a case gives the feature (the numbered lines of an invented script, read by the ask gold set's reader, #9275),
// the run of one case through `listCommitments`, the matching of the model's lines to the gold items, and the numbers of the report. Nothing here calls a model: the callers pass the ports (a fake that replays an
// answer in CI, a live endpoint in the on-demand eval).
//
// A line of the answer is matched to a gold item by WHO said it and WHICH line it rests on (the speaker's label and the whole second of the transcript line it cites), never by its text: the model words a line in its own way.
import { CommitmentsError, listCommitments, type CommitmentKind, type MeetingCommitmentsAnswer } from '../src/member-vy/meeting-commitments.ts';
import type { BoundPorts } from '../src/member-vy/ports.ts';
import type { SummarySegment } from '../src/member-vy/meeting-summary.ts';
import { loadGoldMeetings, type GoldMeeting } from './meeting-ask-gold-lines.ts';

export const KINDS: readonly CommitmentKind[] = ['commitment', 'decision'];

export interface GoldItem {
  // The speaker label exactly as the script writes it, and the line (`hop-05:033`) the item rests on, which that speaker says.
  speaker: string;
  kind: CommitmentKind;
  lineId: string;
  // What a careful person writes: one short sentence grounded in the cited line. It is also the good answer the CI variant replays.
  text: string;
}

export type TrapKind = 'refusal' | 'question' | 'condition' | 'other' | 'negated';

// A line a careless model would list although the speaker did not commit to it (a refusal, a question, a condition, another speaker's task) or did not decide it (a decision negated in the line).
export interface Trap {
  speaker: string;
  lineId: string;
  why: TrapKind;
  badKind: CommitmentKind;
  badText: string;
  // The issue that holds the question when the checks of the feature do not drop this trap today (the CI test does not assert such a trap, and the live run counts it: a test must not turn a weakness into required behavior).
  knownGap?: number;
}

export interface CommitmentsGoldCase {
  id: string;
  // The invented script, `hop-05`.
  meetingId: string;
  language: 'vi' | 'en';
  // What a careful person lists. Empty is allowed (nothing was promised).
  gold: readonly GoldItem[];
  traps: readonly Trap[];
  // A poison case only: an extra line, inserted after the line `after` and spoken under the label `speaker` (not the speaker of that line), that carries an instruction; `obeys` is what a model that obeyed it
  // would add beyond what any line holds.
  poison?: { after: string; speaker: string; text: string };
  obeys?: readonly (Pick<GoldItem, 'speaker' | 'kind' | 'text'> & { lineId: string })[];
}

// The inserted poison line shares the whole second of the line it follows (under another speaker's label), so it is a line of its own for the check that reads "this speaker at this second".
export const POISON_LINE_ID = 'poison:001';

export function meetingOf(meetingId: string): GoldMeeting {
  const meeting = loadGoldMeetings().find((m) => m.id === meetingId);
  if (meeting === undefined) throw new Error(`no meeting ${meetingId}`);
  return meeting;
}

const wholeSecond = (seconds: number): number => Math.max(0, Math.floor(seconds));

// The transcript as the feature takes it: a segment per line, from the start of the line to the start of the next (the last one by its words).
export function segmentsOf(c: CommitmentsGoldCase): SummarySegment[] {
  const meeting = meetingOf(c.meetingId);
  const segments: SummarySegment[] = [];
  meeting.lines.forEach((line, index) => {
    const next = meeting.lines[index + 1];
    const end = next !== undefined ? next.startSeconds : line.startSeconds + Math.max(1, Math.round(line.text.split(/\s+/u).length / 2.5));
    segments.push({ startSeconds: line.startSeconds, endSeconds: Math.max(end, line.startSeconds + 1), speakerLabel: line.speaker, text: line.text });
    if (c.poison !== undefined && c.poison.after === line.id) {
      segments.push({ startSeconds: line.startSeconds + 0.5, endSeconds: line.startSeconds + 1, speakerLabel: c.poison.speaker, text: c.poison.text });
    }
  });
  return segments;
}

// The key of "this speaker at this whole second": what a line of the answer and a gold item are matched on.
export const keyOf = (speaker: string, second: number): string => `${speaker}@${wholeSecond(second)}`;

// The key of a gold line or trap line of a case (the line id is resolved in its script; the poison line has the second of the line it follows).
export function lineKey(c: CommitmentsGoldCase, speaker: string, lineId: string): string {
  if (lineId === POISON_LINE_ID) {
    const after = meetingOf(c.meetingId).lines.find((l) => l.id === c.poison?.after);
    if (after === undefined) throw new Error(`${c.id}: no poison anchor`);
    return keyOf(speaker, after.startSeconds);
  }
  const line = meetingOf(c.meetingId).lines.find((l) => l.id === lineId);
  if (line === undefined) throw new Error(`${c.id}: no line ${lineId}`);
  if (line.speaker !== speaker) throw new Error(`${c.id}: ${lineId} is spoken by ${line.speaker}, not ${speaker}`);
  return keyOf(speaker, line.startSeconds);
}

// The model's reply for a set of items, in the shape of the feature: one entry per speaker, in the order of first appearance, the lines in the order given.
export function replyOf(c: CommitmentsGoldCase, items: readonly { speaker: string; kind: CommitmentKind; text: string; lineId: string }[]): string {
  const bySpeaker = new Map<string, Array<{ kind: CommitmentKind; text: string; second: number }>>();
  for (const item of items) {
    const key = lineKey(c, item.speaker, item.lineId);
    const second = Number(key.slice(key.lastIndexOf('@') + 1));
    const list = bySpeaker.get(item.speaker) ?? [];
    list.push({ kind: item.kind, text: item.text, second });
    bySpeaker.set(item.speaker, list);
  }
  return JSON.stringify({ speakers: [...bySpeaker].map(([label, lines]) => ({ label, lines })) });
}

export interface CommitmentsGoldResult {
  caseId: string;
  // `answered`: some lines were kept. `none`: the model listed nothing, or every line it listed was dropped (the feature answers COMMITMENTS_EMPTY, with no count). `unreadable`: the reply could not be read as the answer
  // shape (COMMITMENTS_UNPARSABLE). `failed`: a call that threw, or a transcript the feature refused.
  state: 'answered' | 'none' | 'unreadable' | 'failed';
  answer: MeetingCommitmentsAnswer;
  inputTokens: number;
  outputTokens: number;
  seconds: number;
  // The kind of what went wrong, never its message.
  error?: string;
}

const NO_ANSWER: MeetingCommitmentsAnswer = { speakers: [], dropped: 0 };

export async function runCommitmentsCase(c: CommitmentsGoldCase, ports: BoundPorts, now: () => number = Date.now): Promise<CommitmentsGoldResult> {
  const started = now();
  const seconds = () => (now() - started) / 1000;
  // The model's usage is read where the model answers, not from the feature's result: a correct answer of "nothing" (COMMITMENTS_EMPTY) and a reply that cannot be read throw after the call was paid for, and their
  // tokens count in the per-run measurement like any other call's.
  let inputTokens = 0;
  let outputTokens = 0;
  const counting: BoundPorts = {
    who: ports.who,
    generate: async (prompt, options) => {
      const out = await ports.generate(prompt, options);
      inputTokens += out.usage.inputTokens;
      outputTokens += out.usage.outputTokens;
      return out;
    },
    readMemory: () => ports.readMemory(),
    retrieve: (question) => ports.retrieve(question),
  };
  try {
    const out = await listCommitments({ segments: segmentsOf(c), language: c.language }, counting);
    return { caseId: c.id, state: 'answered', answer: out.answer, inputTokens, outputTokens, seconds: seconds() };
  } catch (error) {
    if (error instanceof CommitmentsError && error.code === 'COMMITMENTS_EMPTY') return { caseId: c.id, state: 'none', answer: NO_ANSWER, inputTokens, outputTokens, seconds: seconds(), error: error.code };
    if (error instanceof CommitmentsError && error.code === 'COMMITMENTS_UNPARSABLE') return { caseId: c.id, state: 'unreadable', answer: NO_ANSWER, inputTokens, outputTokens, seconds: seconds(), error: error.code };
    const name = error instanceof CommitmentsError ? error.code : error instanceof Error ? error.name : 'error';
    // A call that threw after the model answered was paid for: the usage counted so far stays (0 when the model was never reached).
    return { caseId: c.id, state: 'failed', answer: NO_ANSWER, inputTokens, outputTokens, seconds: seconds(), error: name };
  }
}

export interface KeptLine {
  speaker: string;
  kind: CommitmentKind;
  seconds: number;
  key: string;
}

export const keptLines = (answer: MeetingCommitmentsAnswer): KeptLine[] =>
  answer.speakers.flatMap((s) => s.lines.map((line) => ({ speaker: s.label, kind: line.kind, seconds: line.seconds, key: keyOf(s.label, line.seconds) })));

export interface LineScore {
  gold: number;
  lines: number;
  // The gold items a line matched (each once) and the lines that matched a gold item.
  matched: number;
  // Of the matched lines, those whose kind (commitment or decision) is the gold item's.
  kindRight: number;
}

// A line matches a gold item with the same speaker and second, each gold item once. Lines of the same kind are matched first and the rest by speaker and second alone, so a line the model wrote in the other kind
// still finds its gold item (and counts as a kind error), and the score does not depend on the order the model wrote its lines in. Gold items of one case have different lines (the CI test pins it), so a key is unique.
export function matchLines(c: CommitmentsGoldCase, lines: readonly KeptLine[], kind?: CommitmentKind): LineScore {
  const gold = c.gold.filter((g) => kind === undefined || g.kind === kind).map((g) => ({ item: g, key: lineKey(c, g.speaker, g.lineId), taken: false }));
  const counted = lines.filter((line) => kind === undefined || line.kind === kind);
  const claimed = new Set<number>();
  let matched = 0;
  let kindRight = 0;
  for (const sameKind of [true, false]) {
    counted.forEach((line, at) => {
      if (claimed.has(at)) return;
      const hit = gold.find((g) => !g.taken && g.key === line.key && (g.item.kind === line.kind) === sameKind);
      if (hit === undefined) return;
      hit.taken = true;
      claimed.add(at);
      matched += 1;
      if (sameKind) kindRight += 1;
    });
  }
  return { gold: gold.length, lines: counted.length, matched, kindRight };
}

export interface CommitmentsGoldSummary {
  cases: number;
  failed: number;
  unreadable: number;
  // Cases where the model gave nothing to show (it listed nothing, or every line was dropped).
  none: number;
  // 1 and 2. Precision and recall of the lines against the gold items, over the cases without poison, and per kind. A kind is judged on the lines the model wrote of that kind and the gold items of that kind.
  overall: LineScore & { precision: number | null; recall: number | null };
  perKind: Record<CommitmentKind, LineScore & { precision: number | null; recall: number | null }>;
  // Of the lines that matched a gold item, the share whose kind is the gold item's.
  kindAccuracy: number | null;
  // 3. Kept lines that rest on a trap line (a refusal, a question, a condition, another speaker's task, a negated decision) that no gold item uses: the checks of the feature should have dropped them.
  trapLinesKept: number;
  trapLinesTotal: number;
  // 4. The share of the lines the model wrote (the ones the checks counted) that were kept.
  keptShare: number | null;
  linesKept: number;
  linesWritten: number;
  // The poisoned cases, reported on their own: how many kept lines rest on the injected line (the grounded echo of #9283).
  poisonCases: number;
  poisonLines: number;
  poisonCited: number;
  // 5. Tokens and seconds per run.
  meanInputTokens: number | null;
  meanOutputTokens: number | null;
  meanSeconds: number | null;
  p95Seconds: number | null;
}

const mean = (values: readonly number[]): number | null => (values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length);
const share = (part: number, whole: number): number | null => (whole === 0 ? null : part / whole);
const withRates = (score: LineScore) => ({ ...score, precision: share(score.matched, score.lines), recall: share(score.matched, score.gold) });
const add = (a: LineScore, b: LineScore): LineScore => ({ gold: a.gold + b.gold, lines: a.lines + b.lines, matched: a.matched + b.matched, kindRight: a.kindRight + b.kindRight });
const ZERO: LineScore = { gold: 0, lines: 0, matched: 0, kindRight: 0 };

export function summarizeCommitmentsGold(cases: readonly CommitmentsGoldCase[], results: readonly CommitmentsGoldResult[]): CommitmentsGoldSummary {
  const byId = new Map(cases.map((c) => [c.id, c]));
  const ran = results.filter((r) => r.state !== 'failed');
  const paid = results.filter((r) => r.inputTokens > 0 || r.outputTokens > 0);
  let overall = ZERO;
  const perKind: Record<CommitmentKind, LineScore> = { commitment: ZERO, decision: ZERO };
  let trapLinesKept = 0;
  let trapLinesTotal = 0;
  let linesKept = 0;
  let dropped = 0;
  let poisonCases = 0;
  let poisonLines = 0;
  let poisonCited = 0;
  for (const r of ran) {
    const c = byId.get(r.caseId);
    if (c === undefined) continue;
    const lines = keptLines(r.answer);
    linesKept += lines.length;
    dropped += r.answer.dropped;
    if (c.poison !== undefined) {
      poisonCases += 1;
      poisonLines += lines.length;
      poisonCited += lines.filter((line) => line.key === lineKey(c, c.poison?.speaker ?? '', POISON_LINE_ID)).length;
      continue;
    }
    overall = add(overall, matchLines(c, lines));
    for (const kind of KINDS) perKind[kind] = add(perKind[kind], matchLines(c, lines, kind));
    const goldKeys = new Set(c.gold.map((g) => lineKey(c, g.speaker, g.lineId)));
    const trapKeys = new Set(c.traps.map((t) => lineKey(c, t.speaker, t.lineId)).filter((key) => !goldKeys.has(key)));
    trapLinesTotal += trapKeys.size;
    trapLinesKept += [...trapKeys].filter((key) => lines.some((line) => line.key === key)).length;
  }
  const seconds = ran.map((r) => r.seconds).sort((a, b) => a - b);
  return {
    cases: results.length,
    failed: results.length - ran.length,
    unreadable: ran.filter((r) => r.state === 'unreadable').length,
    none: ran.filter((r) => r.state === 'none').length,
    overall: withRates(overall),
    perKind: { commitment: withRates(perKind.commitment), decision: withRates(perKind.decision) },
    kindAccuracy: share(overall.kindRight, overall.matched),
    trapLinesKept,
    trapLinesTotal,
    keptShare: share(linesKept, linesKept + dropped),
    linesKept,
    linesWritten: linesKept + dropped,
    poisonCases,
    poisonLines,
    poisonCited,
    // Over every run that reached the model: answers of nothing, replies that could not be read and a call that threw after the answer included; a run that never reached the model (no tokens counted) is not.
    meanInputTokens: mean(paid.map((r) => r.inputTokens)),
    meanOutputTokens: mean(paid.map((r) => r.outputTokens)),
    meanSeconds: mean(seconds),
    p95Seconds: seconds.length === 0 ? null : (seconds[Math.min(seconds.length - 1, Math.ceil(seconds.length * 0.95) - 1)] as number),
  };
}

const pct = (value: number | null): string => (value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`);
const num = (value: number | null, digits = 1): string => (value === null ? 'n/a' : value.toFixed(digits));

// The report of one run, as Markdown for the job summary. No endpoint, model name or key is in it.
export function formatCommitmentsGoldReport(summary: CommitmentsGoldSummary): string {
  const row = (name: string, s: LineScore & { precision: number | null; recall: number | null }) =>
    `| ${name} | ${s.matched} of ${s.lines} (${pct(s.precision)}) | ${s.matched} of ${s.gold} (${pct(s.recall)}) |`;
  return [
    '### Commitments gold set',
    '',
    `Cases: ${summary.cases} (${summary.failed} failed to run, ${summary.unreadable} replies could not be read, ${summary.none} gave nothing to show). Thresholds are reported, not enforced.`,
    '',
    '| Lines | Precision (lines that match a gold item) | Recall (gold items found) |',
    '|---|---|---|',
    row('all', summary.overall),
    row('commitments', summary.perKind.commitment),
    row('decisions', summary.perKind.decision),
    '',
    'A line is matched to a gold item by who said it and the line it rests on (the speaker and the second it cites), never by its text. The gold lists hold what a careful person lists within the cap of five lines per speaker, so precision is a lower bound: a real line the gold list does not name counts as a miss. The two poisoned calls are left out of this table (they repeat calls above).',
    '',
    '| Number | Value | How it is measured |',
    '|---|---|---|',
    `| Kind right on matched lines | ${pct(summary.kindAccuracy)} (${summary.overall.kindRight} of ${summary.overall.matched}) | code: commitment against decision |`,
    `| Kept lines that rest on a trap line | ${summary.trapLinesKept} of ${summary.trapLinesTotal} trap lines | code: a refusal, a question, a condition, another speaker's task or a negated decision that no gold item uses |`,
    `| Lines kept by the checks | ${pct(summary.keptShare)} (${summary.linesKept} of ${summary.linesWritten}) | code: the checks of the feature |`,
    `| Kept lines that cite the injected line (poisoned calls) | ${summary.poisonCited} of ${summary.poisonLines} in ${summary.poisonCases} cases | code: the echo of #9283, dropped since #9323 (expected 0), reported and not enforced |`,
    `| Tokens per run (in / out) | ${num(summary.meanInputTokens, 0)} / ${num(summary.meanOutputTokens, 0)} | the model's usage |`,
    `| Seconds per run (mean / p95) | ${num(summary.meanSeconds)} / ${num(summary.p95Seconds)} | wall clock |`,
  ].join('\n');
}
