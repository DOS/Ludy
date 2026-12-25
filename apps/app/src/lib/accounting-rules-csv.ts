// SPDX-License-Identifier: AGPL-3.0-only
// Search, fail-closed tenant slug resolution, and privacy-safe Governance Audit CSV builders
// for Auto-Coding Account Rules, Bank Account Rules, and Bank Party Rules (issue #12830).
// Bank rule exports emit metadata only (rule kind, account/party, masked account, confirmedBy,
// confirmedAt, voucher code) and never read or export raw bank memo text.
import type { BankAccountRule, BankPartyRule, CategorizationRule } from '@ludy/kernel-contract';
import { fold } from './palette.ts';
import { sanitizeDownloadFilename } from './save-file.ts';

export const ACCOUNTING_RULES_CSV_UTF8_BOM = '\uFEFF';
export const ACCOUNTING_RULES_CSV_REVOKE_DELAY_MS = 1000;

const FORMULA_INJECTION_PREFIX_RE = /^[=+\-@\t\r\n]/;
// Strip standard whitespace plus C0/C1 controls, lone surrogates, Unicode format/bidi chars,
// invisible fillers, and Unicode Tags before testing for spreadsheet formula triggers.
const LEADING_WHITESPACE_AND_INVISIBLE_RE =
  /^[\s\p{Cf}\p{Cc}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/u;
const INVISIBLE_FILENAME_CHARS_RE =
  /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}]+/gu;
const SAFE_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/**
 * Resolves the active route slug and fail-closed tenant match against `org.get`.
 * - Under a `$slug` route (`hasSlugParam === true`), `orgMatchesSlug` is true ONLY when both the
 *   route slug and `orgSlug` are non-empty and identical.
 * - Outside a `$slug` route (isolated unit tests without a router param), fails closed if `orgSlug`
 *   is present so a detached component never leaks another tenant's data.
 */
export function resolveOrgMatchesSlug(
  params: { slug?: unknown } | undefined,
  orgSlug: string | undefined,
): { slug: string | undefined; orgMatchesSlug: boolean } {
  const hasSlugParam = params !== undefined && Object.prototype.hasOwnProperty.call(params, 'slug');
  const slug =
    typeof params?.slug === 'string' && params.slug.trim().length > 0 ? params.slug.trim() : undefined;
  const normalizedOrgSlug =
    typeof orgSlug === 'string' && orgSlug.trim().length > 0 ? orgSlug.trim() : undefined;
  const orgMatchesSlug = hasSlugParam
    ? slug !== undefined && normalizedOrgSlug === slug
    : normalizedOrgSlug === undefined;
  return { slug, orgMatchesSlug };
}

/**
 * Neutralizes spreadsheet formula injection triggers (=, +, -, @, \t, \r, \n) both at index 0
 * and after leading whitespace or invisible Unicode control/format/filler characters.
 */
export function neutralizeAccountingRulesCsvFormula(raw: string): string {
  if (raw.length === 0) return '';
  if (
    FORMULA_INJECTION_PREFIX_RE.test(raw) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.trimStart()) ||
    FORMULA_INJECTION_PREFIX_RE.test(raw.replace(LEADING_WHITESPACE_AND_INVISIBLE_RE, ''))
  ) {
    return `'${raw}`;
  }
  return raw;
}

/**
 * Neutralizes formula payloads and quotes every text cell per RFC 4180 so locale delimiters,
 * embedded quotes, or CRLF newlines cannot split or inject spreadsheet cells.
 */
export function escapeAccountingRulesCsvCell(raw: string | number | null | undefined): string {
  const text =
    raw === null || raw === undefined
      ? ''
      : typeof raw === 'number'
        ? Number.isFinite(raw)
          ? String(raw)
          : ''
        : raw;
  const safe = neutralizeAccountingRulesCsvFormula(text);
  return `"${safe.replaceAll('"', '""')}"`;
}

/** Formats a non-negative integer count for CSV, falling back to escaped text for non-integer values. */
export function formatAccountingRulesIntCell(raw: number | null | undefined): string {
  if (raw === null || raw === undefined) return '""';
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
    return String(raw);
  }
  return escapeAccountingRulesCsvCell(String(raw));
}

function tokenizeSearchQuery(query: string): string[] {
  const folded = fold(query.trim());
  return folded === '' ? [] : folded.split(/\s+/).filter(Boolean);
}

export interface FilterAccountRulesSearchOptions {
  everyVendorLabel?: string | undefined;
  everyCustomerLabel?: string | undefined;
}

/**
 * Accent- and case-insensitive search over Auto-Coding Account Rules by keyword/label, account code,
 * party scope, source invoice number, approver, direction, or match kind.
 */
export function filterAccountRulesBySearch(
  rules: readonly CategorizationRule[],
  query: string,
  options?: FilterAccountRulesSearchOptions,
): CategorizationRule[] {
  const tokens = tokenizeSearchQuery(query);
  if (tokens.length === 0) return [...rules];
  return rules.filter((rule) => {
    const scopeLabel = rule.vendor
      ? rule.vendor.name
      : rule.direction === 'sale'
        ? (options?.everyCustomerLabel ?? '')
        : (options?.everyVendorLabel ?? '');
    const invoice = rule.sourceDocument
      ? [rule.sourceDocument.series, rule.sourceDocument.number].filter(Boolean).join('/')
      : '';
    const haystack = fold(
      [
        rule.label ?? '',
        rule.matchText,
        rule.accountCode,
        scopeLabel,
        rule.confirmedBy ?? '',
        rule.direction,
        rule.matchKind,
        invoice,
      ].join(' '),
    );
    return tokens.every((token) => haystack.includes(token));
  });
}

/**
 * Accent- and case-insensitive search over Bank Account Rules using metadata fields only
 * (account code, account name, approver, source voucher code). Never touches bank memo text.
 */
export function filterBankAccountRulesBySearch(
  rules: readonly BankAccountRule[],
  query: string,
): BankAccountRule[] {
  const tokens = tokenizeSearchQuery(query);
  if (tokens.length === 0) return [...rules];
  return rules.filter((rule) => {
    const haystack = fold(
      [
        rule.accountCode,
        rule.accountName ?? '',
        rule.confirmedBy ?? '',
        rule.voucher.code,
      ].join(' '),
    );
    return tokens.every((token) => haystack.includes(token));
  });
}

export interface FilterBankPartyRulesSearchOptions {
  kindLabel?: ((kind: BankPartyRule['kind']) => string) | undefined;
}

/**
 * Accent- and case-insensitive search over Bank Party Rules using metadata fields only
 * (party name, masked account tail, rule kind, approver, source voucher code). Never touches bank memo text.
 */
export function filterBankPartyRulesBySearch(
  rules: readonly BankPartyRule[],
  query: string,
  options?: FilterBankPartyRulesSearchOptions,
): BankPartyRule[] {
  const tokens = tokenizeSearchQuery(query);
  if (tokens.length === 0) return [...rules];
  return rules.filter((rule) => {
    const haystack = fold(
      [
        rule.party.name,
        rule.accountMask ?? '',
        rule.kind,
        options?.kindLabel?.(rule.kind) ?? '',
        rule.confirmedBy ?? '',
        rule.voucher.code,
      ].join(' '),
    );
    return tokens.every((token) => haystack.includes(token));
  });
}

export interface AccountRulesAuditCsvLabels {
  headers: Readonly<{
    orgSlug: string;
    entity: string;
    ruleKind: string;
    direction: string;
    matchPattern: string;
    partyScope: string;
    accountCode: string;
    corrections: string;
    confirmedBy: string;
    confirmedAt: string;
    sourceInvoice: string;
  }>;
  directionLabel: (direction: CategorizationRule['direction']) => string;
  matchKindLabel: (kind: CategorizationRule['matchKind']) => string;
  partyScopeLabel: (rule: CategorizationRule) => string;
  formerMemberLabel: string;
}

export interface BuildAccountRulesAuditCsvInput {
  orgSlug?: string | undefined;
  entityName?: string | undefined;
  rules: readonly CategorizationRule[];
  labels: AccountRulesAuditCsvLabels;
}

/**
 * Builds a formula-safe UTF-8 BOM RFC 4180 CRLF Governance Audit CSV for Auto-Coding Account Rules.
 */
export function buildAccountRulesAuditCsv(input: BuildAccountRulesAuditCsvInput): string {
  const { headers } = input.labels;
  const lines: string[] = [
    [
      escapeAccountingRulesCsvCell(headers.orgSlug),
      escapeAccountingRulesCsvCell(headers.entity),
      escapeAccountingRulesCsvCell(headers.ruleKind),
      escapeAccountingRulesCsvCell(headers.direction),
      escapeAccountingRulesCsvCell(headers.matchPattern),
      escapeAccountingRulesCsvCell(headers.partyScope),
      escapeAccountingRulesCsvCell(headers.accountCode),
      escapeAccountingRulesCsvCell(headers.corrections),
      escapeAccountingRulesCsvCell(headers.confirmedBy),
      escapeAccountingRulesCsvCell(headers.confirmedAt),
      escapeAccountingRulesCsvCell(headers.sourceInvoice),
    ].join(','),
  ];

  for (const rule of input.rules) {
    const pattern = rule.label?.trim() || rule.matchText;
    const invoice = rule.sourceDocument
      ? [rule.sourceDocument.series, rule.sourceDocument.number].filter(Boolean).join('/')
      : '';
    lines.push(
      [
        escapeAccountingRulesCsvCell(input.orgSlug ?? ''),
        escapeAccountingRulesCsvCell(input.entityName ?? ''),
        escapeAccountingRulesCsvCell(input.labels.matchKindLabel(rule.matchKind)),
        escapeAccountingRulesCsvCell(input.labels.directionLabel(rule.direction)),
        escapeAccountingRulesCsvCell(pattern),
        escapeAccountingRulesCsvCell(input.labels.partyScopeLabel(rule)),
        escapeAccountingRulesCsvCell(rule.accountCode),
        formatAccountingRulesIntCell(rule.corrections),
        escapeAccountingRulesCsvCell(rule.confirmedBy ?? input.labels.formerMemberLabel),
        escapeAccountingRulesCsvCell(rule.confirmedAt),
        escapeAccountingRulesCsvCell(invoice),
      ].join(','),
    );
  }

  return `${ACCOUNTING_RULES_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export interface BankAccountRulesAuditCsvLabels {
  headers: Readonly<{
    orgSlug: string;
    entity: string;
    ruleKind: string;
    accountCode: string;
    accountName: string;
    confirmedBy: string;
    confirmedAt: string;
    voucherCode: string;
  }>;
  ruleKindLabel: string;
  formerMemberLabel: string;
}

export interface BuildBankAccountRulesAuditCsvInput {
  orgSlug?: string | undefined;
  entityName?: string | undefined;
  rules: readonly BankAccountRule[];
  labels: BankAccountRulesAuditCsvLabels;
}

/**
 * Builds a privacy-safe UTF-8 BOM RFC 4180 CRLF Governance Audit CSV for Bank Account Rules.
 * Emits allowlisted metadata only (rule kind, account code/name, confirmedBy, confirmedAt, voucher code).
 */
export function buildBankAccountRulesAuditCsv(input: BuildBankAccountRulesAuditCsvInput): string {
  const { headers } = input.labels;
  const lines: string[] = [
    [
      escapeAccountingRulesCsvCell(headers.orgSlug),
      escapeAccountingRulesCsvCell(headers.entity),
      escapeAccountingRulesCsvCell(headers.ruleKind),
      escapeAccountingRulesCsvCell(headers.accountCode),
      escapeAccountingRulesCsvCell(headers.accountName),
      escapeAccountingRulesCsvCell(headers.confirmedBy),
      escapeAccountingRulesCsvCell(headers.confirmedAt),
      escapeAccountingRulesCsvCell(headers.voucherCode),
    ].join(','),
  ];

  for (const rule of input.rules) {
    lines.push(
      [
        escapeAccountingRulesCsvCell(input.orgSlug ?? ''),
        escapeAccountingRulesCsvCell(input.entityName ?? ''),
        escapeAccountingRulesCsvCell(input.labels.ruleKindLabel),
        escapeAccountingRulesCsvCell(rule.accountCode),
        escapeAccountingRulesCsvCell(rule.accountName ?? ''),
        escapeAccountingRulesCsvCell(rule.confirmedBy ?? input.labels.formerMemberLabel),
        escapeAccountingRulesCsvCell(rule.confirmedAt),
        escapeAccountingRulesCsvCell(rule.voucher.code),
      ].join(','),
    );
  }

  return `${ACCOUNTING_RULES_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export interface BankPartyRulesAuditCsvLabels {
  headers: Readonly<{
    orgSlug: string;
    entity: string;
    ruleKind: string;
    partyName: string;
    maskedAccount: string;
    confirmedBy: string;
    confirmedAt: string;
    voucherCode: string;
  }>;
  ruleKindLabel: (kind: BankPartyRule['kind']) => string;
  formerMemberLabel: string;
}

export interface BuildBankPartyRulesAuditCsvInput {
  orgSlug?: string | undefined;
  entityName?: string | undefined;
  rules: readonly BankPartyRule[];
  labels: BankPartyRulesAuditCsvLabels;
}

/**
 * Builds a privacy-safe UTF-8 BOM RFC 4180 CRLF Governance Audit CSV for Bank Party Rules.
 * Emits allowlisted metadata only (rule kind, party, masked counterparty account, confirmedBy,
 * confirmedAt, voucher code) and never reads or emits raw bank memo text.
 */
export function buildBankPartyRulesAuditCsv(input: BuildBankPartyRulesAuditCsvInput): string {
  const { headers } = input.labels;
  const lines: string[] = [
    [
      escapeAccountingRulesCsvCell(headers.orgSlug),
      escapeAccountingRulesCsvCell(headers.entity),
      escapeAccountingRulesCsvCell(headers.ruleKind),
      escapeAccountingRulesCsvCell(headers.partyName),
      escapeAccountingRulesCsvCell(headers.maskedAccount),
      escapeAccountingRulesCsvCell(headers.confirmedBy),
      escapeAccountingRulesCsvCell(headers.confirmedAt),
      escapeAccountingRulesCsvCell(headers.voucherCode),
    ].join(','),
  ];

  for (const rule of input.rules) {
    const maskedAccount = rule.kind === 'account' ? (rule.accountMask ?? '') : '';
    lines.push(
      [
        escapeAccountingRulesCsvCell(input.orgSlug ?? ''),
        escapeAccountingRulesCsvCell(input.entityName ?? ''),
        escapeAccountingRulesCsvCell(input.labels.ruleKindLabel(rule.kind)),
        escapeAccountingRulesCsvCell(rule.party.name),
        escapeAccountingRulesCsvCell(maskedAccount),
        escapeAccountingRulesCsvCell(rule.confirmedBy ?? input.labels.formerMemberLabel),
        escapeAccountingRulesCsvCell(rule.confirmedAt),
        escapeAccountingRulesCsvCell(rule.voucher.code),
      ].join(','),
    );
  }

  return `${ACCOUNTING_RULES_CSV_UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

function sanitizeFilenameSegment(
  raw: string | null | undefined,
  fallback: string,
  maxLength = 48,
): string {
  const withoutInvisible = (raw ?? '').replace(INVISIBLE_FILENAME_CHARS_RE, '');
  const cleaned = withoutInvisible
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/g, '');
  return cleaned || fallback;
}

export function sanitizeAccountingRulesCsvFilename(
  rawFilename: string,
  fallbackBase = 'accounting-rules-audit',
): string {
  const withoutExt = rawFilename.replace(/\.csv$/i, '');
  const base = sanitizeFilenameSegment(withoutExt, fallbackBase, 120);
  return sanitizeDownloadFilename(`${base}.csv`);
}

function buildRulesFilename(
  kindSlug: string,
  options: { orgSlug?: string | undefined; entityName?: string | undefined; date?: string | undefined },
): string {
  const slugSegment = options.orgSlug ? sanitizeFilenameSegment(options.orgSlug, '') : '';
  const entitySegment = options.entityName ? sanitizeFilenameSegment(options.entityName, '', 32) : '';
  const dateSegment = options.date && SAFE_DATE_RE.test(options.date) ? options.date : '';
  const parts = [slugSegment, entitySegment, kindSlug, dateSegment].filter((part) => part.length > 0);
  return sanitizeAccountingRulesCsvFilename(`${parts.join('-')}.csv`, kindSlug);
}

export function accountRulesAuditCsvFilename(options: {
  orgSlug?: string | undefined;
  entityName?: string | undefined;
  date?: string | undefined;
}): string {
  return buildRulesFilename('account-rules-audit', options);
}

export function bankAccountRulesAuditCsvFilename(options: {
  orgSlug?: string | undefined;
  entityName?: string | undefined;
  date?: string | undefined;
}): string {
  return buildRulesFilename('bank-account-rules-audit', options);
}

export function bankPartyRulesAuditCsvFilename(options: {
  orgSlug?: string | undefined;
  entityName?: string | undefined;
  date?: string | undefined;
}): string {
  return buildRulesFilename('bank-party-rules-audit', options);
}

function revokeObjectUrlSafely(url: string): void {
  if (typeof URL !== 'undefined' && URL !== null && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Best-effort cleanup.
    }
  }
}

/**
 * Triggers a browser CSV download with a sanitized filename and deferred URL.revokeObjectURL
 * cleanup so browsers finish reading the Blob before revocation.
 */
export function downloadAccountingRulesCsv(filename: string, csvContent: string): boolean {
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

  const safeFilename = sanitizeAccountingRulesCsvFilename(filename);
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  let anchor: HTMLAnchorElement | null = null;
  let clicked = false;
  let revokeScheduled = false;

  try {
    anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = safeFilename;
    anchor.rel = 'noopener noreferrer';
    if (anchor.style && typeof anchor.style === 'object') {
      anchor.style.display = 'none';
    }
    document.body.appendChild(anchor);
    anchor.click();
    clicked = true;
    return true;
  } finally {
    try {
      if (anchor && typeof anchor.remove === 'function') {
        anchor.remove();
      } else if (anchor?.parentNode && typeof anchor.parentNode.removeChild === 'function') {
        anchor.parentNode.removeChild(anchor);
      }
    } catch {
      // Best-effort DOM cleanup so click errors are not masked.
    }
    if (clicked) {
      try {
        if (typeof setTimeout === 'function') {
          setTimeout(() => {
            revokeObjectUrlSafely(url);
          }, ACCOUNTING_RULES_CSV_REVOKE_DELAY_MS);
          revokeScheduled = true;
        }
      } catch {
        // Fall through to immediate revoke below.
      }
    }
    if (!revokeScheduled) {
      revokeObjectUrlSafely(url);
    }
  }
}
