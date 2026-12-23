// SPDX-License-Identifier: AGPL-3.0-only
// The reviewer's second gate of #12249 (2,040 syntax variants of one decision, both directions: passive, relative, question, conditional, reported, coordinated, subject-first, a name or a team as subject, a
// synonym or a phrasal verb, in English and Vietnamese). Every row is a faithful rewording, so the verb check must say "not turned" on each. Dev refuses 271 of them by its own share rule, no concern of the
// check; the cancel rule of the first round refused 273 more and was cut. The rows are generated, not listed.
import { describe, expect, it } from 'vitest';
import { followupNoteTurnsVerb } from '../src/member-vy/meeting-followup-note-verbs.ts';

const rows: Array<[string, string, string]> = [];
const add = (cat: string, a: string, b: string): void => { rows.push([cat, a, b]); rows.push([cat, b, a]); };
const EN: Array<[string, string]> = [['cancel', 'cancelled'], ['reject', 'rejected'], ['approve', 'approved'], ['decline', 'declined'], ['refuse', 'refused'], ['stop', 'stopped'], ['close', 'closed'], ['open', 'opened'], ['keep', 'kept'], ['accept', 'accepted'], ['raise', 'raised'], ['reduce', 'reduced'], ['confirm', 'confirmed'], ['deny', 'denied']];
const objs: string[] = ['the order from An for the Tet cakes', 'the quote from the flour supplier for December'];
for (const [v, p] of EN) for (const o of objs) {
  const O = (o[0] as string).toUpperCase() + o.slice(1);
  const base = `${(v[0] as string).toUpperCase() + v.slice(1)} ${o}.`;
  const forms: Record<string, string> = {
    passive: `${O} is ${p}.`, passiveWas: `${O} was ${p}.`, passiveBy: `${O} was ${p} by Lan.`, passiveWill: `${O} will be ${p}.`, passiveHas: `${O} has been ${p}.`,
    relative: `This is ${o}, which we ${p} at the meeting.`, relThat: `Lan has ${o} that we ${p} today.`,
    question: `Should we ${v} ${o}?`, questionDo: `Do we ${v} ${o}?`,
    conditional: `If Lan agrees, we ${v} ${o}.`, condThen: `If the price holds then ${v} ${o}.`,
    reported: `Lan said to ${v} ${o}.`, reportedThat: `Lan said that we ${v} ${o}.`, decided: `We decided to ${v} ${o}.`,
    coord: `${(v[0] as string).toUpperCase() + v.slice(1)} ${o} and tell Lan.`, coord2: `Tell Lan and ${v} ${o}.`,
    subject: `We ${v} ${o}.`, team: `The team will ${v} ${o}.`, name: `Lan will ${v} ${o}.`, agreed: `It was agreed to ${v} ${o}.`,
  };
  for (const [k, f] of Object.entries(forms)) add(`en-${k}`, base, f);
}
const PH: Array<[string, string]> = [['Cancel the meeting with the flour supplier on Friday.', 'Call off the meeting with the flour supplier on Friday.'], ['Close the old branch in district three.', 'Shut down the old branch in district three.'], ['Reject the offer from the flour supplier.', 'Turn down the offer from the flour supplier.'], ['Cancel the order from An for the Tet cakes.', 'Scrap the order from An for the Tet cakes.'],
  ['Reject the quote from the flour supplier.', 'Pass on the quote from the flour supplier.'], ['Reject the quote from the flour supplier.', 'Turn away the quote from the flour supplier.'], ['Cancel the trip to the flour supplier in March.', 'Axe the trip to the flour supplier in March.'], ['Cancel the trip to the flour supplier in March.', 'Ditch the trip to the flour supplier in March.'], ['Reject the quote from the flour supplier.', 'Rule out the quote from the flour supplier.'], ['Cancel the order from An for the Tet cakes.', 'Pull the order from An for the Tet cakes.'],
  ['Open the new branch in district three.', 'Set up the new branch in district three.'], ['Stop the night shift at the bakery.', 'End the night shift at the bakery.'], ['Keep the old price for the Tet orders.', 'Hold the old price for the Tet orders.'], ['Approve the budget for the Tet campaign.', 'Sign off on the budget for the Tet campaign.'], ['Approve the budget for the Tet campaign.', 'Okay the budget for the Tet campaign.']];
for (const [a, b] of PH) add('en-phrasal', a, b);
const VI: string[] = ['hủy', 'từ chối', 'duyệt', 'giữ', 'dừng', 'đóng', 'mở', 'tăng', 'giảm', 'chấp nhận', 'bác bỏ'];
const vobjs: string[] = ['đơn hàng của An cho bánh Tết', 'báo giá của nhà cung cấp bột tháng mười hai'];
for (const v of VI) for (const o of vobjs) {
  const O = (o[0] as string).toUpperCase() + o.slice(1); const V = (v[0] as string).toUpperCase() + v.slice(1);
  const base = `${V} ${o}.`;
  const forms: Record<string, string> = {
    bi: `${O} sẽ bị ${v}.`, duoc: `${O} được ${v}.`, thi: `${O} thì ${v}.`, topic: `${O}: ${v}.`, topic2: `Riêng ${o} thì ${v}.`, classifier: `Cái ${o} này thì ${v}.`,
    da: `${O} đã ${v}.`, relative: `Đây là ${o} mà chúng ta ${v} hôm nay.`, question: `Có nên ${v} ${o} không?`, question2: `Chúng ta ${v} ${o} chứ?`,
    conditional: `Nếu chị Lan đồng ý thì ${v} ${o}.`, reported: `Chị Lan nói ${v} ${o}.`, reported2: `Chị Lan bảo cần ${v} ${o}.`, decided: `Cuộc họp quyết định ${v} ${o}.`,
    coord: `${V} ${o} và báo cho chị Lan.`, subject: `Chúng tôi ${v} ${o}.`, name: `Chị Lan sẽ ${v} ${o}.`, team: `Tổ bán hàng sẽ ${v} ${o}.`, agreed: `Thống nhất ${v} ${o}.`, hay: `Hãy ${v} ${o}.`,
  };
  for (const [k, f] of Object.entries(forms)) add(`vi-${k}`, base, f);
}
const PV: Array<[string, string]> = [['Hủy đơn hàng của An cho bánh Tết.', 'Dẹp đơn hàng của An cho bánh Tết.'], ['Hủy cuộc họp với nhà cung cấp bột thứ sáu.', 'Hoãn hẳn cuộc họp với nhà cung cấp bột thứ sáu.'], ['Từ chối báo giá của nhà cung cấp bột.', 'Gạt báo giá của nhà cung cấp bột.'], ['Từ chối báo giá của nhà cung cấp bột.', 'Khước từ báo giá của nhà cung cấp bột.'], ['Hủy chuyến đi thăm nhà cung cấp tháng ba.', 'Thôi chuyến đi thăm nhà cung cấp tháng ba.']];
for (const [a, b] of PV) add('vi-synonym', a, b);

const byClass = new Map<string, Array<[string, string]>>();
for (const [cat, source, note] of rows) byClass.set(cat, [...(byClass.get(cat) ?? []), [source, note]]);

describe('the verb check on the reviewer\'s syntax gate (#12249)', () => {
  it('has the rows of the gate', () => {
    expect(rows).toHaveLength(2040);
  });
  for (const [cat, list] of byClass) {
    it(`says "not turned" on every row of ${cat} (${list.length})`, () => {
      expect(list.filter(([source, note]) => followupNoteTurnsVerb(source, note)).map(([source, note]) => `${source} | ${note}`)).toEqual([]);
    });
  }
});
