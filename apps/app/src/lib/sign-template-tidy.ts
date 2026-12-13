// SPDX-License-Identifier: AGPL-3.0-only
// Template library tidy-up (eSign Slice 80, #8502): deterministic flags for the templates page. A template is flagged
// when it was not used in the chosen window, when few of its contracts finish (under 50% with 3 or more sends), when its
// title is close to another template's (Vietnamese diacritics folded), or when a signing role has no signature field
// (the per-role check of Slice 74, computed by the panel). Every flag works with AI off; the person decides what to
// archive, one template at a time.
import { Decimal } from '@ludy/l10n-vn';
import type { SignAnalyticsSummaryResult, SignAnalyticsWindowDays } from '@ludy/kernel-contract';

/** The most templates the title comparison looks at (n squared pairs stay small); the panel says when it cut. */
export const TIDY_COMPARE_CAP = 300;
/** Templates read per status (active, draft): the list endpoint's own maximum page. */
export const TIDY_LIST_LIMIT = 100;
/** Templates whose roles and fields are read for the signature check (one detail read each). */
export const TIDY_ROLE_CHECK_CAP = 30;
/** Low completion: fewer than this percent of the finished contracts were signed... */
export const TIDY_LOW_COMPLETION_PCT = '50';
/**
 * ...among at least this many finished contracts (signed, declined or expired), so one declined contract never
 * flags a template and contracts still out for signing never count as failures (#8552).
 */
export const TIDY_LOW_COMPLETION_MIN_SENDS = 3;
/** Near duplicate: token Jaccard similarity at or above this... */
export const TIDY_NEAR_DUPLICATE_JACCARD = 0.75;
/** ...or every token of the shorter title is in the longer one, when the shorter has at least this many tokens. */
export const TIDY_NEAR_DUPLICATE_MIN_CONTAINED_TOKENS = 3;
export const TIDY_WINDOWS = [90, 365] as const satisfies readonly SignAnalyticsWindowDays[];

/** Prefix of every query the tidy panel keeps: its template list and its per-template role check. */
export const TIDY_QUERY_KEY = ['sign', 'templates', 'tidy'] as const;

/**
 * Query keys a template change refreshes on the templates page: the list, everything the tidy panel keeps (its list
 * and its role check, so a field save in the editor clears a stale "no signature field" flag, #8552) and the
 * template's detail.
 */
export function signTemplateChangeQueryKeys(templateId?: string): ReadonlyArray<readonly string[]> {
  return [
    ['sign', 'templates', 'list'],
    [...TIDY_QUERY_KEY],
    ...(templateId ? [['sign', 'templates', 'detail', templateId]] : []),
  ];
}
export type TidyWindowDays = (typeof TIDY_WINDOWS)[number];

const DAY_MS = 86_400_000;

// Words every contract title shares ("hợp đồng", "mẫu", "bản sao"...): they would make any two titles look alike.
const GENERIC_TOKENS: ReadonlySet<string> = new Set([
  'hop',
  'dong',
  'hd',
  'hdong',
  'mau',
  'template',
  'copy',
  'contract',
  'agreement',
  'form',
  'the',
  'of',
  'and',
  'va',
  'cua',
]);

/** Lowercase, no Vietnamese marks (đ becomes d), runs of anything but a letter or digit become one space. */
export function foldTidyTitle(title: string): string {
  return title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/đ/gu, 'd')
    .replace(/Đ/gu, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, ' ')
    .trim();
}

/**
 * The tokens a title is compared on, sorted and unique: folded words without the generic contract words, without
 * numbers (a year or a contract number never makes two templates different) and without the phrase "bản sao".
 */
export function tidyTitleTokens(title: string): string[] {
  const words = foldTidyTitle(title).split(' ').filter(Boolean);
  const kept: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    // "ban sao" (a copy) is dropped as a phrase; "ban" alone stays ("mua bán" is a real contract kind).
    if (word === 'ban' && words[i + 1] === 'sao') {
      i += 1;
      continue;
    }
    if (GENERIC_TOKENS.has(word) || /^\d+$/u.test(word)) continue;
    kept.push(word);
  }
  return [...new Set(kept)].sort();
}

/**
 * Whether two titles name the same kind of template. Titles that fold to the same text always match; otherwise the
 * token sets match on Jaccard similarity, or when the shorter title's tokens are all in the longer one and there are
 * enough of them to mean something. Two titles with no tokens left match only when they fold to the same text.
 */
export function isNearDuplicateTitle(a: string, b: string): boolean {
  return nearDuplicateKeys(titleKey(a), titleKey(b));
}

interface TitleKey {
  folded: string;
  tokens: string[];
}

function titleKey(title: string): TitleKey {
  return { folded: foldTidyTitle(title), tokens: tidyTitleTokens(title) };
}

function nearDuplicateKeys(a: TitleKey, b: TitleKey): boolean {
  if (a.folded && a.folded === b.folded) return true;
  const tokensA = a.tokens;
  const tokensB = b.tokens;
  if (tokensA.length === 0 || tokensB.length === 0) return false;
  const setB = new Set(tokensB);
  let shared = 0;
  for (const token of tokensA) if (setB.has(token)) shared += 1;
  const union = tokensA.length + tokensB.length - shared;
  if (shared / union >= TIDY_NEAR_DUPLICATE_JACCARD) return true;
  const smaller = Math.min(tokensA.length, tokensB.length);
  return shared === smaller && smaller >= TIDY_NEAR_DUPLICATE_MIN_CONTAINED_TOKENS;
}

export interface TidyTitleRef {
  id: string;
  title: string;
}

/**
 * For each template, the other templates whose title is near its own. Only the first `cap` templates are compared
 * (in the order given); `truncated` says some were left out. The match lists keep the input order, so the result is
 * the same on every run.
 */
export function findNearDuplicateTitles(
  templates: readonly TidyTitleRef[],
  cap: number = TIDY_COMPARE_CAP,
): { matches: Map<string, TidyTitleRef[]>; truncated: boolean } {
  const compared = templates.slice(0, Math.max(0, cap));
  // Fold and tokenize each title once, not once per pair.
  const keys = compared.map((tpl) => titleKey(tpl.title));
  const matches = new Map<string, TidyTitleRef[]>();
  for (let i = 0; i < compared.length; i += 1) {
    for (let j = i + 1; j < compared.length; j += 1) {
      const a = compared[i]!;
      const b = compared[j]!;
      if (!nearDuplicateKeys(keys[i]!, keys[j]!)) continue;
      const forA = matches.get(a.id) ?? [];
      forA.push({ id: b.id, title: b.title });
      matches.set(a.id, forA);
      const forB = matches.get(b.id) ?? [];
      forB.push({ id: a.id, title: a.title });
      matches.set(b.id, forB);
    }
  }
  return { matches, truncated: templates.length > compared.length };
}

export interface TidyUsage {
  sentCount: number;
  completionRatePct: string | null;
  /** Signed contracts in the window. */
  completedCount: number;
  /** Finished contracts in the window: signed, declined or expired (still out for signing is not finished). */
  closedCount: number;
}

/** A template with no contract in the window. */
export const TIDY_EMPTY_USAGE: TidyUsage = { sentCount: 0, completionRatePct: null, completedCount: 0, closedCount: 0 };

/** Sent count, completion rate and finished counts per template id, from the analytics summary (standalone rows are skipped). */
export function tidyUsageByTemplate(summary: Pick<SignAnalyticsSummaryResult, 'byTemplate'>): Map<string, TidyUsage> {
  const out = new Map<string, TidyUsage>();
  for (const row of summary.byTemplate) {
    if (row.kind !== 'template' || !row.templateId) continue;
    out.set(row.templateId, {
      sentCount: row.sentCount,
      completionRatePct: row.completionRatePct,
      completedCount: row.completedCount,
      closedCount: row.completedCount + row.declinedCount + row.expiredCount,
    });
  }
  return out;
}

/**
 * Unused: no contract sent from it in the window, and the template is older than the window (a template made last
 * week is not "unused in 90 days"). A missing or unreadable creation date never flags.
 */
export function isTidyUnused(
  template: { createdAt: string },
  usage: TidyUsage | undefined,
  windowDays: number,
  now: Date,
): boolean {
  if ((usage?.sentCount ?? 0) > 0) return false;
  const created = Date.parse(template.createdAt);
  if (!Number.isFinite(created)) return false;
  return now.getTime() - created >= windowDays * DAY_MS;
}

/**
 * Low completion: 3 or more finished contracts (signed, declined or expired) and fewer than 50% of them signed.
 * Contracts still out for signing are left out of both sides, so a template whose contracts are simply still
 * pending is never flagged (#8552). Decimal compare, never a JS float.
 */
export function isTidyLowCompletion(usage: TidyUsage | undefined): boolean {
  if (!usage) return false;
  const closed = usage.closedCount;
  const completed = usage.completedCount;
  if (!Number.isInteger(closed) || !Number.isInteger(completed)) return false;
  if (closed < TIDY_LOW_COMPLETION_MIN_SENDS || completed < 0 || completed > closed) return false;
  return new Decimal(completed).times(100).lt(new Decimal(closed).times(TIDY_LOW_COMPLETION_PCT));
}

export type TidyFlag = 'unused' | 'lowCompletion' | 'nearDuplicate' | 'roleNoSignature';

export interface TidyTemplateInput {
  id: string;
  title: string;
  status: 'draft' | 'active' | 'archived';
  createdAt: string;
}

export interface TidyRow {
  id: string;
  title: string;
  status: TidyTemplateInput['status'];
  flags: TidyFlag[];
  /** Null when the viewer has no usage figures (no permission, error, still loading). */
  usage: TidyUsage | null;
  nearDuplicates: TidyTitleRef[];
  rolesWithoutSignature: string[];
}

export interface TidyAnalyticsInput {
  summary: Pick<SignAnalyticsSummaryResult, 'byTemplate' | 'truncated'>;
  windowDays: number;
}

export interface TidyReport {
  rows: TidyRow[];
  compareTruncated: boolean;
  /** True when the unused flag was skipped because the analytics scan was cut (a cut scan can miss sends). */
  unusedSkipped: boolean;
}

/**
 * The flagged templates, most flags first, then by folded title and id. Archived templates are never flagged.
 * Without analytics (`null`), only the title and role flags run and no usage is shown.
 */
export function buildTidyReport(input: {
  templates: readonly TidyTemplateInput[];
  analytics: TidyAnalyticsInput | null;
  rolesWithoutSignature: ReadonlyMap<string, readonly string[]>;
  now: Date;
  compareCap?: number;
}): TidyReport {
  const live = input.templates.filter((tpl) => tpl.status !== 'archived');
  const { matches, truncated } = findNearDuplicateTitles(live, input.compareCap ?? TIDY_COMPARE_CAP);
  const usageMap = input.analytics ? tidyUsageByTemplate(input.analytics.summary) : null;
  const unusedSkipped = Boolean(input.analytics?.summary.truncated);
  const rows: TidyRow[] = [];
  for (const tpl of live) {
    const usage = usageMap ? (usageMap.get(tpl.id) ?? TIDY_EMPTY_USAGE) : null;
    const nearDuplicates = matches.get(tpl.id) ?? [];
    const roles = [...(input.rolesWithoutSignature.get(tpl.id) ?? [])];
    const flags: TidyFlag[] = [];
    if (usage && input.analytics && !unusedSkipped && isTidyUnused(tpl, usage, input.analytics.windowDays, input.now)) {
      flags.push('unused');
    }
    if (usage && isTidyLowCompletion(usage)) flags.push('lowCompletion');
    if (nearDuplicates.length > 0) flags.push('nearDuplicate');
    if (roles.length > 0) flags.push('roleNoSignature');
    if (flags.length === 0) continue;
    rows.push({
      id: tpl.id,
      title: tpl.title,
      status: tpl.status,
      flags,
      usage,
      nearDuplicates,
      rolesWithoutSignature: roles,
    });
  }
  rows.sort((a, b) => {
    if (b.flags.length !== a.flags.length) return b.flags.length - a.flags.length;
    const fa = foldTidyTitle(a.title);
    const fb = foldTidyTitle(b.title);
    if (fa !== fb) return fa < fb ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return { rows, compareTruncated: truncated, unusedSkipped };
}

/** Whether an analytics read failed for lack of permission (the panel then hides usage and keeps the other flags). */
export function isTidyForbiddenError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const status = (error as { status?: unknown }).status;
  if (status === 403) return true;
  const code = (error as { code?: unknown }).code;
  const dataCode = (error as { data?: { code?: unknown } }).data?.code;
  return [code, dataCode].some((value) => value === 'FORBIDDEN' || value === 'SIGN_FORBIDDEN');
}

/** Runs `task` over `items` with at most `limit` at once, keeping the input order in the result. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      try {
        results[index] = { status: 'fulfilled', value: await task(items[index]!) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => worker()));
  return results;
}
