// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic figure grounding and stock-availability promise check for AI-drafted customer replies (#6821, AGENTS.md):
//   - Every numeric price/stock figure in an AI-drafted reply citing items must match a verified `onHand` (for stock) or
//     `lastSoldPrice` + `currency` (for price) returned by Ludy's authoritative records (`finance.stock_item.list` +
//     `crm.items.last_sold_prices`), compared using `Decimal` (never JS float arithmetic), bound per mentioned item when
//     multiple items are cited.
//   - Any affirmative unconditional stock-availability promise ("đảm bảo còn hàng", "chắc chắn còn", "guaranteed in stock",
//     etc.) is flagged while preserving negated disclaimers ("không đảm bảo còn hàng", "cannot guarantee availability"),
//     because `onHand` is provisional current stock (`on_hand_now`), never a reservation or guarantee.
//   - Used both on the Inbox reply approval card (`engage-view.ts`) to show a visible red flag and disable one-click approval,
//     and at approval execution time (`engage-proposals.ts`) so direct API or bulk-approve calls cannot bypass the gate.
//   - Pure TypeScript, ReDoS-safe, zero AI calls, zero cross-module SQL; manual human replies (AI off) never enter this gate.
import { plainLine } from '@ludy/kernel-contract';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';

export interface VerifiedReplyItemSource {
  id: string;
  sku: string;
  name: string;
  unit: string;
  onHand: string;
  lastSoldPrice: string | null;
  currency: string | null;
}

export interface ReplyItemFigureCheckResult {
  status: 'verified' | 'mismatch';
  matched: string[];
  unmatched: string[];
  checkedCount: number;
  stockPromise: string | null;
}

export interface ReplyItemGroundingOutcome {
  checkStatus: 'not_applicable' | 'verified' | 'mismatch' | 'missing_source';
  matchedCount: number;
  unmatched: string[];
  stockPromise: string | null;
  blocked: boolean;
}

const MAX_ACTIVE_ITEMS_FALLBACK = 1000;
const MAX_UNMATCHED_REPORTED = 10;

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const URL_RE = /https?:\/\/[^\s<>()]+/gi;
const ISO_DATE_RE = /(?<![\p{L}\p{N}_-])\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?(?![\p{L}\p{N}_])/giu;
const FULL_DMY_DATE_RE = /(?<![\p{L}\p{N}_-])\d{1,2}[/-]\d{1,2}[/-]\d{2,4}(?![\p{L}\p{N}_])/giu;
const SHORT_DATE_WITH_CUE_RE = /(?<![\p{L}\p{N}_-])(?:ngày|ngay|từ|tu|đến|den|day|date)\s+\d{1,2}[/-]\d{1,2}(?![\p{L}\p{N}_]|[.,]\d)/giu;
const CLOCK_TIME_RE = /(?<![\p{L}\p{N}_-])(?:[01]?\d|2[0-3]):[0-5]\d(?:\s*(?:am|pm|giờ|gio|h))?(?![\p{L}\p{N}_])/giu;
const VN_PHONE_RE = /(?<![\p{L}\p{N}_])(?:\+84|84|0)(?:[35789])(?:[.\s-]?\d){8}(?![\p{L}\p{N}_])/gu;
const REF_CODE_RE = /(?<![\p{L}\p{N}_])(?:#\d{2,10}|(?:BG|DH|SO|HD|INV|QT|SKU|PO)[-/]\d[\dA-Za-z-]{1,24})(?![\p{L}\p{N}_])/giu;

// Affirmative unconditional stock-availability / quantity-guarantee phrases (Vietnamese diacritic-folded + English).
const STOCK_PROMISE_PATTERNS: readonly RegExp[] = [
  /\b(?:dam\s+bao|cam\s+ket|chac\s+chan|bao\s+dam|khang\s+dinh)\s+(?:van\s+|se\s+|luon\s+)?(?:con|co|du)\s+(?:hang|san|so\s+luong)\b/gi,
  /\bchac\s+chan\s+(?:van\s+)?con\b/gi,
  /\bluon\s+(?:con|co\s+san)\s+(?:hang|so\s+luong)\b/gi,
  /\bbao\s+con\s+hang\b/gi,
  /\b100%\s*(?:con|co\s+san)\s+hang\b/gi,
  /\bgiu\s+hang\s+(?:chac\s+chan|dam\s+bao|cam\s+ket)\b/gi,
  /\b(?:guaranteed|definitely|certainly|always|100%)\s+(?:to\s+be\s+)?in\s+stock\b/gi,
  /\b(?:guarantee|promise|assure)\s+(?:that\s+)?(?:it\s+is\s+|we\s+have\s+)?(?:in\s+stock|stock|availability)\b/gi,
  /\b(?:stock|availability)\s+guaranteed\b/gi,
];

// Negation that directly governs the stock-promise verb right before the match (so honest disclaimers pass,
// while unrelated earlier negations like "Anh không cần lo, đảm bảo còn hàng" are still flagged).
const NEGATION_BEFORE_PROMISE_RE =
  /(?:^|[\s,;.\n!?])(?:khong|chua|chang|ko|not|cannot|can't|won't|never|do\s+not|don't|unable\s+to)(?:\s+(?:the|dam|phai|the\s+nao))?\s*$/i;

// Explicit stock/quantity or item-price cues used for defense-in-depth when `citedItemIds` is omitted.
const STOCK_CUE_RE =
  /(?:\b(?:ton\s+kho|con\s+hang|het\s+hang|san\s+hang|in\s+stock|on\s+hand|out\s+of\s+stock)\b|\bcon\s+\d+(?:[.,]\d+)?\s*(?:cai|chiec|hop|thung|bo|tui|chai|lon|goi|cuon|kg|g|lit|l|met|m|san\s+pham|sp|don\s+vi|pcs|units?|items?)\b)/i;

// Item unit-price cue (excludes shipping fees, deposits, and order/quote totals handled by separate flows).
const ITEM_PRICE_CUE_RE =
  /(?:\b(?:gia\s+ban|don\s+gia|gia\s+san\s+pham|gia\s+hien\s+tai|gia\s+niem\s+yet|unit\s+price|selling\s+price)\b|\bgia\s*(?:la|khoang|tam|:)?\s*\d)/i;

const NON_ITEM_MONEY_CONTEXT_RE =
  /(?:\b(?:phi\s+ship|phi\s+giao|phi\s+van\s+chuyen|tien\s+ship|ship|shipping|delivery\s+fee|dat\s+coc|tien\s+coc|coc|deposit|tong\s+don|tong\s+cong|tong\s+tien|tong\s+bao\s+gia|tong\s+thanh\s+toan|bao\s+gia|hoa\s+don|order\s+total|quote\s+total|invoice\s+total|subtotal|total)\b)\s*(?:la|khoang|tam|:)?\s*$/i;

const MULTIPLIER_SCALE: Readonly<Record<string, string>> = {
  k: '1000',
  nghin: '1000',
  'nghìn': '1000',
  ngan: '1000',
  'ngàn': '1000',
  m: '1000000',
  tr: '1000000',
  trieu: '1000000',
  'triệu': '1000000',
  b: '1000000000',
  ty: '1000000000',
  'tỷ': '1000000000',
};

const VND_CURRENCY_SUFFIXES = new Set(['đ', 'd', 'đồng', 'dong', 'vnđ', 'vnd']);
const VND_ONLY_MULTIPLIERS = new Set(['nghìn', 'nghin', 'ngàn', 'ngan', 'tr', 'triệu', 'trieu', 'tỷ', 'ty']);
const DURATION_UNITS = new Set(['ngày', 'ngay', 'giờ', 'gio', 'phút', 'phut', 'tuần', 'tuan', 'tháng', 'thang', 'năm', 'nam', 'day', 'days', 'hour', 'hours', 'min', 'mins', 'minute', 'minutes', 'week', 'weeks', 'month', 'months', 'year', 'years']);
const QUANTITY_UNITS = new Set([
  'cái', 'cai', 'chiếc', 'chiec', 'hộp', 'hop', 'thùng', 'thung', 'bộ', 'bo', 'túi', 'tui',
  'chai', 'lon', 'gói', 'goi', 'cuộn', 'cuon', 'kg', 'g', 'gr', 'gram', 'lít', 'lit', 'l',
  'ml', 'mét', 'met', 'm', 'sp', 'pcs', 'pc', 'unit', 'units', 'item', 'items', 'bag', 'bags', 'box', 'boxes',
]);

const PRICE_CONTEXT_BEFORE_RE = /(?:giá(?:\s+bán|\s+hiện\s+tại|\s+gần\s+nhất|\s+niêm\s+yết)?|gia(?:\s+ban|\s+hien\s+tai|\s+gan\s+nhat)?|đơn\s+giá|don\s+gia|price|unit\s+price)\s*(?:là|la|khoảng|khoang|tầm|tam|:)?\s*$/iu;
const STOCK_CONTEXT_BEFORE_RE = /(?:hiện\s+còn|hien\s+con|đang\s+còn|dang\s+con|còn\s+lại|con\s+lai|còn|con|tồn\s+kho|ton\s+kho|tồn|ton|sẵn|san|in\s+stock|on\s+hand|kho\s+còn|kho\s+con)\s*(?:khoảng|khoang|tầm|tam|:)?\s*$/iu;

const CURRENCY_PREFIX = '(?:vnđ|vnd|usd|eur|\\$)';
const NUMBER_CORE = '(?:-?\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|-?\\d{1,3}(?:\\.\\d{3})+(?:,\\d+)?|-?\\d+(?:[.,]\\d+)?)';
const COMPOUND_MULTIPLIER = '(?:triệu|trieu|nghìn|ngàn|nghin|ngan|tỷ|ty|tr|k)';
const SPACED_MONEY_UNIT = '(?:triệu|trieu|nghìn|ngàn|nghin|ngan|tỷ|ty|tr|k|đồng|dong|vnđ|vnd|usd|eur)';

// Captures compound Vietnamese shorthand (`1tr5`, `2k5`, `1tỷ2`), standard numbers with optional currency prefix,
// spaced money unit, or ANY attached letter/symbol suffix (`50kg`, `50túi`, `199.000đồng`, `250k`, `50xyz`).
// Linear-time (no nested quantifiers, safe against ReDoS).
const FIGURE_SCAN_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:(?<compLead>\\d+)(?<compMul>${COMPOUND_MULTIPLIER})(?<compFrac>\\d{1,3})(?<compCur>đồng|dong|vnđ|vnd|đ|d)?(?![\\p{L}\\p{N}_])|(?:(?<prefix>${CURRENCY_PREFIX})\\s*)?(?<num>${NUMBER_CORE})(?:\\s+(?<spaced>${SPACED_MONEY_UNIT})(?![\\p{L}\\p{N}_])|(?<attached>[\\p{L}$%]+))?)`,
  'giu',
);

const NEXT_WORD_RE = /^\s+([\p{L}]+)/u;

function foldDiacritics(input: string): string {
  // Strip invisible Unicode format chars (`\p{Cf}`, e.g. ZWSP/bidi controls) so hidden marks cannot split words,
  // normalize line breaks to `\n` (preserving them as word/clause separators), and turn other control chars into spaces.
  return input
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/[\p{Cc}]/gu, (ch) => (ch === '\n' ? '\n' : ' '))
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '');
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function canonicalNumber(raw: string): string | null {
  try {
    const d = new Decimal(raw);
    if (!d.isFinite()) return null;
    if (d.isZero()) return '0';
    return d.toFixed().replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
  } catch {
    return null;
  }
}

function tokenCandidates(raw: string, dropAmbiguousDotDecimal: boolean): string[] {
  const trimmed = raw.trim();
  const out = new Set<string>();
  const push = (s: string) => {
    const c = canonicalNumber(s);
    if (c !== null) out.add(c);
  };
  if (/^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(trimmed)) {
    push(trimmed.replaceAll(',', ''));
    if (!trimmed.includes('.') && !dropAmbiguousDotDecimal && /^-?\d{1,3},\d{3}$/.test(trimmed)) {
      push(trimmed.replace(',', '.'));
    }
    return [...out];
  }
  if (/^-?\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(trimmed)) {
    // Vietnamese thousands grouping (e.g. `12.500`, `250.000`, `1.250.000`): never interpret dot-plus-3-digits
    // as a 1000x smaller decimal (so `12.500 túi` can never pass against `onHand = "12.5"`).
    const stripped = trimmed.replaceAll('.', '').replace(',', '.');
    push(stripped);
    return [...out];
  }
  if (/^-?\d+,\d+$/.test(trimmed)) {
    push(trimmed.replace(',', '.'));
    return [...out];
  }
  push(trimmed);
  return [...out];
}

function currencyOfTag(tag: string | undefined): 'VND' | 'USD' | 'EUR' | null {
  if (!tag) return null;
  const lower = tag.trim().toLowerCase();
  if (lower === 'usd' || lower === '$') return 'USD';
  if (lower === 'eur') return 'EUR';
  if (VND_CURRENCY_SUFFIXES.has(lower) || VND_ONLY_MULTIPLIERS.has(lower)) return 'VND';
  return null;
}

/**
 * Deterministically detects affirmative unconditional stock-availability or quantity-guarantee promises in a draft reply.
 * Excludes negated disclaimers ("không đảm bảo còn hàng", "cannot guarantee availability") so honest caveats pass.
 */
export function detectStockAvailabilityPromise(body: string): string | null {
  const folded = foldDiacritics(body);
  for (const baseRe of STOCK_PROMISE_PATTERNS) {
    const re = new RegExp(baseRe.source, baseRe.flags);
    let m: RegExpExecArray | null;
    while ((m = re.exec(folded)) !== null) {
      const idx = m.index;
      const before = folded.slice(Math.max(0, idx - 48), idx);
      const clauseBefore = before.split(/[,;.\n!?]/).at(-1) ?? '';
      if (NEGATION_BEFORE_PROMISE_RE.test(clauseBefore)) {
        continue;
      }
      return m[0].trim().slice(0, 100);
    }
  }
  return null;
}

/** True when `body` contains explicit stock-availability, quantity-in-stock, or item unit-price phrasing. */
export function hasStockQuantityOrPriceCue(body: string): boolean {
  const folded = foldDiacritics(body);
  if (STOCK_CUE_RE.test(folded)) return true;
  if (!ITEM_PRICE_CUE_RE.test(folded)) return false;
  // Exempt phrases where "giá" belongs to "báo giá" (quote total) or shipping/deposit context.
  const idx = folded.search(ITEM_PRICE_CUE_RE);
  if (idx > 0) {
    const before = folded.slice(Math.max(0, idx - 32), idx);
    if (/(?:\b(?:bao|tong\s+bao|phi|tong)\s+)$/i.test(before)) return false;
  }
  return true;
}

function stripVerifiedItemLabels(text: string, items: readonly VerifiedReplyItemSource[]): string {
  const labels = new Set<string>();
  for (const item of items) {
    for (const candidate of [plainLine(item.name, 200).normalize('NFKC').trim(), plainLine(item.sku, 80).normalize('NFKC').trim()]) {
      if (candidate.length >= 2 && /\p{L}/u.test(candidate)) {
        labels.add(candidate);
      }
    }
  }
  const sorted = [...labels].sort((a, b) => b.length - a.length);
  let out = text;
  for (const label of sorted) {
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(label)}(?![\\p{L}\\p{N}_])`, 'giu');
    out = out.replace(pattern, ' ');
  }
  return out;
}

function stripDurationRanges(text: string, items: readonly VerifiedReplyItemSource[]): string {
  const itemUnits = new Set(items.map((i) => foldDiacritics(i.unit).trim().toLowerCase()).filter(Boolean));
  const allowedUnits = [...DURATION_UNITS].filter((u) => !itemUnits.has(foldDiacritics(u).toLowerCase()));
  if (allowedUnits.length === 0) return text;
  const re = new RegExp(
    `(?<![\\p{L}\\p{N}_])\\d+(?:[.,]\\d+)?\\s*[-–]\\s*\\d+(?:[.,]\\d+)?\\s*(?:${allowedUnits.map(escapeRegExp).join('|')})(?![\\p{L}\\p{N}_])`,
    'giu',
  );
  return text.replace(re, ' ');
}

function stripNonFigureTokens(text: string, items: readonly VerifiedReplyItemSource[] = []): string {
  return stripDurationRanges(text, items)
    .replace(URL_RE, ' ')
    .replace(UUID_RE, ' ')
    .replace(ISO_DATE_RE, ' ')
    .replace(FULL_DMY_DATE_RE, ' ')
    .replace(SHORT_DATE_WITH_CUE_RE, ' ')
    .replace(CLOCK_TIME_RE, ' ')
    .replace(VN_PHONE_RE, ' ')
    .replace(REF_CODE_RE, ' ');
}

function matchesItemLiteral(foldedText: string, literal: string): boolean {
  const lit = foldDiacritics(literal).trim().toLowerCase();
  if (lit.length < 2 || !/[a-z]/.test(lit)) return false;
  const re = new RegExp(`(?<![a-z0-9_])${escapeRegExp(lit)}(?![a-z0-9_])`, 'i');
  return re.test(foldedText);
}

function findMentionedItems(text: string, items: readonly VerifiedReplyItemSource[]): VerifiedReplyItemSource[] {
  const folded = foldDiacritics(text).toLowerCase();
  return items.filter((item) => matchesItemLiteral(folded, item.sku) || matchesItemLiteral(folded, item.name));
}

function matchesPriceOnItem(item: VerifiedReplyItemSource, candidates: readonly string[], explicitCurrency: 'VND' | 'USD' | 'EUR' | null): boolean {
  if (item.lastSoldPrice === null) return false;
  const expected = canonicalNumber(item.lastSoldPrice);
  if (expected === null || !candidates.includes(expected)) return false;
  if (explicitCurrency !== null) {
    const itemCur = item.currency?.trim().toUpperCase() ?? null;
    if (itemCur !== null && itemCur !== explicitCurrency) return false;
  }
  return true;
}

function matchesStockOnItem(item: VerifiedReplyItemSource, candidates: readonly string[]): boolean {
  const expected = canonicalNumber(item.onHand);
  return expected !== null && candidates.includes(expected);
}

interface ExtractedFigure {
  raw: string;
  kind: 'price' | 'stock' | 'bare' | 'unrecognized';
  candidates: string[];
  explicitCurrency: 'VND' | 'USD' | 'EUR' | null;
}

function extractFiguresFromClause(clause: string, items: readonly VerifiedReplyItemSource[]): ExtractedFigure[] {
  const itemUnits = new Set(items.map((i) => i.unit.trim().toLowerCase()).filter(Boolean));
  const itemUnitsFolded = new Set(items.map((i) => foldDiacritics(i.unit).trim().toLowerCase()).filter(Boolean));
  const cleaned = stripNonFigureTokens(stripVerifiedItemLabels(clause, items), items);
  const out: ExtractedFigure[] = [];

  for (const match of cleaned.matchAll(FIGURE_SCAN_RE)) {
    const raw = match[0];
    const idx = match.index ?? 0;
    const before = cleaned.slice(Math.max(0, idx - 48), idx);
    const after = cleaned.slice(idx + raw.length, Math.min(cleaned.length, idx + raw.length + 32));

    // Compound Vietnamese shorthand (e.g. `1tr5` = 1,500,000, `2k5` = 2,500).
    if (match.groups?.compLead && match.groups?.compMul && match.groups?.compFrac) {
      const mulLower = match.groups.compMul.toLowerCase();
      const scale = MULTIPLIER_SCALE[mulLower];
      if (!scale) continue;
      const val = canonicalNumber(new Decimal(`${match.groups.compLead}.${match.groups.compFrac}`).times(scale).toFixed());
      if (val !== null) {
        out.push({
          raw,
          kind: 'price',
          candidates: [val],
          explicitCurrency: currencyOfTag(match.groups.compCur) ?? currencyOfTag(mulLower),
        });
      }
      continue;
    }

    const numPart = match.groups?.num;
    if (!numPart) continue;
    const prefix = match.groups?.prefix;
    const spaced = match.groups?.spaced;
    const attached = match.groups?.attached;

    const suffix = spaced ?? attached;
    const suffixLower = suffix?.trim().toLowerCase();
    const suffixFolded = suffix ? foldDiacritics(suffix).trim().toLowerCase() : undefined;
    const nextWord = NEXT_WORD_RE.exec(after)?.[1];
    const nextWordLower = nextWord?.toLowerCase();
    const nextWordFolded = nextWord ? foldDiacritics(nextWord).toLowerCase() : undefined;

    // 1. Price token: currency prefix, money/multiplier suffix, or VND/USD/EUR currency suffix.
    // Note: single-letter `m` when an item is sold in meters (`unit: 'm'`) is a stock quantity, not millions.
    const isMeterItemUnit = attached !== undefined && suffixLower === 'm' && (itemUnits.has('m') || itemUnitsFolded.has('m'));
    const mulScale = suffixLower && !isMeterItemUnit ? MULTIPLIER_SCALE[suffixLower] : undefined;
    const isCurrencySuffix = suffixLower !== undefined && (VND_CURRENCY_SUFFIXES.has(suffixLower) || suffixLower === 'usd' || suffixLower === 'eur' || suffixLower === '$');
    if (prefix !== undefined || mulScale !== undefined || isCurrencySuffix) {
      const explicitCurrency = currencyOfTag(prefix) ?? currencyOfTag(suffix);
      const dropDotDecimal = explicitCurrency === 'VND' || isCurrencySuffix;
      const base = tokenCandidates(numPart, dropDotDecimal);
      const candidates = mulScale
        ? [...new Set(base.map((c) => canonicalNumber(new Decimal(c).times(mulScale).toFixed())).filter((v): v is string => v !== null))]
        : base;
      if (candidates.length > 0) {
        out.push({ raw, kind: 'price', candidates, explicitCurrency });
      }
      continue;
    }

    // 2. Attached non-money suffix (e.g. `50kg`, `50túi`, `2ngày`, `50xyz`).
    if (attached !== undefined && suffixLower !== undefined && suffixFolded !== undefined) {
      const isItemUnit = itemUnits.has(suffixLower) || itemUnitsFolded.has(suffixFolded);
      if (!isItemUnit && (DURATION_UNITS.has(suffixLower) || DURATION_UNITS.has(suffixFolded)) && !PRICE_CONTEXT_BEFORE_RE.test(before) && !STOCK_CONTEXT_BEFORE_RE.test(before)) {
        continue;
      }
      const candidates = tokenCandidates(numPart, false);
      if (isItemUnit || QUANTITY_UNITS.has(suffixLower) || QUANTITY_UNITS.has(suffixFolded)) {
        out.push({ raw, kind: 'stock', candidates, explicitCurrency: null });
      } else {
        // Unrecognized attached unit/suffix (e.g. `50xyz`) fails closed rather than silently skipping.
        out.push({ raw, kind: 'unrecognized', candidates, explicitCurrency: null });
      }
      continue;
    }

    // 3. Bare number: inspect following word (unit vs duration) and preceding context (price vs stock).
    if (
      nextWordLower !== undefined &&
      nextWordFolded !== undefined &&
      !itemUnits.has(nextWordLower) &&
      !itemUnitsFolded.has(nextWordFolded) &&
      (DURATION_UNITS.has(nextWordLower) || DURATION_UNITS.has(nextWordFolded)) &&
      !PRICE_CONTEXT_BEFORE_RE.test(before) &&
      !STOCK_CONTEXT_BEFORE_RE.test(before)
    ) {
      continue;
    }

    const isUnitAfter =
      nextWordLower !== undefined &&
      nextWordFolded !== undefined &&
      (itemUnits.has(nextWordLower) || itemUnitsFolded.has(nextWordFolded) || QUANTITY_UNITS.has(nextWordLower) || QUANTITY_UNITS.has(nextWordFolded));
    const isPriceBefore = PRICE_CONTEXT_BEFORE_RE.test(before);
    const isStockBefore = STOCK_CONTEXT_BEFORE_RE.test(before);
    const candidates = tokenCandidates(numPart, isPriceBefore);
    if (candidates.length === 0) continue;

    if (isPriceBefore && !isUnitAfter) {
      out.push({ raw, kind: 'price', candidates, explicitCurrency: null });
    } else if (isStockBefore || isUnitAfter) {
      out.push({ raw, kind: 'stock', candidates, explicitCurrency: null });
    } else {
      out.push({ raw, kind: 'bare', candidates, explicitCurrency: null });
    }
  }

  return out;
}

function figureMatchesTargets(fig: ExtractedFigure, targets: readonly VerifiedReplyItemSource[]): boolean {
  if (targets.length === 0 || fig.kind === 'unrecognized') return false;
  const checkOne = (item: VerifiedReplyItemSource): boolean => {
    if (fig.kind === 'price') return matchesPriceOnItem(item, fig.candidates, fig.explicitCurrency);
    if (fig.kind === 'stock') return matchesStockOnItem(item, fig.candidates);
    return matchesStockOnItem(item, fig.candidates) || matchesPriceOnItem(item, fig.candidates, fig.explicitCurrency);
  };
  // Single bound item: must match that item.
  // Multiple ambiguous items (multi-item reply with no single item attributed to this clause): fail closed unless every
  // candidate item agrees on the value, preventing swapped-price or unattributed multi-item hallucinations.
  return targets.length === 1 ? checkOne(targets[0]!) : targets.every(checkOne);
}

/**
 * Deterministically verifies every price and stock figure in `body` against the verified `onHand` and `lastSoldPrice`
 * values of `items` (preserving figure type, currency, and per-item attribution), and flags any affirmative
 * unconditional stock-availability promise.
 */
export function checkReplyItemFigures(
  body: string,
  items: readonly VerifiedReplyItemSource[],
): ReplyItemFigureCheckResult {
  const stockPromise = detectStockAvailabilityPromise(body);
  const normalized = body.normalize('NFKC');
  // Split into sentence/line clauses so multi-item replies attribute each figure to the item named in its clause.
  const clauses = normalized.split(/(?:\r?\n|;|(?<=[.!?])\s+)/).filter((c) => c.trim() !== '');

  const matched: string[] = [];
  const unmatched: string[] = [];
  const seenUnmatched = new Set<string>();
  let checkedCount = 0;

  let activeItems: readonly VerifiedReplyItemSource[] = items;
  for (const clause of clauses) {
    if (items.length > 1) {
      const mentioned = findMentionedItems(clause, items);
      if (mentioned.length > 0) {
        activeItems = mentioned;
      }
    }
    const figures = extractFiguresFromClause(clause, items);
    for (const fig of figures) {
      checkedCount += 1;
      if (figureMatchesTargets(fig, activeItems)) {
        matched.push(fig.raw);
      } else if (!seenUnmatched.has(fig.raw)) {
        seenUnmatched.add(fig.raw);
        if (unmatched.length < MAX_UNMATCHED_REPORTED) unmatched.push(fig.raw);
      }
    }
  }

  return {
    status: unmatched.length === 0 ? 'verified' : 'mismatch',
    matched,
    unmatched,
    checkedCount,
    stockPromise,
  };
}

interface StockItemQueryRow {
  id: string;
  code: string;
  name: string;
  unit: string;
  onHand: string;
}

const isModuleOffError = (error: unknown): boolean =>
  error instanceof DomainError && (error.code === 'MODULE_OFF' || error.code === 'MODULE_DISABLED' || error.code === 'APP_DISABLED');

async function loadStockRows(
  query: QueryContext['query'],
  ids?: readonly string[],
): Promise<{ financeAvailable: boolean; rows: StockItemQueryRow[] }> {
  try {
    const res = await query<StockItemQueryRow[]>(
      'finance.stock_item.list',
      ids && ids.length > 0
        ? { includeInactive: false, ids: [...ids] }
        : { includeInactive: false, limit: MAX_ACTIVE_ITEMS_FALLBACK },
    );
    if (res.status !== 'ok') return { financeAvailable: false, rows: [] };
    return { financeAvailable: true, rows: res.value };
  } catch (error) {
    if (isModuleOffError(error)) return { financeAvailable: false, rows: [] };
    throw error;
  }
}

async function enrichWithPrices(
  query: QueryContext['query'],
  stockRows: readonly StockItemQueryRow[],
): Promise<VerifiedReplyItemSource[]> {
  if (stockRows.length === 0) return [];
  let pricesByItem: Record<string, { unitPrice: string; currency: string }> = {};
  try {
    const priceRes = await query<Record<string, { unitPrice: string; currency: string }>>('crm.items.last_sold_prices', {
      items: stockRows.map((r) => ({ id: r.id, name: r.name, unit: r.unit })),
    });
    if (priceRes.status === 'ok') pricesByItem = priceRes.value;
  } catch (error) {
    if (!isModuleOffError(error)) throw error;
  }

  return stockRows.map((r) => {
    const price = pricesByItem[r.id];
    return {
      id: r.id,
      sku: plainLine(r.code, 80),
      name: plainLine(r.name, 200),
      unit: plainLine(r.unit, 40),
      onHand: r.onHand,
      lastSoldPrice: price ? price.unitPrice : null,
      currency: price ? price.currency : null,
    };
  });
}

/**
 * Evaluates deterministic figure grounding and stock-promise rules for an AI-proposed customer reply.
 * - When `citedItemIds` is provided: loads ONLY those exact active org items; missing/foreign/Finance-off items fail
 *   closed as `missing_source` (`blocked: true`); any ungrounded figure fails as `mismatch` (`blocked: true`).
 * - When `citedItemIds` is omitted: always runs the affirmative stock-promise detector (`blocked: true` on any match).
 *   As defense-in-depth, when `body` contains digits and the org has an active Accounting stock catalog, resolves any
 *   mentioned item across the catalog and verifies figures against ONLY those mentioned items; if `body` asserts price
 *   or stock figures with no resolvable item, fails closed as `missing_source` (`blocked: true`).
 */
export async function evaluateReplyItemGrounding(
  body: string,
  citedItemIds: readonly string[] | undefined,
  query?: QueryContext['query'],
  options?: { savedReplyBody?: string | null | undefined },
): Promise<ReplyItemGroundingOutcome> {
  const stockPromise = detectStockAvailabilityPromise(body);
  const uniqueCited = citedItemIds && citedItemIds.length > 0 ? [...new Set(citedItemIds.map((id) => id.toLowerCase()))] : [];

  if (uniqueCited.length > 0) {
    if (!query) {
      return {
        checkStatus: 'missing_source',
        matchedCount: 0,
        unmatched: [],
        stockPromise,
        blocked: true,
      };
    }
    const { financeAvailable, rows } = await loadStockRows(query, uniqueCited);
    const foundIds = new Set(rows.map((r) => r.id.toLowerCase()));
    if (!financeAvailable || uniqueCited.some((id) => !foundIds.has(id))) {
      return {
        checkStatus: 'missing_source',
        matchedCount: 0,
        unmatched: [],
        stockPromise,
        blocked: true,
      };
    }
    const items = await enrichWithPrices(query, rows);
    const checked = checkReplyItemFigures(body, items);
    const blocked = checked.status !== 'verified' || stockPromise !== null;
    return {
      checkStatus: checked.status,
      matchedCount: checked.matched.length,
      unmatched: checked.unmatched,
      stockPromise,
      blocked,
    };
  }

  // Defense-in-depth when `citedItemIds` is omitted: prevents bypassing figure checks simply by omitting `citedItemIds`,
  // while preserving figures that genuinely appear in the org's saved reply (`savedReplyBody`), shipping fees, deposits, and order/quote totals.
  if (query && /\d/.test(body)) {
    const savedReplyFigures = new Set<string>();
    if (options?.savedReplyBody) {
      for (const f of extractFiguresFromClause(options.savedReplyBody.normalize('NFKC'), [])) {
        for (const c of f.candidates) savedReplyFigures.add(c);
      }
    }
    const isCoveredBySavedReply = (fig: ExtractedFigure): boolean =>
      savedReplyFigures.size > 0 && fig.candidates.some((c) => savedReplyFigures.has(c));

    const hasCue = hasStockQuantityOrPriceCue(body);
    const { financeAvailable, rows } = await loadStockRows(query);
    if (financeAvailable && rows.length > 0) {
      const bareItems: VerifiedReplyItemSource[] = rows.map((r) => ({
        id: r.id,
        sku: plainLine(r.code, 80),
        name: plainLine(r.name, 200),
        unit: plainLine(r.unit, 40),
        onHand: r.onHand,
        lastSoldPrice: null,
        currency: null,
      }));
      const mentionedRows = findMentionedItems(body, bareItems);
      if (mentionedRows.length > 0) {
        const mentionedIds = new Set(mentionedRows.map((m) => m.id));
        const enriched = await enrichWithPrices(
          query,
          rows.filter((r) => mentionedIds.has(r.id)),
        );
        const checked = checkReplyItemFigures(body, enriched);
        if (checked.checkedCount > 0) {
          const blocked = checked.status !== 'verified' || stockPromise !== null;
          return {
            checkStatus: checked.status,
            matchedCount: checked.matched.length,
            unmatched: checked.unmatched,
            stockPromise,
            blocked,
          };
        }
      } else if (hasCue) {
        // Explicit stock quantity or item unit-price stated in an org with active stock items, yet no item is cited or identifiable.
        const foldedBody = foldDiacritics(body);
        const clauses = body.normalize('NFKC').split(/(?:\r?\n|;|(?<=[.!?])\s+)/).filter((c) => c.trim() !== '');
        const hasUnexemptItemFigure = clauses.some((clause) => {
          const foldedClause = foldDiacritics(clause);
          const extracted = extractFiguresFromClause(clause, []);
          return extracted.some((fig) => {
            if (isCoveredBySavedReply(fig)) return false;
            if (fig.kind === 'stock' || fig.kind === 'unrecognized') return true;
            if (fig.kind === 'price') {
              const rawFolded = foldDiacritics(fig.raw);
              const pos = foldedClause.toLowerCase().indexOf(rawFolded.toLowerCase());
              const before = pos >= 0 ? foldedClause.slice(Math.max(0, pos - 40), pos) : '';
              if (NON_ITEM_MONEY_CONTEXT_RE.test(before)) return false;
              return STOCK_CUE_RE.test(foldedClause) || ITEM_PRICE_CUE_RE.test(foldedClause) || ITEM_PRICE_CUE_RE.test(foldedBody);
            }
            return false;
          });
        });
        if (hasUnexemptItemFigure) {
          return {
            checkStatus: 'missing_source',
            matchedCount: 0,
            unmatched: [],
            stockPromise,
            blocked: true,
          };
        }
      }
    }
  }

  return {
    checkStatus: 'not_applicable',
    matchedCount: 0,
    unmatched: [],
    stockPromise,
    blocked: stockPromise !== null,
  };
}
