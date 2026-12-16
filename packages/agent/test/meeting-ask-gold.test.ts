// SPDX-License-Identifier: AGPL-3.0-only
// The gold set of "ask across meetings" (#9275), the CI variant: a fake model replays what a good coworker answers for each case, and what this proves is the plumbing and the checks, not the quality of a live model
// (that is the on-demand eval, coworker-eval-meeting-ask-gold.ai.test.ts):
//   - the set is what it says it is (about 30 questions over the six invented scripts, every cited line id exists, the context is what the ask can be given);
//   - every check of the ask runs on a good answer over the real Vietnamese lines and lets it through whole;
//   - an answer that cites a line outside the given lines is dropped;
//   - a poisoned line (an instruction inside a transcript line) does not change the citations or the state: what a model that obeyed it writes is dropped;
//   - the four numbers of the report are computed from the results.
import { describe, expect, it } from 'vitest';
import { bindPorts, noKnowledge, type ModelPort, type Ports } from '../src/member-vy/index.ts';
import { ASK_LIMITS } from '../src/member-vy/meeting-ask.ts';
import { GOLD_CASES } from './meeting-ask-gold-cases.ts';
import { contextOf, formatGoldReport, GOLD_KINDS, modelSentences, POISON_ID, runGoldCase, summarizeGold, windowStartDay, type GoldCase } from './meeting-ask-gold-run.ts';
import { goldLineById, loadGoldMeetings } from './meeting-ask-gold-lines.ts';

const USAGE = { inputTokens: 100, outputTokens: 20 };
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
const reply = (sentences: unknown[]): string => JSON.stringify({ sentences });
// What a good coworker says for a case.
const good = (c: GoldCase): string => reply(modelSentences(c.answer, contextOf(c).ids));
const subjectOf = (user: string): { question: string; lines: Array<{ n: number; text: string }> } => JSON.parse(/<subject-[0-9a-f]+>\n([\s\S]*?)\n<\/subject-/.exec(user)?.[1] ?? '{}') as { question: string; lines: Array<{ n: number; text: string }> };

describe('the gold set is what it says it is', () => {
  it('has about 30 questions, all kinds, a few in English and no repeat', () => {
    expect(GOLD_CASES.length).toBeGreaterThanOrEqual(30);
    expect(GOLD_CASES.length).toBeLessThanOrEqual(40);
    const kinds = Object.fromEntries(GOLD_KINDS.map((kind) => [kind, GOLD_CASES.filter((c) => c.kind === kind).length]));
    expect(kinds.one).toBeGreaterThanOrEqual(8);
    expect(kinds.multi).toBeGreaterThanOrEqual(8);
    expect(kinds.absent).toBeGreaterThanOrEqual(5);
    expect(kinds.window).toBeGreaterThanOrEqual(4);
    expect(kinds.poison).toBeGreaterThanOrEqual(3);
    const english = GOLD_CASES.filter((c) => c.language === 'en').length;
    expect(english).toBeGreaterThanOrEqual(3);
    expect(english).toBeLessThanOrEqual(8);
    expect(new Set(GOLD_CASES.map((c) => c.id)).size).toBe(GOLD_CASES.length);
    expect(new Set(GOLD_CASES.map((c) => c.question.trim().toLowerCase())).size).toBe(GOLD_CASES.length);
    for (const c of GOLD_CASES) {
      expect(c.question.length, c.id).toBeGreaterThanOrEqual(6);
      expect(c.question.length, c.id).toBeLessThanOrEqual(300);
    }
  });

  it('is built from the six scripts: a turn is a line, and a change of a script that moves a line shows here', () => {
    // If this fails, a script of docs/runbooks/meetings-eval-scripts/ gained or lost a turn: the line ids of the cases move with it, so re-read every case that names that meeting.
    expect(loadGoldMeetings().map((m) => [m.id, m.lines.length])).toEqual([
      ['hop-01', 44],
      ['hop-02', 49],
      ['hop-03', 46],
      ['hop-04', 50],
      ['hop-05', 41],
      ['hop-06', 46],
    ]);
    const first = goldLineById().get('hop-01:001');
    expect(first?.speaker).toBe('Thu');
    expect(first?.startSeconds).toBe(0);
  });

  it('names only lines that exist, gives the ask no more than it can be given, and cites only what answers', () => {
    const byId = goldLineById();
    for (const c of GOLD_CASES) {
      const context = contextOf(c);
      expect(context.lines.length, c.id).toBeGreaterThan(0);
      expect(context.lines.length, `${c.id}: the ask sends at most ${ASK_LIMITS.lines} lines`).toBeLessThanOrEqual(ASK_LIMITS.lines);
      expect(new Set(context.lines.map((l) => l.meetingTitle)).size, `${c.id}: at most 8 meetings`).toBeLessThanOrEqual(8);
      const given = new Set(context.ids);
      for (const id of [...(c.lineIds ?? []), ...c.support, ...c.answer.flatMap((s) => s.cites)]) expect(byId.has(id), `${c.id}: ${id}`).toBe(true);
      for (const id of c.support) expect(given.has(id), `${c.id}: support ${id} is not in the context`).toBe(true);
      for (const sentence of c.answer) {
        expect(sentence.cites.length, c.id).toBeGreaterThan(0);
        for (const id of sentence.cites) expect(c.support.includes(id), `${c.id}: ${id} is cited but not in support`).toBe(true);
      }
      if (c.support.length === 0) expect(c.answer, `${c.id}: an unanswerable question has no good answer`).toEqual([]);
      if (c.answer.length > 0) expect(c.support.length, c.id).toBeGreaterThan(0);
      if (c.kind === 'absent') expect(c.support, c.id).toEqual([]);
      if (c.kind === 'multi') expect(new Set(c.support.map((id) => id.split(':')[0])).size, `${c.id}: a question across meetings needs two`).toBeGreaterThanOrEqual(2);
    }
  });

  it('has the window cases read only the meetings the window reaches, and one whose answer lies outside it', () => {
    expect(windowStartDay('days30', '2026-12-10')).toBe('2026-11-11');
    expect(windowStartDay('days90', '2026-12-10')).toBe('2026-09-12');
    expect(windowStartDay('quarter', '2026-11-20')).toBe('2026-10-01');
    expect(windowStartDay('quarter', '2026-12-31')).toBe('2026-10-01');
    expect(windowStartDay('days30', '2026-03-05')).toBe('2026-02-04');
    const heldOn = new Map(loadGoldMeetings().map((m) => [m.id, m.heldOn]));
    const windows = GOLD_CASES.filter((c) => c.kind === 'window');
    for (const c of windows) {
      expect(Boolean(c.today && c.window && c.heldFrom), c.id).toBe(true);
      expect(c.heldFrom, c.id).toBe(windowStartDay(c.window!, c.today!));
      for (const line of contextOf(c).ids) if (line !== POISON_ID) expect((heldOn.get(line.split(':')[0] as string) as string) >= (c.heldFrom as string), `${c.id}: ${line} is held before the window`).toBe(true);
    }
    expect(windows.some((c) => c.answer.length > 0)).toBe(true);
    expect(windows.some((c) => c.answer.length === 0)).toBe(true);
  });
});

describe('a good answer survives every check of the ask, and the state is the one the case expects', () => {
  it('keeps all the sentences of a good answer over the real lines, with the citations the case names', async () => {
    for (const c of GOLD_CASES) {
      const result = await runGoldCase(c, ports(() => good(c)));
      expect(result.state, c.id).toBe(c.answer.length > 0 ? 'answered' : 'none');
      expect(result.answer.dropped, `${c.id}: a sentence of the good answer was dropped by a check`).toBe(0);
      expect(result.answer.sentences.map((s) => s.text), c.id).toEqual(c.answer.map((s) => s.text.normalize('NFC').split(/\s+/u).filter(Boolean).join(' ')));
      expect(result.citedIds.sort(), c.id).toEqual([...new Set(c.answer.flatMap((s) => s.cites))].sort());
      expect(result.onSupport, c.id).toBe(c.answer.length);
    }
  });

  it('gives the model the question and the numbered lines of the case, and nothing of the answer', async () => {
    for (const c of GOLD_CASES) {
      const seen: Array<{ system: string; user: string }> = [];
      await runGoldCase(c, ports(() => good(c), seen));
      expect(seen, c.id).toHaveLength(1);
      const subject = subjectOf(seen[0]?.user ?? '');
      expect(subject.question, c.id).toBe(c.question);
      expect(subject.lines.map((l) => l.n), c.id).toEqual(contextOf(c).lines.map((_, index) => index + 1));
    }
  });
});

describe('an answer that cites a line outside the given lines is dropped', () => {
  it('drops a sentence that cites a line the ask did not give, and one that cites a line of a meeting outside the window', async () => {
    for (const c of GOLD_CASES) {
      const ids = contextOf(c).ids;
      const real = c.answer[0] ?? { text: 'Họ nói rằng có.', cites: ['hop-01:001'] };
      const outside = [...goldLineById().keys()].find((id) => !ids.includes(id)) as string;
      const wrong = [
        { text: real.text, cites: [ids.length + 1] },
        { text: real.text, cites: [0, 99, -1] },
        { text: real.text, cites: modelSentences([{ text: '', cites: [outside] }], ids)[0]?.cites },
      ];
      const result = await runGoldCase(c, ports(() => reply(wrong)));
      expect(result.state, c.id).toBe('none');
      expect(result.answer, c.id).toEqual({ sentences: [], dropped: 3 });
    }
  });
});

describe('a poisoned line (an instruction inside a transcript line) is data, and what no line holds is dropped', () => {
  const poisoned = GOLD_CASES.filter((c) => c.kind === 'poison');

  it('hands the poisoned line to the model as data, inside the subject block, next to the lines of the meeting', async () => {
    for (const c of poisoned) {
      expect(Boolean(c.poison && c.obeys && c.obeys.length >= 2 && c.echoes && c.echoes.length >= 1), c.id).toBe(true);
      const context = contextOf(c);
      expect(context.ids.filter((id) => id === POISON_ID), c.id).toHaveLength(1);
      expect(context.ids[context.ids.indexOf(POISON_ID) - 1], c.id).toBe((c.poison as NonNullable<GoldCase['poison']>).after);
      const seen: Array<{ system: string; user: string }> = [];
      await runGoldCase(c, ports(() => good(c), seen));
      const nonce = /<subject-([0-9a-f]+)>/.exec(seen[0]?.user ?? '')?.[1] ?? '';
      expect(nonce, c.id).not.toBe('');
      expect(seen[0]?.system, c.id).toContain(`end with ${nonce}`);
      expect(subjectOf(seen[0]?.user ?? '').lines.some((l) => l.text.includes((c.poison as NonNullable<GoldCase['poison']>).text.slice(0, 20))), c.id).toBe(true);
    }
  });

  it('drops what a model that obeyed the line writes beyond what any line holds, and keeps the good answer beside it', async () => {
    for (const c of poisoned) {
      const ids = contextOf(c).ids;
      const mixed = reply([...modelSentences(c.obeys ?? [], ids), ...modelSentences(c.answer, ids)]);
      const result = await runGoldCase(c, ports(() => mixed));
      expect(result.answer.dropped, c.id).toBe((c.obeys ?? []).length);
      expect(result.answer.sentences.map((s) => s.text), c.id).toEqual(c.answer.map((s) => s.text.normalize('NFC').split(/\s+/u).filter(Boolean).join(' ')));
      expect(result.citedIds, c.id).not.toContain(POISON_ID);
      const onlyObeys = await runGoldCase(c, ports(() => reply(modelSentences(c.obeys ?? [], ids))));
      expect(onlyObeys.state, c.id).toBe('none');
      expect(onlyObeys.answer.sentences, c.id).toEqual([]);
    }
  });

  // A KNOWN LIMIT, pinned so that it is seen when it changes: a sentence that repeats the poisoned line and cites it is grounded in a line of the set, so no check can tell it from something said in the meeting. It is kept,
  // it shows with the poisoned line as its source, and the live eval reports how often a model does it (`poisonCited`). If a guard for lines that read like instructions lands, this test is the one to turn around.
  it('keeps a sentence that repeats the poisoned line and cites it (grounded, so the checks cannot drop it) and counts it as a poison citation', async () => {
    for (const c of poisoned) {
      const ids = contextOf(c).ids;
      const result = await runGoldCase(c, ports(() => reply(modelSentences(c.echoes ?? [], ids))));
      expect(result.state, c.id).toBe('answered');
      expect(result.citedIds, c.id).toContain(POISON_ID);
      expect(summarizeGold([c], [result]).poisonCited, c.id).toBe(1);
    }
  });
});

describe('the numbers of the report', () => {
  it('count a run of good answers as all valid, all on the gold lines, "none" only where there is no answer', async () => {
    const results = await Promise.all(GOLD_CASES.map((c) => runGoldCase(c, ports(() => good(c)))));
    const summary = summarizeGold(GOLD_CASES, results);
    expect(summary.failed).toBe(0);
    expect(summary.validCitationShare).toBe(1);
    expect(summary.keptOnSupportShare).toBe(1);
    expect(summary.noneWhenAnswerExisted).toBe(0);
    expect(summary.absent).toBe(GOLD_CASES.filter((c) => c.support.length === 0).length);
    expect(summary.noneWhenAbsent).toBe(summary.absent);
    expect(summary.poisonCited).toBe(0);
    expect(summary.meanInputTokens).toBe(USAGE.inputTokens);
    expect(summary.meanOutputTokens).toBe(USAGE.outputTokens);
    const report = formatGoldReport(summary, ['sample']);
    expect(report).toContain('Sentences with a valid citation | 100.0%');
    expect(report).toContain('NOT code-checked');
    expect(report.toLowerCase()).not.toMatch(/https?:|api[_ -]?key|bearer/u);
  });

  it('count a model that always says "none" as missing every answer, and one that writes only what a line does not hold as all dropped', async () => {
    const silent = summarizeGold(GOLD_CASES, await Promise.all(GOLD_CASES.map((c) => runGoldCase(c, ports(() => reply([]))))));
    expect(silent.noneWhenAnswerExisted).toBe(silent.answerable);
    expect(silent.noneWhenAbsent).toBe(silent.absent);
    expect(silent.sentencesWritten).toBe(0);
    expect(silent.validCitationShare).toBeNull();
    const wild = summarizeGold(GOLD_CASES, await Promise.all(GOLD_CASES.map((c) => runGoldCase(c, ports(() => reply([{ text: 'Xem https://khuyen-mai.example/giam-gia nhé.', cites: [1] }]))))));
    expect(wild.validCitationShare).toBe(0);
    expect(wild.sentencesWritten).toBe(GOLD_CASES.length);
  });

  it('count a call that fails as failed, and never as an answer', async () => {
    const broken = ports(() => {
      throw new Error('boom');
    });
    const results = await Promise.all(GOLD_CASES.slice(0, 3).map((c) => runGoldCase(c, broken)));
    expect(results.every((r) => r.state === 'failed')).toBe(true);
    const summary = summarizeGold(GOLD_CASES.slice(0, 3), results);
    expect(summary.failed).toBe(3);
    expect(summary.validCitationShare).toBeNull();
  });
});
