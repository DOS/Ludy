// SPDX-License-Identifier: AGPL-3.0-only
// Request-scoped, in-memory-only deterministic PII Privacy Shield (Wave 67a, #7913).
// Pseudonymizes Vietnamese SME personal/counterparty data (party names, tax codes/MST,
// bank account numbers, mobile + 02x landline phones, emails) before any LLM call and
// restores exact placeholders safely on output (including across SSE chunk boundaries).
// Zero persistence, zero logging of raw PII or mapping tables.

export type PiiEntityCategory = 'PARTY' | 'TAX' | 'PHONE' | 'EMAIL' | 'BANK';

export interface KnownPiiEntities {
  readonly parties?: readonly (string | null | undefined)[];
  readonly taxCodes?: readonly (string | null | undefined)[];
  readonly bankAccounts?: readonly (string | null | undefined)[];
  readonly emails?: readonly (string | null | undefined)[];
  readonly phones?: readonly (string | null | undefined)[];
}

export interface PiiShieldStats {
  readonly total: number;
  readonly parties: number;
  readonly taxCodes: number;
  readonly bankAccounts: number;
  readonly emails: number;
  readonly phones: number;
}

export interface StreamUnmasker {
  push(chunk: string): string;
  end(): string;
}

export interface PiiShield {
  registerKnownEntities(entities: KnownPiiEntities): void;
  maskText(input: string): string;
  maskValue<T>(value: T): T;
  unmaskText(output: string): string;
  createStreamUnmasker(): StreamUnmasker;
  stats(): PiiShieldStats;
}

interface KnownEntry {
  readonly category: PiiEntityCategory;
  readonly literal: string;
  readonly token: string;
  readonly regex: RegExp;
  readonly startsWord: boolean;
  readonly endsWord: boolean;
}

const PLACEHOLDER_EXACT_RE = /^\[(?:PARTY|TAX|PHONE|EMAIL|BANK)_\d+\]$/;
const PLACEHOLDER_GLOBAL_RE = /\[(?:PARTY|TAX|PHONE|EMAIL|BANK)_\d+\]/g;
const PLACEHOLDER_SPLIT_RE = /(\[(?:PARTY|TAX|PHONE|EMAIL|BANK)_\d+\])/;
const PLACEHOLDER_PREFIX_RE = /^\[(?:P(?:A(?:R(?:T(?:Y(?:_(?:\d*)?)?)?)?)?)?|T(?:A(?:X(?:_(?:\d*)?)?)?)?|P(?:H(?:O(?:N(?:E(?:_(?:\d*)?)?)?)?)?)?|E(?:M(?:A(?:I(?:L(?:_(?:\d*)?)?)?)?)?)?|B(?:A(?:N(?:K(?:_(?:\d*)?)?)?)?)?)?$/;
const MAX_PLACEHOLDER_PREFIX_LEN = 24;

const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const PLAIN_AMOUNT_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;

const EMAIL_RE =
  /(?<![\p{L}\p{N}_.%+-])[\p{L}\p{N}_%+-]+(?:\.[\p{L}\p{N}_%+-]+)*@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+(?![\p{L}\p{N}-])/giu;

const CONTEXT_BANK_RE =
  /(?<![\p{L}\p{N}])((?:STK|số\s+tài\s+khoản|so\s+tai\s+khoan|tài\s+khoản\s+ngân\s+hàng|tai\s+khoan\s+ngan\s+hang|TKNH|bank\s+account(?:\s+(?:no\.?|number))?|account\s+(?:no\.?|number)|acct\.?|IBAN)\s*(?:[:#.-]\s*|\s+))(\d(?:[ -]?\d){7,19})(?![\p{L}\p{N}-])/giu;

const CONTEXT_TAX_RE =
  /(?<![\p{L}\p{N}])((?:MST|mã\s+số\s+thuế|ma\s+so\s+thue|tax\s+code|taxCode|tax_code|TIN)\s*(?:[:#.-]\s*|\s+))(\d{10}(?:-\d{3})?)(?![\p{L}\p{N}-])/giu;

const BRANCH_TAX_RE = /(?<![\p{L}\p{N}-])\d{10}-\d{3}(?![\p{L}\p{N}-])/gu;

const VN_MOBILE_RE =
  /(?<![\p{L}\p{N}.+-])(?:\(\+84\)|\+84|84|0)[ .-]?(?:3\d|5\d|7\d|8\d|9\d)(?:[ .-]?\d){7}(?![\p{L}\p{N}-]|\.\d)/gu;

const VN_LANDLINE_RE =
  /(?<![\p{L}\p{N}.+-])(?:\(\+84\)[ .-]?2|\+84[ .-]?2|84[ .-]?2|\(02\d{1,2}\)[ .-]?|02)(?:[ .-]?\d){7,10}(?![\p{L}\p{N}-]|\.\d)/gu;

const STANDALONE_LEADING_ZERO_TAX_RE = /(?<![\p{L}\p{N}.-])0\d{9}(?![\p{L}\p{N}-]|\.\d)/gu;

const PARTY_FIELD_KEYS = new Set([
  'partyName',
  'party_name',
  'customerName',
  'customer_name',
  'supplierName',
  'supplier_name',
  'vendorName',
  'vendor_name',
  'counterpartyName',
  'counterparty_name',
  'reviewedByName',
  'reviewed_by_name',
]);

const PARTY_CONTAINER_KEYS = new Set(['parties', 'customers', 'suppliers', 'vendors', 'paused']);

const TAX_FIELD_KEYS = new Set(['taxCode', 'tax_code', 'partyTaxCode', 'party_tax_code', 'mst']);
const BANK_FIELD_KEYS = new Set(['bankAccount', 'bank_account', 'accountNumber', 'account_number', 'stk', 'iban']);
const EMAIL_FIELD_KEYS = new Set(['email', 'partyEmail', 'customerEmail', 'supplierEmail']);
const PHONE_FIELD_KEYS = new Set(['phone', 'phoneNumber', 'phone_number', 'mobile', 'telephone', 'tel']);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function digitsOnly(value: string): string {
  return value.replace(/\D/g, '');
}

function canonicalKey(category: PiiEntityCategory, raw: string): string {
  const nfkc = raw.normalize('NFKC').trim();
  if (nfkc === '') return '';
  if (category === 'PARTY') return nfkc.replace(/\s+/g, ' ').toLowerCase();
  if (category === 'EMAIL') return nfkc.toLowerCase();
  if (category === 'TAX' || category === 'BANK') return nfkc.replace(/[\s.-]+/g, '');
  const digits = digitsOnly(nfkc);
  if (digits.startsWith('84') && (digits.length === 11 || digits.length === 12)) {
    return `0${digits.slice(2)}`;
  }
  return digits;
}

function isValidVnMobile(raw: string): boolean {
  const digits = digitsOnly(raw);
  if (digits.startsWith('0')) {
    return digits.length === 10 && /^0[35789]/.test(digits);
  }
  if (digits.startsWith('84')) {
    return digits.length === 11 && /^84[35789]/.test(digits);
  }
  return false;
}

function isValidVnLandline(raw: string): boolean {
  const digits = digitsOnly(raw);
  if (digits.startsWith('02')) {
    return digits.length === 11;
  }
  if (digits.startsWith('842')) {
    return digits.length === 12;
  }
  return false;
}

function replaceOutsidePlaceholders(text: string, transform: (segment: string) => string): string {
  if (!text.includes('[')) return transform(text);
  const parts = text.split(PLACEHOLDER_SPLIT_RE);
  for (let i = 0; i < parts.length; i += 2) {
    const seg = parts[i];
    if (seg !== undefined && seg !== '') {
      parts[i] = transform(seg);
    }
  }
  return parts.join('');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function isPartyRecord(obj: Record<string, unknown>, parentKey: string | undefined): boolean {
  if (parentKey !== undefined && PARTY_CONTAINER_KEYS.has(parentKey)) return true;
  return (
    typeof obj['partyId'] === 'string' ||
    typeof obj['party_id'] === 'string' ||
    typeof obj['customerId'] === 'string' ||
    typeof obj['supplierId'] === 'string'
  );
}

/**
 * Creates a request-scoped, in-memory-only bijective PII Privacy Shield.
 * Discard immediately after the request finishes; never log or persist shield state.
 */
export function createPiiShield(initial?: KnownPiiEntities): PiiShield {
  const forward = new Map<string, string>();
  const reverse = new Map<string, string>();
  const counters: Record<PiiEntityCategory, number> = {
    PARTY: 0,
    TAX: 0,
    PHONE: 0,
    EMAIL: 0,
    BANK: 0,
  };
  const knownByKey = new Map<string, KnownEntry>();
  let sortedKnown: KnownEntry[] = [];
  let knownDirty = false;

  function intern(category: PiiEntityCategory, raw: string): string {
    const trimmed = raw.trim();
    if (trimmed === '' || PLACEHOLDER_EXACT_RE.test(trimmed)) return raw;
    const key = canonicalKey(category, trimmed);
    if (key === '') return raw;
    const mapKey = `${category}:${key}`;
    const existing = forward.get(mapKey);
    if (existing !== undefined) return existing;
    counters[category] += 1;
    const token = `[${category}_${counters[category]}]`;
    forward.set(mapKey, token);
    reverse.set(token, trimmed);
    return token;
  }

  function registerOne(category: PiiEntityCategory, raw: string | null | undefined): string | null {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.normalize('NFC').trim();
    if (trimmed === '' || PLACEHOLDER_EXACT_RE.test(trimmed)) return null;
    const token = intern(category, trimmed);
    const literalKey = `${category}:${trimmed.toLowerCase()}`;
    if (!knownByKey.has(literalKey)) {
      const chars = Array.from(trimmed);
      const first = chars[0] ?? '';
      const last = chars[chars.length - 1] ?? '';
      knownByKey.set(literalKey, {
        category,
        literal: trimmed,
        token,
        regex: new RegExp(escapeRegExp(trimmed), 'giu'),
        startsWord: WORD_CHAR_RE.test(first),
        endsWord: WORD_CHAR_RE.test(last),
      });
      knownDirty = true;
    }
    return token;
  }

  function getSortedKnown(): readonly KnownEntry[] {
    if (knownDirty) {
      sortedKnown = Array.from(knownByKey.values()).sort((a, b) => b.literal.length - a.literal.length);
      knownDirty = false;
    }
    return sortedKnown;
  }

  function registerKnownEntities(entities: KnownPiiEntities): void {
    for (const v of entities.parties ?? []) registerOne('PARTY', v);
    for (const v of entities.taxCodes ?? []) registerOne('TAX', v);
    for (const v of entities.bankAccounts ?? []) registerOne('BANK', v);
    for (const v of entities.emails ?? []) registerOne('EMAIL', v);
    for (const v of entities.phones ?? []) registerOne('PHONE', v);
  }

  function applyKnownEntities(text: string): string {
    const entries = getSortedKnown();
    if (entries.length === 0) return text;
    let out = text;
    for (const entry of entries) {
      out = replaceOutsidePlaceholders(out, (segment) =>
        segment.replace(entry.regex, (match, offset: number, full: string) => {
          if (entry.startsWord && offset > 0) {
            const prev = full[offset - 1] ?? '';
            if (WORD_CHAR_RE.test(prev)) return match;
          }
          if (entry.endsWord && offset + match.length < full.length) {
            const next = full[offset + match.length] ?? '';
            if (WORD_CHAR_RE.test(next)) return match;
          }
          return entry.token;
        }),
      );
    }
    return out;
  }

  function maskText(input: string): string {
    if (input === '') return '';
    let out = input.normalize('NFC');

    // 1. Registered known entities first (longest-first so substrings never collide).
    out = applyKnownEntities(out);

    // 2. Email addresses.
    out = replaceOutsidePlaceholders(out, (seg) => seg.replace(EMAIL_RE, (m) => intern('EMAIL', m)));

    // 3. Contextualized bank account numbers (8-20 digits).
    out = replaceOutsidePlaceholders(out, (seg) =>
      seg.replace(CONTEXT_BANK_RE, (full, prefix: string, rawAccount: string) => {
        if (ISO_DATE_RE.test(rawAccount)) return full;
        const digits = digitsOnly(rawAccount);
        if (digits.length < 8 || digits.length > 20) return full;
        return `${prefix}${intern('BANK', rawAccount)}`;
      }),
    );

    // 4. Contextualized MST / tax codes (10 or 13 digits) before phone matching so HCMC 03... MSTs stay TAX.
    out = replaceOutsidePlaceholders(out, (seg) =>
      seg.replace(CONTEXT_TAX_RE, (_full, prefix: string, rawTax: string) => `${prefix}${intern('TAX', rawTax)}`),
    );

    // 5. 13-digit branch MST (NNNNNNNNNN-NNN).
    out = replaceOutsidePlaceholders(out, (seg) => seg.replace(BRANCH_TAX_RE, (m) => intern('TAX', m)));

    // 6. Vietnamese mobile (03x/05x/07x/08x/09x, +84...) and landline (02x, +84 2...) phone numbers.
    out = replaceOutsidePlaceholders(out, (seg) =>
      seg.replace(VN_MOBILE_RE, (m) => (isValidVnMobile(m) ? intern('PHONE', m) : m)),
    );
    out = replaceOutsidePlaceholders(out, (seg) =>
      seg.replace(VN_LANDLINE_RE, (m) => (isValidVnLandline(m) ? intern('PHONE', m) : m)),
    );

    // 7. Standalone 10-digit tax codes starting with 0 (after phones are already masked).
    out = replaceOutsidePlaceholders(out, (seg) =>
      seg.replace(STANDALONE_LEADING_ZERO_TAX_RE, (m) => intern('TAX', m)),
    );

    return out;
  }

  function maskStringField(value: string): string {
    if (value === '') return value;
    if (UUID_RE.test(value) || ISO_DATE_RE.test(value) || PLAIN_AMOUNT_RE.test(value)) {
      return value;
    }
    return maskText(value);
  }

  function maskNode(value: unknown, parentKey: string | undefined, seen: WeakMap<object, unknown>): unknown {
    if (typeof value === 'string') return maskStringField(value);
    if (value === null || typeof value !== 'object') return value;
    if (value instanceof Date) return value;
    if (seen.has(value)) return seen.get(value);

    if (Array.isArray(value)) {
      const out: unknown[] = [];
      seen.set(value, out);
      for (const item of value) {
        out.push(maskNode(item, parentKey, seen));
      }
      return out;
    }
    if (!isPlainObject(value)) return value;

    const partyObj = isPartyRecord(value, parentKey);
    const out: Record<string, unknown> = {};
    seen.set(value, out);
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === 'string' && v.trim() !== '') {
        if (PARTY_FIELD_KEYS.has(k) || (k === 'name' && partyObj)) {
          out[k] = registerOne('PARTY', v) ?? v;
          continue;
        }
        if (TAX_FIELD_KEYS.has(k)) {
          out[k] = registerOne('TAX', v) ?? v;
          continue;
        }
        if (BANK_FIELD_KEYS.has(k)) {
          out[k] = registerOne('BANK', v) ?? v;
          continue;
        }
        if (EMAIL_FIELD_KEYS.has(k)) {
          out[k] = registerOne('EMAIL', v) ?? v;
          continue;
        }
        if (PHONE_FIELD_KEYS.has(k)) {
          out[k] = registerOne('PHONE', v) ?? v;
          continue;
        }
      }
      out[k] = maskNode(v, k, seen);
    }
    return out;
  }

  function maskValue<T>(value: T): T {
    return maskNode(value, undefined, new WeakMap<object, unknown>()) as T;
  }

  function unmaskText(output: string): string {
    if (output === '' || !output.includes('[')) return output;
    return output.replace(PLACEHOLDER_GLOBAL_RE, (token) => reverse.get(token) ?? token);
  }

  function createStreamUnmasker(): StreamUnmasker {
    let pending = '';

    return {
      push(chunk: string): string {
        if (chunk === '') return '';
        const raw = pending + chunk;
        pending = '';

        const lastOpen = raw.lastIndexOf('[');
        if (lastOpen !== -1) {
          const tail = raw.slice(lastOpen);
          if (tail.length <= MAX_PLACEHOLDER_PREFIX_LEN && PLACEHOLDER_PREFIX_RE.test(tail)) {
            pending = tail;
            return unmaskText(raw.slice(0, lastOpen));
          }
        }
        return unmaskText(raw);
      },

      end(): string {
        if (pending === '') return '';
        const flushed = unmaskText(pending);
        pending = '';
        return flushed;
      },
    };
  }

  function stats(): PiiShieldStats {
    return {
      total: reverse.size,
      parties: counters.PARTY,
      taxCodes: counters.TAX,
      bankAccounts: counters.BANK,
      emails: counters.EMAIL,
      phones: counters.PHONE,
    };
  }

  if (initial !== undefined) {
    registerKnownEntities(initial);
  }

  return Object.freeze({
    registerKnownEntities,
    maskText,
    maskValue,
    unmaskText,
    createStreamUnmasker,
    stats,
  });
}
