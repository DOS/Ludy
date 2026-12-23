// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic engine for Granola-style Vy Recipes (/) slash commands on Ask Vy surfaces (#12056):
// built-in Vietnamese and English SME/OPC recipes, slash query parsing and diacritic-insensitive filtering,
// custom recipe validation/sanitization, and tenant+user-scoped localStorage persistence with safe fallback.
// Zero React dependencies, zero network/RPC calls, and zero AI logic.
import { ASK_QUESTION_MAX, ASK_QUESTION_MIN } from '@ludy/kernel-contract';

export const VY_RECIPE_LOCALES = Object.freeze(['vi', 'en'] as const);
export type VyRecipeLocale = (typeof VY_RECIPE_LOCALES)[number];

export const BUILTIN_VY_RECIPE_IDS = Object.freeze([
  'summary',
  'decisions',
  'actions',
  'pricing',
  'risks',
  'followup',
  'questions',
] as const);

export const VY_RECIPE_MAX_CUSTOM = 10;
export const VY_RECIPE_SLUG_MIN = 2;
export const VY_RECIPE_SLUG_MAX = 24;
export const VY_RECIPE_LABEL_MAX = 48;
export const VY_RECIPE_SLASH_QUERY_MAX = 64;
export const VY_RECIPE_STORAGE_PREFIX = 'ludy:meetings:vy-recipes:';

export interface VyRecipe {
  readonly id: string;
  readonly slug: string;
  readonly aliases: readonly string[];
  readonly label: string;
  readonly description: string;
  readonly prompt: string;
  readonly builtin: boolean;
}

export interface CustomVyRecipeInput {
  readonly slug: string;
  readonly label: string;
  readonly prompt: string;
}

export type CustomVyRecipeError =
  | 'invalidSlug'
  | 'reservedSlug'
  | 'duplicateSlug'
  | 'invalidLabel'
  | 'promptTooShort'
  | 'limitReached';

export type CustomVyRecipeValidationResult =
  | { readonly ok: true; readonly recipe: VyRecipe }
  | { readonly ok: false; readonly error: CustomVyRecipeError };

export interface SlashRecipeQuery {
  readonly query: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface QueryDataReader {
  getQueryData?: ((key: readonly unknown[]) => unknown) | undefined;
}

interface StoredCustomRecipe {
  readonly slug: string;
  readonly label: string;
  readonly prompt: string;
}

const FOLD_MARKS = /\p{M}+/gu;
const SLUG_VALID_RE = /^[a-z0-9][a-z0-9-]{1,23}$/;
const SCOPE_SEGMENT_MAX = 64;

function isCombiningMarkCode(code: number): boolean {
  return (
    (code >= 0x0300 && code <= 0x036f) ||
    (code >= 0x1ab0 && code <= 0x1aff) ||
    (code >= 0x1dc0 && code <= 0x1dff) ||
    (code >= 0x20d0 && code <= 0x20ff) ||
    (code >= 0xfe20 && code <= 0xfe2f)
  );
}

function stripUnsafeChars(raw: string): string {
  if (typeof raw !== 'string' || raw === '') return '';
  let out = '';
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      ch === '\t' ||
      ch === '\n' ||
      ch === '\r' ||
      code === 0x000b ||
      code === 0x000c ||
      code === 0x0085 ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      out += ' ';
      continue;
    }
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    const isLoneSurrogate = code >= 0xd800 && code <= 0xdfff;
    const isBidi =
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    const isZeroWidthOrFormat =
      code === 0x00ad ||
      code === 0x034f ||
      code === 0x115f ||
      code === 0x1160 ||
      (code >= 0x180b && code <= 0x180e) ||
      (code >= 0x200b && code <= 0x200d) ||
      (code >= 0x2060 && code <= 0x2065) ||
      (code >= 0x206a && code <= 0x206f) ||
      code === 0x2800 ||
      code === 0x3164 ||
      (code >= 0xfe00 && code <= 0xfe0f) ||
      code === 0xfeff ||
      code === 0xffa0 ||
      (code >= 0xfff9 && code <= 0xfffb) ||
      (code >= 0x1d173 && code <= 0x1d17a) ||
      (code >= 0xe0100 && code <= 0xe01ef);
    const isUnicodeTag = code >= 0xe0000 && code <= 0xe007f;
    if (!isControl && !isLoneSurrogate && !isBidi && !isZeroWidthOrFormat && !isUnicodeTag) {
      out += ch;
    }
  }
  return out;
}

function foldForMatch(value: string): string {
  return value.normalize('NFD').replace(FOLD_MARKS, '').replace(/[đĐ]/g, 'd').toLowerCase();
}

function clampUtf16Safe(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  let capped = '';
  for (const ch of value) {
    if (capped.length + ch.length > maxLength) break;
    capped += ch;
  }
  // Avoid leaving a trailing combining mark orphaned if a grapheme cluster was cut.
  while (capped.length > 0) {
    const last = capped.codePointAt(capped.length - 1) ?? 0;
    if (!isCombiningMarkCode(last)) break;
    capped = capped.slice(0, -1);
  }
  return capped.trim();
}

/**
 * Strips control, bidi, zero-width, Unicode tag, and lone surrogate characters, normalizes Vietnamese
 * NFD to NFC, collapses whitespace, trims, and clamps safely to `maxLength` UTF-16 code units.
 */
export function sanitizeRecipeText(raw: unknown, maxLength: number): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const safeMax = Number.isFinite(maxLength) && maxLength >= 1 ? Math.floor(maxLength) : ASK_QUESTION_MAX;
  const normalized = stripUnsafeChars(raw).replace(/[\p{Cc}\p{Cf}]/gu, '').normalize('NFC').replace(/\s+/gu, ' ').trim();
  return clampUtf16Safe(normalized, safeMax);
}

/**
 * Sanitizes a user-typed slash command slug into lowercase ASCII `[a-z0-9-]`, stripping leading `/`,
 * folding Vietnamese marks (`đ -> d`), collapsing hyphens, and capping to `VY_RECIPE_SLUG_MAX`.
 */
export function sanitizeRecipeSlug(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') return '';
  const cleaned = stripUnsafeChars(raw).trim().replace(/^\/+/, '');
  if (cleaned === '') return '';
  const folded = foldForMatch(cleaned)
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (folded.length <= VY_RECIPE_SLUG_MAX) return folded;
  return folded.slice(0, VY_RECIPE_SLUG_MAX).replace(/-+$/g, '');
}

/** Clamps a recipe prompt cleanly within ASK_QUESTION_MAX without splitting surrogates or combining marks. */
export function clampRecipePrompt(raw: unknown): string {
  return sanitizeRecipeText(raw, ASK_QUESTION_MAX);
}

const BUILTIN_VI: readonly VyRecipe[] = Object.freeze([
  Object.freeze({
    id: 'builtin:summary',
    slug: 'tomtat',
    aliases: Object.freeze(['summary']),
    label: 'Tóm tắt chính',
    description: 'Tóm tắt nội dung chính, kết quả và điểm cần chú ý',
    prompt: 'Tóm tắt nội dung chính, kết quả quan trọng và các điểm cần lưu ý từ nội dung đã trao đổi.',
    builtin: true,
  }),
  Object.freeze({
    id: 'builtin:decisions',
    slug: 'quyetdinh',
    aliases: Object.freeze(['decisions']),
    label: 'Quyết định đã chốt',
    description: 'Các quyết định đã thống nhất và câu hỏi còn mở',
    prompt: 'Liệt kê các quyết định đã thống nhất, điều khoản đã chốt và các câu hỏi còn mở.',
    builtin: true,
  }),
  Object.freeze({
    id: 'builtin:actions',
    slug: 'viec',
    aliases: Object.freeze(['actions']),
    label: 'Việc cần làm',
    description: 'Đầu việc tiếp theo, người phụ trách và hạn chót',
    prompt: 'Liệt kê các việc cần làm, người phụ trách và hạn chót cụ thể đã thống nhất.',
    builtin: true,
  }),
  Object.freeze({
    id: 'builtin:pricing',
    slug: 'chotgia',
    aliases: Object.freeze(['pricing']),
    label: 'Giá & thanh toán',
    description: 'Báo giá, ngân sách, chiết khấu và điều khoản thanh toán',
    prompt: 'Tổng hợp báo giá, chiết khấu, ngân sách và điều khoản thanh toán đã trao đổi.',
    builtin: true,
  }),
  Object.freeze({
    id: 'builtin:risks',
    slug: 'ruiro',
    aliases: Object.freeze(['risks']),
    label: 'Rủi ro & phản đối',
    description: 'Rủi ro tiến độ, vướng mắc và băn khoăn của khách hàng',
    prompt: 'Nêu các rủi ro, vướng mắc tiến độ và phản đối hoặc băn khoăn từ khách hàng.',
    builtin: true,
  }),
  Object.freeze({
    id: 'builtin:followup',
    slug: 'followup',
    aliases: Object.freeze(['theodoi']),
    label: 'Điểm gửi khách',
    description: 'Soạn các ý ngắn gọn để gửi lại và chốt bước tiếp theo',
    prompt: 'Gợi ý các ý chính ngắn gọn để gửi khách hàng xác nhận và chốt bước tiếp theo.',
    builtin: true,
  }),
  Object.freeze({
    id: 'builtin:questions',
    slug: 'hoidap',
    aliases: Object.freeze(['questions']),
    label: 'Hỏi đáp & xác nhận',
    description: 'Câu hỏi chưa có lời giải và cam kết cần xác nhận lại',
    prompt: 'Liệt kê các câu hỏi chưa được trả lời và các cam kết cần xác nhận thêm.',
    builtin: true,
  }),
]);

const BUILTIN_EN: readonly VyRecipe[] = Object.freeze([
  Object.freeze({
    id: 'builtin:summary',
    slug: 'summary',
    aliases: Object.freeze(['tomtat']),
    label: 'Executive summary',
    description: 'Concise summary of key discussion points and outcomes',
    prompt: 'Summarize the key points, outcomes, and important takeaways from the discussion.',
    builtin: true,
  }),
  Object.freeze({
    id: 'builtin:decisions',
    slug: 'decisions',
    aliases: Object.freeze(['quyetdinh']),
    label: 'Decisions & open items',
    description: 'Decisions agreed and remaining open questions',
    prompt: 'List the decisions agreed, finalized terms, and open questions still unresolved.',
    builtin: true,
  }),
  Object.freeze({
    id: 'builtin:actions',
    slug: 'actions',
    aliases: Object.freeze(['viec']),
    label: 'Action items',
    description: 'Next tasks, owners, and agreed deadlines',
    prompt: 'List the action items, owners, and specific deadlines agreed in the discussion.',
    builtin: true,
  }),
  Object.freeze({
    id: 'builtin:pricing',
    slug: 'pricing',
    aliases: Object.freeze(['chotgia']),
    label: 'Pricing & terms',
    description: 'Pricing, budget, quotes, discounts, and payment terms',
    prompt: 'Summarize pricing, budget, quote details, discounts, and payment terms discussed.',
    builtin: true,
  }),
  Object.freeze({
    id: 'builtin:risks',
    slug: 'risks',
    aliases: Object.freeze(['ruiro']),
    label: 'Risks & objections',
    description: 'Delivery risks, blockers, and customer objections',
    prompt: 'Identify risks, delivery blockers, and customer objections raised in the discussion.',
    builtin: true,
  }),
  Object.freeze({
    id: 'builtin:followup',
    slug: 'followup',
    aliases: Object.freeze(['theodoi']),
    label: 'Follow-up points',
    description: 'Concise follow-up points and next steps for the customer',
    prompt: 'Draft concise follow-up points, confirmations, and next steps for the customer.',
    builtin: true,
  }),
  Object.freeze({
    id: 'builtin:questions',
    slug: 'questions',
    aliases: Object.freeze(['hoidap']),
    label: 'Open questions',
    description: 'Unanswered questions and commitments needing confirmation',
    prompt: 'List unanswered questions and commitments that still need confirmation.',
    builtin: true,
  }),
]);

const RESERVED_BUILTIN_SLUGS: ReadonlySet<string> = new Set([
  ...BUILTIN_VI.flatMap((recipe) => [recipe.slug, ...recipe.aliases]),
  ...BUILTIN_EN.flatMap((recipe) => [recipe.slug, ...recipe.aliases]),
]);

/** Returns the frozen built-in Vy Recipes catalog for the given locale (`vi` or `en`). */
export function getBuiltinVyRecipes(locale: VyRecipeLocale | string): readonly VyRecipe[] {
  return locale === 'en' ? BUILTIN_EN : BUILTIN_VI;
}

/**
 * Parses a slash command query when the textarea begins with `/` on a single line.
 * Returns null when the input does not start with `/`, spans multiple lines, or exceeds the query cap.
 */
export function parseSlashQuery(text: unknown): SlashRecipeQuery | null {
  if (typeof text !== 'string' || !text.startsWith('/')) return null;
  if (text.includes('\n') || text.includes('\r')) return null;
  const rawQuery = text.slice(1);
  if (rawQuery.length > VY_RECIPE_SLASH_QUERY_MAX) return null;
  return { query: rawQuery.trim() };
}

/**
 * Filters recipes by slash slug, bilingual alias, label, or description using diacritic-insensitive matching.
 * Exact and prefix slug matches rank ahead of label and description matches.
 */
export function filterVyRecipes(recipes: readonly VyRecipe[], query: string): readonly VyRecipe[] {
  const list: readonly VyRecipe[] = Array.isArray(recipes) ? recipes : [];
  if (list.length === 0) return [];
  const clean = typeof query === 'string' ? foldForMatch(stripUnsafeChars(query)).trim() : '';
  if (clean === '') return [...list];
  const tokens = clean.split(/\s+/).filter(Boolean);
  // If the first token is an exact slash slug or alias followed by trailing focus text (e.g. `/tomtat khách A`),
  // match that recipe directly so Enter/Tab runs it with the trailing context instead of showing "no matches".
  if (tokens.length > 1) {
    const firstTokenSlug = sanitizeRecipeSlug(tokens[0] ?? '');
    if (firstTokenSlug !== '') {
      const exactFirst = list.find(
        (recipe: VyRecipe) =>
          recipe.slug === firstTokenSlug || recipe.aliases.some((alias: string) => alias === firstTokenSlug),
      );
      if (exactFirst) return [exactFirst];
    }
  }
  const scored: Array<{ recipe: VyRecipe; rank: number; index: number }> = [];
  for (let index = 0; index < list.length; index += 1) {
    const recipe = list[index];
    if (!recipe) continue;
    const slugs = [recipe.slug, ...recipe.aliases].map((s: string) => foldForMatch(s));
    const labelFold = foldForMatch(recipe.label);
    const haystack = `${slugs.join(' ')} ${labelFold} ${foldForMatch(recipe.description)}`;
    if (!tokens.every((token) => haystack.includes(token))) continue;
    let rank = 3;
    if (slugs.some((s) => s === clean)) rank = 0;
    else if (slugs.some((s) => s.startsWith(clean))) rank = 1;
    else if (labelFold.startsWith(clean) || labelFold.includes(clean)) rank = 2;
    scored.push({ recipe, rank, index });
  }
  scored.sort((a, b) => a.rank - b.rank || a.index - b.index);
  return scored.map((entry) => entry.recipe);
}

/**
 * Resolves a recipe into an Ask Vy question string strictly bounded to ASK_QUESTION_MIN..ASK_QUESTION_MAX,
 * optionally appending extra user focus text while preserving safe UTF-16 boundaries and keeping trailing focus text.
 */
export function resolveVyRecipePrompt(
  recipe: Pick<VyRecipe, 'prompt'>,
  extraContext?: string | null | undefined,
): string {
  const base = clampRecipePrompt(recipe.prompt);
  const extra = sanitizeRecipeText(extraContext ?? '', ASK_QUESTION_MAX);
  if (extra === '') return base;
  const combined = `${base} ${extra}`;
  if (combined.length <= ASK_QUESTION_MAX) {
    return clampRecipePrompt(combined);
  }
  // Reserve room for trailing user focus text so near-300-char custom prompts never silently drop it.
  const maxExtraLength = ASK_QUESTION_MAX - ASK_QUESTION_MIN - 1;
  const keptExtra = clampUtf16Safe(extra, maxExtraLength);
  if (keptExtra === '') return base;
  const remainingForBase = ASK_QUESTION_MAX - keptExtra.length - 1;
  if (remainingForBase <= 0) return clampRecipePrompt(keptExtra);
  const trimmedBase = clampUtf16Safe(base, remainingForBase);
  return clampRecipePrompt(trimmedBase !== '' ? `${trimmedBase} ${keptExtra}` : keptExtra);
}

/**
 * Resolves a raw textarea submission when it starts with an exact `/slug` (or bilingual alias)
 * from `recipes`, optionally followed by trailing focus text. Leaves non-matching inputs untouched.
 */
export function resolveSlashCommandInput(rawText: string, recipes: readonly VyRecipe[]): string {
  if (typeof rawText !== 'string' || !rawText.startsWith('/')) return rawText;
  const trimmed = rawText.trim();
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return rawText;
  const token = sanitizeRecipeSlug(match[1] ?? '');
  if (token === '') return rawText;
  const extra = match[2] ?? '';
  for (const recipe of recipes) {
    if (recipe.slug === token || recipe.aliases.includes(token)) {
      return resolveVyRecipePrompt(recipe, extra);
    }
  }
  return rawText;
}

/** Validates and sanitizes a new personal custom recipe before saving to browser storage. */
export function validateCustomRecipeInput(
  input: CustomVyRecipeInput,
  existingCustom: readonly VyRecipe[],
  builtins: readonly VyRecipe[],
): CustomVyRecipeValidationResult {
  if (existingCustom.length >= VY_RECIPE_MAX_CUSTOM) {
    return { ok: false, error: 'limitReached' };
  }
  const slug = sanitizeRecipeSlug(input.slug);
  if (slug.length < VY_RECIPE_SLUG_MIN || !SLUG_VALID_RE.test(slug)) {
    return { ok: false, error: 'invalidSlug' };
  }
  if (
    RESERVED_BUILTIN_SLUGS.has(slug) ||
    builtins.some((recipe) => recipe.slug === slug || recipe.aliases.includes(slug))
  ) {
    return { ok: false, error: 'reservedSlug' };
  }
  if (existingCustom.some((recipe) => recipe.slug === slug)) {
    return { ok: false, error: 'duplicateSlug' };
  }
  const label = sanitizeRecipeText(input.label, VY_RECIPE_LABEL_MAX);
  if (label === '') {
    return { ok: false, error: 'invalidLabel' };
  }
  const prompt = clampRecipePrompt(input.prompt);
  if (Array.from(prompt).length < ASK_QUESTION_MIN) {
    return { ok: false, error: 'promptTooShort' };
  }
  return {
    ok: true,
    recipe: Object.freeze({
      id: `custom:${slug}`,
      slug,
      aliases: Object.freeze([]),
      label,
      description: '',
      prompt,
      builtin: false,
    }),
  };
}

function sanitizeScopeSegment(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = stripUnsafeChars(raw)
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, SCOPE_SEGMENT_MAX);
  return cleaned !== '' ? cleaned : fallback;
}

/** Builds a tenant+user scope identifier (`<org>:<user>`) for personal recipe storage isolation. */
export function buildVyRecipeScopeKey(orgKey?: unknown, userKey?: unknown): string {
  return `${sanitizeScopeSegment(orgKey, 'default')}:${sanitizeScopeSegment(userKey, 'anon')}`;
}

/** Returns the full `localStorage` key for a scope (`ludy:meetings:vy-recipes:<org>:<user>`). */
export function vyRecipeStorageKey(scopeKey: string): string {
  if (typeof scopeKey !== 'string' || scopeKey.trim() === '') {
    return `${VY_RECIPE_STORAGE_PREFIX}default:anon`;
  }
  const [rawOrg, rawUser] = scopeKey.split(':');
  const safeScope = `${sanitizeScopeSegment(rawOrg, 'default')}:${sanitizeScopeSegment(rawUser, 'anon')}`;
  return `${VY_RECIPE_STORAGE_PREFIX}${safeScope}`;
}

/** Safely reads a query key from an oRPC queryOptions thunk without throwing under minimal mocks. */
export function safeQueryKey(read: () => readonly unknown[] | undefined): readonly unknown[] | null {
  try {
    const key = read();
    return Array.isArray(key) ? key : null;
  } catch {
    return null;
  }
}

/**
 * Derives an org+user scope key and whether it is still provisional (waiting on `org.get` or `me.get` cache),
 * without firing RPCs or throwing under SSR or minimal unit-test mocks.
 */
export function resolveVyRecipeScopeState(options: {
  readonly queryClient?: QueryDataReader | null | undefined;
  readonly orgQueryKey?: readonly unknown[] | null | undefined;
  readonly meQueryKey?: readonly unknown[] | null | undefined;
  readonly fallbackOrgSlug?: string | null | undefined;
  readonly explicitScopeKey?: string | null | undefined;
}): { readonly scopeKey: string; readonly provisional: boolean } {
  if (typeof options.explicitScopeKey === 'string' && options.explicitScopeKey.trim() !== '') {
    return { scopeKey: options.explicitScopeKey.trim(), provisional: false };
  }
  const fallbackSlug =
    typeof options.fallbackOrgSlug === 'string' && options.fallbackOrgSlug.trim() !== ''
      ? options.fallbackOrgSlug.trim()
      : null;
  let orgPart: unknown = fallbackSlug;
  let userPart: unknown = null;
  let hasResolvedOrgId = false;
  let hasResolvedUserId = false;
  const getQueryData = options.queryClient?.getQueryData;
  if (typeof getQueryData === 'function') {
    if (Array.isArray(options.orgQueryKey)) {
      try {
        const orgData = getQueryData.call(options.queryClient, options.orgQueryKey) as
          | { orgId?: unknown; slug?: unknown }
          | undefined;
        const orgSlug =
          typeof orgData?.slug === 'string' && orgData.slug.trim() !== '' ? orgData.slug.trim() : null;
        // Ignore stale cached org data if its slug does not match the active route/org slug.
        const orgMatchesFallback = fallbackSlug === null || orgSlug === null || orgSlug === fallbackSlug;
        if (orgMatchesFallback) {
          if (typeof orgData?.orgId === 'string' && orgData.orgId.trim() !== '') {
            orgPart = orgData.orgId;
            hasResolvedOrgId = true;
          } else if (orgSlug !== null) {
            orgPart = orgSlug;
          }
        }
      } catch {
        // Ignore minimal test-client errors and keep fallback org slug.
      }
    }
    if (Array.isArray(options.meQueryKey)) {
      try {
        const meData = getQueryData.call(options.queryClient, options.meQueryKey) as
          | { userId?: unknown; id?: unknown }
          | undefined;
        if (typeof meData?.userId === 'string' && meData.userId.trim() !== '') {
          userPart = meData.userId;
          hasResolvedUserId = true;
        } else if (typeof meData?.id === 'string' && meData.id.trim() !== '') {
          userPart = meData.id;
          hasResolvedUserId = true;
        }
      } catch {
        // Ignore minimal test-client errors and fall back to anon user segment.
      }
    }
  }
  return {
    scopeKey: buildVyRecipeScopeKey(orgPart, userPart),
    provisional: !(hasResolvedOrgId && hasResolvedUserId),
  };
}

/**
 * Derives an org+user scope key safely from cached TanStack Query data without firing RPCs or throwing
 * under SSR or minimal unit-test mocks.
 */
export function resolveVyRecipeScopeKey(options: {
  readonly queryClient?: QueryDataReader | null | undefined;
  readonly orgQueryKey?: readonly unknown[] | null | undefined;
  readonly meQueryKey?: readonly unknown[] | null | undefined;
  readonly fallbackOrgSlug?: string | null | undefined;
  readonly explicitScopeKey?: string | null | undefined;
}): string {
  return resolveVyRecipeScopeState(options).scopeKey;
}

function defaultStorage(): StorageLike | null {
  try {
    const store = typeof globalThis !== 'undefined' ? globalThis.localStorage : undefined;
    return store && typeof store.getItem === 'function' && typeof store.setItem === 'function' ? store : null;
  } catch {
    return null;
  }
}

/**
 * Reads and re-sanitizes personal custom recipes for `scopeKey` from `localStorage`, distinguishing
 * storage-unavailable/throwing errors (`ok: false`) from an empty or valid stored list (`ok: true`).
 */
export function readCustomVyRecipesResult(
  scopeKey: string,
  storage?: StorageLike | null,
): { readonly ok: boolean; readonly recipes: VyRecipe[] } {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return { ok: false, recipes: [] };
  let raw: string | null = null;
  try {
    raw = store.getItem(vyRecipeStorageKey(scopeKey));
  } catch {
    return { ok: false, recipes: [] };
  }
  if (typeof raw !== 'string' || raw.trim() === '') return { ok: true, recipes: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: true, recipes: [] };
  }
  if (!Array.isArray(parsed)) return { ok: true, recipes: [] };
  const seen = new Set<string>();
  const recipes: VyRecipe[] = [];
  for (const item of parsed) {
    if (recipes.length >= VY_RECIPE_MAX_CUSTOM) break;
    if (!item || typeof item !== 'object') continue;
    const record = item as { slug?: unknown; label?: unknown; prompt?: unknown };
    const slug = sanitizeRecipeSlug(record.slug);
    if (slug.length < VY_RECIPE_SLUG_MIN || !SLUG_VALID_RE.test(slug)) continue;
    if (RESERVED_BUILTIN_SLUGS.has(slug) || seen.has(slug)) continue;
    const label = sanitizeRecipeText(record.label, VY_RECIPE_LABEL_MAX);
    const prompt = clampRecipePrompt(record.prompt);
    if (label === '' || Array.from(prompt).length < ASK_QUESTION_MIN) continue;
    seen.add(slug);
    recipes.push(
      Object.freeze({
        id: `custom:${slug}`,
        slug,
        aliases: Object.freeze([]),
        label,
        description: '',
        prompt,
        builtin: false,
      }),
    );
  }
  return { ok: true, recipes };
}

/**
 * Reads and re-sanitizes personal custom recipes for `scopeKey` from `localStorage`.
 * Returns `[]` safely if storage is unavailable, throws, or contains corrupt/malformed JSON.
 */
export function readCustomVyRecipes(scopeKey: string, storage?: StorageLike | null): VyRecipe[] {
  return readCustomVyRecipesResult(scopeKey, storage).recipes;
}

/**
 * Persists sanitized personal custom recipes for `scopeKey` to `localStorage` (capped to 10).
 * Returns `false` without throwing when storage is unavailable or quota-limited.
 */
export function writeCustomVyRecipes(
  scopeKey: string,
  recipes: readonly VyRecipe[],
  storage?: StorageLike | null,
): boolean {
  const store = storage === undefined ? defaultStorage() : storage;
  if (!store) return false;
  const seen = new Set<string>();
  const payload: StoredCustomRecipe[] = [];
  for (const item of recipes) {
    if (payload.length >= VY_RECIPE_MAX_CUSTOM) break;
    if (!item || item.builtin) continue;
    const slug = sanitizeRecipeSlug(item.slug);
    if (slug.length < VY_RECIPE_SLUG_MIN || !SLUG_VALID_RE.test(slug)) continue;
    if (RESERVED_BUILTIN_SLUGS.has(slug) || seen.has(slug)) continue;
    const label = sanitizeRecipeText(item.label, VY_RECIPE_LABEL_MAX);
    const prompt = clampRecipePrompt(item.prompt);
    if (label === '' || Array.from(prompt).length < ASK_QUESTION_MIN) continue;
    seen.add(slug);
    payload.push({ slug, label, prompt });
  }
  const key = vyRecipeStorageKey(scopeKey);
  try {
    if (payload.length === 0 && typeof store.removeItem === 'function') {
      store.removeItem(key);
    } else {
      store.setItem(key, JSON.stringify(payload));
    }
    return true;
  } catch {
    return false;
  }
}
