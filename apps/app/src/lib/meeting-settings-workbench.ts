// SPDX-License-Identifier: AGPL-3.0-only
// Pure client-side helpers for the Web Meetings Settings workbench (#9838): capacity meters, diacritic-folded search, client pre-validation for glossary terms, template filtering/duplication,
// and quick personal notice schedule presets. 100% AI-off and zero side effects, shared by the Settings components and their unit tests.
import {
  TEMPLATE_NAME_MAX,
  cleanTemplateText,
  glossaryTermProblem,
  type GlossaryTermView,
  type MinutesTemplateView,
} from '@ludy/kernel-contract';
import { foldSearchText } from './meeting-series-workbench.ts';

export const GLOSSARY_SEARCH_THRESHOLD = 5;
export const TEMPLATES_SEARCH_THRESHOLD = 4;

// Quick time presets in minutes from midnight: Morning (06:30..08:30) and Weekly Monday (07:30..09:00).
export const MORNING_NOTICE_PRESETS = [390, 420, 450, 480, 510] as const;
export const WEEKLY_NOTICE_PRESETS = [450, 480, 510, 540] as const;

const MAX_SEARCH_QUERY_TOKENS = 20;
const SEARCH_LINE_BREAK_RE = /[\r\n\t\v\f\u0085\p{Zl}\p{Zp}]+/gu;
const SEARCH_INVISIBLE_RE =
  /(?:[\p{Cc}\p{Cf}\u115F\u1160\u180E\u2800\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|\u034F|\u180B|\u180C|\u180D)+/gu;
const VALID_TEMPLATE_STATUS_FILTERS: ReadonlySet<string> = new Set<string>(
  ['all', 'active', 'archived'] satisfies readonly TemplateStatusFilter[],
);
const GRAPHEME_SEGMENTER = new Intl.Segmenter('und', { granularity: 'grapheme' });

function stripLoneSurrogates(value: string): string {
  let out = '';
  let sliceStart = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      out += value.slice(sliceStart, i);
      sliceStart = i + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += value.slice(sliceStart, i);
      sliceStart = i + 1;
    }
  }
  if (sliceStart === 0) return value;
  return out + value.slice(sliceStart);
}

function sanitizeForSearch(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  return foldSearchText(
    stripLoneSurrogates(value)
      .replace(SEARCH_LINE_BREAK_RE, ' ')
      .replace(SEARCH_INVISIBLE_RE, ''),
  );
}

function tokenizeSearchQuery(query: unknown): string[] {
  const folded = sanitizeForSearch(query);
  if (folded === '') return [];
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const word of folded.split(' ')) {
    if (word === '' || seen.has(word)) continue;
    seen.add(word);
    tokens.push(word);
    if (tokens.length >= MAX_SEARCH_QUERY_TOKENS) break;
  }
  return tokens;
}

type CapacityTone = 'normal' | 'warning' | 'full';

interface CapacitySummary {
  used: number;
  max: number;
  percent: number;
  tone: CapacityTone;
}

export function capacitySummary(used: number, max: number): CapacitySummary {
  const safeMax = Number.isFinite(max) && max >= 1 ? Math.floor(max) : 1;
  const clampedUsed = Number.isFinite(used) && used > 0 ? Math.floor(used) : 0;
  const percent = clampedUsed === 0 ? 0 : Math.min(100, Math.round((clampedUsed / safeMax) * 100));
  const tone: CapacityTone = clampedUsed >= safeMax ? 'full' : clampedUsed / safeMax >= 0.8 ? 'warning' : 'normal';
  return { used: clampedUsed, max: safeMax, percent, tone };
}

/** Counts Unicode code points (matching server validation such as glossaryTermProblem). */
export function codePointLength(value: string): number {
  if (typeof value !== 'string' || value === '') return 0;
  return Array.from(value).length;
}

type GlossaryProblemKind = 'empty' | 'too_long' | 'control' | 'no_letter' | 'address' | 'too_many_digits';

function classifyGlossaryProblem(problem: string | null): GlossaryProblemKind | null {
  if (problem === null) return null;
  if (problem.includes('empty')) return 'empty';
  if (problem.includes('invisible')) return 'control';
  if (problem.includes('characters')) return 'too_long';
  if (problem.includes('letter')) return 'no_letter';
  if (problem.includes('email')) return 'address';
  if (problem.includes('digits')) return 'too_many_digits';
  return 'control';
}

interface GlossaryDraftAssessment {
  cleaned: string;
  length: number;
  problem: GlossaryProblemKind | null;
  duplicate: boolean;
  canSubmit: boolean;
}

/** Pre-validates a glossary term draft using the contract's exact cleaning and problem rules plus case-insensitive duplicate detection. */
export function assessGlossaryDraft(
  raw: string,
  existing: readonly Pick<GlossaryTermView, 'id' | 'term'>[],
  excludeId?: string,
): GlossaryDraftAssessment {
  const rawText = typeof raw === 'string' ? raw : '';
  const cleaned = cleanTemplateText(rawText).normalize('NFC');
  const length = codePointLength(cleaned);
  const problem = classifyGlossaryProblem(glossaryTermProblem(cleaned));
  const needle = cleaned.toLowerCase();
  const normalizedExcludeId = typeof excludeId === 'string' ? excludeId.trim().toLowerCase() : '';
  const hasExcludeId = normalizedExcludeId !== '';
  let duplicate = false;
  if (cleaned !== '' && Array.isArray(existing)) {
    for (const item of existing) {
      if (!item || typeof item !== 'object' || typeof item.term !== 'string') continue;
      const normalizedItemId = typeof item.id === 'string' ? item.id.trim().toLowerCase() : '';
      if (hasExcludeId && normalizedItemId === normalizedExcludeId) continue;
      if (cleanTemplateText(item.term).normalize('NFC').toLowerCase() === needle) {
        duplicate = true;
        break;
      }
    }
  }
  return {
    cleaned,
    length,
    problem,
    duplicate,
    canSubmit: problem === null && !duplicate,
  };
}

/** Diacritic-folded multi-word search over glossary terms. Empty query keeps all terms. */
export function filterGlossaryTerms<T extends Pick<GlossaryTermView, 'term'>>(terms: readonly T[], query: string): T[] {
  if (!Array.isArray(terms)) return [];
  const words = tokenizeSearchQuery(query);
  if (words.length === 0) {
    return terms.filter((item) => Boolean(item) && typeof item === 'object' && typeof item.term === 'string');
  }
  return terms.filter((item) => {
    if (!item || typeof item !== 'object' || typeof item.term !== 'string') return false;
    const hay = sanitizeForSearch(item.term);
    return words.every((w) => hay.includes(w));
  });
}

export type TemplateStatusFilter = 'all' | 'active' | 'archived';

export function templateCounts(templates: readonly Pick<MinutesTemplateView, 'archived'>[]): {
  total: number;
  active: number;
  archived: number;
} {
  if (!Array.isArray(templates)) return { total: 0, active: 0, archived: 0 };
  let active = 0;
  let archived = 0;
  for (const tpl of templates) {
    if (!tpl || typeof tpl !== 'object') continue;
    if (tpl.archived) archived += 1;
    else active += 1;
  }
  return { total: active + archived, active, archived };
}

/** Filters minutes templates by archive status and diacritic-folded search across template name and section titles. */
export function filterMinutesTemplates<T extends Pick<MinutesTemplateView, 'name' | 'archived' | 'sections'>>(
  templates: readonly T[],
  filter: { status: TemplateStatusFilter; query: string },
): T[] {
  if (!Array.isArray(templates) || !filter || typeof filter !== 'object') return [];
  const status = filter.status;
  if (typeof status !== 'string' || !VALID_TEMPLATE_STATUS_FILTERS.has(status)) return [];
  const words = tokenizeSearchQuery(filter.query);
  return templates.filter((tpl) => {
    if (!tpl || typeof tpl !== 'object') return false;
    const isArchived = Boolean(tpl.archived);
    if (status === 'active' && isArchived) return false;
    if (status === 'archived' && !isArchived) return false;
    if (words.length === 0) return true;
    const sections: readonly MinutesTemplateView['sections'][number][] = Array.isArray(tpl.sections) ? tpl.sections : [];
    const sectionParts: string[] = [];
    for (const section of sections) {
      if (!section || typeof section !== 'object' || typeof section.title !== 'string') continue;
      const cleaned = sanitizeForSearch(section.title);
      if (cleaned !== '') sectionParts.push(cleaned);
    }
    const hay = `${sanitizeForSearch(tpl.name)} ${sectionParts.join(' ')}`;
    return words.every((w) => hay.includes(w));
  });
}

function clipUtf16(value: string, maxUnits: number): string {
  if (typeof value !== 'string' || value === '' || !Number.isFinite(maxUnits) || maxUnits <= 0) return '';
  const limit = Math.floor(maxUnits);
  if (limit <= 0) return '';
  const normalized = stripLoneSurrogates(value).normalize('NFC');
  let out = '';
  for (const { segment } of GRAPHEME_SEGMENTER.segment(normalized)) {
    if (out.length + segment.length > limit) break;
    out += segment;
  }
  return out.trimEnd();
}

/** Builds a create payload for 1-click template duplication: omits section keys, auto-disambiguates active names, and clamps safely to TEMPLATE_NAME_MAX UTF-16 code units. */
export function duplicateTemplatePayload(
  template: Pick<MinutesTemplateView, 'name' | 'sections'>,
  copySuffix: string,
  existingActiveNames: readonly string[] = [],
): { name: string; sections: Array<{ title: string; hint: string }> } {
  const base = cleanTemplateText(typeof template?.name === 'string' ? template.name : '').normalize('NFC');
  const suffix = cleanTemplateText(typeof copySuffix === 'string' ? copySuffix : '').normalize('NFC');
  const taken = new Set<string>();
  if (Array.isArray(existingActiveNames)) {
    for (const rawName of existingActiveNames) {
      if (typeof rawName !== 'string') continue;
      const cleaned = cleanTemplateText(rawName).normalize('NFC');
      if (cleaned !== '') taken.add(cleaned.toLowerCase());
    }
  }

  const buildCandidate = (tag: string): string => {
    if (tag === '') return clipUtf16(base, TEMPLATE_NAME_MAX).trim();
    if (tag.length >= TEMPLATE_NAME_MAX - 1) return clipUtf16(tag, TEMPLATE_NAME_MAX).trim();
    const maxBase = TEMPLATE_NAME_MAX - tag.length - 1;
    const clippedBase = clipUtf16(base, maxBase);
    return clippedBase === '' ? tag : `${clippedBase} ${tag}`;
  };

  let name = buildCandidate(suffix);
  if (name === '' || taken.has(name.toLowerCase())) {
    const start = name === '' && suffix === '' ? 1 : 2;
    for (let n = start; n <= 200; n += 1) {
      const num = String(n);
      const trimmedSuffix = suffix === '' ? '' : clipUtf16(suffix, TEMPLATE_NAME_MAX - num.length - 1).trim();
      const tag = trimmedSuffix === '' ? `(${n})` : `${trimmedSuffix} ${n}`;
      const next = buildCandidate(tag);
      if (next !== '' && !taken.has(next.toLowerCase())) {
        name = next;
        break;
      }
    }
  }
  if (name === '') name = '(1)';

  const sections = Array.isArray(template?.sections)
    ? template.sections
        .filter((section): section is MinutesTemplateView['sections'][number] => Boolean(section) && typeof section === 'object')
        .map((section) => ({
          title: cleanTemplateText(typeof section.title === 'string' ? section.title : '').normalize('NFC'),
          hint: cleanTemplateText(typeof section.hint === 'string' ? section.hint : '').normalize('NFC'),
        }))
    : [];

  return {
    name,
    sections,
  };
}

/** Returns the set of section indexes whose cleaned non-empty title collides with another section in the same template. */
export function duplicateSectionTitleIndexes(sections: readonly { title: string }[]): Set<number> {
  if (!Array.isArray(sections)) return new Set<number>();
  const seen = new Map<string, number[]>();
  sections.forEach((section, index) => {
    if (!section || typeof section !== 'object' || typeof section.title !== 'string') return;
    const cleaned = cleanTemplateText(section.title).normalize('NFC');
    if (cleaned === '') return;
    const list = seen.get(cleaned);
    if (list) list.push(index);
    else seen.set(cleaned, [index]);
  });
  const duplicates = new Set<number>();
  for (const indexes of seen.values()) {
    if (indexes.length > 1) {
      for (const index of indexes) duplicates.add(index);
    }
  }
  return duplicates;
}
