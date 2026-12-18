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

type CapacityTone = 'normal' | 'warning' | 'full';

interface CapacitySummary {
  used: number;
  max: number;
  percent: number;
  tone: CapacityTone;
}

export function capacitySummary(used: number, max: number): CapacitySummary {
  const safeMax = Math.max(1, max);
  const clampedUsed = Math.max(0, used);
  const percent = Math.min(100, Math.round((clampedUsed / safeMax) * 100));
  const tone: CapacityTone = clampedUsed >= safeMax ? 'full' : clampedUsed / safeMax >= 0.8 ? 'warning' : 'normal';
  return { used: clampedUsed, max: safeMax, percent, tone };
}

/** Counts Unicode code points (matching server validation such as glossaryTermProblem). */
export function codePointLength(value: string): number {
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
  const cleaned = cleanTemplateText(raw).normalize('NFC');
  const length = codePointLength(cleaned);
  const problem = classifyGlossaryProblem(glossaryTermProblem(cleaned));
  const needle = cleaned.toLowerCase();
  const duplicate =
    cleaned !== '' &&
    existing.some((item) => item.id !== excludeId && cleanTemplateText(item.term).normalize('NFC').toLowerCase() === needle);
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
  const words = foldSearchText(query).split(' ').filter((w) => w !== '');
  if (words.length === 0) return [...terms];
  return terms.filter((item) => {
    const hay = foldSearchText(item.term);
    return words.every((w) => hay.includes(w));
  });
}

export type TemplateStatusFilter = 'all' | 'active' | 'archived';

export function templateCounts(templates: readonly Pick<MinutesTemplateView, 'archived'>[]): {
  total: number;
  active: number;
  archived: number;
} {
  let active = 0;
  let archived = 0;
  for (const tpl of templates) {
    if (tpl.archived) archived += 1;
    else active += 1;
  }
  return { total: templates.length, active, archived };
}

/** Filters minutes templates by archive status and diacritic-folded search across template name and section titles. */
export function filterMinutesTemplates<T extends Pick<MinutesTemplateView, 'name' | 'archived' | 'sections'>>(
  templates: readonly T[],
  filter: { status: TemplateStatusFilter; query: string },
): T[] {
  const words = foldSearchText(filter.query).split(' ').filter((w) => w !== '');
  return templates.filter((tpl) => {
    if (filter.status === 'active' && tpl.archived) return false;
    if (filter.status === 'archived' && !tpl.archived) return false;
    if (words.length === 0) return true;
    const hay = `${foldSearchText(tpl.name)} ${tpl.sections.map((s) => foldSearchText(s.title)).join(' ')}`;
    return words.every((w) => hay.includes(w));
  });
}

function clipUtf16(value: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  let out = '';
  for (const ch of Array.from(value)) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out.trimEnd();
}

/** Builds a create payload for 1-click template duplication: omits section keys, auto-disambiguates active names, and clamps safely to TEMPLATE_NAME_MAX UTF-16 code units. */
export function duplicateTemplatePayload(
  template: Pick<MinutesTemplateView, 'name' | 'sections'>,
  copySuffix: string,
  existingActiveNames: readonly string[] = [],
): { name: string; sections: Array<{ title: string; hint: string }> } {
  const base = cleanTemplateText(template.name);
  const suffix = cleanTemplateText(copySuffix);
  const taken = new Set(existingActiveNames.map((n) => cleanTemplateText(n).toLowerCase()));

  const buildCandidate = (tag: string): string => {
    if (tag === '') return clipUtf16(base, TEMPLATE_NAME_MAX).trim();
    if (tag.length >= TEMPLATE_NAME_MAX - 1) return clipUtf16(tag, TEMPLATE_NAME_MAX).trim();
    const maxBase = TEMPLATE_NAME_MAX - tag.length - 1;
    const clippedBase = clipUtf16(base, maxBase);
    return clippedBase === '' ? tag : `${clippedBase} ${tag}`;
  };

  let name = buildCandidate(suffix);
  if (taken.has(name.toLowerCase())) {
    for (let n = 2; n <= 200; n += 1) {
      const tag = suffix === '' ? `(${n})` : `${suffix} ${n}`;
      const next = buildCandidate(tag);
      if (!taken.has(next.toLowerCase())) {
        name = next;
        break;
      }
    }
  }
  return {
    name,
    sections: template.sections.map((section) => ({ title: section.title, hint: section.hint })),
  };
}

/** Returns the set of section indexes whose cleaned non-empty title collides with another section in the same template. */
export function duplicateSectionTitleIndexes(sections: readonly { title: string }[]): Set<number> {
  const seen = new Map<string, number[]>();
  sections.forEach((section, index) => {
    const cleaned = cleanTemplateText(section.title);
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
