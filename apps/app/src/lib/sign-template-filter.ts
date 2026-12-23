// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic Vietnamese diacritic-aware search, quick filter chips,
// sorting, and AI-off SME quick-match helpers for /sign/templates (Slice 92, #8969).

export const TEMPLATE_QUICK_FILTERS = ['all', 'active', 'direct_link', 'multi_doc', 'archived'] as const;
export type TemplateQuickFilter = (typeof TEMPLATE_QUICK_FILTERS)[number];

export const TEMPLATE_SORT_MODES = ['newest', 'name_asc', 'roles_desc'] as const;
export type TemplateSortMode = (typeof TEMPLATE_SORT_MODES)[number];

export const TEMPLATE_QUICK_MATCH_INTENTS = [
  'acceptance',
  'nda',
  'service',
  'employment',
  'liquidation',
  'contractor',
] as const;
export type TemplateQuickMatchIntent = (typeof TEMPLATE_QUICK_MATCH_INTENTS)[number];

export interface TemplateFilterableItem {
  readonly id: string;
  readonly title: string;
  readonly description: string | null;
  readonly status: 'draft' | 'active' | 'archived';
  readonly documentCount?: number | undefined;
  readonly roleCount: number;
  readonly directLink: { readonly enabled: boolean } | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly roleLabels?: readonly string[] | undefined;
}

export interface FilterAndSortTemplatesOptions {
  readonly query: string;
  readonly filter: TemplateQuickFilter;
  readonly sort: TemplateSortMode;
  readonly pinnedTemplateId?: string | null | undefined;
}

export interface TemplateQuickMatchResult<T extends TemplateFilterableItem = TemplateFilterableItem> {
  readonly template: T;
  readonly intentKey: TemplateQuickMatchIntent;
}

const SME_INTENT_RULES: ReadonlyArray<{
  readonly intentKey: TemplateQuickMatchIntent;
  readonly triggers: readonly string[];
}> = [
  {
    intentKey: 'acceptance',
    triggers: ['nghiem thu', 'ban giao', 'bien ban', 'acceptance', 'handover'],
  },
  {
    intentKey: 'nda',
    triggers: ['nda', 'bao mat', 'khong tiet lo', 'confidential'],
  },
  {
    intentKey: 'service',
    triggers: ['dich vu', 'cung cap', 'tu van', 'bao gia', 'service'],
  },
  {
    intentKey: 'employment',
    triggers: ['lao dong', 'hdld', 'thu viec', 'nhan su', 'employment'],
  },
  {
    intentKey: 'liquidation',
    triggers: ['thanh ly', 'cham dut', 'liquidation', 'termination'],
  },
  {
    intentKey: 'contractor',
    triggers: ['cong tac vien', 'ctv', 'khoan viec', 'freelance', 'contractor'],
  },
];

/**
 * Folds Vietnamese text for diacritic-insensitive search: maps đ/Đ -> d,
 * strips Unicode combining marks (NFD), lowercases, and collapses whitespace.
 */
export function foldVietnameseText(input: string): string {
  return input
    .replace(/[đĐ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function matchesQuickFilter(item: TemplateFilterableItem, filter: TemplateQuickFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'active':
      return item.status === 'active';
    case 'direct_link':
      return Boolean(item.directLink?.enabled);
    case 'multi_doc':
      return (item.documentCount ?? 1) > 1;
    case 'archived':
      return item.status === 'archived';
  }
}

function parseTimestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function compareNewest(a: TemplateFilterableItem, b: TemplateFilterableItem): number {
  const updatedDiff = parseTimestamp(b.updatedAt || b.createdAt) - parseTimestamp(a.updatedAt || a.createdAt);
  if (updatedDiff !== 0) return updatedDiff;
  const createdDiff = parseTimestamp(b.createdAt) - parseTimestamp(a.createdAt);
  if (createdDiff !== 0) return createdDiff;
  return a.id.localeCompare(b.id);
}

function searchableTextForItem(item: TemplateFilterableItem): string {
  const parts: string[] = [item.title];
  if (item.description) parts.push(item.description);
  if (item.roleLabels && item.roleLabels.length > 0) {
    parts.push(...item.roleLabels);
  }
  return foldVietnameseText(parts.join(' '));
}

export function computeTemplateFilterCounts(
  items: readonly TemplateFilterableItem[],
): Record<TemplateQuickFilter, number> {
  const counts: Record<TemplateQuickFilter, number> = {
    all: items.length,
    active: 0,
    direct_link: 0,
    multi_doc: 0,
    archived: 0,
  };
  for (const item of items) {
    if (item.status === 'active') counts.active += 1;
    if (item.directLink?.enabled) counts.direct_link += 1;
    if ((item.documentCount ?? 1) > 1) counts.multi_doc += 1;
    if (item.status === 'archived') counts.archived += 1;
  }
  return counts;
}

export function filterAndSortTemplates<T extends TemplateFilterableItem>(
  items: readonly T[],
  options: FilterAndSortTemplatesOptions,
): T[] {
  const foldedQuery = foldVietnameseText(options.query);
  const queryTokens = foldedQuery ? foldedQuery.split(' ') : [];
  const filtersAtDefaults = options.filter === 'all' && queryTokens.length === 0;
  const pinnedId = options.pinnedTemplateId ?? null;

  const filtered = items.filter((item) => {
    if (filtersAtDefaults && pinnedId && item.id === pinnedId) {
      return true;
    }
    if (!matchesQuickFilter(item, options.filter)) {
      return false;
    }
    if (queryTokens.length === 0) {
      return true;
    }
    const haystack = searchableTextForItem(item);
    return queryTokens.every((token) => haystack.includes(token));
  });

  const sorted = [...filtered];
  sorted.sort((a, b) => {
    if (options.sort === 'name_asc') {
      const foldedDiff = foldVietnameseText(a.title).localeCompare(foldVietnameseText(b.title), 'vi');
      if (foldedDiff !== 0) return foldedDiff;
      const rawDiff = a.title.localeCompare(b.title, 'vi');
      if (rawDiff !== 0) return rawDiff;
      return a.id.localeCompare(b.id);
    }
    if (options.sort === 'roles_desc') {
      const roleDiff = b.roleCount - a.roleCount;
      if (roleDiff !== 0) return roleDiff;
      return compareNewest(a, b);
    }
    return compareNewest(a, b);
  });

  return sorted;
}

/**
 * 100% deterministic (zero LLM cost, AI-off safe) intent matcher mapping common
 * Vietnam SME template queries to the best matching template in the org's library.
 */
export function suggestTemplateQuickMatch<T extends TemplateFilterableItem>(
  items: readonly T[],
  query: string,
): TemplateQuickMatchResult<T> | null {
  const foldedQuery = foldVietnameseText(query);
  if (foldedQuery.length < 2 || items.length === 0) {
    return null;
  }

  const matchedRule = SME_INTENT_RULES.find((rule) =>
    rule.triggers.some((trigger) => foldedQuery.includes(trigger) || (foldedQuery.length >= 3 && trigger.includes(foldedQuery))),
  );
  if (!matchedRule) {
    return null;
  }

  let bestItem: T | null = null;
  let bestScore = 0;

  for (const item of items) {
    const foldedTitle = foldVietnameseText(item.title);
    const foldedRest = foldVietnameseText(
      [item.description ?? '', ...(item.roleLabels ?? [])].join(' '),
    );

    let score = 0;
    for (const trigger of matchedRule.triggers) {
      if (foldedTitle.includes(trigger)) {
        score += 10;
      } else if (foldedRest.includes(trigger)) {
        score += 5;
      }
    }
    if (score === 0) continue;

    if (foldedTitle.includes(foldedQuery)) {
      score += 4;
    }
    if (item.status === 'active') {
      score += 2;
    } else if (item.status === 'draft') {
      score += 1;
    }

    if (
      bestItem === null ||
      score > bestScore ||
      (score === bestScore && compareNewest(item, bestItem) < 0)
    ) {
      bestItem = item;
      bestScore = score;
    }
  }

  if (!bestItem) {
    return null;
  }

  return {
    template: bestItem,
    intentKey: matchedRule.intentKey,
  };
}

export const RECENT_TEMPLATES_LIMIT = 4;

const REUSABLE_TEMPLATE_ENVELOPE_STATUSES: ReadonlySet<string> = new Set([
  'draft',
  'sent',
  'in_progress',
  'completed',
]);

const EXCLUDED_TEMPLATE_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'hr_contract',
  'meeting_minutes',
  'external_archived',
  'crm_quote',
  'crm_order',
  'project_acceptance',
]);

/**
 * Selects the top N (default 4) non-archived templates ordered by most recent update
 * for the Template Picker "Recent" ("Dùng gần đây") quick strip (#12008).
 */
export function selectRecentTemplates<T extends TemplateFilterableItem>(
  items: readonly T[],
  limit = RECENT_TEMPLATES_LIMIT,
): T[] {
  const safeLimit = Math.max(0, Math.floor(limit));
  if (safeLimit === 0 || items.length === 0) return [];
  return items
    .filter((item) => item.status !== 'archived')
    .sort(compareNewest)
    .slice(0, safeLimit);
}

/**
 * Whether an envelope can be converted in 1 click into a PII-stripped reusable template (#12008).
 * Allowed for writers on draft, sent, in_progress, or completed non-confidential, non-archived-external envelopes.
 */
export function isSaveAsReusableTemplateEligible(input: {
  status: string | null | undefined;
  sourceKind: string | null | undefined;
  canWrite: boolean;
}): boolean {
  if (!input.canWrite) return false;
  if (!input.status || !REUSABLE_TEMPLATE_ENVELOPE_STATUSES.has(input.status)) return false;
  if (input.sourceKind && EXCLUDED_TEMPLATE_SOURCE_KINDS.has(input.sourceKind)) return false;
  return true;
}
