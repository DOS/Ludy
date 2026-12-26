// The org's chart of accounts on screen (issue #319): TT133/TT99 or Global accounts plus the org's sub-accounts, as
// finance.accounts.list returns them (inactive sub-accounts included).
import { isCalendarDate, isRevenueAccount, isTaggedCode, vietnamToday, type DocumentDirection } from '@ludy/kernel-contract';
import { sanitizeDownloadFilename } from './save-file.ts';

export interface ChartAccount {
  code: string;
  name: string;
  parentCode: string | null;
  rootCode: string;
  active: boolean;
  custom: boolean;
}

export type AccountClass = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense' | 'other';
export type ChartStyle = 'vn' | 'global';

export const ACCOUNT_BROWSER_FILTERS = [
  'all',
  'custom',
  'asset',
  'liability',
  'equity',
  'revenue',
  'expense',
] as const;

export type AccountBrowserFilter = (typeof ACCOUNT_BROWSER_FILTERS)[number];

export interface FilterChartOfAccountsOptions {
  query?: string | undefined;
  filter?: AccountBrowserFilter | undefined;
  includeInactive?: boolean | undefined;
  style?: ChartStyle | undefined;
}

export interface ChartOfAccountsSummary {
  total: number;
  active: number;
  custom: number;
  inactive: number;
  standard: number;
  chartStyle: ChartStyle;
}

export interface ResolveChartOrgMatchInput {
  routeSlug?: unknown;
  propSlug?: string | undefined;
  loadedOrgSlug?: string | undefined;
  hasOrgData?: boolean | undefined;
  orgError?: unknown;
  isBrowser?: boolean | undefined;
}

export interface ChartOrgMatch {
  slug: string | undefined;
  orgMatchesSlug: boolean;
}

const normalizeSlug = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;

/**
 * Resolves the active tenant slug and fail-closed `orgMatchesSlug` guard for ChartOfAccountsCard.
 * - Fails closed if route slug and prop slug disagree, if `org.get` errored, or if loaded `org.data` mismatches or lacks a slug.
 * - Fails closed if detached (no route/prop slug) while `org.data` is loaded.
 * - In browser/mounted runtime (`isBrowser === true`), always fails closed until `org.get` resolves with a matching slug.
 * - Preserves isolated non-browser SSR unit tests (`isBrowser === false`, `org.data === undefined`, no error) that
 *   pre-seed `accounts.list` without seeding `org.get`.
 */
export function resolveChartOrgMatch(input: ResolveChartOrgMatchInput): ChartOrgMatch {
  const routeSlug = normalizeSlug(input.routeSlug);
  const propSlug = normalizeSlug(input.propSlug);
  const loadedOrgSlug = normalizeSlug(input.loadedOrgSlug);

  if (routeSlug !== undefined && propSlug !== undefined && routeSlug !== propSlug) {
    return { slug: routeSlug, orgMatchesSlug: false };
  }
  const slug = routeSlug ?? propSlug;
  if (input.orgError) {
    return { slug, orgMatchesSlug: false };
  }
  if (loadedOrgSlug !== undefined) {
    return { slug, orgMatchesSlug: slug !== undefined && loadedOrgSlug === slug };
  }
  if (input.hasOrgData) {
    return { slug, orgMatchesSlug: false };
  }
  const isBrowser = input.isBrowser ?? typeof window !== 'undefined';
  if (isBrowser) {
    return { slug, orgMatchesSlug: false };
  }
  return { slug, orgMatchesSlug: true };
}

/**
 * Returns the local calendar ISO date (YYYY-MM-DD) for Global orgs, falling back safely to `vietnamToday()` on invalid Dates.
 */
export function localCalendarIsoDate(now: Date = new Date()): string {
  if (Number.isNaN(now.getTime())) return vietnamToday();
  const year = String(now.getFullYear()).padStart(4, '0');
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const candidate = `${year}-${month}-${day}`;
  return isCalendarDate(candidate) ? candidate : vietnamToday();
}

/**
 * Returns the effective calendar date for Chart of Accounts regime lookups and CSV filenames:
 * local calendar ISO date for Global orgs, and Vietnam today (UTC+7) for Vietnam orgs.
 */
export function chartEffectiveToday(options?: { isGlobal?: boolean | undefined; now?: Date | undefined }): string {
  const now = options?.now ?? new Date();
  return options?.isGlobal ? localCalendarIsoDate(now) : vietnamToday(now);
}

export const accountLabel = (a: Pick<ChartAccount, 'code' | 'name'>) => (a.name ? `${a.code} · ${a.name}` : a.code);

// The accounts a picker offers: those in use, plus the one already chosen even if it was deactivated since, so the
// picker never shows a blank. Kept in chart order. For an invoice line (`direction`), only the accounts its direction
// allows (#430): revenue accounts on a sale line, every other account on a purchase line or a vendor's default.
export function pickableAccounts(accounts: readonly ChartAccount[], current?: string | null, direction?: DocumentDirection): ChartAccount[] {
  const fits = (a: ChartAccount) => direction === undefined || isRevenueAccount(a.code) === (direction === 'sale');
  const list = accounts.filter((a) => (a.active && fits(a)) || a.code === current);
  if (current && !list.some((a) => a.code === current)) list.push({ code: current, name: '', parentCode: null, rootCode: current, active: false, custom: true });
  return list;
}

// The accounts a new sub-account may go under: TT133 accounts and the org's digit sub-accounts that are in use. A
// tagged sub-account (1121.VCB) has no sub-accounts of its own.
export function parentChoices(accounts: readonly ChartAccount[]): ChartAccount[] {
  return accounts.filter((a) => a.active && !isTaggedCode(a.code));
}

// The org's own sub-accounts, in chart order, for the settings list.
export function subAccounts(accounts: readonly ChartAccount[]): ChartAccount[] {
  return accounts.filter((a) => a.custom);
}

const VN_ROOT_CODE_RE = /^[1-9]\d{2}$/;
const VN_LEVEL2_STANDARD_RE = /^[1-9]\d{2}[1-9]$/;
const GLOBAL_SEED_CODE_RE = /^[1-8]\d{2}0$/;

function numericCodeBase(rawCode: string): string {
  const trimmed = rawCode.trim();
  const dot = trimmed.indexOf('.');
  return dot >= 0 ? trimmed.slice(0, dot) : trimmed;
}

/**
 * Infers whether a chart uses Vietnam 3-digit roots (TT133/TT99: 111..911) or Global 4-digit roots
 * (US GAAP / UK GAAP / IFRS for SMEs: 1000..8900).
 */
export function detectChartStyle(accounts: readonly ChartAccount[]): ChartStyle {
  let hasGlobalRoot = false;
  for (const account of accounts) {
    const root = numericCodeBase(account.rootCode || account.code);
    const parent = account.parentCode ? numericCodeBase(account.parentCode) : '';
    // Any 3-digit root or 3-digit parent (e.g. 112, 333, 642) proves Vietnam COA.
    if (VN_ROOT_CODE_RE.test(root) || (parent !== '' && VN_ROOT_CODE_RE.test(parent))) {
      return 'vn';
    }
    // Non-zero-ending 4-digit standard accounts (e.g. TT133/TT99 level-2 like 3331, 6422) belong to Vietnam COA.
    if (!account.custom && VN_LEVEL2_STANDARD_RE.test(root)) {
      return 'vn';
    }
    if (GLOBAL_SEED_CODE_RE.test(root) && (account.parentCode === null || !account.custom)) {
      hasGlobalRoot = true;
    }
  }
  return hasGlobalRoot ? 'global' : 'vn';
}

/**
 * Maps an account code (or ChartAccount) to its top-level accounting class across both Vietnam
 * (TT133/TT99 root digits 1-9) and Global (US GAAP / UK GAAP / IFRS for SMEs 1xxx-8xxx) charts.
 */
export function classifyAccountClass(
  accountOrCode: Pick<ChartAccount, 'code' | 'rootCode' | 'parentCode'> | string,
  style?: ChartStyle,
): AccountClass {
  const rawCode = typeof accountOrCode === 'string' ? accountOrCode : accountOrCode.code;
  const rootCode = typeof accountOrCode === 'string' ? '' : accountOrCode.rootCode;
  const parentCode = typeof accountOrCode === 'string' ? null : accountOrCode.parentCode;
  const base = numericCodeBase(rawCode);
  if (base.length === 0) return 'other';

  const rootBase = numericCodeBase(rootCode);
  const parentBase = parentCode ? numericCodeBase(parentCode) : '';
  let effectiveStyle: ChartStyle;
  if (style !== undefined) {
    effectiveStyle = style;
  } else if (
    (rootBase !== '' && VN_ROOT_CODE_RE.test(rootBase)) ||
    (parentBase !== '' && VN_ROOT_CODE_RE.test(parentBase))
  ) {
    effectiveStyle = 'vn';
  } else if (rootBase !== '' && GLOBAL_SEED_CODE_RE.test(rootBase)) {
    effectiveStyle = 'global';
  } else if (rootBase === '' && GLOBAL_SEED_CODE_RE.test(base)) {
    effectiveStyle = 'global';
  } else {
    effectiveStyle = 'vn';
  }

  const first = base[0];
  if (effectiveStyle === 'global') {
    if (first === '1') return 'asset';
    if (first === '2') return 'liability';
    if (first === '3') return 'equity';
    if (first === '4') return 'revenue';
    if (first === '5' || first === '6') return 'expense';
    if (first === '7') return base.startsWith('70') ? 'revenue' : 'expense';
    if (first === '8') return base.startsWith('89') ? 'equity' : 'expense';
    return 'other';
  }

  if (first === '1' || first === '2') return 'asset';
  if (first === '3') return 'liability';
  if (first === '4' || first === '9') return 'equity';
  if (first === '5' || first === '7') return 'revenue';
  if (first === '6' || first === '8') return 'expense';
  return 'other';
}

/**
 * Folds Vietnamese diacritics (including đ/Đ) and case for accent-insensitive COA search.
 */
export function foldAccountSearchText(input: string): string {
  return input
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function matchesSearchTerms(account: ChartAccount, terms: readonly string[]): boolean {
  if (terms.length === 0) return true;
  const haystack = foldAccountSearchText(
    `${account.code} ${account.name} ${account.parentCode ?? ''} ${account.rootCode}`,
  );
  return terms.every((term) => haystack.includes(term));
}

function parseSearchTerms(query: string | undefined): string[] {
  const folded = foldAccountSearchText(query ?? '');
  return folded ? folded.split(' ') : [];
}

/**
 * Filters a Chart of Accounts in chart order by status (active vs includeInactive), scope/class pill,
 * and diacritic-insensitive search query across code, name, parentCode, and rootCode.
 */
export function filterChartOfAccounts(
  accounts: readonly ChartAccount[],
  options: FilterChartOfAccountsOptions = {},
): ChartAccount[] {
  const style = options.style ?? detectChartStyle(accounts);
  const includeInactive = options.includeInactive ?? false;
  const filter = options.filter ?? 'all';
  const terms = parseSearchTerms(options.query);

  return accounts.filter((account) => {
    if (!includeInactive && !account.active) return false;
    if (!matchesSearchTerms(account, terms)) return false;
    if (filter === 'all') return true;
    if (filter === 'custom') return account.custom;
    return classifyAccountClass(account, style) === filter;
  });
}

/**
 * Computes per-filter pill counts in a single O(n) pass for the current search query and inactive toggle.
 */
export function countChartOfAccountsByFilter(
  accounts: readonly ChartAccount[],
  options: Omit<FilterChartOfAccountsOptions, 'filter'> = {},
): Record<AccountBrowserFilter, number> {
  const style = options.style ?? detectChartStyle(accounts);
  const includeInactive = options.includeInactive ?? false;
  const terms = parseSearchTerms(options.query);
  const counts: Record<AccountBrowserFilter, number> = {
    all: 0,
    custom: 0,
    asset: 0,
    liability: 0,
    equity: 0,
    revenue: 0,
    expense: 0,
  };

  for (const account of accounts) {
    if (!includeInactive && !account.active) continue;
    if (!matchesSearchTerms(account, terms)) continue;
    counts.all += 1;
    if (account.custom) counts.custom += 1;
    const accountClass = classifyAccountClass(account, style);
    if (accountClass !== 'other') {
      counts[accountClass] += 1;
    }
  }
  return counts;
}

/**
 * Computes Active / Custom / Inactive / Standard counts and resolved chart style in a single O(n) pass.
 */
export function summarizeChartOfAccounts(
  accounts: readonly ChartAccount[],
  options?: { style?: ChartStyle | undefined; fallbackStyle?: ChartStyle | undefined },
): ChartOfAccountsSummary {
  const chartStyle =
    options?.style ?? (accounts.length > 0 ? detectChartStyle(accounts) : (options?.fallbackStyle ?? 'vn'));
  let active = 0;
  let custom = 0;
  let inactive = 0;
  let standard = 0;
  for (const account of accounts) {
    if (account.active) active += 1;
    else inactive += 1;
    if (account.custom) custom += 1;
    else standard += 1;
  }
  return {
    total: accounts.length,
    active,
    custom,
    inactive,
    standard,
    chartStyle,
  };
}

export const CHART_OF_ACCOUNTS_CSV_UTF8_BOM = '\uFEFF';
export const CHART_OF_ACCOUNTS_CSV_HEADERS = [
  'code',
  'name',
  'parentCode',
  'rootCode',
  'type',
  'status',
] as const;
export const CHART_OF_ACCOUNTS_AUDIT_CSV_HEADERS = [
  'code',
  'name',
  'class',
  'chartStyle',
  'parentCode',
  'rootCode',
  'type',
  'status',
] as const;

export interface BuildChartOfAccountsCsvOptions {
  includeAuditColumns?: boolean | undefined;
  style?: ChartStyle | undefined;
}

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
// Leading ASCII whitespace, C0/C1 controls, lone surrogates, Unicode format/bidi chars, invisible fillers, and Unicode Tags
// that spreadsheets may strip before evaluating a formula.
const LEADING_FORMULA_MASK_RE =
  /^[\s\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;
const CSV_NEEDS_QUOTING_RE = /[",;\t\r\n]/;

export function neutralizeChartCsvCell(raw: string): string {
  if (raw.length === 0) return '';
  const unmasked = raw.replace(LEADING_FORMULA_MASK_RE, '');
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.trimStart()) ||
    FORMULA_INJECTION_PREFIX_RE.test(unmasked)
  ) {
    return `'${raw}`;
  }
  return raw;
}

export function escapeChartCsvCell(raw: string | null | undefined): string {
  const safe = neutralizeChartCsvCell(raw ?? '');
  if (CSV_NEEDS_QUOTING_RE.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

/**
 * Builds a formula-safe UTF-8 BOM RFC 4180 CRLF CSV export of the given Chart of Accounts rows.
 * Pass `{ includeAuditColumns: true, style }` (or use `buildChartOfAccountsAuditCsv`) to include resolved
 * accounting `class` (`asset`/`liability`/`equity`/`revenue`/`expense`/`other`) and `chartStyle` (`vn`/`global`).
 */
export function buildChartOfAccountsCsv(
  accounts: readonly ChartAccount[],
  options?: BuildChartOfAccountsCsvOptions,
): string {
  if (options?.includeAuditColumns) {
    const resolvedStyle = options.style ?? detectChartStyle(accounts);
    const lines: string[] = [CHART_OF_ACCOUNTS_AUDIT_CSV_HEADERS.map(escapeChartCsvCell).join(',')];
    for (const account of accounts) {
      lines.push(
        [
          escapeChartCsvCell(account.code),
          escapeChartCsvCell(account.name),
          escapeChartCsvCell(classifyAccountClass(account, resolvedStyle)),
          escapeChartCsvCell(resolvedStyle),
          escapeChartCsvCell(account.parentCode ?? ''),
          escapeChartCsvCell(account.rootCode),
          escapeChartCsvCell(account.custom ? 'custom' : 'standard'),
          escapeChartCsvCell(account.active ? 'active' : 'inactive'),
        ].join(','),
      );
    }
    return `${CHART_OF_ACCOUNTS_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
  }

  const lines: string[] = [CHART_OF_ACCOUNTS_CSV_HEADERS.map(escapeChartCsvCell).join(',')];
  for (const account of accounts) {
    lines.push(
      [
        escapeChartCsvCell(account.code),
        escapeChartCsvCell(account.name),
        escapeChartCsvCell(account.parentCode ?? ''),
        escapeChartCsvCell(account.rootCode),
        escapeChartCsvCell(account.custom ? 'custom' : 'standard'),
        escapeChartCsvCell(account.active ? 'active' : 'inactive'),
      ].join(','),
    );
  }
  return `${CHART_OF_ACCOUNTS_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

/**
 * Builds the enriched regime-aware Audit CSV (with resolved `class` and `chartStyle`) for Chart of Accounts exports.
 */
export function buildChartOfAccountsAuditCsv(
  accounts: readonly ChartAccount[],
  options?: { style?: ChartStyle | undefined },
): string {
  return buildChartOfAccountsCsv(accounts, { includeAuditColumns: true, style: options?.style });
}

export function chartOfAccountsCsvFilename(
  filter: AccountBrowserFilter = 'all',
  orgSlug?: string,
  exportDate?: string,
): string {
  const cleanSlug = foldAccountSearchText((orgSlug ?? '').replace(INVISIBLE_FILENAME_CHARS_RE, ''))
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  const filterSuffix = filter === 'all' ? '' : `-${filter}`;
  const safeDate = exportDate && isCalendarDate(exportDate) ? exportDate : '';
  const dateSuffix = safeDate ? `-${safeDate}` : '';
  const rawName = `${cleanSlug ? `${cleanSlug}-` : ''}chart-of-accounts${filterSuffix}${dateSuffix}.csv`;
  return sanitizeDownloadFilename(rawName);
}

const CSV_REVOKE_DELAY_MS = 10_000;

export function downloadChartOfAccountsCsv(filename: string, csvContent: string): boolean {
  if (
    typeof document === 'undefined' ||
    document === null ||
    typeof document.createElement !== 'function' ||
    !document.body ||
    typeof document.body.appendChild !== 'function' ||
    typeof URL === 'undefined' ||
    URL === null ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return false;
  }

  const safeFilename = sanitizeDownloadFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let revokeScheduled = false;
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = safeFilename;
    link.rel = 'noopener noreferrer';
    if (link.style && typeof link.style === 'object') {
      link.style.display = 'none';
    }
    document.body.appendChild(link);
    try {
      link.click();
    } finally {
      try {
        if (typeof link.remove === 'function') {
          link.remove();
        } else if (link.parentNode && typeof link.parentNode.removeChild === 'function') {
          link.parentNode.removeChild(link);
        }
      } catch {
        // Best-effort DOM cleanup so click errors are not masked.
      }
    }
    return true;
  } finally {
    try {
      if (typeof setTimeout === 'function') {
        setTimeout(() => {
          try {
            URL.revokeObjectURL(url);
          } catch {
            // Best-effort cleanup.
          }
        }, CSV_REVOKE_DELAY_MS);
        revokeScheduled = true;
      }
    } catch {
      // Fall through to immediate revoke below.
    }
    if (!revokeScheduled) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // Best-effort cleanup.
      }
    }
  }
}
