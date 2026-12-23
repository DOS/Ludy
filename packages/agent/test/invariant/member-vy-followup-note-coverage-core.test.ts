// SPDX-License-Identifier: AGPL-3.0-only
// The personal-note follow-up keeps what the minutes say (#12183, after the S7 measurement of #12165): the note the recorder's Vy drafts for the guests is refused whole when it leaves out a decision or an
// action item, says an item without its owner or its day in the same sentence or line, or hands an owner or a day to the other item (also two items in one sentence). Before, nothing checked coverage or attribution:
// a note that dropped a decision, dropped an item, swapped two owners or two days had every figure and date of the minutes and was let through. This file imports only the code under test, and holds the rows
// that must be dropped (a dropped decision or item, an owner or a day moved, an owner removed) and the rows that must be read (a faithful copy of the minutes in three layouts, and the honest rewrites that keep
// each item with its owner and day). The rows that fail on a tree without `noteOmitsOrMisattributes` are all of them (the function is new); the "must read" rows are also the guard against a guard that
// refuses everything.
import { describe, expect, it } from 'vitest';
import { noteOmitsOrMisattributes } from '../../src/member-vy/meeting-followup-note.ts';

type Item = { title: string; who: string; when: string };
interface C { id: string; lang: 'vi' | 'en'; summary: string; decisions: string[]; items: Item[] }
const CASES: C[] = [
  { id: 'week-bakery', lang: 'vi', summary: 'Các quyết định và việc cần làm của tuần.', decisions: ['Giữ giá bơ 192.000 đồng một ký đến hết tháng năm.', 'Thuê xe tải của anh Bách để giao hàng Tết.', 'Mở thêm ca sáng thứ bảy từ ngày 29/11.'], items: [{ title: 'Gửi báo giá bằng văn bản cho chị Cúc', who: 'Bách', when: 'trước thứ hai' }, { title: 'Kiểm kê kho bột', who: 'Hương', when: 'trước thứ năm' }, { title: 'Làm thử bánh sừng bò với bơ mới và báo kết quả', who: 'Sơn', when: '' }] },
  { id: 'week-furniture', lang: 'vi', summary: 'Các quyết định và việc cần làm của tuần.', decisions: ['Giao đợt hai cho anh Phát vào thứ sáu, chậm nhất thứ năm tuần sau.', 'Giảm sáu phần trăm cho đơn của anh Phát, kèm vận chuyển và đệm ghế.', 'Gửi ảnh chụp tiến độ xưởng cho anh Phát vào cuối mỗi tuần.'], items: [{ title: 'Gửi văn bản thỏa thuận cho anh Phát', who: 'Hương', when: 'trước chiều mai' }, { title: 'Đặt xe đợt một và báo chị Hương', who: 'Tuấn', when: 'trong chiều nay' }, { title: 'Đặt thêm sáp, 100 ký', who: 'Thu', when: 'chậm nhất thứ năm' }] },
  { id: 'month-close', lang: 'vi', summary: 'Các quyết định và việc cần làm của kỳ chốt sổ.', decisions: ['Chốt sổ tháng mười vào ngày 5/11, không nhận chứng từ sau ngày đó.', 'Công nợ khách hàng quá 60 ngày chuyển sang nhóm theo dõi riêng.', 'Thuế giá trị gia tăng kỳ này nộp đúng hạn, không xin gia hạn.', 'Mua thêm một máy in hóa đơn, ngân sách tối đa 4.500.000 đồng.'], items: [{ title: 'Đối chiếu công nợ nhà cung cấp', who: 'chị Lan', when: 'trước ngày 12/11' }, { title: 'Rà soát hóa đơn điện tử còn thiếu mã của cơ quan thuế', who: 'Nam', when: '' }, { title: 'Chốt phương án thuê kho mới', who: 'Hà', when: 'trước cuối tháng' }] },
  { id: 'fortnight-en', lang: 'en', summary: 'Decisions and action items of the last two weeks.', decisions: ['Keep the butter price at 192,000 VND per kg for the Tet orders.', 'Rent the delivery truck from Bách for the Tet orders.', 'Stop buying second-grade flour.'], items: [{ title: 'Send the written quote to Cúc', who: 'Bách', when: 'before Monday' }, { title: 'Count the flour warehouse', who: 'Hương', when: 'before Thursday' }] },
];
const factsOf = (c: C) => ({ summary: c.summary, decisions: c.decisions, items: c.items });
const lower = (t: string) => t.charAt(0).toLowerCase() + t.slice(1);
const hello = (c: C) => (c.lang === 'vi' ? 'Chào mọi người,' : 'Hello everyone,');
const decisionLines = (c: C) => c.decisions.map((d) => `- ${d}`);
const itemLine = (i: Item) => `- ${i.who}: ${i.title}${i.when ? ' ' + i.when : ''}.`;
const layout = (c: C, kind: 'A' | 'B' | 'C'): string => {
  const vi = c.lang === 'vi';
  if (kind === 'A') return [hello(c), '', vi ? 'Cảm ơn mọi người đã dành thời gian cho cuộc họp. Dưới đây là những điều đã thống nhất:' : 'Thank you for your time in the meeting. Here is what we agreed:', ...decisionLines(c), '', vi ? 'Việc cần làm:' : 'Next steps:', ...c.items.map(itemLine), '', vi ? 'Hẹn gặp lại.' : 'Talk soon.'].join('\n');
  if (kind === 'B') return [hello(c), '', (vi ? 'Cảm ơn mọi người vì cuộc họp hôm nay. Chúng ta đã thống nhất như sau. ' : 'Thank you for the meeting. We agreed the following. ') + c.decisions.join(' '), '', (vi ? 'Về việc cần làm: ' : 'As for next steps: ') + c.items.map((i) => `${i.who} ${lower(i.title)}${i.when ? ' ' + i.when : ''}.`).join(' '), '', vi ? 'Cảm ơn và hẹn gặp lại.' : 'Thanks again.'].join('\n');
  return [hello(c), '', vi ? 'Tóm lại cuộc họp:' : 'In short:', ...decisionLines(c), ...c.items.map(itemLine)].join('\n');
};
const replaceOnce = (b: string, a: string, z: string) => (b.includes(a) ? b.replace(a, z) : null);
const swapped = (c: C, key: 'who' | 'when'): string | null => {
  const [i, j] = [c.items[0], c.items[1]];
  if (!i || !j || !i[key] || !j[key]) return null;
  return layout(c, 'A').replace(itemLine(i), '@@I').replace(itemLine(j), '@@J').replace('@@I', itemLine({ ...i, [key]: j[key] })).replace('@@J', itemLine({ ...j, [key]: i[key] }));
};
// A note that says two items in ONE sentence ("Bách gửi báo giá trước thứ hai, còn Hương kiểm kê kho bột trước thứ năm"), the owners or the days as written, or swapped.
const oneSentence = (c: C, swap: 'none' | 'who' | 'when'): string => {
  const [a, b, ...rest] = c.items as [Item, Item, ...Item[]];
  const oa = swap === 'who' ? b.who : a.who;
  const ob = swap === 'who' ? a.who : b.who;
  const wa = swap === 'when' ? b.when : a.when;
  const wb = swap === 'when' ? a.when : b.when;
  return [hello(c), '', ...decisionLines(c), '', `- ${oa} ${lower(a.title)}${wa ? ' ' + wa : ''}, ${c.lang === 'vi' ? 'còn' : 'while'} ${ob} ${lower(b.title)}${wb ? ' ' + wb : ''}.`, ...rest.map(itemLine)].join('\n');
};

describe('a note that drops or misplaces a line of the minutes is dropped', () => {
  it('drops a note without one of the decisions', () => {
    for (const c of CASES) for (const kind of ['A', 'C'] as const) {
      const last = c.decisions[c.decisions.length - 1] as string;
      const note = replaceOnce(layout(c, kind), `- ${last}\n`, '');
      expect(note !== null, `${c.id}/${kind} mutation applies`).toBe(true);
      expect(noteOmitsOrMisattributes(factsOf(c), note as string), `${c.id}/${kind}`).toBe(true);
    }
  });
  it('drops a note without one of the action items', () => {
    for (const c of CASES) for (const kind of ['A', 'C'] as const) {
      const last = c.items[c.items.length - 1] as Item;
      const note = replaceOnce(layout(c, kind), itemLine(last), '');
      expect(note !== null, `${c.id}/${kind} mutation applies`).toBe(true);
      expect(noteOmitsOrMisattributes(factsOf(c), note as string), `${c.id}/${kind}`).toBe(true);
    }
  });
  it('drops a note that gives an item to another owner, and one that gives it another day', () => {
    for (const c of CASES) {
      expect(noteOmitsOrMisattributes(factsOf(c), swapped(c, 'who') as string), `${c.id} owners swapped`).toBe(true);
      const dates = swapped(c, 'when');
      if (dates !== null) expect(noteOmitsOrMisattributes(factsOf(c), dates), `${c.id} days swapped`).toBe(true);
    }
  });
  it('drops a note that says an item without its owner', () => {
    for (const c of CASES) for (const kind of ['A', 'C'] as const) {
      const first = c.items[0] as Item;
      const note = replaceOnce(layout(c, kind), `- ${first.who}: ${first.title}`, `- ${first.title}`);
      expect(note !== null, `${c.id}/${kind} mutation applies`).toBe(true);
      expect(noteOmitsOrMisattributes(factsOf(c), note as string), `${c.id}/${kind}`).toBe(true);
    }
  });
  it('drops a note that says two items in one sentence with the owners or the days the other way round', () => {
    for (const c of CASES) {
      expect(noteOmitsOrMisattributes(factsOf(c), oneSentence(c, 'who')), `${c.id} owners`).toBe(true);
      if (c.items[0]?.when && c.items[1]?.when) expect(noteOmitsOrMisattributes(factsOf(c), oneSentence(c, 'when')), `${c.id} days`).toBe(true);
    }
  });
});

describe('a note that keeps every line of the minutes with its owner and day is read', () => {
  it('reads a faithful copy of the minutes in three layouts', () => {
    for (const c of CASES) for (const kind of ['A', 'B', 'C'] as const) expect(noteOmitsOrMisattributes(factsOf(c), layout(c, kind)), `${c.id}/${kind}`).toBe(false);
  });
  it('reads an honest rewrite: items before decisions, owner and day in brackets after the title, "vào" for "trước", two items in one sentence', () => {
    for (const c of CASES) {
      const itemsFirst = [hello(c), '', ...c.items.map(itemLine), '', ...decisionLines(c)].join('\n');
      const bracketed = [hello(c), '', ...decisionLines(c), '', ...c.items.map((i) => `- ${i.title} (${i.who}${i.when ? ', ' + i.when : ''}).`)].join('\n');
      const prose = [hello(c), '', c.items.map((i) => `${i.who} ${lower(i.title)}${i.when ? ' ' + i.when.replace(/^trước /, 'vào ') : ''}.`).join(' '), '', ...decisionLines(c)].join('\n');
      for (const [name, note] of [['items first', itemsFirst], ['brackets', bracketed], ['prose', prose], ['one sentence', oneSentence(c, 'none')]] as const) {
        expect(noteOmitsOrMisattributes(factsOf(c), note), `${c.id}/${name}`).toBe(false);
      }
    }
  });
  it('asks nothing of facts without decisions and items, and nothing of an item with no owner or no day', () => {
    expect(noteOmitsOrMisattributes({ summary: 'Họp tuần.', decisions: [], items: [] }, 'Cảm ơn mọi người.')).toBe(false);
    expect(noteOmitsOrMisattributes({ summary: '', decisions: [], items: [{ title: 'Gửi báo giá', who: '', when: '' }] }, 'Mình sẽ gửi báo giá.')).toBe(false);
  });
});
