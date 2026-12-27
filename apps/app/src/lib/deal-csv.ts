// SPDX-License-Identifier: AGPL-3.0-only
// Client-side Deals CSV parsing, column auto-mapping, amount/date normalization, live validation, Decimal pipeline
// totals, and UTF-8 BOM formula-safe sample template (#10560). Reuses parseContactCsv, foldHeader, and rejectsCsv from
// contact-csv.ts without modifying it.
import {
  DEAL_IMPORT_MAX_BYTES,
  DEAL_IMPORT_MAX_ROWS,
  DEAL_TITLE_MAX,
  formatCustomFieldExportValue,
  isCalendarDate,
  parseCustomFieldCsvCell,
  zDealAmount,
  type CrmCustomFieldDefinition,
  type DealImportErrorCode,
  type DealImportRowInput,
  type PipelineStage,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { z } from 'zod';
import { foldHeader, parseContactCsv, rejectsCsv, type ParsedCsv } from './contact-csv.ts';

export { foldHeader, parseContactCsv, rejectsCsv, type ParsedCsv };

export const DEAL_SAMPLE_FILENAME = 'ludy-deals-template.csv';

export const DEAL_IMPORT_FIELDS = [
  'title',
  'stageName',
  'amount',
  'expectedClose',
  'companyName',
  'contactName',
  'contactEmail',
  'contactPhone',
  'ownerName',
] as const;
export type DealImportField = (typeof DEAL_IMPORT_FIELDS)[number];

const FIELD_ALIASES: Record<DealImportField, readonly string[]> = {
  title: [
    'ten deal',
    'ten co hoi',
    'co hoi',
    'deal',
    'deal name',
    'deal title',
    'opportunity',
    'opportunity name',
    'title',
    'ten giao dich',
    'giao dich',
  ],
  stageName: [
    'giai doan',
    'stage',
    'deal stage',
    'pipeline stage',
    'trang thai',
    'status',
    'buoc',
  ],
  amount: [
    'gia tri',
    'so tien',
    'doanh thu',
    'doanh thu du kien',
    'amount',
    'deal amount',
    'value',
    'deal value',
    'revenue',
    'expected revenue',
    'price',
  ],
  expectedClose: [
    'ngay du kien chot',
    'ngay chot',
    'ngay chot du kien',
    'du kien chot',
    'han chot',
    'close date',
    'expected close',
    'expected close date',
    'closing date',
    'target close date',
  ],
  companyName: [
    'cong ty',
    'ten cong ty',
    'doanh nghiep',
    'company',
    'company name',
    'account',
    'account name',
    'organization',
    'organisation',
    'khach hang doanh nghiep',
  ],
  contactName: [
    'nguoi lien he',
    'ten nguoi lien he',
    'lien he',
    'khach hang',
    'ten khach hang',
    'contact',
    'contact name',
    'full name',
    'person',
    'primary contact',
  ],
  contactEmail: [
    'email',
    'e mail',
    'email lien he',
    'contact email',
    'mail',
    'thu dien tu',
    'dia chi email',
  ],
  contactPhone: [
    'sdt',
    'so dien thoai',
    'dien thoai',
    'sdt lien he',
    'phone',
    'phone number',
    'contact phone',
    'mobile',
    'tel',
    'di dong',
  ],
  ownerName: [
    'nguoi phu trach',
    'phu trach',
    'nhan vien phu trach',
    'sales',
    'sale',
    'owner',
    'deal owner',
    'assignee',
    'assigned to',
    'rep',
    'sales rep',
  ],
};

const AMOUNT_CURRENCY_SPECIFIC_ALIASES: Readonly<Record<string, readonly string[]>> = {
  VND: ['gia tri vnd', 'amount vnd'],
  USD: ['gia tri usd', 'amount usd', 'value usd'],
};

// Maps each CSV header column to a DealImportField (first matching column wins).
// If no column explicitly matches `title`, a bare `name` / `ten` column falls back to `title`.
export function guessDealMapping(header: readonly string[], baseCurrency = 'VND'): (DealImportField | null)[] {
  const targetCurrency = baseCurrency.toUpperCase();
  const amountAliases = [
    ...FIELD_ALIASES.amount,
    ...(AMOUNT_CURRENCY_SPECIFIC_ALIASES[targetCurrency] ?? []),
  ];
  const folded = header.map(foldHeader);
  const taken = new Set<DealImportField>();
  const mapping: (DealImportField | null)[] = folded.map((h) => {
    const field = DEAL_IMPORT_FIELDS.find((f) => {
      if (taken.has(f)) return false;
      const aliases = f === 'amount' ? amountAliases : FIELD_ALIASES[f];
      return aliases.includes(h);
    });
    if (field) {
      taken.add(field);
      return field;
    }
    return null;
  });

  if (!taken.has('title')) {
    const fallbackIdx = folded.findIndex((h, idx) => mapping[idx] === null && (h === 'name' || h === 'ten'));
    if (fallbackIdx >= 0) {
      mapping[fallbackIdx] = 'title';
      taken.add('title');
    }
  }

  return mapping;
}

const PHONE_PATTERN = /^\+?[0-9 ().-]{3,30}$/;

function oneLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

const CURRENCY_MARKER_RE = /^(us\$|s\$|a\$|c\$|vnđ|vnd|₫|đ|\$|€|£|¥|₩|฿|[a-z]{3})(?=\s|\d)/i;
const CURRENCY_SUFFIX_RE = /(?<=\s|\d)(us\$|s\$|a\$|c\$|vnđ|vnd|₫|đ|\$|€|£|¥|₩|฿|[a-z]{3})$/i;

function markerMatchesCurrency(marker: string, targetCurrency: string): boolean {
  const token = marker.toUpperCase();
  if (token === targetCurrency) return true;
  if (token === 'VNĐ' || token === '₫' || token === 'Đ') return targetCurrency === 'VND';
  if (token === 'US$') return targetCurrency === 'USD';
  if (token === '$') return ['USD', 'SGD', 'AUD', 'CAD', 'HKD', 'NZD', 'MXN'].includes(targetCurrency);
  if (token === 'S$') return targetCurrency === 'SGD';
  if (token === 'A$') return targetCurrency === 'AUD';
  if (token === 'C$') return targetCurrency === 'CAD';
  if (token === '€') return targetCurrency === 'EUR';
  if (token === '£') return targetCurrency === 'GBP';
  if (token === '¥') return targetCurrency === 'JPY' || targetCurrency === 'CNY';
  if (token === '₩') return targetCurrency === 'KRW';
  if (token === '฿') return targetCurrency === 'THB';
  return false;
}

// Normalizes user-formatted currency/decimal strings ("15.000.000", "15,000,000", "1,250.50", "$1,250.50",
// "15.000.000 đ", "USD 1250") into canonical decimal strings matching zDealAmount. Rejects explicit currency
// markers that disagree with the org's baseCurrency so foreign-currency rows are never silently imported as baseCurrency.
export function normalizeDealAmount(raw: string, baseCurrency = 'VND'): string | null {
  const trimmed = oneLine(raw);
  if (trimmed === '') return '0';

  const targetCurrency = baseCurrency.toUpperCase();
  let cleaned = trimmed;
  const prefixMatch = CURRENCY_MARKER_RE.exec(cleaned);
  if (prefixMatch?.[1]) {
    if (!markerMatchesCurrency(prefixMatch[1], targetCurrency)) return null;
    cleaned = cleaned.slice(prefixMatch[0].length).trim();
  }
  const suffixMatch = CURRENCY_SUFFIX_RE.exec(cleaned);
  if (suffixMatch?.[1]) {
    if (!markerMatchesCurrency(suffixMatch[1], targetCurrency)) return null;
    cleaned = cleaned.slice(0, cleaned.length - suffixMatch[0].length).trim();
  }

  if (cleaned === '' || cleaned.startsWith('-') || /[^0-9.,\s]/.test(cleaned)) return null;
  // Remove spaces used as thousand separators.
  cleaned = cleaned.replace(/\s+/g, '');

  const dots = (cleaned.match(/\./g) ?? []).length;
  const commas = (cleaned.match(/,/g) ?? []).length;

  let canonical = '';
  if (dots > 0 && commas > 0) {
    // Mixed separators: the rightmost separator is the decimal mark, the other is thousands.
    const lastDot = cleaned.lastIndexOf('.');
    const lastComma = cleaned.lastIndexOf(',');
    if (lastDot > lastComma) {
      // e.g. 15,000,000.50
      if (!/^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(cleaned)) return null;
      canonical = cleaned.replace(/,/g, '');
    } else {
      // e.g. 15.000.000,50
      if (!/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(cleaned)) return null;
      canonical = cleaned.replace(/\./g, '').replace(',', '.');
    }
  } else if (dots > 1) {
    // Multiple dots: thousands separators (e.g. 15.000.000).
    if (!/^\d{1,3}(?:\.\d{3})+$/.test(cleaned)) return null;
    canonical = cleaned.replace(/\./g, '');
  } else if (commas > 1) {
    // Multiple commas: thousands separators (e.g. 15,000,000).
    if (!/^\d{1,3}(?:,\d{3})+$/.test(cleaned)) return null;
    canonical = cleaned.replace(/,/g, '');
  } else if (dots === 1) {
    const [whole = '', frac = ''] = cleaned.split('.');
    if (whole === '' || frac === '') return null;
    if (/^\d{3}$/.test(frac) && whole.length <= 3 && !whole.startsWith('0')) {
      // e.g. "15.000" -> 15000 (Vietnamese thousand separator).
      canonical = `${whole}${frac}`;
    } else if (/^\d{1,2}$/.test(frac)) {
      canonical = `${whole}.${frac}`;
    } else {
      return null;
    }
  } else if (commas === 1) {
    const [whole = '', frac = ''] = cleaned.split(',');
    if (whole === '' || frac === '') return null;
    if (/^\d{3}$/.test(frac) && whole.length <= 3 && !whole.startsWith('0')) {
      // e.g. "15,000" -> 15000 (EN thousand separator).
      canonical = `${whole}${frac}`;
    } else if (/^\d{1,2}$/.test(frac)) {
      canonical = `${whole}.${frac}`;
    } else {
      return null;
    }
  } else {
    canonical = cleaned;
  }

  // Strip redundant leading zeros while keeping "0" or "0.xx".
  const [intPart = '0', decPart] = canonical.split('.');
  const normalizedInt = intPart.replace(/^0+(?=\d)/, '');
  const result = decPart !== undefined ? `${normalizedInt}.${decPart}` : normalizedInt;
  return zDealAmount.safeParse(result).success ? result : null;
}

// Accepts YYYY-MM-DD or DD/MM/YYYY (common in Vietnam spreadsheets). Returns '' for blank, or null if invalid.
export function normalizeDealCloseDate(raw: string): string | null {
  const trimmed = oneLine(raw);
  if (trimmed === '') return '';
  if (isCalendarDate(trimmed)) return trimmed;
  const dm = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(trimmed);
  if (dm) {
    const dd = dm[1]!.padStart(2, '0');
    const mm = dm[2]!.padStart(2, '0');
    const yyyy = dm[3]!;
    const iso = `${yyyy}-${mm}-${dd}`;
    if (isCalendarDate(iso)) return iso;
  }
  return null;
}

export type DealCsvFileError = 'FILE_TOO_LARGE' | 'INVALID_FILE' | 'UNTERMINATED_QUOTES' | 'EMPTY_FILE' | 'TOO_MANY_ROWS';

export type DealCsvParseResult =
  | { ok: true; parsed: ParsedCsv; mapping: (DealImportField | null)[] }
  | { ok: false; error: DealCsvFileError; rowCount?: number };

export function parseDealCsvFile(text: string, byteLength: number, baseCurrency = 'VND'): DealCsvParseResult {
  if (byteLength > DEAL_IMPORT_MAX_BYTES) return { ok: false, error: 'FILE_TOO_LARGE' };
  if (text.includes('\u0000')) return { ok: false, error: 'INVALID_FILE' };
  const parsed = parseContactCsv(text);
  if (parsed.unterminated) return { ok: false, error: 'UNTERMINATED_QUOTES' };
  if (parsed.header.length === 0 || parsed.rows.length === 0) return { ok: false, error: 'EMPTY_FILE' };
  if (parsed.rows.length > DEAL_IMPORT_MAX_ROWS) {
    return { ok: false, error: 'TOO_MANY_ROWS', rowCount: parsed.rows.length };
  }
  return { ok: true, parsed, mapping: guessDealMapping(parsed.header, baseCurrency) };
}

export interface DealCsvPreviewRow {
  rowNo: number;
  rawCells: readonly string[];
  payload: DealImportRowInput;
  resolvedStageName: string;
  stageFallback: boolean;
  normalizedAmount: string | null;
  errorCode: DealImportErrorCode | null;
}

export interface DealCsvCustomFieldWarning {
  rowNo: number;
  fieldId: string;
  fieldName: string;
  code: string;
}

export interface DealCsvPreviewSummary {
  items: DealCsvPreviewRow[];
  validCount: number;
  errorCount: number;
  stageFallbackCount: number;
  // Exact decimal string computed via Decimal from @ludy/l10n-vn.
  totalAmount: string;
  customFieldWarnings: DealCsvCustomFieldWarning[];
}

function buildStageLookup(stages: readonly PipelineStage[]) {
  const defaultOpen = stages.find((s) => s.kind === 'open') ?? stages[0] ?? null;
  const firstWon = stages.find((s) => s.kind === 'won') ?? null;
  const firstLost = stages.find((s) => s.kind === 'lost') ?? null;
  const byFolded = new Map<string, PipelineStage>();
  for (const s of stages) {
    const key = foldHeader(s.name);
    if (key && !byFolded.has(key)) byFolded.set(key, s);
  }
  const addAlias = (alias: string, stage: PipelineStage | null) => {
    if (stage && !byFolded.has(alias)) byFolded.set(alias, stage);
  };
  addAlias('new', defaultOpen);
  addAlias('lead', defaultOpen);
  addAlias('won', firstWon);
  addAlias('closed won', firstWon);
  addAlias('lost', firstLost);
  addAlias('closed lost', firstLost);

  return (rawStage: string): { stageName: string; stageFallback: boolean } => {
    const trimmed = oneLine(rawStage);
    const defaultLabel = defaultOpen?.name ?? 'Mới';
    if (!trimmed) return { stageName: defaultLabel, stageFallback: false };
    const matched = byFolded.get(foldHeader(trimmed));
    if (matched) return { stageName: matched.name, stageFallback: false };
    return { stageName: defaultLabel, stageFallback: true };
  };
}

export function previewDealCsvRows(
  rows: readonly string[][],
  mapping: readonly (DealImportField | null)[],
  stages: readonly PipelineStage[],
  baseCurrency = 'VND',
  customFieldMapping?: readonly (string | null)[],
  customFieldDefs?: readonly CrmCustomFieldDefinition[],
  numeric?: readonly (readonly boolean[])[],
): DealCsvPreviewSummary {
  const resolveStage = buildStageLookup(stages);
  const defById = new Map((Array.isArray(customFieldDefs) ? customFieldDefs : []).map((d) => [d.id, d]));
  const customFieldWarnings: DealCsvCustomFieldWarning[] = [];
  const indexOf = (field: DealImportField): number => mapping.indexOf(field);
  const pick = (cells: readonly string[], field: DealImportField): string => {
    const idx = indexOf(field);
    return idx < 0 ? '' : (cells[idx] ?? '').trim();
  };

  let validCount = 0;
  let errorCount = 0;
  let stageFallbackCount = 0;
  let total = new Decimal(0);

  const items: DealCsvPreviewRow[] = rows.map((cells, idx) => {
    const rowNo = idx + 1;
    const rawTitle = oneLine(pick(cells, 'title'));
    const rawStage = oneLine(pick(cells, 'stageName'));
    const rawAmount = oneLine(pick(cells, 'amount'));
    const rawClose = oneLine(pick(cells, 'expectedClose'));
    const companyName = oneLine(pick(cells, 'companyName'));
    const contactName = oneLine(pick(cells, 'contactName'));
    const contactEmail = oneLine(pick(cells, 'contactEmail'));
    const contactPhone = oneLine(pick(cells, 'contactPhone'));
    const ownerName = oneLine(pick(cells, 'ownerName'));

    const normalizedAmount = normalizeDealAmount(rawAmount, baseCurrency);
    const normalizedClose = normalizeDealCloseDate(rawClose);
    const { stageName: resolvedStageName, stageFallback } = resolveStage(rawStage);

    let errorCode: DealImportErrorCode | null = null;
    if (!rawTitle || rawTitle.length > DEAL_TITLE_MAX || /\p{Cc}/u.test(rawTitle)) {
      errorCode = 'INVALID_TITLE';
    } else if (normalizedAmount === null) {
      errorCode = 'INVALID_AMOUNT';
    } else if (normalizedClose === null) {
      errorCode = 'INVALID_CLOSE_DATE';
    } else if (!companyName && !contactName && !contactEmail && !contactPhone) {
      errorCode = 'MISSING_CUSTOMER';
    } else if (companyName && (companyName.length > 300 || /\p{Cc}/u.test(companyName))) {
      errorCode = 'INVALID_COMPANY';
    } else if (
      (contactName && (contactName.length > 300 || /\p{Cc}/u.test(contactName))) ||
      (contactEmail && (contactEmail.length > 254 || !z.email().safeParse(contactEmail).success)) ||
      (contactPhone && !PHONE_PATTERN.test(contactPhone))
    ) {
      errorCode = 'INVALID_CONTACT';
    }

    if (errorCode === null) {
      validCount++;
      if (stageFallback) stageFallbackCount++;
      if (normalizedAmount !== null) {
        total = total.plus(new Decimal(normalizedAmount));
      }
    } else {
      errorCount++;
    }

    const customFields: Record<string, string> = {};
    if (customFieldMapping && customFieldMapping.length > 0) {
      for (let colIdx = 0; colIdx < customFieldMapping.length; colIdx++) {
        const cfKey = customFieldMapping[colIdx];
        if (!cfKey) continue;
        const cellVal = (cells[colIdx] ?? '').trim();
        if (cellVal !== '') {
          const def = defById.get(cfKey);
          if (def) {
            // Validate the full cell without truncating: invalid cells (including text_too_long > 500 chars) are
            // surfaced in the preview warning and omitted from the payload instead of being silently clipped.
            const numericCell = numeric?.[idx]?.[colIdx] === true;
            const parsedCf = parseCustomFieldCsvCell(def, cellVal, { numericCell });
            if (!parsedCf.ok) {
              customFieldWarnings.push({ rowNo, fieldId: cfKey, fieldName: def.name, code: parsedCf.code });
            } else if (parsedCf.value !== null) {
              customFields[cfKey] =
                def.fieldType === 'decimal'
                  ? formatCustomFieldExportValue(def, parsedCf.value)
                  : def.fieldType === 'number'
                    ? String(parsedCf.value)
                    : cellVal;
            }
          } else if (cellVal.length <= 500 && !cellVal.includes('\u0000')) {
            customFields[cfKey] = cellVal;
          }
        }
      }
    }

    const payload: DealImportRowInput = {
      rowNo,
      title: rawTitle.slice(0, 400),
      stageName: rawStage ? rawStage.slice(0, 120) : null,
      amount: (normalizedAmount ?? rawAmount).slice(0, 64),
      expectedClose: normalizedClose && normalizedClose !== '' ? normalizedClose : rawClose ? rawClose.slice(0, 40) : null,
      companyName: companyName ? companyName.slice(0, 400) : null,
      contactName: contactName ? contactName.slice(0, 400) : null,
      contactEmail: contactEmail ? contactEmail.slice(0, 320) : null,
      contactPhone: contactPhone ? contactPhone.slice(0, 60) : null,
      ownerName: ownerName ? ownerName.slice(0, 320) : null,
      ...(Object.keys(customFields).length > 0 ? { customFields } : {}),
    };

    return {
      rowNo,
      rawCells: cells,
      payload,
      resolvedStageName,
      stageFallback,
      normalizedAmount,
      errorCode,
    };
  });

  return {
    items,
    validCount,
    errorCount,
    stageFallbackCount,
    totalAmount: total.toFixed(),
    customFieldWarnings,
  };
}

// Formula-safe CSV cell quoting (mirrors contact-csv.ts).
const PLAIN_SIGNED_VALUE = /^(?:[+-]\d+(?:\.\d+)?|\+\d+(?: \d+)+)$/;
function quoteCsvCell(cell: string): string {
  const safe = /^[=+\-@\t\r]/.test(cell) && !PLAIN_SIGNED_VALUE.test(cell) ? `'${cell}` : cell;
  return `"${safe.replace(/"/g, '""')}"`;
}

// UTF-8 BOM formula-safe sample template with 2 realistic Vietnam SME deals.
export function buildDealSampleCsv(): string {
  const header = [
    'Tên deal',
    'Giai đoạn',
    'Giá trị',
    'Ngày dự kiến chốt',
    'Công ty',
    'Người liên hệ',
    'Email',
    'SĐT',
    'Người phụ trách',
  ];
  const sampleRows = [
    [
      'Gói phần mềm quản lý bán hàng',
      'Báo giá',
      '45000000',
      '2026-06-30',
      'Công ty TNHH Minh Khang',
      'Nguyễn Minh Tuấn',
      'tuan@minhkhang.example',
      '0901234567',
      '',
    ],
    [
      'Hợp đồng bảo trì hệ thống năm 2026',
      'Thương lượng',
      '120000000',
      '2026-07-15',
      'Công ty CP Tân Phát',
      'Trần Thu Hà',
      'ha@tanphat.example',
      '0912345678',
      '',
    ],
  ];
  const lines = [header, ...sampleRows].map((row) => row.map(quoteCsvCell).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}
