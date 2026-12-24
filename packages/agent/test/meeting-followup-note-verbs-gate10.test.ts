// SPDX-License-Identifier: AGPL-3.0-only
// The reviewer's seventh sweep of #12249 (512 faithful rewordings, both directions): a measure noun with 0 to 4 shared trailing words ("Reduce the rate of orders from the north shipped late" and "Increase the rate of
// orders from the north shipped on time", "tỷ lệ"), "turn down" before an offer-like noun in a volume sense ("Turn down the job site radio" and "Keep the job site radio soft"), and Vietnamese lists with a modal word,
// reordered. The verb check must say "not turned" on every row: a flip needs the two clauses to be the same word for word once the verbs of the pair, the negations and the lead-in words are taken out. The head under
// review refused 264 of them that dev keeps. The rows are generated, not listed.
import { describe, expect, it } from 'vitest';
import { followupNoteTurnsVerb } from '../src/member-vy/meeting-followup-note-verbs.ts';

const rows: Array<[string, string, string]> = [];
const add = (cat: string, a: string, b: string): void => { rows.push([cat, a, b]); rows.push([cat, b, a]); };
const genEn: string[] = ['rate', 'ratio', 'share', 'number', 'level', 'amount', 'percentage', 'proportion', 'count', 'total'];
const shared: string[] = ['', 'orders', 'orders from', 'orders from the north', 'orders from the north that'];
for (const g of genEn) for (const s of shared) {
  const tail = s ? `${s} ` : '';
  add(`G-en-${s.split(' ').filter(Boolean).length}`, `Reduce the ${g} of ${tail}shipped late in the Tet season.`, `Increase the ${g} of ${tail}shipped on time in the Tet season.`);
}
const genVi: string[] = ['tỷ lệ', 'số lượng', 'mức', 'số'];
const sharedVi: string[] = ['', 'đơn', 'đơn hàng', 'đơn hàng phía', 'đơn hàng phía bắc'];
for (const g of genVi) for (const s of sharedVi) {
  const tail = s ? `${s} ` : '';
  add(`G-vi-${s.split(' ').filter(Boolean).length}`, `Giảm ${g} ${tail}giao trễ trong mùa Tết.`, `Tăng ${g} ${tail}giao đúng hạn trong mùa Tết.`);
}
const offerNouns: string[] = ['plan', "plan's", 'deal', 'job', 'contract', 'offer', 'request', 'bid', 'application', 'idea', 'terms', 'claims', 'proposal', 'quote', 'invitation'];
const things: Array<[string, string]> = [['room music', 'quiet'], ['site radio', 'soft'], ['office heating', 'mild'], ['board lights', 'dim'], ['line volume', 'quiet'], ['screen brightness', 'dim']];
for (const n of offerNouns) for (const [t, adj] of things) add('T', `Turn down the ${n} ${t} during client calls.`, `Keep the ${n} ${t} ${adj} during client calls.`);
const pairs: Array<[string, string, string, string]> = [['tăng', 'giá hộp bánh', 'giảm', 'giá bánh mì ổ'], ['mở', 'chi nhánh mới ở quận ba', 'đóng', 'chi nhánh cũ ở quận một'], ['giữ', 'ca sáng ở xưởng', 'dừng', 'ca đêm ở xưởng'], ['duyệt', 'ngân sách Tết', 'từ chối', 'báo giá bột']];
const modals: string[] = ['sẽ', 'có thể', 'nên', 'cần', 'phải', 'đã'];
const subjects: string[] = ['', 'Chúng tôi ', 'Tổ bán hàng ', 'Chị Lan '];
for (const [v1, o1, v2, o2] of pairs) for (const md of modals) for (const sj of subjects) {
  const cap = (s: string): string => (s[0] as string).toUpperCase() + s.slice(1);
  const a = cap(`${sj}${v1} ${o1} và ${md} ${v2} ${o2}.`), b = cap(`${sj}${md} ${v2} ${o2} và ${v1} ${o1}.`);
  add('V', a, b);
}

const byClass = new Map<string, Array<[string, string]>>();
for (const [cat, source, note] of rows) byClass.set(cat, [...(byClass.get(cat) ?? []), [source, note]]);

describe('the verb check on the reviewer\'s seventh sweep (#12249)', () => {
  it('has the rows of the sweep', () => {
    expect(rows).toHaveLength(512);
  });
  for (const [cat, list] of byClass) {
    it(`says "not turned" on every row of ${cat} (${list.length})`, () => {
      expect(list.filter(([source, note]) => followupNoteTurnsVerb(source, note)).map(([source, note]) => `${source} | ${note}`)).toEqual([]);
    });
  }
});
