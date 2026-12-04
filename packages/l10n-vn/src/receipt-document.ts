// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic offline parser for Vietnamese business trip receipts and invoices (#5420 Stage 8A).
import { money } from './money.ts';

export const HR_RECEIPT_CATEGORIES = [
  'transport',
  'lodging',
  'meal',
  'client_hospitality',
  'other',
] as const;
export type HrReceiptCategory = (typeof HR_RECEIPT_CATEGORIES)[number];

export interface ExtractedVietnameseReceiptFields {
  category: HrReceiptCategory;
  vendorName: string | null;
  invoiceNumber: string | null;
  expenseOn: string | null;
  amount: string | null;
}

const MAX_LINES = 250;
const MAX_LINE_LEN = 500;

function cleanControlChars(text: string): string {
  // Strip C0/C1 control characters except \n and \t.
  // oxlint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, ' ');
}

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function foldDiacritics(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

function isValidIsoCalendarDate(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  const maxYear = new Date().getUTCFullYear() + 1;
  if (year < 2000 || year > maxYear || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function parseVietnameseReceiptDate(raw: string): string | null {
  const cleaned = normalizeWhitespace(raw);
  const folded = foldDiacritics(cleaned);

  // "Ngày 15 tháng 11 năm 2026"
  const wordMatch = /\bngay\s+(\d{1,2})\s+thang\s+(\d{1,2})\s+nam\s+(\d{4})\b/.exec(folded);
  if (wordMatch) {
    const iso = isValidIsoCalendarDate(
      Number(wordMatch[3]),
      Number(wordMatch[2]),
      Number(wordMatch[1]),
    );
    if (iso) return iso;
  }

  // ISO YYYY-MM-DD or YYYY/MM/DD
  const isoMatch = /\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})\b/.exec(cleaned);
  if (isoMatch) {
    const iso = isValidIsoCalendarDate(
      Number(isoMatch[1]),
      Number(isoMatch[2]),
      Number(isoMatch[3]),
    );
    if (iso) return iso;
  }

  // DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY
  const dmyMatch = /\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})\b/.exec(cleaned);
  if (dmyMatch) {
    const iso = isValidIsoCalendarDate(
      Number(dmyMatch[3]),
      Number(dmyMatch[2]),
      Number(dmyMatch[1]),
    );
    if (iso) return iso;
  }

  return null;
}

export function parseVietnameseReceiptAmountToken(rawToken: string): string | null {
  const stripped = rawToken
    .replace(/(?:vnđ|vnd|đồng|dong|₫|đ)\b/giu, '')
    .replace(/[^\d.,]/g, '')
    .trim();
  if (!stripped) return null;

  let normalized: string;
  if (/^\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?$/.test(stripped)) {
    // Vietnamese grouped thousands: 1.250.000 or 1.250.000,50
    normalized = stripped.replaceAll('.', '').replace(',', '.');
  } else if (/^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(stripped)) {
    // Comma grouped thousands: 1,250,000 or 1,250,000.50
    normalized = stripped.replaceAll(',', '');
  } else if (/^\d+(?:,\d{1,2})$/.test(stripped)) {
    normalized = stripped.replace(',', '.');
  } else if (/^\d+(?:\.\d{1,2})?$/.test(stripped)) {
    normalized = stripped;
  } else {
    return null;
  }

  if (!/^\d{1,12}(?:\.\d{1,2})?$/.test(normalized)) return null;
  try {
    const dec = money(normalized).toDecimalPlaces(2);
    if (!dec.greaterThan(0) || dec.greaterThan('999999999999.99')) return null;
    return dec.toFixed();
  } catch {
    return null;
  }
}

function extractAmountsFromLine(line: string): string[] {
  const out: string[] = [];
  const tokenRe = /\b\d[\d.,]{0,20}\b/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(line)) !== null) {
    const token = match[0];
    // Skip obvious 4-digit calendar years or 10/12/13-digit tax/phone/CCCD numbers without separators.
    if (/^(?:19|20)\d{2}$/.test(token)) continue;
    if (/^0\d{9,10}$/.test(token) || /^\d{10,14}$/.test(token)) continue;
    const parsed = parseVietnameseReceiptAmountToken(token);
    if (parsed) out.push(parsed);
  }
  return out;
}

function inferReceiptCategory(fullFolded: string): HrReceiptCategory {
  if (
    /\b(?:khach\s*san|hotel|resort|homestay|nha\s*nghi|luu\s*tru|accommodation|lodging|room\s*charge)\b/.test(
      fullFolded,
    )
  ) {
    return 'lodging';
  }
  if (
    /\b(?:taxi|grab|xanh\s*sm|mai\s*linh|vinasun|vietnam\s*airlines|vietjet|bamboo\s*airways|ve\s*may\s*bay|ve\s*tau|ve\s*xe|xang\s*dau|phi\s*cau\s*duong|flight|airline|boarding\s*pass|transport)\b/.test(
      fullFolded,
    )
  ) {
    return 'transport';
  }
  if (/\b(?:tiep\s*khach|chieu\s*dai|client\s*dinner|hospitality)\b/.test(fullFolded)) {
    return 'client_hospitality';
  }
  if (
    /\b(?:nha\s*hang|quan\s*an|an\s*uong|com\s*trua|ca\s*phe|coffee|cafe|highlands|phuc\s*long|starbucks|restaurant|meal|food|beverage)\b/.test(
      fullFolded,
    )
  ) {
    return 'meal';
  }
  return 'other';
}

function stripLabelPrefix(rawLine: string): string {
  const colonIdx = rawLine.indexOf(':');
  if (colonIdx >= 0) {
    return normalizeWhitespace(rawLine.slice(colonIdx + 1));
  }
  return '';
}

export function extractVietnameseReceiptFields(rawText: string): ExtractedVietnameseReceiptFields {
  const cleaned = cleanControlChars(rawText).normalize('NFC').slice(0, 64 * 1024);
  const rawLines = cleaned
    .split(/\r?\n/)
    .map((line) => normalizeWhitespace(line).slice(0, MAX_LINE_LEN))
    .filter(Boolean)
    .slice(0, MAX_LINES);
  const foldedLines = rawLines.map(foldDiacritics);
  const fullFolded = foldedLines.join('\n');

  let vendorName: string | null = null;
  let invoiceNumber: string | null = null;
  let expenseOn: string | null = null;
  let highPriorityTotal: string | null = null;
  let fallbackTotal: string | null = null;

  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i] ?? '';
    const folded = foldedLines[i] ?? '';

    if (!vendorName) {
      if (
        /^(?:don\s*vi\s*ban(?:\s*hang)?|nguoi\s*ban|nha\s*cung\s*cap|ten\s*don\s*vi|seller|merchant|vendor)\b/.test(
          folded,
        )
      ) {
        const after = stripLabelPrefix(raw) || (i + 1 < rawLines.length ? (rawLines[i + 1] ?? '') : '');
        if (after.length >= 2) vendorName = after.slice(0, 200);
      } else if (
        i < 6 &&
        /^(?:cong\s*ty|chi\s*nhanh|ho\s*kinh\s*doanh|khach\s*san|nha\s*hang|hang\s*hang\s*khong|vietnam\s*airlines|vietjet|grab)\b/.test(
          folded,
        ) &&
        !/^(?:hoa\s*don|phieu\s*thu|bien\s*lai)\b/.test(folded)
      ) {
        vendorName = raw.slice(0, 200);
      }
    }

    if (!invoiceNumber) {
      if (
        /\b(?:so\s*hoa\s*don|so\s*hd|invoice\s*(?:no\.?|number)|receipt\s*(?:no\.?|number)|so\s*bien\s*lai|so\s*phieu|ma\s*dat\s*cho)\b/.test(
          folded,
        )
      ) {
        const after = stripLabelPrefix(raw);
        const tokenSource = after || raw;
        const m = /\b([A-Za-z0-9][A-Za-z0-9/-]{1,40})\b/.exec(
          after ? after : tokenSource.replace(/^[^:]*:\s*/, ''),
        );
        if (m?.[1] && /\d/.test(m[1])) {
          invoiceNumber = m[1].slice(0, 100);
        }
      }
    }

    if (!expenseOn) {
      if (/\b(?:ngay|date|check[-\s]*out|issued)\b/.test(folded)) {
        const parsedDate = parseVietnameseReceiptDate(raw);
        if (parsedDate) expenseOn = parsedDate;
      }
    }

    const isGrandTotalLine =
      /\b(?:tong\s*(?:cong\s*)?(?:tien\s*)?thanh\s*toan|tong\s*cong|tong\s*thanh\s*toan|so\s*tien\s*thanh\s*toan|grand\s*total|total\s*amount|amount\s*due|total\s*payment)\b/.test(
        folded,
      ) && !/\b(?:bang\s*chu|in\s*words)\b/.test(folded);

    const isSubtotalOrGenericTotal =
      !isGrandTotalLine &&
      /\b(?:thanh\s*tien|cong\s*tien(?:\s*hang)?|so\s*tien|total|amount)\b/.test(folded) &&
      !/\b(?:thue\s*gtgt|vat|bang\s*chu|in\s*words|don\s*gia|so\s*luong)\b/.test(folded);

    if (isGrandTotalLine || isSubtotalOrGenericTotal) {
      let candidates = extractAmountsFromLine(raw);
      if (candidates.length === 0 && i + 1 < rawLines.length) {
        candidates = extractAmountsFromLine(rawLines[i + 1] ?? '');
      }
      const picked = candidates.at(-1) ?? null;
      if (picked) {
        if (isGrandTotalLine) {
          highPriorityTotal = picked;
        } else if (!fallbackTotal || money(picked).greaterThan(fallbackTotal)) {
          fallbackTotal = picked;
        }
      }
    }
  }

  if (!expenseOn) {
    for (const raw of rawLines) {
      const parsedDate = parseVietnameseReceiptDate(raw);
      if (parsedDate) {
        expenseOn = parsedDate;
        break;
      }
    }
  }

  return {
    category: inferReceiptCategory(fullFolded),
    vendorName,
    invoiceNumber,
    expenseOn,
    amount: highPriorityTotal ?? fallbackTotal,
  };
}
