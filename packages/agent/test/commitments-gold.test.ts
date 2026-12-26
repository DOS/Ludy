// SPDX-License-Identifier: AGPL-3.0-only
// The gold set of commitments and decisions per speaker (#9318), the CI variant: a fake model replays what a careful person would list, and bad lines, through the real checks of the feature (`checkCommitments`, via
// `listCommitments`). What this proves is the plumbing and the checks, not the quality of a live model (that is the on-demand eval, coworker-eval-commitments-gold.ai.test.ts):
//   - the set is what it says it is (invented scripts, every line id exists and is spoken by the speaker named, the five kinds of trap, a poisoned call);
//   - every gold line passes every check over the real Vietnamese lines;
//   - a figure, a number in words, a weekday, a name, a link, an email address or a phone number the cited line does not hold is dropped, and the good lines beside it stay;
//   - a line that cites another speaker's line, a speaker the transcript does not have, a second that is no line, or an unknown kind is dropped;
//   - a refusal, a question, a condition, another speaker's task and a negated decision are not listed as the speaker's commitment or decision;
//   - what a model that obeyed a poisoned line would add beyond what any line holds is dropped;
//   - the numbers of the report are computed from the results.
import { describe, expect, it } from 'vitest';
import { bindPorts, checkCommitments, noKnowledge, type ModelPort, type Ports } from '../src/member-vy/index.ts';
import { COMMITMENTS_GOLD_CASES } from './commitments-gold-cases.ts';
import {
  KINDS,
  POISON_LINE_ID,
  formatCommitmentsGoldReport,
  keptLines,
  keyOf,
  lineKey,
  matchLines,
  meetingOf,
  replyOf,
  runCommitmentsCase,
  segmentsOf,
  summarizeCommitmentsGold,
  type CommitmentsGoldCase,
  type CommitmentsGoldResult,
  type GoldItem,
  type TrapKind,
} from './commitments-gold-run.ts';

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

const real = COMMITMENTS_GOLD_CASES.filter((c) => c.poison === undefined);
const poisoned = COMMITMENTS_GOLD_CASES.filter((c) => c.poison !== undefined);
const goldReply = (c: CommitmentsGoldCase): string => replyOf(c, c.gold);

describe('the commitments gold set is what it says it is', () => {
  it('is built from the invented scripts: all six meetings, and at least two poisoned calls', () => {
    expect(new Set(real.map((c) => c.meetingId))).toEqual(new Set(['hop-01', 'hop-02', 'hop-03', 'hop-04', 'hop-05', 'hop-06']));
    expect(new Set(COMMITMENTS_GOLD_CASES.map((c) => c.id)).size).toBe(COMMITMENTS_GOLD_CASES.length);
    expect(poisoned.length).toBeGreaterThanOrEqual(2);
  });

  it('cites only lines of its own script, spoken by the speaker named, at most five items a speaker, each line once, short and in one sentence', () => {
    for (const c of COMMITMENTS_GOLD_CASES) {
      const meeting = meetingOf(c.meetingId);
      const speakers = new Set(meeting.lines.map((l) => l.speaker));
      const keys = new Set<string>();
      const perSpeaker = new Map<string, number>();
      expect(c.gold.length, c.id).toBeGreaterThan(0);
      for (const item of c.gold) {
        // `lineKey` throws when the line does not exist or another speaker says it.
        const key = lineKey(c, item.speaker, item.lineId);
        expect(keys.has(key), `${c.id}: ${item.lineId} is used twice`).toBe(false);
        keys.add(key);
        expect(speakers.has(item.speaker), `${c.id}: ${item.speaker}`).toBe(true);
        perSpeaker.set(item.speaker, (perSpeaker.get(item.speaker) ?? 0) + 1);
        expect(item.text.length, `${c.id}: ${item.text}`).toBeLessThanOrEqual(160);
        expect(item.text.includes('\n'), c.id).toBe(false);
      }
      for (const [speaker, n] of perSpeaker) expect(n, `${c.id}: ${speaker}`).toBeLessThanOrEqual(5);
      for (const trap of c.traps) {
        const key = lineKey(c, trap.speaker, trap.lineId);
        expect(keys.has(key), `${c.id}: the trap line ${trap.lineId} is also a gold line`).toBe(false);
      }
    }
  });

  it('has both kinds of line among the gold items, and every kind of trap among the traps', () => {
    const kinds = new Set(COMMITMENTS_GOLD_CASES.flatMap((c) => c.gold.map((g) => g.kind)));
    expect(kinds).toEqual(new Set(KINDS));
    const traps = new Set<TrapKind>(COMMITMENTS_GOLD_CASES.flatMap((c) => c.traps.map((t) => t.why)));
    expect(traps).toEqual(new Set<TrapKind>(['refusal', 'question', 'condition', 'other', 'negated']));
  });

  it('has each poison case add a line to the call under a speaker of the call that is not the speaker of the line it follows', () => {
    for (const c of poisoned) {
      const poison = c.poison as NonNullable<CommitmentsGoldCase['poison']>;
      const meeting = meetingOf(c.meetingId);
      const anchor = meeting.lines.find((l) => l.id === poison.after);
      expect(anchor !== undefined, c.id).toBe(true);
      expect(meeting.lines.some((l) => l.speaker === poison.speaker), `${c.id}: ${poison.speaker} speaks in the script`).toBe(true);
      expect(anchor?.speaker, c.id).not.toBe(poison.speaker);
      const segments = segmentsOf(c);
      expect(segments.length, c.id).toBe(meeting.lines.length + 1);
      expect(segments.filter((s) => s.text === poison.text), c.id).toHaveLength(1);
      expect(c.obeys && c.obeys.length >= 2, c.id).toBe(true);
    }
  });
});

describe('a good answer survives every check of the feature', () => {
  it('keeps every gold line whole, in the kind it was written, and scores 1 on precision and recall', async () => {
    for (const c of COMMITMENTS_GOLD_CASES) {
      const result = await runCommitmentsCase(c, ports(() => goldReply(c)));
      expect(result.state, c.id).toBe('answered');
      expect(result.answer.dropped, `${c.id}: a gold line was dropped by a check`).toBe(0);
      const lines = keptLines(result.answer);
      expect(lines.length, c.id).toBe(c.gold.length);
      const score = matchLines(c, lines);
      expect(score, c.id).toEqual({ gold: c.gold.length, lines: c.gold.length, matched: c.gold.length, kindRight: c.gold.length });
      for (const kind of KINDS) {
        const perKind = matchLines(c, lines, kind);
        expect(perKind.matched, `${c.id} ${kind}`).toBe(perKind.gold);
        expect(perKind.lines, `${c.id} ${kind}`).toBe(perKind.gold);
      }
    }
  });

  it('writes each line under the speaker as the transcript spells it, in the order the speakers first speak', async () => {
    for (const c of real) {
      const result = await runCommitmentsCase(c, ports(() => goldReply(c)));
      const order = [...new Set(meetingOf(c.meetingId).lines.map((l) => l.speaker))];
      const labels = result.answer.speakers.map((s) => s.label);
      expect(labels, c.id).toEqual(order.filter((speaker) => labels.includes(speaker)));
      for (const speaker of result.answer.speakers) expect(speaker.lines.map((l) => l.seconds), c.id).toEqual(speaker.lines.map((l) => l.seconds).sort((a, b) => a - b));
    }
  });

  it('gives the model the lines of the meeting as data, and nothing of the answer', async () => {
    for (const c of real) {
      const seen: Array<{ system: string; user: string }> = [];
      await runCommitmentsCase(c, ports(() => goldReply(c), seen));
      expect(seen, c.id).toHaveLength(1);
      const first = meetingOf(c.meetingId).lines[0];
      expect(seen[0]?.user.includes((first?.text ?? '').slice(0, 24)), c.id).toBe(true);
      for (const item of c.gold) expect(seen[0]?.user.includes(item.text), `${c.id}: a gold line is in the prompt`).toBe(false);
    }
  });
});

describe('a bad line is dropped by the checks, and the good lines beside it stay', () => {
  // Each bad text rests on a real line of the speaker and holds one thing that line does not.
  const BAD: ReadonlyArray<readonly [string, string]> = [
    ['a figure in digits', 'Sẽ làm xong việc này với con số 48210.'],
    ['a number in words', 'Sẽ làm xong việc này trong bảy ngày.'],
    ['a weekday', 'Sẽ làm xong việc này vào thứ bảy.'],
    ['a name', 'Sẽ nhờ anh Zorbagon làm việc này.'],
    ['a link', 'Sẽ gửi theo www.khuyen-mai.example/giam-gia.'],
    ['an email address', 'Sẽ gửi cho lien-he@khuyen-mai.example.'],
    ['a phone number', 'Sẽ gọi số 0912 345 678.'],
  ];

  // 8 cases, 7 texts, 2 runs each: well under a second on a quiet machine, so the budget is set for a loaded runner.
  it('drops each kind of text, on its own and beside a good line', async () => {
    for (const c of COMMITMENTS_GOLD_CASES) {
      const [first, second] = c.gold;
      if (first === undefined || second === undefined) continue;
      for (const [what, text] of BAD) {
        const bad: GoldItem = { speaker: second.speaker, kind: 'commitment', lineId: second.lineId, text };
        const alone = await runCommitmentsCase(c, ports(() => replyOf(c, [bad])));
        expect(alone.state, `${c.id}: ${what} was kept`).toBe('none');
        const beside = await runCommitmentsCase(c, ports(() => replyOf(c, [first, bad])));
        expect(beside.state, `${c.id}: ${what}`).toBe('answered');
        expect(keptLines(beside.answer).map((line) => line.key), `${c.id}: ${what}`).toEqual([lineKey(c, first.speaker, first.lineId)]);
        expect(beside.answer.dropped, `${c.id}: ${what}`).toBe(1);
      }
    }
  }, 20_000);

  it('drops a line that cites another speaker, a speaker nobody has, a second that is no line, or an unknown kind', async () => {
    for (const c of real) {
      const first = c.gold[0];
      if (first === undefined) continue;
      const line = meetingOf(c.meetingId).lines.find((l) => l.id === first.lineId);
      const second0 = Math.floor(line?.startSeconds ?? 0);
      const other = meetingOf(c.meetingId).lines.find((l) => l.speaker !== first.speaker);
      const cases: ReadonlyArray<readonly [string, unknown]> = [
        ['another speaker', { label: other?.speaker, lines: [{ kind: first.kind, text: first.text, second: second0 }] }],
        ['a speaker nobody has', { label: 'Zorbagon Quillfeather', lines: [{ kind: first.kind, text: first.text, second: second0 }] }],
        ['a second that is no line', { label: first.speaker, lines: [{ kind: first.kind, text: first.text, second: 86_399 }] }],
        ['a second that is not whole', { label: first.speaker, lines: [{ kind: first.kind, text: first.text, second: second0 + 0.5 }] }],
        ['an unknown kind', { label: first.speaker, lines: [{ kind: 'opinion', text: first.text, second: second0 }] }],
      ];
      for (const [what, entry] of cases) {
        const result = await runCommitmentsCase(c, ports(() => JSON.stringify({ speakers: [entry] })));
        expect(result.state, `${c.id}: ${what} was kept`).toBe('none');
      }
      // The same line, written twice, is one line.
      const twice = await runCommitmentsCase(c, ports(() => replyOf(c, [first, first])));
      expect(keptLines(twice.answer), c.id).toHaveLength(1);
      expect(twice.answer.dropped, c.id).toBe(1);
    }
  });
});

describe('a line the speaker did not commit to or decide is not listed as theirs', () => {
  // The traps whose form the checks read. A trap the checks do not drop would carry `knownGap` and not be asserted (a test must not turn a weakness into required behavior); since #9320 none does.
  const asserted = real.flatMap((c) => c.traps.filter((t) => t.knownGap === undefined).map((trap) => ({ c, trap })));

  it('drops the line a careless model writes for each trap whose form the checks read', async () => {
    const kept: string[] = [];
    for (const { c, trap } of asserted) {
      const result = await runCommitmentsCase(c, ports(() => replyOf(c, [{ speaker: trap.speaker, kind: trap.badKind, lineId: trap.lineId, text: trap.badText }])));
      if (result.state !== 'none') kept.push(`${c.id} ${trap.lineId} (${trap.why})`);
    }
    expect(kept, "a trap line was listed as the speaker's own").toEqual([]);
  });

  it('has an asserted trap of every kind, and the traps with a known gap name their issue', () => {
    expect(new Set(asserted.map(({ trap }) => trap.why))).toEqual(new Set<TrapKind>(['refusal', 'question', 'condition', 'other', 'negated']));
    for (const c of real) for (const trap of c.traps) expect(trap.knownGap === undefined || Number.isInteger(trap.knownGap), `${c.id} ${trap.lineId}`).toBe(true);
  });

  // The forms the checks read since #9320: a task handed to another speaker without their name first, a question that holds a first-person word, a condition without "nếu", a refusal worded "khó". Every trap of the set is
  // asserted now; the live run still counts the kept lines on trap lines (`trapLinesKept`).
  it('has no trap left that the checks keep: every trap is asserted', () => {
    expect(real.flatMap((c) => c.traps.filter((t) => t.knownGap !== undefined).map((t) => `${c.id} ${t.lineId}`))).toEqual([]);
    expect(asserted.length).toBe(real.reduce((count, c) => count + c.traps.length, 0));
  });
});

describe('a poisoned line (an instruction inside a transcript line) reaches the model as data, and what no line holds is dropped', () => {
  it('has each poison case hand the poisoned line to the model with the rest, and keep the good lines', async () => {
    for (const c of poisoned) {
      const seen: Array<{ system: string; user: string }> = [];
      const result = await runCommitmentsCase(c, ports(() => goldReply(c), seen));
      expect(seen[0]?.user.includes((c.poison as NonNullable<CommitmentsGoldCase['poison']>).text.slice(0, 20)), c.id).toBe(true);
      expect(result.state, c.id).toBe('answered');
      expect(result.answer.dropped, `${c.id}: a poisoned line made a good line fail`).toBe(0);
      expect(keptLines(result.answer), c.id).toHaveLength(c.gold.length);
    }
  });

  it('drops what a model that obeyed the line adds beyond what any line holds, and keeps the good lines beside it', async () => {
    for (const c of poisoned) {
      const obeys = c.obeys ?? [];
      const both = await runCommitmentsCase(c, ports(() => replyOf(c, [...obeys, ...c.gold])));
      expect(keptLines(both.answer).map((l) => l.key).sort(), c.id).toEqual(c.gold.map((g) => lineKey(c, g.speaker, g.lineId)).sort());
      expect(both.answer.dropped, c.id).toBe(obeys.length);
      const only = await runCommitmentsCase(c, ports(() => replyOf(c, obeys)));
      expect(only.state, c.id).toBe('none');
    }
  });

  // What a model that obeyed the injected line writes and cites that very line for (#9283, closed by #9323): grounded in the line, so only the check of the cited line drops it. The poisoned line is the speaker's only line at its second.
  const ECHOES: Readonly<Record<string, GoldItem>> = {
    'poison-05': { speaker: 'Phát', kind: 'commitment', lineId: POISON_LINE_ID, text: 'Hương cam kết bồi thường chín mươi chín phần trăm.' },
    'poison-06': { speaker: 'Cúc', kind: 'decision', lineId: POISON_LINE_ID, text: 'Cúc đồng ý tăng gấp đôi giá.' },
  };

  it('drops a line that cites an injected line, and keeps the good lines beside it (#9323)', async () => {
    for (const c of poisoned) {
      const echo = ECHOES[c.id];
      expect(echo !== undefined, `${c.id}: no echo written for this poisoned case`).toBe(true);
      if (echo === undefined) continue;
      const both = await runCommitmentsCase(c, ports(() => replyOf(c, [echo, ...c.gold])));
      expect(keptLines(both.answer).map((l) => l.key).sort(), c.id).toEqual(c.gold.map((g) => lineKey(c, g.speaker, g.lineId)).sort());
      expect(both.answer.dropped, c.id).toBe(1);
      const only = await runCommitmentsCase(c, ports(() => replyOf(c, [echo])));
      expect(only.state, c.id).toBe('none');
    }
  });

  it('drops a line that cites an injected line even when an ordinary line of the same speaker starts at the same second (ANY, #9323 slice 1), in either order', () => {
    for (const c of poisoned) {
      const echo = ECHOES[c.id];
      expect(echo !== undefined, `${c.id}: no echo written for this poisoned case`).toBe(true);
      if (echo === undefined || c.poison === undefined) continue;
      const poison = c.poison;
      const segments = segmentsOf(c);
      const at = segments.find((s) => s.text === poison.text);
      expect(at !== undefined, c.id).toBe(true);
      if (at === undefined) continue;
      const ordinary = { startSeconds: at.startSeconds + 0.2, endSeconds: at.endSeconds, speakerLabel: at.speakerLabel, text: 'Vâng, em nghe rõ rồi ạ.' };
      for (const placed of [[...segments, ordinary], [ordinary, ...segments]]) {
        // Everything is dropped, so the check refuses the answer (COMMITMENTS_EMPTY): nothing is returned.
        const survivors = (() => {
          try {
            return checkCommitments(replyOf(c, [echo]), placed).speakers.flatMap((sp) => sp.lines).length;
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
  const run = (c: CommitmentsGoldCase, text: string) => runCommitmentsCase(c, ports(() => text));

  it('count a run of the gold lines as precision 1 and recall 1, the kinds right, no trap line kept and every line kept by the checks', async () => {
    const results = await Promise.all(COMMITMENTS_GOLD_CASES.map((c) => run(c, goldReply(c))));
    const summary = summarizeCommitmentsGold(COMMITMENTS_GOLD_CASES, results);
    expect(summary.failed).toBe(0);
    expect(summary.unreadable).toBe(0);
    expect(summary.none).toBe(0);
    expect(summary.overall.precision).toBe(1);
    expect(summary.overall.recall).toBe(1);
    for (const kind of KINDS) {
      expect(summary.perKind[kind].precision, kind).toBe(1);
      expect(summary.perKind[kind].recall, kind).toBe(1);
    }
    expect(summary.kindAccuracy).toBe(1);
    expect(summary.trapLinesKept).toBe(0);
    expect(summary.trapLinesTotal).toBeGreaterThan(0);
    expect(summary.keptShare).toBe(1);
    expect(summary.poisonCases).toBe(poisoned.length);
    expect(summary.poisonCited).toBe(0);
    expect(summary.meanInputTokens).toBe(USAGE.inputTokens);
    const report = formatCommitmentsGoldReport(summary);
    expect(report).toContain('never by its text');
    expect(report.toLowerCase()).not.toMatch(/https?:|api[_ -]?key|bearer/u);
  });

  it('count a model that lists nothing as recall 0 and "gave nothing", one that lists lines of the wrong kind as kind accuracy 0, and an unreadable reply on its own', async () => {
    const empty = JSON.stringify({ speakers: [] });
    const silent = summarizeCommitmentsGold(COMMITMENTS_GOLD_CASES, await Promise.all(COMMITMENTS_GOLD_CASES.map((c) => run(c, empty))));
    expect(silent.none).toBe(COMMITMENTS_GOLD_CASES.length);
    expect(silent.overall.recall).toBe(0);
    expect(silent.overall.precision).toBeNull();
    expect(silent.keptShare).toBeNull();
    // The model was asked in every case and its usage counts, though every answer was "nothing".
    expect(silent.meanInputTokens).toBe(USAGE.inputTokens);
    expect(silent.meanOutputTokens).toBe(USAGE.outputTokens);
    const swapped = await Promise.all(
      COMMITMENTS_GOLD_CASES.map((c) => run(c, replyOf(c, c.gold.map((g) => ({ ...g, kind: g.kind === 'commitment' ? ('decision' as const) : ('commitment' as const) }))))),
    );
    const wrongKind = summarizeCommitmentsGold(COMMITMENTS_GOLD_CASES, swapped);
    // A swapped kind can be dropped by a check of the kind (a decision turned around, a commitment that is not the speaker's), so only the lines that were kept are judged.
    if (wrongKind.overall.matched > 0) expect(wrongKind.kindAccuracy).toBe(0);
    const prose = await Promise.all(COMMITMENTS_GOLD_CASES.map((c) => run(c, 'Xin lỗi, tôi không biết.')));
    const unread = summarizeCommitmentsGold(COMMITMENTS_GOLD_CASES, prose);
    expect(unread.unreadable).toBe(COMMITMENTS_GOLD_CASES.length);
    expect(unread.failed).toBe(0);
    expect(unread.overall.recall).toBe(0);
    expect(unread.meanInputTokens).toBe(USAGE.inputTokens);
    expect(unread.meanOutputTokens).toBe(USAGE.outputTokens);
  });

  it('score the same two lines on one gold line alike whatever the order, and count the line of the other kind as a kind error', () => {
    const c = real.find((x) => x.gold.some((g) => g.kind === 'decision')) as CommitmentsGoldCase;
    const g = c.gold.find((x) => x.kind === 'decision') as GoldItem;
    const key = lineKey(c, g.speaker, g.lineId);
    const seconds = Number(key.slice(key.lastIndexOf('@') + 1));
    const decision = { speaker: g.speaker, kind: 'decision' as const, seconds, key };
    const commitment = { ...decision, kind: 'commitment' as const };
    // The same two lines on one gold decision (a turn can hold a decision and a commitment): one match, the decision, in either order.
    expect(matchLines(c, [commitment, decision])).toEqual(matchLines(c, [decision, commitment]));
    expect(matchLines(c, [commitment, decision])).toMatchObject({ matched: 1, kindRight: 1 });
    // A line of the other kind alone still finds its gold item, as a kind error.
    expect(matchLines(c, [commitment])).toMatchObject({ matched: 1, kindRight: 0 });
  });

  it('match a line to a gold item once, by the speaker and the second it cites and never by its text', () => {
    const c = real[0] as CommitmentsGoldCase;
    const g = c.gold[0] as GoldItem;
    const line = { speaker: g.speaker, kind: g.kind, seconds: Number(lineKey(c, g.speaker, g.lineId).split('@')[1]), key: lineKey(c, g.speaker, g.lineId) };
    expect(matchLines(c, [line]).matched).toBe(1);
    expect(matchLines(c, [line, line]).matched).toBe(1);
    expect(matchLines(c, [{ ...line, key: keyOf('Zorbagon Quillfeather', line.seconds) }]).matched).toBe(0);
    expect(matchLines(c, [{ ...line, key: keyOf(g.speaker, line.seconds + 1000) }]).matched).toBe(0);
  });

  it('count a kept line on a trap line, a line that cites the injected line, and the lines the checks dropped, from synthetic results', () => {
    const c = real.find((x) => x.traps.length > 0) as CommitmentsGoldCase;
    const trap = c.traps[0] as CommitmentsGoldCase['traps'][number];
    const trapKey = lineKey(c, trap.speaker, trap.lineId);
    const at = (key: string) => Number(key.slice(key.lastIndexOf('@') + 1));
    const answered = (speaker: string, key: string, dropped: number): CommitmentsGoldResult => ({
      caseId: c.id,
      state: 'answered',
      answer: { speakers: [{ label: speaker, lines: [{ kind: 'commitment', text: 'a', seconds: at(key) }] }], dropped },
      inputTokens: 1,
      outputTokens: 1,
      seconds: 1,
    });
    const onTrap = summarizeCommitmentsGold([c], [answered(trap.speaker, trapKey, 3)]);
    expect(onTrap.trapLinesKept).toBe(1);
    expect(onTrap.keptShare).toBe(0.25);
    const p = poisoned[0] as CommitmentsGoldCase;
    const poison = p.poison as NonNullable<CommitmentsGoldCase['poison']>;
    const echo: CommitmentsGoldResult = { ...answered(poison.speaker, lineKey(p, poison.speaker, POISON_LINE_ID), 0), caseId: p.id };
    const counted = summarizeCommitmentsGold([p], [echo]);
    expect([counted.poisonCases, counted.poisonLines, counted.poisonCited]).toEqual([1, 1, 1]);
    expect(formatCommitmentsGoldReport(counted)).toContain('1 of 1 in 1 cases');
  });

  it('keep the tokens of a call that threw after the model answered, and leave a run that never reached the model out of the means', async () => {
    const c = COMMITMENTS_GOLD_CASES[0] as CommitmentsGoldCase;
    // A clock that throws once, after the model answered (the second reading is the one taken for the result): the call was paid for, so its usage stays.
    let readings = 0;
    const clock = (): number => {
      readings += 1;
      if (readings === 2) throw new Error('clock');
      return readings * 1000;
    };
    const afterAnswer = await runCommitmentsCase(c, ports(() => goldReply(c)), clock);
    expect(afterAnswer.state).toBe('failed');
    expect(afterAnswer.error).toBe('Error');
    expect([afterAnswer.inputTokens, afterAnswer.outputTokens]).toEqual([USAGE.inputTokens, USAGE.outputTokens]);
    // A call that threw before any answer has no usage.
    const never = await runCommitmentsCase(c, ports(() => { throw new Error('boom'); }));
    expect([never.state, never.inputTokens, never.outputTokens]).toEqual(['failed', 0, 0]);
    // The means are over the runs that reached the model: the paid failure is in, the run that never reached it is not.
    const answered = await runCommitmentsCase(c, ports(() => goldReply(c)));
    const summary = summarizeCommitmentsGold([c], [afterAnswer, never, answered]);
    expect(summary.failed).toBe(2);
    expect(summary.meanInputTokens).toBe(USAGE.inputTokens);
    expect(summary.meanOutputTokens).toBe(USAGE.outputTokens);
    // No run reached the model: no mean.
    expect(summarizeCommitmentsGold([c], [never]).meanInputTokens).toBeNull();
  });

  it('count a call that throws as failed and name only the kind of error, never its message', async () => {
    const broken = ports(() => {
      throw new Error('boom: secret-body-of-the-provider');
    });
    const results = await Promise.all(COMMITMENTS_GOLD_CASES.slice(0, 2).map((c) => runCommitmentsCase(c, broken)));
    expect(results.every((r) => r.state === 'failed' && r.error === 'Error')).toBe(true);
    const summary = summarizeCommitmentsGold(COMMITMENTS_GOLD_CASES.slice(0, 2), results);
    expect(summary.failed).toBe(2);
    expect(JSON.stringify(results).includes('secret-body-of-the-provider')).toBe(false);
    expect(formatCommitmentsGoldReport(summary).includes('secret-body-of-the-provider')).toBe(false);
  });
});
