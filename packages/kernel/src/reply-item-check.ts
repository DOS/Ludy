// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic figure grounding and stock-availability promise check for AI-drafted customer replies (#6821, AGENTS.md):
//   - Every numeric price/stock figure in an AI-drafted reply citing items must match a verified `onHand` or `lastSoldPrice`
//     value returned by Ludy's authoritative records (`finance.stock_item.list` + `crm.items.last_sold_prices`), compared
//     using `Decimal` (never JS float arithmetic).
//   - Any unconditional stock-availability promise ("đảm bảo còn hàng", "chắc chắn còn", "guaranteed in stock", etc.) is
//     flagged because `onHand` is provisional current stock (`on_hand_now`), never a reservation or guarantee.
//   - Used both on the Inbox reply approval card (`engage-view.ts`) to show a visible red flag and disable one-click approval,
//     and at approval execution time (`engage-proposals.ts`) so direct API or bulk-approve calls cannot bypass the gate.
//   - Pure TypeScript, ReDoS-safe, zero AI calls, zero cross-module SQL; manual human replies (AI off) never enter this gate.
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

const MAX_ACTIVE_ITEMS_FALLBACK = 200;
const MAX_UNMATCHED_REPORTED = 10;

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const URL_RE = /https?:\/\/[^\s<>()]+/gi;
const ISO_DATE_RE = /(?<![\p{L}\p{N}_-])\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?(?![\p{L}\p{N}_])/giu;
const FULL_DMY_DATE_RE = /(?<![\p{L}\p{N}_-])\d{1,2}[/-]\d{1,2}[/-]\d{2,4}(?![\p{L}\p{N}_])/giu;
const SHORT_DATE_WITH_CUE_RE = /(?<![\p{L}\p{N}_-])(?:ngày|ngay|từ|tu|đến|den|day|date)\s+\d{1,2}[/-]\d{1,2}(?![\p{L}\p{N}_]|[.,]\d)/giu;
const CLOCK_TIME_RE = /(?<![\p{L}\p{N}_-])(?:[01]?\d|2[0-3]):[0-5]\d(?:\s*(?:am|pm|giờ|gio|h))?(?![\p{L}\p{N}_])/giu;
const VN_PHONE_RE = /(?<![\p{L}\p{N}_])(?:\+84|84|0)(?:[35789])(?:[.\s-]?\d){8}(?![\p{L}\p{N}_])/gu;
const REF_CODE_RE = /(?<![\p{L}\p{N}_])(?:#\d{2,10}|(?:BG|DH|SO|HD|INV|QT|SKU|PO)[-/]\d[\dA-Za-z-]{1,24})(?![\p{L}\p{N}_])/giu;

// Unconditional stock-availability / quantity-guarantee phrases in Vietnamese (diacritic-insensitive) and English.
const STOCK_PROMISE_PATTERNS: readonly RegExp[] = [
  /\b(?:dam\s+bao|cam\s+ket|chac\s+chan|bao\s+dam|khang\s+dinh)\s+(?:van\s+|se\s+|luon\s+)?(?:con|co|du)\s+(?:hang|san|so\s+luong)\b/i,
  /\bchac\s+chan\s+(?:van\s+)?con\b/i,
  /\bluon\s+(?:con|co\s+san)\s+(?:hang|san|so\s+luong)?\b/i,
  /\bbao\s+con\s+hang\b/i,
  /\b100%\s*(?:con|co\s+san)\s+hang\b/i,
  /\bgiu\s+hang\s+(?:chac\s+chan|dam\s+bao|cam\s+ket)\b/i,
  /\b(?:guaranteed|definitely|certainly|always|100%)\s+(?:to\s+be\s+)?in\s+stock\b/i,
  /\b(?:guarantee|promise|assure)\s+(?:that\s+)?(?:it\s+is\s+|we\s+have\s+)?(?:in\s+stock|stock|availability)\b/i,
  /\b(?:stock|availability)\s+guaranteed\b/i,
];

// Explicit stock/quantity cues used for defense-in-depth when `citedItemIds` is omitted.
const STOCK_QUANTITY_CUE_RE =
  /(?:\b(?:ton\s+kho|con\s+hang|het\s+hang|san\s+hang|in\s+stock|on\s+hand|out\s+of\s+stock)\b|\bcon\s+\d+(?:[.,]\d+)?\s*(?:cai|chiec|hop|thung|bo|tui|chai|lon|goi|cuon|kg|g|lit|l|met|m|san\s+pham|sp|don\s+vi|pcs|units?|items?)\b)/i;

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

const CURRENCY_PREFIX = '(?:vnđ|vnd|usd|eur)';
const NUMBER_CORE = '(?:-?\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|-?\\d{1,3}(?:\\.\\d{3})+(?:,\\d+)?|-?\\d+(?:[.,]\\d+)?)';
const UNIT_SUFFIX_ATTACHED = '(?:triệu|trieu|nghìn|ngàn|nghin|ngan|vnđ|vnd|usd|eur|tỷ|ty|tr|k|m|b|đ|d)';
const UNIT_SUFFIX_SPACED = '(?:triệu|trieu|nghìn|ngàn|nghin|ngan|tỷ|ty|tr)';

// Linear-time ReDoS-safe numeric figure matcher (mirrors `mcp-engage-month-summary.ts`).
const NUMBER_TOKEN_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:(?<prefix>${CURRENCY_PREFIX}))?(?<num>${NUMBER_CORE})(?<suffix>(?:\\s+${UNIT_SUFFIX_SPACED}|${UNIT_SUFFIX_ATTACHED}))?(?![\\p{L}\\p{N}_])`,
  'giu',
);

function foldDiacritics(input: string): string {
  return input
    .normalize('NFKC')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .normalize('NFD')
    .replace(/\p{M}+/gu, '')
    .replace(/\s+/g, ' ');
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

function tokenCandidates(raw: string): string[] {
  const trimmed = raw.trim();
  const out = new Set<string>();
  const push = (s: string) => {
    const c = canonicalNumber(s);
    if (c !== null) out.add(c);
  };
  if (/^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(trimmed)) {
    push(trimmed.replaceAll(',', ''));
    return [...out];
  }
  if (/^-?\d{1,3}(?:\.\d{3})+(?:,\d+)?$/.test(trimmed)) {
    const hasComma = trimmed.includes(',');
    const stripped = trimmed.replaceAll('.', '').replace(',', '.');
    push(stripped);
    if (!hasComma && /^-?\d{1,3}\.\d{3}$/.test(trimmed)) {
      push(trimmed);
    }
    return [...out];
  }
  if (/^-?\d{1,3},\d{3}$/.test(trimmed)) {
    push(trimmed.replace(',', ''));
    push(trimmed.replace(',', '.'));
    return [...out];
  }
  if (/^-?\d{1,3}\.\d{3},\d+$/.test(trimmed)) {
    push(trimmed.replace('.', '').replace(',', '.'));
    return [...out];
  }
  if (/^-?\d+,\d+$/.test(trimmed)) {
    push(trimmed.replace(',', '.'));
    return [...out];
  }
  push(trimmed);
  return [...out];
}

function scaledCandidates(numPart: string, suffix: string | undefined): string[] {
  const base = tokenCandidates(numPart);
  if (base.length === 0) return [];
  if (!suffix) return base;
  const lower = suffix.trim().toLowerCase();
  const scale = MULTIPLIER_SCALE[lower];
  if (scale !== undefined) {
    const out = new Set<string>();
    for (const c of base) {
      const scaled = canonicalNumber(new Decimal(c).times(scale).toFixed());
      if (scaled !== null) out.add(scaled);
    }
    return [...out];
  }
  return base;
}

/**
 * Deterministically detects unconditional stock-availability or quantity-guarantee promises in a draft reply.
 * Returns the matched phrase (trimmed, bounded) when a promise is found, or `null` otherwise.
 */
export function detectStockAvailabilityPromise(body: string): string | null {
  const folded = foldDiacritics(body);
  for (const re of STOCK_PROMISE_PATTERNS) {
    const m = re.exec(folded);
    if (m?.[0]) return m[0].trim().slice(0, 100);
  }
  return null;
}

/** True when `body` contains explicit stock-availability or quantity-in-stock phrasing. */
export function hasStockQuantityOrPriceCue(body: string): boolean {
  return STOCK_QUANTITY_CUE_RE.test(foldDiacritics(body));
}

function stripVerifiedItemLabels(text: string, items: readonly VerifiedReplyItemSource[]): string {
  // Strip exact verified item names and SKUs (only those containing at least one letter and length >= 2, longest first)
  // so embedded product specs like "Cà phê 500g" or "SKU-01" do not trigger false figure mismatches.
  const labels = new Set<string>();
  for (const item of items) {
    for (const candidate of [item.name.trim(), item.sku.trim()]) {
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

function stripNonFigureTokens(text: string): string {
  return text
    .replace(URL_RE, ' ')
    .replace(UUID_RE, ' ')
    .replace(ISO_DATE_RE, ' ')
    .replace(FULL_DMY_DATE_RE, ' ')
    .replace(SHORT_DATE_WITH_CUE_RE, ' ')
    .replace(CLOCK_TIME_RE, ' ')
    .replace(VN_PHONE_RE, ' ')
    .replace(REF_CODE_RE, ' ');
}

function collectAllowedFigures(items: readonly VerifiedReplyItemSource[]): Set<string> {
  const allowed = new Set<string>();
  for (const item of items) {
    const onHand = canonicalNumber(item.onHand);
    if (onHand !== null) allowed.add(onHand);
    if (item.lastSoldPrice !== null) {
      const price = canonicalNumber(item.lastSoldPrice);
      if (price !== null) allowed.add(price);
    }
  }
  return allowed;
}

/**
 * Deterministically verifies every numeric figure in `body` against the verified `onHand` and `lastSoldPrice`
 * values of `items`, and flags any unconditional stock-availability promise.
 */
export function checkReplyItemFigures(
  body: string,
  items: readonly VerifiedReplyItemSource[],
): ReplyItemFigureCheckResult {
  const allowed = collectAllowedFigures(items);
  const stockPromise = detectStockAvailabilityPromise(body);
  const cleaned = stripNonFigureTokens(stripVerifiedItemLabels(body.normalize('NFKC'), items));

  const matched: string[] = [];
  const unmatched: string[] = [];
  const seenUnmatched = new Set<string>();
  let checkedCount = 0;

  for (const match of cleaned.matchAll(NUMBER_TOKEN_RE)) {
    const raw = match[0];
    const numPart = match.groups?.num;
    if (!numPart) continue;
    const candidates = scaledCandidates(numPart, match.groups?.suffix);
    if (candidates.length === 0) continue;
    checkedCount += 1;
    if (candidates.some((c) => allowed.has(c))) {
      matched.push(raw);
    } else if (!seenUnmatched.has(raw)) {
      seenUnmatched.add(raw);
      if (unmatched.length < MAX_UNMATCHED_REPORTED) unmatched.push(raw);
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

async function loadVerifiedItems(
  query: QueryContext['query'],
  ids?: readonly string[],
): Promise<{ financeAvailable: boolean; items: VerifiedReplyItemSource[] }> {
  let stockRows: StockItemQueryRow[];
  try {
    const res = await query<StockItemQueryRow[]>(
      'finance.stock_item.list',
      ids && ids.length > 0
        ? { includeInactive: false, ids: [...ids] }
        : { includeInactive: false, limit: MAX_ACTIVE_ITEMS_FALLBACK },
    );
    if (res.status !== 'ok') return { financeAvailable: false, items: [] };
    stockRows = res.value;
  } catch (error) {
    if (isModuleOffError(error)) return { financeAvailable: false, items: [] };
    throw error;
  }

  if (stockRows.length === 0) return { financeAvailable: true, items: [] };

  let pricesByItem: Record<string, { unitPrice: string; currency: string }> = {};
  try {
    const priceRes = await query<Record<string, { unitPrice: string; currency: string }>>('crm.items.last_sold_prices', {
      items: stockRows.map((r) => ({ id: r.id, name: r.name })),
    });
    if (priceRes.status === 'ok') pricesByItem = priceRes.value;
  } catch (error) {
    if (!isModuleOffError(error)) throw error;
  }

  const items: VerifiedReplyItemSource[] = stockRows.map((r) => {
    const price = pricesByItem[r.id];
    return {
      id: r.id,
      sku: r.code,
      name: r.name,
      unit: r.unit,
      onHand: r.onHand,
      lastSoldPrice: price ? price.unitPrice : null,
      currency: price ? price.currency : null,
    };
  });
  return { financeAvailable: true, items };
}

function findMentionedItems(body: string, items: readonly VerifiedReplyItemSource[]): VerifiedReplyItemSource[] {
  const foldedBody = foldDiacritics(body).toLowerCase();
  return items.filter((item) => {
    const sku = foldDiacritics(item.sku).trim().toLowerCase();
    const name = foldDiacritics(item.name).trim().toLowerCase();
    const matchLiteral = (lit: string): boolean => {
      if (lit.length < 2 || !/[a-z]/.test(lit)) return false;
      const re = new RegExp(`(?<![a-z0-9_])${escapeRegExp(lit)}(?![a-z0-9_])`, 'i');
      return re.test(foldedBody);
    };
    return matchLiteral(sku) || matchLiteral(name);
  });
}

/**
 * Evaluates deterministic figure grounding and stock-promise rules for an AI-proposed customer reply.
 * - When `citedItemIds` is provided: loads ONLY those exact active org items; missing/foreign/Finance-off items fail
 *   closed as `missing_source` (`blocked: true`); any ungrounded figure fails as `mismatch` (`blocked: true`).
 * - When `citedItemIds` is omitted: always runs the stock-promise detector (`blocked: true` on any match), and as
 *   defense-in-depth runs figure grounding when the reply contains stock/quantity cues or cites an active org item by
 *   name/SKU alongside numeric figures.
 */
export async function evaluateReplyItemGrounding(
  body: string,
  citedItemIds: readonly string[] | undefined,
  query?: QueryContext['query'],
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
    const { financeAvailable, items } = await loadVerifiedItems(query, uniqueCited);
    const foundIds = new Set(items.map((i) => i.id.toLowerCase()));
    if (!financeAvailable || uniqueCited.some((id) => !foundIds.has(id))) {
      return {
        checkStatus: 'missing_source',
        matchedCount: 0,
        unmatched: [],
        stockPromise,
        blocked: true,
      };
    }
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

  // Defense-in-depth when `citedItemIds` is omitted: check stock-quantity cues or verbatim active item mentions with numbers.
  if (query && /\d/.test(body)) {
    const hasCue = hasStockQuantityOrPriceCue(body);
    const { financeAvailable, items } = await loadVerifiedItems(query);
    if (financeAvailable && items.length > 0) {
      const mentioned = findMentionedItems(body, items);
      if (hasCue || mentioned.length > 0) {
        const sources = mentioned.length > 0 ? mentioned : items;
        const checked = checkReplyItemFigures(body, sources);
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
