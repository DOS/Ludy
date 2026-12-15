// SPDX-License-Identifier: AGPL-3.0-only
// The whole-sequence phase of the shared fact guard and the sequence the customer voice and the project status send (#9150, gaps G1 to G5 of the audit of #9113): the facts that are left are read as the one list the
// model is sent, in its sent form, so a number or an address cut over any number of facts, or only whole once an inner pair is taken out for the fifth time, or cut across two meetings, is held back.
import { describe, expect, it } from 'vitest';
import { holdsContactDetail } from '../src/contact-detail.ts';
import { factFlat, factsHeldBack, leaveOutCutEdge, sentInRounds } from '../src/meeting-fact-guard.ts';
import { customerVoiceLines, type CustomerVoiceMeeting } from '../src/meeting-customer-voice.ts';
import { projectStatusLines, type ProjectStatusMeeting } from '../src/meeting-project-status.ts';

const ids = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const bare = (text: string): boolean => /\b[a-z0-9-]+\.(?:vn|com)\b|\bbit\.ly\//iu.test(text);

describe('factsHeldBack: nested layers (G1) and a number over four facts or more (G2)', () => {
  it('holds the outermost pair of four nested layers, which the four passes released', () => {
    const nested = ['Gọi 0951', 'Gọi 0941', 'Gọi 0931', 'Gọi 0921', 'lan@', 'example.com', '234 562 nhé', '234 563 nhé', '234 564 nhé', '234 565 nhé'];
    expect(factsHeldBack(nested)).toEqual(nested.map(() => true));
  });

  it('holds a number or an address cut over any number of facts', () => {
    expect(factsHeldBack(['Gọi', '09', '01', '23', '45', '67', '89']).slice(1)).toEqual([true, true, true, true, true, true]);
    const address = ['Gửi', 'cho', 'lan', '@', 'cong', 'ty', '.', 'vn'];
    const held = factsHeldBack(address, { holdsLink: bare });
    expect(held.slice(2)).toEqual([true, true, true, true, true, true]);
    expect(held[0]).toBe(false);
  });

  it('holds the facts of a long run, and leaves the facts around it', () => {
    const digits = Array.from({ length: 12 }, (_, i) => String(i % 10));
    const held = factsHeldBack(['Khách chê giá', ...digits, 'Giao thứ Sáu']);
    expect(held[0]).toBe(false);
    expect(held[held.length - 1]).toBe(false);
    expect(held.slice(1, 11).every(Boolean)).toBe(true);
  });

  it('fails closed when nesting is deeper than the rounds it takes: every fact that is left is held', () => {
    const layers = 9;
    const nested = [...Array.from({ length: layers }, (_, l) => `Gọi 09${l}1`), 'lan@', 'example.com', ...Array.from({ length: layers }, (_, l) => `234 56${layers - 1 - l} nhé`)];
    expect(factsHeldBack(nested).every(Boolean)).toBe(true);
  });
});

describe('factsHeldBack: the sequence phase only adds', () => {
  it('leaves ordinary lists alone, and keeps what the pair and triple rules held', () => {
    expect(factsHeldBack(['Khách chê giá', 'Chốt 20 bộ', 'Giao trước ngày 15 tháng 12', 'Báo giá 120.000.000 đồng'])).toEqual([false, false, false, false]);
    expect(factsHeldBack(['Liên hệ chị Lan 0901 234', '567 nhé', 'Họp thứ Hai'])).toEqual([true, true, false]);
    expect(factsHeldBack(['Xem congty.', 'vn/gia', 'Khách chê giá'], { holdsLink: bare })).toEqual([true, true, false]);
  });

  it('leaves what is sent with no contact detail in it, whatever the list (a seeded corpus of cut and joined pieces)', () => {
    let seed = 7;
    const next = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const pieces = ['0901 ', '234', '567', '09', '01', '23', '45', '67', 'lan@', '@', 'congty', '.vn', 'congty.', 'vn/lienhe', ' ', 'xem ', 'khách hài lòng', 'Gọi ', 'SĐT: ', '30 ', '34567', '. ', 'abc', 'https://', '912/', '345', '-', 'Khách chê giá', '15.000.000 đ'];
    for (let round = 0; round < 400; round += 1) {
      const list = Array.from({ length: 3 + Math.floor(next() * 8) }, () => Array.from({ length: 1 + Math.floor(next() * 3) }, () => pieces[Math.floor(next() * pieces.length)] as string).join(''));
      const held = factsHeldBack(list);
      const sent = list.filter((_, i) => !held[i]).map((text) => factFlat(text).normalize('NFKC')).filter((text) => text !== '');
      if (sent.length >= 2) {
        expect(holdsContactDetail(sent.join(' ')), JSON.stringify(list)).toBe(false);
        expect(holdsContactDetail(sent.join('')), JSON.stringify(list)).toBe(false);
      }
    }
  });
});

describe('factsHeldBack: the work is bounded', () => {
  const filler = (count: number, size = 280): string[] => Array.from({ length: count }, (_, i) => `Việc số ${i} ${'a'.repeat(size)}`);

  it('takes a list the size of a share check (202 facts) with a split number in it in a moment', () => {
    const list = filler(202);
    list[100] = 'Gọi 09';
    list.splice(101, 0, '01', '23', '45', '67', '89');
    const started = Date.now();
    const held = factsHeldBack(list);
    expect(Date.now() - started).toBeLessThan(4000);
    expect(held.slice(100, 106)).toEqual([true, true, true, true, true, true]);
    expect(held.filter(Boolean)).toHaveLength(6);
  });

  it('takes many split numbers, and a list with nothing in it, in a moment, and holds the facts of the numbers and no other', () => {
    const many = filler(1500, 180);
    for (let i = 0; i < 1500; i += 20) many.splice(i, 6, 'Gọi 09', '01', '23', '45', '67', '89');
    const started = Date.now();
    const held = factsHeldBack(many);
    expect(Date.now() - started).toBeLessThan(15000);
    for (let i = 0; i < 1500; i += 20) expect(held.slice(i, i + 6).every(Boolean)).toBe(true);
    expect(held.filter(Boolean)).toHaveLength(75 * 6);
    const none = Date.now();
    expect(factsHeldBack(filler(1500, 180)).some(Boolean)).toBe(false);
    expect(Date.now() - none).toBeLessThan(15000);
  });

  it('keeps the clean facts of a long list with a few numbers split over four facts or more (the work bound is not spent on the clean ones)', () => {
    const list = filler(406, 180);
    const at = [20, 90, 160, 230, 300];
    for (const start of at) list.splice(start, 6, 'Gọi 09', '01', '23', '45', '67', '89');
    const held = factsHeldBack(list);
    expect(held.filter(Boolean)).toHaveLength(at.length * 6);
    for (const start of at) expect(held.slice(start, start + 6).every(Boolean)).toBe(true);
    expect(held[0]).toBe(false);
    expect(held[list.length - 1]).toBe(false);
  });

  it('does not read a list of ordinary sentences at all: nothing there can join', () => {
    const sentences = Array.from({ length: 400 }, (_, i) => `Khách ${i} chê giá và cần giao nhanh hơn ${'x'.repeat(200)}`);
    const started = Date.now();
    expect(factsHeldBack(sentences).some(Boolean)).toBe(false);
    expect(Date.now() - started).toBeLessThan(4000);
  });
});

describe('sentInRounds: the facts of several meetings as one sequence (G5)', () => {
  it('holds a number cut across two meetings, which each meeting read alone does not see', () => {
    const lists = [[{ text: 'Khách gọi 0901' }], [{ text: '234 567 nhé' }]];
    expect(lists.map((list) => factsHeldBack(list.map((fact) => fact.text)))).toEqual([[false], [false]]);
    expect(sentInRounds(lists, 60, 12)).toEqual([]);
  });

  it('takes the facts in rounds, and takes up the next fact when one is held back', () => {
    const lists = [[{ text: 'a1 chê giá' }, { text: 'a2 cần giao' }, { text: 'a3 hỏi bảo hành' }], [{ text: 'b1 muốn thêm bộ' }, { text: 'b2 đợi thứ Sáu' }]];
    expect(sentInRounds(lists, 4, 12).map(({ list, entry }) => `${list}:${entry.text}`)).toEqual(['0:a1 chê giá', '1:b1 muốn thêm bộ', '0:a2 cần giao', '1:b2 đợi thứ Sáu']);
    // The second fact of the first list and the second of the second list sit side by side in the sent order and make a number: both go, and the third fact of the first list takes the place of the second.
    const held = [[{ text: 'chê giá' }, { text: 'gọi 0901' }, { text: 'hỏi bảo hành' }], [{ text: 'muốn thêm bộ' }, { text: '234 567 nhé' }]];
    expect(sentInRounds(held, 4, 12).map(({ entry }) => entry.text)).toEqual(['chê giá', 'muốn thêm bộ', 'hỏi bảo hành']);
  });
});

describe('customerVoiceLines and projectStatusLines: the lines are the sequence that is sent', () => {
  const voice = (n: number, texts: string[]): CustomerVoiceMeeting => ({ meetingId: ids(n), title: `Họp khách ${n}`, startedAt: `2026-12-${String(10 + n).padStart(2, '0')}T02:00:00.000Z`, facts: texts, hits: [] });
  const status = (n: number, texts: string[]): ProjectStatusMeeting => ({
    meetingId: ids(n),
    title: `Họp dự án ${n}`,
    startedAt: `2026-12-${String(10 - n).padStart(2, '0')}T03:00:00.000Z`,
    facts: texts.map((text) => ({ kind: 'summary' as const, text })),
    open: [],
    openMore: 0,
  });

  it('gives no line of a number cut across two meetings', () => {
    const a = ['Khách chê giá', 'Khách gọi 0901'];
    const b = ['Khách cần giao nhanh', '234 567 nhé'];
    const lines = customerVoiceLines({ meetings: [voice(1, a), voice(2, b)], cut: false, empty: false }).map((line) => line.text);
    expect(lines.join('|')).not.toContain('0901');
    expect(lines.join('|')).not.toContain('234 567');
    const project = projectStatusLines({ projectId: ids(99), meetings: [status(1, a), status(2, b)], cut: false, empty: false }).map((line) => line.text);
    expect(project.join('|')).not.toContain('0901');
    expect(project.join('|')).not.toContain('234 567');
  });

  it('numbers the lines that are left from 1 and keeps their meeting and day', () => {
    const lines = customerVoiceLines({ meetings: [voice(1, ['Khách chê giá', 'Khách gọi 0901']), voice(2, ['234 567 nhé', 'Khách cần giao nhanh'])], cut: false, empty: false });
    expect(lines.map((line) => line.n)).toEqual(lines.map((_, i) => i + 1));
    expect(lines.every((line) => line.meetingId === ids(1) || line.meetingId === ids(2))).toBe(true);
    expect(lines.map((line) => line.meeting)).toEqual(lines.map((line) => (line.meetingId === ids(1) ? 1 : 2)));
  });
});

describe('a meeting whose list a cap cut: the end is left out after the guard has read what was kept (#9150)', () => {
  const ordinary = (count: number): string[] => Array.from({ length: count }, (_, i) => `Khách ${i + 1} chê giá và cần giao nhanh`);
  const pieces = ['Liên hệ chị Lan 0901 2', '3', '4'];

  it('leaves out the last two facts and the facts before them that end in a digit or an at sign', () => {
    expect(leaveOutCutEdge(['alpha', 'beta', 'gamma', 'delta'], (text) => text)).toEqual(['alpha', 'beta']);
    expect(leaveOutCutEdge(['Khách chê giá', 'Gọi 0901 2', '3', '4'], (text) => text)).toEqual(['Khách chê giá']);
    expect(leaveOutCutEdge(['Khách chê giá', 'Gửi cho lan@', 'x', 'y'], (text) => text)).toEqual(['Khách chê giá']);
    expect(leaveOutCutEdge(['ok'], (text) => text)).toEqual([]);
  });

  it('customer voice: a number cut by the cap over its last facts sends none of its pieces', () => {
    const meetingOf = (cut: boolean): CustomerVoiceMeeting => ({ meetingId: ids(1), title: 'Họp khách 1', startedAt: '2026-12-11T02:00:00.000Z', facts: [...ordinary(9), ...pieces], hits: [], ...(cut ? { cut: true } : {}) });
    const cutLines = customerVoiceLines({ meetings: [meetingOf(true)], cut: true, empty: false }).map((line) => line.text);
    expect(cutLines.join('|')).not.toContain('0901');
    expect(cutLines.length).toBeLessThanOrEqual(9);
    // Pieces the guard holds nothing for (six digits in all): the cut takes the last two and the one that ends in a digit before them.
    const quiet: CustomerVoiceMeeting = { ...meetingOf(true), facts: [...ordinary(9), 'Khách gọi 09', '01', '23'] };
    const quietLines = customerVoiceLines({ meetings: [quiet], cut: true, empty: false }).map((line) => line.text);
    expect(quietLines).toHaveLength(9);
    expect(quietLines.join('|')).not.toContain('09');
    // A meeting that was not cut keeps what the guard does not hold.
    expect(customerVoiceLines({ meetings: [{ ...quiet, cut: false }], cut: false, empty: false })).toHaveLength(12);
  });

  it('project status: the same', () => {
    const meetingOf = (cut: boolean): ProjectStatusMeeting => ({
      meetingId: ids(1),
      title: 'Họp dự án 1',
      startedAt: '2026-12-09T03:00:00.000Z',
      facts: [...ordinary(9), ...pieces].map((text) => ({ kind: 'summary' as const, text })),
      open: [],
      openMore: 0,
      ...(cut ? { cut: true } : {}),
    });
    const cutLines = projectStatusLines({ projectId: ids(99), meetings: [meetingOf(true)], cut: true, empty: false }).map((line) => line.text);
    expect(cutLines.join('|')).not.toContain('0901');
    expect(cutLines.length).toBeLessThanOrEqual(9);
    const quiet: ProjectStatusMeeting = { ...meetingOf(true), facts: [...ordinary(9), 'Khách gọi 09', '01', '23'].map((text) => ({ kind: 'summary' as const, text })) };
    const quietLines = projectStatusLines({ projectId: ids(99), meetings: [quiet], cut: true, empty: false }).map((line) => line.text);
    expect(quietLines).toHaveLength(9);
    expect(quietLines.join('|')).not.toContain('09');
    expect(projectStatusLines({ projectId: ids(99), meetings: [{ ...quiet, cut: false }], cut: false, empty: false })).toHaveLength(12);
  });
});
