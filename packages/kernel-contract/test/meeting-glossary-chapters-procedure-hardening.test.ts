// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regressions for meeting-glossary.ts, meeting-chapters.ts, and meeting-procedure.ts (#11645):
// Hermes-safe regexes and code-point classifiers, NFKC contact and markup bypass closure,
// astral code-point bounds and surrogate-safe label slicing, finite clock clamping, and runtime type guards.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CHAPTER_TITLE_MAX,
  GLOSSARY_TERM_MAX,
  PROCEDURE_WHO_MAX,
  chapterTitleProblem,
  glossaryTermProblem,
  procedureBody,
  procedureClean,
  procedureClock,
  procedureLabelOf,
  procedureProblem,
  type ProcedureLine,
  type ProcedureStep,
} from '../src/index.ts';

const LINES: ProcedureLine[] = [
  { second: 0, speaker: 'Lan', text: 'Chào mọi người, hôm nay hướng dẫn khóa sổ 5 giờ và ١٢.٣٤.' },
  { second: 20, speaker: 'Nam', text: 'Bước một là đối chiếu sổ phụ 5,000 đồng.' },
  { second: 65, speaker: 'Ho\u0300a\u202e\u200b', text: 'Duyệt trước 15 giờ chiều.' },
];

const step = (text: string, cites: number[] = [0], who: string | null = null): ProcedureStep => ({ text, who, cites });

describe('Hermes regex safety and zero em dashes (#11645)', () => {
  it('contains zero Hermes-incompatible regex tokens and zero em dashes across all three contract files', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const files = ['../src/meeting-glossary.ts', '../src/meeting-chapters.ts', '../src/meeting-procedure.ts'];
    const forbidden = ['\\' + 'p{', '\\' + 'P{', '(?' + '<=', '(?' + '<!', '\u2014'];
    for (const rel of files) {
      const source = readFileSync(resolve(here, rel), 'utf8');
      for (const token of forbidden) {
        expect(source.includes(token), `${rel} contains forbidden token ${token}`).toBe(false);
      }
    }
  });
});

describe('meeting-glossary.ts Hermes-safe classification and runtime guards (#11645)', () => {
  it('accepts ASCII, Vietnamese, non-Latin, and astral letters while preserving U+FE00..U+FE0F', () => {
    for (const valid of [
      'Ludy',
      'Kế toán',
      '日本語',
      '한국어',
      'العربية',
      'ไทย',
      '\u{1d4d0}',
      'a\ufe00b',
      'a\ufe0fb',
      'Q4 26',
      'a١٢٣٤',
      'a０１２３',
    ]) {
      expect(glossaryTermProblem(valid), valid).toBeNull();
    }
  });

  it('rejects invisible/control/lone-surrogates, non-letters, NFKC addresses, and >4 Unicode decimal digits', () => {
    expect(glossaryTermProblem('MISA\ud800AMIS')).toMatch(/invisible|control/);
    expect(glossaryTermProblem('MISA\udc00AMIS')).toMatch(/invisible|control/);
    expect(glossaryTermProblem('MISA\u202eAMIS')).toMatch(/invisible|control/);
    expect(glossaryTermProblem('MISA\u{e0041}AMIS')).toMatch(/invisible|control/);
    expect(glossaryTermProblem('MISA\u{1d173}AMIS')).toMatch(/invisible|control/);

    expect(glossaryTermProblem('1234')).toMatch(/letter/);
    expect(glossaryTermProblem('١٢٣٤')).toMatch(/letter/);
    expect(glossaryTermProblem('ⅠⅡⅢ')).toMatch(/letter/);
    expect(glossaryTermProblem('!!!')).toMatch(/letter/);

    expect(glossaryTermProblem('a١٢٣٤٥')).toMatch(/digits/);
    expect(glossaryTermProblem('a０１２３４')).toMatch(/digits/);
    expect(glossaryTermProblem('a०१२३४')).toMatch(/digits/);
    expect(glossaryTermProblem('a\u{104a0}\u{104a1}\u{104a2}\u{104a3}\u{104a4}')).toMatch(/digits/);
    expect(glossaryTermProblem('a¹²³⁴⁵')).toMatch(/digits/);

    expect(glossaryTermProblem('an＠example.com')).toMatch(/address/);
    expect(glossaryTermProblem('www．example.com')).toMatch(/address/);
    expect(glossaryTermProblem('w\ufe0fww.example.com')).toMatch(/address/);
    expect(glossaryTermProblem('ｈｔｔｐｓ：／／example.com')).toMatch(/address/);
    expect(glossaryTermProblem('a'.repeat(GLOSSARY_TERM_MAX + 1))).toMatch(/at most/);
  });

  it('fails closed on non-string runtime inputs without throwing', () => {
    for (const bad of [null, undefined, 0, 123, true, false, {}, [], Symbol('term')]) {
      expect(glossaryTermProblem(bad as unknown as string)).toMatch(/empty/);
    }
  });
});

describe('meeting-chapters.ts NFKC contacts, astral code-point bounds, and runtime guards (#11645)', () => {
  it('blocks fullwidth @ and fullwidth/Arabic-Indic/Unicode decimal digit contact runs', () => {
    for (const contact of [
      'Liên hệ an＠example.com',
      'Liên hệ an﹫example.com',
      'Gọi ０９１２３４５６７８',
      'Gọi ０９１２－３４５－６７８',
      'Gọi （０９１）２３４．５６７８',
      'Gọi ٠٩١٢٣٤٥٦٧٨',
      'Gọi ٠٩١٢ ３٤٥ ٦٧٨',
      'Gọi 0912\u2013345\u2013678',
      'Gọi 0912\ufe0f345678',
      'Liên hệ an\ufe0f@example.com',
      'Gọi ०९१२३४५६७८',
      'Gọi \u{1d7ce}\u{1d7cf}\u{1d7d0}\u{1d7d1}\u{1d7d2}\u{1d7d3}\u{1d7d4}\u{1d7d5}',
    ]) {
      expect(chapterTitleProblem(contact), contact).toBe('contact');
    }
    expect(chapterTitleProblem('Quý ４ năm ２０２６')).toBeNull();
    expect(chapterTitleProblem('Phần ٠١٢٣٤٥٦')).toBeNull();
  });

  it('counts code points rather than UTF-16 code units for CHAPTER_TITLE_MAX and preserves U+FE00..U+FE0F', () => {
    expect(chapterTitleProblem('🎯'.repeat(CHAPTER_TITLE_MAX))).toBeNull();
    expect(chapterTitleProblem('🎯'.repeat(CHAPTER_TITLE_MAX + 1))).toBe('too_long');
    expect(chapterTitleProblem('Mục tiêu ❤️ Q4')).toBeNull();
    expect(chapterTitleProblem('a\ufe00b')).toBeNull();
    expect(chapterTitleProblem('a\ufe0fb')).toBeNull();
  });

  it('rejects lone surrogates, controls, multiline breaks, and non-string runtime inputs without throwing', () => {
    expect(chapterTitleProblem('nửa\ud800cặp')).toBe('control');
    expect(chapterTitleProblem('nửa\udc00cặp')).toBe('control');
    expect(chapterTitleProblem('ẩn\u200bký tự')).toBe('control');
    expect(chapterTitleProblem('thẻ\u{e0041}')).toBe('control');
    expect(chapterTitleProblem('dòng 1\ndòng 2')).toBe('multiline');
    expect(chapterTitleProblem('dòng 1\u2028dòng 2')).toBe('multiline');
    for (const bad of [null, undefined, 0, 123, true, false, {}, [], Symbol('title')]) {
      expect(chapterTitleProblem(bad as unknown as string)).toBe('empty');
    }
  });
});

describe('meeting-procedure.ts NFKC markup/contact closure, surrogate-safe labels, finite clocks, and runtime guards (#11645)', () => {
  it('blocks NFKC-folded markup, links, emails, 8-digit Unicode runs, and direct uncleaned controls/invisibles', () => {
    const badTexts = [
      '＜b＞Khóa sổ＜/b＞',
      'Chạy ｀khóa sổ｀',
      'Xem ［tài liệu］（x）',
      'Gửi an＠x.example',
      'Gửi an﹫x.example',
      'Xem ｈｔｔｐｓ：／／evil.example',
      'Xem https﹕／／evil.example',
      'Xem ｗｗｗ．evil.example',
      'Xem www․evil.example',
      'Mã １２３４５６７８',
      'Mã ١٢٣٤٥٦٧٨',
      'Khóa\u200b sổ',
      'Khóa\u202e sổ',
      'Khóa\u2066 sổ',
      'Khóa\u0007 sổ',
      'Khóa\n sổ',
      'Khóa\u2028 sổ',
      'Khóa\ud800 sổ',
      'Khóa\udc00 sổ',
      'Khóa\u{e0041} sổ',
      'Xem w\ufe0fww.evil.example',
      'Gửi an\ufe0f@x.example',
      'Mã 1234\ufe0f5678',
    ];
    for (const bad of badTexts) {
      expect(procedureProblem('Quy trình khóa sổ', [step(bad, [0])], LINES), `step: ${bad}`).toEqual({ problem: 'TEXT', step: 1 });
      expect(procedureProblem(bad, [step('Khóa sổ.', [0])], LINES), `title: ${bad}`).toEqual({ problem: 'TITLE', step: null });
    }

    // Speaker labels with emoji variation selector (e.g. "Lan ❤️"), NFD Vietnamese, Japanese IVS (U+E0100), and legacy UTF-16-truncated speaker runs remain savable while rendering cleaned labels in procedureBody.
    const longEmojiSpeaker = `${'a'.repeat(PROCEDURE_WHO_MAX - 1)}🎯x`;
    const legacyTruncatedWho = longEmojiSpeaker.slice(0, PROCEDURE_WHO_MAX);
    const emojiLines: ProcedureLine[] = [
      { second: 0, speaker: 'Lan ❤\ufe0f', text: 'Chào mọi người.' },
      { second: 10, speaker: 'Ho\u0300a', text: 'Xác nhận xong.' },
      { second: 20, speaker: '葛\u{e0100}城', text: 'Ghi chú tiếng Nhật.' },
      { second: 30, speaker: longEmojiSpeaker, text: 'Kiểm tra nhãn dài.' },
    ];
    expect(
      procedureProblem(
        'Quy trình',
        [
          step('Khóa sổ.', [0], 'Lan ❤\ufe0f'),
          step('Xác nhận.', [10], 'Ho\u0300a'),
          step('Ghi chú.', [20], '葛\u{e0100}城'),
          step('Kiểm tra.', [30], legacyTruncatedWho),
        ],
        emojiLines,
      ),
    ).toBeNull();
    expect(
      procedureBody([
        step('Khóa sổ.', [0], 'Lan ❤\ufe0f'),
        step('Xác nhận.', [10], 'Ho\u0300a'),
        step('Ghi chú.', [20], '葛\u{e0100}城'),
        step('Kiểm tra.', [30], legacyTruncatedWho),
      ]),
    ).toBe(`1. Khóa sổ. (Lan ❤\ufe0f, 00:00)\n2. Xác nhận. (Hòa, 00:10)\n3. Ghi chú. (葛城, 00:20)\n4. Kiểm tra. (${'a'.repeat(PROCEDURE_WHO_MAX - 1)}, 00:30)`);

    // Fullwidth brackets and invisible-only speaker labels are rejected as WHO.
    const bracketLines: ProcedureLine[] = [{ second: 0, speaker: '［Lan］', text: 'Chào mọi người.' }];
    expect(procedureProblem('Quy trình', [step('Khóa sổ.', [0], '［Lan］')], bracketLines)).toEqual({ problem: 'WHO', step: 1 });
    expect(procedureProblem('Quy trình', [step('Khóa sổ.', [0], '\u200b\u202e')], emojiLines)).toEqual({ problem: 'WHO', step: 1 });
    expect(procedureProblem('Quy trình', [step('Khóa sổ.', [0], 'an\u200b@x.example')], [{ second: 0, speaker: 'an\u200b@x.example', text: 'abc' }])).toEqual({ problem: 'WHO', step: 1 });
  });

  it('matches Hermes-safe Unicode figures (including Arabic-Indic and fullwidth) against cited lines', () => {
    expect(procedureProblem('Quy trình 5 giờ', [step('Đối chiếu 5,000 đồng.', [20], 'Nam')], LINES)).toBeNull();
    expect(procedureProblem('Quy trình ５ giờ', [step('Đối chiếu ５,０００ đồng.', [20], 'Nam')], LINES)).toBeNull();
    expect(procedureProblem('Quy trình', [step('Ghi nhận ١٢.٣٤.', [0], 'Lan')], LINES)).toBeNull();
    expect(procedureProblem('Quy trình', [step('Ghi nhận ١٢.٣٥.', [0], 'Lan')], LINES)).toEqual({ problem: 'FIGURE', step: 1 });
    expect(procedureProblem('Quy trình', [step('Duyệt trước 15 giờ.', [65], 'Hòa')], LINES)).toBeNull();
  });

  it('hardens procedureLabelOf: cleans BiDi/controls/invisibles, normalizes NFC, and slices without splitting surrogate pairs', () => {
    expect(procedureLabelOf('  Ho\u0300a\u202e\u200b\u0007  \n  Tra\u0302\u0300n  ')).toBe('Hòa Trần');
    expect(procedureLabelOf('Lan\udc00\ud800Trần')).toBe('LanTrần');
    expect(procedureLabelOf('Lan\ud800Trần')).toBe('LanTrần');
    expect(procedureLabelOf('Lan\udc00Trần')).toBe('LanTrần');
    expect(procedureLabelOf('Lan🎯Trần')).toBe('Lan🎯Trần');

    const boundary = `${'a'.repeat(PROCEDURE_WHO_MAX - 1)}🎯b`;
    const sliced = procedureLabelOf(boundary);
    expect(Array.from(sliced).length).toBe(PROCEDURE_WHO_MAX);
    expect(sliced).toBe(`${'a'.repeat(PROCEDURE_WHO_MAX - 1)}🎯`);

    const allAstral = '🎯'.repeat(PROCEDURE_WHO_MAX + 5);
    expect(procedureLabelOf(allAstral)).toBe('🎯'.repeat(PROCEDURE_WHO_MAX));
  });

  it('clamps non-finite, negative, huge, and non-number inputs in procedureClock', () => {
    expect(procedureClock(0)).toBe('00:00');
    expect(procedureClock(-0)).toBe('00:00');
    expect(procedureClock(-5)).toBe('00:00');
    expect(procedureClock(Number.NaN)).toBe('00:00');
    expect(procedureClock(Number.POSITIVE_INFINITY)).toBe('00:00');
    expect(procedureClock(Number.NEGATIVE_INFINITY)).toBe('00:00');
    expect(procedureClock(null as unknown as number)).toBe('00:00');
    expect(procedureClock(undefined as unknown as number)).toBe('00:00');
    expect(procedureClock('65' as unknown as number)).toBe('00:00');
    expect(procedureClock({} as unknown as number)).toBe('00:00');
    expect(procedureClock(Symbol('sec') as unknown as number)).toBe('00:00');
    expect(procedureClock(65.9)).toBe('01:05');
    expect(procedureClock(1e300)).toMatch(/^\d+:\d{2}:\d{2}$/);
  });

  it('fails closed without throwing on malformed runtime inputs across procedureClean, procedureLabelOf, procedureProblem, and procedureBody', () => {
    const badValues: unknown[] = [null, undefined, 0, 123, true, false, {}, [], Symbol('x')];
    for (const bad of badValues) {
      expect(procedureClean(bad as string)).toBe('');
      expect(procedureLabelOf(bad as string)).toBe('');
      expect(procedureProblem(bad as string, [step('Khóa sổ.')], LINES)).toEqual({ problem: 'TITLE', step: null });
      expect(procedureProblem('Quy trình', bad as ProcedureStep[], LINES)).toEqual({ problem: 'TEXT', step: null });
      expect(procedureBody(bad as ProcedureStep[])).toBe('');
    }

    // Malformed lines array fails closed on cites/figures without throwing, and invalid-second lines do not leak figures or speaker labels.
    expect(procedureProblem('Quy trình', [step('Khóa sổ.', [0])], null as unknown as ProcedureLine[])).toEqual({ problem: 'CITE', step: 1 });
    expect(procedureProblem('Quy trình', [step('Khóa sổ.', [0])], [null as unknown as ProcedureLine, { second: Number.NaN, speaker: 1 as unknown as string, text: null as unknown as string }])).toEqual({ problem: 'CITE', step: 1 });
    expect(
      procedureProblem(
        'Quy trình 999',
        [step('Khóa sổ.', [0], 'Lan')],
        [
          { second: 0, speaker: 'Lan', text: 'Chào mọi người.' },
          { second: Number.NaN, speaker: 'Ghost', text: 'Số 999' },
        ],
      ),
    ).toEqual({ problem: 'TITLE', step: null });
    expect(
      procedureProblem(
        'Quy trình',
        [step('Khóa sổ.', [0], 'Ghost')],
        [
          { second: 0, speaker: 'Lan', text: 'Chào mọi người.' },
          { second: -5, speaker: 'Ghost', text: 'Số 999' },
        ],
      ),
    ).toEqual({ problem: 'WHO', step: 1 });

    // Malformed step elements fail closed cleanly.
    expect(procedureProblem('Quy trình', [null as unknown as ProcedureStep], LINES)).toEqual({ problem: 'TEXT', step: 1 });
    expect(procedureProblem('Quy trình', [{ text: 123, who: null, cites: [0] } as unknown as ProcedureStep], LINES)).toEqual({ problem: 'TEXT', step: 1 });
    expect(procedureProblem('Quy trình', [{ text: 'Khóa sổ.', who: null, cites: null } as unknown as ProcedureStep], LINES)).toEqual({ problem: 'CITE', step: 1 });
    expect(procedureProblem('Quy trình', [{ text: 'Khóa sổ.', who: null, cites: [Number.NaN] } as unknown as ProcedureStep], LINES)).toEqual({ problem: 'CITE', step: 1 });
    expect(procedureProblem('Quy trình', [{ text: 'Khóa sổ.', who: null, cites: [1.5] } as unknown as ProcedureStep], LINES)).toEqual({ problem: 'CITE', step: 1 });
    expect(procedureProblem('Quy trình', [{ text: 'Khóa sổ.', who: null, cites: [1e300] } as unknown as ProcedureStep], LINES)).toEqual({ problem: 'CITE', step: 1 });
    expect(procedureProblem('Quy trình', [{ text: 'Khóa sổ.', who: undefined, cites: [0] } as unknown as ProcedureStep], LINES)).toEqual({ problem: 'WHO', step: 1 });
    expect(procedureProblem('Quy trình', [{ text: 'Khóa sổ.', who: 42, cites: [0] } as unknown as ProcedureStep], LINES)).toEqual({ problem: 'WHO', step: 1 });

    // Malformed and sparse step entries in procedureBody never throw or emit NaN/undefined/empty comma slots.
    const sparseCites: number[] = [];
    sparseCites[1] = 65;
    expect(
      procedureBody([
        null as unknown as ProcedureStep,
        { text: 123, who: null, cites: [0] } as unknown as ProcedureStep,
        { text: 'Khóa sổ.', who: undefined as unknown as string | null, cites: [Number.NaN, -5, 65] },
        { text: 'Bước thưa.', who: null, cites: sparseCites },
        { text: 'Kiểm tra.', who: null, cites: null as unknown as number[] },
      ]),
    ).toBe('1. Khóa sổ. (00:00, 00:00, 01:05)\n2. Bước thưa. (00:00, 01:05)\n3. Kiểm tra.');
  });
});
