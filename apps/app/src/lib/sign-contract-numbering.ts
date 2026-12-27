// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 78 (#8473): contract number register. Vietnamese SMEs number contracts like
// 05/2026/HĐDV-ABC (sequence / year / kind code - own company code). The number lives in the
// envelope title (no schema change), so this module is a deterministic parser and formatter over
// titles: it builds the register (by year and kind, duplicates and gaps flagged), suggests the next
// number per kind and year (rolling over to 01 in a new year), maps a title or a Vy folder suggestion
// to a kind code with a keyword map, and writes a formula-safe UTF-8 CSV (with BOM) for the accountant.
import type { SignStarterTemplateKind } from '@ludy/kernel-contract';

export const SIGN_NUMBERING_DEFAULT_PATTERN = '{seq:02}/{year}/{kind}-{org}';
export const SIGN_NUMBERING_PATTERN_MAX = 60;
export const SIGN_NUMBERING_ORG_CODE_MAX = 16;
export const SIGN_NUMBERING_PAGE_SIZE = 100;
export const SIGN_NUMBERING_MAX_PAGES = 10;
/** Missing numbers kept per kind and year; the full count is still reported. */
export const SIGN_NUMBERING_GAP_LIST_CAP = 200;
/** The largest sequence the parser reads back (`\d{1,6}`); writing clamps to it. */
export const SIGN_NUMBERING_SEQ_MAX = 999_999;

/** Common kind codes, in the order the register's kind picker lists them. Custom codes still parse. */
export const SIGN_CONTRACT_KIND_CODES = [
  'HĐDV',
  'HĐMB',
  'HĐLĐ',
  'HĐTN',
  'HĐHT',
  'HĐKV',
  'NDA',
  'PLHĐ',
  'BBNT',
  'BBTL',
  'BBNTTL',
] as const;

export const SIGN_STARTER_KIND_CODE: Record<SignStarterTemplateKind, string> = {
  service_agreement: 'HĐDV',
  office_house_lease: 'HĐTN',
  nda_mutual: 'NDA',
  acceptance_minutes: 'BBNT',
  liquidation_minutes: 'BBTL',
  freelancer_contract: 'HĐKV',
  goods_purchase: 'HĐMB',
  business_cooperation: 'HĐHT',
  combined_acceptance_liquidation: 'BBNTTL',
  internal_advance_request: 'ĐNTU',
  employee_asset_handover: 'BBBG',
  internal_employee_nda: 'NDA',
  company_handbook_ack: 'XNNQ',
  internal_signing_auth: 'GUQ',
};

export interface ParsedContractNumber {
  raw: string;
  seq: number;
  year: number;
  kind: string;
  org: string | null;
}

type PatternPart =
  | { type: 'literal'; text: string }
  | { type: 'seq'; pad: number }
  | { type: 'year' }
  | { type: 'kind' }
  | { type: 'org' };

export interface CompiledNumberPattern {
  pattern: string;
  parts: readonly PatternPart[];
  regex: RegExp;
}

const TOKEN_RE = /\{(seq(?::(\d{1,2}))?|year|kind|org)\}/g;

function escapeRegex(text: string): string {
  // Only syntax characters and `/` may be escaped in a `u` regex (`\-` outside a class is an error).
  return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/**
 * Compiles a numbering pattern such as `{seq:02}/{year}/{kind}-{org}`. It needs `{seq}`, `{year}` and
 * `{kind}` once each, `{org}` at most once, a literal between every two tokens and no braces or line
 * breaks in the literals. Returns null for an invalid pattern.
 */
export function compileNumberPattern(pattern: string): CompiledNumberPattern | null {
  if (typeof pattern !== 'string') return null;
  const source = pattern.normalize('NFC');
  if (!source || source.length > SIGN_NUMBERING_PATTERN_MAX || /[\r\n\t]/.test(source)) return null;
  const parts: PatternPart[] = [];
  const seen = new Set<string>();
  let last = 0;
  for (const match of source.matchAll(TOKEN_RE)) {
    const index = match.index ?? 0;
    if (index > last) parts.push({ type: 'literal', text: source.slice(last, index) });
    const name = match[1]?.startsWith('seq') ? 'seq' : (match[1] ?? '');
    if (seen.has(name)) return null;
    seen.add(name);
    if (name === 'seq') {
      const pad = match[2] ? Number.parseInt(match[2], 10) : 1;
      if (!Number.isInteger(pad) || pad < 1 || pad > 6) return null;
      parts.push({ type: 'seq', pad });
    } else if (name === 'year' || name === 'kind' || name === 'org') {
      parts.push({ type: name });
    }
    last = index + match[0].length;
  }
  if (last < source.length) parts.push({ type: 'literal', text: source.slice(last) });
  if (!seen.has('seq') || !seen.has('year') || !seen.has('kind')) return null;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part?.type === 'literal' && /[{}]/.test(part.text)) return null;
    const next = parts[i + 1];
    if (part && next && part.type !== 'literal' && next.type !== 'literal') return null;
  }

  let body = '';
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part) continue;
    if (part.type === 'literal') {
      // The literal next to {org} (before it, or after it when {org} comes first) belongs to the optional org group.
      if (parts[i + 1]?.type === 'org') continue;
      if (i === 1 && parts[0]?.type === 'org') continue;
      body += escapeRegex(part.text);
    } else if (part.type === 'seq') {
      body += '(?<seq>\\d{1,6})';
    } else if (part.type === 'year') {
      body += '(?<year>(?:19|20|21)\\d{2})';
    } else if (part.type === 'kind') {
      body += '(?<kind>\\p{Lu}[\\p{Lu}\\p{N}]{0,11})';
    } else {
      const prev = parts[i - 1];
      const next = parts[i + 1];
      const lead = prev?.type === 'literal' ? escapeRegex(prev.text) : '';
      const trail = i === 0 && next?.type === 'literal' ? escapeRegex(next.text) : '';
      body += `(?:${lead}(?<org>[\\p{Lu}\\p{N}]{1,${SIGN_NUMBERING_ORG_CODE_MAX}})${trail})?`;
    }
  }
  const regex = new RegExp(`(?<![\\p{L}\\p{N}/])${body}(?![\\p{L}\\p{N}])`, 'u');
  return { pattern: source, parts, regex };
}

const DEFAULT_COMPILED = compileNumberPattern(SIGN_NUMBERING_DEFAULT_PATTERN);

export function isValidNumberPattern(pattern: string): boolean {
  return compileNumberPattern(pattern) !== null;
}

/** Upper-cases and strips an own company code to letters and digits (for example "abc" to "ABC"). */
export function normalizeOrgCode(raw: string): string {
  return (raw ?? '')
    .normalize('NFC')
    .toLocaleUpperCase('vi')
    .replace(/[^\p{Lu}\p{N}]/gu, '')
    .slice(0, SIGN_NUMBERING_ORG_CODE_MAX);
}

/** Upper-cases a kind code and keeps letters and digits only; returns null when nothing usable is left. */
export function normalizeKindCode(raw: string): string | null {
  const code = (raw ?? '')
    .normalize('NFC')
    .toLocaleUpperCase('vi')
    .replace(/[^\p{Lu}\p{N}]/gu, '')
    .slice(0, 12);
  return code && /^\p{Lu}/u.test(code) ? code : null;
}

function resolvePattern(pattern: string | CompiledNumberPattern | undefined): CompiledNumberPattern | null {
  if (pattern === undefined) return DEFAULT_COMPILED;
  if (typeof pattern === 'string') return compileNumberPattern(pattern);
  return pattern;
}

function parseWith(compiled: CompiledNumberPattern, text: string): ParsedContractNumber | null {
  const match = compiled.regex.exec(text);
  const groups = match?.groups;
  if (!match || !groups?.['seq'] || !groups['year'] || !groups['kind']) return null;
  const seq = Number.parseInt(groups['seq'], 10);
  const year = Number.parseInt(groups['year'], 10);
  if (!Number.isSafeInteger(seq) || seq < 1 || year < 1990 || year > 2100) return null;
  return {
    raw: match[0],
    seq,
    year,
    kind: groups['kind'],
    org: groups['org'] ?? null,
  };
}

/**
 * Finds the first contract number in a title, with the given pattern and then the default one.
 * "Hợp đồng dịch vụ 05/2026/HĐDV-ABC" gives seq 5, year 2026, kind HĐDV, org ABC. Dates such as
 * 12/05/2026 do not match because a kind code must follow the year.
 */
export function parseContractNumber(
  title: string,
  pattern?: string | CompiledNumberPattern,
): ParsedContractNumber | null {
  if (typeof title !== 'string' || !title) return null;
  const text = title.normalize('NFC').slice(0, 400);
  const compiled = resolvePattern(pattern);
  const primary = compiled ? parseWith(compiled, text) : null;
  if (primary) return primary;
  if (DEFAULT_COMPILED && compiled?.pattern !== DEFAULT_COMPILED.pattern) {
    return parseWith(DEFAULT_COMPILED, text);
  }
  return null;
}

/**
 * A sequence the parser can read back: a whole number from 1 to {@link SIGN_NUMBERING_SEQ_MAX} (the parser accepts
 * at most 6 digits), so a written number never falls out of the register.
 */
export function clampContractSeq(seq: number): number {
  if (!Number.isFinite(seq)) return 1;
  return Math.min(SIGN_NUMBERING_SEQ_MAX, Math.max(1, Math.trunc(seq)));
}

/**
 * Writes a number with the pattern. An empty org code drops `{org}` with the separator next to it,
 * so the default pattern gives 05/2026/HĐDV when the company has no code.
 */
export function formatContractNumber(
  input: { seq: number; year: number; kind: string; org?: string | null | undefined },
  pattern?: string | CompiledNumberPattern,
): string {
  const compiled = resolvePattern(pattern) ?? DEFAULT_COMPILED;
  if (!compiled) return '';
  const org = normalizeOrgCode(input.org ?? '');
  const kind = normalizeKindCode(input.kind) ?? '';
  const seq = clampContractSeq(input.seq);
  const parts = compiled.parts;
  let out = '';
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part) continue;
    if (part.type === 'literal') {
      if (!org && parts[i + 1]?.type === 'org') continue;
      if (!org && i === 1 && parts[0]?.type === 'org') continue;
      out += part.text;
    } else if (part.type === 'seq') {
      out += String(seq).padStart(part.pad, '0');
    } else if (part.type === 'year') {
      out += String(input.year);
    } else if (part.type === 'kind') {
      out += kind;
    } else {
      out += org;
    }
  }
  return out;
}

/** The calendar year in Vietnam (Asia/Ho_Chi_Minh) at `now`. */
export function currentVnYear(now: Date = new Date()): number {
  const year = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric' }).format(now);
  const parsed = Number.parseInt(year, 10);
  return Number.isInteger(parsed) ? parsed : now.getUTCFullYear();
}

/** The year of a YYYY-MM-DD date (the contract's effective date), else the current year in Vietnam. */
export function numberingYearFor(dateIso: string | null | undefined, now: Date = new Date()): number {
  const match = /^(\d{4})-\d{2}-\d{2}$/.exec((dateIso ?? '').trim());
  const year = match?.[1] ? Number.parseInt(match[1], 10) : Number.NaN;
  return Number.isInteger(year) && year >= 1990 && year <= 2100 ? year : currentVnYear(now);
}

// Kind code keyword map (AI off path, and the mapping of a Vy folder suggestion to a code).
// `vi` keywords match the lower-cased text with diacritics (so "thuê" is not "thuế"); `ascii` ones match
// the text without diacritics, for English and for titles typed without accents. Order matters: an
// addendum (phụ lục) of a service contract is PLHĐ, and minutes come before the contract kinds.
const KIND_KEYWORDS: ReadonlyArray<{ code: string; vi: readonly string[]; ascii: readonly string[] }> = [
  { code: 'PLHĐ', vi: ['phụ lục'], ascii: ['phu luc', 'addendum', 'appendix', 'plhd'] },
  {
    code: 'BBNTTL',
    vi: ['nghiệm thu và thanh lý', 'nghiệm thu thanh lý'],
    ascii: ['nghiem thu va thanh ly', 'nghiem thu thanh ly', 'acceptance and liquidation'],
  },
  { code: 'BBTL', vi: ['thanh lý'], ascii: ['thanh ly', 'liquidation', 'bbtl'] },
  { code: 'BBNT', vi: ['nghiệm thu'], ascii: ['nghiem thu', 'acceptance', 'bbnt'] },
  {
    code: 'NDA',
    vi: ['bảo mật', 'không tiết lộ'],
    ascii: ['bao mat', 'nda', 'non disclosure', 'confidentiality', 'confidential'],
  },
  {
    code: 'HĐLĐ',
    // No 'hr' or 'tuyển dụng': "Tư vấn HR" or "Dịch vụ tuyển dụng" is a service contract.
    vi: ['lao động', 'thử việc', 'nhân sự'],
    ascii: ['lao dong', 'thu viec', 'employment', 'labor', 'labour', 'hdld'],
  },
  {
    code: 'HĐKV',
    vi: ['khoán việc', 'cộng tác viên'],
    ascii: ['khoan viec', 'cong tac vien', 'ctv', 'freelance', 'freelancer', 'contractor', 'hdkv'],
  },
  {
    code: 'HĐTN',
    vi: ['thuê', 'mặt bằng'],
    ascii: ['lease', 'rent', 'rental', 'tenancy', 'mat bang', 'hdtn'],
  },
  {
    code: 'HĐHT',
    vi: ['hợp tác', 'liên doanh'],
    ascii: ['hop tac', 'cooperation', 'partnership', 'joint venture', 'bcc', 'hdht'],
  },
  {
    code: 'HĐMB',
    vi: ['mua bán', 'mua hàng', 'bán hàng', 'hàng hóa', 'hàng hoá', 'đơn hàng', 'cung cấp hàng', 'kinh doanh'],
    ascii: ['mua ban', 'mua hang', 'ban hang', 'hang hoa', 'don hang', 'purchase', 'sale', 'sales', 'goods', 'supply', 'hdmb'],
  },
  {
    code: 'HĐDV',
    vi: ['dịch vụ', 'tư vấn', 'thiết kế', 'bảo trì'],
    ascii: ['dich vu', 'tu van', 'service', 'services', 'consulting', 'maintenance', 'hddv'],
  },
];

function wordText(text: string): string {
  return ` ${text.replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
}

function viText(text: string): string {
  return wordText(text.normalize('NFC').toLocaleLowerCase('vi'));
}

function asciiText(text: string): string {
  return wordText(
    text
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .replace(/[đĐ]/g, 'd')
      .toLowerCase(),
  );
}

/**
 * Deterministic kind code for a title or a folder name: "Hợp đồng dịch vụ thiết kế" gives HĐDV,
 * "Hợp đồng thuê văn phòng" HĐTN. A number already in the text wins. Null when nothing matches.
 */
export function suggestKindCodeFromText(text: string | null | undefined): string | null {
  if (typeof text !== 'string' || !text.trim()) return null;
  const parsed = parseContractNumber(text);
  if (parsed) return parsed.kind;
  const source = text.slice(0, 400);
  const vi = viText(source);
  const ascii = asciiText(source);
  for (const entry of KIND_KEYWORDS) {
    if (entry.vi.some((kw) => vi.includes(` ${kw} `))) return entry.code;
    if (entry.ascii.some((kw) => ascii.includes(` ${kw} `))) return entry.code;
  }
  return null;
}

/**
 * Turns Vy's folder suggestion (a short category such as "Dịch vụ" or "Thuê mặt bằng", tainted) into
 * a kind code through the same keyword map, falling back to the title. The person still confirms it.
 */
export function kindCodeFromFolderSuggestion(
  suggestedName: string | null | undefined,
  title: string,
): { code: string | null; fromSuggestion: boolean } {
  const fromName = suggestKindCodeFromText(suggestedName ?? '');
  if (fromName) return { code: fromName, fromSuggestion: true };
  return { code: suggestKindCodeFromText(title), fromSuggestion: false };
}

export interface SignNumberingEnvelope {
  id: string;
  title: string;
  status: string;
  createdAt: string;
}

export interface SignRegisterEntry extends SignNumberingEnvelope {
  number: ParsedContractNumber;
  duplicate: boolean;
}

export interface SignRegisterGroup {
  year: number;
  kind: string;
  entries: SignRegisterEntry[];
  duplicateSeqs: number[];
  gaps: number[];
  gapCount: number;
  maxSeq: number;
}

export interface SignNumberRegister {
  groups: SignRegisterGroup[];
  unnumbered: SignNumberingEnvelope[];
  numberedCount: number;
  duplicateCount: number;
  gapCount: number;
}

/**
 * Builds the register: numbered envelopes grouped by year (newest first) and kind, sorted by
 * sequence. A sequence used twice in the same year and kind is a duplicate; a sequence missing between
 * the group's first and last number is a gap (at most SIGN_NUMBERING_GAP_LIST_CAP listed, all counted).
 * Voided and declined envelopes still hold their number, so they count.
 */
export function buildNumberRegister(
  envelopes: readonly SignNumberingEnvelope[],
  pattern?: string | CompiledNumberPattern,
): SignNumberRegister {
  const compiled = resolvePattern(pattern) ?? DEFAULT_COMPILED ?? undefined;
  const byKey = new Map<string, SignRegisterGroup>();
  const unnumbered: SignNumberingEnvelope[] = [];
  for (const env of envelopes) {
    const number = parseContractNumber(env.title, compiled);
    if (!number) {
      unnumbered.push(env);
      continue;
    }
    const key = `${number.year}|${number.kind}`;
    let group = byKey.get(key);
    if (!group) {
      group = { year: number.year, kind: number.kind, entries: [], duplicateSeqs: [], gaps: [], gapCount: 0, maxSeq: 0 };
      byKey.set(key, group);
    }
    group.entries.push({ ...env, number, duplicate: false });
  }

  let duplicateCount = 0;
  let gapCount = 0;
  let numberedCount = 0;
  for (const group of byKey.values()) {
    group.entries.sort((a, b) => a.number.seq - b.number.seq || a.createdAt.localeCompare(b.createdAt));
    numberedCount += group.entries.length;
    const counts = new Map<number, number>();
    for (const entry of group.entries) counts.set(entry.number.seq, (counts.get(entry.number.seq) ?? 0) + 1);
    for (const entry of group.entries) entry.duplicate = (counts.get(entry.number.seq) ?? 0) > 1;
    group.duplicateSeqs = [...counts.entries()].filter(([, n]) => n > 1).map(([seq]) => seq);
    duplicateCount += group.duplicateSeqs.length;
    const seqs = [...counts.keys()].sort((a, b) => a - b);
    group.maxSeq = seqs[seqs.length - 1] ?? 0;
    for (let i = 1; i < seqs.length; i += 1) {
      const prev = seqs[i - 1] ?? 0;
      const cur = seqs[i] ?? 0;
      const missing = cur - prev - 1;
      if (missing <= 0) continue;
      group.gapCount += missing;
      for (let s = prev + 1; s < cur && group.gaps.length < SIGN_NUMBERING_GAP_LIST_CAP; s += 1) group.gaps.push(s);
    }
    gapCount += group.gapCount;
  }

  const groups = [...byKey.values()].sort((a, b) => b.year - a.year || a.kind.localeCompare(b.kind, 'vi'));
  return { groups, unnumbered, numberedCount, duplicateCount, gapCount };
}

/**
 * The next number for a kind in a year: one past the highest sequence used for that kind and year,
 * or 01 when the year has none yet (a new year rolls over to 01). Null once that kind and year has used
 * the last sequence the parser reads back ({@link SIGN_NUMBERING_SEQ_MAX}): repeating it would suggest a
 * duplicate, so the screen shows a hint instead (#8552).
 */
export function suggestNextContractNumber(
  register: Pick<SignNumberRegister, 'groups'>,
  input: { kind: string; year: number; org?: string | null | undefined },
  pattern?: string | CompiledNumberPattern,
): { seq: number; number: string } | null {
  const kind = normalizeKindCode(input.kind) ?? input.kind;
  const group = register.groups.find((g) => g.year === input.year && g.kind === kind);
  const maxSeq = group?.maxSeq ?? 0;
  if (maxSeq >= SIGN_NUMBERING_SEQ_MAX) return null;
  const seq = clampContractSeq(maxSeq + 1);
  return { seq, number: formatContractNumber({ seq, year: input.year, kind, org: input.org }, pattern) };
}

/** Envelopes that already use this number (same sequence, year and kind), for a duplicate warning. */
export function findNumberConflicts(
  register: Pick<SignNumberRegister, 'groups'>,
  numberText: string,
  pattern?: string | CompiledNumberPattern,
): SignRegisterEntry[] {
  const parsed = parseContractNumber(numberText, pattern);
  if (!parsed) return [];
  const group = register.groups.find((g) => g.year === parsed.year && g.kind === parsed.kind);
  return group ? group.entries.filter((e) => e.number.seq === parsed.seq) : [];
}

/**
 * The envelope title with the number in front ("05/2026/HĐDV - Hợp đồng dịch vụ - Công ty B"), kept
 * as is when the title already holds that number. At most 280 characters.
 */
export function titleWithContractNumber(title: string, numberText: string): string {
  const number = numberText.trim();
  if (!number) return title;
  // A whole-token match only: '1/2026/HĐDV' must not be found inside '11/2026/HĐDV'.
  const present = new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRegex(number)}(?:$|[^\\p{L}\\p{N}])`, 'u');
  if (present.test(title)) return title.slice(0, 280);
  return `${number} - ${title}`.slice(0, 280);
}

/**
 * True when the envelope list the register reads is filtered for this person: only owners and admins see every HR
 * contract, so other members miss the hr_contract envelopes other people created and the register may be incomplete.
 * An unknown role (still loading, or no `me` read) shows no hint.
 */
export function numberingVisibilityLimited(role: string | null | undefined): boolean {
  if (!role) return false;
  return role !== 'owner' && role !== 'admin';
}

export interface SignNumberingListPage {
  items: ReadonlyArray<{ id: string; title: string; status: string; createdAt: string }>;
  hasMore?: boolean | undefined;
  totalCount?: number | undefined;
}

/**
 * Reads envelopes through the existing list API, SIGN_NUMBERING_PAGE_SIZE at a time and at most
 * SIGN_NUMBERING_MAX_PAGES pages. `truncated` says the register does not hold every envelope.
 */
export async function fetchNumberingEnvelopes(
  list: (input: { limit: number; offset: number }) => Promise<SignNumberingListPage>,
  options: { pageSize?: number; maxPages?: number } = {},
): Promise<{ items: SignNumberingEnvelope[]; truncated: boolean; totalCount: number | null }> {
  const pageSize = options.pageSize ?? SIGN_NUMBERING_PAGE_SIZE;
  const maxPages = options.maxPages ?? SIGN_NUMBERING_MAX_PAGES;
  const items: SignNumberingEnvelope[] = [];
  const seen = new Set<string>();
  let totalCount: number | null = null;
  let truncated = false;
  for (let page = 0; page < maxPages; page += 1) {
    const res = await list({ limit: pageSize, offset: page * pageSize });
    if (typeof res.totalCount === 'number') totalCount = res.totalCount;
    for (const item of res.items) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      items.push({ id: item.id, title: item.title, status: item.status, createdAt: item.createdAt });
    }
    const more = res.hasMore ?? res.items.length >= pageSize;
    if (!more || res.items.length === 0) break;
    if (page === maxPages - 1) truncated = true;
  }
  if (totalCount !== null && totalCount > items.length) truncated = true;
  return { items, truncated, totalCount };
}

export interface SignNumberingSettings {
  pattern: string;
  orgCode: string;
}

export const SIGN_NUMBERING_DEFAULT_SETTINGS: SignNumberingSettings = {
  pattern: SIGN_NUMBERING_DEFAULT_PATTERN,
  orgCode: '',
};

function settingsKey(orgSlug: string): string {
  return `ludy.sign.numbering.v1:${orgSlug}`;
}

/** Numbering pattern and own company code, kept on this device per workspace (no schema change). */
export function loadNumberingSettings(orgSlug: string): SignNumberingSettings {
  try {
    const raw = globalThis.localStorage?.getItem(settingsKey(orgSlug));
    if (!raw) return { ...SIGN_NUMBERING_DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<SignNumberingSettings> | null;
    const pattern =
      typeof parsed?.pattern === 'string' && isValidNumberPattern(parsed.pattern)
        ? parsed.pattern
        : SIGN_NUMBERING_DEFAULT_PATTERN;
    const orgCode = typeof parsed?.orgCode === 'string' ? normalizeOrgCode(parsed.orgCode) : '';
    return { pattern, orgCode };
  } catch {
    return { ...SIGN_NUMBERING_DEFAULT_SETTINGS };
  }
}

export function saveNumberingSettings(orgSlug: string, settings: SignNumberingSettings): void {
  try {
    globalThis.localStorage?.setItem(
      settingsKey(orgSlug),
      JSON.stringify({
        pattern: isValidNumberPattern(settings.pattern) ? settings.pattern : SIGN_NUMBERING_DEFAULT_PATTERN,
        orgCode: normalizeOrgCode(settings.orgCode),
      }),
    );
  } catch {
    // Storage off or full: the settings stay for this visit only.
  }
}

export const SIGN_NUMBERING_CSV_BOM = '\uFEFF';
const FORMULA_PREFIX = /^[=+\-@\t\r]/;

/** RFC 4180 quoting, and a leading quote for a cell starting with = + - @ (formula injection). */
export function sanitizeNumberingCsvCell(raw: string): string {
  const value = raw ?? '';
  const neutral = FORMULA_PREFIX.test(value) || FORMULA_PREFIX.test(value.trimStart()) ? `'${value}` : value;
  if (/[",\r\n]/.test(neutral)) return `"${neutral.replaceAll('"', '""')}"`;
  return neutral;
}

export interface SignNumberingCsvLabels {
  headers: {
    year: string;
    kind: string;
    seq: string;
    number: string;
    title: string;
    status: string;
    createdAt: string;
    note: string;
  };
  duplicate: string;
  gap: string;
  status: (status: string) => string;
}

function ymd(iso: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(iso ?? '');
  return match?.[1] ?? '';
}

/**
 * The register as CSV for the accountant: UTF-8 with BOM (Excel shows Vietnamese), CRLF lines, one row
 * per numbered envelope and one per listed missing number, every cell formula-safe.
 */
export function buildNumberRegisterCsv(register: SignNumberRegister, labels: SignNumberingCsvLabels): string {
  const h = labels.headers;
  const lines: string[] = [
    [h.year, h.kind, h.seq, h.number, h.title, h.status, h.createdAt, h.note].map(sanitizeNumberingCsvCell).join(','),
  ];
  for (const group of register.groups) {
    const rows: Array<{ seq: number; cells: string[] }> = [];
    for (const entry of group.entries) {
      rows.push({
        seq: entry.number.seq,
        cells: [
          String(group.year),
          group.kind,
          String(entry.number.seq),
          entry.number.raw,
          entry.title,
          labels.status(entry.status),
          ymd(entry.createdAt),
          entry.duplicate ? labels.duplicate : '',
        ],
      });
    }
    for (const seq of group.gaps) {
      rows.push({ seq, cells: [String(group.year), group.kind, String(seq), '', '', '', '', labels.gap] });
    }
    rows.sort((a, b) => a.seq - b.seq);
    for (const row of rows) lines.push(row.cells.map(sanitizeNumberingCsvCell).join(','));
  }
  return `${SIGN_NUMBERING_CSV_BOM}${lines.join('\r\n')}`;
}

export function numberRegisterCsvFilename(todayYmd?: string): string {
  const safe = todayYmd && /^\d{4}-\d{2}-\d{2}$/.test(todayYmd) ? todayYmd : 'export';
  return `ludy-sign-contract-numbers-${safe}.csv`;
}
