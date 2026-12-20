// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for meeting-settings-workbench hardening (#10839): finite capacity bounds,
// case-insensitive excludeId, Vietnamese NFC dedup/clipping, Unicode search hygiene, and fail-closed filters.
import { describe, expect, it } from 'vitest';
import {
  TEMPLATE_NAME_MAX,
  type GlossaryTermView,
  type MinutesTemplateView,
} from '@ludy/kernel-contract';
import {
  assessGlossaryDraft,
  capacitySummary,
  codePointLength,
  duplicateSectionTitleIndexes,
  duplicateTemplatePayload,
  filterGlossaryTerms,
  filterMinutesTemplates,
  templateCounts,
  type TemplateStatusFilter,
} from '../src/lib/meeting-settings-workbench.ts';

const at = '2026-12-20T00:00:00.000Z';

const term = (id: string, value: string): GlossaryTermView => ({
  id,
  term: value,
  createdAt: at,
  updatedAt: at,
});

const tpl = (
  id: string,
  name: string,
  sections: Array<{ title: string; hint: string }>,
  archived = false,
): MinutesTemplateView => ({
  id,
  name,
  sections: sections.map((section, i) => ({ key: `s${i + 1}`, title: section.title, hint: section.hint })),
  archived,
  createdAt: at,
  updatedAt: at,
});

describe('meeting-settings-workbench hardening (#10839)', () => {
  describe('capacitySummary finite integer bounds', () => {
    it('sanitizes NaN, Infinity, -Infinity, negative values, -0, and fractional inputs fail-closed', () => {
      expect(capacitySummary(Number.NaN, 60)).toEqual({ used: 0, max: 60, percent: 0, tone: 'normal' });
      expect(capacitySummary(Number.POSITIVE_INFINITY, 60)).toEqual({ used: 0, max: 60, percent: 0, tone: 'normal' });
      expect(capacitySummary(Number.NEGATIVE_INFINITY, 60)).toEqual({ used: 0, max: 60, percent: 0, tone: 'normal' });
      expect(capacitySummary(10, Number.NaN)).toEqual({ used: 10, max: 1, percent: 100, tone: 'full' });
      expect(capacitySummary(10, Number.POSITIVE_INFINITY)).toEqual({ used: 10, max: 1, percent: 100, tone: 'full' });
      expect(capacitySummary(10, Number.NEGATIVE_INFINITY)).toEqual({ used: 10, max: 1, percent: 100, tone: 'full' });
      expect(capacitySummary(0, 0)).toEqual({ used: 0, max: 1, percent: 0, tone: 'normal' });
      expect(capacitySummary(-5, -10)).toEqual({ used: 0, max: 1, percent: 0, tone: 'normal' });
      expect(capacitySummary(0.9, 0.5)).toEqual({ used: 0, max: 1, percent: 0, tone: 'normal' });
      expect(capacitySummary(47.9, 60.8)).toEqual({ used: 47, max: 60, percent: 78, tone: 'normal' });
      expect(capacitySummary(48.7, 60.9)).toEqual({ used: 48, max: 60, percent: 80, tone: 'warning' });
    });

    it('never produces negative zero for used or percent', () => {
      const summary = capacitySummary(-0, 60);
      expect(Object.is(summary.used, 0)).toBe(true);
      expect(Object.is(summary.percent, 0)).toBe(true);
      expect(summary).toEqual({ used: 0, max: 60, percent: 0, tone: 'normal' });
    });

    it('guards non-string input in codePointLength', () => {
      expect(codePointLength(null as unknown as string)).toBe(0);
      expect(codePointLength(undefined as unknown as string)).toBe(0);
    });
  });

  describe('assessGlossaryDraft case-insensitive excludeId and malformed input resilience', () => {
    it('matches excludeId case-insensitively with surrounding whitespace so self-edits never false-collide', () => {
      const uuid = '550e8400-e29b-41d4-a716-446655440000';
      const existing = [
        term(uuid, 'MISA AMIS'),
        term('  660E8400-E29B-41D4-A716-446655440001  ', 'Định mức'),
      ];

      expect(assessGlossaryDraft('misa amis', existing, `  ${uuid.toUpperCase()}  `)).toMatchObject({
        problem: null,
        duplicate: false,
        canSubmit: true,
      });
      expect(assessGlossaryDraft('Định mức', existing, '660e8400-e29b-41d4-a716-446655440001')).toMatchObject({
        problem: null,
        duplicate: false,
        canSubmit: true,
      });
      // Still flags a collision against a different term id.
      expect(assessGlossaryDraft('Định mức', existing, uuid.toUpperCase())).toMatchObject({
        problem: null,
        duplicate: true,
        canSubmit: false,
      });
    });

    it('guards non-string raw input and skips malformed entries in existing', () => {
      const malformedExisting = [
        null,
        undefined,
        {},
        { id: 'bad-term', term: 123 },
        { id: 99, term: 'MISA AMIS' },
        term('t1', 'Định mức'),
      ] as unknown as GlossaryTermView[];

      expect(assessGlossaryDraft(null as unknown as string, malformedExisting)).toEqual({
        cleaned: '',
        length: 0,
        problem: 'empty',
        duplicate: false,
        canSubmit: false,
      });
      expect(assessGlossaryDraft('MISA AMIS', malformedExisting, '   ')).toMatchObject({
        problem: null,
        duplicate: true,
        canSubmit: false,
      });
      expect(assessGlossaryDraft('Ludy OS', null as unknown as GlossaryTermView[])).toMatchObject({
        problem: null,
        duplicate: false,
        canSubmit: true,
      });
    });
  });

  describe('duplicateTemplatePayload and duplicateSectionTitleIndexes NFC normalization and grapheme-safe clipping', () => {
    it('disambiguates Vietnamese NFD vs NFC template names in both directions', () => {
      const nfdName = 'Họp tuần'.normalize('NFD');
      const nfdSuffix = '(Bản sao)'.normalize('NFD');
      const nfcName = 'Họp tuần'.normalize('NFC');
      const nfcSuffix = '(Bản sao)'.normalize('NFC');

      const fromNfd = duplicateTemplatePayload(
        tpl('1', nfdName, [{ title: 'Kết quả'.normalize('NFD'), hint: 'Tóm tắt'.normalize('NFD') }]),
        nfdSuffix,
        [`${nfcName} ${nfcSuffix}`],
      );
      expect(fromNfd.name).toBe(`${nfcName} ${nfcSuffix} 2`);
      expect(fromNfd.name).toBe(fromNfd.name.normalize('NFC'));

      const fromNfc = duplicateTemplatePayload(
        tpl('2', nfcName, [{ title: 'Kết quả', hint: 'Tóm tắt' }]),
        nfcSuffix,
        [`${nfdName} ${nfdSuffix}`],
      );
      expect(fromNfc.name).toBe(`${nfcName} ${nfcSuffix} 2`);
    });

    it('clips long Vietnamese NFD names and non-precomposable combining clusters without splitting diacritics', () => {
      const longNfd = 'ế'.normalize('NFD').repeat(TEMPLATE_NAME_MAX);
      const copy = duplicateTemplatePayload(
        tpl('1', longNfd, [{ title: 'Mục 1', hint: '' }]),
        '(Bản sao)'.normalize('NFD'),
      );
      expect(copy.name.length).toBeLessThanOrEqual(TEMPLATE_NAME_MAX);
      expect(copy.name).toBe(copy.name.normalize('NFC'));
      expect(copy.name.endsWith('(Bản sao)')).toBe(true);
      expect(/\p{M}/u.test(copy.name)).toBe(false);

      // Non-precomposable base + combining acute ('q\u0301', 2 UTF-16 units in NFC) with odd maxBase = 73.
      const combiningCluster = 'q\u0301';
      const longCombining = combiningCluster.repeat(45);
      const combiningCopy = duplicateTemplatePayload(
        tpl('2', longCombining, [{ title: 'Mục 1', hint: '' }]),
        '(Copy)',
      );
      expect(combiningCopy.name.length).toBeLessThanOrEqual(TEMPLATE_NAME_MAX);
      expect(combiningCopy.name.endsWith(' (Copy)')).toBe(true);
      const clippedPart = combiningCopy.name.slice(0, -' (Copy)'.length);
      expect(clippedPart).toBe(combiningCluster.repeat(36));
      expect(clippedPart.endsWith('q')).toBe(false);
    });

    it('cleans and NFC-normalizes duplicated section titles and hints and never emits an empty name', () => {
      const dirtySource = tpl('1', '   \u200B\u202E   ', [
        {
          title: '  Ke\u0302\u0301t\u202E   qua\u0309\u0000\uD800  ',
          hint: '  Ghi\u200B chu\u0301\nquan\t tro\u0323ng\uDC00  ',
        },
      ]);
      const payload = duplicateTemplatePayload(dirtySource, '  \u200B  ');
      expect(payload.name).toBe('(1)');
      expect(payload.sections).toEqual([
        {
          title: 'Kết quả',
          hint: 'Ghi chú quan trọng',
        },
      ]);

      // Colliding fallback tags advance deterministically.
      const second = duplicateTemplatePayload(dirtySource, '', ['(1)', '(2)']);
      expect(second.name).toBe('(3)');

      // Oversized colliding suffix still disambiguates within TEMPLATE_NAME_MAX.
      const edgeSuffix = 'S'.repeat(TEMPLATE_NAME_MAX - 1);
      const disambiguatedEdge = duplicateTemplatePayload(
        tpl('2', 'Giao ban', [{ title: 'Mục 1', hint: '' }]),
        edgeSuffix,
        [edgeSuffix],
      );
      expect(disambiguatedEdge.name).not.toBe(edgeSuffix);
      expect(disambiguatedEdge.name.length).toBeLessThanOrEqual(TEMPLATE_NAME_MAX);
      expect(disambiguatedEdge.name.endsWith(' 2')).toBe(true);
    });

    it('detects NFD vs NFC duplicate section titles while preserving exact-case semantics', () => {
      const dupes = duplicateSectionTitleIndexes([
        { title: 'Kết quả'.normalize('NFC') },
        { title: 'kết quả'.normalize('NFC') },
        { title: '  Kết   quả '.normalize('NFD') },
        { title: 'Rủi ro' },
        { title: 'Ru\u0309i\u202E ro' },
        null as unknown as { title: string },
        { title: 123 as unknown as string },
      ]);
      expect([...dupes]).toEqual([0, 2, 3, 4]);
      expect(dupes.has(1)).toBe(false);
      expect(duplicateSectionTitleIndexes(null as unknown as Array<{ title: string }>).size).toBe(0);
    });
  });

  describe('Unicode-safe, token-bounded search and fail-closed status filter', () => {
    it('scrubs Cc, Cf, bidi overrides, and lone surrogates across glossary search query and items', () => {
      const terms = [
        term('1', 'Đ\u202Eịnh mức\u200B chi\u0000 phí\uD800'),
        term('2', 'Hóa\nđơn\tđiện tử'),
        term('3', 'MISA AMIS'),
      ];

      expect(filterGlossaryTerms(terms, '\u202Edi\u200Bnh \u0000muc\uDC00').map((x) => x.id)).toEqual(['1']);
      expect(filterGlossaryTerms(terms, 'hoa\ndon\tdien').map((x) => x.id)).toEqual(['2']);
      // Query containing only invisible/control/lone-surrogate characters acts as empty query.
      expect(filterGlossaryTerms(terms, '\u200B\u202E\u0000\uDC00\uD800')).toHaveLength(3);
      // Separated lone surrogates cannot coalesce into a synthetic pair after invisible stripping.
      expect(filterGlossaryTerms(terms, '\uD800\u200B\uDC00')).toHaveLength(3);
      // Malformed glossary entries are skipped uniformly on empty and non-empty queries.
      const dirtyTerms = [null, undefined, { id: 'bad', term: 42 }, ...terms] as unknown as GlossaryTermView[];
      expect(filterGlossaryTerms(dirtyTerms, '')).toHaveLength(3);
      expect(filterGlossaryTerms(dirtyTerms, 'misa')).toHaveLength(1);
    });

    it('caps query matching to the first 20 unique folded words', () => {
      const baseWords = Array.from({ length: 20 }, (_, i) => `w${i + 1}`);
      const matchingTerm = term('1', baseWords.join(' '));
      const nonMatchingTerm = term('2', 'other');

      // Duplicate tokens do not consume the 20-token budget.
      const repeatedQuery = `${'w1 '.repeat(50)}w20`;
      expect(filterGlossaryTerms([matchingTerm, nonMatchingTerm], repeatedQuery).map((x) => x.id)).toEqual(['1']);

      // The 21st distinct token is ignored because the cap is 20 unique tokens.
      const oversizedQuery = [...baseWords, 'unmatched21', 'unmatched22'].join(' ');
      expect(filterGlossaryTerms([matchingTerm, nonMatchingTerm], oversizedQuery).map((x) => x.id)).toEqual(['1']);

      const matchingTpl = tpl('t1', baseWords.join(' '), [{ title: 'Mục 1', hint: '' }]);
      expect(
        filterMinutesTemplates([matchingTpl], { status: 'all', query: oversizedQuery }).map((x) => x.id),
      ).toEqual(['t1']);
    });

    it('fails closed on unknown filter.status and guards missing/non-array tpl.sections', () => {
      const list = [
        tpl('1', 'Giao\u202E ban\u200B tuần', [{ title: 'Kết quả\u0000', hint: '' }], false),
        {
          id: '2',
          name: 'Họp khách hàng',
          sections: undefined as unknown as MinutesTemplateView['sections'],
          archived: false,
          createdAt: at,
          updatedAt: at,
        },
        {
          id: '3',
          name: 'Mẫu cũ',
          sections: 'not-an-array' as unknown as MinutesTemplateView['sections'],
          archived: true,
          createdAt: at,
          updatedAt: at,
        },
      ];

      expect(
        filterMinutesTemplates(list, { status: 'invalid' as TemplateStatusFilter, query: '' }),
      ).toEqual([]);
      expect(
        filterMinutesTemplates(list, { status: '' as TemplateStatusFilter, query: '' }),
      ).toEqual([]);
      expect(
        filterMinutesTemplates(list, { status: 'ALL' as TemplateStatusFilter, query: '' }),
      ).toEqual([]);
      expect(
        filterMinutesTemplates(list, { status: 'all', query: 'khach hang' }).map((x) => x.id),
      ).toEqual(['2']);
      expect(
        filterMinutesTemplates(list, { status: 'active', query: '\u200Bgiao\uD800 ban ket qua' }).map((x) => x.id),
      ).toEqual(['1']);
      expect(
        filterMinutesTemplates(list, { status: 'archived', query: 'mau cu' }).map((x) => x.id),
      ).toEqual(['3']);
      expect(templateCounts(null as unknown as MinutesTemplateView[])).toEqual({
        total: 0,
        active: 0,
        archived: 0,
      });
    });
  });
});
