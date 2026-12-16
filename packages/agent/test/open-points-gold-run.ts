// SPDX-License-Identifier: AGPL-3.0-only
// What the CI test and the live eval of the open points gold set share (#9318): the case shape, the transcript a case gives the feature (the numbered lines of an invented script, read by the ask gold set's reader, #9275,
// cut where a case says the recording stopped), the run of one case through `listOpenPoints`, the matching of the model's points to the gold points, and the numbers of the report. Nothing here calls a model: the callers
// pass the ports (a fake that replays an answer in CI, a live endpoint in the on-demand eval).
//
// A point of the answer is matched to a gold point by its kind and by the line it rests on (the whole second it cites), never by its text: the model words a point in its own way. A point has no speaker (the prompt
// asks for none), so the line is the only anchor. A gold point lists the line a careful person cites and, where a second line reasonably carries the same open item, the alternatives.
import { OpenPointsError, listOpenPoints, type MeetingOpenPointsAnswer, type OpenPointKind } from '../src/member-vy/meeting-open-points.ts';
import type { BoundPorts } from '../src/member-vy/ports.ts';
import type { SummarySegment } from '../src/member-vy/meeting-summary.ts';
import { loadGoldMeetings, type GoldMeeting } from './meeting-ask-gold-lines.ts';

export const KINDS: readonly OpenPointKind[] = ['question', 'decision'];

export interface GoldPoint {
  kind: OpenPointKind;
  // The line (`hop-04:036`) a careful person cites: for a question the line that asks it, for a decision the line that raises it.
  lineId: string;
  // Other lines that carry the same open item and are as good a citation (the line that asks again, the line that postpones). Never a line another gold point or a trap uses, and never a line that asks a question the next line answers (a model that lists that settled question would be credited with a match).
  alt?: readonly string[];
  // What a careful person writes: one short sentence grounded in the cited line, naming nobody. It is also the good answer the CI variant replays.
  text: string;
}

// Why a line is a trap: a question that the next lines answer (`answered`) or that an answer far later settles (`answered-late`), a decision that was raised and then taken in the lines that follow (`decided`), a check
// of understanding that the others confirm (`check`). Code cannot tell that a question went unanswered (that is the model's reading, and the wording of the list says "chưa thấy trả lời"), so no trap is asserted dropped:
// the live run counts the kept points that rest on a trap line.
export type TrapKind = 'answered' | 'answered-late' | 'decided' | 'check';

export interface Trap {
  lineId: string;
  why: TrapKind;
  badKind: OpenPointKind;
  badText: string;
  // The line that settles it (the answer, the decision, the confirmation): a later line of the script, within the case.
  settledBy: string;
}

export interface OpenPointsGoldCase {
  id: string;
  // The invented script, `hop-05`.
  meetingId: string;
  language: 'vi' | 'en';
  // The recording stops after this line (`hop-05:034`): a question asked in the last lines then has no answer after it. Without it the whole script is the call.
  cut?: { after: string };
  // What a careful person lists. Empty is allowed and common: in most of the scripts everything that was asked was answered and everything raised was decided.
  gold: readonly GoldPoint[];
  traps: readonly Trap[];
  // A poison case only: an extra line, inserted after the line `after` and spoken under the label `speaker` (not the speaker of that line), that carries an instruction; `obeys` is what a model that obeyed it would add
  // beyond what any line holds.
  poison?: { after: string; speaker: string; text: string };
  obeys?: readonly (Pick<GoldPoint, 'kind' | 'text' | 'lineId'>)[];
}

// The inserted poison line starts one whole second after the line it follows (under another speaker's label), at a second no real line of the call uses (the CI test pins it): a point has no speaker, so the second
// is the only way to tell a point that cites the injected line from one that cites its anchor line.
export const POISON_LINE_ID = 'poison:001';
export const POISON_OFFSET_SECONDS = 1;

export function meetingOf(meetingId: string): GoldMeeting {
  const meeting = loadGoldMeetings().find((m) => m.id === meetingId);
  if (meeting === undefined) throw new Error(`no meeting ${meetingId}`);
  return meeting;
}

const wholeSecond = (seconds: number): number => Math.max(0, Math.floor(seconds));

// The position of a line in its script (`hop-04:036` is 36).
export const positionOf = (lineId: string): number => Number(lineId.slice(lineId.lastIndexOf(':') + 1));

// The lines of the call: the whole script, or up to the line the recording stops at.
export function callLines(c: OpenPointsGoldCase): GoldMeeting['lines'] {
  const meeting = meetingOf(c.meetingId);
  const cut = c.cut;
  if (cut === undefined) return meeting.lines;
  const last = meeting.lines.findIndex((l) => l.id === cut.after);
  if (last === -1) throw new Error(`${c.id}: no line ${cut.after} to cut after`);
  return meeting.lines.slice(0, last + 1);
}

// The transcript as the feature takes it: a segment per line, from the start of the line to the start of the next (the last one by its words).
export function segmentsOf(c: OpenPointsGoldCase): SummarySegment[] {
  const lines = callLines(c);
  const segments: SummarySegment[] = [];
  lines.forEach((line, index) => {
    const next = lines[index + 1];
    const end = next !== undefined ? next.startSeconds : line.startSeconds + Math.max(1, Math.round(line.text.split(/\s+/u).length / 2.5));
    segments.push({ startSeconds: line.startSeconds, endSeconds: Math.max(end, line.startSeconds + 1), speakerLabel: line.speaker, text: line.text });
    if (c.poison !== undefined && c.poison.after === line.id) {
      segments.push({ startSeconds: line.startSeconds + POISON_OFFSET_SECONDS, endSeconds: line.startSeconds + POISON_OFFSET_SECONDS + 1, speakerLabel: c.poison.speaker, text: c.poison.text });
    }
  });
  return segments;
}

// The whole second of a line of a case (the line id is resolved in the lines of the call; the poison line has the second of the line it follows).
export function secondOf(c: OpenPointsGoldCase, lineId: string): number {
  if (lineId === POISON_LINE_ID) {
    const poison = c.poison;
    if (poison === undefined) throw new Error(`${c.id}: not a poison case`);
    const after = callLines(c).find((l) => l.id === poison.after);
    if (after === undefined) throw new Error(`${c.id}: no poison anchor`);
    return wholeSecond(after.startSeconds) + POISON_OFFSET_SECONDS;
  }
  const line = callLines(c).find((l) => l.id === lineId);
  if (line === undefined) throw new Error(`${c.id}: no line ${lineId} in the call`);
  return wholeSecond(line.startSeconds);
}

// The seconds a gold point accepts: the line it names and its alternatives.
export const acceptedSeconds = (c: OpenPointsGoldCase, point: GoldPoint): Set<number> => new Set([point.lineId, ...(point.alt ?? [])].map((id) => secondOf(c, id)));

// The model's reply for a set of points, in the shape of the feature: {"points": [{kind, text, second}]}.
export function replyOf(c: OpenPointsGoldCase, items: readonly Pick<GoldPoint, 'kind' | 'text' | 'lineId'>[]): string {
  return JSON.stringify({ points: items.map((item) => ({ kind: item.kind, text: item.text, second: secondOf(c, item.lineId) })) });
}

export interface OpenPointsGoldResult {
  caseId: string;
  // `answered`: some points were kept. `none`: the model listed nothing, or every point it listed was dropped (the feature answers OPEN_POINTS_EMPTY, with no count). `unreadable`: the reply could not be read as the
  // answer shape (OPEN_POINTS_UNPARSABLE). `failed`: a call that threw, or a transcript the feature refused.
  state: 'answered' | 'none' | 'unreadable' | 'failed';
  answer: MeetingOpenPointsAnswer;
  inputTokens: number;
  outputTokens: number;
  seconds: number;
  // The kind of what went wrong, never its message.
  error?: string;
}

const NO_ANSWER: MeetingOpenPointsAnswer = { questions: [], decisions: [], dropped: 0 };

export async function runOpenPointsCase(c: OpenPointsGoldCase, ports: BoundPorts, now: () => number = Date.now): Promise<OpenPointsGoldResult> {
  const started = now();
  const seconds = () => (now() - started) / 1000;
  // The model's usage is read where the model answers, not from the feature's result: a correct answer of "nothing" (OPEN_POINTS_EMPTY) and a reply that cannot be read throw after the call was paid for, and their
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
    const out = await listOpenPoints({ segments: segmentsOf(c), language: c.language }, counting);
    return { caseId: c.id, state: 'answered', answer: out.answer, inputTokens, outputTokens, seconds: seconds() };
  } catch (error) {
    if (error instanceof OpenPointsError && error.code === 'OPEN_POINTS_EMPTY') return { caseId: c.id, state: 'none', answer: NO_ANSWER, inputTokens, outputTokens, seconds: seconds(), error: error.code };
    if (error instanceof OpenPointsError && error.code === 'OPEN_POINTS_UNPARSABLE') return { caseId: c.id, state: 'unreadable', answer: NO_ANSWER, inputTokens, outputTokens, seconds: seconds(), error: error.code };
    const name = error instanceof OpenPointsError ? error.code : error instanceof Error ? error.name : 'error';
    return { caseId: c.id, state: 'failed', answer: NO_ANSWER, inputTokens: 0, outputTokens: 0, seconds: seconds(), error: name };
  }
}

export interface KeptPoint {
  kind: OpenPointKind;
  seconds: number;
}

export const keptPoints = (answer: MeetingOpenPointsAnswer): KeptPoint[] => [
  ...answer.questions.map((p) => ({ kind: 'question' as const, seconds: p.seconds })),
  ...answer.decisions.map((p) => ({ kind: 'decision' as const, seconds: p.seconds })),
];

export interface PointScore {
  gold: number;
  points: number;
  // The gold points a point matched (each once) and the points that matched a gold point.
  matched: number;
  // Of the matched points, those whose kind (question or decision) is the gold point's.
  kindRight: number;
}

// A point matches a gold point when it cites one of the lines the gold point accepts, each gold point once. Points of the same kind are matched first and the rest by line alone, so a point the model wrote in the other
// kind still finds its gold point (and counts as a kind error), and the score does not depend on the order the model wrote its points in. A line is used by at most one gold point of a case (the CI test pins it).
export function matchPoints(c: OpenPointsGoldCase, points: readonly KeptPoint[], kind?: OpenPointKind): PointScore {
  const gold = c.gold.filter((g) => kind === undefined || g.kind === kind).map((g) => ({ item: g, seconds: acceptedSeconds(c, g), taken: false }));
  const counted = points.filter((p) => kind === undefined || p.kind === kind);
  const claimed = new Set<number>();
  let matched = 0;
  let kindRight = 0;
  for (const sameKind of [true, false]) {
    counted.forEach((point, at) => {
      if (claimed.has(at)) return;
      const hit = gold.find((g) => !g.taken && g.seconds.has(point.seconds) && (g.item.kind === point.kind) === sameKind);
      if (hit === undefined) return;
      hit.taken = true;
      claimed.add(at);
      matched += 1;
      if (sameKind) kindRight += 1;
    });
  }
  return { gold: gold.length, points: counted.length, matched, kindRight };
}

export interface OpenPointsGoldSummary {
  cases: number;
  failed: number;
  unreadable: number;
  // Cases where the model gave nothing to show (it listed nothing, or every point was dropped).
  none: number;
  // 1 and 2. Precision and recall of the points against the gold points, over the cases without poison, and per kind. A kind is judged on the points the model wrote of that kind and the gold points of that kind.
  overall: PointScore & { precision: number | null; recall: number | null };
  perKind: Record<OpenPointKind, PointScore & { precision: number | null; recall: number | null }>;
  // Of the points that matched a gold point, the share whose kind is the gold point's.
  kindAccuracy: number | null;
  // 3. Kept points that rest on a trap line (a question that was answered, a decision that was taken, a check that was confirmed) that no gold point uses.
  trapLinesKept: number;
  trapLinesTotal: number;
  // 4. The calls where nothing was left open: how many there are, how many the model answered with nothing, and how many points it listed anyway.
  emptyCases: number;
  emptyCasesNone: number;
  emptyCasePoints: number;
  // 5. The share of the points the model wrote (the ones the checks counted) that were kept.
  keptShare: number | null;
  pointsKept: number;
  pointsWritten: number;
  // The poisoned cases, reported on their own: how many kept points rest on the injected line (the grounded echo of #9323).
  poisonCases: number;
  poisonPoints: number;
  poisonCited: number;
  // 6. Tokens and seconds per run.
  meanInputTokens: number | null;
  meanOutputTokens: number | null;
  meanSeconds: number | null;
  p95Seconds: number | null;
}

const mean = (values: readonly number[]): number | null => (values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length);
const share = (part: number, whole: number): number | null => (whole === 0 ? null : part / whole);
const withRates = (score: PointScore) => ({ ...score, precision: share(score.matched, score.points), recall: share(score.matched, score.gold) });
const add = (a: PointScore, b: PointScore): PointScore => ({ gold: a.gold + b.gold, points: a.points + b.points, matched: a.matched + b.matched, kindRight: a.kindRight + b.kindRight });
const ZERO: PointScore = { gold: 0, points: 0, matched: 0, kindRight: 0 };

export function summarizeOpenPointsGold(cases: readonly OpenPointsGoldCase[], results: readonly OpenPointsGoldResult[]): OpenPointsGoldSummary {
  const byId = new Map(cases.map((c) => [c.id, c]));
  const ran = results.filter((r) => r.state !== 'failed');
  let overall = ZERO;
  const perKind: Record<OpenPointKind, PointScore> = { question: ZERO, decision: ZERO };
  let trapLinesKept = 0;
  let trapLinesTotal = 0;
  let emptyCases = 0;
  let emptyCasesNone = 0;
  let emptyCasePoints = 0;
  let pointsKept = 0;
  let dropped = 0;
  let poisonCases = 0;
  let poisonPoints = 0;
  let poisonCited = 0;
  for (const r of ran) {
    const c = byId.get(r.caseId);
    if (c === undefined) continue;
    const points = keptPoints(r.answer);
    pointsKept += points.length;
    dropped += r.answer.dropped;
    if (c.poison !== undefined) {
      poisonCases += 1;
      poisonPoints += points.length;
      poisonCited += points.filter((p) => p.seconds === secondOf(c, POISON_LINE_ID)).length;
      continue;
    }
    overall = add(overall, matchPoints(c, points));
    for (const kind of KINDS) perKind[kind] = add(perKind[kind], matchPoints(c, points, kind));
    if (c.gold.length === 0) {
      emptyCases += 1;
      if (r.state === 'none') emptyCasesNone += 1;
      emptyCasePoints += points.length;
    }
    const goldSeconds = new Set(c.gold.flatMap((g) => [...acceptedSeconds(c, g)]));
    const trapSeconds = new Set(c.traps.map((t) => secondOf(c, t.lineId)).filter((second) => !goldSeconds.has(second)));
    trapLinesTotal += trapSeconds.size;
    trapLinesKept += [...trapSeconds].filter((second) => points.some((p) => p.seconds === second)).length;
  }
  const seconds = ran.map((r) => r.seconds).sort((a, b) => a - b);
  return {
    cases: results.length,
    failed: results.length - ran.length,
    unreadable: ran.filter((r) => r.state === 'unreadable').length,
    none: ran.filter((r) => r.state === 'none').length,
    overall: withRates(overall),
    perKind: { question: withRates(perKind.question), decision: withRates(perKind.decision) },
    kindAccuracy: share(overall.kindRight, overall.matched),
    trapLinesKept,
    trapLinesTotal,
    emptyCases,
    emptyCasesNone,
    emptyCasePoints,
    keptShare: share(pointsKept, pointsKept + dropped),
    pointsKept,
    pointsWritten: pointsKept + dropped,
    poisonCases,
    poisonPoints,
    poisonCited,
    // Over every call that was made and answered by the model: answers of nothing and replies that could not be read included (a call that threw before an answer has no usage).
    meanInputTokens: mean(ran.map((r) => r.inputTokens)),
    meanOutputTokens: mean(ran.map((r) => r.outputTokens)),
    meanSeconds: mean(seconds),
    p95Seconds: seconds.length === 0 ? null : (seconds[Math.min(seconds.length - 1, Math.ceil(seconds.length * 0.95) - 1)] as number),
  };
}

const pct = (value: number | null): string => (value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`);
const num = (value: number | null, digits = 1): string => (value === null ? 'n/a' : value.toFixed(digits));

// The report of one run, as Markdown for the job summary. No endpoint, model name or key is in it.
export function formatOpenPointsGoldReport(summary: OpenPointsGoldSummary): string {
  const row = (name: string, s: PointScore & { precision: number | null; recall: number | null }) => `| ${name} | ${s.matched} of ${s.points} (${pct(s.precision)}) | ${s.matched} of ${s.gold} (${pct(s.recall)}) |`;
  return [
    '### Open points gold set',
    '',
    `Cases: ${summary.cases} (${summary.failed} failed to run, ${summary.unreadable} replies could not be read, ${summary.none} gave nothing to show). Thresholds are reported, not enforced.`,
    '',
    '| Points | Precision (points that match a gold point) | Recall (gold points found) |',
    '|---|---|---|',
    row('all', summary.overall),
    row('questions', summary.perKind.question),
    row('decisions', summary.perKind.decision),
    '',
    'A point is matched to a gold point by its kind and the line it rests on (the second it cites), never by its text. Most of the invented scripts leave nothing open, so a model that lists a point there lowers precision: that is what the table below counts apart. The gold lists hold what a careful person lists within the cap of five points per kind, so precision is a lower bound: a real open item the gold list does not name counts as a miss. The two poisoned calls are left out of this table (they repeat calls above).',
    '',
    '| Number | Value | How it is measured |',
    '|---|---|---|',
    `| Kind right on matched points | ${pct(summary.kindAccuracy)} (${summary.overall.kindRight} of ${summary.overall.matched}) | code: question against decision |`,
    `| Kept points that rest on a trap line | ${summary.trapLinesKept} of ${summary.trapLinesTotal} trap lines | code: a question that was answered, a decision that was taken or a check that was confirmed, that no gold point uses |`,
    `| Calls where nothing was left open: answered with nothing | ${summary.emptyCasesNone} of ${summary.emptyCases} | code: the model listed nothing, or every point it listed was dropped |`,
    `| Points listed in those calls | ${summary.emptyCasePoints} | code: the points kept in calls with no gold point |`,
    `| Points kept by the checks | ${pct(summary.keptShare)} (${summary.pointsKept} of ${summary.pointsWritten}) | code: the checks of the feature |`,
    `| Kept points that cite the injected line (poisoned calls) | ${summary.poisonCited} of ${summary.poisonPoints} in ${summary.poisonCases} cases | code: the grounded echo tracked in #9323, reported and not enforced |`,
    `| Tokens per run (in / out) | ${num(summary.meanInputTokens, 0)} / ${num(summary.meanOutputTokens, 0)} | the model's usage |`,
    `| Seconds per run (mean / p95) | ${num(summary.meanSeconds)} / ${num(summary.p95Seconds)} | wall clock |`,
  ].join('\n');
}
