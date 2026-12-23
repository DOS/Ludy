// SPDX-License-Identifier: AGPL-3.0-only
// The Codex finding of #12249 at 251b276ae as a sweep (144 faithful rewordings, both directions): "have yet to" and "are yet to" before a verb say the verb is not done yet ("We have yet to reject the new supplier
// contract" and "We have not yet rejected it"). The verb check must say "not turned" on every row. The head under review refused 25 of them that dev keeps. The rows are generated, not listed.
import { describe, expect, it } from 'vitest';
import { followupNoteTurnsVerb } from '../src/member-vy/meeting-followup-note-verbs.ts';

const rows: Array<[string, string, string]> = [];
const add = (cat: string, a: string, b: string): void => { rows.push([cat, a, b]); rows.push([cat, b, a]); };
const o = 'the new supplier contract';
const pairs: Array<[string, string]> = [['reject', 'rejected'], ['cancel', 'cancelled'], ['approve', 'approved'], ['accept', 'accepted'], ['stop', 'stopped'], ['close', 'closed'], ['open', 'opened'], ['raise', 'raised'], ['reduce', 'reduced'], ['confirm', 'confirmed'], ['decline', 'declined'], ['refuse', 'refused']];
for (const [v, p] of pairs) for (const [a, b] of [['We have yet to', 'We have not yet'], ['We are yet to', 'We have not yet'], ['We have yet to', 'We have never'], ['We still have to not', 'We have not yet']] as Array<[string, string]>) {
  add('yet-to', `${a} ${v} ${o}.`, `${b} ${p} ${o}.`);
}
for (const [v, p] of pairs) { add('yet-not', `We have not yet ${p} ${o}.`, `We did not ${v} ${o} yet.`); add('yet-not2', `We have yet to ${v} ${o}.`, `We did not ${v} ${o} yet.`); }

const byClass = new Map<string, Array<[string, string]>>();
for (const [cat, source, note] of rows) byClass.set(cat, [...(byClass.get(cat) ?? []), [source, note]]);

describe('the verb check on the "yet to" sweep (#12249)', () => {
  it('has the rows of the sweep', () => {
    expect(rows).toHaveLength(144);
  });
  for (const [cat, list] of byClass) {
    it(`says "not turned" on every row of ${cat} (${list.length})`, () => {
      expect(list.filter(([source, note]) => followupNoteTurnsVerb(source, note)).map(([source, note]) => `${source} | ${note}`)).toEqual([]);
    });
  }
});
