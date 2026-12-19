// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for agenda adherence pure helpers: UTF-16 surrogate-safe truncation, Vietnamese đ/Đ key folding, and agenda deduplication/capping (#3959, #7452, #10371).
import { describe, expect, it } from 'vitest';
import {
  ADHERENCE_AGENDA_MAX,
  ADHERENCE_LINE_CHARS,
  ADHERENCE_TRANSCRIPT_LINE_CHARS,
  zAdherenceAgendaLine,
  zAdherenceTranscriptLine,
} from '@ludy/kernel-contract';
import { collectAgendaItems, foldVietnameseKey, oneLine } from '../src/adherence.ts';

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

describe('adherence helpers (#3959, #10371)', () => {
  it('oneLine collapses whitespace/control/format chars and clamps by UTF-16 code units without splitting surrogates', () => {
    expect(oneLine('  \u202EChốt\t\n  giá\u200B gói\u2028bảo trì\u202C  ', ADHERENCE_LINE_CHARS)).toBe('Chốt giá gói bảo trì');
    expect(oneLine('  \u200B\u202E\t\r\n  ', ADHERENCE_LINE_CHARS)).toBe('');
    expect(oneLine('abc', 0)).toBe('');
    expect(oneLine('abc', -5)).toBe('');
    expect(oneLine('abc', Number.NaN)).toBe('');

    // Astral emoji boundaries at ADHERENCE_LINE_CHARS (200) and ADHERENCE_TRANSCRIPT_LINE_CHARS (600).
    const splitBoundary = oneLine(`${'a'.repeat(ADHERENCE_LINE_CHARS - 1)}🚀tail`, ADHERENCE_LINE_CHARS);
    expect(splitBoundary).toBe('a'.repeat(ADHERENCE_LINE_CHARS - 1));

    const exactFit = oneLine(`${'a'.repeat(ADHERENCE_LINE_CHARS - 2)}🚀tail`, ADHERENCE_LINE_CHARS);
    expect(exactFit).toBe(`${'a'.repeat(ADHERENCE_LINE_CHARS - 2)}🚀`);

    const spaceBeforeSurrogate = oneLine(`${'a'.repeat(ADHERENCE_LINE_CHARS - 2)} 🚀tail`, ADHERENCE_LINE_CHARS);
    expect(spaceBeforeSurrogate).toBe('a'.repeat(ADHERENCE_LINE_CHARS - 2));

    const allEmojiAgenda = oneLine('🚀'.repeat(ADHERENCE_LINE_CHARS), ADHERENCE_LINE_CHARS);
    expect(allEmojiAgenda).toBe('🚀'.repeat(ADHERENCE_LINE_CHARS / 2));
    expect(allEmojiAgenda.length).toBe(ADHERENCE_LINE_CHARS);

    const oddMaxEmoji = oneLine('🚀'.repeat(50), 19);
    expect(oddMaxEmoji).toBe('🚀'.repeat(9));
    expect(oddMaxEmoji.length).toBe(18);
    expect(oneLine('🚀', 1)).toBe('');

    const allEmojiTranscript = oneLine('🚀'.repeat(ADHERENCE_TRANSCRIPT_LINE_CHARS), ADHERENCE_TRANSCRIPT_LINE_CHARS);
    expect(allEmojiTranscript).toBe('🚀'.repeat(ADHERENCE_TRANSCRIPT_LINE_CHARS / 2));
    expect(allEmojiTranscript.length).toBe(ADHERENCE_TRANSCRIPT_LINE_CHARS);

    // Pre-existing unpaired surrogates are stripped cleanly.
    expect(oneLine('a\uD800b\uDC00c', ADHERENCE_LINE_CHARS)).toBe('abc');
    expect(oneLine('\uD800\uDC00', ADHERENCE_LINE_CHARS)).toBe('\uD800\uDC00');
    expect(oneLine('\uDC00\uD800', ADHERENCE_LINE_CHARS)).toBe('');

    for (const text of [splitBoundary, exactFit, spaceBeforeSurrogate, allEmojiAgenda, oddMaxEmoji]) {
      expect(text.length).toBeLessThanOrEqual(ADHERENCE_LINE_CHARS);
      expect(LONE_SURROGATE.test(text)).toBe(false);
      expect(() => zAdherenceAgendaLine.parse({ n: 1, text, source: 'typed' })).not.toThrow();
    }
    expect(LONE_SURROGATE.test(allEmojiTranscript)).toBe(false);
    expect(() => zAdherenceTranscriptLine.parse({ n: 1, startSeconds: 0, text: allEmojiTranscript })).not.toThrow();
  });

  it('foldVietnameseKey folds diacritics, case, and Vietnamese đ/Đ to d consistently', () => {
    expect(foldVietnameseKey('Đặt lịch giao hàng đợt 2')).toBe('dat lich giao hang dot 2');
    expect(foldVietnameseKey('đặt lịch giao hàng đợt 2')).toBe('dat lich giao hang dot 2');
    expect(foldVietnameseKey('Dat lich giao hang dot 2')).toBe('dat lich giao hang dot 2');
    expect(foldVietnameseKey('DAT LICH GIAO HANG DOT 2')).toBe('dat lich giao hang dot 2');
    expect(foldVietnameseKey('Đa\u0323t li\u0323ch đo\u031b\u0323t 2')).toBe('dat lich dot 2');
  });

  it('collectAgendaItems deduplicates Vietnamese đ/Đ variants, prioritizes typed lines, and keeps preview and facts cap counts identical', () => {
    const res = collectAgendaItems(
      ['  Đặt hàng đợt 1  ', 'dat hang dot 1', '  \u200B\t  ', 'Chốt giá'],
      ['đặt hàng đợt 1', 'CHOT GIA', 'Đổi lịch giao', 'doi lich giao', 'Gửi hợp đồng'],
    );
    expect(res.omitted).toBe(0);
    expect(res.agenda).toEqual([
      { n: 1, text: 'Đặt hàng đợt 1', source: 'typed' },
      { n: 2, text: 'Chốt giá', source: 'typed' },
      { n: 3, text: 'Đổi lịch giao', source: 'open_item' },
      { n: 4, text: 'Gửi hợp đồng', source: 'open_item' },
    ]);

    // 14 open items containing 2 Vietnamese đ/Đ duplicates -> 12 distinct items, 0 omitted.
    const openWithDupes = [
      'Đặt cọc đợt 1',
      'dat coc dot 1',
      'Đổi địa chỉ nhận',
      'doi dia chi nhan',
      ...Array.from({ length: 10 }, (_, idx) => `Mục công việc ${idx + 3}`),
    ];
    const preview = collectAgendaItems([], openWithDupes);
    const facts = collectAgendaItems([], openWithDupes);
    expect(preview).toEqual(facts);
    expect(preview.agenda).toHaveLength(ADHERENCE_AGENDA_MAX);
    expect(preview.omitted).toBe(0);

    // Distinct items past ADHERENCE_AGENDA_MAX are counted once each in omitted; duplicates past the cap are not double-counted.
    const overflow = [
      ...Array.from({ length: 12 }, (_, idx) => `Việc chính ${idx + 1}`),
      'Đề xuất thêm 1',
      'de xuat them 1',
      'Đề xuất thêm 2',
    ];
    const capped = collectAgendaItems([], overflow);
    expect(capped.agenda).toHaveLength(ADHERENCE_AGENDA_MAX);
    expect(capped.omitted).toBe(2);
    expect(collectAgendaItems([], overflow, 0)).toEqual({ agenda: [], omitted: 14 });

    // Emoji-heavy items are clamped to UTF-16 <= 200 and pass contract parsing.
    const emojiItems = collectAgendaItems([`${'a'.repeat(ADHERENCE_LINE_CHARS - 1)}🚀tail`], ['🚀'.repeat(ADHERENCE_LINE_CHARS)]);
    expect(emojiItems.agenda).toHaveLength(2);
    for (const item of emojiItems.agenda) {
      expect(item.text.length).toBeLessThanOrEqual(ADHERENCE_LINE_CHARS);
      expect(LONE_SURROGATE.test(item.text)).toBe(false);
      expect(() => zAdherenceAgendaLine.parse(item)).not.toThrow();
    }
  });
});
