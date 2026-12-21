// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic hardening unit tests for apps/app/src/lib/meeting-cleanup-workbench.ts (#10734):
// prototype-safe surface lookups, runtime input guards, strict integer selection cap and skippedForCap
// deduplication, UTF-16 surrogate-pair stepping and invisible/lone-surrogate preview sanitization,
// finite deduplicated word-fix occurrence stats, and invisible/bidi-resilient Vietnamese search folding.
import { describe, expect, it } from 'vitest';
import {
  REDACTION_MARK_BY_KIND,
  REDACTION_SELECTIONS_MAX,
  type RedactionCandidate,
  type RedactionSurface,
  type TranscriptSegment,
} from '@ludy/kernel-contract';
import {
  applyWordFixBulkSelection,
  clearFilteredRedactionKeys,
  countRedactionKinds,
  countRedactionSurfaceBuckets,
  filterRedactionItems,
  filterWordFixMatches,
  redactionSurfaceBucket,
  selectFilteredRedactionKeys,
  splitWordFixPreview,
  summarizeWordFixSelection,
  type RedactionSurfaceBucket,
} from '../src/lib/meeting-cleanup-workbench.ts';

function makeCandidate(overrides: Partial<RedactionCandidate> = {}): RedactionCandidate {
  const kind = overrides.kind ?? 'phone';
  return {
    surface: 'transcript_segment.text',
    targetId: '10000000-0000-4000-8000-000000009701',
    decisionIndex: null,
    kind,
    startPos: 0,
    endPos: 12,
    matchText: '0912 345 678',
    mark: REDACTION_MARK_BY_KIND[kind],
    version: 'v1',
    startSeconds: 10,
    ...overrides,
  };
}

describe('meeting-cleanup-workbench hardening (#10734)', () => {
  it('blocks prototype-chain leaks in SURFACE_TO_BUCKET lookups and handles malformed inputs safely', () => {
    const protoKeys = ['toString', '__proto__', 'constructor', 'valueOf', 'hasOwnProperty'] as const;
    for (const key of protoKeys) {
      expect(redactionSurfaceBucket(key as unknown as RedactionSurface)).toBeUndefined();
    }
    expect(redactionSurfaceBucket(null as unknown as RedactionSurface)).toBeUndefined();
    expect(redactionSurfaceBucket(undefined as unknown as RedactionSurface)).toBeUndefined();

    const mixedCandidates = [
      null,
      undefined,
      'invalid',
      { surface: 'toString', kind: 'phone' },
      { surface: '__proto__', kind: 'email' },
      { surface: 'constructor', kind: 'tax_code' },
      { surface: 123, kind: 456 },
      makeCandidate({ surface: 'transcript_segment.text', kind: 'phone' }),
      makeCandidate({ surface: 'meeting_result.summary', kind: 'email' }),
    ] as unknown as RedactionCandidate[];

    expect(countRedactionSurfaceBuckets(mixedCandidates)).toEqual([
      { bucket: 'transcript', count: 1 },
      { bucket: 'summary', count: 1 },
    ]);
    expect(countRedactionSurfaceBuckets(null as unknown as RedactionCandidate[])).toEqual([]);
    expect(countRedactionSurfaceBuckets('not-an-array' as unknown as RedactionCandidate[])).toEqual([]);

    expect(countRedactionKinds(mixedCandidates)).toEqual([
      { kind: 'email', count: 2 },
      { kind: 'phone', count: 2 },
      { kind: 'tax_code', count: 1 },
    ]);
    expect(countRedactionKinds(undefined as unknown as RedactionCandidate[])).toEqual([]);
    expect(countRedactionKinds({} as unknown as RedactionCandidate[])).toEqual([]);

    const items = [
      null,
      { key: 'bad-candidate', candidate: null, excerptText: 'x', surfaceLabel: 'x', kindLabel: 'x' },
      {
        key: 'proto-surface',
        candidate: makeCandidate({ surface: 'toString' as unknown as RedactionSurface, kind: 'phone' }),
        speaker: 'Anh Tuấn',
        excerptText: 'Gọi 0912 345 678',
        surfaceLabel: 'Bản ghi',
        kindLabel: 'SĐT',
      },
      {
        key: 'valid-item',
        candidate: makeCandidate({ surface: 'transcript_segment.text', kind: 'email', matchText: 'linh@example.org' }),
        speaker: 'Chị Linh',
        excerptText: 'Email linh@example.org',
        surfaceLabel: 'Bản ghi',
        kindLabel: 'Email',
      },
    ] as unknown as Parameters<typeof filterRedactionItems>[0];

    // Prototype function as bucket must never match a 'toString' surface
    expect(
      filterRedactionItems(items, {
        kind: null,
        bucket: Object.prototype.toString as unknown as RedactionSurfaceBucket,
        query: '',
      }),
    ).toEqual([]);

    // Undefined and null criteria behave identically
    const withNulls = filterRedactionItems(items, { kind: null, bucket: null, query: '' });
    const withUndefined = filterRedactionItems(items, { kind: undefined, bucket: undefined, query: '' });
    expect(withNulls.map((i) => i.key)).toEqual(['proto-surface', 'valid-item']);
    expect(withUndefined.map((i) => i.key)).toEqual(['proto-surface', 'valid-item']);

    // Filtering by a real bucket excludes prototype-surface items
    expect(filterRedactionItems(items, { kind: null, bucket: 'transcript', query: '' }).map((i) => i.key)).toEqual([
      'valid-item',
    ]);

    // Non-array items and null criteria never throw
    expect(filterRedactionItems(null as unknown as typeof items, { kind: null, bucket: null, query: '' })).toEqual([]);
    expect(filterRedactionItems(items, null as unknown as Parameters<typeof filterRedactionItems>[1]).map((i) => i.key)).toEqual([
      'proto-surface',
      'valid-item',
    ]);
  });

  it('enforces strict integer max cap and deduplicated skippedForCap in selectFilteredRedactionKeys', () => {
    const keys = ['k1', 'k2', 'k3', 'k4'];

    // NaN and -Infinity fall back to 0 (cannot bypass REDACTION_SELECTIONS_MAX)
    const nanRes = selectFilteredRedactionKeys(new Set(['h1']), keys, Number.NaN);
    expect(nanRes.selected.size).toBe(0);
    expect(nanRes.added).toBe(0);
    expect(nanRes.skippedForCap).toBe(4);
    expect(nanRes.hitCap).toBe(true);

    const negInfRes = selectFilteredRedactionKeys(new Set(['h1']), keys, Number.NEGATIVE_INFINITY);
    expect(negInfRes.selected.size).toBe(0);
    expect(negInfRes.skippedForCap).toBe(4);
    expect(negInfRes.hitCap).toBe(true);

    const negRes = selectFilteredRedactionKeys(new Set(['h1']), keys, -10);
    expect(negRes.selected.size).toBe(0);
    expect(negRes.skippedForCap).toBe(4);

    // Fractional positive max is floored (2.7 -> at most 2, never 3)
    const fracRes = selectFilteredRedactionKeys(new Set(), keys, 2.7);
    expect(Array.from(fracRes.selected)).toEqual(['k1', 'k2']);
    expect(fracRes.added).toBe(2);
    expect(fracRes.skippedForCap).toBe(2);
    expect(fracRes.hitCap).toBe(true);

    // +Infinity and values above REDACTION_SELECTIONS_MAX clamp strictly to REDACTION_SELECTIONS_MAX
    const many = Array.from({ length: REDACTION_SELECTIONS_MAX + 7 }, (_, i) => `k-${i}`);
    const posInfRes = selectFilteredRedactionKeys(new Set(), many, Number.POSITIVE_INFINITY);
    expect(posInfRes.selected.size).toBe(REDACTION_SELECTIONS_MAX);
    expect(posInfRes.added).toBe(REDACTION_SELECTIONS_MAX);
    expect(posInfRes.skippedForCap).toBe(7);
    expect(posInfRes.hitCap).toBe(true);

    const overMaxRes = selectFilteredRedactionKeys(new Set(), many, REDACTION_SELECTIONS_MAX + 999);
    expect(overMaxRes.selected.size).toBe(REDACTION_SELECTIONS_MAX);
    expect(overMaxRes.skippedForCap).toBe(7);

    // Duplicate visible keys at cap count skippedForCap once per unique key; empty/non-string keys are ignored
    const dupVisible = [
      '',
      null as unknown as string,
      123 as unknown as string,
      'k1',
      'k1',
      'k2',
      'k3',
      'k3',
      'k3',
      'k4',
      'k4',
    ];
    const dupRes = selectFilteredRedactionKeys(
      new Set(['', null as unknown as string, 'h1']),
      dupVisible,
      2,
    );
    expect(Array.from(dupRes.selected)).toEqual(['h1', 'k1']);
    expect(dupRes.added).toBe(1);
    expect(dupRes.skippedForCap).toBe(3); // unique skipped: k2, k3, k4
    expect(dupRes.hitCap).toBe(true);

    // Non-iterable or string currentSelected and non-array visibleKeys never throw or split strings into chars
    const badInputsRes = selectFilteredRedactionKeys(
      'abc' as unknown as ReadonlySet<string>,
      null as unknown as string[],
      5,
    );
    expect(badInputsRes.selected.size).toBe(0);
    expect(badInputsRes.added).toBe(0);
    expect(badInputsRes.skippedForCap).toBe(0);
    expect(badInputsRes.hitCap).toBe(false);

    // clearFilteredRedactionKeys also ignores empty/non-string keys and malformed containers
    const cleared = clearFilteredRedactionKeys(
      new Set(['h1', 'k1', '', null as unknown as string]),
      ['k1', 'k1', '', undefined as unknown as string],
    );
    expect(Array.from(cleared.selected)).toEqual(['h1']);
    expect(cleared.removed).toBe(1);
    expect(clearFilteredRedactionKeys('abc' as unknown as ReadonlySet<string>, null as unknown as string[]).selected.size).toBe(0);
  });

  it('steps over UTF-16 surrogate pairs cleanly and strips lone surrogates and invisible chars in splitWordFixPreview', () => {
    // Guard non-string inputs safely
    expect(splitWordFixPreview(null as unknown as string, 'Crôp')).toEqual([]);
    expect(splitWordFixPreview(undefined as unknown as string, 'Crôp')).toEqual([]);
    expect(splitWordFixPreview(123 as unknown as string, 'Crôp')).toEqual([]);
    expect(splitWordFixPreview('Anh nói Crôp', null as unknown as string)).toEqual([
      { kind: 'text', text: 'Anh nói Crôp' },
    ]);
    expect(splitWordFixPreview('Anh nói Crôp', '')).toEqual([
      { kind: 'text', text: 'Anh nói Crôp' },
    ]);
    expect(splitWordFixPreview('\u200B\uFEFF\u0000\uD800', 'Crôp')).toEqual([]);

    // Astral letter U+20000 (surrogate pair \uD840\uDC00): failed boundary matches advance by +2, never mid-surrogate
    const astralWord = '\u{20000}';
    const astralParts = splitWordFixPreview(`${astralWord}${astralWord} ${astralWord}`, astralWord);
    expect(astralParts).toEqual([
      { kind: 'text', text: `${astralWord}${astralWord} ` },
      { kind: 'match', text: astralWord },
    ]);

    // Astral emoji U+1F600: failed boundary match surrounded by letters advances cleanly by +2
    expect(splitWordFixPreview('a\u{1F600}a \u{1F600}', '\u{1F600}')).toEqual([
      { kind: 'text', text: 'a\u{1F600}a ' },
      { kind: 'match', text: '\u{1F600}' },
    ]);

    // Lone high-surrogate needle never splits a valid astral surrogate pair (\u{1F680} = \uD83D\uDE80)
    expect(splitWordFixPreview('\u{1F680} Crôp', '\uD83D')).toEqual([
      { kind: 'text', text: '\u{1F680} Crôp' },
    ]);

    // Valid astral emoji adjacent to Vietnamese target word are preserved intact
    expect(splitWordFixPreview('\u{1F680}Crôp\u{1F680}', 'Crôp')).toEqual([
      { kind: 'text', text: '\u{1F680}' },
      { kind: 'match', text: 'Crôp' },
      { kind: 'text', text: '\u{1F680}' },
    ]);

    // Server parity: ZWSP is a non-word boundary on the server (`wordOccurrences`), so Crôp\u200Bx matches
    // while Cr\u200Bôp does not, and displayed text strips invisible/bidi/control/tag/lone-surrogate chars
    expect(splitWordFixPreview('Crôp\u200Bx', 'Crôp')).toEqual([
      { kind: 'match', text: 'Crôp' },
      { kind: 'text', text: 'x' },
    ]);
    expect(splitWordFixPreview('Cr\u200Bôp', 'Crôp')).toEqual([
      { kind: 'text', text: 'Crôp' },
    ]);

    // Strips lone surrogates, bidi overrides, non-whitespace control chars, and Unicode tag chars from displayed parts
    const dirtyText =
      'Anh \u202ECro\u0302p\u202C\u0007 v\u00E0 \uD800Cr\u00F4p\uDC00\u{E0041} \uDC00\uD800h\u00F4m nay';
    const parts = splitWordFixPreview(dirtyText, 'Crôp');
    expect(parts).toEqual([
      { kind: 'text', text: 'Anh ' },
      { kind: 'match', text: 'Crôp' },
      { kind: 'text', text: ' và ' },
      { kind: 'match', text: 'Crôp' },
      { kind: 'text', text: ' hôm nay' },
    ]);
    const joined = parts.map((p) => p.text).join('');
    expect(joined).not.toMatch(/(?:(?![\t\n\r])\p{Cc}|[\p{Cf}\p{Cs}\u{E0000}-\u{E007F}])/u);

    // Line breaks and tabs act as word boundaries and stay faithful to the stored transcript text
    expect(splitWordFixPreview('Dòng 1\nCrôp\tDòng 2', 'Crôp')).toEqual([
      { kind: 'text', text: 'Dòng 1\n' },
      { kind: 'match', text: 'Crôp' },
      { kind: 'text', text: '\tDòng 2' },
    ]);

    // Exact redaction marks are skipped, while a ZWSP-altered string is NOT a redaction mark on the server
    const mark = REDACTION_MARK_BY_KIND.email;
    expect(splitWordFixPreview(`Gửi ${mark} về email nhé`, 'email')).toEqual([
      { kind: 'text', text: `Gửi ${mark} về ` },
      { kind: 'match', text: 'email' },
      { kind: 'text', text: ' nhé' },
    ]);
    const brokenMark = `${mark.slice(0, 3)}\u200B${mark.slice(3)}`;
    expect(splitWordFixPreview(`Gửi ${brokenMark} về email nhé`, 'email')).toEqual([
      { kind: 'text', text: `Gửi ${mark.slice(0, mark.indexOf('email'))}` },
      { kind: 'match', text: 'email' },
      { kind: 'text', text: `${mark.slice(mark.indexOf('email') + 'email'.length)} về ` },
      { kind: 'match', text: 'email' },
      { kind: 'text', text: ' nhé' },
    ]);
  });

  it('clamps non-finite/negative occurrences and deduplicates segmentId in summarizeWordFixSelection', () => {
    const allMatches = [
      null,
      { segmentId: '', occurrences: 5 },
      { segmentId: 's1', occurrences: 2.9 },
      { segmentId: 's1', occurrences: 10 }, // duplicate segmentId must not double-count
      { segmentId: 's2', occurrences: Number.NaN },
      { segmentId: 's3', occurrences: Number.POSITIVE_INFINITY },
      { segmentId: 's4', occurrences: -5 },
      { segmentId: 's5', occurrences: 3 },
      { segmentId: 's6', occurrences: '4' as unknown as number },
    ] as unknown as Array<{ segmentId: string; occurrences: number }>;

    const visibleMatches = [
      null,
      { segmentId: 's1', occurrences: 2 },
      { segmentId: 's1', occurrences: 2 }, // duplicate in visibleMatches
      { segmentId: 's5', occurrences: 3 },
      { segmentId: 's5', occurrences: 3 }, // duplicate unticked visible row
      { segmentId: '', occurrences: 1 },
    ] as unknown as Array<{ segmentId: string; occurrences: number }>;

    const stats = summarizeWordFixSelection(allMatches, visibleMatches, new Set(['s5']));
    expect(stats).toEqual({
      selectedLines: 5, // s1, s2, s3, s4, s6
      selectedOccurrences: 2, // floor(2.9) = 2; NaN/Inf/-5/'4' clamp to 0; s5 is unticked
      totalLines: 6, // unique valid IDs: s1..s6
      totalOccurrences: 5, // 2 (s1) + 3 (s5)
      visibleLines: 2, // unique valid visible IDs: s1, s5
      visibleSelectedLines: 1, // s1
    });

    // Guard non-array / null inputs safely
    expect(
      summarizeWordFixSelection(
        null as unknown as Array<{ segmentId: string; occurrences: number }>,
        undefined as unknown as Array<{ segmentId: string; occurrences: number }>,
        null as unknown as ReadonlySet<string>,
      ),
    ).toEqual({
      selectedLines: 0,
      selectedOccurrences: 0,
      totalLines: 0,
      totalOccurrences: 0,
      visibleLines: 0,
      visibleSelectedLines: 0,
    });
  });

  it('guards applyWordFixBulkSelection and matches Vietnamese search across invisible/bidi/lone-surrogate text', () => {
    // applyWordFixBulkSelection runtime guards
    const toggled = applyWordFixBulkSelection(
      new Set(['s1', '', null as unknown as string]),
      ['s2', '', null as unknown as string, 99 as unknown as string],
      false,
    );
    expect(Array.from(toggled).sort()).toEqual(['s1', 's2']);
    expect(
      Array.from(
        applyWordFixBulkSelection(
          'not-a-set' as unknown as ReadonlySet<string>,
          null as unknown as string[],
          true,
        ),
      ),
    ).toEqual([]);

    // Invisible/bidi/tag/control/lone-surrogate resilient Vietnamese search in filterRedactionItems
    const redactionItems = [
      {
        key: 'r1',
        candidate: makeCandidate({ matchText: '0912\u200B 345 678' }),
        speaker: '\uFEFFAnh\u202E Tu\u200Bấn\u202C',
        excerptText: 'Gọi cho k\u0000ế\uD800 to\u{E0041}án\nđợt một',
        surfaceLabel: 'Bản ghi lời nói',
        kindLabel: 'Số điện thoại',
      },
      {
        key: 'r2',
        candidate: makeCandidate({ kind: 'email', matchText: 'linh@example.org' }),
        speaker: 'Chị Linh',
        excerptText: 'Gửi hợp đồng',
        surfaceLabel: 'Bản ghi lời nói',
        kindLabel: 'Email',
      },
    ];

    expect(
      filterRedactionItems(redactionItems, {
        kind: null,
        bucket: null,
        query: '\uFEFF\u202Etu\u200Ban ke\uD800 toan\u202C dot\tmot',
      }).map((item) => item.key),
    ).toEqual(['r1']);

    // Invisible-only query acts like an empty query
    expect(
      filterRedactionItems(redactionItems, {
        kind: null,
        bucket: null,
        query: '\u200B\uFEFF\u202E\u0000\uD800',
      }).map((item) => item.key),
    ).toEqual(['r1', 'r2']);

    // Invisible/bidi/lone-surrogate resilient Vietnamese search in filterWordFixMatches + runtime guards
    const segmentsById = new Map<string, Pick<TranscriptSegment, 'text' | 'speakerLabel'>>([
      ['s1', { speakerLabel: '\uFEFFChị\u200B Hư\u202Eơng\u202C', text: 'Crôp b\u0000áo\ngiá\uD800 đợt\u{E0020}hai' }],
      ['s2', { speakerLabel: 'Anh Nam', text: 'Crôp hẹn tuần sau' }],
    ]);
    const matches = [
      null,
      { segmentId: '' },
      { segmentId: 's1' },
      { segmentId: 's2' },
    ] as unknown as Array<{ segmentId: string }>;

    expect(
      filterWordFixMatches(matches, segmentsById, '\u200Bhuong\u202E bao\uFEFF gia dot hai\uDC00').map(
        (m) => m.segmentId,
      ),
    ).toEqual(['s1']);

    // Empty or invisible-only query returns valid matches only
    expect(filterWordFixMatches(matches, segmentsById, '\u200B\uFEFF').map((m) => m.segmentId)).toEqual([
      's1',
      's2',
    ]);

    // Non-array matches and null map never throw
    expect(filterWordFixMatches(null as unknown as typeof matches, segmentsById, 'huong')).toEqual([]);
    expect(
      filterWordFixMatches(
        matches,
        null as unknown as ReadonlyMap<string, Pick<TranscriptSegment, 'text' | 'speakerLabel'>>,
        'huong',
      ),
    ).toEqual([]);
  });
});
