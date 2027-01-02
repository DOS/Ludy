// SPDX-License-Identifier: AGPL-3.0-only
// Auto-broadcast rich, user-facing Vietnamese release changelogs to Telegram and Zalo Bot (#14208).
// Zero external dependencies (Node built-ins only). Missing channel secrets skip cleanly with exit 0.
// Supports `--dry-run` for secret-free CI verification.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const TELEGRAM_API_BASE = 'https://api.telegram.org';
export const DEFAULT_ZALO_BOT_API_BASE = 'https://bot-api.zaloplatforms.com';
export const ALLOWED_ZALO_BOT_HOSTS = Object.freeze([
  'bot-api.zaloplatforms.com',
  'bot-api.zapps.me',
]);
export const TELEGRAM_MAX_CHARS = 4000;
export const ZALO_MAX_CHARS = 1900;
export const DEFAULT_TIMEOUT_MS = 15_000;
export const MAX_CHUNKS_PER_CHANNEL = 30;
export const MAX_RETRY_AFTER_MS = 5_000;
const MAX_ERROR_SNIPPET = 240;
const MAX_RESPONSE_BYTES = 16 * 1024;
const VN_TIME_ZONE = 'Asia/Ho_Chi_Minh';

const REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TOKEN_ALLOWLIST_RE = /^[A-Za-z0-9:_.-]+$/;
const TRAILING_PR_RE = /\(#(\d+)\)\s*$/;
const REFS_TAG_RE = /\s*\(Refs?\s+#\d+(?:\s*,\s*#\d+)*\)/gi;
const CONVENTIONAL_RE = /^([a-z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$/i;
const REVERT_QUOTED_RE = /^revert\s+"(.+)"\s*(?:\(#\d+\))?\s*$/i;
const REVERT_COLON_RE = /^revert(?:\([^)]*\))?:\s*(.+)$/i;
const REAPPLY_QUOTED_RE = /^reapply\s+"(.+)"\s*(?:\(#\d+\))?\s*$/i;
const BULLET_RE = /^\s*[-*+]\s+(.+)$/;

const EMPTY_PLACEHOLDERS = new Set([
  '',
  '-',
  'none',
  'n/a',
  'na',
  'bản này không có thay đổi nào bạn cần biết',
  'không có thay đổi nào bạn cần biết',
]);

const NOISE_TYPES = new Set([
  'test',
  'tests',
  'ci',
  'chore',
  'docs',
  'doc',
  'refactor',
  'style',
  'build',
  'revert',
]);

const NOISE_SCOPES = new Set([
  'ci',
  'test',
  'tests',
  'docs',
  'doc',
  'deps',
  'deps-dev',
  'release',
  'lint',
  'format',
  'tooling',
  'build',
  'e2e',
  'canary',
]);

const FEATURE_TYPES = new Set(['feat', 'feature']);
const IMPROVEMENT_TYPES = new Set(['perf', 'ux', 'ui', 'enhance', 'improvement', 'a11y']);
const FIX_TYPES = new Set(['fix', 'hotfix', 'security']);
const KNOWN_CONVENTIONAL_TYPES = new Set([
  ...NOISE_TYPES,
  ...FEATURE_TYPES,
  ...IMPROVEMENT_TYPES,
  ...FIX_TYPES,
]);

const INTERNAL_NOISE_PATTERNS = [
  /\bflaky(?:\s+tests?)?\b/i,
  /\binvariant(?:\s+tests?|\s+suite|\s+shard)?\b/i,
  /\b(?:pgtap|vitest|playwright|canary)\b/i,
  /\b(?:unit|db|ssr(?:\s+unit)?|e2e|integration|smoke)\s+tests?\b/i,
  /\brollover\s+failures?\s+in\s+\d+\s+(?:db|ssr|unit)\s+tests?\b/i,
  /\b(?:spec|test)\.ts\b/i,
  /\bchore\((?:ci|deps|deps-dev|release|test|docs|build|lint)\)/i,
  /\b(?:test|ci|docs|refactor|build|style)\([a-z0-9_, -]*\):/i,
  /\.easignore\b/i,
  /\bwif\s+workflow\b/i,
  /\bgoogle\s+play\s+internal\s+submit\b/i,
  /\bpartial\s+concurrent\s+index\b/i,
  /\badd\s+(?:partial\s+|unique\s+|concurrent\s+)?index\s+on\b/i,
];

const VI_FIX_PREFIX_RE = /^(?:sửa|khắc phục|vá|chặn|ngăn|fix|bảo mật)(?![\p{L}\p{N}_])/iu;
const VI_IMPROVEMENT_PREFIX_RE =
  /^(?:cải thiện|tối ưu|tăng tốc|nâng cấp|rút gọn|làm mượt|điều chỉnh|tải trước|giảm độ trễ)(?![\p{L}\p{N}_])/iu;
const VI_FEATURE_PREFIX_RE =
  /^(?:thêm|bổ sung|ra mắt|hỗ trợ|cho phép|tích hợp|mở|tạo|triển khai|giới thiệu|xuất|nhập|kết nối|xây dựng)(?![\p{L}\p{N}_])/iu;

export const SECTION_HEADERS = Object.freeze({
  highlights: '🌟 Điểm nổi bật',
  features: '✨ Tính năng mới',
  improvements: '⚡ Cải thiện & Tốc độ',
  fixes: '🛠️ Sửa lỗi quan trọng',
});

/**
 * Format a date in Vietnam timezone (`YYYY-MM-DD`).
 * @param {Date} [date]
 * @returns {string}
 */
export function formatVietnamDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: VN_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

/**
 * Check whether a string contains ASCII control characters (0x00-0x1f or 0x7f).
 * @param {string} value
 * @returns {boolean}
 */
function hasControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Remove HTML comments until none remain (handles nested/unclosed comments safely).
 * @param {string} text
 * @returns {string}
 */
function withoutComments(text) {
  let previous;
  let current = text;
  do {
    previous = current;
    current = current.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  } while (current !== previous);
  return current;
}

/**
 * Decode `&lt;` and `&gt;` emitted by `tools/release-notes.mjs` for plain-text bot channels.
 * @param {string} text
 * @returns {string}
 */
function decodeReleaseNoteEntities(text) {
  return text.replaceAll('&lt;', '<').replaceAll('&gt;', '>');
}

/**
 * Strip raw secrets, bot path tokens, and control characters from log/error strings.
 * @param {unknown} input
 * @param {readonly (string | undefined | null)[]} [secrets]
 * @returns {string}
 */
export function redactSecrets(input, secrets = []) {
  let text = String(input ?? '');
  for (const raw of secrets) {
    if (!raw) continue;
    text = text.replaceAll(raw, '[REDACTED]');
    const encoded = encodeURIComponent(raw);
    if (encoded && encoded !== raw) {
      text = text.replaceAll(encoded, '[REDACTED]');
    }
  }
  text = text.replace(/\/bot[^/\s?#"'`]+/gi, '/bot[REDACTED]');
  text = text.replace(/https?:\/\/[^\s"'`<>]*\/bot\[REDACTED\][^\s"'`<>]*/gi, '[REDACTED_URL]');
  let clean = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x0a || code === 0x0d || code === 0x09) {
      clean += ' ';
    } else if (code >= 0x20 && code !== 0x7f) {
      clean += text[i];
    }
  }
  clean = clean.replace(/\s+/g, ' ').trim();
  return clean.length > MAX_ERROR_SNIPPET ? `${clean.slice(0, MAX_ERROR_SNIPPET - 1)}…` : clean;
}

/**
 * Validate a git tag / ref against path and flag injection.
 * @param {string | undefined} ref
 * @returns {boolean}
 */
export function isValidRef(ref) {
  return typeof ref === 'string' && REF_PATTERN.test(ref) && !ref.includes('..');
}

/**
 * Validate a GitHub repository slug (`owner/name`, no `..`).
 * @param {string | undefined} repo
 * @returns {boolean}
 */
function isValidRepo(repo) {
  return typeof repo === 'string' && REPO_PATTERN.test(repo) && !repo.includes('..');
}

/**
 * Validate optional `ZALO_BOT_API_BASE` strictly as HTTPS on an allowlisted Zalo Bot host.
 * @param {string | undefined} raw
 * @returns {string}
 */
export function validateZaloApiBase(raw) {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return DEFAULT_ZALO_BOT_API_BASE;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('ZALO_BOT_API_BASE must be a valid HTTPS URL');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('ZALO_BOT_API_BASE must use HTTPS');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('ZALO_BOT_API_BASE must not contain credentials, query, or fragment');
  }
  if (parsed.port && parsed.port !== '443') {
    throw new Error('ZALO_BOT_API_BASE must use the default HTTPS port');
  }
  if (parsed.pathname && parsed.pathname !== '/') {
    throw new Error('ZALO_BOT_API_BASE must be an origin URL without a path');
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_ZALO_BOT_HOSTS.includes(host)) {
    throw new Error(`ZALO_BOT_API_BASE host is not allowlisted (expected ${ALLOWED_ZALO_BOT_HOSTS.join(' or ')})`);
  }
  return parsed.origin;
}

/**
 * Validate a bot token strictly against an allowlist preserving literal `:` (required by Telegram and Zalo Bot APIs).
 * @param {string | undefined} raw
 * @returns {string | null}
 */
function normalizeToken(raw) {
  const value = (raw ?? '').trim();
  if (!value) return null;
  if (!TOKEN_ALLOWLIST_RE.test(value) || value.includes('..') || value.startsWith('.') || value.endsWith('.')) {
    throw new Error('Bot token contains invalid characters');
  }
  return value;
}

/**
 * Validate a chat ID (non-empty, no control chars or newlines).
 * @param {string | undefined} raw
 * @returns {string | null}
 */
function normalizeChatId(raw) {
  const value = (raw ?? '').trim();
  if (!value) return null;
  if (hasControlChar(value)) {
    throw new Error('Chat ID contains invalid control characters');
  }
  return value;
}

/**
 * Validate an optional HTTPS release URL.
 * @param {string} raw
 * @returns {string}
 */
function validateReleaseUrl(raw) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('release URL must be a valid HTTPS URL');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('release URL must use HTTPS without credentials');
  }
  return parsed.href;
}

/**
 * Return the trailing PR number if present (e.g. `(#14088)` -> `14088`).
 * @param {string} line
 * @returns {number | null}
 */
function extractPrNumber(line) {
  const match = TRAILING_PR_RE.exec(line.trim());
  return match ? Number(match[1]) : null;
}

/**
 * Unwrap one or more `Revert "..."` / `revert: ...` layers, counting revert depth for reland handling.
 * @param {string} raw
 * @returns {{ depth: number, target: string, pr: number | null }}
 */
function unwrapRevert(raw) {
  let current = raw.replace(/\s+/g, ' ').trim();
  const pr = extractPrNumber(current);
  let depth = 0;

  while (depth < 8) {
    const reapply = REAPPLY_QUOTED_RE.exec(current);
    if (reapply) {
      depth += 2;
      current = reapply[1].replaceAll('\\"', '"').replace(/\s+/g, ' ').trim();
      continue;
    }
    const quoted = REVERT_QUOTED_RE.exec(current);
    if (quoted) {
      depth += 1;
      current = quoted[1].replaceAll('\\"', '"').replace(/\s+/g, ' ').trim();
      continue;
    }
    const colon = REVERT_COLON_RE.exec(current);
    if (colon) {
      depth += 1;
      const inner = colon[1].replace(/\s+/g, ' ').trim();
      if (inner.startsWith('"') && inner.endsWith('"') && inner.length >= 2) {
        current = inner.slice(1, -1).replaceAll('\\"', '"').trim();
      } else {
        current = inner;
      }
      continue;
    }
    break;
  }

  return { depth, target: current, pr };
}

/**
 * Normalize a commit subject for revert-pair matching (strip trailing PR number and whitespace).
 * @param {string} subject
 * @returns {string}
 */
function normalizeForRevertMatch(subject) {
  return subject
    .replace(TRAILING_PR_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Resolve revert pairs and relands (even depth = active, odd depth = reverted).
 * Expects `entries` newest-first (standard `git log` order), processes oldest-first,
 * and returns `{ activeEntries, revertedPrs }`.
 * @param {readonly string[]} entries
 * @returns {{ activeEntries: string[], revertedPrs: Set<number> }}
 */
export function resolveRevertState(entries) {
  /** @type {Map<string, { entry: string, parity: number, prs: Set<number> }>} */
  const stateByKey = new Map();
  /** @type {Set<number>} */
  const revertedPrs = new Set();

  for (const rawEntry of [...entries].reverse()) {
    const trimmed = rawEntry.trim();
    if (!trimmed) continue;
    const { depth, target, pr } = unwrapRevert(trimmed);
    const key = normalizeForRevertMatch(target);
    if (!key) continue;

    const existing = stateByKey.get(key);
    if (depth === 0) {
      if (existing) {
        existing.entry = trimmed;
        existing.parity = 0;
        if (pr !== null) existing.prs.add(pr);
      } else {
        const prs = new Set();
        if (pr !== null) prs.add(pr);
        stateByKey.set(key, { entry: trimmed, parity: 0, prs });
      }
    } else {
      const targetPr = extractPrNumber(target);
      if (existing) {
        existing.parity = depth % 2;
        if (targetPr !== null) existing.prs.add(targetPr);
      } else {
        // Standalone revert whose original is outside this range: track it as reverted (odd parity) or reland (even).
        const prs = new Set();
        if (targetPr !== null) prs.add(targetPr);
        stateByKey.set(key, { entry: target, parity: depth % 2, prs });
      }
    }
  }

  /** @type {Set<string>} */
  const activeKeys = new Set();
  for (const [key, state] of stateByKey.entries()) {
    if (state.parity % 2 === 1) {
      for (const pr of state.prs) revertedPrs.add(pr);
    } else {
      activeKeys.add(key);
    }
  }

  const activeEntries = [];
  const emittedKeys = new Set();
  for (const rawEntry of entries) {
    const trimmed = rawEntry.trim();
    if (!trimmed) continue;
    const { depth, target } = unwrapRevert(trimmed);
    const key = normalizeForRevertMatch(target);
    if (!activeKeys.has(key) || emittedKeys.has(key)) continue;
    // Skip raw odd-depth revert entries; emit the tracked original entry so PR numbers stay intact.
    if (depth % 2 === 1) continue;
    emittedKeys.add(key);
    activeEntries.push(stateByKey.get(key)?.entry ?? target);
  }

  return { activeEntries, revertedPrs };
}

/**
 * Remove revert commits and their reverted counterparts while restoring relanded commits.
 * @param {readonly string[]} entries
 * @returns {string[]}
 */
export function filterRevertPairs(entries) {
  return resolveRevertState(entries).activeEntries;
}

/**
 * Check if a line is empty placeholder text or internal test/CI noise.
 * @param {string} raw
 * @param {{ isCommitSubject?: boolean }} [options]
 * @returns {boolean}
 */
export function isNoiseEntry(raw, { isCommitSubject = true } = {}) {
  const trimmed = raw.replace(/\s+/g, ' ').trim();
  if (!trimmed) return true;
  const lowered = trimmed.toLowerCase().replace(/[.]+$/, '');
  if (EMPTY_PLACEHOLDERS.has(lowered)) return true;

  if (REVERT_QUOTED_RE.test(trimmed) || REVERT_COLON_RE.test(trimmed)) return true;

  const conv = CONVENTIONAL_RE.exec(trimmed);
  if (conv && (isCommitSubject || KNOWN_CONVENTIONAL_TYPES.has(conv[1].toLowerCase()))) {
    const type = conv[1].toLowerCase();
    const scopeParts = (conv[2] ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const body = conv[4];

    if (NOISE_TYPES.has(type)) return true;
    if (scopeParts.length > 0 && scopeParts.every((s) => NOISE_SCOPES.has(s))) return true;
    for (const pattern of INTERNAL_NOISE_PATTERNS) {
      if (pattern.test(body) || pattern.test(trimmed)) return true;
    }
    return false;
  }

  for (const pattern of INTERNAL_NOISE_PATTERNS) {
    if (pattern.test(trimmed)) return true;
  }
  return false;
}

/**
 * Format a kept entry while preserving its full, detailed description.
 * @param {string} raw
 * @param {{ isCommitSubject?: boolean }} [options]
 * @returns {string}
 */
function formatEntryText(raw, { isCommitSubject = true } = {}) {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  const prMatch = TRAILING_PR_RE.exec(cleaned);
  const prSuffix = prMatch ? ` (#${prMatch[1]})` : '';
  const withoutPr = prMatch ? cleaned.slice(0, prMatch.index).trim() : cleaned;
  const withoutRefs = withoutPr.replace(REFS_TAG_RE, '').replace(/\s+/g, ' ').trim();

  const conv = CONVENTIONAL_RE.exec(withoutRefs);
  if (conv && (isCommitSubject || KNOWN_CONVENTIONAL_TYPES.has(conv[1].toLowerCase()))) {
    const scope = (conv[2] ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .join(', ');
    const description = conv[4].trim();
    const label = scope ? `[${scope}] ${description}` : description;
    return `${label}${prSuffix}`;
  }
  return `${withoutRefs}${prSuffix}`;
}

/**
 * Classify a single line into `features`, `improvements`, `fixes`, or `null` (noise).
 * @param {string} raw
 * @param {{ isCommitSubject?: boolean, hintCategory?: 'features' | 'improvements' | 'fixes' | null }} [options]
 * @returns {'features' | 'improvements' | 'fixes' | null}
 */
export function classifyEntry(raw, { isCommitSubject = true, hintCategory = null } = {}) {
  if (isNoiseEntry(raw, { isCommitSubject })) return null;
  const trimmed = raw.replace(/\s+/g, ' ').trim();

  const conv = CONVENTIONAL_RE.exec(trimmed);
  if (conv && KNOWN_CONVENTIONAL_TYPES.has(conv[1].toLowerCase())) {
    const type = conv[1].toLowerCase();
    if (FEATURE_TYPES.has(type)) return 'features';
    if (IMPROVEMENT_TYPES.has(type)) return 'improvements';
    if (FIX_TYPES.has(type)) return 'fixes';
    return null;
  }

  // Strip optional app prefix (e.g. "Mail: Sửa lỗi ...") before matching Vietnamese action verbs.
  const withoutAppPrefix = trimmed.replace(/^[^:]{1,32}:\s+/, '').trim();
  const candidates = [trimmed, withoutAppPrefix];
  for (const candidate of candidates) {
    if (VI_FIX_PREFIX_RE.test(candidate)) return 'fixes';
    if (VI_IMPROVEMENT_PREFIX_RE.test(candidate)) return 'improvements';
    if (VI_FEATURE_PREFIX_RE.test(candidate)) return 'features';
  }
  if (hintCategory) return hintCategory;
  return 'features';
}

/**
 * Extract bullet lines from release notes markdown (ignoring headings, comments, and empty placeholders).
 * Decodes `&lt;` / `&gt;` written by `tools/release-notes.mjs` for plain-text bot messages.
 * @param {string | null | undefined} markdown
 * @returns {string[]}
 */
export function parseReleaseNotesMarkdown(markdown) {
  if (!markdown) return [];
  const cleaned = withoutComments(String(markdown));
  const out = [];
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const match = BULLET_RE.exec(rawLine);
    if (!match) continue;
    const text = decodeReleaseNoteEntities(match[1].replace(/\s+/g, ' ').trim());
    const lowered = text.toLowerCase().replace(/[.]+$/, '');
    if (!text || EMPTY_PLACEHOLDERS.has(lowered)) continue;
    out.push(text);
  }
  return out;
}

/**
 * Group release note bullets and/or commit subjects into Vietnamese sections.
 * Vietnamese release notes take precedence over commit subjects referencing the same PR number.
 * Reverted PR numbers from git history are excluded across both sources.
 * @param {{ releaseNotesMarkdown?: string, subjects?: readonly string[] }} input
 * @returns {{ features: string[], improvements: string[], fixes: string[] }}
 */
export function collectReleaseEntries({ releaseNotesMarkdown = '', subjects = [] }) {
  const groups = { features: [], improvements: [], fixes: [] };
  const seenPrs = new Set();
  const seenTexts = new Set();

  const { activeEntries: activeSubjects, revertedPrs } = resolveRevertState(subjects);
  /** @type {Map<number, 'features' | 'improvements' | 'fixes'>} */
  const subjectCategoryByPr = new Map();
  for (const subject of activeSubjects) {
    const pr = extractPrNumber(subject);
    if (pr === null) continue;
    const category = classifyEntry(subject, { isCommitSubject: true });
    if (category) subjectCategoryByPr.set(pr, category);
  }

  const pushEntry = (raw, { isCommitSubject }) => {
    const pr = extractPrNumber(raw);
    if (pr !== null && revertedPrs.has(pr)) return;
    if (pr !== null && seenPrs.has(pr)) return;
    const hintCategory = !isCommitSubject && pr !== null ? (subjectCategoryByPr.get(pr) ?? null) : null;
    const category = classifyEntry(raw, { isCommitSubject, hintCategory });
    if (!category) return;
    const text = formatEntryText(raw, { isCommitSubject });
    const key = text.toLowerCase();
    if (!text || seenTexts.has(key)) return;
    if (pr !== null) seenPrs.add(pr);
    seenTexts.add(key);
    groups[category].push(text);
  };

  const parsedNotes = parseReleaseNotesMarkdown(releaseNotesMarkdown);
  const { activeEntries: activeNotes } = resolveRevertState(parsedNotes);
  for (const note of activeNotes) {
    pushEntry(note, { isCommitSubject: false });
  }
  for (const subject of activeSubjects) {
    pushEntry(subject, { isCommitSubject: true });
  }

  return groups;
}

const HEX4_RE = /^[0-9a-fA-F]{4}$/;

/**
 * Skip a JS/TS string literal starting at `quoteIndex` and return decoded text + end index.
 * @param {string} src
 * @param {number} quoteIndex
 * @returns {{ value: string, end: number } | null}
 */
function readStringLiteral(src, quoteIndex) {
  const quote = src[quoteIndex];
  if (quote !== "'" && quote !== '"' && quote !== '`') return null;
  let value = '';
  let i = quoteIndex + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      if (i + 1 >= src.length) return null;
      const next = src[i + 1];
      if (next === 'n') value += '\n';
      else if (next === 'r') value += '\r';
      else if (next === 't') value += '\t';
      else if (next === 'u') {
        const hex = src.slice(i + 2, i + 6);
        if (HEX4_RE.test(hex)) {
          const code = Number.parseInt(hex, 16);
          if (code >= 0xd800 && code <= 0xdbff) {
            const lowHex = src[i + 6] === '\\' && src[i + 7] === 'u' ? src.slice(i + 8, i + 12) : '';
            const low = HEX4_RE.test(lowHex) ? Number.parseInt(lowHex, 16) : -1;
            if (low >= 0xdc00 && low <= 0xdfff) {
              value += String.fromCharCode(code, low);
              i += 12;
              continue;
            }
            // Replace unpaired high surrogate with U+FFFD rather than emitting an ill-formed UTF-16 unit.
            value += '\uFFFD';
          } else if (code >= 0xdc00 && code <= 0xdfff) {
            // Replace unpaired low surrogate with U+FFFD.
            value += '\uFFFD';
          } else {
            value += String.fromCharCode(code);
          }
          i += 6;
          continue;
        }
        value += next;
      } else value += next;
      i += 2;
      continue;
    }
    if (ch === quote) {
      return { value, end: i + 1 };
    }
    value += ch;
    i += 1;
  }
  return null;
}

/**
 * Skip whitespace and JS comments starting at `start`.
 * @param {string} src
 * @param {number} start
 * @returns {number}
 */
function skipTrivia(src, start) {
  let i = start;
  while (i < src.length) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      const end = src.indexOf('\n', i + 2);
      i = end === -1 ? src.length : end + 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      if (end === -1) return src.length;
      i = end + 2;
      continue;
    }
    break;
  }
  return i;
}

/**
 * Find the matching closing delimiter (`}` or `]`) ignoring strings and comments.
 * @param {string} src
 * @param {number} openIndex
 * @param {string} openChar
 * @param {string} closeChar
 * @returns {number}
 */
function findMatchingClose(src, openIndex, openChar, closeChar) {
  let depth = 0;
  let i = openIndex;
  while (i < src.length) {
    i = skipTrivia(src, i);
    if (i >= src.length) return -1;
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const str = readStringLiteral(src, i);
      if (!str) return -1;
      i = str.end;
      continue;
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/**
 * Read a top-level property value start index inside an object body (ignoring nested objects/arrays/strings).
 * @param {string} objectBody
 * @param {string} key
 * @returns {number}
 */
function findTopLevelPropertyValueStart(objectBody, key) {
  let i = 0;
  let atPropertyStart = true;

  while (i < objectBody.length) {
    i = skipTrivia(objectBody, i);
    if (i >= objectBody.length) break;
    const ch = objectBody[i];

    if (ch === "'" || ch === '"' || ch === '`') {
      const str = readStringLiteral(objectBody, i);
      if (!str) return -1;
      i = str.end;
      if (atPropertyStart && str.value === key) {
        const afterKey = skipTrivia(objectBody, i);
        if (objectBody[afterKey] === ':') {
          return skipTrivia(objectBody, afterKey + 1);
        }
      }
      atPropertyStart = false;
      continue;
    }

    if (ch === '{') {
      const close = findMatchingClose(objectBody, i, '{', '}');
      if (close === -1) return -1;
      i = close + 1;
      atPropertyStart = false;
      continue;
    }
    if (ch === '[') {
      const close = findMatchingClose(objectBody, i, '[', ']');
      if (close === -1) return -1;
      i = close + 1;
      atPropertyStart = false;
      continue;
    }
    if (ch === ',') {
      i += 1;
      atPropertyStart = true;
      continue;
    }

    if (atPropertyStart && /[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < objectBody.length && /[A-Za-z0-9_$]/.test(objectBody[end])) {
        end += 1;
      }
      const ident = objectBody.slice(i, end);
      const afterIdent = skipTrivia(objectBody, end);
      if (ident === key && objectBody[afterIdent] === ':') {
        return skipTrivia(objectBody, afterIdent + 1);
      }
      i = end;
      atPropertyStart = false;
      continue;
    }

    i += 1;
  }

  return -1;
}

/**
 * Extract top-level object property string value (e.g. `id: 'v0.3.114'`) inside an object slice.
 * @param {string} objectBody
 * @param {string} key
 * @returns {string | null}
 */
function readStringProperty(objectBody, key) {
  const valStart = findTopLevelPropertyValueStart(objectBody, key);
  if (valStart === -1) return null;
  const str = readStringLiteral(objectBody, valStart);
  return str ? str.value : null;
}

/**
 * Extract the inner slice of a top-level object/array property by key inside an object body.
 * @param {string} objectBody
 * @param {string} key
 * @param {string} openChar
 * @param {string} closeChar
 * @returns {string | null}
 */
function readDelimitedProperty(objectBody, key, openChar, closeChar) {
  const valStart = findTopLevelPropertyValueStart(objectBody, key);
  if (valStart === -1 || objectBody[valStart] !== openChar) return null;
  const closeIndex = findMatchingClose(objectBody, valStart, openChar, closeChar);
  if (closeIndex === -1) return null;
  return objectBody.slice(valStart + 1, closeIndex);
}

/**
 * Safely parse curated Vietnamese highlights from `apps/app/src/lib/whats-new.ts` without eval/import.
 * @param {string | null | undefined} source
 * @returns {{ id: string, version: string, date: string | null, titleVi: string | null, highlightsVi: string[] }[]}
 */
export function parseWhatsNewEntries(source) {
  if (!source) return [];
  const marker = /export\s+const\s+WHATS_NEW_ENTRIES\b[^=]*=\s*\[/.exec(source);
  if (!marker) return [];
  const arrayStart = marker.index + marker[0].length - 1;
  const arrayEnd = findMatchingClose(source, arrayStart, '[', ']');
  if (arrayEnd === -1) return [];

  const entries = [];
  let i = arrayStart + 1;
  while (i < arrayEnd) {
    i = skipTrivia(source, i);
    if (i >= arrayEnd) break;
    if (source[i] !== '{') {
      i += 1;
      continue;
    }
    const objEnd = findMatchingClose(source, i, '{', '}');
    if (objEnd === -1 || objEnd > arrayEnd) break;
    const body = source.slice(i + 1, objEnd);
    i = objEnd + 1;

    const id = readStringProperty(body, 'id') ?? '';
    const version = readStringProperty(body, 'version') ?? id;
    const dateRaw = readStringProperty(body, 'date');
    const date = dateRaw && DATE_PATTERN.test(dateRaw) ? dateRaw : null;
    const titleObj = readDelimitedProperty(body, 'title', '{', '}');
    const titleVi = titleObj ? readStringProperty(titleObj, 'vi') : null;

    const highlightsVi = [];
    const highlightsArr = readDelimitedProperty(body, 'highlights', '[', ']');
    if (highlightsArr) {
      let h = 0;
      while (h < highlightsArr.length) {
        h = skipTrivia(highlightsArr, h);
        if (h >= highlightsArr.length) break;
        if (highlightsArr[h] !== '{') {
          h += 1;
          continue;
        }
        const hEnd = findMatchingClose(highlightsArr, h, '{', '}');
        if (hEnd === -1) break;
        const hBody = highlightsArr.slice(h + 1, hEnd);
        const vi = readStringProperty(hBody, 'vi');
        if (vi && vi.trim()) highlightsVi.push(vi.replace(/\s+/g, ' ').trim());
        h = hEnd + 1;
      }
    }

    if (id || version) {
      entries.push({
        id: id || version,
        version: version || id,
        date,
        titleVi: titleVi ? titleVi.replace(/\s+/g, ' ').trim() : null,
        highlightsVi,
      });
    }
  }

  return entries;
}

/**
 * Find the curated `whats-new.ts` entry matching the given tag (with or without leading `v`).
 * @param {readonly { id: string, version: string, date: string | null, titleVi: string | null, highlightsVi: string[] }[]} entries
 * @param {string} tag
 */
export function findWhatsNewEntry(entries, tag) {
  const bare = tag.startsWith('v') ? tag.slice(1) : tag;
  const prefixed = `v${bare}`;
  return (
    entries.find((entry) => entry.id === tag || entry.version === tag) ??
    entries.find((entry) => entry.id === bare || entry.version === bare) ??
    entries.find((entry) => entry.id === prefixed || entry.version === prefixed) ??
    null
  );
}

/**
 * Safely split a single long line without cutting mid-sentence or splitting UTF-16 surrogate pairs.
 * @param {string} line
 * @param {number} maxChars
 * @returns {string[]}
 */
function splitLongLine(line, maxChars) {
  const parts = [];
  let rest = line;
  while (rest.length > maxChars) {
    let cut = rest.lastIndexOf(' ', maxChars);
    if (cut <= 0) {
      cut = maxChars;
      const prevCode = rest.charCodeAt(cut - 1);
      if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
        cut -= 1;
      }
    }
    const piece = rest.slice(0, cut).trimEnd();
    if (piece) parts.push(piece);
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

/**
 * Split text cleanly on line boundaries within `maxChars`.
 * When multiple chunks are needed, prepends `label (phần k/N)` to continuation chunks while staying <= `maxChars`.
 * @param {string} text
 * @param {number} maxChars
 * @param {{ tag?: string, releaseUrl?: string, maxChunks?: number }} [options]
 * @returns {string[]}
 */
export function chunkMessage(text, maxChars, { tag = '', releaseUrl = '', maxChunks = MAX_CHUNKS_PER_CHANNEL } = {}) {
  if (!Number.isInteger(maxChars) || maxChars < 100) {
    throw new Error('maxChars must be an integer >= 100');
  }
  const normalized = String(text ?? '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];

  const headerSample = `Ludy ${tag} (phần 99/99)\n\n`.length;
  const headerReserve = tag ? Math.min(headerSample, Math.floor(maxChars / 4)) : 0;
  const packLimit = Math.max(100, maxChars - headerReserve);

  const rawLines = [];
  for (const line of normalized.split('\n')) {
    if (line.length <= packLimit) {
      rawLines.push(line);
    } else {
      rawLines.push(...splitLongLine(line, packLimit));
    }
  }

  const rawChunks = [];
  let current = '';
  for (const line of rawLines) {
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length <= packLimit) {
      current = candidate;
    } else {
      if (current) rawChunks.push(current.trimEnd());
      current = line.trimStart();
    }
  }
  if (current) rawChunks.push(current.trimEnd());

  let finalChunks = rawChunks;
  if (finalChunks.length > maxChunks) {
    const droppedChunks = finalChunks.length - maxChunks;
    const overflowNote = releaseUrl
      ? `… còn ${droppedChunks} phần nữa (đã chạm giới hạn tin nhắn). Xem thêm: ${releaseUrl}`
      : `… còn ${droppedChunks} phần nữa (đã chạm giới hạn tin nhắn).`;
    const keepCount = Math.max(1, maxChunks);
    const trimmed = finalChunks.slice(0, keepCount);
    const lastIdx = trimmed.length - 1;
    const budget = Math.max(0, packLimit - overflowNote.length - 2);
    let lastBody = trimmed[lastIdx];
    while (lastBody.length > budget) {
      const nl = lastBody.lastIndexOf('\n');
      if (nl <= 0) {
        lastBody = lastBody.slice(0, budget).trimEnd();
        break;
      }
      lastBody = lastBody.slice(0, nl).trimEnd();
    }
    trimmed[lastIdx] = lastBody ? `${lastBody}\n\n${overflowNote}` : overflowNote;
    finalChunks = trimmed;
  }

  if (finalChunks.length <= 1 || !tag) {
    return finalChunks.map((chunk) => (chunk.length <= maxChars ? chunk : chunk.slice(0, maxChars)));
  }

  const total = finalChunks.length;
  return finalChunks.map((chunk, idx) => {
    const header = `Ludy ${tag} (phần ${idx + 1}/${total})`;
    if (idx === 0 && chunk.includes(tag)) {
      const withMarker = `${chunk}\n\n(phần 1/${total})`;
      return withMarker.length <= maxChars ? withMarker : chunk;
    }
    const prefixed = `${header}\n\n${chunk}`;
    return prefixed.length <= maxChars ? prefixed : chunk.slice(0, maxChars);
  });
}

/**
 * Render the complete Vietnamese release broadcast message.
 * @param {{
 *   tag: string,
 *   date?: string,
 *   releaseUrl: string,
 *   whatsNew?: { titleVi: string | null, highlightsVi: readonly string[] } | null,
 *   groups: { features: readonly string[], improvements: readonly string[], fixes: readonly string[] },
 * }} input
 * @returns {string}
 */
export function formatReleaseBroadcast({ tag, date = '', releaseUrl, whatsNew = null, groups }) {
  const safeDate = DATE_PATTERN.test(date) ? date : '';
  const header = safeDate ? `🚀 Ludy ${tag} đã phát hành (${safeDate})` : `🚀 Ludy ${tag} đã phát hành`;
  const lines = [header, `🔗 ${releaseUrl}`];

  const hasHighlights = Boolean(whatsNew && (whatsNew.titleVi || whatsNew.highlightsVi.length > 0));
  if (hasHighlights && whatsNew) {
    lines.push('', SECTION_HEADERS.highlights);
    if (whatsNew.titleVi) lines.push(whatsNew.titleVi);
    for (const item of whatsNew.highlightsVi) {
      lines.push(`• ${item}`);
    }
  }

  const sections = [
    ['features', SECTION_HEADERS.features],
    ['improvements', SECTION_HEADERS.improvements],
    ['fixes', SECTION_HEADERS.fixes],
  ];
  let detailCount = 0;
  for (const [key, title] of sections) {
    const items = groups[key] ?? [];
    if (items.length === 0) continue;
    detailCount += items.length;
    lines.push('', title);
    for (const item of items) {
      lines.push(`• ${item}`);
    }
  }

  if (!hasHighlights && detailCount === 0) {
    lines.push('', 'Bản phát hành kỹ thuật và bảo trì hệ thống. Xem chi tiết tại liên kết trên.');
  }

  return lines.join('\n');
}

/**
 * Read up to `maxBytes` from a `Response` body without buffering unbounded upstream data.
 * @param {Response} response
 * @param {number} maxBytes
 * @returns {Promise<string>}
 */
async function readBoundedResponseText(response, maxBytes) {
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let bytesRead = 0;
    let text = '';
    try {
      while (bytesRead < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        const remaining = maxBytes - bytesRead;
        const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
        bytesRead += slice.byteLength;
        text += decoder.decode(slice, { stream: true });
        if (value.byteLength >= remaining) {
          await reader.cancel().catch(() => {});
          break;
        }
      }
      text += decoder.decode();
      return text;
    } finally {
      reader.releaseLock();
    }
  }
  const raw = await response.text();
  return raw.length > maxBytes ? raw.slice(0, maxBytes) : raw;
}

/**
 * Sleep for `ms` milliseconds.
 * @param {number} ms
 */
function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Extract bounded `retry_after` delay in milliseconds from a 429 API JSON response.
 * @param {string} boundedBody
 * @returns {number | null}
 */
function parseRetryAfterMs(boundedBody) {
  try {
    const parsed = JSON.parse(boundedBody);
    const raw = parsed?.parameters?.retry_after ?? parsed?.retry_after;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return Math.min(Math.ceil(raw * 1000), MAX_RETRY_AFTER_MS);
    }
  } catch {
    // Ignore parse errors; caller falls back to failing cleanly.
  }
  return null;
}

/**
 * Send a single HTTPS JSON POST request with bounded timeout, no redirects, bounded response reads,
 * strict `ok === true` confirmation, one bounded 429 retry, and token-safe errors.
 * @param {{
 *   url: string,
 *   payload: Record<string, unknown>,
 *   secrets: readonly string[],
 *   timeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 *   sleepImpl?: (ms: number) => Promise<void>,
 * }} input
 */
export async function postJson({
  url,
  payload,
  secrets,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  sleepImpl = delay,
}) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('Refusing non-HTTPS or credentialed outbound request');
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('timeoutMs must be a positive finite number');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch implementation is unavailable');
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'manual',
        signal: controller.signal,
      });

      if (response.status >= 300 && response.status < 400) {
        throw new Error(`HTTP redirect refused (status ${response.status})`);
      }

      const boundedBody = await readBoundedResponseText(response, MAX_RESPONSE_BYTES);

      if (response.status === 429 && attempt === 0) {
        const retryMs = parseRetryAfterMs(boundedBody) ?? 1000;
        clearTimeout(timer);
        await sleepImpl(retryMs);
        continue;
      }

      if (!response.ok) {
        let detail = boundedBody;
        try {
          const parsedErr = JSON.parse(boundedBody);
          if (parsedErr && typeof parsedErr === 'object') {
            detail = parsedErr.description ?? parsedErr.message ?? boundedBody;
          }
        } catch {
          // Keep bounded raw text for redaction.
        }
        throw new Error(`HTTP ${response.status}: ${redactSecrets(detail, secrets)}`);
      }

      let parsedBody;
      try {
        parsedBody = JSON.parse(boundedBody);
      } catch {
        throw new Error('API returned invalid JSON response');
      }
      if (!parsedBody || typeof parsedBody !== 'object' || parsedBody.ok !== true) {
        const reason =
          parsedBody && typeof parsedBody === 'object'
            ? (parsedBody.description ?? parsedBody.message ?? 'API did not return ok=true')
            : 'API did not return ok=true';
        throw new Error(`API rejected message: ${redactSecrets(reason, secrets)}`);
      }
      return;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(redactSecrets(message, secrets));
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Broadcast pre-formatted message to Telegram and Zalo Bot channels independently.
 * Missing secrets skip that channel cleanly.
 * @param {{
 *   message: string,
 *   tag: string,
 *   releaseUrl: string,
 *   env?: NodeJS.ProcessEnv,
 *   dryRun?: boolean,
 *   timeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 *   sleepImpl?: (ms: number) => Promise<void>,
 * }} input
 */
export async function broadcastRelease({
  message,
  tag,
  releaseUrl,
  env = process.env,
  dryRun = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  sleepImpl = delay,
}) {
  const telegramChunks = chunkMessage(message, TELEGRAM_MAX_CHARS, { tag, releaseUrl });
  const zaloChunks = chunkMessage(message, ZALO_MAX_CHARS, { tag, releaseUrl });

  if (dryRun) {
    return {
      dryRun: true,
      results: [
        { channel: 'telegram', status: 'dry-run', chunks: telegramChunks.length, lengths: telegramChunks.map((c) => c.length) },
        { channel: 'zalo', status: 'dry-run', chunks: zaloChunks.length, lengths: zaloChunks.map((c) => c.length) },
      ],
      previews: { telegram: telegramChunks, zalo: zaloChunks },
      hasFailure: false,
    };
  }

  const results = [];
  let hasFailure = false;

  // Telegram
  let tgToken = null;
  let tgChatId = null;
  let tgSent = 0;
  try {
    tgToken = normalizeToken(env.TELEGRAM_BOT_TOKEN);
    tgChatId = normalizeChatId(env.TELEGRAM_CHAT_ID);
    if (!tgToken || !tgChatId) {
      results.push({ channel: 'telegram', status: 'skipped', reason: 'missing_secrets' });
    } else {
      const url = `${TELEGRAM_API_BASE}/bot${tgToken}/sendMessage`;
      for (const chunk of telegramChunks) {
        await postJson({
          url,
          payload: {
            chat_id: tgChatId,
            text: chunk,
            disable_web_page_preview: false,
          },
          secrets: [tgToken],
          timeoutMs,
          fetchImpl,
          sleepImpl,
        });
        tgSent += 1;
      }
      results.push({ channel: 'telegram', status: 'sent', chunks: tgSent });
    }
  } catch (err) {
    hasFailure = true;
    const reason = redactSecrets(err instanceof Error ? err.message : String(err), [tgToken, env.TELEGRAM_BOT_TOKEN]);
    results.push({ channel: 'telegram', status: 'failed', sentChunks: tgSent, error: reason });
  }

  // Zalo Bot
  let zaloToken = null;
  let zaloChatId = null;
  let zaloSent = 0;
  try {
    zaloToken = normalizeToken(env.ZALO_BOT_TOKEN);
    zaloChatId = normalizeChatId(env.ZALO_BOT_CHAT_ID);
    if (!zaloToken || !zaloChatId) {
      results.push({ channel: 'zalo', status: 'skipped', reason: 'missing_secrets' });
    } else {
      const zaloBase = validateZaloApiBase(env.ZALO_BOT_API_BASE);
      const url = `${zaloBase}/bot${zaloToken}/sendMessage`;
      for (const chunk of zaloChunks) {
        await postJson({
          url,
          payload: {
            chat_id: zaloChatId,
            text: chunk,
          },
          secrets: [zaloToken],
          timeoutMs,
          fetchImpl,
          sleepImpl,
        });
        zaloSent += 1;
      }
      results.push({ channel: 'zalo', status: 'sent', chunks: zaloSent });
    }
  } catch (err) {
    hasFailure = true;
    const reason = redactSecrets(err instanceof Error ? err.message : String(err), [zaloToken, env.ZALO_BOT_TOKEN]);
    results.push({ channel: 'zalo', status: 'failed', sentChunks: zaloSent, error: reason });
  }

  return { dryRun: false, results, hasFailure };
}

/**
 * Read non-merge commit subjects between `previousTag` and `tag`.
 * @param {string} previousTag
 * @param {string} tag
 * @param {{ cwd?: string }} [options]
 * @returns {string[]}
 */
export function readCommitSubjects(previousTag, tag, { cwd = process.cwd() } = {}) {
  if (!isValidRef(tag) || (previousTag && !isValidRef(previousTag))) {
    throw new Error('Invalid git ref for release broadcast');
  }
  const range = previousTag ? `${previousTag}..${tag}` : tag;
  const output = execFileSync('git', ['log', '--no-merges', '--format=%s', range, '--'], {
    cwd,
    encoding: 'utf8',
  });
  return output.split('\n').filter(Boolean);
}

/**
 * Parse CLI arguments strictly without external libraries.
 * @param {readonly string[]} argv
 */
export function parseArgs(argv) {
  const opts = {
    tag: '',
    previousTag: '',
    date: '',
    repo: '',
    releaseUrl: '',
    notesFile: '',
    subjectsFile: '',
    whatsNewFile: 'apps/app/src/lib/whats-new.ts',
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined) {
      throw new Error(`Missing value for ${arg}`);
    }
    switch (arg) {
      case '--tag':
        opts.tag = next;
        break;
      case '--previous-tag':
        opts.previousTag = next;
        break;
      case '--date':
        opts.date = next;
        break;
      case '--repo':
        opts.repo = next;
        break;
      case '--release-url':
        opts.releaseUrl = next;
        break;
      case '--notes-file':
        opts.notesFile = next;
        break;
      case '--subjects-file':
        opts.subjectsFile = next;
        break;
      case '--whats-new':
        opts.whatsNewFile = next;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
    i += 1;
  }

  return opts;
}

async function main(argv) {
  const opts = parseArgs(argv);
  if (!isValidRef(opts.tag)) {
    throw new Error('--tag must be a valid git ref (for example v0.3.114)');
  }
  if (opts.previousTag && !isValidRef(opts.previousTag)) {
    throw new Error('--previous-tag must be a valid git ref');
  }

  const repo = opts.repo || process.env.GITHUB_REPOSITORY || 'DOS/Ludy';
  if (!isValidRepo(repo)) {
    throw new Error('repository must match owner/name');
  }

  const date = opts.date || formatVietnamDate();
  if (!DATE_PATTERN.test(date)) {
    throw new Error('--date must match YYYY-MM-DD');
  }

  const releaseUrl = opts.releaseUrl
    ? validateReleaseUrl(opts.releaseUrl)
    : `https://github.com/${repo}/releases/tag/${encodeURIComponent(opts.tag)}`;

  const notesLoaded = Boolean(opts.notesFile && existsSync(opts.notesFile));
  const releaseNotesMarkdown = notesLoaded ? readFileSync(opts.notesFile, 'utf8') : '';

  let subjects = [];
  let subjectsError = false;
  if (opts.subjectsFile && existsSync(opts.subjectsFile)) {
    subjects = readFileSync(opts.subjectsFile, 'utf8').split(/\r?\n/).filter(Boolean);
  } else if (opts.previousTag) {
    try {
      subjects = readCommitSubjects(opts.previousTag, opts.tag);
    } catch (err) {
      subjectsError = true;
      const msg = redactSecrets(err instanceof Error ? err.message : String(err));
      process.stderr.write(`[release-broadcast] warning: failed to read git commit subjects (${msg})\n`);
    }
  }

  let whatsNew = null;
  if (opts.whatsNewFile && existsSync(opts.whatsNewFile)) {
    const entries = parseWhatsNewEntries(readFileSync(opts.whatsNewFile, 'utf8'));
    whatsNew = findWhatsNewEntry(entries, opts.tag);
  }

  if (subjectsError && !releaseNotesMarkdown.trim() && !whatsNew) {
    throw new Error('Could not load commit subjects or release notes for this tag');
  }

  const groups = collectReleaseEntries({ releaseNotesMarkdown, subjects });
  const message = formatReleaseBroadcast({ tag: opts.tag, date, releaseUrl, whatsNew, groups });
  const outcome = await broadcastRelease({
    message,
    tag: opts.tag,
    releaseUrl,
    env: process.env,
    dryRun: opts.dryRun,
  });

  if (outcome.dryRun) {
    process.stdout.write(`${message}\n\n`);
    for (const r of outcome.results) {
      process.stdout.write(`[dry-run] ${r.channel}: ${r.chunks} chunk(s), lengths=${JSON.stringify(r.lengths)}\n`);
    }
    return;
  }

  for (const r of outcome.results) {
    if (r.status === 'sent') {
      process.stdout.write(`[release-broadcast] ${r.channel}: sent ${r.chunks} chunk(s)\n`);
    } else if (r.status === 'skipped') {
      process.stdout.write(`[release-broadcast] ${r.channel}: skipped (${r.reason})\n`);
    } else {
      process.stderr.write(`[release-broadcast] ${r.channel}: failed after ${r.sentChunks ?? 0} sent chunk(s) (${r.error})\n`);
    }
  }

  if (outcome.hasFailure) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((err) => {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), [
      process.env.TELEGRAM_BOT_TOKEN,
      process.env.ZALO_BOT_TOKEN,
    ]);
    process.stderr.write(`[release-broadcast] error: ${msg}\n`);
    process.exitCode = 1;
  });
}
