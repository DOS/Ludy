// SPDX-License-Identifier: AGPL-3.0-only
// Pure Hermes-safe Vy Recipes (/) catalog, slash-command parser/filter, custom recipe validation,
// and tenant/user-scoped KeyValue persistence for Ludy Mobile Meetings (issue #12058).

import type { KeyValue } from '../../auth/vault.ts';
import type { Locale } from '../approvals/format.ts';
import { isCombiningMarkCodePoint, sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import { ASK_QUESTION_MAX, ASK_QUESTION_MIN } from './model.ts';

export const MOBILE_VY_CUSTOM_RECIPES_MAX = 10;
export const MOBILE_VY_RECIPE_SLUG_MIN = 2;
export const MOBILE_VY_RECIPE_SLUG_MAX = 24;
export const MOBILE_VY_RECIPE_LABEL_MAX = 40;
export const MOBILE_VY_RECIPE_PROMPT_MIN = ASK_QUESTION_MIN;
export const MOBILE_VY_RECIPE_PROMPT_MAX = ASK_QUESTION_MAX;

const RECIPE_STORAGE_KEY_PREFIX = 'ludy.meetings.vy.recipes.v1.';
const RECIPE_STORAGE_VERSION = 1;
const MAX_RECIPE_CHUNK_BYTES = 1600;
const MAX_RECIPE_CHUNKS = 12;

export interface MobileVyRecipe {
  readonly id: string;
  readonly slug: string;
  readonly command: `/${string}`;
  readonly label: string;
  readonly description: string;
  readonly prompt: string;
  readonly builtIn: boolean;
}

export interface CustomMobileVyRecipeInput {
  readonly slug: string;
  readonly label?: string;
  readonly prompt: string;
}

export interface MobileVyRecipeScope {
  readonly serverUrl: string;
  readonly orgSlug: string;
  readonly userId: string | null;
}

export interface SlashRecipeQuery {
  readonly active: boolean;
  readonly token: string;
  readonly remainder: string;
}

export type CustomRecipeValidationFailure =
  | 'invalid-slug'
  | 'reserved-slug'
  | 'prompt-too-short'
  | 'limit-reached';

export type CustomRecipeValidationResult =
  | { readonly ok: true; readonly recipe: MobileVyRecipe; readonly updatedExisting: boolean }
  | { readonly ok: false; readonly reason: CustomRecipeValidationFailure };

interface BuiltInRecipeSpec {
  readonly slug: string;
  readonly vi: { readonly label: string; readonly description: string; readonly prompt: string };
  readonly en: { readonly label: string; readonly description: string; readonly prompt: string };
}

const BUILT_IN_RECIPE_SPECS: readonly BuiltInRecipeSpec[] = [
  {
    slug: 'tomtat',
    vi: {
      label: 'Tóm tắt',
      description: 'Tóm tắt 5 ý chính quan trọng nhất',
      prompt: 'Tóm tắt 5 ý chính quan trọng nhất đã trao đổi trong cuộc họp này.',
    },
    en: {
      label: 'Summary',
      description: 'Summarize the 5 most important points',
      prompt: 'Summarize the 5 most important points discussed in this meeting.',
    },
  },
  {
    slug: 'quyetdinh',
    vi: {
      label: 'Quyết định',
      description: 'Các quyết định đã chốt và người chốt',
      prompt: 'Liệt kê các quyết định đã thống nhất trong cuộc họp này kèm lý do và người chốt.',
    },
    en: {
      label: 'Decisions',
      description: 'Agreed decisions and decision owners',
      prompt: 'List all decisions agreed in this meeting along with reasons and decision owners.',
    },
  },
  {
    slug: 'viec',
    vi: {
      label: 'Việc cần làm',
      description: 'Đầu việc, người phụ trách và thời hạn',
      prompt: 'Liệt kê các việc cần làm sau cuộc họp này, ghi rõ ai phụ trách và thời hạn nếu có.',
    },
    en: {
      label: 'Action items',
      description: 'Tasks, owners, and deadlines',
      prompt: 'List all action items from this meeting with owners and deadlines if mentioned.',
    },
  },
  {
    slug: 'chotgia',
    vi: {
      label: 'Chốt giá',
      description: 'Giá, chiết khấu và điều khoản thanh toán',
      prompt: 'Tóm tắt toàn bộ mức giá, chiết khấu, số lượng và điều khoản thanh toán đã nhắc trong cuộc họp.',
    },
    en: {
      label: 'Pricing',
      description: 'Prices, discounts, and payment terms',
      prompt: 'Summarize all prices, discounts, quantities, and payment terms mentioned in this meeting.',
    },
  },
  {
    slug: 'ruiro',
    vi: {
      label: 'Rủi ro',
      description: 'Rủi ro, vướng mắc và điểm chưa chốt',
      prompt: 'Nêu các rủi ro, vướng mắc, phản đối hoặc điểm chưa thống nhất trong cuộc họp này.',
    },
    en: {
      label: 'Risks',
      description: 'Risks, blockers, and open issues',
      prompt: 'List all risks, blockers, objections, or unresolved points raised in this meeting.',
    },
  },
  {
    slug: 'followup',
    vi: {
      label: 'Follow-up',
      description: 'Ý chính để nhắn tin hoặc gửi email theo dõi',
      prompt: 'Soạn các ý chính ngắn gọn để gửi tin nhắn hoặc email theo dõi sau cuộc họp này.',
    },
    en: {
      label: 'Follow-up',
      description: 'Concise points for a follow-up note',
      prompt: 'Draft concise bullet points for a follow-up message or email after this meeting.',
    },
  },
  {
    slug: 'hoidap',
    vi: {
      label: 'Hỏi đáp',
      description: 'Câu hỏi đã nêu và câu trả lời tương ứng',
      prompt: 'Liệt kê các câu hỏi đã được đặt ra trong cuộc họp cùng câu trả lời hoặc câu hỏi còn bỏ ngỏ.',
    },
    en: {
      label: 'Q&A',
      description: 'Questions raised and answers given',
      prompt: 'List the questions asked during this meeting along with their answers or unanswered items.',
    },
  },
];

export const BUILT_IN_MOBILE_VY_RECIPE_SLUGS: ReadonlySet<string> = new Set(
  BUILT_IN_RECIPE_SPECS.map((spec) => spec.slug),
);

function capUtf16PreservingSurrogates(value: string, maxUtf16Length: number): string {
  const limit =
    typeof maxUtf16Length === 'number' && Number.isFinite(maxUtf16Length) && maxUtf16Length > 0
      ? Math.floor(maxUtf16Length)
      : 0;
  if (limit <= 0 || value === '') return '';
  let out = '';
  for (const cp of Array.from(value)) {
    if (out.length + cp.length > limit) break;
    out += cp;
  }
  return out.trim();
}

function safeNormalizeNfd(value: string): string {
  if (typeof value.normalize !== 'function') return value;
  try {
    return value.normalize('NFD');
  } catch {
    return value;
  }
}

/**
 * Hermes-safe Vietnamese diacritic folding to lowercase ASCII (no Unicode property escapes or
 * lookbehind regexes): strips combining marks via `isCombiningMarkCodePoint` and maps d-stroke.
 */
export function foldMobileRecipeText(raw: unknown): string {
  const scrubbed = sanitizeHermesDisplayLine(raw);
  if (scrubbed === '') return '';
  const decomposed = safeNormalizeNfd(scrubbed);
  let out = '';
  for (let i = 0; i < decomposed.length; i += 1) {
    const code = decomposed.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < decomposed.length) {
      const next = decomposed.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        if (!isCombiningMarkCodePoint(cp)) {
          out += decomposed.slice(i, i + 2);
        }
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (code === 0x0110 || code === 0x0111) {
      out += 'd';
      continue;
    }
    if (isCombiningMarkCodePoint(code)) continue;
    out += decomposed.charAt(i);
  }
  return out.toLowerCase();
}

/**
 * Returns the localized built-in SME/OPC Vy Recipes for Ludy Mobile Meetings.
 */
export function getBuiltInMobileVyRecipes(locale: Locale = 'vi'): MobileVyRecipe[] {
  const lang = locale === 'en' ? 'en' : 'vi';
  return BUILT_IN_RECIPE_SPECS.map((spec) => {
    const localized = spec[lang];
    return {
      id: `builtin:${spec.slug}`,
      slug: spec.slug,
      command: `/${spec.slug}`,
      label: localized.label,
      description: localized.description,
      prompt: localized.prompt,
      builtIn: true,
    };
  });
}

/**
 * Sanitizes a user-supplied slash recipe slug to lowercase ASCII `[a-z0-9_-]`, length 2..24.
 * Leading `/` characters and Vietnamese accents are folded cleanly.
 */
export function sanitizeMobileVyRecipeSlug(raw: unknown): string | null {
  const folded = foldMobileRecipeText(raw);
  if (folded === '') return null;
  let stripped = folded;
  while (stripped.startsWith('/')) {
    stripped = stripped.slice(1);
  }
  let normalized = '';
  let prevDash = false;
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped.charAt(i);
    const code = ch.charCodeAt(0);
    const isAsciiAlphaNum =
      (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39);
    if (isAsciiAlphaNum) {
      normalized += ch;
      prevDash = false;
    } else if (ch === '-' || ch === '_' || ch === ' ') {
      if (normalized.length > 0 && !prevDash) {
        normalized += ch === '_' ? '_' : '-';
        prevDash = true;
      }
    }
  }
  while (normalized.endsWith('-') || normalized.endsWith('_')) {
    normalized = normalized.slice(0, -1);
  }
  if (normalized.length > MOBILE_VY_RECIPE_SLUG_MAX) {
    normalized = normalized.slice(0, MOBILE_VY_RECIPE_SLUG_MAX);
    while (normalized.endsWith('-') || normalized.endsWith('_')) {
      normalized = normalized.slice(0, -1);
    }
  }
  if (normalized.length < MOBILE_VY_RECIPE_SLUG_MIN) {
    return null;
  }
  return normalized;
}

/**
 * Scrubs, strips leading `/` characters (so a saved prompt is never misparsed as a slash command),
 * and clamps a recipe prompt to `MOBILE_VY_RECIPE_PROMPT_MAX` (300) UTF-16 code units without
 * splitting surrogate pairs.
 */
export function sanitizeMobileVyRecipePrompt(raw: unknown): string {
  const cleaned = sanitizeHermesDisplayLine(raw).replace(/^\/+/, '').trim();
  if (cleaned === '') return '';
  return capUtf16PreservingSurrogates(cleaned, MOBILE_VY_RECIPE_PROMPT_MAX);
}

/**
 * Validates a personal custom recipe input (slug sanitized, built-in collision checked,
 * prompt clamped to 6..300 UTF-16 code units without splitting surrogate pairs, max 10 per scope).
 */
export function validateCustomMobileVyRecipe(
  input: CustomMobileVyRecipeInput,
  existingCustom: readonly MobileVyRecipe[],
): CustomRecipeValidationResult {
  const slug = sanitizeMobileVyRecipeSlug(input?.slug);
  if (slug === null) {
    return { ok: false, reason: 'invalid-slug' };
  }
  if (BUILT_IN_MOBILE_VY_RECIPE_SLUGS.has(slug)) {
    return { ok: false, reason: 'reserved-slug' };
  }
  const prompt = sanitizeMobileVyRecipePrompt(input?.prompt);
  if (prompt.length < MOBILE_VY_RECIPE_PROMPT_MIN) {
    return { ok: false, reason: 'prompt-too-short' };
  }
  const existingIndex = existingCustom.findIndex((item) => item.slug === slug);
  if (existingIndex === -1 && existingCustom.length >= MOBILE_VY_CUSTOM_RECIPES_MAX) {
    return { ok: false, reason: 'limit-reached' };
  }
  const rawLabel = sanitizeHermesDisplayLine(input?.label ?? '');
  const label = rawLabel
    ? capUtf16PreservingSurrogates(rawLabel, MOBILE_VY_RECIPE_LABEL_MAX)
    : `/${slug}`;
  return {
    ok: true,
    updatedExisting: existingIndex !== -1,
    recipe: {
      id: `custom:${slug}`,
      slug,
      command: `/${slug}`,
      label,
      description: prompt,
      prompt,
      builtIn: false,
    },
  };
}

/**
 * Parses an Ask Vy input box value to determine if slash-recipe autocomplete (`/`) is active.
 */
export function parseMobileSlashQuery(input: unknown): SlashRecipeQuery {
  if (typeof input !== 'string') {
    return { active: false, token: '', remainder: '' };
  }
  const trimmedStart = input.trimStart();
  if (!trimmedStart.startsWith('/')) {
    return { active: false, token: '', remainder: '' };
  }
  const body = trimmedStart.slice(1);
  let splitIdx = -1;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body.charAt(i);
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      splitIdx = i;
      break;
    }
  }
  const rawToken = splitIdx === -1 ? body : body.slice(0, splitIdx);
  const rawRemainder = splitIdx === -1 ? '' : body.slice(splitIdx + 1);
  return {
    active: true,
    token: foldMobileRecipeText(rawToken).replace(/\s+/g, ''),
    remainder: sanitizeHermesDisplayLine(rawRemainder),
  };
}

/**
 * Filters built-in + custom recipes for an active `/` query, ranking exact and prefix slug matches first.
 */
export function filterMobileVyRecipes(
  recipes: readonly MobileVyRecipe[],
  input: unknown,
): MobileVyRecipe[] {
  const query = parseMobileSlashQuery(input);
  if (!query.active) return [];
  if (query.token === '') {
    return recipes.slice();
  }
  const exact: MobileVyRecipe[] = [];
  const prefix: MobileVyRecipe[] = [];
  const partial: MobileVyRecipe[] = [];
  for (const recipe of recipes) {
    if (recipe.slug === query.token) {
      exact.push(recipe);
    } else if (recipe.slug.startsWith(query.token)) {
      prefix.push(recipe);
    } else if (
      recipe.slug.includes(query.token) ||
      foldMobileRecipeText(recipe.label).includes(query.token) ||
      foldMobileRecipeText(recipe.description).includes(query.token)
    ) {
      partial.push(recipe);
    }
  }
  return [...exact, ...prefix, ...partial];
}

export type ComposeRecipeQuestionResult =
  | { readonly ok: true; readonly question: string }
  | { readonly ok: false; readonly reason: 'too-long' };

/**
 * Determines extra context to attach when tapping a recipe chip: preserves slash remainder or
 * unsent plain drafts, while returning `''` when the input equals the last submitted question
 * or an existing recipe prompt (preventing answered questions from leaking into the next tap).
 */
export function resolveMobileRecipeExtraContext(input: {
  readonly draft: string;
  readonly lastSubmittedQuestion?: string | null;
  readonly recipes: readonly Pick<MobileVyRecipe, 'prompt'>[];
}): string {
  const query = parseMobileSlashQuery(input.draft);
  if (query.active) {
    return query.remainder;
  }
  const trimmed = sanitizeHermesDisplayLine(input.draft);
  if (trimmed === '') return '';
  const lastSubmitted = sanitizeHermesDisplayLine(input.lastSubmittedQuestion ?? '');
  if (lastSubmitted !== '' && trimmed === lastSubmitted) {
    return '';
  }
  const isExistingRecipePrompt = input.recipes.some(
    (item) => trimmed === item.prompt || trimmed.startsWith(`${item.prompt} (`),
  );
  return isExistingRecipePrompt ? '' : trimmed;
}

/**
 * Composes the final Ask Vy question text for a selected recipe + optional extra context,
 * returning `{ ok: false, reason: 'too-long' }` instead of silently dropping user extra context
 * when the combined text exceeds `MOBILE_VY_RECIPE_PROMPT_MAX` (300 UTF-16 code units).
 */
export function composeMobileRecipeQuestion(
  recipe: Pick<MobileVyRecipe, 'prompt'>,
  extraContext?: string,
): ComposeRecipeQuestionResult {
  const base = sanitizeMobileVyRecipePrompt(recipe.prompt);
  const extra = sanitizeHermesDisplayLine(extraContext ?? '');
  if (!extra) return { ok: true, question: base };
  const combined = `${base} (${extra})`;
  if (combined.length > MOBILE_VY_RECIPE_PROMPT_MAX) {
    return { ok: false, reason: 'too-long' };
  }
  return { ok: true, question: combined };
}

/**
 * Resolves the final Ask Vy question text for a selected recipe, appending optional extra context
 * while keeping total length within `ASK_QUESTION_MAX` (300 UTF-16 code units).
 */
export function resolveMobileRecipeQuestion(
  recipe: Pick<MobileVyRecipe, 'prompt'>,
  extraContext?: string,
): string {
  const composed = composeMobileRecipeQuestion(recipe, extraContext);
  if (composed.ok) return composed.question;
  const base = sanitizeMobileVyRecipePrompt(recipe.prompt);
  const extra = sanitizeHermesDisplayLine(extraContext ?? '');
  return capUtf16PreservingSurrogates(`${base} (${extra})`, MOBILE_VY_RECIPE_PROMPT_MAX);
}

export type ExpandSlashCommandResult =
  | { readonly kind: 'passthrough'; readonly question: string }
  | { readonly kind: 'expanded'; readonly question: string }
  | { readonly kind: 'unmatched' }
  | { readonly kind: 'too-long' };

/**
 * Expands a typed slash command (e.g. `/tomtat` or `/chotgia khach A`) with explicit outcomes for
 * unmatched slash commands and overflowing extra context so callers never burn AI budget or drop text.
 */
export function expandMobileSlashCommandResult(
  input: string,
  recipes: readonly MobileVyRecipe[],
): ExpandSlashCommandResult {
  const query = parseMobileSlashQuery(input);
  if (!query.active) {
    return { kind: 'passthrough', question: input };
  }
  if (query.token === '') {
    return { kind: 'unmatched' };
  }
  const matched = recipes.find((r) => r.slug === query.token);
  if (!matched) {
    return { kind: 'unmatched' };
  }
  const composed = composeMobileRecipeQuestion(matched, query.remainder);
  if (!composed.ok) {
    return { kind: 'too-long' };
  }
  return { kind: 'expanded', question: composed.question };
}

/**
 * If the user typed an exact slash command (for example `/tomtat` or `/chotgia khach A`) and
 * pressed Submit directly, expands it to the matching recipe prompt; otherwise returns the input.
 */
export function expandMobileSlashCommandInput(
  input: string,
  recipes: readonly MobileVyRecipe[],
): string {
  const query = parseMobileSlashQuery(input);
  if (!query.active || query.token === '') return input;
  const matched = recipes.find((r) => r.slug === query.token);
  if (!matched) return input;
  return resolveMobileRecipeQuestion(matched, query.remainder);
}

/**
 * Merges built-in localized recipes with valid personal custom recipes (built-ins first, no duplicate slugs).
 */
export function mergeMobileVyRecipes(
  locale: Locale,
  customRecipes: readonly MobileVyRecipe[],
): MobileVyRecipe[] {
  const builtIns = getBuiltInMobileVyRecipes(locale);
  const seen = new Set<string>(builtIns.map((r) => r.slug));
  const merged: MobileVyRecipe[] = [...builtIns];
  for (const item of customRecipes) {
    if (!item || seen.has(item.slug)) continue;
    seen.add(item.slug);
    merged.push(item);
  }
  return merged;
}

/**
 * Canonical tenant/user scope string `${serverUrl}:${orgSlug}:${userId}`, or null when incomplete.
 */
export function normalizeMobileVyRecipeScope(scope: MobileVyRecipeScope): string | null {
  if (!scope || typeof scope !== 'object') return null;
  const serverUrl = typeof scope.serverUrl === 'string' ? scope.serverUrl.trim() : '';
  const orgSlug = typeof scope.orgSlug === 'string' ? scope.orgSlug.trim() : '';
  const userId = typeof scope.userId === 'string' ? scope.userId.trim() : '';
  if (!serverUrl || !orgSlug || !userId) return null;
  return `${serverUrl}:${orgSlug}:${userId}`;
}

function hashScopeHex(canonicalScope: string): string {
  // Dual independent 32-bit FNV-1a hashes formatted as 16 lowercase hex chars (Keychain-safe key charset).
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < canonicalScope.length; i += 1) {
    const code = canonicalScope.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code ^ ((i + 1) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

/**
 * Builds a Keychain/Keystore-safe storage key (`[A-Za-z0-9._-]`) scoped to `${serverUrl}:${orgSlug}:${userId}`.
 */
export function buildMobileVyRecipeStorageKey(scope: MobileVyRecipeScope): string | null {
  const normalized = normalizeMobileVyRecipeScope(scope);
  if (normalized === null) return null;
  return `${RECIPE_STORAGE_KEY_PREFIX}${hashScopeHex(normalized)}`;
}

interface StoredCustomRecipeRow {
  slug: string;
  label: string;
  prompt: string;
}

interface StoredRecipesEnvelope {
  v: 1;
  scope: string;
  items?: StoredCustomRecipeRow[];
  chunks?: number;
  gen?: number;
}

export type CustomRecipesLoadResult =
  | { readonly ok: true; readonly recipes: MobileVyRecipe[] }
  | { readonly ok: false };

const utf8Encoder = new TextEncoder();

function splitIntoUtf8Chunks(serialized: string, maxChunkBytes: number): string[] {
  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;
  for (const ch of Array.from(serialized)) {
    const chBytes = utf8Encoder.encode(ch).length;
    if (currentBytes + chBytes > maxChunkBytes && current.length > 0) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function sanitizeStoredCustomRows(rows: unknown): MobileVyRecipe[] {
  if (!Array.isArray(rows)) return [];
  const out: MobileVyRecipe[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const candidate = row as Partial<StoredCustomRecipeRow>;
    const slug = sanitizeMobileVyRecipeSlug(candidate.slug);
    if (slug === null || BUILT_IN_MOBILE_VY_RECIPE_SLUGS.has(slug) || seen.has(slug)) {
      continue;
    }
    const prompt = sanitizeMobileVyRecipePrompt(candidate.prompt);
    if (prompt.length < MOBILE_VY_RECIPE_PROMPT_MIN) {
      continue;
    }
    const rawLabel = sanitizeHermesDisplayLine(candidate.label ?? '');
    const label = rawLabel
      ? capUtf16PreservingSurrogates(rawLabel, MOBILE_VY_RECIPE_LABEL_MAX)
      : `/${slug}`;
    seen.add(slug);
    out.push({
      id: `custom:${slug}`,
      slug,
      command: `/${slug}`,
      label,
      description: prompt,
      prompt,
      builtIn: false,
    });
    if (out.length >= MOBILE_VY_CUSTOM_RECIPES_MAX) break;
  }
  return out;
}

function chunkKeyFor(baseKey: string, index: number, gen?: number): string {
  return typeof gen === 'number' && Number.isInteger(gen) && gen > 0
    ? `${baseKey}.g${gen}.${index}`
    : `${baseKey}.${index}`;
}

async function cleanupOldChunkKeys(
  kv: KeyValue,
  baseKey: string,
  prevGen: number | null,
  prevChunks: number,
  skipGen: number | null,
): Promise<void> {
  if (prevGen !== null && prevGen !== skipGen) {
    const count = Math.min(MAX_RECIPE_CHUNKS, Math.max(prevChunks, 0));
    for (let i = 0; i < count; i += 1) {
      await kv.remove(chunkKeyFor(baseKey, i, prevGen)).catch(() => undefined);
    }
  }
  for (let i = 0; i < MAX_RECIPE_CHUNKS; i += 1) {
    await kv.remove(chunkKeyFor(baseKey, i)).catch(() => undefined);
  }
}

/**
 * Loads personal custom Vy Recipes for one `${serverUrl}:${orgSlug}:${userId}` scope from KeyValue
 * storage with fail-closed scope verification, distinguishing genuinely empty storage (`ok: true`)
 * from unreadable/corrupt storage (`ok: false`) so callers never overwrite saved recipes on error.
 */
export async function loadCustomMobileVyRecipesResult(
  kv: KeyValue | null | undefined,
  scope: MobileVyRecipeScope,
): Promise<CustomRecipesLoadResult> {
  if (!kv) return { ok: false };
  const canonicalScope = normalizeMobileVyRecipeScope(scope);
  const baseKey = buildMobileVyRecipeStorageKey(scope);
  if (!canonicalScope || !baseKey) return { ok: false };

  let raw: string | null;
  try {
    raw = await kv.get(baseKey);
  } catch {
    return { ok: false };
  }
  if (raw === null || raw === '') {
    return { ok: true, recipes: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false };
  }
  if (!parsed || typeof parsed !== 'object') return { ok: false };
  const env = parsed as Partial<StoredRecipesEnvelope>;
  if (env.v !== RECIPE_STORAGE_VERSION || env.scope !== canonicalScope) {
    return { ok: false };
  }

  if (Array.isArray(env.items)) {
    return { ok: true, recipes: sanitizeStoredCustomRows(env.items) };
  }

  if (
    typeof env.chunks === 'number' &&
    Number.isInteger(env.chunks) &&
    env.chunks > 0 &&
    env.chunks <= MAX_RECIPE_CHUNKS
  ) {
    const gen =
      typeof env.gen === 'number' && Number.isInteger(env.gen) && env.gen > 0 ? env.gen : undefined;
    const parts: string[] = [];
    for (let i = 0; i < env.chunks; i += 1) {
      try {
        const chunk = await kv.get(chunkKeyFor(baseKey, i, gen));
        if (typeof chunk !== 'string') return { ok: false };
        parts.push(chunk);
      } catch {
        return { ok: false };
      }
    }
    try {
      const inner = JSON.parse(parts.join('')) as unknown;
      if (!Array.isArray(inner)) return { ok: false };
      return { ok: true, recipes: sanitizeStoredCustomRows(inner) };
    } catch {
      return { ok: false };
    }
  }

  return { ok: false };
}

/**
 * Convenience wrapper returning loaded custom recipes or `[]` when empty or unreadable.
 */
export async function loadCustomMobileVyRecipes(
  kv: KeyValue | null | undefined,
  scope: MobileVyRecipeScope,
): Promise<MobileVyRecipe[]> {
  const result = await loadCustomMobileVyRecipesResult(kv, scope);
  return result.ok ? result.recipes : [];
}

/**
 * Persists up to 10 personal custom Vy Recipes for one `${serverUrl}:${orgSlug}:${userId}` scope
 * into KeyValue storage using generation-keyed atomic chunk switching (under 1600 UTF-8 bytes per
 * key) so a mid-write error never corrupts previously committed chunks.
 */
export async function saveCustomMobileVyRecipes(
  kv: KeyValue | null | undefined,
  scope: MobileVyRecipeScope,
  recipes: readonly MobileVyRecipe[],
): Promise<boolean> {
  if (!kv) return false;
  const canonicalScope = normalizeMobileVyRecipeScope(scope);
  const baseKey = buildMobileVyRecipeStorageKey(scope);
  if (!canonicalScope || !baseKey) return false;

  let prevGen: number | null = null;
  let prevChunks = 0;
  let existingRaw: string | null;
  try {
    existingRaw = await kv.get(baseKey);
  } catch {
    return false;
  }
  if (existingRaw) {
    try {
      const existingParsed = JSON.parse(existingRaw) as Partial<StoredRecipesEnvelope>;
      if (
        existingParsed &&
        typeof existingParsed === 'object' &&
        existingParsed.v === RECIPE_STORAGE_VERSION &&
        existingParsed.scope === canonicalScope
      ) {
        if (
          typeof existingParsed.gen === 'number' &&
          Number.isInteger(existingParsed.gen) &&
          existingParsed.gen > 0
        ) {
          prevGen = existingParsed.gen;
        }
        if (
          typeof existingParsed.chunks === 'number' &&
          Number.isInteger(existingParsed.chunks) &&
          existingParsed.chunks > 0
        ) {
          prevChunks = Math.min(MAX_RECIPE_CHUNKS, existingParsed.chunks);
        }
      }
    } catch {
      // Corrupt JSON in existing manifest can be overwritten cleanly on save.
    }
  }

  const cleaned = sanitizeStoredCustomRows(recipes);
  const rows: StoredCustomRecipeRow[] = cleaned.map((r) => ({
    slug: r.slug,
    label: r.label,
    prompt: r.prompt,
  }));

  if (rows.length === 0) {
    try {
      await kv.remove(baseKey);
      await cleanupOldChunkKeys(kv, baseKey, prevGen, prevChunks, null);
      return true;
    } catch {
      return false;
    }
  }

  const inlinePayload: StoredRecipesEnvelope = {
    v: RECIPE_STORAGE_VERSION,
    scope: canonicalScope,
    items: rows,
  };
  const inlineSerialized = JSON.stringify(inlinePayload);

  if (utf8Encoder.encode(inlineSerialized).length <= MAX_RECIPE_CHUNK_BYTES) {
    try {
      await kv.set(baseKey, inlineSerialized);
      await cleanupOldChunkKeys(kv, baseKey, prevGen, prevChunks, null);
      return true;
    } catch {
      return false;
    }
  }

  const chunks = splitIntoUtf8Chunks(JSON.stringify(rows), MAX_RECIPE_CHUNK_BYTES);
  if (chunks.length > MAX_RECIPE_CHUNKS) {
    return false;
  }
  const nextGen = (prevGen ?? 0) + 1;
  let writtenChunks = 0;
  try {
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i];
      if (chunk === undefined) return false;
      await kv.set(chunkKeyFor(baseKey, i, nextGen), chunk);
      writtenChunks = i + 1;
    }
    const manifest: StoredRecipesEnvelope = {
      v: RECIPE_STORAGE_VERSION,
      scope: canonicalScope,
      chunks: chunks.length,
      gen: nextGen,
    };
    await kv.set(baseKey, JSON.stringify(manifest));
    await cleanupOldChunkKeys(kv, baseKey, prevGen, prevChunks, nextGen);
    return true;
  } catch {
    for (let i = 0; i < writtenChunks; i += 1) {
      await kv.remove(chunkKeyFor(baseKey, i, nextGen)).catch(() => undefined);
    }
    return false;
  }
}

let cachedSecureKvPromise: Promise<KeyValue | null> | null = null;

/**
 * Lazily resolves the platform `secureKeyValue` store without introducing a top-level native
 * module import that would fail in pure unit-test environments.
 */
export function resolveDefaultMobileRecipeKeyValue(): Promise<KeyValue | null> {
  if (cachedSecureKvPromise === null) {
    cachedSecureKvPromise = import('../../platform/secure-store.ts')
      .then((mod) => mod.secureKeyValue ?? null)
      .catch(() => null);
  }
  return cachedSecureKvPromise;
}
