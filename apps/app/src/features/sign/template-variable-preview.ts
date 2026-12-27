// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic template placeholder detector, malformed-tag scanner, Vietnam format validator,
// and live preview renderer for eSign Template Detail (#12292). Client-side only, zero persistence, 100% AI-off.
import { SIGN_DOCX_VAR_KEY_PATTERN, isReservedSignDocxTagKey } from '@ludy/kernel-contract';

export type TemplatePreviewLocale = 'vi' | 'en';

export type TemplateVariableFormatKind =
  | 'text'
  | 'vn_mst'
  | 'vn_cccd'
  | 'vn_phone'
  | 'email'
  | 'date'
  | 'amount';

export type TemplateVariableSource = 'text' | 'merge_list' | 'both';

export interface TemplateVariableDescriptor {
  readonly name: string;
  readonly labelVi: string;
  readonly labelEn: string;
  readonly format: TemplateVariableFormatKind;
  readonly required: boolean;
  readonly occurrences: number;
  readonly sampleValueVi: string;
  readonly sampleValueEn: string;
  readonly hintVi: string;
  readonly hintEn: string;
  readonly source: TemplateVariableSource;
}

export type MalformedTemplateTagKind =
  | 'unclosed_open'
  | 'unmatched_close'
  | 'empty_tag'
  | 'invalid_name'
  | 'extra_braces';

export interface MalformedTemplateTag {
  readonly kind: MalformedTemplateTagKind;
  readonly snippet: string;
  readonly sourceIndex: number;
  readonly index: number;
}

export type TemplateVariableIssueCode =
  | 'required_missing'
  | 'invalid_vn_mst'
  | 'invalid_vn_cccd'
  | 'invalid_vn_phone'
  | 'invalid_email'
  | 'invalid_date'
  | 'invalid_amount';

export interface TemplateVariableIssue {
  readonly variableName: string;
  readonly code: TemplateVariableIssueCode;
  readonly format: TemplateVariableFormatKind;
}

export interface TemplateVariableValidationResult {
  readonly valid: boolean;
  readonly filledCount: number;
  readonly totalCount: number;
  readonly missingRequired: readonly string[];
  readonly issues: readonly TemplateVariableIssue[];
  readonly issuesByVariable: Readonly<Record<string, TemplateVariableIssue>>;
}

export interface TemplatePreviewRenderResult {
  readonly renderedText: string;
  readonly replacedCount: number;
  readonly unresolvedVariables: readonly string[];
}

const TABLE_LOOP_MARKER_INNER_RE = /^[#/][a-z0-9_]{1,64}$/;
const SIGNING_ANCHOR_TAG_INNER_RE =
  /^(?:signature|sig|initial|initials|stamp|date|text|checkbox|check|dropdown|select|radio|attachment|file)\s*,\s*r\d+(?:\s*,[^}]*)?$/i;
const VN_MST_10_RE = /^\d{10}$/;
const VN_MST_13_HYPHEN_RE = /^\d{10}-\d{3}$/;
const VN_MST_13_COMPACT_RE = /^\d{13}$/;
const VN_CCCD_RE = /^\d{12}$/;
const VN_PHONE_MOBILE_RE = /^(?:0|\+?84)(?:3|5|7|8|9)\d{8}$/;
const VN_PHONE_LANDLINE_RE = /^(?:0|\+?84)2\d{9}$/;
const SIMPLE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DATE_DMY_RE = /^(\d{2})\/(\d{2})\/(\d{4})$/;
const DATE_ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

interface VariableMetadataPreset {
  readonly labelVi: string;
  readonly labelEn: string;
  readonly format: TemplateVariableFormatKind;
  readonly sampleValueVi: string;
  readonly sampleValueEn: string;
  readonly hintVi: string;
  readonly hintEn: string;
}

const FORMAT_HINTS: Record<
  TemplateVariableFormatKind,
  { readonly hintVi: string; readonly hintEn: string; readonly sampleVi: string; readonly sampleEn: string }
> = {
  vn_mst: {
    hintVi: '10 chữ số hoặc 13 chữ số có dấu gạch (VD: 0101234567 hoặc 0101234567-001)',
    hintEn: '10 digits or 13 digits with hyphen (e.g. 0101234567 or 0101234567-001)',
    sampleVi: '0101234567',
    sampleEn: '0101234567',
  },
  vn_cccd: {
    hintVi: 'Đúng 12 chữ số căn cước công dân (VD: 079095001234)',
    hintEn: 'Exactly 12 digits for Vietnam Citizen ID (e.g. 079095001234)',
    sampleVi: '079095001234',
    sampleEn: '079095001234',
  },
  vn_phone: {
    hintVi: 'Số điện thoại VN 10 số bắt đầu bằng 0 hoặc +84 (VD: 0901234567)',
    hintEn: 'Vietnam phone starting with 0 or +84 (e.g. 0901234567)',
    sampleVi: '0901234567',
    sampleEn: '0901234567',
  },
  email: {
    hintVi: 'Địa chỉ email hợp lệ (VD: hopdong@example.com)',
    hintEn: 'Valid email address (e.g. contract@example.com)',
    sampleVi: 'hopdong@example.com',
    sampleEn: 'contract@example.com',
  },
  date: {
    hintVi: 'Định dạng DD/MM/YYYY hoặc YYYY-MM-DD (VD: 24/12/2026)',
    hintEn: 'DD/MM/YYYY or YYYY-MM-DD (e.g. 24/12/2026)',
    sampleVi: '24/12/2026',
    sampleEn: '2026-12-24',
  },
  amount: {
    hintVi: 'Số tiền dương (VD: 50.000.000 VND)',
    hintEn: 'Positive amount (e.g. 50,000,000 VND)',
    sampleVi: '50.000.000 VND',
    sampleEn: '50,000,000 VND',
  },
  text: {
    hintVi: 'Nhập văn bản hiển thị thay thế cho biến này',
    hintEn: 'Enter text to substitute for this placeholder',
    sampleVi: 'Giá trị mẫu',
    sampleEn: 'Sample value',
  },
};

function readOwnValue(values: Readonly<Record<string, string>>, key: string): string {
  if (!Object.hasOwn(values, key)) return '';
  const value = values[key];
  return typeof value === 'string' ? value : '';
}

function normalizeTokens(name: string): string[] {
  return name
    .trim()
    .toLowerCase()
    .split(/[._-]+/)
    .filter((token) => token.length > 0);
}

function humanizeVariableName(name: string): string {
  const words = name
    .trim()
    .split(/[._-]+/)
    .filter((part) => part.length > 0);
  if (words.length === 0) return name;
  return words
    .map((word, index) =>
      index === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word.toLowerCase(),
    )
    .join(' ');
}

function hasAnyToken(tokens: readonly string[], candidates: readonly string[]): boolean {
  return candidates.some((candidate) => tokens.includes(candidate));
}

function inferFormatKind(name: string): TemplateVariableFormatKind {
  const lower = name.trim().toLowerCase();
  const tokens = normalizeTokens(name);

  if (
    hasAnyToken(tokens, ['mst']) ||
    lower.includes('ma_so_thue') ||
    lower.includes('tax_code') ||
    lower.includes('tax_id') ||
    lower.includes('taxcode')
  ) {
    return 'vn_mst';
  }
  if (
    hasAnyToken(tokens, ['cccd', 'cmnd']) ||
    lower.includes('citizen_id') ||
    lower.includes('id_number') ||
    lower.includes('can_cuoc') ||
    lower.includes('so_cccd')
  ) {
    return 'vn_cccd';
  }
  if (
    hasAnyToken(tokens, ['phone', 'sdt', 'mobile', 'tel', 'hotline', 'zalo']) ||
    lower.includes('so_dien_thoai') ||
    lower.includes('dien_thoai')
  ) {
    return 'vn_phone';
  }
  if (hasAnyToken(tokens, ['email', 'mail'])) {
    return 'email';
  }
  // Exclude prose / duration / adjustment fields before date and numeric-amount inference.
  if (
    lower.includes('bang_chu') ||
    lower.includes('in_words') ||
    lower.includes('as_words') ||
    lower.includes('so_ngay') ||
    lower.includes('day_count') ||
    lower.includes('duration_days') ||
    lower.startsWith('dieu_chinh')
  ) {
    return 'text';
  }
  if (
    hasAnyToken(tokens, ['date', 'ngay', 'dob', 'birthday', 'deadline']) ||
    lower.includes('effective_date') ||
    lower.includes('expiry_date') ||
    lower.includes('signed_date')
  ) {
    return 'date';
  }
  if (
    hasAnyToken(tokens, ['value', 'amount', 'price', 'total', 'fee', 'deposit', 'salary', 'budget']) ||
    lower.includes('gia_tri') ||
    lower.includes('so_tien') ||
    lower.includes('tong_tien') ||
    lower.includes('thanh_tien')
  ) {
    return 'amount';
  }
  return 'text';
}

function inferVariableMetadata(name: string): VariableMetadataPreset {
  const lower = name.trim().toLowerCase();
  const format = inferFormatKind(name);
  const baseHint = FORMAT_HINTS[format];

  if (format === 'vn_mst') {
    return {
      labelVi: 'Mã số thuế (MST)',
      labelEn: 'Vietnam Tax ID (MST)',
      format,
      sampleValueVi: baseHint.sampleVi,
      sampleValueEn: baseHint.sampleEn,
      hintVi: baseHint.hintVi,
      hintEn: baseHint.hintEn,
    };
  }
  if (format === 'vn_cccd') {
    return {
      labelVi: 'Số CCCD',
      labelEn: 'Citizen ID (CCCD)',
      format,
      sampleValueVi: baseHint.sampleVi,
      sampleValueEn: baseHint.sampleEn,
      hintVi: baseHint.hintVi,
      hintEn: baseHint.hintEn,
    };
  }
  if (format === 'vn_phone') {
    return {
      labelVi: 'Số điện thoại',
      labelEn: 'Phone number',
      format,
      sampleValueVi: baseHint.sampleVi,
      sampleValueEn: baseHint.sampleEn,
      hintVi: baseHint.hintVi,
      hintEn: baseHint.hintEn,
    };
  }
  if (format === 'email') {
    return {
      labelVi: 'Email',
      labelEn: 'Email address',
      format,
      sampleValueVi: baseHint.sampleVi,
      sampleValueEn: baseHint.sampleEn,
      hintVi: baseHint.hintVi,
      hintEn: baseHint.hintEn,
    };
  }
  if (format === 'date') {
    const isEffective = lower.includes('effective') || lower.includes('hieu_luc');
    return {
      labelVi: isEffective ? 'Ngày hiệu lực' : 'Ngày tháng',
      labelEn: isEffective ? 'Effective date' : 'Date',
      format,
      sampleValueVi: baseHint.sampleVi,
      sampleValueEn: baseHint.sampleEn,
      hintVi: baseHint.hintVi,
      hintEn: baseHint.hintEn,
    };
  }
  if (format === 'amount') {
    const isContractValue = lower.includes('contract') || lower.includes('hop_dong');
    return {
      labelVi: isContractValue ? 'Giá trị hợp đồng' : 'Giá trị / Số tiền',
      labelEn: isContractValue ? 'Contract value' : 'Amount / Value',
      format,
      sampleValueVi: baseHint.sampleVi,
      sampleValueEn: baseHint.sampleEn,
      hintVi: baseHint.hintVi,
      hintEn: baseHint.hintEn,
    };
  }

  if (
    lower.includes('customer_name') ||
    lower.includes('client_name') ||
    lower.includes('signer_name') ||
    lower.includes('full_name') ||
    lower.includes('ho_ten') ||
    lower.includes('ten_khach_hang')
  ) {
    return {
      labelVi: 'Họ tên khách hàng',
      labelEn: 'Customer full name',
      format: 'text',
      sampleValueVi: 'Nguyễn Văn An',
      sampleValueEn: 'Nguyen Van An',
      hintVi: baseHint.hintVi,
      hintEn: baseHint.hintEn,
    };
  }
  if (lower.includes('representative') || lower.includes('nguoi_dai_dien') || lower === 'rep_name') {
    return {
      labelVi: 'Người đại diện',
      labelEn: 'Authorized representative',
      format: 'text',
      sampleValueVi: 'Trần Thị Bình',
      sampleValueEn: 'Tran Thi Binh',
      hintVi: baseHint.hintVi,
      hintEn: baseHint.hintEn,
    };
  }
  if (lower.includes('position') || lower.includes('chuc_vu') || lower === 'role_title') {
    return {
      labelVi: 'Chức vụ',
      labelEn: 'Title / Position',
      format: 'text',
      sampleValueVi: 'Giám đốc',
      sampleValueEn: 'Director',
      hintVi: baseHint.hintVi,
      hintEn: baseHint.hintEn,
    };
  }
  if (lower.includes('address') || lower.includes('dia_chi')) {
    return {
      labelVi: 'Địa chỉ',
      labelEn: 'Address',
      format: 'text',
      sampleValueVi: '123 Nguyễn Huệ, Q.1, TP.HCM',
      sampleValueEn: '123 Nguyen Hue, Dist. 1, HCMC',
      hintVi: baseHint.hintVi,
      hintEn: baseHint.hintEn,
    };
  }
  if (lower.includes('contract_number') || lower.includes('so_hop_dong') || lower.includes('doc_number')) {
    return {
      labelVi: 'Số hợp đồng',
      labelEn: 'Contract number',
      format: 'text',
      sampleValueVi: 'HD-2026/001',
      sampleValueEn: 'HD-2026/001',
      hintVi: baseHint.hintVi,
      hintEn: baseHint.hintEn,
    };
  }
  if (lower.includes('bank_account') || lower.includes('so_tai_khoan')) {
    return {
      labelVi: 'Số tài khoản ngân hàng',
      labelEn: 'Bank account number',
      format: 'text',
      sampleValueVi: '0071001234567',
      sampleValueEn: '0071001234567',
      hintVi: baseHint.hintVi,
      hintEn: baseHint.hintEn,
    };
  }
  if (lower.includes('company') || lower.includes('ten_cong_ty') || lower === 'org_name') {
    return {
      labelVi: 'Tên công ty',
      labelEn: 'Company name',
      format: 'text',
      sampleValueVi: 'Công ty TNHH Minh Anh',
      sampleValueEn: 'Minh Anh Co., Ltd.',
      hintVi: baseHint.hintVi,
      hintEn: baseHint.hintEn,
    };
  }

  const humanized = humanizeVariableName(name);
  return {
    labelVi: humanized,
    labelEn: humanized,
    format: 'text',
    sampleValueVi: `${humanized} (mẫu)`,
    sampleValueEn: `${humanized} (sample)`,
    hintVi: baseHint.hintVi,
    hintEn: baseHint.hintEn,
  };
}

function normalizeSourceList(sources: string | readonly string[]): readonly string[] {
  return typeof sources === 'string' ? [sources] : sources;
}

function clipSnippet(raw: string, maxLen = 40): string {
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 3)}...`;
}

interface ScannedToken {
  readonly kind: 'valid' | 'loop_marker' | 'signing_tag' | 'malformed';
  readonly start: number;
  readonly end: number;
  readonly name?: string | undefined;
  readonly malformedKind?: MalformedTemplateTagKind | undefined;
  readonly snippet?: string | undefined;
}

/**
 * Single linear-time scanner over a template text string.
 * Matches SIGN_DOCX_VAR_KEY_PATTERN for valid placeholders, recognizes {{#items}}/{{/items}} loop markers,
 * and flags malformed/unclosed tags without regex backtracking.
 */
function scanTemplateText(text: string): ScannedToken[] {
  const tokens: ScannedToken[] = [];
  let i = 0;
  let cachedNextClose = -2;

  const findNextClose = (fromIndex: number): number => {
    if (cachedNextClose === -1) return -1;
    if (cachedNextClose >= fromIndex) return cachedNextClose;
    cachedNextClose = text.indexOf('}}', fromIndex);
    return cachedNextClose;
  };

  while (i < text.length) {
    if (text[i] === '{' && text[i + 1] === '{') {
      if (text[i + 2] === '{') {
        const closeAfterTriple = findNextClose(i + 3);
        const nextOpenAfterTriple = text.indexOf('{{', i + 3);
        let end = i + 3;
        if (
          closeAfterTriple !== -1 &&
          (nextOpenAfterTriple === -1 || closeAfterTriple < nextOpenAfterTriple)
        ) {
          end = closeAfterTriple + 2;
          if (text[end] === '}') end += 1;
        }
        tokens.push({
          kind: 'malformed',
          start: i,
          end,
          malformedKind: 'extra_braces',
          snippet: clipSnippet(text.slice(i, end)),
        });
        i = end;
        continue;
      }

      const nextClose = findNextClose(i + 2);
      const nextOpen = text.indexOf('{{', i + 2);

      if (nextClose === -1) {
        const end = nextOpen !== -1 ? nextOpen : Math.min(text.length, i + 40);
        tokens.push({
          kind: 'malformed',
          start: i,
          end,
          malformedKind: 'unclosed_open',
          snippet: clipSnippet(text.slice(i, end)),
        });
        i = nextOpen !== -1 ? nextOpen : text.length;
        continue;
      }

      if (nextOpen !== -1 && nextOpen < nextClose) {
        tokens.push({
          kind: 'malformed',
          start: i,
          end: nextOpen,
          malformedKind: 'unclosed_open',
          snippet: clipSnippet(text.slice(i, nextOpen)),
        });
        i = nextOpen;
        continue;
      }

      if (text[nextClose + 2] === '}') {
        const end = nextClose + 3;
        tokens.push({
          kind: 'malformed',
          start: i,
          end,
          malformedKind: 'extra_braces',
          snippet: clipSnippet(text.slice(i, end)),
        });
        i = end;
        continue;
      }

      const inner = text.slice(i + 2, nextClose);
      const end = nextClose + 2;

      if (inner.includes('\n') || inner.includes('\r')) {
        tokens.push({
          kind: 'malformed',
          start: i,
          end,
          malformedKind: 'unclosed_open',
          snippet: clipSnippet(text.slice(i, end)),
        });
        i = end;
        continue;
      }

      if (inner.trim().length === 0) {
        tokens.push({
          kind: 'malformed',
          start: i,
          end,
          malformedKind: 'empty_tag',
          snippet: text.slice(i, end),
        });
        i = end;
        continue;
      }

      if (TABLE_LOOP_MARKER_INNER_RE.test(inner)) {
        tokens.push({
          kind: 'loop_marker',
          start: i,
          end,
          name: inner,
        });
        i = end;
        continue;
      }

      if (SIGNING_ANCHOR_TAG_INNER_RE.test(inner.trim()) || isReservedSignDocxTagKey(inner)) {
        tokens.push({
          kind: 'signing_tag',
          start: i,
          end,
          name: inner,
        });
        i = end;
        continue;
      }

      if (!SIGN_DOCX_VAR_KEY_PATTERN.test(inner)) {
        tokens.push({
          kind: 'malformed',
          start: i,
          end,
          malformedKind: 'invalid_name',
          snippet: clipSnippet(text.slice(i, end)),
        });
        i = end;
        continue;
      }

      tokens.push({
        kind: 'valid',
        start: i,
        end,
        name: inner,
      });
      i = end;
      continue;
    }

    if (text[i] === '}' && text[i + 1] === '}') {
      const snippetStart = Math.max(0, i - 20);
      tokens.push({
        kind: 'malformed',
        start: i,
        end: i + 2,
        malformedKind: 'unmatched_close',
        snippet: clipSnippet(text.slice(snippetStart, i + 2)),
      });
      i += 2;
      continue;
    }

    i += 1;
  }

  return tokens;
}

/**
 * Extract unique template variables in first-seen order from one or more template text sources
 * plus an optional list of declared Word/DOCX mergeVariables.
 */
export function extractTemplateVariables(
  sources: string | readonly string[],
  declaredMergeVariables?: readonly string[],
): TemplateVariableDescriptor[] {
  const sourceList = normalizeSourceList(sources);
  const textCounts = new Map<string, number>();
  const orderedNames: string[] = [];
  const seen = new Set<string>();

  for (const text of sourceList) {
    if (!text) continue;
    for (const token of scanTemplateText(text)) {
      if (token.kind !== 'valid' || !token.name) continue;
      textCounts.set(token.name, (textCounts.get(token.name) ?? 0) + 1);
      if (!seen.has(token.name)) {
        seen.add(token.name);
        orderedNames.push(token.name);
      }
    }
  }

  const mergeSet = new Set<string>();
  if (declaredMergeVariables) {
    for (const rawName of declaredMergeVariables) {
      if (!SIGN_DOCX_VAR_KEY_PATTERN.test(rawName) || isReservedSignDocxTagKey(rawName)) continue;
      mergeSet.add(rawName);
      if (!seen.has(rawName)) {
        seen.add(rawName);
        orderedNames.push(rawName);
      }
    }
  }

  return orderedNames.map((name) => {
    const meta = inferVariableMetadata(name);
    const occurrences = textCounts.get(name) ?? 0;
    const inText = occurrences > 0;
    const inMerge = mergeSet.has(name);
    const source: TemplateVariableSource =
      inText && inMerge ? 'both' : inText ? 'text' : 'merge_list';

    return {
      name,
      labelVi: meta.labelVi,
      labelEn: meta.labelEn,
      format: meta.format,
      required: true,
      occurrences,
      sampleValueVi: meta.sampleValueVi,
      sampleValueEn: meta.sampleValueEn,
      hintVi: meta.hintVi,
      hintEn: meta.hintEn,
      source,
    };
  });
}

/**
 * Detect malformed, unclosed, empty, or invalid {{...}} template tags across one or more text sources.
 */
export function detectMalformedTemplateTags(
  sources: string | readonly string[],
): MalformedTemplateTag[] {
  const sourceList = normalizeSourceList(sources);
  const findings: MalformedTemplateTag[] = [];

  for (let sourceIndex = 0; sourceIndex < sourceList.length; sourceIndex += 1) {
    const text = sourceList[sourceIndex];
    if (!text) continue;
    for (const token of scanTemplateText(text)) {
      if (token.kind !== 'malformed' || !token.malformedKind) continue;
      findings.push({
        kind: token.malformedKind,
        snippet: token.snippet ?? text.slice(token.start, token.end),
        sourceIndex,
        index: token.start,
      });
    }
  }

  return findings;
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1900 || year > 2100) return false;
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

function isValidFormatValue(format: TemplateVariableFormatKind, rawValue: string): boolean {
  const trimmed = rawValue.trim();
  if (!trimmed) return false;

  switch (format) {
    case 'vn_mst': {
      const compact = trimmed.replace(/\s+/g, '');
      return (
        VN_MST_10_RE.test(compact) ||
        VN_MST_13_HYPHEN_RE.test(compact) ||
        VN_MST_13_COMPACT_RE.test(compact)
      );
    }
    case 'vn_cccd': {
      const compact = trimmed.replace(/\s+/g, '');
      return VN_CCCD_RE.test(compact);
    }
    case 'vn_phone': {
      const compact = trimmed.replace(/[\s.-]+/g, '');
      return VN_PHONE_MOBILE_RE.test(compact) || VN_PHONE_LANDLINE_RE.test(compact);
    }
    case 'email':
      return SIMPLE_EMAIL_RE.test(trimmed);
    case 'date': {
      const dmy = DATE_DMY_RE.exec(trimmed);
      if (dmy) {
        return isValidCalendarDate(Number(dmy[3]), Number(dmy[2]), Number(dmy[1]));
      }
      const iso = DATE_ISO_RE.exec(trimmed);
      if (iso) {
        return isValidCalendarDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));
      }
      return false;
    }
    case 'amount': {
      if (trimmed.startsWith('-')) return false;
      const withoutParenNote = trimmed.replace(/\s*\([^()]*\)\s*$/, '').trim();
      const stripped = withoutParenNote
        .replace(/(?:đồng|dong|vnd|vnđ|đ|usd|\$)/gi, '')
        .trim();
      if (!stripped || !/\d/.test(stripped)) return false;
      return /^[0-9.,\s]+$/.test(stripped);
    }
    case 'text':
      return true;
  }
}

function formatIssueCode(format: TemplateVariableFormatKind): TemplateVariableIssueCode {
  switch (format) {
    case 'vn_mst':
      return 'invalid_vn_mst';
    case 'vn_cccd':
      return 'invalid_vn_cccd';
    case 'vn_phone':
      return 'invalid_vn_phone';
    case 'email':
      return 'invalid_email';
    case 'date':
      return 'invalid_date';
    case 'amount':
      return 'invalid_amount';
    case 'text':
      return 'required_missing';
  }
}

/**
 * Validate sample values entered for detected template variables (requiredness + Vietnam MST/CCCD/phone/email/date/amount formats).
 */
export function validateTemplateVariableValues(
  variables: readonly TemplateVariableDescriptor[],
  values: Readonly<Record<string, string>>,
): TemplateVariableValidationResult {
  const missingRequired: string[] = [];
  const issues: TemplateVariableIssue[] = [];
  const issuesByVariable = Object.create(null) as Record<string, TemplateVariableIssue>;
  let filledCount = 0;

  for (const variable of variables) {
    const trimmed = readOwnValue(values, variable.name).trim();
    if (trimmed.length > 0) {
      filledCount += 1;
    }

    if (variable.required && trimmed.length === 0) {
      missingRequired.push(variable.name);
      const issue: TemplateVariableIssue = {
        variableName: variable.name,
        code: 'required_missing',
        format: variable.format,
      };
      issues.push(issue);
      issuesByVariable[variable.name] = issue;
      continue;
    }

    if (trimmed.length > 0 && variable.format !== 'text' && !isValidFormatValue(variable.format, trimmed)) {
      const issue: TemplateVariableIssue = {
        variableName: variable.name,
        code: formatIssueCode(variable.format),
        format: variable.format,
      };
      issues.push(issue);
      issuesByVariable[variable.name] = issue;
    }
  }

  return {
    valid: issues.length === 0,
    filledCount,
    totalCount: variables.length,
    missingRequired,
    issues,
    issuesByVariable,
  };
}

/**
 * Render template text with provided sample values in a single linear pass (never recursively re-expanding user input).
 * Unfilled variables keep their original {{var_name}} placeholder and are listed in unresolvedVariables.
 */
export function renderTemplatePreviewText(
  templateText: string,
  values: Readonly<Record<string, string>>,
): TemplatePreviewRenderResult {
  if (!templateText) {
    return {
      renderedText: '',
      replacedCount: 0,
      unresolvedVariables: [],
    };
  }

  const tokens = scanTemplateText(templateText);
  const chunks: string[] = [];
  const unresolvedSet = new Set<string>();
  const unresolvedVariables: string[] = [];
  let cursor = 0;
  let replacedCount = 0;

  for (const token of tokens) {
    if (token.kind !== 'valid' || !token.name) continue;
    chunks.push(templateText.slice(cursor, token.start));
    const replacement = readOwnValue(values, token.name).trim();
    if (replacement.length > 0) {
      chunks.push(replacement);
      replacedCount += 1;
    } else {
      chunks.push(templateText.slice(token.start, token.end));
      if (!unresolvedSet.has(token.name)) {
        unresolvedSet.add(token.name);
        unresolvedVariables.push(token.name);
      }
    }
    cursor = token.end;
  }

  chunks.push(templateText.slice(cursor));

  return {
    renderedText: chunks.join(''),
    replacedCount,
    unresolvedVariables,
  };
}

/**
 * Build localized sample values for 1-click preview fill inside Template Detail.
 */
export function buildSampleVariableValues(
  variables: readonly TemplateVariableDescriptor[],
  locale: TemplatePreviewLocale,
): Record<string, string> {
  const sampleValues = Object.create(null) as Record<string, string>;
  for (const variable of variables) {
    sampleValues[variable.name] = locale === 'en' ? variable.sampleValueEn : variable.sampleValueVi;
  }
  return sampleValues;
}
