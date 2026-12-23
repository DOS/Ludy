// SPDX-License-Identifier: AGPL-3.0-only
// The scorer of the personal-note gold set (#12183) in CI: canned notes stand in for the model, so the numbers the live eval reports (kept, refused by the grounding checks, refused only for a gap, unreadable, the omission
// and the swap rates) are known when a note is faithful, drops a line, swaps two owners, invents a figure or cannot be read. The live run is coworker-eval-followup-note-gold.ai.test.ts.
import { describe, expect, it } from 'vitest';
import { bindPorts, noKnowledge, type MemberRef, type ModelPort, type Ports } from '../src/member-vy/index.ts';
import { FOLLOWUP_NOTE_GOLD_CASES, type FollowupNoteGoldCase } from './followup-note-gold-cases.ts';
import { formatNoteGoldReport, runNoteCase, summarizeNoteGold } from './followup-note-gold-run.ts';

const MEMBER: MemberRef = { orgId: 'org-1', memberUserId: 'recorder-1' };
const CASE = FOLLOWUP_NOTE_GOLD_CASES[0] as FollowupNoteGoldCase;
const itemLine = (i: { title: string; who: string; when: string }) => `- ${i.who}: ${i.title}${i.when ? ' ' + i.when : ''}.`;
const faithful = (c: FollowupNoteGoldCase): string => ['Chào mọi người,', '', 'Cảm ơn mọi người. Dưới đây là những điều đã thống nhất:', ...c.facts.decisions.map((d) => `- ${d}`), '', ...c.facts.items.map(itemLine), '', 'Hẹn gặp lại.'].join('\n');

const portsFor = (answer: string) => {
  const model: ModelPort = { generate: async () => ({ text: answer, usage: { inputTokens: 10, outputTokens: 5 } }) };
  const ports: Ports = { model, memory: { read: async () => [], write: async () => ({ id: 'x' }), forget: async () => undefined }, knowledge: noKnowledge };
  return bindPorts(MEMBER, ports);
};
const asReply = (body: string): string => JSON.stringify({ body });

describe('the personal-note gold scorer', () => {
  it('keeps a faithful note: no gap, no refusal', async () => {
    const r = await runNoteCase(CASE, portsFor(asReply(faithful(CASE))));
    expect(r.state).toBe('kept');
    expect(r.gaps).toEqual({ decisionsMissing: 0, itemsMissing: 0, itemsMisplaced: 0, itemsSwapped: 0, linesFlipped: 0 });
    expect(r.inputTokens).toBe(10);
  });
  it('counts a dropped decision and a dropped item as left out, and says the note was refused only for the gap', async () => {
    const dropped = faithful(CASE).replace(`- ${CASE.facts.decisions[0]}\n`, '').replace(`${itemLine(CASE.facts.items[2] as { title: string; who: string; when: string })}\n`, '');
    const r = await runNoteCase(CASE, portsFor(asReply(dropped)));
    expect(r.state).toBe('refused_coverage');
    expect(r.gaps).toEqual({ decisionsMissing: 1, itemsMissing: 1, itemsMisplaced: 0, itemsSwapped: 0, linesFlipped: 0 });
  });
  it('counts two owners swapped as misplaced items', async () => {
    const [a, b] = CASE.facts.items as [{ title: string; who: string; when: string }, { title: string; who: string; when: string }];
    const note = faithful(CASE).replace(itemLine(a), '@@A').replace(itemLine(b), '@@B').replace('@@A', itemLine({ ...a, who: b.who })).replace('@@B', itemLine({ ...b, who: a.who }));
    const r = await runNoteCase(CASE, portsFor(asReply(note)));
    expect(r.state).toBe('refused_coverage');
    expect(r.gaps?.itemsMisplaced).toBe(2);
  });
  it('tells a refusal of the grounding checks from a refusal of the guard, and an unreadable reply from both', async () => {
    const invented = await runNoteCase(CASE, portsFor(asReply(`${faithful(CASE)}\n\nGiá đã giảm 10 phần trăm.`)));
    expect(invented.state).toBe('refused_grounding');
    const unreadable = await runNoteCase(CASE, portsFor('Xin lỗi, tôi không thể giúp.'));
    expect(unreadable.state).toBe('unreadable');
    expect(unreadable.gaps).toBe(null);
  });
  it('counts an empty or blank body as unreadable, never as a readable note that left every line out (#12208)', async () => {
    for (const body of ['', '   \n ']) {
      const r = await runNoteCase(CASE, portsFor(JSON.stringify({ body })));
      expect(r.state).toBe('unreadable');
      expect(r.gaps).toBe(null);
    }
    const summary = summarizeNoteGold([CASE], [await runNoteCase(CASE, portsFor(JSON.stringify({ body: '' })))]);
    expect(summary.unreadable).toBe(1);
    expect(summary.readable).toBe(0);
    expect(summary.missing).toBe(0);
  });
  it('sums the runs into the rates of the report', async () => {
    const cases = FOLLOWUP_NOTE_GOLD_CASES;
    const results = [];
    for (const c of cases) results.push(await runNoteCase(c, portsFor(asReply(faithful(c)))));
    const dropped = faithful(CASE).replace(`- ${CASE.facts.decisions[0]}\n`, '');
    results.push(await runNoteCase(CASE, portsFor(asReply(dropped))));
    const s = summarizeNoteGold(cases, results);
    expect(s.cases).toBe(cases.length + 1);
    expect(s.kept).toBe(cases.length);
    expect(s.refusedCoverage).toBe(1);
    expect(s.missing).toBe(1);
    expect(s.misplaced).toBe(0);
    const report = formatNoteGoldReport(s);
    expect(report.includes('Personal-note follow-up gold set')).toBe(true);
    expect(report.includes(`Runs: ${cases.length + 1}.`)).toBe(true);
  });
});
