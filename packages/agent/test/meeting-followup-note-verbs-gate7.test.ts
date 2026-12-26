// SPDX-License-Identifier: AGPL-3.0-only
// The Codex findings of #12249 at 879b5cce2 as a sweep (644 faithful rewordings, both directions): "keep" of something that is stopped ("Keep the project on hold" and "Halt the project"), and a measure said
// through the inverse ratio ("Reduce the ratio of late deliveries to on-time deliveries" and "Increase the ratio of on-time deliveries to late deliveries", also "tỷ lệ", "mức", "số lượng"). The verb check must say
// "not turned" on every row. The head under review refused 296 of them that dev keeps. The rows are generated, not listed.
import { describe, expect, it } from 'vitest';
import { followupNoteTurnsVerb } from '../src/member-vy/meeting-followup-note-verbs.ts';

const rows: Array<[string, string, string]> = [];
const add = (cat: string, a: string, b: string): void => { rows.push([cat, a, b]); rows.push([cat, b, a]); };
const states: string[] = ['on hold', 'paused', 'suspended', 'frozen', 'closed', 'shut', 'stopped', 'idle', 'on pause', 'off', 'down', 'low'];
const stops: string[] = ['Halt', 'Stop', 'Suspend', 'Pause', 'Close', 'Freeze'];
for (const st of states) for (const sv of stops) for (const o of ['the project', 'the night shift', 'the new branch']) add('keep-state', `Keep ${o} ${st} until the supplier confirms the new price.`, `${sv} ${o} until the supplier confirms the new price.`);
const gens: string[] = ['ratio', 'rate', 'level', 'number', 'amount', 'percentage', 'share', 'proportion', 'count', 'total'];
for (const g of gens) for (const [a, b] of [['Reduce', 'Increase'], ['Lower', 'Raise'], ['Cut', 'Raise']] as Array<[string, string]>) {
  add('generic-inverse', `${a} the ${g} of late deliveries to on-time deliveries at the bakery this month.`, `${b} the ${g} of on-time deliveries to late deliveries at the bakery this month.`);
  add('generic-inverse', `${a} the ${g} of refunds to orders at the bakery this month.`, `${b} the ${g} of orders to refunds at the bakery this month.`);
  add('generic-inverse', `${a} the ${g} of waste in the bakery this month.`, `${b} the ${g} of output in the bakery this month.`);
}
for (const g of ['tỷ lệ', 'mức', 'số lượng', 'số']) for (const [a, b] of [['Giảm', 'Tăng'], ['Hạ', 'Nâng']] as Array<[string, string]>) {
  add('generic-vi', `${a} ${g} giao hàng trễ so với giao hàng đúng hẹn tại tiệm bánh tháng này.`, `${b} ${g} giao hàng đúng hẹn so với giao hàng trễ tại tiệm bánh tháng này.`);
  add('generic-vi', `${a} ${g} hàng hỏng của tiệm bánh tháng này.`, `${b} ${g} hàng bán được của tiệm bánh tháng này.`);
}

const byClass = new Map<string, Array<[string, string]>>();
for (const [cat, source, note] of rows) byClass.set(cat, [...(byClass.get(cat) ?? []), [source, note]]);

describe('the verb check on the stopped-state and inverse-ratio sweep (#12249)', () => {
  it('has the rows of the sweep', () => {
    expect(rows).toHaveLength(644);
  });
  for (const [cat, list] of byClass) {
    it(`says "not turned" on every row of ${cat} (${list.length})`, () => {
      expect(list.filter(([source, note]) => followupNoteTurnsVerb(source, note)).map(([source, note]) => `${source} | ${note}`)).toEqual([]);
    });
  }
});
