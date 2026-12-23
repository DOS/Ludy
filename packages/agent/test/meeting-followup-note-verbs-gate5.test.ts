// SPDX-License-Identifier: AGPL-3.0-only
// The Codex findings of #12249 at 7e2423b9c, as a sweep (1,296 faithful rewordings, both directions): an aspect verb before "to" or a gerund ("Continue to reject" and "Continue rejecting", "Keep rejecting" and
// "Reject", "We stopped approving"), and "turn down" said of a volume or a heat ("Keep the music down" and "Turn down the music"). Dev refuses 102 of them by its own share rule, no concern of the check; the
// head under review refused 168 more. The verb check must say "not turned" on every one. The rows are generated, not listed.
import { describe, expect, it } from 'vitest';
import { followupNoteTurnsVerb } from '../src/member-vy/meeting-followup-note-verbs.ts';

const rows: Array<[string, string, string]> = [];
const add = (cat: string, a: string, b: string): void => { rows.push([cat, a, b]); rows.push([cat, b, a]); };
const obj = 'the late invoice from the supplier';
const verbs: Array<[string, string]> = [['reject', 'rejecting'], ['approve', 'approving'], ['cancel', 'cancelling'], ['accept', 'accepting'], ['refuse', 'refusing'], ['confirm', 'confirming'], ['close', 'closing'], ['open', 'opening'], ['keep', 'keeping'], ['raise', 'raising'], ['reduce', 'reducing'], ['decline', 'declining']];
const asp: string[] = ['continue', 'keep', 'start', 'begin', 'stop', 'proceed', 'finish', 'halt', 'discontinue', 'resume', 'go on'];
for (const [v, g] of verbs) for (const a of asp) {
  const A = (a[0] as string).toUpperCase() + a.slice(1);
  add('asp-to-ing', `${A} to ${v} ${obj}.`, `${A} ${g} ${obj}.`);
  add('asp-vs-base', `${A} ${g} ${obj}.`, `${(v[0] as string).toUpperCase() + v.slice(1)} ${obj}.`);
  add('asp-we', `We will ${a} ${g} ${obj}.`, `We will ${a} to ${v} ${obj}.`);
  add('asp-past', `We ${a === 'go on' ? 'went on' : a + (a.endsWith('e') ? 'd' : 'ed')} ${g} ${obj}.`, `We ${a} ${g} ${obj}.`);
}
const nouns: string[] = ['music', 'volume', 'sound', 'noise', 'heat', 'heating', 'lights', 'light', 'radio', 'tv', 'oven', 'fan', 'air', 'temperature', 'thermostat'];
for (const n of nouns) for (const ctx of ['in the shop at night', 'after nine']) {
  add('turn-down', `Keep the ${n} down ${ctx}.`, `Turn down the ${n} ${ctx}.`);
  add('turn-down', `Lower the ${n} ${ctx}.`, `Turn down the ${n} ${ctx}.`);
  add('turn-down', `Reduce the ${n} ${ctx}.`, `Turn down our ${n} ${ctx}.`);
  add('turn-down', `Keep the ${n} low ${ctx}.`, `Turned down the ${n} ${ctx}.`);
}

const byClass = new Map<string, Array<[string, string]>>();
for (const [cat, source, note] of rows) byClass.set(cat, [...(byClass.get(cat) ?? []), [source, note]]);

describe('the verb check on the aspect and "turn down" sweep (#12249)', () => {
  it('has the rows of the sweep', () => {
    expect(rows).toHaveLength(1296);
  });
  for (const [cat, list] of byClass) {
    it(`says "not turned" on every row of ${cat} (${list.length})`, () => {
      expect(list.filter(([source, note]) => followupNoteTurnsVerb(source, note)).map(([source, note]) => `${source} | ${note}`)).toEqual([]);
    });
  }
});
