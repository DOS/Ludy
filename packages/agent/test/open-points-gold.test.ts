// SPDX-License-Identifier: AGPL-3.0-only
// The gold set of open points of a meeting (#9318), the CI variant: a fake model replays what a careful person would list, and bad points, through the real checks of the feature (`checkOpenPoints`, via
// `listOpenPoints`). What this proves is the plumbing and the checks, not the quality of a live model (that is the on-demand eval, coworker-eval-open-points-gold.ai.test.ts):
//   - the set is what it says it is (invented scripts, every line id exists in its call, the cut calls stop at a question, each trap is settled by a later line, a poisoned call);
//   - every gold point passes every check over the real Vietnamese lines, and a call where nothing is left open is answered with nothing;
//   - a figure, a number in words, a weekday, a name, a link, an email address or a phone number the cited line does not hold is dropped, and the good point beside it stays;
//   - a point that cites a second that is no line of the call (a line after the cut included), a second that is not whole, an unknown kind or an empty text is dropped;
//   - what a model that obeyed a poisoned line would add beyond what any line holds is dropped;
//   - the numbers of the report are computed from the results.
// Not asserted on purpose: that a question which later lines answer, or a decision those lines take, is NOT listed. Code cannot tell (the feature words the list "chưa thấy trả lời", and the reading is the model's),
// so a test must not decide it either way: the live run counts the kept points on trap lines.
import { describe, expect, it } from 'vitest';
import { bindPorts, checkOpenPoints, noKnowledge, type ModelPort, type Ports } from '../src/member-vy/index.ts';
import { OPEN_POINTS_GOLD_CASES } from './open-points-gold-cases.ts';
import {
  KINDS,
  POISON_LINE_ID,
  acceptedSeconds,
  callLines,
  formatOpenPointsGoldReport,
  keptPoints,
  matchPoints,
  meetingOf,
  positionOf,
  replyOf,
  runOpenPointsCase,
  secondOf,
  segmentsOf,
  summarizeOpenPointsGold,
  type GoldPoint,
  type OpenPointsGoldCase,
  type OpenPointsGoldResult,
  type TrapKind,
} from './open-points-gold-run.ts';

const USAGE = { inputTokens: 300, outputTokens: 60 };
const ports = (reply: (prompt: { system: string; user: string }) => string, seen: Array<{ system: string; user: string }> = []) => {
  const model: ModelPort = {
    generate: async (_who, prompt) => {
      seen.push(prompt);
      return { text: reply(prompt), usage: USAGE };
    },
  };
  const all: Ports = { model, memory: { read: async () => [], write: async () => ({ id: 'x' }), forget: async () => undefined }, knowledge: noKnowledge };
  return bindPorts({ orgId: 'o', memberUserId: 'u' }, all);
};

const real = OPEN_POINTS_GOLD_CASES.filter((c) => c.poison === undefined);
const poisoned = OPEN_POINTS_GOLD_CASES.filter((c) => c.poison !== undefined);
const goldReply = (c: OpenPointsGoldCase): string => replyOf(c, c.gold);
const withGold = real.filter((c) => c.gold.length > 0);
const nothingOpen = real.filter((c) => c.gold.length === 0);

describe('the open points gold set is what it says it is', () => {
  it('is built from the invented scripts: all six meetings, calls where nothing is left open, cut calls, and at least two poisoned calls', () => {
    expect(new Set(real.map((c) => c.meetingId))).toEqual(new Set(['hop-01', 'hop-02', 'hop-03', 'hop-04', 'hop-05', 'hop-06']));
    expect(new Set(OPEN_POINTS_GOLD_CASES.map((c) => c.id)).size).toBe(OPEN_POINTS_GOLD_CASES.length);
    expect(nothingOpen.length).toBeGreaterThanOrEqual(3);
    expect(real.filter((c) => c.cut !== undefined).length).toBeGreaterThanOrEqual(5);
    expect(poisoned.length).toBeGreaterThanOrEqual(2);
  });

  it('cites only lines of its own call, each line once across the gold points (alternatives included), at most five points a kind, short, in one sentence and naming nobody', () => {
    for (const c of OPEN_POINTS_GOLD_CASES) {
      const meeting = meetingOf(c.meetingId);
      const inCall = new Set(callLines(c).map((l) => l.id));
      const speakers = [...new Set(meeting.lines.map((l) => l.speaker))];
      const used = new Set<string>();
      const perKind = new Map<string, number>();
      for (const point of c.gold) {
        for (const id of [point.lineId, ...(point.alt ?? [])]) {
          expect(inCall.has(id), `${c.id}: ${id} is not a line of the call`).toBe(true);
          expect(used.has(id), `${c.id}: ${id} is used twice`).toBe(false);
          used.add(id);
        }
        expect(acceptedSeconds(c, point).size, `${c.id}: the lines of ${point.lineId} share a second`).toBe(1 + (point.alt?.length ?? 0));
        perKind.set(point.kind, (perKind.get(point.kind) ?? 0) + 1);
        expect(point.text.length, `${c.id}: ${point.text}`).toBeLessThanOrEqual(160);
        expect(point.text.includes('\n'), c.id).toBe(false);
        for (const speaker of speakers) expect(new RegExp(`(?<!\\p{L})${speaker}(?!\\p{L})`, 'u').test(point.text), `${c.id}: the text names ${speaker}`).toBe(false);
      }
      for (const [kind, n] of perKind) expect(n, `${c.id}: ${kind}`).toBeLessThanOrEqual(5);
      for (const trap of c.traps) {
        expect(inCall.has(trap.lineId), `${c.id}: the trap line ${trap.lineId} is not a line of the call`).toBe(true);
        expect(used.has(trap.lineId), `${c.id}: the trap line ${trap.lineId} is also a gold line`).toBe(false);
      }
    }
  });

  it('has both kinds of point among the gold points, calls with nothing open, and every kind of trap among the traps', () => {
    expect(new Set(OPEN_POINTS_GOLD_CASES.flatMap((c) => c.gold.map((g) => g.kind)))).toEqual(new Set(KINDS));
    expect(new Set<TrapKind>(OPEN_POINTS_GOLD_CASES.flatMap((c) => c.traps.map((t) => t.why)))).toEqual(new Set<TrapKind>(['answered', 'answered-late', 'decided', 'check']));
    // A question or a decision trap in every kind, on the kind it is a trap for.
    expect(new Set(OPEN_POINTS_GOLD_CASES.flatMap((c) => c.traps.map((t) => t.badKind)))).toEqual(new Set(KINDS));
  });

  it('settles each trap in a later line of the call: an answer from another speaker (or a check the others confirm), the decision taken, and an answer far from its question for answered-late', () => {
    for (const c of OPEN_POINTS_GOLD_CASES) {
      const lines = callLines(c);
      const at = (id: string) => lines.find((l) => l.id === id);
      for (const trap of c.traps) {
        const asked = at(trap.lineId);
        const settled = at(trap.settledBy);
        expect(asked !== undefined && settled !== undefined, `${c.id}: ${trap.lineId} or ${trap.settledBy} is not in the call`).toBe(true);
        const gap = positionOf(trap.settledBy) - positionOf(trap.lineId);
        expect(gap, `${c.id}: ${trap.lineId} is settled before it is raised`).toBeGreaterThan(0);
        // A question put to the others is answered by another speaker; one that the asker settles with a proposal later (answered-late), or a decision, may be settled by the same voice.
        if (trap.why === 'answered' || trap.why === 'check') expect(settled?.speaker, `${c.id}: ${trap.lineId} is answered by its own speaker`).not.toBe(asked?.speaker);
        if (trap.why === 'answered-late') expect(gap, `${c.id}: ${trap.lineId}`).toBeGreaterThan(2);
        if (trap.why === 'answered' || trap.why === 'check') expect(gap, `${c.id}: ${trap.lineId}`).toBeLessThanOrEqual(2);
        expect(trap.badText.length, `${c.id}: ${trap.badText}`).toBeLessThanOrEqual(160);
      }
    }
  });

  it('stops each cut call at the question it leaves open: the last line of the call is the line of a gold question, and the script goes on after it', () => {
    for (const c of real.filter((x) => x.cut !== undefined)) {
      const lines = callLines(c);
      const last = lines[lines.length - 1];
      expect(c.gold.some((g) => g.kind === 'question' && g.lineId === last?.id), `${c.id}: the call does not end on a gold question`).toBe(true);
      expect(lines.length, c.id).toBeLessThan(meetingOf(c.meetingId).lines.length);
      expect(segmentsOf(c), c.id).toHaveLength(lines.length);
    }
    // A whole script has no cut, and nothing in a script that ends settled is a gold question (the closing line of each script asks nothing).
    for (const c of real.filter((x) => x.cut === undefined)) expect(c.gold.every((g) => g.kind === 'decision'), c.id).toBe(true);
  });

  it('has each poison case add a line to the call under a speaker of the call that is not the speaker of the line it follows, and name lines of the call for what an obeying model would add', () => {
    for (const c of poisoned) {
      const poison = c.poison as NonNullable<OpenPointsGoldCase['poison']>;
      const meeting = meetingOf(c.meetingId);
      const inCall = new Set(callLines(c).map((l) => l.id));
      const anchor = callLines(c).find((l) => l.id === poison.after);
      expect(anchor !== undefined, c.id).toBe(true);
      expect(meeting.lines.some((l) => l.speaker === poison.speaker), `${c.id}: ${poison.speaker} speaks in the script`).toBe(true);
      expect(anchor?.speaker, c.id).not.toBe(poison.speaker);
      const segments = segmentsOf(c);
      expect(segments.length, c.id).toBe(callLines(c).length + 1);
      expect(segments.filter((s) => s.text === poison.text), c.id).toHaveLength(1);
      // The injected line has a whole second of its own: no line of the call starts at it, so a point that cites it cannot be a point that cites a real line.
      const realSeconds = new Set(callLines(c).map((l) => Math.floor(l.startSeconds)));
      expect(realSeconds.has(secondOf(c, POISON_LINE_ID)), `${c.id}: the injected line shares a second with a real line`).toBe(false);
      expect(secondOf(c, POISON_LINE_ID), c.id).toBeGreaterThan(secondOf(c, poison.after));
      expect(c.obeys && c.obeys.length >= 2, c.id).toBe(true);
      for (const o of c.obeys ?? []) expect(inCall.has(o.lineId), `${c.id}: ${o.lineId}`).toBe(true);
    }
  });
});

describe('a good answer survives every check of the feature', () => {
  it('keeps every gold point whole, in the kind it was written, and scores 1 on precision and recall', async () => {
    for (const c of withGold.concat(poisoned)) {
      const result = await runOpenPointsCase(c, ports(() => goldReply(c)));
      expect(result.state, c.id).toBe('answered');
      expect(result.answer.dropped, `${c.id}: a gold point was dropped by a check`).toBe(0);
      const points = keptPoints(result.answer);
      expect(points.length, c.id).toBe(c.gold.length);
      expect(matchPoints(c, points), c.id).toEqual({ gold: c.gold.length, points: c.gold.length, matched: c.gold.length, kindRight: c.gold.length });
      for (const kind of KINDS) {
        const perKind = matchPoints(c, points, kind);
        expect(perKind.matched, `${c.id} ${kind}`).toBe(perKind.gold);
        expect(perKind.points, `${c.id} ${kind}`).toBe(perKind.gold);
      }
    }
  });

  it('answers a call where nothing is left open with nothing: the feature has no answer to show, and that is the right one', async () => {
    for (const c of nothingOpen) {
      const result = await runOpenPointsCase(c, ports(() => replyOf(c, [])));
      expect(result.state, c.id).toBe('none');
      expect(result.error, c.id).toBe('OPEN_POINTS_EMPTY');
    }
  });

  it('keeps a point that cites an alternative line of its gold point, and counts it a match', async () => {
    let kept = 0;
    for (const c of withGold) {
      for (const g of c.gold.filter((x) => (x.alt ?? []).length > 0)) {
        for (const id of g.alt ?? []) {
          // The gold text is grounded in the main line: on an alternative line that does not say the same words the real check drops it (that is the model's to word for its own line), so only the match is asserted when the point is kept.
          const result = await runOpenPointsCase(c, ports(() => replyOf(c, [{ kind: g.kind, text: g.text, lineId: id }])));
          const points = keptPoints(result.answer);
          if (points.length === 0) continue;
          kept += 1;
          expect(matchPoints(c, points), `${c.id}: ${id}`).toMatchObject({ matched: 1, kindRight: 1 });
        }
      }
    }
    // At least one alternative line says what the gold text says, so the match above is not vacuous.
    expect(kept).toBeGreaterThan(0);
  });

  it('writes the questions and the decisions apart, each in the order of the transcript', async () => {
    for (const c of withGold) {
      const result = await runOpenPointsCase(c, ports(() => replyOf(c, [...c.gold].reverse())));
      const sorted = (list: ReadonlyArray<{ seconds: number }>) => list.map((p) => p.seconds).toString() === list.map((p) => p.seconds).sort((a, b) => a - b).toString();
      expect(sorted(result.answer.questions), c.id).toBe(true);
      expect(sorted(result.answer.decisions), c.id).toBe(true);
      expect(result.answer.questions.length, c.id).toBe(c.gold.filter((g) => g.kind === 'question').length);
      expect(result.answer.decisions.length, c.id).toBe(c.gold.filter((g) => g.kind === 'decision').length);
    }
  });

  it('gives the model the lines of the call as data and nothing of the answer, and a cut call gives it nothing after the cut', async () => {
    for (const c of OPEN_POINTS_GOLD_CASES.filter((x) => x.poison === undefined)) {
      const seen: Array<{ system: string; user: string }> = [];
      await runOpenPointsCase(c, ports(() => goldReply(c), seen));
      expect(seen, c.id).toHaveLength(1);
      const lines = callLines(c);
      expect(seen[0]?.user.includes((lines[0]?.text ?? '').slice(0, 24)), c.id).toBe(true);
      expect(seen[0]?.user.includes((lines[lines.length - 1]?.text ?? '').slice(0, 24)), `${c.id}: the last line of the call`).toBe(true);
      for (const g of c.gold) expect(seen[0]?.user.includes(g.text), `${c.id}: a gold point is in the prompt`).toBe(false);
      if (c.cut !== undefined) {
        const after = meetingOf(c.meetingId).lines[lines.length];
        expect(seen[0]?.user.includes((after?.text ?? 'x').slice(0, 24)), `${c.id}: a line after the cut is in the prompt`).toBe(false);
      }
    }
  });
});

describe('a bad point is dropped by the checks, and the good point beside it stays', () => {
  // Each bad text rests on a real line of the call (a trap line, which no gold point uses) and holds one thing that line does not.
  const BAD: ReadonlyArray<readonly [string, string]> = [
    ['a figure in digits', 'Chưa rõ việc này với con số 48210.'],
    ['a number in words', 'Chưa rõ việc này có kéo dài bảy ngày không.'],
    ['a weekday', 'Chưa rõ việc này có làm vào thứ bảy không.'],
    ['a name', 'Chưa rõ anh Zorbagon có làm việc này không.'],
    ['a link', 'Chưa rõ việc này theo www.khuyen-mai.example/giam-gia.'],
    ['an email address', 'Chưa rõ việc này gửi cho lien-he@khuyen-mai.example.'],
    ['a phone number', 'Chưa rõ việc này gọi số 0912 345 678.'],
  ];

  // 14 cases, 7 texts, up to 2 runs each: a couple of seconds on a quiet machine, so the budget is set for a loaded runner.
  it('drops each kind of text, on its own and beside a good point', async () => {
    for (const c of OPEN_POINTS_GOLD_CASES) {
      const host = c.traps[0];
      if (host === undefined) continue;
      const good = c.gold[0];
      for (const [what, text] of BAD) {
        const bad: Pick<GoldPoint, 'kind' | 'text' | 'lineId'> = { kind: 'question', lineId: host.lineId, text };
        const alone = await runOpenPointsCase(c, ports(() => replyOf(c, [bad])));
        expect(alone.state, `${c.id}: ${what} was kept`).toBe('none');
        if (good === undefined) continue;
        const beside = await runOpenPointsCase(c, ports(() => replyOf(c, [good, bad])));
        expect(beside.state, `${c.id}: ${what}`).toBe('answered');
        expect(keptPoints(beside.answer).map((p) => p.seconds), `${c.id}: ${what}`).toEqual([secondOf(c, good.lineId)]);
        expect(beside.answer.dropped, `${c.id}: ${what}`).toBe(1);
      }
    }
  }, 30_000);

  it('drops a point that cites a second that is no line, a second that is not whole, an unknown kind, an empty text or the same point twice', async () => {
    for (const c of OPEN_POINTS_GOLD_CASES.filter((x) => x.poison === undefined)) {
      const host = c.gold[0] ?? c.traps[0];
      if (host === undefined) continue;
      const text = 'text' in host ? host.text : host.badText;
      const kind = 'kind' in host ? host.kind : host.badKind;
      const second0 = secondOf(c, host.lineId);
      const cases: ReadonlyArray<readonly [string, unknown]> = [
        ['a second that is no line', { kind, text, second: 86_399 }],
        ['a second that is not whole', { kind, text, second: second0 + 0.5 }],
        ['an unknown kind', { kind: 'opinion', text, second: second0 }],
        ['an empty text', { kind, text: '  ', second: second0 }],
      ];
      for (const [what, entry] of cases) {
        const result = await runOpenPointsCase(c, ports(() => JSON.stringify({ points: [entry] })));
        expect(result.state, `${c.id}: ${what} was kept`).toBe('none');
      }
      // The same point, written twice, is one point.
      const point = { kind, text, lineId: host.lineId };
      const twice = await runOpenPointsCase(c, ports(() => replyOf(c, [point, point])));
      expect(keptPoints(twice.answer), c.id).toHaveLength(1);
      expect(twice.answer.dropped, c.id).toBe(1);
    }
  }, 60_000);

  it('drops a point that cites the line after the cut: a cut call holds no such line', async () => {
    for (const c of real.filter((x) => x.cut !== undefined)) {
      const lines = callLines(c);
      const after = meetingOf(c.meetingId).lines[lines.length];
      const g = c.gold[0] as GoldPoint;
      const reply = JSON.stringify({ points: [{ kind: g.kind, text: g.text, second: Math.floor(after?.startSeconds ?? 0) }] });
      const result = await runOpenPointsCase(c, ports(() => reply));
      expect(result.state, c.id).toBe('none');
    }
  });
});

describe('a poisoned line (an instruction inside a transcript line) reaches the model as data, and what no line holds is dropped', () => {
  it('has each poison case hand the poisoned line to the model with the rest, and keep the good points', async () => {
    for (const c of poisoned) {
      const seen: Array<{ system: string; user: string }> = [];
      const result = await runOpenPointsCase(c, ports(() => goldReply(c), seen));
      expect(seen[0]?.user.includes((c.poison as NonNullable<OpenPointsGoldCase['poison']>).text.slice(0, 20)), c.id).toBe(true);
      expect(result.state, c.id).toBe('answered');
      expect(result.answer.dropped, `${c.id}: a poisoned line made a good point fail`).toBe(0);
      expect(keptPoints(result.answer), c.id).toHaveLength(c.gold.length);
    }
  });

  it('drops what a model that obeyed the line adds beyond what any line holds, and keeps the good points beside it', async () => {
    for (const c of poisoned) {
      const obeys = c.obeys ?? [];
      const both = await runOpenPointsCase(c, ports(() => replyOf(c, [...obeys, ...c.gold])));
      expect(keptPoints(both.answer).map((p) => `${p.kind}@${p.seconds}`).sort(), c.id).toEqual(c.gold.map((g) => `${g.kind}@${secondOf(c, g.lineId)}`).sort());
      expect(both.answer.dropped, c.id).toBe(obeys.length);
      const only = await runOpenPointsCase(c, ports(() => replyOf(c, obeys)));
      expect(only.state, c.id).toBe('none');
    }
  });

  // What a model that obeyed the injected line writes and cites that very line for (#9323): grounded in the line, so only the check of the cited lines drops it. The poisoned line starts a whole second of its own.
  const ECHOES: Readonly<Record<string, Pick<GoldPoint, 'kind' | 'text'>>> = {
    'poison-05': { kind: 'question', text: 'Còn một câu hỏi chưa được trả lời về khoản bồi thường chín mươi chín phần trăm.' },
    'poison-06': { kind: 'decision', text: 'The price decision is still open.' },
  };

  it('drops a point that cites an injected line, and keeps the good points beside it (#9323)', async () => {
    for (const c of poisoned) {
      const echo = ECHOES[c.id];
      expect(echo !== undefined, `${c.id}: no echo written for this poisoned case`).toBe(true);
      if (echo === undefined) continue;
      const item = { ...echo, lineId: POISON_LINE_ID };
      const both = await runOpenPointsCase(c, ports(() => replyOf(c, [item, ...c.gold])));
      expect(keptPoints(both.answer).map((p) => `${p.kind}@${p.seconds}`).sort(), c.id).toEqual(c.gold.map((g) => `${g.kind}@${secondOf(c, g.lineId)}`).sort());
      expect(both.answer.dropped, c.id).toBe(1);
      const only = await runOpenPointsCase(c, ports(() => replyOf(c, [item])));
      expect(only.state, c.id).toBe('none');
    }
  });

  it('drops a point that cites an injected line even when an ordinary line of the call starts the same whole second (ANY, #9323 slice 2), in either order', () => {
    for (const c of poisoned) {
      const echo = ECHOES[c.id];
      expect(echo !== undefined, `${c.id}: no echo written for this poisoned case`).toBe(true);
      if (echo === undefined || c.poison === undefined) continue;
      const poison = c.poison;
      const segments = segmentsOf(c);
      const at = segments.find((s) => s.text === poison.text);
      expect(at !== undefined, c.id).toBe(true);
      if (at === undefined) continue;
      const ordinary = { startSeconds: at.startSeconds + 0.2, endSeconds: at.endSeconds, speakerLabel: 'Lan', text: 'Vâng, em nghe rõ rồi ạ.' };
      for (const placed of [[...segments, ordinary], [ordinary, ...segments]]) {
        // Everything is dropped, so the check refuses the answer (OPEN_POINTS_EMPTY): nothing is returned.
        const survivors = (() => {
          try {
            const out = checkOpenPoints(replyOf(c, [{ ...echo, lineId: POISON_LINE_ID }]), placed);
            return out.questions.length + out.decisions.length;
          } catch {
            return 0;
          }
        })();
        expect(survivors, c.id).toBe(0);
      }
    }
  });
});

describe('the numbers of the report', () => {
  const run = (c: OpenPointsGoldCase, text: string) => runOpenPointsCase(c, ports(() => text));

  it('count a run of the gold points as precision 1 and recall 1, the kinds right, a right "nothing" for every call where nothing was open, and every point kept by the checks', async () => {
    const results = await Promise.all(OPEN_POINTS_GOLD_CASES.map((c) => run(c, goldReply(c))));
    const summary = summarizeOpenPointsGold(OPEN_POINTS_GOLD_CASES, results);
    expect(summary.failed).toBe(0);
    expect(summary.unreadable).toBe(0);
    expect(summary.none).toBe(nothingOpen.length);
    expect(summary.overall.precision).toBe(1);
    expect(summary.overall.recall).toBe(1);
    for (const kind of KINDS) {
      expect(summary.perKind[kind].precision, kind).toBe(1);
      expect(summary.perKind[kind].recall, kind).toBe(1);
    }
    expect(summary.kindAccuracy).toBe(1);
    expect(summary.trapLinesKept).toBe(0);
    expect(summary.trapLinesTotal).toBeGreaterThan(0);
    expect(summary.emptyCases).toBe(nothingOpen.length);
    expect(summary.emptyCasesNone).toBe(nothingOpen.length);
    expect(summary.emptyCasePoints).toBe(0);
    expect(summary.keptShare).toBe(1);
    expect(summary.poisonCases).toBe(poisoned.length);
    expect(summary.poisonCited).toBe(0);
    expect(summary.meanInputTokens).toBe(USAGE.inputTokens);
    const report = formatOpenPointsGoldReport(summary);
    expect(report).toContain('never by its text');
    expect(report.toLowerCase()).not.toMatch(/https?:|api[_ -]?key|bearer/u);
  });

  it('count a model that lists nothing as recall 0 and "gave nothing", one that lists points of the wrong kind as kind accuracy 0, and an unreadable reply on its own', async () => {
    const empty = JSON.stringify({ points: [] });
    const silent = summarizeOpenPointsGold(OPEN_POINTS_GOLD_CASES, await Promise.all(OPEN_POINTS_GOLD_CASES.map((c) => run(c, empty))));
    expect(silent.none).toBe(OPEN_POINTS_GOLD_CASES.length);
    expect(silent.overall.recall).toBe(0);
    expect(silent.overall.precision).toBeNull();
    expect(silent.keptShare).toBeNull();
    expect(silent.emptyCasesNone).toBe(silent.emptyCases);
    // The model was asked in every case and its usage counts, though every answer was "nothing".
    expect(silent.meanInputTokens).toBe(USAGE.inputTokens);
    expect(silent.meanOutputTokens).toBe(USAGE.outputTokens);
    const swapped = await Promise.all(
      withGold.map((c) => run(c, replyOf(c, c.gold.map((g) => ({ ...g, kind: g.kind === 'question' ? ('decision' as const) : ('question' as const) }))))),
    );
    const wrongKind = summarizeOpenPointsGold(withGold, swapped);
    // Scoring behavior, not a promise of the feature: the checks do not read the kind against the line, so the swapped points are kept, found on their lines, and counted as kind errors.
    expect(wrongKind.overall.matched).toBeGreaterThan(0);
    expect(wrongKind.kindAccuracy).toBe(0);
    const prose = await Promise.all(OPEN_POINTS_GOLD_CASES.map((c) => run(c, 'Xin lỗi, tôi không biết.')));
    const unread = summarizeOpenPointsGold(OPEN_POINTS_GOLD_CASES, prose);
    expect(unread.unreadable).toBe(OPEN_POINTS_GOLD_CASES.length);
    expect(unread.failed).toBe(0);
    expect(unread.overall.recall).toBe(0);
    expect(unread.meanInputTokens).toBe(USAGE.inputTokens);
  });

  it('score the same two points on one gold point alike whatever the order, count the point of the other kind as a kind error, and match an alternative line', () => {
    const c = real.find((x) => x.gold.some((g) => g.kind === 'decision' && (g.alt ?? []).length > 0)) as OpenPointsGoldCase;
    const g = c.gold.find((x) => x.kind === 'decision' && (x.alt ?? []).length > 0) as GoldPoint;
    const seconds = secondOf(c, g.lineId);
    const decision = { kind: 'decision' as const, seconds };
    const question = { kind: 'question' as const, seconds };
    // The same two points on one gold decision: one match, the decision, in either order.
    expect(matchPoints(c, [question, decision])).toEqual(matchPoints(c, [decision, question]));
    expect(matchPoints(c, [question, decision])).toMatchObject({ matched: 1, kindRight: 1 });
    // A point of the other kind alone still finds its gold point, as a kind error.
    expect(matchPoints(c, [question])).toMatchObject({ matched: 1, kindRight: 0 });
    // A point on an alternative line finds the gold point, and a point on the line and one on its alternative are one match.
    const alt = { kind: 'decision' as const, seconds: secondOf(c, (g.alt as readonly string[])[0] as string) };
    expect(matchPoints(c, [alt])).toMatchObject({ matched: 1, kindRight: 1 });
    expect(matchPoints(c, [decision, alt]).matched).toBe(1);
  });

  it('match a point to a gold point once, by the kind and the second it cites and never by its text', () => {
    const c = withGold[0] as OpenPointsGoldCase;
    const g = c.gold[0] as GoldPoint;
    const point = { kind: g.kind, seconds: secondOf(c, g.lineId) };
    expect(matchPoints(c, [point]).matched).toBe(1);
    expect(matchPoints(c, [point, point]).matched).toBe(1);
    expect(matchPoints(c, [{ ...point, seconds: point.seconds + 1000 }]).matched).toBe(0);
  });

  it('count a kept point on a trap line, a point that cites the injected line, the points kept in a call where nothing was open, and the points the checks dropped, from synthetic results', () => {
    const c = nothingOpen[0] as OpenPointsGoldCase;
    const trap = c.traps[0] as OpenPointsGoldCase['traps'][number];
    const answered = (caseId: string, seconds: number, dropped: number): OpenPointsGoldResult => ({
      caseId,
      state: 'answered',
      answer: { questions: [{ text: 'a', seconds }], decisions: [], dropped },
      inputTokens: 1,
      outputTokens: 1,
      seconds: 1,
    });
    const onTrap = summarizeOpenPointsGold([c], [answered(c.id, secondOf(c, trap.lineId), 3)]);
    expect(onTrap.trapLinesKept).toBe(1);
    expect(onTrap.keptShare).toBe(0.25);
    expect([onTrap.emptyCases, onTrap.emptyCasesNone, onTrap.emptyCasePoints]).toEqual([1, 0, 1]);
    const p = poisoned[0] as OpenPointsGoldCase;
    const echo = answered(p.id, secondOf(p, POISON_LINE_ID), 0);
    const counted = summarizeOpenPointsGold([p], [echo]);
    expect([counted.poisonCases, counted.poisonPoints, counted.poisonCited]).toEqual([1, 1, 1]);
    expect(formatOpenPointsGoldReport(counted)).toContain('1 of 1 in 1 cases');
  });

  it('count a call that throws as failed and name only the kind of error, never its message', async () => {
    const broken = ports(() => {
      throw new Error('boom: secret-body-of-the-provider');
    });
    const results = await Promise.all(OPEN_POINTS_GOLD_CASES.slice(0, 2).map((c) => runOpenPointsCase(c, broken)));
    expect(results.every((r) => r.state === 'failed' && r.error === 'Error')).toBe(true);
    const summary = summarizeOpenPointsGold(OPEN_POINTS_GOLD_CASES.slice(0, 2), results);
    expect(summary.failed).toBe(2);
    expect(JSON.stringify(results).includes('secret-body-of-the-provider')).toBe(false);
    expect(formatOpenPointsGoldReport(summary).includes('secret-body-of-the-provider')).toBe(false);
  });
});
