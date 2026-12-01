// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic offline parser for Vietnamese Citizen ID (CCCD) QR/text and Social Insurance (BHXH) text.

export const HR_ID_DOCUMENT_KINDS = ['cccd', 'bhxh', 'unknown'] as const;
export type HrIdDocumentKind = (typeof HR_ID_DOCUMENT_KINDS)[number];

export interface ExtractedVietnameseIdFields {
  documentKind: HrIdDocumentKind;
  displayName: string | null;
  idNumber: string | null;
  birthDate: string | null;
  address: string | null;
  socialInsuranceNo: string | null;
}

const MAX_LINES = 200;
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

function parseVnDateToIso(raw: string): string | null {
  const cleaned = raw.trim();
  const isoMatch = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(cleaned);
  let year: number;
  let month: number;
  let day: number;
  if (isoMatch) {
    year = Number(isoMatch[1]);
    month = Number(isoMatch[2]);
    day = Number(isoMatch[3]);
  } else {
    const dmyMatch = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(cleaned);
    if (dmyMatch) {
      day = Number(dmyMatch[1]);
      month = Number(dmyMatch[2]);
      year = Number(dmyMatch[3]);
    } else {
      const compactMatch = /^(\d{2})(\d{2})(\d{4})$/.exec(cleaned);
      if (!compactMatch) return null;
      day = Number(compactMatch[1]);
      month = Number(compactMatch[2]);
      year = Number(compactMatch[3]);
    }
  }
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  const maxYear = new Date().getUTCFullYear();
  if (year < 1900 || year > maxYear || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function tryParseCccdQrLine(line: string): ExtractedVietnameseIdFields | null {
  // Standard Vietnamese CCCD QR format:
  // <12-digit CCCD>|<optional old 9-digit CMND>|<Full Name>|<DDMMYYYY>|<Gender>|<Permanent Address>|<Issue DDMMYYYY>
  const parts = line.split('|');
  if (parts.length < 6 || parts.length > 8) return null;
  const cccd = normalizeWhitespace(parts[0] ?? '').replace(/\D/g, '');
  if (!/^\d{12}$/.test(cccd)) return null;
  const fullName = normalizeWhitespace(parts[2] ?? '');
  const dobIso = parseVnDateToIso(normalizeWhitespace(parts[3] ?? ''));
  const address = normalizeWhitespace(parts[5] ?? '');
  if (!fullName && !dobIso && !address) return null;
  return {
    documentKind: 'cccd',
    displayName: fullName ? fullName.slice(0, 200) : null,
    idNumber: cccd,
    birthDate: dobIso,
    address: address ? address.slice(0, 300) : null,
    socialInsuranceNo: null,
  };
}

function isNextFieldLabel(foldedLine: string): boolean {
  return (
    /^(?:ho\s*(?:va\s*)?ten|full\s*name|ngay\s*(?:thang\s*nam\s*)?sinh|date\s*of\s*birth|gioi\s*tinh|sex|quoc\s*tich|nationality|que\s*quan|place\s*of\s*origin|noi\s*(?:thuong\s*tru|cu\s*tru|o\s*hien\s*tai)|place\s*of\s*residence|dia\s*chi|address|co\s*gia\s*tri|date\s*of\s*expiry|dac\s*diem|personal\s*identification|ngay\s*cap|ma\s*so\s*bhxh|so\s*so\s*bhxh|so\s*bhxh|so\s*cccd|so\s*dinh\s*danh|so\s*\/?\s*no\.?)\b/.test(
      foldedLine,
    )
  );
}

function stripLeadingValueSeparator(rest: string): string {
  return normalizeWhitespace(rest.replace(/^[\s:/-]+/, ''));
}

function matchLabeledValue(
  rawLines: readonly string[],
  foldedLines: readonly string[],
  index: number,
  pattern: RegExp,
  allowNextLine: boolean,
): { value: string; consumedNext: boolean } | null {
  const folded = foldedLines[index] ?? '';
  const raw = rawLines[index] ?? '';
  const m = pattern.exec(folded);
  if (!m) return null;

  // Find corresponding slice in raw line using prefix length from folded match.
  // Because Vietnamese diacritics normalize with same/longer NFD chars, re-run ASCII-insensitive prefix regex on raw when possible, or split on ':' if present.
  const colonIdx = raw.indexOf(':');
  let afterRaw = '';
  if (colonIdx !== -1 && colonIdx <= m[0].length + 12) {
    afterRaw = stripLeadingValueSeparator(raw.slice(colonIdx + 1));
  } else {
    const rawTrimmed = raw.slice(Math.min(raw.length, m[0].length));
    afterRaw = stripLeadingValueSeparator(rawTrimmed);
  }
  if (afterRaw) {
    return { value: afterRaw, consumedNext: false };
  }
  if (allowNextLine && index + 1 < rawLines.length) {
    const nextFolded = foldedLines[index + 1] ?? '';
    const nextRaw = normalizeWhitespace(rawLines[index + 1] ?? '');
    if (nextRaw && !isNextFieldLabel(nextFolded)) {
      return { value: nextRaw, consumedNext: true };
    }
  }
  return null;
}

function splitInlineFieldLabels(text: string): string {
  // Reconstruct line breaks when OCR or PDF extractors join distinct Y-positioned labels with spaces.
  // Preserve bilingual '/' labels (e.g. "Họ và tên / Full name:") by keeping a single space after '/'.
  const INLINE_LABEL_RE =
    /(\S)\s+((?:(?:M[ãa]|S[ốo])\s*(?:BHXH|CCCD|CMND|[đd][ịi]nh\s*danh|s[ổo]\s*BHXH)|H[ọo]\s*(?:v[àa]\s*)?t[êe]n|Full\s*name|Ng[àa]y\s*(?:th[áa]ng\s*n[ăa]m\s*)?sinh|Date\s*of\s*birth|N[ơo]i\s*th[ưườ][ờo]ng\s*tr[úu]|Place\s*of\s*residence|[ĐD][ịi]a\s*ch[ỉi]|C[óo]\s*gi[áa]\s*tr[ịi]\s*[đd][ếe]n|Qu[ốo]c\s*t[ịi]ch|Gi[ớo]i\s*t[íi]nh|Qu[êe]\s*qu[áa]n)\b(?:\s*\/\s*[A-Za-zÀ-ỹ\s.]{1,40})?\s*:)/giu;
  return text.replace(INLINE_LABEL_RE, (_m, prev: string, label: string) =>
    prev === '/' ? `${prev} ${label}` : `${prev}\n${label}`,
  );
}

export function extractVietnameseIdDocumentFields(rawText: string): ExtractedVietnameseIdFields {
  const cleaned = splitInlineFieldLabels(cleanControlChars(rawText).normalize('NFC').slice(0, 64 * 1024));
  const rawLines = cleaned
    .split(/\r?\n/)
    .map((line) => normalizeWhitespace(line).slice(0, MAX_LINE_LEN))
    .filter(Boolean)
    .slice(0, MAX_LINES);

  for (const line of rawLines) {
    if (line.includes('|')) {
      const qrParsed = tryParseCccdQrLine(line);
      if (qrParsed) return qrParsed;
    }
  }

  const foldedLines = rawLines.map(foldDiacritics);
  const fullFolded = foldedLines.join('\n');

  const hasBhxhMarker = /\b(?:bao\s*hiem\s*xa\s*hoi|bhxh|social\s*insurance)\b/.test(fullFolded);
  const hasCccdMarker = /\b(?:can\s*cuoc\s*cong\s*dan|the\s*can\s*cuoc|citizen\s*identity|cccd|dinh\s*danh\s*ca\s*nhan|cmnd)\b/.test(
    fullFolded,
  );

  let displayName: string | null = null;
  let idNumber: string | null = null;
  let birthDate: string | null = null;
  let address: string | null = null;
  let socialInsuranceNo: string | null = null;

  for (let i = 0; i < rawLines.length; i += 1) {
    const folded = foldedLines[i] ?? '';

    if (!displayName) {
      const matched = matchLabeledValue(
        rawLines,
        foldedLines,
        i,
        /^(?:ho\s*(?:va\s*)?ten|ho\s*ten|full\s*name)(?:\s*\/\s*full\s*name)?\b/,
        true,
      );
      if (matched) {
        const candidate = matched.value.slice(0, 200);
        if (candidate.length >= 2 && !/\d/.test(candidate)) {
          displayName = candidate;
        }
      }
    }

    if (!socialInsuranceNo) {
      const bhxhMatch = matchLabeledValue(
        rawLines,
        foldedLines,
        i,
        /^(?:ma\s*so\s*bhxh|so\s*so\s*bhxh|so\s*bhxh|bhxh|social\s*insurance(?:\s*no\.?|\s*number)?)\b/,
        true,
      );
      if (bhxhMatch) {
        const digits = bhxhMatch.value.replace(/\D/g, '');
        if (/^\d{10}$/.test(digits)) {
          socialInsuranceNo = digits;
        } else {
          const run10 = /\b(\d{10})\b/.exec(bhxhMatch.value);
          if (run10?.[1]) socialInsuranceNo = run10[1];
        }
      }
    }

    if (!idNumber) {
      const idMatch = matchLabeledValue(
        rawLines,
        foldedLines,
        i,
        /^(?:so\s*cccd|so\s*cmnd|so\s*dinh\s*danh(?:\s*ca\s*nhan)?|citizen\s*id|so\s*\/\s*no\.?|no\.?|so)\b/,
        true,
      );
      if (idMatch && !/\bbhxh\b/.test(folded)) {
        const digits = idMatch.value.replace(/[\s.-]/g, '');
        const m12 = /(?:^|\D)(\d{12})(?:\D|$)/.exec(digits);
        const m9 = /(?:^|\D)(\d{9})(?:\D|$)/.exec(digits);
        if (m12?.[1]) idNumber = m12[1];
        else if (m9?.[1]) idNumber = m9[1];
      }
    }

    if (!birthDate) {
      const dobMatch = matchLabeledValue(
        rawLines,
        foldedLines,
        i,
        /^(?:ngay\s*(?:thang\s*nam\s*)?sinh(?:\s*\/\s*date\s*of\s*birth)?|date\s*of\s*birth|sinh\s*ngay|dob)\b/,
        true,
      );
      if (dobMatch) {
        const dateToken = /\b(\d{1,2}[-/.]\d{1,2}[-/.]\d{4}|\d{4}[-/]\d{1,2}[-/]\d{1,2})\b/.exec(dobMatch.value);
        if (dateToken?.[1]) {
          birthDate = parseVnDateToIso(dateToken[1]);
        }
      }
    }

    if (!address) {
      const addrMatch = matchLabeledValue(
        rawLines,
        foldedLines,
        i,
        /^(?:noi\s*thuong\s*tru(?:\s*\/\s*place\s*of\s*residence)?|thuong\s*tru|place\s*of\s*residence|dia\s*chi(?:\s*thuong\s*tru|\s*lien\s*he)?|address)\b/,
        true,
      );
      if (addrMatch) {
        let combined = addrMatch.value;
        const contIdx = addrMatch.consumedNext ? i + 2 : i + 1;
        if (contIdx < rawLines.length) {
          const contFolded = foldedLines[contIdx] ?? '';
          const contRaw = rawLines[contIdx] ?? '';
          if (contRaw && !isNextFieldLabel(contFolded) && !/^\d{9,12}$/.test(contRaw)) {
            combined = `${combined}, ${contRaw}`;
          }
        }
        address = normalizeWhitespace(combined).slice(0, 300);
      }
    }
  }

  // Standalone 12-digit CCCD fallback across lines if label wasn't adjacent
  if (!idNumber) {
    for (const line of rawLines) {
      const m = /(?<![\d.])(\d{12})(?!\d)/.exec(line);
      if (m?.[1]) {
        idNumber = m[1];
        break;
      }
    }
  }

  // Standalone 10-digit BHXH fallback when document explicitly indicates BHXH
  if (!socialInsuranceNo && hasBhxhMarker) {
    for (const line of rawLines) {
      const m = /(?<![\d.])(\d{10})(?!\d)/.exec(line);
      if (m?.[1] && m[1] !== idNumber) {
        socialInsuranceNo = m[1];
        break;
      }
    }
  }

  let documentKind: HrIdDocumentKind = 'unknown';
  if (hasBhxhMarker && (socialInsuranceNo !== null || !hasCccdMarker)) {
    documentKind = 'bhxh';
  } else if (hasCccdMarker || idNumber !== null) {
    documentKind = 'cccd';
  } else if (socialInsuranceNo !== null) {
    documentKind = 'bhxh';
  }

  return {
    documentKind,
    displayName,
    idNumber,
    birthDate,
    address,
    socialInsuranceNo,
  };
}
