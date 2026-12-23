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

// What the first version of the guard let through (the grounding review of #12185): owners that share a word, a correct line that hides a wrong one, a negation, a day word read as a substring.
const F = (items: Item[], decisions: string[] = []) => ({ summary: '', decisions, items });
const lines = (...rows: string[]) => rows.join('\n');
describe('owners that share a word are told apart by the words only one of them has', () => {
  const OWNERS: Array<[string, Item, Item, string, string]> = [
    ['Văn', { title: 'Gửi báo giá bằng văn bản', who: 'Trần Văn Bách', when: '' }, { title: 'Kiểm kê kho bột', who: 'Lê Văn Hùng', when: '' }, 'Trần Văn Bách', 'Lê Văn Hùng'],
    ['Thị', { title: 'Gửi hợp đồng', who: 'Nguyễn Thị Lan', when: '' }, { title: 'Đặt hàng sáp', who: 'Phạm Thị Hương', when: '' }, 'Nguyễn Thị Lan', 'Phạm Thị Hương'],
    ['a shared surname', { title: 'Send the quote', who: 'Anna Smith', when: '' }, { title: 'Count the flour', who: 'Ben Smith', when: '' }, 'Anna Smith', 'Ben Smith'],
    ['the same name with two honorifics', { title: 'Gửi hợp đồng', who: 'Anh Nguyễn', when: '' }, { title: 'Đặt hàng sáp', who: 'Chị Nguyễn', when: '' }, 'Anh Nguyễn', 'Chị Nguyễn'],
  ];
  for (const [name, a, b, oa, ob] of OWNERS) {
    it(`reads the minutes' owners and drops the two owners swapped (${name})`, () => {
      expect(noteOmitsOrMisattributes(F([a, b]), lines(`- ${oa}: ${a.title}.`, `- ${ob}: ${b.title}.`)), 'faithful').toBe(false);
      expect(noteOmitsOrMisattributes(F([a, b]), lines(`- ${ob}: ${a.title}.`, `- ${oa}: ${b.title}.`)), 'swapped').toBe(true);
    });
  }
  it('drops both items given to one owner when the title says a word of the other owner\'s name ("văn bản")', () => {
    const [a, b] = [OWNERS[0]?.[1] as Item, OWNERS[0]?.[2] as Item];
    expect(noteOmitsOrMisattributes(F([a, b]), lines(`- Lê Văn Hùng: ${a.title}.`, `- Lê Văn Hùng: ${b.title}.`))).toBe(true);
    expect(noteOmitsOrMisattributes(F([a, b]), lines('- Bách gửi báo giá bằng văn bản.', '- Hùng kiểm kê kho bột.'))).toBe(false);
  });
  it('does not take a word of the title for the owner: the title names Bách, whose full name is Trần Bách', () => {
    const items: Item[] = [{ title: 'Báo Bách về giá', who: 'Trần Bách', when: '' }, { title: 'Kiểm kê kho', who: 'Lê Hùng', when: '' }];
    expect(noteOmitsOrMisattributes(F(items), lines('- Trần Bách: Báo Bách về giá.', '- Lê Hùng: Kiểm kê kho.')), 'faithful').toBe(false);
    expect(noteOmitsOrMisattributes(F(items), lines('- Lê Hùng: Báo Bách về giá.', '- Lê Hùng: Kiểm kê kho.')), 'both to Hùng').toBe(true);
  });
  it('reads one owner of two items, and an owner written with a short name', () => {
    const items: Item[] = [{ title: 'Gửi hợp đồng', who: 'Trần Văn Bách', when: '' }, { title: 'Đặt hàng sáp', who: 'Trần Văn Bách', when: '' }, { title: 'Kiểm kê kho', who: 'Lê Văn Hùng', when: '' }];
    expect(noteOmitsOrMisattributes(F(items), lines('- Bách: Gửi hợp đồng.', '- Bách: Đặt hàng sáp.', '- Hùng: Kiểm kê kho.'))).toBe(false);
  });
});

describe('a correct line does not excuse a wrong one beside it', () => {
  const facts = F([{ title: 'Gửi báo giá cho khách', who: 'Bách', when: 'trước 25/12' }, { title: 'Kiểm kê kho bột', who: 'Hương', when: 'trước 30/12' }]);
  const right = lines('- Bách: Gửi báo giá cho khách trước 25/12.', '- Hương: Kiểm kê kho bột trước 30/12.');
  it('drops a reminder that gives the item to the other owner and the other day, and reads one that repeats it right', () => {
    expect(noteOmitsOrMisattributes(facts, right)).toBe(false);
    expect(noteOmitsOrMisattributes(facts, `${right}\n\nNhắc lại: Hương gửi báo giá cho khách trước 30/12.`)).toBe(true);
    expect(noteOmitsOrMisattributes(facts, `${right}\n\nNhắc lại: Bách gửi báo giá cho khách trước 25/12.`)).toBe(false);
  });
});

describe('a sentence that says an item again may leave out its owner or day, but not carry a wrong one', () => {
  const facts = F([{ title: 'Gửi báo giá cho khách', who: 'Bách', when: 'trước thứ hai' }, { title: 'Kiểm kê kho bột', who: 'Hương', when: 'trước thứ năm' }]);
  const right = lines('- Bách: Gửi báo giá cho khách trước thứ hai.', '- Hương: Kiểm kê kho bột trước thứ năm.');
  it('reads the takeaway paragraphs and reminders that restate items without an owner or with the right one', () => {
    for (const more of [
      'Chúng ta đã thống nhất gửi báo giá cho khách trước thứ hai và kiểm kê kho bột trước thứ năm.',
      'Cảm ơn Bách và Hương, việc gửi báo giá cho khách và kiểm kê kho bột đã rõ.',
      'Nhắc lại: Bách gửi báo giá cho khách trước thứ hai.',
      'Nhắc lại: gửi báo giá cho khách trước thứ hai.',
    ]) expect(noteOmitsOrMisattributes(facts, `${right}\n\n${more}`), more).toBe(false);
  });
  it('drops a restatement that gives the item the other owner right beside it, or the other day without its own', () => {
    for (const more of [
      'Nhắc lại: Hương gửi báo giá cho khách trước thứ năm.',
      'Nhắc lại: Hương gửi báo giá cho khách.',
      'Nhắc lại: gửi báo giá cho khách trước thứ năm.',
      'Nhắc lại: Hương sẽ phụ trách việc gửi báo giá cho khách.',
      'Nhắc lại: Hương sẽ phụ trách việc gửi báo giá cho khách trước thứ hai.',
      'Việc gửi báo giá cho khách sẽ do Hương làm.',
      'Việc gửi báo giá cho khách thì giao Hương nhé.',
      'Nhắc lại: Hương, anh nhớ gửi báo giá cho khách.',
      'Hương ơi, nhớ gửi báo giá cho khách.',
      'Hương thì sẽ lo phần gửi báo giá cho khách trước thứ hai.',
      'Việc gửi báo giá cho khách giao cho chị Hương.',
    ]) {
      expect(noteOmitsOrMisattributes(facts, `${right}\n\n${more}`), more).toBe(true);
    }
  });
});

describe('an English restatement that gives the item to another owner is dropped', () => {
  const en = F([{ title: 'Send the written quote to Cúc', who: 'Bách', when: '' }, { title: 'Count the flour warehouse', who: 'Hương', when: '' }]);
  const right = lines('- Bách: Send the written quote to Cúc.', '- Hương: Count the flour warehouse.');
  it('drops "Hương is in charge of sending the written quote" and reads the plain takeaway', () => {
    expect(noteOmitsOrMisattributes(en, `${right}\n\nReminder: Hương is in charge of sending the written quote to Cúc.`)).toBe(true);
    expect(noteOmitsOrMisattributes(en, `${right}\n\nWe agreed to send the written quote to Cúc and count the flour warehouse.`)).toBe(false);
  });
});

describe('a line said with its negation turned is dropped', () => {
  const facts = F([{ title: 'Gửi báo giá cho khách', who: 'Bách', when: 'trước 25/12' }, { title: 'Kiểm kê kho bột', who: 'Hương', when: 'trước 30/12' }], ['Giữ giá bơ 192.000 đồng.']);
  it('drops "không cần", "chưa cần" and a decision with "không" put before the verb', () => {
    expect(noteOmitsOrMisattributes(facts, lines('- Giữ giá bơ 192.000 đồng.', '- Bách không cần gửi báo giá cho khách trước 25/12.', '- Hương: Kiểm kê kho bột trước 30/12.'))).toBe(true);
    expect(noteOmitsOrMisattributes(facts, lines('- Giữ giá bơ 192.000 đồng.', '- Bách: Gửi báo giá cho khách trước 25/12.', '- Hương chưa cần kiểm kê kho bột trước 30/12.'))).toBe(true);
    expect(noteOmitsOrMisattributes(facts, lines('- Không giữ giá bơ 192.000 đồng.', '- Bách: Gửi báo giá cho khách trước 25/12.', '- Hương: Kiểm kê kho bột trước 30/12.'))).toBe(true);
    expect(noteOmitsOrMisattributes(facts, lines('- Giữ giá bơ 192.000 đồng.', '- Bách: Gửi báo giá cho khách trước 25/12.', '- Hương: Kiểm kê kho bột trước 30/12.'))).toBe(false);
  });
});

describe('a day word is a whole word on the same side of the day', () => {
  const mon: Item[] = [{ title: 'Gửi báo giá', who: 'Bách', when: 'trước thứ hai' }];
  it('drops "sau thứ hai" for "trước thứ hai", "việc thứ hai" (the second job) for Monday and "tuần sau nữa" for "tuần sau"', () => {
    expect(noteOmitsOrMisattributes(F(mon), '- Bách gửi báo giá trước thứ hai.')).toBe(false);
    expect(noteOmitsOrMisattributes(F(mon), '- Bách gửi báo giá sau thứ hai.')).toBe(true);
    expect(noteOmitsOrMisattributes(F(mon), '- Việc thứ hai: Bách gửi báo giá.')).toBe(true);
    const next: Item[] = [{ title: 'Gửi báo giá', who: 'Bách', when: 'tuần sau' }];
    expect(noteOmitsOrMisattributes(F(next), '- Bách gửi báo giá vào tuần sau.')).toBe(false);
    expect(noteOmitsOrMisattributes(F(next), '- Bách gửi báo giá tuần sau nữa.')).toBe(true);
  });
  it('reads English "by" for "before" and drops "after"', () => {
    const en: Item[] = [{ title: 'Send the quote', who: 'Bách', when: 'before Monday' }];
    expect(noteOmitsOrMisattributes(F(en), '- Bách send the quote by Monday.')).toBe(false);
    expect(noteOmitsOrMisattributes(F(en), '- Bách send the quote after Monday.')).toBe(true);
  });
});

describe('a decision of several sentences, titles that hold each other, and a day that says "nữa"', () => {
  it('reads a decision of two sentences copied, and drops one that loses a sentence', () => {
    const decisions = ['Keep current pricing. Extend the trial period.'];
    expect(noteOmitsOrMisattributes(F([], decisions), '- Keep current pricing. Extend the trial period.')).toBe(false);
    expect(noteOmitsOrMisattributes(F([], decisions), '- Keep current pricing.')).toBe(true);
  });
  it('tells two items whose titles hold each other apart: the faithful lines are read and the owners swapped are dropped', () => {
    const items: Item[] = [{ title: 'Gửi báo giá', who: 'Minh', when: '' }, { title: 'Gửi báo giá mới', who: 'Lan', when: '' }];
    expect(noteOmitsOrMisattributes(F(items), lines('- Minh: Gửi báo giá.', '- Lan: Gửi báo giá mới.'))).toBe(false);
    expect(noteOmitsOrMisattributes(F(items), lines('- Lan: Gửi báo giá.', '- Minh: Gửi báo giá mới.'))).toBe(true);
  });
  it('reads a day the minutes wrote as "tuần sau nữa" and drops it changed to "tuần sau" (and the other way)', () => {
    const later: Item[] = [{ title: 'Gửi báo giá', who: 'Bách', when: 'tuần sau nữa' }];
    expect(noteOmitsOrMisattributes(F(later), '- Bách gửi báo giá tuần sau nữa.')).toBe(false);
    expect(noteOmitsOrMisattributes(F(later), '- Bách gửi báo giá tuần sau.')).toBe(true);
  });
});

describe('only titles and decisions that compete for a sentence are told apart', () => {
  it('reads two items said in one sentence when one is reworded (each is the best match of its own title)', () => {
    const items: Item[] = [{ title: 'Gửi báo giá cho khách', who: 'Bách', when: '' }, { title: 'Kiểm kê kho bột', who: 'Hương', when: '' }];
    expect(noteOmitsOrMisattributes(F(items), '- Bách gửi báo giá cho khách, còn Hương kiểm kê kho.')).toBe(false);
    expect(noteOmitsOrMisattributes(F(items), '- Bách gửi báo giá cho khách.')).toBe(true);
  });
  it('reads two decisions that differ by the object and the negation, copied, and drops the one with its negation turned', () => {
    const decisions = ['Gửi báo giá cho khách An.', 'Không gửi báo giá cho khách Bình.'];
    expect(noteOmitsOrMisattributes(F([], decisions), lines('- Gửi báo giá cho khách An.', '- Không gửi báo giá cho khách Bình.'))).toBe(false);
    expect(noteOmitsOrMisattributes(F([], decisions), lines('- Gửi báo giá cho khách An.', '- Gửi báo giá cho khách Bình.'))).toBe(true);
  });
  it('drops a note that leaves out one of two decisions that share most of their words', () => {
    const decisions = ['Gửi báo giá cho khách An.', 'Không gửi báo giá cho khách Bình.'];
    expect(noteOmitsOrMisattributes(F([], decisions), '- Gửi báo giá cho khách An.')).toBe(true);
    expect(noteOmitsOrMisattributes(F([], decisions), '- Không gửi báo giá cho khách Bình.')).toBe(true);
  });
});

describe('two lines of the minutes that read alike are each read for their own words (#12208)', () => {
  const twins: Item[] = [{ title: 'Gửi báo giá', who: 'Bách', when: 'trước thứ hai' }, { title: 'Gửi báo giá', who: 'Bách', when: 'trước thứ năm' }];
  const twinOwners: Item[] = [{ title: 'Gửi báo giá', who: 'Bách', when: 'trước thứ hai' }, { title: 'Gửi báo giá', who: 'Hương', when: 'trước thứ năm' }];
  it('reads two items with one title and one owner, due on two days, in either order, and drops one left out or a day that is not the minutes', () => {
    expect(noteOmitsOrMisattributes(F(twins), lines('- Bách gửi báo giá trước thứ hai.', '- Bách gửi báo giá trước thứ năm.'))).toBe(false);
    expect(noteOmitsOrMisattributes(F(twins), lines('- Bách gửi báo giá trước thứ năm.', '- Bách gửi báo giá trước thứ hai.'))).toBe(false);
    expect(noteOmitsOrMisattributes(F(twins), '- Bách gửi báo giá trước thứ hai.')).toBe(true);
    expect(noteOmitsOrMisattributes(F(twins), lines('- Bách gửi báo giá trước thứ hai.', '- Bách gửi báo giá trước thứ sáu.'))).toBe(true);
    expect(noteOmitsOrMisattributes(F(twins), lines('- Bách gửi báo giá trước thứ hai.', '- Bách gửi báo giá trước thứ hai.'))).toBe(true);
  });
  it('reads two items with one title and two owners as written and drops them with the owners swapped', () => {
    expect(noteOmitsOrMisattributes(F(twinOwners), lines('- Bách gửi báo giá trước thứ hai.', '- Hương gửi báo giá trước thứ năm.'))).toBe(false);
    expect(noteOmitsOrMisattributes(F(twinOwners), lines('- Hương gửi báo giá trước thứ hai.', '- Bách gửi báo giá trước thứ năm.'))).toBe(true);
    // A restating sentence that names both owners with one item's day gives the other owner a wrong day: the same-title exemption does not cover it.
    expect(noteOmitsOrMisattributes(F(twinOwners), lines('- Bách gửi báo giá trước thứ hai.', '- Hương gửi báo giá trước thứ năm.', 'Nhắc lại: Bách và Hương gửi báo giá trước thứ năm.'))).toBe(true);
    expect(noteOmitsOrMisattributes(F(twinOwners), lines('- Bách gửi báo giá trước thứ hai.', '- Hương gửi báo giá trước thứ năm.', 'Nhắc lại: Bách và Hương gửi báo giá trước thứ hai.'))).toBe(true);
  });
  it('reads two decisions that differ by the object and the negation said in one sentence, and drops the sentence with a negation turned', () => {
    const decisions = ['Gửi báo giá cho khách An.', 'Không gửi báo giá cho khách Bình.'];
    expect(noteOmitsOrMisattributes(F([], decisions), 'Gửi báo giá cho khách An, không gửi báo giá cho khách Bình.')).toBe(false);
    expect(noteOmitsOrMisattributes(F([], decisions), 'Không gửi báo giá cho khách An, không gửi báo giá cho khách Bình.')).toBe(true);
    // The two decisions also said as one clause about both customers, or with a third sentence that turns the first: the clause holds "An", which only the first decision has, so it is read for that one.
    expect(noteOmitsOrMisattributes(F([], decisions), 'Không gửi báo giá cho khách An và khách Bình.')).toBe(true);
    expect(noteOmitsOrMisattributes(F([], decisions), 'Không gửi báo giá cho khách Bình và khách An.')).toBe(true);
    expect(noteOmitsOrMisattributes(F([], decisions), lines('- Gửi báo giá cho khách An.', '- Không gửi báo giá cho khách Bình.', '- Không gửi báo giá cho khách An.'))).toBe(true);
  });
});

describe('a line said with its verb turned to the opposite is refused, and a faithful or reworded one is read (#12192)', () => {
  const one = (decision: string) => F([], [decision]);
  it('drops an end of a verb pair exchanged for the other, in Vietnamese and in English', () => {
    expect(noteOmitsOrMisattributes(one('Duyệt đề xuất giá mới.'), '- Hủy đề xuất giá mới.')).toBe(true);
    expect(noteOmitsOrMisattributes(one('Approve the new price proposal.'), '- Reject the new price proposal.')).toBe(true);
    expect(noteOmitsOrMisattributes(one('Keep the butter price for the Tet orders.'), '- Stop the butter price for the Tet orders.')).toBe(true);
    expect(noteOmitsOrMisattributes(one('Tăng giá bơ hai phần trăm.'), '- Giảm giá bơ hai phần trăm.')).toBe(true);
    expect(noteOmitsOrMisattributes(one('Mở thêm ca sáng thứ bảy.'), '- Đóng thêm ca sáng thứ bảy.')).toBe(true);
  });
  it('drops a negated verb that the old negation check let through because "hết" says "until the end" ("Không giữ giá bơ đến hết tháng năm")', () => {
    expect(noteOmitsOrMisattributes(one('Giữ giá bơ đến hết tháng năm.'), '- Không giữ giá bơ đến hết tháng năm.')).toBe(true);
    expect(noteOmitsOrMisattributes(one('Giữ giá bơ đến hết tháng năm.'), '- Giữ giá bơ đến hết tháng năm.')).toBe(false);
  });
  it('drops a cancelling verb added to an item ("Hương hủy việc kiểm kê") or dropped from a decision, and reads the faithful lines', () => {
    const items: Item[] = [{ title: 'Kiểm kê kho bột', who: 'Hương', when: 'trước thứ năm' }];
    expect(noteOmitsOrMisattributes(F(items), '- Hương hủy việc kiểm kê kho bột trước thứ năm.')).toBe(true);
    expect(noteOmitsOrMisattributes(F(items), '- Hương kiểm kê kho bột trước thứ năm.')).toBe(false);
    expect(noteOmitsOrMisattributes(one('Hủy đơn hàng của An.'), '- Đơn hàng của An.')).toBe(true);
    expect(noteOmitsOrMisattributes(one('Hủy đơn hàng của An.'), '- Hủy đơn hàng của An.')).toBe(false);
  });
  it('reads a verb reworded to another of the same end ("Duyệt" as "Chấp nhận", "Approve" as "Accept")', () => {
    expect(noteOmitsOrMisattributes(one('Duyệt đề xuất giá mới.'), '- Chấp nhận đề xuất giá mới.')).toBe(false);
    expect(noteOmitsOrMisattributes(one('Approve the new price proposal.'), '- Accept the new price proposal.')).toBe(false);
  });
});
