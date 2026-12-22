// SPDX-License-Identifier: AGPL-3.0-only
// Hardening of the default client portal draft (#11591): hidden characters, fullwidth forms and made-up dates do not carry an amount or a contact past the filter, only real days are shown,
// a malformed input does not throw, and a cut never lands inside a letter or an emoji.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  MEETING_PORTAL_UPDATE_BODY_MAX,
  MEETING_PORTAL_UPDATE_TITLE_MAX,
  buildDeterministicPortalUpdateDraft,
  zMeetingPortalUpdateAcceptedItem,
  zMeetingPortalUpdateDraftContent,
  zMeetingPortalUpdateMinutes,
  type DeterministicPortalUpdateDraftInput,
} from '../src/meeting-portal-update.ts';

const base: DeterministicPortalUpdateDraftInput = { language: 'vi', meetingTitle: 'Nghiệm thu tuần 1', meetingDate: '2026-10-15', summary: '', decisions: [], items: [] };
const isLeftOut = (line: string): boolean => {
  const draft = buildDeterministicPortalUpdateDraft({ ...base, decisions: [line] });
  expect(draft.bodyMd === '').toBe(draft.leftOut?.lines === 1);
  return draft.bodyMd === '';
};
const asInput = (value: unknown): DeterministicPortalUpdateDraftInput => value as DeterministicPortalUpdateDraftInput;

describe('the contact and amount filter of the client portal draft (#11591)', () => {
  it('uses no property class and no lookbehind in its own patterns, which Hermes refuses', () => {
    const source = readFileSync(new URL('../src/meeting-portal-update.ts', import.meta.url), 'utf8');
    for (const token of ['\\p{', '\\P{', '(?<=', '(?<!']) expect(source).not.toContain(token);
  });

  it.each([
    ['a zero-width space in a phone number', 'Gọi 09\u200B12345678'],
    ['a variation selector before the currency', 'Giá 500\uFE0F USD'],
    ['a supplementary variation selector', 'Giá 500\u{E0101} USD'],
    ['a tag character in a scale word', 'Giá 5 tri\u{E0041}ệu'],
    ['a zero-width space in an address', 'Gửi a\u200B@example.com'],
    ['a soft hyphen in a host', 'Xem bit\u00AD.l\u00ADy/abc'],
    ['a bidi control', 'Giá 5\u202E00 USD'],
    ['a lone surrogate', 'Giá 500 U\uD800SD'],
    ['a control character', 'Giá 500 U\u0001SD'],
    ['a control character that ends the unit', 'Giá 500k\u0001hàng'],
    ['a filler', 'Giá 500 U\u3164SD'],
    ['a fullwidth phone number', 'Gọi ０９１２３４５６７８'],
    ['a fullwidth amount', 'Giá ５００ ＵＳＤ'],
    ['a trade mark sign after the unit', 'Giá 500 USD\u2122'],
    ['keycap digits', 'Giá 5\uFE0F\u20E30\uFE0F\u20E30\uFE0F\u20E3 USD'],
    ['a unit glued to another script', 'Giá 500usd\u5186'],
  ])('leaves out a line with %s', (_name, line) => {
    expect(isLeftOut(line)).toBe(true);
  });

  it.each(['Gọi 09.87.6543', 'Gọi 99-99-9999', 'Gọi 31.02.2026', 'Gọi 09.12.3456', 'Gọi 09.12.20.12.34', 'Gọi 09-12-2012-3456', 'Gọi 2026-13-01', 'Gọi 09.87-65.43', 'Gọi 0912-34.56.78', 'Gọi 31-32.10.2026', 'Gọi (0912) 345 678', 'Gọi (+84) 912 345 678', 'Gọi (028) 38 123 456', 'Gọi 0912\u2013345\u2013678', 'Gọi 0912\u2011345\u2011678', 'Gọi 1900-2026'])('does not read %s as a date', (line) => {
    expect(isLeftOut(line)).toBe(true);
  });

  it.each([
    'Họp ngày 20.10.2026',
    'Họp ngày 20.10.2026.',
    'Họp ngày 29-02-2024',
    'Họp ngày 2026-10-15, 3 màn hình',
    'Ship on 10-15-2026',
    'Nghỉ 15.10-20.10.2026',
    'Nghỉ 15.10.2026-20.10.2026',
    'Họp 1.2.2026 3.4.2026',
    'Chốt 2026-10-15 đồng bộ dữ liệu',
    'Họp ngày 20.10.26, 3 màn hình',
    'Kế hoạch 2025-2026',
    'Kế hoạch 2025\u20132026',
    'Nghỉ 15.10\u201320.10.2026',
    'Họp lần 2 (20.10.2026) 3 phòng',
    'Nghỉ 2026-10-15\u20132026-10-20',
    'Nghỉ 15-10-2026\u201320-10-2026',
    'Theo Thông tư 200 (2014)',
    'Áp dụng ISO 9001 (2015)',
    'Triển khai 20.10-25.10',
    'Nghỉ 30.04-01.05',
    'Làm từ 15-20.10.2026',
    'Họp 14.00-15.30',
    'Ca 8.00-12.00',
    'Sprint 2026-10-20/2026-10-25',
  ])('keeps the date in %s', (line) => {
    expect(isLeftOut(line)).toBe(false);
  });

  it.each(['Giá 1.5-2.5 triệu', 'Giảm 5-10.5%', 'Giá 10-12.5 triệu', 'Giá $1.5-2.5', 'USD 1.5-2.5', 'Giá 10.50-12.50 USD', 'Gói 5/10/20 triệu', 'Giảm 5/10/15%', 'Giá 10-12-15 triệu'])('does not read the price range in %s as days or times', (line) => {
    expect(isLeftOut(line)).toBe(true);
    expect(buildDeterministicPortalUpdateDraft({ ...base, meetingTitle: line }).leftOut).toEqual({ summary: false, title: true, lines: 0 });
  });

  it('keeps the word edges of Vietnamese and English, in both spellings', () => {
    const kept = ['Chốt tỷ lệ hoàn thành', 'Triệu tập họp nhóm', 'Cả 3 đồng ý', 'Chọn 3 kênh', 'Chia 2 trang', 'Xong 2 đợt', 'Sửa file main.component', 'Eurusd 5'];
    const gone = ['Giá 500 VNĐ', 'Giảm 50 phần trăm', 'Phần trăm hoa hồng', 'Giá năm triệu', 'USD 500', '(usd500)', 'Link bit.ly/abc', 'Xem ví-dụ.vn', 'Xem 例え.com', 'Xem 佐々.com', 'Vài nghìn', '2 million'];
    for (const line of kept) for (const form of ['NFC', 'NFD']) expect([line, isLeftOut(line.normalize(form))]).toEqual([line, false]);
    for (const line of gone) for (const form of ['NFC', 'NFD']) expect([line, isLeftOut(line.normalize(form))]).toEqual([line, true]);
  });

  it('reads past the display cut: an amount after character 300 of a title, or across the cut of a line', () => {
    const title = buildDeterministicPortalUpdateDraft({ ...base, meetingTitle: `${'Họp '.repeat(80)}5 triệu` });
    expect(title.title).toBe('Cập nhật tiến độ cuộc họp (15/10/2026)');
    expect(title.leftOut).toEqual({ summary: false, title: true, lines: 0 });
    const line = `${'a'.repeat(297)} 5 triệu`;
    expect(isLeftOut(line)).toBe(true);
    const item = buildDeterministicPortalUpdateDraft({ ...base, items: [{ title: `${'a'.repeat(257)} 5 triệu`, whenDate: null }] });
    expect(item.leftOut).toEqual({ summary: false, lines: 1 });
  });

  it('leaves out a line too long to read to its end, and answers quickly', () => {
    expect(isLeftOut('Họp '.repeat(2000))).toBe(true);
    for (const unit of ['1 ', '1,', '1.1-', 'a.', '\uFDFA', 'một ']) {
      const started = performance.now();
      buildDeterministicPortalUpdateDraft({ ...base, decisions: Array.from({ length: 10 }, () => unit.repeat(Math.floor(4000 / unit.length))) });
      expect(performance.now() - started).toBeLessThan(2000);
    }
  });
});

describe('days in the client portal draft (#11591)', () => {
  it('takes only a day that exists', () => {
    const id = '0190a000-0000-7000-8000-000000000001';
    const minutes = { title: 'Họp', language: 'vi', summary: '', decisions: [], items: [] };
    for (const day of ['2026-02-31', '2026-13-01', '2025-02-29', '0000-01-01', '2026-2-3']) {
      expect(zMeetingPortalUpdateAcceptedItem.safeParse({ id, title: 'a', whenDate: day }).success).toBe(false);
      expect(zMeetingPortalUpdateMinutes.safeParse({ ...minutes, date: day }).success).toBe(false);
    }
    for (const day of ['2024-02-29', '2026-12-31']) {
      expect(zMeetingPortalUpdateAcceptedItem.safeParse({ id, title: 'a', whenDate: day }).success).toBe(true);
      expect(zMeetingPortalUpdateMinutes.safeParse({ ...minutes, date: day }).success).toBe(true);
    }
    expect(zMeetingPortalUpdateAcceptedItem.safeParse({ id, title: 'a', whenDate: null }).success).toBe(true);
  });

  it('shows no date in place of one that does not exist or is other text', () => {
    for (const day of ['2026-02-31', '0912345678']) {
      const draft = buildDeterministicPortalUpdateDraft({ ...base, meetingDate: day, items: [{ title: 'Gửi thiết kế', whenDate: day }] });
      expect(draft.title).toBe('Cập nhật sau cuộc họp: Nghiệm thu tuần 1');
      expect(draft.bodyMd).toBe('Các bước tiếp theo:\n- Gửi thiết kế');
    }
  });
});

describe('malformed input and cuts of the client portal draft (#11591)', () => {
  const thrower = (): never => {
    throw new Error('getter');
  };

  it('does not throw on a value that is not an input', () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    const throwing = new Proxy({}, { get: thrower });
    for (const value of [null, undefined, 5, 'x', [], proxy, throwing]) {
      expect(buildDeterministicPortalUpdateDraft(asInput(value))).toEqual({ title: 'Cập nhật tiến độ cuộc họp', bodyMd: '', leftOut: { summary: false, lines: 0 } });
    }
  });

  it('skips the entries it cannot read and keeps the others', () => {
    const { proxy: revokedList, revoke } = Proxy.revocable([], {});
    revoke();
    const decisions: unknown[] = [5, null, 'Chốt bố cục'];
    Object.defineProperty(decisions, 1, { get: thrower, enumerable: true });
    const items = [null, { title: 7, whenDate: null }, Object.defineProperty({ whenDate: null }, 'title', { get: thrower }), Object.defineProperty({ title: 'Gửi thiết kế' }, 'whenDate', { get: thrower })];
    const draft = buildDeterministicPortalUpdateDraft(asInput({ ...base, language: 'fr', decisions, items }));
    expect(draft.bodyMd).toBe('Các nội dung đã thống nhất:\n- Chốt bố cục\n\nCác bước tiếp theo:\n- Gửi thiết kế');
    expect(draft.leftOut).toEqual({ summary: false, lines: 0 });
    expect(buildDeterministicPortalUpdateDraft(asInput({ ...base, decisions: revokedList, items: { length: 3 } })).bodyMd).toBe('');
  });

  it('cuts between whole characters at every offset', () => {
    // Per unit: the characters a reader sees as one. A joiner is dropped by the plain line, so a family is shown as its separate people.
    for (const [text, cluster] of [
      ['ệ'.normalize('NFD'), /^(?:e\u0323\u0302)*$/u],
      ['👍🏽', /^(?:👍🏽)*$/u],
      ['🇻🇳', /^(?:🇻🇳)*$/u],
      ['👩\u200D👧', /^(?:👩👧)*👩?$/u],
    ] as const) {
      for (let pad = 0; pad < 8; pad += 1) {
        const lead = 'x'.repeat(pad);
        const draft = buildDeterministicPortalUpdateDraft({ ...base, meetingTitle: lead + text.repeat(100), decisions: [lead + text.repeat(120)] });
        const shownTitle = draft.title.slice(`Cập nhật sau cuộc họp: ${lead}`.length, -' (15/10/2026)'.length);
        const shownLine = draft.bodyMd.slice(`Các nội dung đã thống nhất:\n- ${lead}`.length);
        for (const shown of [shownTitle, shownLine]) {
          expect(shown.length).toBeGreaterThan(100);
          expect(shown).toMatch(cluster);
        }
        expect(draft.title.endsWith(' (15/10/2026)')).toBe(true);
      }
    }
  });

  it('fits the limits of the schema, which count UTF-16 units', () => {
    const wide = '😀'.repeat(200);
    const draft = buildDeterministicPortalUpdateDraft({
      ...base,
      meetingTitle: wide,
      decisions: Array.from({ length: 10 }, () => wide),
      items: Array.from({ length: 15 }, () => ({ title: wide, whenDate: '2026-10-20' })),
    });
    expect(draft.title.length).toBeLessThanOrEqual(MEETING_PORTAL_UPDATE_TITLE_MAX);
    expect(draft.bodyMd.length).toBeLessThanOrEqual(MEETING_PORTAL_UPDATE_BODY_MAX);
    expect(zMeetingPortalUpdateDraftContent.safeParse(draft).success).toBe(true);
    expect(draft.bodyMd.isWellFormed()).toBe(true);
    // One letter under more marks than fit is cut between code points, not lost.
    expect(buildDeterministicPortalUpdateDraft({ ...base, decisions: [`a${'\u0301'.repeat(500)}`] }).bodyMd).toContain('- a\u0301');
  });
});
