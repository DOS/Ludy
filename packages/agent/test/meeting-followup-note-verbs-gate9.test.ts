// SPDX-License-Identifier: AGPL-3.0-only
// The Codex finding of #12249 at 176863e58 as a sweep (760 faithful rewordings, both directions): a verb that governs the "to" before another verb ("We refuse to cancel the new supplier order" and "We agree to
// keep the new supplier order", "We forgot to ...", "We hesitate to ...", "We are unable to ..."). The governor turns the verb after it around the way a negation does. The verb check must say "not turned" on every row.
// The head under review refused 411 of them that dev keeps. The rows are generated, not listed.
import { describe, expect, it } from 'vitest';
import { followupNoteTurnsVerb } from '../src/member-vy/meeting-followup-note-verbs.ts';

const rows: Array<[string, string, string]> = [];
const add = (cat: string, a: string, b: string): void => { rows.push([cat, a, b]); rows.push([cat, b, a]); };
const o = 'the new supplier order';
const pairs: Array<[string, string]> = [['cancel', 'keep'], ['reject', 'approve'], ['stop', 'continue'], ['close', 'open'], ['refuse', 'accept'], ['reduce', 'raise'], ['halt', 'confirm'], ['drop', 'accept'], ['deny', 'approve'], ['cancel', 'confirm']];
const gov: string[] = ['refuse', 'decline', 'refused', 'declined', 'fail', 'failed', 'forget', 'forgot', 'neglect', 'hesitate', 'hesitated', 'wish not', 'promise not', 'agree not', 'be unable', 'be unwilling', 'be reluctant', 'be afraid'];
for (const [s, g] of pairs) for (const gv of gov) {
  add('gov-to', `We ${gv} to ${s} ${o}.`, `We agree to ${g} ${o}.`);
  add('gov-to-keep', `We ${gv} to ${s} ${o}.`, `We will ${g} ${o}.`);
}
for (const [s] of pairs) { add('plain', `We agree to ${s} ${o}.`, `We decided to ${s} ${o}.`); add('want', `We want to ${s} ${o}.`, `We plan to ${s} ${o}.`); }

const byClass = new Map<string, Array<[string, string]>>();
for (const [cat, source, note] of rows) byClass.set(cat, [...(byClass.get(cat) ?? []), [source, note]]);

describe('the verb check on the governed "to" sweep (#12249)', () => {
  it('has the rows of the sweep', () => {
    expect(rows).toHaveLength(760);
  });
  for (const [cat, list] of byClass) {
    it(`says "not turned" on every row of ${cat} (${list.length})`, () => {
      expect(list.filter(([source, note]) => followupNoteTurnsVerb(source, note)).map(([source, note]) => `${source} | ${note}`)).toEqual([]);
    });
  }
});
