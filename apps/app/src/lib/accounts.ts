// The org's chart of accounts on screen (issue #319): TT133/TT99 or Global accounts plus the org's sub-accounts, as
// finance.accounts.list returns them (inactive sub-accounts included).
import { isRevenueAccount, isTaggedCode, type DocumentDirection } from '@ludy/kernel-contract';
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

export const CHART_OF_ACCOUNTS_CSV_UTF8_BOM = '\uFEFF';
export const CHART_OF_ACCOUNTS_CSV_HEADERS = [
  'code',
  'name',
  'parentCode',
  'rootCode',
  'type',
  'status',
] as const;

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r]/;
// Leading ASCII whitespace, C0/C1 controls, or Unicode format/invisible chars spreadsheets may strip before evaluating a formula.
const LEADING_FORMULA_MASK_RE = /^[\s\p{Cc}\p{Cf}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0]+/u;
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
 * Builds a formula-safe UTF-8 BOM RFC 4180 CSV export of the given Chart of Accounts rows.
 */
export function buildChartOfAccountsCsv(accounts: readonly ChartAccount[]): string {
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

export function chartOfAccountsCsvFilename(
  filter: AccountBrowserFilter = 'all',
  orgSlug?: string,
): string {
  const cleanSlug = foldAccountSearchText(orgSlug ?? '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
  const filterSuffix = filter === 'all' ? '' : `-${filter}`;
  const rawName = `${cleanSlug ? `${cleanSlug}-` : ''}chart-of-accounts${filterSuffix}.csv`;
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
