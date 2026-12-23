// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic figure grounding and stock-availability promise check for AI-drafted customer replies (#6821, AGENTS.md):
//   - Every numeric price/stock figure, qualitative in-stock claim ("còn hàng", "có sẵn", "in stock"), and spelled-out
//     price/stock word amount ("giá hai trăm nghìn", "còn năm túi") in an AI-drafted reply citing items must ground
//     against Ludy's authoritative records (`finance.stock_item.list` + `crm.items.last_sold_prices`), compared using
//     `Decimal` (never JS float arithmetic), bound per nearest item mention (both before and after quantities, across
//     multi-sentence and comma-separated clauses), using longest-first non-overlapping mention resolution, and checking
//     the full active org catalog so un-cited catalog items (even unaccented multi-word names in accented replies) and
//     duplicate-name ambiguity fail closed.
//   - Any affirmative unconditional stock-availability or quantity-guarantee promise ("đảm bảo còn hàng", "đảm bảo có đủ hàng",
//     "đảm bảo với anh là còn hàng", "chắc chắn là còn hàng", "đảm bảo còn 12 túi", "guaranteed in stock", etc.) is flagged
//     while preserving directly negated disclaimers ("không đảm bảo còn hàng", "cannot guarantee availability") and
//     diacritic-distinct words ("con bạn"), because `onHand` is provisional (`on_hand_now`).
//   - Used both on the Inbox reply approval card (`engage-view.ts`) to show a visible red flag and disable one-click approval,
//     and at approval execution time (`engage-proposals.ts`) so direct API or bulk-approve calls cannot bypass the gate.
//   - Pure TypeScript, ReDoS-safe, zero AI calls, zero cross-module SQL; manual human replies (AI off) never enter this gate.
import { plainLine } from '@ludy/kernel-contract';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';
import { type DecimalValue, Decimal } from '@ludy/l10n-vn';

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
  status: 'verified' | 'no_figures' | 'mismatch';
  matched: string[];
  unmatched: string[];
  checkedCount: number;
  stockPromise: string | null;
}

export interface ReplyItemGroundingOutcome {
  checkStatus: 'not_applicable' | 'verified' | 'no_figures' | 'mismatch' | 'missing_source';
  matchedCount: number;
  verifiedItems: string[];
  unmatched: string[];
  stockPromise: string | null;
  blocked: boolean;
}

const CATALOG_PAGE_SIZE = 500;
const CATALOG_MAX_PAGES = 20;
const PRICE_BATCH_CHUNK_SIZE = 200;
const MAX_UNMATCHED_REPORTED = 10;
const ITEM_SENTINEL = '\uE000';

const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const URL_RE = /https?:\/\/[^\s<>()]+/gi;
const ISO_DATE_RE = /(?<![\p{L}\p{N}_-])\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?(?![\p{L}\p{N}_])/giu;
const FULL_DMY_DATE_RE = /(?<![\p{L}\p{N}_-])\d{1,2}[/-]\d{1,2}[/-]\d{2,4}(?![\p{L}\p{N}_])/giu;
const SHORT_DATE_MONEY_UNITS =
  'triệu|trieu|tỷ|ty|nghìn|ngàn|nghin|ngan|tr|k|m|b|vnđ|vnd|đồng|dong|usd|eur|euros?|đ|₫|€|d';
const YEAR_WITH_CUE_RE = /(?<![\p{L}\p{N}_-])(?:năm|nam|year)\s+(?:19|20)\d{2}(?![\p{L}\p{N}_])/giu;
const CLOCK_TIME_RE = /(?<![\p{L}\p{N}_-])(?:[01]?\d|2[0-3]):[0-5]\d(?:\s*(?:am|pm|giờ|gio|h))?(?![\p{L}\p{N}_])/giu;
// Vietnamese clock times and business-hour ranges (`8h`, `21h`, `14h30`, `8h-21h`, `8h00`).
const VN_CLOCK_TIME_RE =
  /(?<![\p{L}\p{N}_-])(?:[01]?\d|2[0-3])\s*(?:h|giờ|gio)(?:[0-5]\d(?:p|phút|phut)?)?(?:\s*[-–]\s*(?:[01]?\d|2[0-3])\s*(?:h|giờ|gio)(?:[0-5]\d(?:p|phút|phut)?)?)?(?![\p{L}\p{N}_])/giu;
const VN_PHONE_RE = /(?<![\p{L}\p{N}_])(?:\+84|84|0)(?:[35789])(?:[.\s-]?\d){8}(?![\p{L}\p{N}_])/gu;
// Standalone short hotlines MUST carry a separator (`1900 1234`, `1800-1234`) so ungrouped prices like
// `18000000` or `19000000` are never masked; unseparated `18001234` is only stripped after a hotline cue below.
const VN_HOTLINE_SHORT_RE =
  /(?<![\p{L}\p{N}_])1[89]00[\s.-]\d{4,6}(?![\p{L}\p{N}_]|\s*(?:k|tr|triệu|trieu|nghìn|nghin|ngàn|ngan|tỷ|ty|đồng|dong|vnđ|vnd|usd|eur|đ|₫|\$|\/))/giu;
// Require a phone/hotline/account cue and forbid thousands-grouping dots or any trailing currency/money/per-unit cue
// so phrases like "giá Zalo 199.000 đồng" or "giá 18000000" are never masked.
const CUED_HOTLINE_OR_ACCOUNT_RE =
  /(?<![\p{L}\p{N}_])(?:hotline|tổng\s+đài|tong\s+dai|gọi|goi|sđt|sdt|điện\s+thoại|dien\s+thoai|tel|phone|zalo|stk|số\s+tài\s+khoản|so\s+tai\s+khoan|tài\s+khoản|tai\s+khoan|account(?:\s+no\.?|\s+number)?|mst|mã\s+số\s+thuế|ma\s+so\s+thue)\s*[:#-]?\s*(?:1[89]00[\s-]?\d{4,6}|\+?\d(?:[\s-]?\d){8,23})(?![\p{L}\p{N}_.,]|\s*(?:k|tr|triệu|trieu|nghìn|nghin|ngàn|ngan|tỷ|ty|đồng|dong|vnđ|vnd|usd|eur|đ|₫|\$|\/))/giu;
const REF_CODE_RE = /(?<![\p{L}\p{N}_])(?:#\d{2,10}|(?:BG|DH|SO|HD|INV|QT|SKU|PO)[-/]\d[\dA-Za-z-]{1,24})(?![\p{L}\p{N}_])/giu;
const KEYCAP_EMOJI_RE = /[0-9#*]\uFE0F?\u20E3/gu;
const HAS_VI_DIACRITICS_RE = /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/i;

const RECIPIENT_GAP_FOLDED = '(?:(?:voi|cho)\\s+(?:anh|chi|ban|khach|quy\\s+khach|em)\\s+)?';
const RECIPIENT_GAP_DIACRITIC = '(?:(?:với|voi|cho)\\s+(?:anh|chị|chi|bạn|ban|khách|khach|quý\\s+khách|quy\\s+khach|em)\\s+)?';
// Negative lookahead includes `\d` and `[.,]\d` so `\d+` cannot backtrack from `12` to `1` before `thang`.
const NON_DURATION_QTY_FOLDED =
  '\\d+(?:[.,]\\d+)?(?!\\d|[.,]\\d|\\s*(?:ngay|gio|phut|tuan|thang|nam|days?|hours?|mins?|minutes?|weeks?|months?|years?)\\b)';
// Exclude "sản phẩm" (`san pham`), "sản xuất" (`san xuat`), and non-stock nouns when matching folded `san`.
const SAN_STOCK_WORD_FOLDED = 'san\\b(?!\\s+(?:pham|xuat|nha|bay|van\\s+dong|choi|khau|nhan\\s+vien|tu\\s+van|lich|mau|file|ban\\s+ve|video|hinh|anh)\\b)';

// Unambiguous stock-availability or quantity-guarantee phrases (always checked on diacritic-folded text).
const UNAMBIGUOUS_STOCK_PROMISE_PATTERNS: readonly RegExp[] = [
  new RegExp(
    `\\b(?:dam\\s+bao|cam\\s+ket|cam\\s+doan|hua|chac\\s+chan|bao\\s+dam|khang\\s+dinh)\\s+${RECIPIENT_GAP_FOLDED}(?:(?:la|rang)\\s+)?(?:van\\s+|se\\s+|luon\\s+)?(?:con\\s+(?:(?:hang|so\\s+luong)\\b|${SAN_STOCK_WORD_FOLDED}|${NON_DURATION_QTY_FOLDED})|(?:co\\s+du|co|du)\\s+(?:(?:hang|so\\s+luong)\\b|${SAN_STOCK_WORD_FOLDED}|${NON_DURATION_QTY_FOLDED}))`,
    'gi',
  ),
  /\bluon\s+(?:con|co|san|co\s+san|co\s+du)\s+(?:hang|so\s+luong)\b/gi,
  /\bbao\s+con\s+hang\b/gi,
  /\b100%\s*(?:con|co\s+san|co\s+du)\s+hang\b/gi,
  /\b(?:con\s+hang|co\s+hang|co\s+san(?:\s+hang)?|co\s+du\s+hang|san\s+hang|in\s+stock)\s+100%(?![\p{L}\p{N}_])/giu,
  /\bgiu\s+hang\s+(?:chac\s+chan|dam\s+bao|cam\s+ket|cam\s+doan)\b/gi,
  /\b(?:guaranteed|definitely|certainly|always|100%)\s+(?:to\s+be\s+)?(?:in\s+stock|available)\b/gi,
  /\b(?:guarantee|promise|assure)\s+(?:that\s+)?(?:it\s+is\s+|we\s+have\s+|this\s+is\s+)?(?:in\s+stock|stock|availability|available)\b/gi,
  /\b(?:stock|availability)\s+guaranteed\b/gi,
  /\b(?:khong\s+bao\s+gio\s+het\s+hang|never\s+(?:be\s+|run\s+)?out\s+of\s+stock)\b/gi,
];

// Clause-level bidirectional promise detection (catches subjects between verb and availability such as
// "Dạ đảm bảo bên em còn hàng ạ", "Đảm bảo bên em có hàng", "Chắc chắn Cà phê Arabica 500g còn hàng ạ",
// "We guarantee this coffee is in stock", and reversed or cross-comma "Còn hàng ạ, em đảm bảo luôn nhé").
// `100%` is matched only adjacent to availability phrases above so phrases like "100% nguyên chất, còn hàng" are not falsely flagged.
const PROMISE_VERB_IN_CLAUSE_RE =
  /\b(?:dam\s+bao|cam\s+ket|cam\s+doan|hua|chac\s+chan|bao\s+dam|khang\s+dinh|guaranteed|guarantee|promise|assure|definitely|certainly|always)\b/gi;
const AVAILABILITY_IN_CLAUSE_RE = new RegExp(
  `\\b(?:con\\s+hang\\b|co\\s+hang\\b|co\\s+${SAN_STOCK_WORD_FOLDED}(?:\\s+hang\\b)?|co\\s+du\\s+hang\\b|san\\s+hang\\b|in\\s+stock\\b|on\\s+hand\\b|available\\b|khong(?:\\s+(?:bao\\s+gio|lo|so|the|co\\s+chuyen))?\\s+het\\s+hang\\b|(?:never|won't|will\\s+not)\\s+(?:be\\s+|run\\s+)?out\\s+of\\s+stock\\b|con\\s+${NON_DURATION_QTY_FOLDED})`,
  'gi',
);

// Bare "còn" promise without a following noun/number (e.g. "đảm bảo còn ạ", "đảm bảo với anh là còn").
// Checked with strict diacritic `còn` whenever the body carries Vietnamese diacritics so "chắc chắn con bạn sẽ thích" never triggers.
const BARE_CON_PROMISE_DIACRITIC_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:đảm\\s+bảo|dam\\s+bao|cam\\s+kết|cam\\s+ket|cam\\s+đoan|cam\\s+doan|hứa|hua|chắc\\s+chắn|chac\\s+chan|bảo\\s+đảm|bao\\s+dam|khẳng\\s+định|khang\\s+dinh)\\s+${RECIPIENT_GAP_DIACRITIC}(?:(?:là|la|rằng|rang)\\s+)?(?:vẫn\\s+|van\\s+|sẽ\\s+|se\\s+|luôn\\s+|luon\\s+)?còn(?![\\p{L}\\p{N}_])`,
  'giu',
);
const BARE_CON_PROMISE_FOLDED_RE = new RegExp(
  `\\b(?:dam\\s+bao|cam\\s+ket|cam\\s+doan|hua|chac\\s+chan|bao\\s+dam|khang\\s+dinh)\\s+${RECIPIENT_GAP_FOLDED}(?:(?:la|rang)\\s+)?(?:van\\s+|se\\s+|luon\\s+)?con\\b`,
  'gi',
);

// Negation that directly governs the stock-promise or in-stock verb right before the match (so honest disclaimers pass,
// while unrelated earlier negations like "Anh không cần lo, đảm bảo còn hàng" are still flagged).
const NEGATION_BEFORE_PROMISE_RE =
  /(?:^|[\s,;.\n!?])(?:khong|chua|chang|ko|(?<!truoc\s)het|not|cannot|can't|won't|never|do\s+not|don't|unable\s+to|out\s+of)(?:\s+(?:the|dam|phai|the\s+nao|con))?\s*$/i;
// Negated promise/uncertainty disclaimer governing an availability phrase ("không đảm bảo còn hàng",
// "không chắc chắn còn hàng", "cannot guarantee it will be in stock") so honest disclaimers never fail as `in_stock_claim`.
const NEGATED_PROMISE_BEFORE_STOCK_RE = new RegExp(
  `(?:^|[\\s,;.:\\n!?])(?:khong|chua|chang|ko|not|cannot|can't|won't|do\\s+not|don't|unable\\s+to)(?:\\s+(?:the|dam|phai))?\\s+(?:dam\\s+bao|bao\\s+dam|cam\\s+ket|cam\\s+doan|khang\\s+dinh|chac\\s+chan|chac|hua|guarantee|guaranteed|promise|assure|confirm|certain|sure)\\s+${RECIPIENT_GAP_FOLDED}(?:(?:la|rang|that|if|whether)\\s+)?(?:(?:ben\\s+em|shop|kho|hang|it|this|they|we)\\s+)?(?:(?:van|se|con|luon|is|are|will\\s+be|remains?)\\s+)?$`,
  'i',
);
const CONDITIONAL_OR_QUESTION_BEFORE_STOCK_RE =
  /(?:^|[\s,;.\n!?])(?:neu|if|whether|lieu)\s+(?:[^,;.\n!?]{0,18}\s)?$/i;

// Qualitative availability claims checked against `onHand > 0` ("còn hàng", "còn nhiều hàng", "còn rất nhiều hàng",
// "có hàng", "có đủ hàng", "có sẵn", "sẵn hàng", "không hết hàng", "chưa hết hàng", "in stock", "on hand",
// "available", "never/won't be out of stock", plus diacritic-strict bare "vẫn còn ạ" / "vẫn có ạ" / "còn nhiều ạ").
const IN_STOCK_CLAIM_RE =
  /(?<![\p{L}\p{N}_])(?:(?:còn|con|có|co)\s+(?:(?:(?:rất|rat)\s+)?(?:nhiều|nhieu)|ít|it|một\s+ít|mot\s+it|đủ|du|sẵn|san|vài|vai|mấy|may)?\s*(?:hàng|hang)|có\s+sẵn|co\s+san|sẵn\s+hàng|san\s+hang|đang\s+sẵn(?:\s+(?:hàng|hang))?|dang\s+san(?:\s+(?:hàng|hang))?|(?:không|khong|chưa|chua)(?:\s+(?:bao\s+giờ|bao\s+gio|lo|sợ|so|thể|the|có\s+chuyện|co\s+chuyen))?\s+(?:hết|het)\s+(?:hàng|hang)|(?:never|won't|will\s+not)\s+(?:be\s+|run\s+)?out\s+of\s+stock|in\s+stock|on\s+hand|available)(?![\p{L}\p{N}_])/giu;
const BARE_IN_STOCK_DIACRITIC_RE =
  /(?<![\p{L}\p{N}_])(?:(?:(?:hiện|đang|vẫn)\s+)?còn(?:\s+(?:nhiều|rất\s+nhiều|ít|một\s+ít))?|(?:vẫn|hiện)\s+có)(?=\s*(?:(?:anh|chị|em|bạn|mình)\s+)?(?:(?:ạ|nhé|nha)(?![\p{L}\p{N}_])|[,;.\n!?]|$))/giu;
// Unconditional out-of-stock claims checked against `onHand <= 0` so false "hết hàng" / "không có hàng" / "not in stock" answers are caught.
const OUT_OF_STOCK_CLAIM_RE =
  /(?<![\p{L}\p{N}_])(?:hết\s+hàng|het\s+hang|(?:không|khong|chưa|chua|chẳng|chang|ko)\s+(?:còn|con|có|co)\s+(?:hàng|hang)|(?:không|khong|chưa|chua)\s+(?:có|co|còn|con)\s+(?:sẵn|san)(?:\s+(?:hàng|hang))?|hết\s+sẵn|het\s+san|out\s+of\s+stock|sold\s+out|not\s+(?:currently\s+)?in\s+stock|no\s+longer\s+(?:in\s+stock|available)|not\s+(?:currently\s+)?available|unavailable)(?![\p{L}\p{N}_])/giu;

// Spelled-out Vietnamese or English number words ("giá hai mươi nghìn", "hai trăm nghìn", "còn hai mươi túi",
// "còn vài trăm cái", "còn hai mươi ạ", "price two hundred") that must fail closed rather than silently passing.
// Uses flat non-overlapping word lists (linear-time, ReDoS-safe).
const SPELLED_PRICE_CUE = '(?:giá(?:\\s+bán|\\s+hiện\\s+tại|\\s+gần\\s+nhất)?|gia(?:\\s+ban|\\s+hien\\s+tai)?|đơn\\s+giá|don\\s+gia|price|unit\\s+price)';
const SPELLED_STOCK_CUE = '(?:hiện\\s+còn|hien\\s+con|đang\\s+còn|dang\\s+con|còn\\s+lại|con\\s+lai|còn|con|tồn\\s+kho|ton\\s+kho|tồn|ton|in\\s+stock|on\\s+hand)';
const SPELLED_NUM_WORD =
  '(?:một|mot|mốt|hai|ba|bốn|bon|tư|tu|năm|nam|lăm|lam|sáu|sau|bảy|bay|tám|tam|chín|chin|mười|muoi|mươi|chục|chuc|trăm|tram|nghìn|nghin|ngàn|ngan|triệu|trieu|tỷ|ty|lẻ|le|linh|rưỡi|ruoi|vài|vai|mấy|may|củ|cu|xị|xi|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million)';
const SPELLED_MONEY_MAGNITUDE = '(?:nghìn|nghin|ngàn|ngan|triệu|trieu|tỷ|ty|củ|cu|xị|xi|thousand|million)';
const SPELLED_QTY_UNIT =
  '(?:cái|cai|chiếc|chiec|hộp|hop|thùng|thung|bộ|bó|bo|túi|tui|chai|lon|gói|goi|cuộn|cuon|kg|g|gr|gam|gram|lít|lit|l|ml|mét|met|m|sp|cặp|cap|đôi|doi|set|pcs|pc|units?|items?|bags?|boxes?|kiện|kien|lốc|loc|két|ket|vỉ|vi|tạ|ta|tấn|tan|yến|yen|lạng|lang|bịch|bich|bao|lọ|lo|hũ|hu|ống|ong|tuýp|tuyp|can|bình|binh|thanh|tờ|to|tấm|tam|viên|vien|khay|cây|cay|quyển|quyen|cuốn|cuon|carton|pack|case|pallet|ton|tonne|giỏ|gio|phần|phan|suất|suat|ly|tách|tach)';
const SPELLED_ORDER_QTY_CUE =
  '(?:đặt|dat|lấy|lay|mua|order|chốt|chot|nhận\\s+đơn|nhan\\s+don|xác\\s+nhận\\s+đơn|xac\\s+nhan\\s+don|đơn\\s+hàng|don\\s+hang|đơn|don)';
const SPELLED_ORDER_QTY_FILLER = '(?:\\s+(?:thêm|them|cho|hàng|hang|anh|chị|chi|bạn|ban|em)){0,2}';
const SPELLED_PRICE_AMOUNT_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])${SPELLED_PRICE_CUE}\\s+(?:(?:là|la|khoảng|khoang|tầm|tam|chỉ|chi|is|about)\\s+)?${SPELLED_NUM_WORD}(?:\\s+${SPELLED_NUM_WORD}){1,7}(?:\\s+(?:đồng|dong|vnđ|vnd|usd|eur))?(?![\\p{L}\\p{N}_])`,
  'giu',
);
// Catches uncued spelled-out money runs containing a money magnitude ("hai trăm nghìn", "một triệu rưỡi") even when
// an item name or connector separates the price cue from the spelled amount.
const SPELLED_MONEY_ANYWHERE_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])${SPELLED_NUM_WORD}(?:\\s+${SPELLED_NUM_WORD}){0,4}\\s+${SPELLED_MONEY_MAGNITUDE}(?:\\s+${SPELLED_NUM_WORD}){0,3}(?:\\s+(?:đồng|dong|vnđ|vnd|usd|eur))?(?![\\p{L}\\p{N}_])`,
  'giu',
);
const SPELLED_STOCK_AMOUNT_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])${SPELLED_STOCK_CUE}\\s+(?:(?:khoảng|khoang|tầm|tam|chỉ|chi|gần|gan|hơn|hon|about)\\s+)?${SPELLED_NUM_WORD}(?:\\s+${SPELLED_NUM_WORD}){0,5}\\s+${SPELLED_QTY_UNIT}(?![\\p{L}\\p{N}_])`,
  'giu',
);
// Catches unitless spelled stock counts ("Cốc hiện còn hai mươi ạ", "Cốc còn mười ạ").
const SPELLED_STOCK_UNITLESS_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])${SPELLED_STOCK_CUE}\\s+(?:(?:khoảng|khoang|tầm|tam|chỉ|chi|gần|gan|hơn|hon|about)\\s+)?(?:${SPELLED_NUM_WORD}(?:\\s+${SPELLED_NUM_WORD}){1,5}|${SPELLED_NUM_WORD}(?=\\s*(?:(?:ạ|nhé|nha|luôn|thôi)(?![\\p{L}\\p{N}_])|[,;.\\n!?]|$)))(?![\\p{L}\\p{N}_])`,
  'giu',
);
// Catches spelled-out customer order quantities ("đặt hai túi", "dat hai tui", "đặt hai thùng", "mua ba <item>") so a
// wrong total or wrong unit after a spelled order quantity fails closed instead of matching one unit's price.
const SPELLED_ORDER_QTY_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])${SPELLED_ORDER_QTY_CUE}${SPELLED_ORDER_QTY_FILLER}\\s+${SPELLED_NUM_WORD}(?:\\s+${SPELLED_NUM_WORD}){0,5}(?:\\s+${SPELLED_QTY_UNIT}(?![\\p{L}\\p{N}_])|(?=\\s*${ITEM_SENTINEL}))`,
  'giu',
);
const SPELLED_DISCOUNT_CUE =
  '(?:giảm(?:\\s+giá)?|giam(?:\\s+gia)?|bớt|bot|chiết\\s+khấu|chiet\\s+khau|ưu\\s+đãi|uu\\s+dai|khuyến\\s+mãi|khuyen\\s+mai|sale|discount|off)';
const SPELLED_DISCOUNT_FILLER =
  '(?:\\s+(?:giá|gia|cho|anh|chị|chi|bạn|ban|em|khách|khach|thêm|them|ngay|đến|den|tới|toi|lên|len|tối\\s+đa|toi\\s+da|up|to|by|for|you|of)){0,4}';
// Catches spelled-out percentage or half-price discounts ("giảm năm mươi phần trăm", "giảm một nửa", "half price",
// "twenty percent off") so ungrounded discounts fail closed just like numeric `%` discounts.
const SPELLED_DISCOUNT_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:${SPELLED_DISCOUNT_CUE}${SPELLED_DISCOUNT_FILLER}\\s+(?:${SPELLED_NUM_WORD}(?:\\s+${SPELLED_NUM_WORD}){0,4}\\s+(?:phần\\s+trăm|phan\\s+tram|percent|%|nửa|nua|half)|nửa(?:\\s+giá)?|nua(?:\\s+gia)?|half(?:\\s+price|\\s+off)?)|(?:nửa\\s+giá|nua\\s+gia|half\\s+price|half\\s+off)|${SPELLED_NUM_WORD}(?:\\s+${SPELLED_NUM_WORD}){0,3}\\s+(?:phần\\s+trăm|phan\\s+tram|percent)\\s+off)(?![\\p{L}\\p{N}_])`,
  'giu',
);

// Explicit stock/quantity or item-price cues used for defense-in-depth helpers.
const STOCK_CUE_RE =
  /(?:\b(?:ton\s+kho|con\s+hang|het\s+hang|san\s+hang|in\s+stock|on\s+hand|out\s+of\s+stock)\b|\bcon\s+\d)/i;

const ITEM_PRICE_CUE_RE =
  /(?:\b(?:gia\s+ban|don\s+gia|gia\s+san\s+pham|gia\s+hien\s+tai|gia\s+niem\s+yet|unit\s+price|selling\s+price)\b|\bgia\s*(?:la|khoang|tam|:)?\s*\d|\d[\d.,]*\s*(?:k|tr|trieu|nghin|ngan|vnd|vnđ|dong|đồng|đ|₫|d)\s*\/\s*(?:cai|chiec|hop|thung|bo|tui|chai|lon|goi|cuon|kg|g|lit|l|met|m|sp|unit|item|pc|pcs)\b)/i;

// Strict non-item money contexts ONLY (shipping/delivery fee, deposit, order/quote/invoice total).
// Only a short whitelisted connector (0 to 3 connector words like "nội thành", "là", "khoảng", ":") may appear
// between the fee/deposit/total phrase and the amount. Any price cue ("giá"/"price") earlier in the same comma
// segment, or any included/free cue ("gồm", "bao gồm", "đã có", "free", "miễn phí"), or multiplier ("x"), or
// per-unit suffix ("/túi") immediately disqualifies the exemption.
const FEE_CONNECTOR_DIACRITIC = '(?:nội\\s+thành|ngoại\\s+thành|toàn\\s+quốc|dự\\s+kiến|tạm\\s+tính|là|khoảng|tầm|chỉ|trước|is|about|around)';
const FEE_CONNECTOR_FOLDED = '(?:noi\\s+thanh|ngoai\\s+thanh|toan\\s+quoc|du\\s+kien|tam\\s+tinh|la|khoang|tam|chi|truoc|is|about|around)';
const FEE_OR_DEPOSIT_DIACRITIC_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:phí\\s+ship|phí\\s+giao(?:\\s+hàng)?|phí\\s+vận\\s+chuyển|tiền\\s+ship|shipping(?:\\s+fee)?|delivery\\s+fee|đặt\\s+cọc|tiền\\s+cọc|chuyển\\s+khoản\\s+cọc|cọc\\s+(?:trước|giữ\\s+chỗ|đơn)|deposit)(?:\\s+${FEE_CONNECTOR_DIACRITIC}){0,3}\\s*:?\\s*$`,
  'iu',
);
const FEE_OR_DEPOSIT_FOLDED_RE = new RegExp(
  `\\b(?:phi\\s+ship|phi\\s+giao(?:\\s+hang)?|phi\\s+van\\s+chuyen|tien\\s+ship|shipping(?:\\s+fee)?|delivery\\s+fee|dat\\s+coc|tien\\s+coc|chuyen\\s+khoan\\s+coc|coc\\s+(?:truoc|giu\\s+cho|don)|deposit)(?:\\s+${FEE_CONNECTOR_FOLDED}){0,3}\\s*:?\\s*$`,
  'i',
);
const ORDER_TOTAL_DIACRITIC_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:tổng\\s+đơn|tổng\\s+cộng|tổng\\s+tiền|tổng\\s+giá(?:\\s+trị)?|giá\\s+tổng|tổng\\s+báo\\s+giá|tổng\\s+thanh\\s+toán|tổng\\s+hóa\\s+đơn|order\\s+total|quote\\s+total|invoice\\s+total|subtotal)(?:\\s+${FEE_CONNECTOR_DIACRITIC}){0,3}\\s*:?\\s*$`,
  'iu',
);
const ORDER_TOTAL_FOLDED_RE = new RegExp(
  `\\b(?:tong\\s+don|tong\\s+cong|tong\\s+tien|tong\\s+gia(?:\\s+tri)?|gia\\s+tong|tong\\s+bao\\s+gia|tong\\s+thanh\\s+toan|tong\\s+hoa\\s+don|order\\s+total|quote\\s+total|invoice\\s+total|subtotal)(?:\\s+${FEE_CONNECTOR_FOLDED}){0,3}\\s*:?\\s*$`,
  'i',
);
const QUOTE_TOTAL_PHRASE_RE =
  /(?:tổng\s+báo\s+giá|báo\s+giá\s+tổng(?:\s+cộng)?|tổng\s+giá(?:\s+trị)?|giá\s+tổng|tong\s+bao\s+gia|bao\s+gia\s+tong(?:\s+cong)?|tong\s+gia(?:\s+tri)?|gia\s+tong)/giu;
const ANY_PRICE_WORD_RE = /(?<![\p{L}\p{N}_])(?:giá|gia|price)(?![\p{L}\p{N}_])/iu;
const INCLUDED_OR_FREE_FEE_RE = /\b(?:bao\s+gom|gom|da\s+co|free|mien\s+phi|mien|freeship|included|including)\b/i;
const MULTIPLIER_BEFORE_RE = /(?:^|[\s\d])(?:x|×|\*)\s*$/i;
const PER_UNIT_AFTER_RE = /^\s*\/\s*[\p{L}]/u;

const CONJUNCTION_ONLY_RE = /^[\s,/&+]*(?:(?:và|va|and|hoặc|hoac|hay|or|cùng|cung|cũng\s+như|cung\s+nhu|với|voi)[\s,/&+]*)?$/iu;

const SAVED_REPLY_STOPWORDS = new Set([
  'da', 'vang', 'a', 'nhe', 'nha', 'nhi', 'oi', 'em', 'anh', 'chi', 'ban', 'shop', 'ben', 'minh', 'toi',
  'la', 'cua', 'cho', 'voi', 'tai', 'den', 'tu', 'nay', 'do', 'kia', 'cac', 'nhung', 'mot', 'hai', 'ba',
  'gia', 'ban', 'hien', 'con', 'co', 'khong', 'duoc', 'se', 'dang', 'roi', 'xin', 'chao', 'cam', 'on',
  'the', 'is', 'are', 'for', 'and', 'with', 'from', 'this', 'that', 'our', 'your', 'price', 'only',
]);

const MULTIPLIER_SCALE: ReadonlyMap<string, string> = new Map<string, string>([
  ['k', '1000'],
  ['nghin', '1000'],
  ['nghìn', '1000'],
  ['ngan', '1000'],
  ['ngàn', '1000'],
  ['m', '1000000'],
  ['tr', '1000000'],
  ['trieu', '1000000'],
  ['triệu', '1000000'],
  ['b', '1000000000'],
  ['ty', '1000000000'],
  ['tỷ', '1000000000'],
]);

function scaleDecimal(raw: string, scale: string): string | null {
  try {
    return canonicalNumber(new Decimal(raw).times(scale).toFixed());
  } catch {
    return null;
  }
}

const VND_CURRENCY_SUFFIXES = new Set(['đ', '₫', 'd', 'đồng', 'dong', 'vnđ', 'vnd']);
const VND_ONLY_MULTIPLIERS = new Set(['nghìn', 'nghin', 'ngàn', 'ngan', 'tr', 'triệu', 'trieu', 'tỷ', 'ty']);
// Diacritic-strict Vietnamese duration units prevent "ngay" ("right away") and "giỏ" ("basket") from being
// misread as "ngày" ("day") and "giờ" ("hour") in accented Vietnamese replies.
const DURATION_UNITS_DIACRITIC = new Set([
  'ngày', 'giờ', 'phút', 'tuần', 'tháng', 'năm',
  'day', 'days', 'hour', 'hours', 'min', 'mins', 'minute', 'minutes', 'week', 'weeks', 'month', 'months', 'year', 'years',
]);
const DURATION_UNITS_FOLDED = new Set([
  'ngay', 'gio', 'phut', 'tuan', 'thang', 'nam',
  'day', 'days', 'hour', 'hours', 'min', 'mins', 'minute', 'minutes', 'week', 'weeks', 'month', 'months', 'year', 'years',
]);
const DURATION_UNITS = new Set([...DURATION_UNITS_DIACRITIC, ...DURATION_UNITS_FOLDED]);
const DISTANCE_UNITS = new Set(['km', 'cm', 'mm', 'dm', 'm2', 'm²', 'ha', 'mile', 'miles']);
const ADDRESS_CUE_BEFORE_RE =
  /(?<![\p{L}\p{N}_])(?:số\s+nhà|so\s+nha|địa\s+chỉ|dia\s+chi|ngõ|ngo|hẻm|hem|khu|lầu|lau|tầng|tang|phòng|phong|đường|duong|quận|quan|phường|phuong|tại|tai|ở|o)\s*$/iu;
const STREET_PROPER_NOUN_AFTER_RE = /^\s+\p{Lu}[\p{Ll}\p{M}]+\s+\p{Lu}[\p{Ll}\p{M}]+/u;
const QUANTITY_UNITS = new Set([
  'cái', 'cai', 'chiếc', 'chiec', 'hộp', 'hop', 'thùng', 'thung', 'bộ', 'bo', 'túi', 'tui',
  'chai', 'lon', 'gói', 'goi', 'cuộn', 'cuon', 'kg', 'g', 'gr', 'gram', 'lít', 'lit', 'l',
  'ml', 'mét', 'met', 'm', 'sp', 'pcs', 'pc', 'unit', 'units', 'item', 'items', 'bag', 'bags', 'box', 'boxes',
  'kiện', 'kien', 'lốc', 'loc', 'két', 'ket', 'vỉ', 'vi', 'tạ', 'ta', 'tấn', 'tan', 'yến', 'yen',
  'lạng', 'lang', 'bịch', 'bich', 'bao', 'cặp', 'cap', 'đôi', 'doi', 'set', 'lọ', 'lo', 'hũ', 'hu',
  'ống', 'ong', 'tuýp', 'tuyp', 'can', 'bình', 'binh', 'thanh', 'tờ', 'to', 'tấm', 'tam', 'viên', 'vien',
  'khay', 'bó', 'bo', 'cây', 'cay', 'quyển', 'quyen', 'cuốn', 'cuon', 'carton', 'pack', 'case', 'pallet', 'ton', 'tonne',
]);

// Particles, pronouns, prepositions, and connectors that can legally follow a bare stock count without being a unit
// (e.g. "còn 12.5 ạ", "còn 12.5 tại kho", "còn 12.5 cho anh"). Any other word after a stock number or `một`/`per`
// is treated as an explicit unit so unknown units (`kiện`, `lốc`, `tấn`, `pallet`, etc.) fail closed against the item's unit.
const NON_UNIT_FOLLOW_WORDS = new Set([
  'a', 'ạ', 'nhe', 'nhé', 'nha', 'nhi', 'nhỉ', 'luon', 'luôn', 'thoi', 'thôi', 'ngay', 'roi', 'rồi', 'nua', 'nữa',
  'tai', 'tại', 'o', 'ở', 'trong', 'tren', 'trên', 'duoi', 'dưới', 'cho', 'cua', 'của', 'voi', 'với', 'tu', 'từ',
  'den', 'đến', 've', 'về', 'sau', 'truoc', 'trước', 'khi', 'neu', 'nếu', 'de', 'để', 'ma', 'mà', 'thi', 'thì',
  'la', 'là', 'va', 'và', 'hay', 'hoac', 'hoặc', 'nhung', 'nhưng', 'nen', 'nên', 'vi', 'vì', 'do', 'bởi', 'boi',
  'chut', 'chút', 'it', 'ít', 'lan', 'lần', 'cach', 'cách', 'phan', 'phần', 'ben', 'bên', 'so', 'số', 'vai', 'vài',
  'anh', 'chi', 'chị', 'em', 'ban', 'bạn', 'shop', 'khach', 'khách', 'minh', 'mình', 'kho', 'hien', 'hiện',
  'nay', 'này', 'kia', 'day', 'đây', 'gia', 'giá', 'con', 'còn', 'co', 'có', 'khong', 'không', 'chua', 'chưa',
  'in', 'at', 'on', 'for', 'of', 'to', 'from', 'with', 'and', 'or', 'left', 'now', 'only', 'available',
]);

const DISCOUNT_SEGMENT_FOLDED_RE = /\b(?:giam|bot|chiet\s+khau|sale|off|discount|uu\s+dai|khuyen\s+mai)\b/i;

const PRICE_CONTEXT_BEFORE_RE = /(?:giá(?:\s+bán|\s+hiện\s+tại|\s+gần\s+nhất|\s+niêm\s+yết)?|gia(?:\s+ban|\s+hien\s+tai|\s+gan\s+nhat)?|đơn\s+giá|don\s+gia|price|unit\s+price)\s*(?:là|la|chỉ|chi|khoảng|khoang|tầm|tam|từ|tu|:)?\s*$/iu;
const UNIT_PRICE_CUE_BEFORE_RE =
  /(?<![\p{L}\p{N}_])(?:đơn\s+giá|don\s+gia|giá\s+bán|gia\s+ban|giá\s+lẻ|gia\s+le|giá\s+mỗi|gia\s+moi|mỗi|moi|unit\s+price|selling\s+price|each)(?:\s+[\p{L}]+)?(?:\s+(?:là|la|chỉ|chi|khoảng|khoang|tầm|tam|:))?\s*$/iu;
const STOCK_CONTEXT_BEFORE_RE = /(?:hiện\s+còn|hien\s+con|đang\s+còn|dang\s+con|còn\s+lại|con\s+lai|còn|con|tồn\s+kho|ton\s+kho|tồn|ton|sẵn|san|in\s+stock|on\s+hand|kho\s+còn|kho\s+con)\s*(?:khoảng|khoang|tầm|tam|từ|tu|:)?\s*$/iu;
// Explicit customer order/purchase/need/confirmation cues ("Anh đặt 2 túi...", "Anh cần 2 túi...", "Anh mua 2 túi...",
// "Shop đã nhận đơn 2 hộp...") ONLY: seller fulfillment verbs (`giao`, `ship`, `gửi`) are excluded so seller supply claims
// ("bên em giao 500 cái") are still verified against on-hand stock.
const ORDER_QTY_FILLER = '(?:\\s+(?:thêm|them|cho|hàng|hang|anh|chị|chi|bạn|ban|em|khoảng|khoang|tầm|tam|đúng|dung)){0,2}';
const ORDER_QTY_BEFORE_DIACRITIC_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:đặt|dat|lấy|lay|mua|order|chốt|chot|cần|muốn|muon|yêu\\s+cầu|yeu\\s+cau|báo\\s+giá|bao\\s+gia|nhận\\s+đơn|nhan\\s+don|xác\\s+nhận\\s+đơn|xac\\s+nhan\\s+don|đơn\\s+hàng|don\\s+hang|đơn|don|need(?:s|ed)?|want(?:s|ed)?|request(?:s|ed|ing)?|requir(?:e|es|ed)|buy(?:ing)?|purchas(?:e|ing))${ORDER_QTY_FILLER}\\s*$`,
  'iu',
);
const ORDER_QTY_BEFORE_FOLDED_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:dat|lay|mua|order|chot|can|muon|yeu\\s+cau|bao\\s+gia|nhan\\s+don|xac\\s+nhan\\s+don|don\\s+hang|don|need(?:s|ed)?|want(?:s|ed)?|request(?:s|ed|ing)?|requir(?:e|es|ed)|buy(?:ing)?|purchas(?:e|ing))${ORDER_QTY_FILLER}\\s*$`,
  'iu',
);
const ORDER_QTY_CONTINUATION_BEFORE_RE =
  /(?:,|(?<![\p{L}\p{N}_])(?:và|va|and|cùng|cung|với|voi|kèm|kem|thêm|them)|[+&])(?:\s+(?:thêm|them|khoảng|khoang|tầm|tam|đúng|dung))?\s*$/iu;
const ORDER_QTY_GAP_BLOCK_RE =
  /(?<![\p{L}\p{N}_])(?:tồn|ton|còn|con|hết|het|in\s+stock|out\s+of\s+stock|on\s+hand|available|giá|gia|price)(?![\p{L}\p{N}_])/iu;
const isOrderQtyBefore = (before: string, clauseHasDiacritics: boolean): boolean =>
  clauseHasDiacritics ? ORDER_QTY_BEFORE_DIACRITIC_RE.test(before) : ORDER_QTY_BEFORE_FOLDED_RE.test(before);
function isOrderQtyContinuation(out: readonly ExtractedFigure[], cleaned: string, idx: number, before: string): boolean {
  const prev = out.at(-1);
  if (!prev || prev.kind !== 'order_qty') return false;
  if (!ORDER_QTY_CONTINUATION_BEFORE_RE.test(before)) return false;
  const gap = cleaned.slice(prev.end, idx);
  if (/[.!?;]/.test(gap)) return false;
  if (ORDER_QTY_GAP_BLOCK_RE.test(gap)) return false;
  return true;
}
const SPACED_PERCENT_AFTER_RE = /^\s+(?:%|phần\s+trăm|phan\s+tram|percent)(?![\p{L}\p{N}_])/iu;
const COMPOUND_MONEY_SUFFIX_RE = /^(k|m|b|tr|triệu|trieu|nghìn|nghin|ngàn|ngan|tỷ|ty)(đ|₫|d|đồng|dong|vnđ|vnd|usd|eur|euros?|\p{Sc})$/iu;
const MONEY_LIKE_UNRECOGNIZED_SUFFIX_RE = /(?:vnđ|vnd|usd|eur|euros?|đồng|dong|đ|\p{Sc}|triệu|trieu|nghìn|nghin|ngàn|ngan)/iu;
// Trailing number-word or compound-digit modifiers right after a price or stock figure ("1 triệu rưỡi",
// "1 triệu hai trăm nghìn", "1 triệu 5", "2 chục túi") that change the numeric value and must not verify on the prefix alone.
const TRAILING_PRICE_MODIFIER_RE =
  /^\s+(?:(?:rưỡi|ruoi|chục|chuc|trăm|tram|nghìn|nghin|ngàn|ngan|lẻ|le|linh|hai|ba|bốn|bon|tư|tu|năm|nam|lăm|lam|sáu|sau|bảy|bay|tám|tam|chín|chin|mười|muoi|mươi|hundred|thousand|half)(?![\p{L}\p{N}_])|(?:một|mot)\s+(?:trăm|tram|nghìn|nghin|ngàn|ngan|chục|chuc)(?![\p{L}\p{N}_])|\d{1,3}(?![\p{L}\p{N}_.,]))/iu;
const TRAILING_STOCK_MODIFIER_RE =
  /^\s+(?:rưỡi|ruoi|chục|chuc|trăm|tram|nghìn|nghin|ngàn|ngan|tá|ta|dozen|hundred|thousand)(?![\p{L}\p{N}_])/iu;

const OTHER_CURRENCY_CODES = 'gbp|jpy|cny|krw|thb|sgd|aud|cad|chf|hkd|twd|myr';
const OTHER_CURRENCY_SUFFIX_WORDS = 'đô(?:\\s+la)?|do\\s+la|bảng|yên|baht|won|tệ|dollars?|pounds?|yen|yuan';
const OTHER_CURRENCY_WORDS = `${OTHER_CURRENCY_CODES}|${OTHER_CURRENCY_SUFFIX_WORDS}`;
const CURRENCY_PREFIX = `(?:vnđ|vnd|usd|eur|euros?|\\p{Sc}|${OTHER_CURRENCY_CODES})`;
const NUMBER_CORE = '(?:-?[1-9]\\d{0,2}(?:,\\d{3})+(?:\\.\\d+)?|-?[1-9]\\d{0,2}(?:\\.\\d{3})+(?:,\\d+)?|-?\\d+(?:[.,]\\d+)?)';
const COMPOUND_MULTIPLIER = '(?:triệu|trieu|nghìn|ngàn|nghin|ngan|tỷ|ty|tr|k)';
const SPACED_MONEY_UNIT = `(?:triệu|trieu|nghìn|ngàn|nghin|ngan|tỷ|ty|tr|k|đồng|dong|vnđ|vnd|usd|eur|euros?|\\p{Sc}|${OTHER_CURRENCY_WORDS})`;

// Captures compound Vietnamese shorthand (`1tr5`, `2k5`, `1tỷ2`), standard numbers with optional currency prefix,
// spaced money unit, or ANY attached letter/symbol suffix (`50kg`, `50túi`, `199.000đồng`, `199000₫`, `250.000€`, `250k`, `50xyz`).
// Linear-time (no nested quantifiers, safe against ReDoS).
const FIGURE_SCAN_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:(?<compLead>\\d+)(?<compMul>${COMPOUND_MULTIPLIER})(?<compFrac>\\d{1,3})(?<compCur>đồng|dong|vnđ|vnd|đ|₫|d)?(?![\\p{L}\\p{N}_])|(?:(?<prefix>${CURRENCY_PREFIX})\\s*)?(?<num>${NUMBER_CORE})(?:\\s+(?<spaced>${SPACED_MONEY_UNIT})(?![\\p{L}\\p{N}_])|(?<attached>[\\p{L}\\p{Sc}%]+))?)`,
  'giu',
);

// Catches price/stock figures glued directly onto a preceding letter cue (`giá199k`, `còn50`) OR any letter-glued
// money/large number (`chỉ199k`, `chỉ199.000`) after item labels and reference codes have already been masked.
const ATTACHED_CUE_FIGURE_RE =
  /(?<![\p{L}\p{N}_])(?:(?:giá|gia|còn|con|tồn|ton)\d[\d.,]*(?:[\p{L}\p{Sc}%]+)?|[\p{L}]+(?:\d[\d.,]*(?:k|tr|triệu|trieu|nghìn|nghin|ngàn|ngan|tỷ|ty|đồng|dong|vnđ|vnd|usd|eur|euros?|đ|\p{Sc})|\d{4,}|\d{1,3}(?:[.,]\d{3})+))(?![\p{L}\p{N}_])/giu;

const NEXT_WORD_RE = /^\s+([\p{L}]+)/u;
const TRAILING_CURRENCY_RE = new RegExp(
  `^\\s*(vnđ|vnd|usd|eur|euros?|đồng|dong|đ|\\p{Sc}|${OTHER_CURRENCY_WORDS})(?![\\p{L}\\p{N}_])`,
  'iu',
);
const PER_UNIT_BEFORE_EXTRACT_RE =
  /(?<![\p{L}\p{N}_])(?:mỗi|moi|một|mot|1|per|theo|tính\s+theo|tinh\s+theo)\s+([\p{L}]+)(?:\s+(?:giá|gia|đơn\s+giá|don\s+gia|là|la|chỉ|chi|khoảng|khoang|tầm|tam|còn|con|:)){0,2}\s*$/iu;
const PRICE_UNIT_BEFORE_EXTRACT_RE =
  /(?<![\p{L}\p{N}_])(?:giá|gia|đơn\s+giá|don\s+gia)\s+([\p{L}]+)(?:\s+(?:là|la|chỉ|chi|:))?\s*$/iu;
const PRICE_QUALIFIER_WORDS = new Set([
  'ban', 'gan', 'nhat', 'hien', 'tai', 'niem', 'yet', 'goc', 'moi', 'cu', 'uu', 'dai', 'le', 'si', 'buon',
  'tham', 'khao', 'zalo', 'da', 'la', 'chi', 'khoang', 'tam', 'tu', 'ban', 'sale', 'tot', 're', 'cao', 'thap',
]);
const PRICE_BEFORE_PER_UNIT_ONE_RE = /(?:đ|₫|vnđ|vnd|đồng|dong|usd|eur|\$|(?:\d(?:k|tr|triệu|trieu|nghìn|nghin|ngàn|ngan)))\s*$/iu;
const PRICE_AFTER_PER_UNIT_ONE_RE =
  /^\s+[\p{L}]+\s+(?:(?:(?:giá|gia|đơn\s+giá|don\s+gia)(?:\s+(?:là|la|chỉ|chi|khoảng|khoang|tầm|tam|:))?|(?:là|la|chỉ|chi|:))\s*(?:(?:vnđ|vnd|usd|eur|\$|₫)\s*)?\d|(?:vnđ|vnd|usd|eur|\$|₫)\s*\d|\d[\d.,]*\s*(?:k|tr|triệu|trieu|nghìn|nghin|ngàn|ngan|tỷ|ty|vnđ|vnd|đồng|dong|usd|eur|đ|₫))/iu;
const PRICE_AFTER_UNIT_REST_RE =
  /^\s+(?:(?:(?:giá|gia|đơn\s+giá|don\s+gia)(?:\s+(?:là|la|chỉ|chi|khoảng|khoang|tầm|tam|:))?|(?:là|la|chỉ|chi|:))\s*(?:(?:vnđ|vnd|usd|eur|\$|₫)\s*)?\d|(?:vnđ|vnd|usd|eur|\$|₫)\s*\d|\d[\d.,]*\s*(?:k|tr|triệu|trieu|nghìn|nghin|ngàn|ngan|tỷ|ty|vnđ|vnd|đồng|dong|usd|eur|đ|₫))/iu;
const NUMERIC_SKU_RE = /^\d{3,40}$/;
const NUMERIC_SKU_CUE_BEFORE_RE = /(?:^|[\s,;.(])(?:mã|ma|sku)(?:\s+(?:sp|sản\s+phẩm|san\s+pham|hàng|hang))?\s*[:#-]?\s*$/iu;
const THOUSANDS_GROUPED_RE = /^-?[1-9]\d{0,2}(?:[.,]\d{3})+(?:[.,]\d+)?$/;

function normalizePreservingDiacritics(input: string): string {
  return input
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/[\p{Cc}]/gu, (ch) => (ch === '\n' ? '\n' : ' '));
}

function foldDiacritics(input: string): string {
  // Strip invisible Unicode format chars (`\p{Cf}`, e.g. ZWSP/bidi controls) so hidden marks cannot split words,
  // normalize line breaks to `\n` (preserving them as word/clause separators), and turn other control chars into spaces.
  return normalizePreservingDiacritics(input)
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

function tokenCandidates(raw: string): string[] {
  const trimmed = raw.trim();
  const out = new Set<string>();
  const push = (s: string) => {
    const c = canonicalNumber(s);
    if (c !== null) out.add(c);
  };
  if (/^-?[1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?$/.test(trimmed)) {
    // English/US thousands grouping (e.g. `5,000`, `12,500`, `$5,000`): never interpret comma-plus-3-digits
    // as a 1000x smaller decimal (so `5,000 túi` never matches `5` and `$5,000` never matches `$5`).
    push(trimmed.replaceAll(',', ''));
    return [...out];
  }
  if (/^-?[1-9]\d{0,2}(?:\.\d{3})+(?:,\d+)?$/.test(trimmed)) {
    // Vietnamese thousands grouping (e.g. `12.500`, `250.000`, `1.250.000`): never interpret dot-plus-3-digits
    // as a 1000x smaller decimal (so `12.500 túi` can never pass against `onHand = "12.5"`), while preserving
    // sub-1 decimals like `0.125` as decimal values rather than `125`.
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

const OTHER_CURRENCY_TAG_RE = new RegExp(`^(?:\\p{Sc}|${OTHER_CURRENCY_WORDS})$`, 'iu');

function currencyOfTag(tag: string | undefined): 'VND' | 'USD' | 'EUR' | 'OTHER' | null {
  if (!tag) return null;
  const lower = tag.trim().toLowerCase();
  if (lower === 'usd' || lower === '$') return 'USD';
  if (lower === 'eur' || lower === 'euro' || lower === 'euros' || lower === '€') return 'EUR';
  if (VND_CURRENCY_SUFFIXES.has(lower) || VND_ONLY_MULTIPLIERS.has(lower)) return 'VND';
  if (OTHER_CURRENCY_TAG_RE.test(lower)) return 'OTHER';
  return null;
}

type NonItemMoneyKind = 'none' | 'fee_or_deposit' | 'order_total';

function classifyNonItemMoneyContext(before: string, after: string): NonItemMoneyKind {
  const segment = before.split(/[,;.\n!?\uE000]/).at(-1) ?? '';
  if (segment.trim() === '') return 'none';
  if (MULTIPLIER_BEFORE_RE.test(segment)) return 'none';
  if (PER_UNIT_AFTER_RE.test(after)) return 'none';

  const segmentFolded = foldDiacritics(segment);
  if (INCLUDED_OR_FREE_FEE_RE.test(segmentFolded)) return 'none';

  // Refuse exemption if any stray price cue ("giá", "price") appears in the segment outside an explicit total phrase
  // ("tổng giá", "tổng báo giá", "báo giá tổng cộng"). Check order totals BEFORE `PRICE_CONTEXT_BEFORE_RE` so
  // "tổng giá 250.000đ" is classified as `order_total`, never as a unit price.
  const segmentWithoutTotalPhrase = segment.replace(QUOTE_TOTAL_PHRASE_RE, ' ');
  if (ANY_PRICE_WORD_RE.test(segmentWithoutTotalPhrase)) return 'none';

  const useDiacritics = HAS_VI_DIACRITICS_RE.test(segment);
  if (useDiacritics ? ORDER_TOTAL_DIACRITIC_RE.test(segment) : ORDER_TOTAL_FOLDED_RE.test(segmentFolded)) {
    return 'order_total';
  }
  if (PRICE_CONTEXT_BEFORE_RE.test(segment)) return 'none';
  if (useDiacritics ? FEE_OR_DEPOSIT_DIACRITIC_RE.test(segment) : FEE_OR_DEPOSIT_FOLDED_RE.test(segmentFolded)) {
    return 'fee_or_deposit';
  }
  return 'none';
}

const SERVICE_AVAILABLE_SUBJECT_BEFORE_RE =
  /\b(?:team|support|staff|agents?|we\s+(?:are|will\s+be)|we're|i\s+(?:am|will\s+be)|i'm|representative|specialist|advisor|consultant|hotline|helpdesk|office|appointment|appointments|slot|slots|schedule|time|times|meeting|call|session|booking|calendar|customer\s+service|service\s+desk|engineer|technician|doctor|dentist|stylist|therapist|manager|colleague|receptionist)\b/i;
const SERVICE_AVAILABLE_AFTER_RE =
  /^\s+(?:to\s+(?:help|assist|answer|chat|support|talk|serve|meet|call|speak|book|discuss)|for\s+(?:a\s+)?(?:call|meeting|chat|demo|consultation|appointment|booking|support|questions))\b/i;

function isServiceAvailabilityPhrase(text: string, matchStart: number, matchEnd: number, matchText: string): boolean {
  if (!/\b(?:un)?available\b/i.test(matchText)) return false;
  const segStart = text.lastIndexOf(',', matchStart) + 1;
  const before = text.slice(Math.max(segStart, matchStart - 48), matchStart);
  const after = text.slice(matchEnd, Math.min(text.length, matchEnd + 32));
  return SERVICE_AVAILABLE_SUBJECT_BEFORE_RE.test(before) || SERVICE_AVAILABLE_AFTER_RE.test(after);
}

/**
 * Deterministically detects affirmative unconditional stock-availability or quantity-guarantee promises in a draft reply.
 * Excludes directly negated disclaimers ("không đảm bảo còn hàng", "cannot guarantee availability"), service-team
 * availability ("Our team is always available to help"), and diacritic-distinct phrases ("chắc chắn con bạn sẽ thích").
 */
export function detectStockAvailabilityPromise(body: string): string | null {
  const normalized = normalizePreservingDiacritics(body);
  const folded = foldDiacritics(body);
  const hasDiacritics = HAS_VI_DIACRITICS_RE.test(normalized);

  for (const baseRe of UNAMBIGUOUS_STOCK_PROMISE_PATTERNS) {
    const re = new RegExp(baseRe.source, baseRe.flags);
    let m: RegExpExecArray | null;
    while ((m = re.exec(folded)) !== null) {
      const idx = m.index;
      const before = folded.slice(Math.max(0, idx - 48), idx);
      const clauseBefore = before.split(/[,;.\n!?]/).at(-1) ?? '';
      if (NEGATION_BEFORE_PROMISE_RE.test(clauseBefore)) continue;
      if (isServiceAvailabilityPhrase(folded, idx, idx + m[0].length, m[0])) continue;
      return m[0].trim().slice(0, 100);
    }
  }

  const bareSource = hasDiacritics ? normalized : folded;
  const bareRe = hasDiacritics
    ? new RegExp(BARE_CON_PROMISE_DIACRITIC_RE.source, BARE_CON_PROMISE_DIACRITIC_RE.flags)
    : new RegExp(BARE_CON_PROMISE_FOLDED_RE.source, BARE_CON_PROMISE_FOLDED_RE.flags);
  let bm: RegExpExecArray | null;
  while ((bm = bareRe.exec(bareSource)) !== null) {
    const idx = bm.index;
    const beforeFolded = foldDiacritics(bareSource.slice(Math.max(0, idx - 48), idx));
    const clauseBefore = beforeFolded.split(/[,;.\n!?]/).at(-1) ?? '';
    if (NEGATION_BEFORE_PROMISE_RE.test(clauseBefore)) continue;
    return bm[0].trim().slice(0, 100);
  }

  // Sentence-level bidirectional check: pair promise verb + stock availability phrase in either order within a
  // sentence (including across commas, e.g. "còn hàng ạ, em đảm bảo luôn nhé" or "It's in stock, guaranteed")
  // bounded by the 96-char span limit, evaluating negation/conditionals inside each match's own comma segment.
  const commaSegBefore = (s: string, pos: number): string => {
    const segStart = s.lastIndexOf(',', pos) + 1;
    return s.slice(Math.max(segStart, pos - 32), pos);
  };
  const rawSentences = normalized.split(/(?:[;\n!?]+|(?<!\d)\.(?!\d))+/);
  for (const rawSentence of rawSentences) {
    const trimmedRaw = rawSentence.trim();
    if (trimmedRaw === '') continue;
    const trimmed = foldDiacritics(trimmedRaw);
    const verbs: Array<{ text: string; start: number; end: number }> = [];
    for (const verbMatch of trimmed.matchAll(PROMISE_VERB_IN_CLAUSE_RE)) {
      const start = verbMatch.index ?? 0;
      const before = commaSegBefore(trimmed, start);
      if (NEGATION_BEFORE_PROMISE_RE.test(before)) continue;
      verbs.push({ text: verbMatch[0], start, end: start + verbMatch[0].length });
    }
    if (verbs.length === 0) continue;

    for (const am of trimmed.matchAll(AVAILABILITY_IN_CLAUSE_RE)) {
      const start = am.index ?? 0;
      const end = start + am[0].length;
      const before = commaSegBefore(trimmed, start);
      if (NEGATION_BEFORE_PROMISE_RE.test(before)) continue;
      if (CONDITIONAL_OR_QUESTION_BEFORE_STOCK_RE.test(before)) continue;
      if (isServiceAvailabilityPhrase(trimmed, start, end, am[0])) continue;
      const after = trimmed.slice(end, Math.min(trimmed.length, end + 24)).toLowerCase();
      if (/^co\s+san$/i.test(am[0]) && /^\s+(?:nhan\s+vien|tu\s+van|lich|mau|file|ban\s+ve|video|hinh|anh)\b/.test(after)) continue;
      for (const v of verbs) {
        const spanStart = Math.min(v.start, start);
        const spanEnd = Math.max(v.end, end);
        if (spanEnd - spanStart <= 96) {
          return trimmed.slice(spanStart, spanEnd).trim().slice(0, 100);
        }
      }
    }

    if (hasDiacritics) {
      for (const bmClause of trimmedRaw.matchAll(BARE_IN_STOCK_DIACRITIC_RE)) {
        const bStart = bmClause.index ?? 0;
        const bEnd = bStart + bmClause[0].length;
        const beforeBare = foldDiacritics(commaSegBefore(trimmedRaw, bStart));
        if (NEGATION_BEFORE_PROMISE_RE.test(beforeBare)) continue;
        if (CONDITIONAL_OR_QUESTION_BEFORE_STOCK_RE.test(beforeBare)) continue;
        for (const v of verbs) {
          const spanStart = Math.min(v.start, bStart);
          const spanEnd = Math.max(v.end, bEnd);
          if (spanEnd - spanStart <= 96) {
            return trimmedRaw.slice(spanStart, spanEnd).trim().slice(0, 100);
          }
        }
      }
    }
  }

  return null;
}

/** True when `body` contains explicit stock-availability, quantity-in-stock, or item unit-price phrasing. */
export function hasStockQuantityOrPriceCue(body: string): boolean {
  const folded = foldDiacritics(body);
  if (STOCK_CUE_RE.test(folded)) return true;
  if (!ITEM_PRICE_CUE_RE.test(folded)) return false;
  const idx = folded.search(ITEM_PRICE_CUE_RE);
  if (idx > 0) {
    const before = folded.slice(Math.max(0, idx - 32), idx);
    if (/(?:\b(?:tong\s+bao|phi|tong)\s+)$/i.test(before)) return false;
  }
  return true;
}

const maskLengthPreserving = (match: string): string => ' '.repeat(match.length);

function stripDurationRanges(text: string, items: readonly VerifiedReplyItemSource[]): string {
  const itemUnits = new Set(items.map((i) => foldDiacritics(i.unit).trim().toLowerCase()).filter(Boolean));
  const allowedUnits = [...DURATION_UNITS].filter((u) => !itemUnits.has(foldDiacritics(u).toLowerCase()));
  if (allowedUnits.length === 0) return text;
  const re = new RegExp(
    `(?<![\\p{L}\\p{N}_])\\d+(?:[.,]\\d+)?\\s*[-–]\\s*\\d+(?:[.,]\\d+)?\\s*(?:${allowedUnits.map(escapeRegExp).join('|')})(?![\\p{L}\\p{N}_])`,
    'giu',
  );
  return text.replace(re, maskLengthPreserving);
}

function stripShortDatesWithCue(text: string, items: readonly VerifiedReplyItemSource[]): string {
  // Exclude all known quantity units + catalog item units so ranges like "bên em giao 10-12 cuộn" are never masked as dates.
  const unitParts = new Set<string>(QUANTITY_UNITS);
  for (const item of items) {
    const u = normalizePreservingDiacritics(item.unit).trim().toLowerCase();
    if (u !== '') {
      unitParts.add(u);
      unitParts.add(foldDiacritics(u));
    }
  }
  const unitAlternation = [...unitParts].map(escapeRegExp).join('|');
  const re = new RegExp(
    `(?<![\\p{L}\\p{N}_-])(?:ngày|ngay|day|date|giao|hẹn|hen|nhận|nhan|trước|truoc)\\s+(?:0?[1-9]|[12]\\d|3[01])[/-](?:0?[1-9]|1[0-2])(?![\\p{L}\\p{N}_]|[.,]\\d|\\s*(?:${SHORT_DATE_MONEY_UNITS}|${unitAlternation})(?![\\p{L}\\p{N}_]))`,
    'giu',
  );
  return text.replace(re, maskLengthPreserving);
}

function stripNonFigureTokens(text: string, items: readonly VerifiedReplyItemSource[] = []): string {
  const itemUnitsFolded = new Set(items.map((i) => foldDiacritics(i.unit).trim().toLowerCase()).filter(Boolean));
  const maskUnlessPriceCue = (match: string, offset: number, full: string): string => {
    const before = full.slice(Math.max(0, offset - 32), offset);
    if (PRICE_CONTEXT_BEFORE_RE.test(before)) return match;
    return maskLengthPreserving(match);
  };
  const maskClockTimeUnlessStock = (match: string, offset: number, full: string): string => {
    // Keep unaccented `<n> gio` when it follows a stock cue ("Coc con 20 gio a") or when an item is sold by `giỏ`.
    if (/(?<![\p{L}\p{N}_])gio(?![\p{L}\p{N}_])/iu.test(match)) {
      if (itemUnitsFolded.has('gio')) return match;
      const before = full.slice(Math.max(0, offset - 32), offset);
      if (STOCK_CONTEXT_BEFORE_RE.test(before)) return match;
    }
    return maskLengthPreserving(match);
  };
  let step1 = text
    .replace(URL_RE, maskLengthPreserving)
    .replace(UUID_RE, maskLengthPreserving)
    .replace(ISO_DATE_RE, maskLengthPreserving)
    .replace(FULL_DMY_DATE_RE, maskLengthPreserving);
  return stripShortDatesWithCue(stripDurationRanges(step1, items), items)
    .replace(YEAR_WITH_CUE_RE, maskLengthPreserving)
    .replace(CLOCK_TIME_RE, maskLengthPreserving)
    .replace(VN_CLOCK_TIME_RE, maskClockTimeUnlessStock)
    .replace(CUED_HOTLINE_OR_ACCOUNT_RE, maskUnlessPriceCue)
    .replace(VN_HOTLINE_SHORT_RE, maskUnlessPriceCue)
    .replace(VN_PHONE_RE, maskLengthPreserving)
    .replace(REF_CODE_RE, maskLengthPreserving)
    .replace(KEYCAP_EMOJI_RE, maskLengthPreserving);
}

interface MentionSpan {
  item: VerifiedReplyItemSource;
  start: number;
  end: number;
}

function runMentionPass(
  maskedInput: string,
  groups: ReadonlyArray<{ literal: string; items: VerifiedReplyItemSource[] }>,
  useDiacritics: boolean,
): { maskedText: string; spans: MentionSpan[] } {
  const sortedGroups = [...groups].sort((a, b) => b.literal.length - a.literal.length);
  let maskedText = maskedInput;
  const spans: MentionSpan[] = [];
  const boundaryBefore = useDiacritics ? '(?<![\\p{L}\\p{N}_])' : '(?<![a-z0-9_])';
  const boundaryAfter = useDiacritics ? '(?![\\p{L}\\p{N}_])' : '(?![a-z0-9_])';

  for (const group of sortedGroups) {
    const re = new RegExp(`${boundaryBefore}${escapeRegExp(group.literal)}${boundaryAfter}`, useDiacritics ? 'giu' : 'gi');
    const matches: Array<{ start: number; end: number }> = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(maskedText)) !== null) {
      matches.push({ start: m.index, end: m.index + m[0].length });
    }
    if (matches.length === 0) continue;
    for (const match of matches) {
      for (const item of group.items) {
        spans.push({ item, start: match.start, end: match.end });
      }
    }
    let next = maskedText;
    for (const match of matches) {
      next = next.slice(0, match.start) + ITEM_SENTINEL.repeat(match.end - match.start) + next.slice(match.end);
    }
    maskedText = next;
  }

  return { maskedText, spans };
}

/**
 * Builds a lowercase (and optionally diacritic-folded) search string alongside per-code-unit index maps back to
 * `normalized`, so characters whose length changes under folding or lowercasing (such as emoji variation selectors
 * U+FE0F, keycap combining marks U+20E3, or Turkish `İ`) never shift mention span offsets.
 */
function buildMappedSearchText(
  normalized: string,
  fold: boolean,
): { text: string; startMap: number[]; endMap: number[] } {
  let text = '';
  const startMap: number[] = [];
  const endMap: number[] = [];
  for (let i = 0; i < normalized.length; ) {
    const cp = normalized.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const step = ch.length;
    const mapped = fold
      ? ch.replace(/đ/g, 'd').replace(/Đ/g, 'D').normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase()
      : ch.toLowerCase();
    if (mapped.length > 0) {
      text += mapped;
      for (let j = 0; j < mapped.length; j += 1) {
        startMap.push(i);
        endMap.push(i + step);
      }
    }
    i += step;
  }
  return { text, startMap, endMap };
}

function mapSpansToNormalized(
  rawSpans: readonly MentionSpan[],
  startMap: readonly number[],
  endMap: readonly number[],
): MentionSpan[] {
  const mapped: MentionSpan[] = [];
  for (const s of rawSpans) {
    if (s.end <= s.start || s.start < 0 || s.end > endMap.length) continue;
    const origStart = startMap[s.start];
    const origEnd = endMap[s.end - 1];
    if (origStart !== undefined && origEnd !== undefined && origEnd > origStart) {
      mapped.push({ item: s.item, start: origStart, end: origEnd });
    }
  }
  return mapped;
}

/**
 * Finds active catalog item mention spans in `text` using longest-first non-overlapping matching:
 * - Preserves Vietnamese diacritics on single-word names when `text` contains diacritics (preventing "Bàn" <-> "bạn"
 *   and "Cốc" <-> "cọc").
 * - Runs a secondary diacritic-folded pass for multi-word item names (>= 6 chars) on remaining unmasked text so mixed
 *   replies like "Tra xanh huu co giá 250.000đ" still detect un-cited multi-word catalog items.
 * - Maps all match offsets back to `normalized` coordinates via `buildMappedSearchText` so emoji variation selectors
 *   (U+FE0F) or keycap marks (U+20E3) can never shift spans over preceding figures.
 * - Masks each matched longer label before checking shorter labels so a prefix item ("Cà phê Arabica") never falsely
 *   triggers inside a cited longer item ("Cà phê Arabica 500g"), while preserving all items sharing the exact same label.
 */
function findMentionedItemSpans(text: string, items: readonly VerifiedReplyItemSource[]): MentionSpan[] {
  if (items.length === 0) return [];
  const normalized = normalizePreservingDiacritics(text);
  const useDiacritics = HAS_VI_DIACRITICS_RE.test(normalized);
  const pass1Mapped = buildMappedSearchText(normalized, !useDiacritics);

  const primaryGroups = new Map<string, { literal: string; items: VerifiedReplyItemSource[] }>();
  const addTo = (
    map: Map<string, { literal: string; items: VerifiedReplyItemSource[] }>,
    key: string,
    item: VerifiedReplyItemSource,
  ) => {
    const existing = map.get(key);
    if (existing) {
      if (!existing.items.some((i) => i.id === item.id)) existing.items.push(item);
    } else {
      map.set(key, { literal: key, items: [item] });
    }
  };

  for (const item of items) {
    const cleanName = normalizePreservingDiacritics(item.name).trim();
    if (cleanName.length >= 2 && /\p{L}/u.test(cleanName)) {
      const nameKey = useDiacritics ? cleanName.toLowerCase() : foldDiacritics(cleanName).trim().toLowerCase();
      if (nameKey.length >= 2 && (useDiacritics || /[a-z]/.test(nameKey))) addTo(primaryGroups, nameKey, item);
    }
    const cleanSku = normalizePreservingDiacritics(item.sku).trim();
    if (cleanSku.length >= 2 && /\p{L}/u.test(cleanSku)) {
      const skuFolded = foldDiacritics(cleanSku).trim().toLowerCase();
      if (skuFolded.length >= 2 && /[a-z]/.test(skuFolded)) addTo(primaryGroups, skuFolded, item);
      if (useDiacritics) {
        const skuUnfolded = cleanSku.toLowerCase();
        if (skuUnfolded !== skuFolded && skuUnfolded.length >= 2) addTo(primaryGroups, skuUnfolded, item);
      }
    }
  }

  const pass1 = runMentionPass(pass1Mapped.text, [...primaryGroups.values()], useDiacritics);
  const pass1NormSpans = mapSpansToNormalized(pass1.spans, pass1Mapped.startMap, pass1Mapped.endMap);
  const spans: MentionSpan[] = [...pass1NormSpans];
  let currentMasked = maskMentionSpans(normalized, pass1NormSpans);

  // Match purely numeric SKUs (e.g. barcodes `8934567`) only when immediately preceded by `mã`/`SKU` so they are
  // recognized as item mentions and masked before figure extraction without interfering with normal prices/quantities.
  const numericSkuGroups = new Map<string, VerifiedReplyItemSource[]>();
  for (const item of items) {
    const cleanSku = normalizePreservingDiacritics(item.sku).trim();
    if (NUMERIC_SKU_RE.test(cleanSku)) {
      const list = numericSkuGroups.get(cleanSku);
      if (list) {
        if (!list.some((i) => i.id === item.id)) list.push(item);
      } else {
        numericSkuGroups.set(cleanSku, [item]);
      }
    }
  }
  if (numericSkuGroups.size > 0) {
    const sortedNumericSkus = [...numericSkuGroups.entries()].sort((a, b) => b[0].length - a[0].length);
    for (const [sku, skuItems] of sortedNumericSkus) {
      const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(sku)}(?![\\p{L}\\p{N}_])`, 'gu');
      const matches: Array<{ start: number; end: number }> = [];
      let m: RegExpExecArray | null;
      while ((m = re.exec(currentMasked)) !== null) {
        const beforeSku = normalized.slice(Math.max(0, m.index - 24), m.index);
        if (NUMERIC_SKU_CUE_BEFORE_RE.test(beforeSku)) {
          matches.push({ start: m.index, end: m.index + m[0].length });
        }
      }
      if (matches.length === 0) continue;
      for (const match of matches) {
        for (const item of skuItems) spans.push({ item, start: match.start, end: match.end });
      }
      for (const match of matches) {
        currentMasked = currentMasked.slice(0, match.start) + ITEM_SENTINEL.repeat(match.end - match.start) + currentMasked.slice(match.end);
      }
    }
  }

  // Secondary folded pass for multi-word names when text mixes unaccented product names with accented Vietnamese text.
  if (useDiacritics) {
    const multiWordFoldedGroups = new Map<string, { literal: string; items: VerifiedReplyItemSource[] }>();
    for (const item of items) {
      const cleanName = normalizePreservingDiacritics(item.name).trim();
      if (cleanName.length >= 6 && /\s/.test(cleanName)) {
        const foldedKey = foldDiacritics(cleanName).trim().toLowerCase();
        if (foldedKey.length >= 6 && /[a-z]/.test(foldedKey)) addTo(multiWordFoldedGroups, foldedKey, item);
      }
    }
    if (multiWordFoldedGroups.size > 0) {
      const pass2Mapped = buildMappedSearchText(currentMasked, true);
      const pass2 = runMentionPass(pass2Mapped.text, [...multiWordFoldedGroups.values()], false);
      spans.push(...mapSpansToNormalized(pass2.spans, pass2Mapped.startMap, pass2Mapped.endMap));
    }
  }

  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  return spans;
}

function findMentionedItems(text: string, items: readonly VerifiedReplyItemSource[]): VerifiedReplyItemSource[] {
  const seen = new Set<string>();
  const out: VerifiedReplyItemSource[] = [];
  for (const span of findMentionedItemSpans(text, items)) {
    if (!seen.has(span.item.id)) {
      seen.add(span.item.id);
      out.push(span.item);
    }
  }
  return out;
}

function maskMentionSpans(text: string, spans: readonly MentionSpan[]): string {
  if (spans.length === 0) return text;
  let out = text;
  for (const span of spans) {
    if (span.start >= 0 && span.end <= out.length && span.end > span.start) {
      out = out.slice(0, span.start) + ITEM_SENTINEL.repeat(span.end - span.start) + out.slice(span.end);
    }
  }
  return out;
}

function unitMatchesItem(item: VerifiedReplyItemSource, explicitUnit: string | null): boolean {
  if (explicitUnit === null) return true;
  const itemClean = normalizePreservingDiacritics(item.unit).trim().toLowerCase();
  if (itemClean === '') return true;
  const figClean = normalizePreservingDiacritics(explicitUnit).trim().toLowerCase();
  if (HAS_VI_DIACRITICS_RE.test(itemClean) && HAS_VI_DIACRITICS_RE.test(figClean)) {
    return figClean === itemClean;
  }
  return foldDiacritics(figClean) === foldDiacritics(itemClean);
}

function matchesPriceOnItem(
  item: VerifiedReplyItemSource,
  candidates: readonly string[],
  explicitCurrency: 'VND' | 'USD' | 'EUR' | 'OTHER' | null,
  explicitUnit: string | null,
  orderQtyContext?: { qty: DecimalValue; unit: string | null; multiply: boolean } | null,
): boolean {
  if (item.lastSoldPrice === null) return false;
  if (!unitMatchesItem(item, explicitUnit)) return false;
  if (orderQtyContext && explicitUnit === null && orderQtyContext.unit !== null) {
    if (!unitMatchesItem(item, orderQtyContext.unit)) return false;
  }
  let expectedRaw = item.lastSoldPrice;
  if (orderQtyContext && orderQtyContext.multiply && !orderQtyContext.qty.eq(1) && explicitUnit === null) {
    try {
      expectedRaw = orderQtyContext.qty.times(new Decimal(item.lastSoldPrice)).toFixed();
    } catch {
      return false;
    }
  }
  const expected = canonicalNumber(expectedRaw);
  if (expected === null || !candidates.includes(expected)) return false;
  if (explicitCurrency !== null) {
    const itemCur = item.currency?.trim().toUpperCase() ?? null;
    if (itemCur !== null && itemCur !== explicitCurrency) return false;
  }
  return true;
}

function matchesStockOnItem(
  item: VerifiedReplyItemSource,
  candidates: readonly string[],
  explicitUnit: string | null,
  rawToken?: string,
): boolean {
  if (!unitMatchesItem(item, explicitUnit)) return false;
  const expected = canonicalNumber(item.onHand);
  if (expected === null) return false;
  if (candidates.includes(expected)) return true;
  // Allow an exact 3-decimal fractional stock reading (`12.125` / `12,125`) ONLY when the item's own canonical `onHand`
  // actually carries 3+ fractional digits (so `12.500` still never matches `12.5`, and `5,000` never matches `5`).
  if (rawToken && /^-?\d+\.\d{3,}$/.test(expected)) {
    const numOnly = rawToken.trim().match(/^-?\d{1,3}[.,]\d{3}$/)?.[0];
    if (numOnly && canonicalNumber(numOnly.replace(',', '.')) === expected) {
      return true;
    }
  }
  return false;
}

function isPositiveStock(item: VerifiedReplyItemSource): boolean {
  try {
    return new Decimal(item.onHand).gt(0);
  } catch {
    return false;
  }
}

function isZeroOrLessStock(item: VerifiedReplyItemSource): boolean {
  try {
    return new Decimal(item.onHand).lte(0);
  } catch {
    return false;
  }
}

interface ExtractedFigure {
  raw: string;
  /** Numeric core without attached unit suffix (e.g. `12.125` for `12.125kg`). */
  numPart?: string;
  start: number;
  end: number;
  kind: 'price' | 'stock' | 'order_qty' | 'in_stock_claim' | 'out_of_stock_claim' | 'bare' | 'unrecognized';
  candidates: string[];
  explicitCurrency: 'VND' | 'USD' | 'EUR' | 'OTHER' | null;
  explicitUnit: string | null;
  /** True when explicitly worded as a per-unit price (`đơn giá`, `giá bán`, `mỗi <unit>`, `/túi`) so an earlier order qty never multiplies it. */
  isUnitPriceCue: boolean;
  nonItemMoneyKind: NonItemMoneyKind;
  thousandsGrouped: boolean;
  largeBareNumber: boolean;
  /** True when the figure/token was triggered by an explicit price/stock cue (used to avoid false-blocking ordinary uncited replies like "cách 5km"). */
  cueDriven: boolean;
}

interface MultiWordItemUnit {
  raw: string;
  lower: string;
  folded: string;
  wordCount: number;
}

function buildMultiWordItemUnits(items: readonly VerifiedReplyItemSource[]): MultiWordItemUnit[] {
  const seen = new Set<string>();
  const out: MultiWordItemUnit[] = [];
  for (const item of items) {
    const clean = normalizePreservingDiacritics(item.unit).trim();
    if (!/\s/.test(clean)) continue;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    const wordCount = lower.split(/\s+/).filter(Boolean).length;
    if (wordCount >= 2 && wordCount <= 6) {
      out.push({ raw: clean, lower, folded: foldDiacritics(lower), wordCount });
    }
  }
  out.sort((a, b) => b.raw.length - a.raw.length);
  return out;
}

function matchMultiWordUnitAtStart(
  text: string,
  multiWordUnits: readonly MultiWordItemUnit[],
): { raw: string; length: number } | null {
  if (multiWordUnits.length === 0 || text === '') return null;
  for (const u of multiWordUnits) {
    const m = new RegExp(`^([\\p{L}\\p{N}]+(?:\\s+[\\p{L}\\p{N}]+){${u.wordCount - 1}})(?![\\p{L}\\p{N}_])`, 'iu').exec(text);
    if (!m?.[1]) continue;
    const cand = m[1];
    const candLower = normalizePreservingDiacritics(cand).trim().toLowerCase();
    if (candLower === u.lower) return { raw: cand, length: cand.length };
    if (!(HAS_VI_DIACRITICS_RE.test(u.lower) && HAS_VI_DIACRITICS_RE.test(candLower)) && foldDiacritics(candLower) === u.folded) {
      return { raw: cand, length: cand.length };
    }
  }
  return null;
}

function matchMultiWordUnitAtEnd(
  text: string,
  leadRe: RegExp,
  multiWordUnits: readonly MultiWordItemUnit[],
): string | null {
  if (multiWordUnits.length === 0 || text.trim() === '') return null;
  const trimmed = text.trimEnd();
  for (const u of multiWordUnits) {
    const m = new RegExp(`([\\p{L}\\p{N}]+(?:\\s+[\\p{L}\\p{N}]+){${u.wordCount - 1}})$`, 'iu').exec(trimmed);
    if (!m?.[1]) continue;
    const cand = m[1];
    const candLower = normalizePreservingDiacritics(cand).trim().toLowerCase();
    const matchesUnit =
      candLower === u.lower ||
      (!(HAS_VI_DIACRITICS_RE.test(u.lower) && HAS_VI_DIACRITICS_RE.test(candLower)) && foldDiacritics(candLower) === u.folded);
    if (!matchesUnit) continue;
    const prefix = trimmed.slice(0, m.index);
    if (leadRe.test(prefix)) return cand;
  }
  return null;
}

const PER_UNIT_BEFORE_TRAILING_QUALS_RE =
  /(?:\s+(?:giá|gia|đơn\s+giá|don\s+gia|là|la|chỉ|chi|khoảng|khoang|tầm|tam|còn|con|:)){0,2}\s*$/iu;
const PER_UNIT_BEFORE_LEAD_RE = /(?<![\p{L}\p{N}_])(?:mỗi|moi|một|mot|1|per|theo|tính\s+theo|tinh\s+theo)\s+$/iu;
const PRICE_UNIT_BEFORE_TRAILING_QUALS_RE = /(?:\s+(?:là|la|chỉ|chi|:))?\s*$/iu;
const PRICE_UNIT_BEFORE_LEAD_RE = /(?<![\p{L}\p{N}_])(?:giá|gia|đơn\s+giá|don\s+gia)\s+$/iu;

function extractPerUnitBefore(
  before: string,
  itemUnits: ReadonlySet<string>,
  itemUnitsFolded: ReadonlySet<string>,
  multiWordUnits: readonly MultiWordItemUnit[] = [],
): string | null {
  // Collapse masked item sentinels inside the comma segment so leading units placed BEFORE the item name
  // ("Mỗi thùng Cà phê Arabica 500g giá 250.000đ ạ") are still captured and checked against the item's unit.
  const commaSeg = (before.split(/[,;.\n!?]/).at(-1) ?? '').replace(/\uE000+/g, ' ').replace(/\s+/g, ' ');
  if (commaSeg.trim() !== '') {
    if (multiWordUnits.length > 0) {
      const stripped = commaSeg.replace(PER_UNIT_BEFORE_TRAILING_QUALS_RE, '');
      const mw = matchMultiWordUnitAtEnd(stripped, PER_UNIT_BEFORE_LEAD_RE, multiWordUnits);
      if (mw) return mw;
    }
    const m = PER_UNIT_BEFORE_EXTRACT_RE.exec(commaSeg);
    if (m?.[1]) {
      const raw = m[1].trim();
      const lower = raw.toLowerCase();
      const folded = foldDiacritics(raw).toLowerCase();
      if (itemUnits.has(lower) || itemUnitsFolded.has(folded) || QUANTITY_UNITS.has(lower) || QUANTITY_UNITS.has(folded)) {
        return raw;
      }
      if (!isNonUnitFollowWord(raw) && !DURATION_UNITS.has(lower) && !DURATION_UNITS.has(folded)) {
        return raw;
      }
    }
  }
  const seg = before.split(/[,;.\n!?\uE000]/).at(-1) ?? '';
  if (seg.trim() === '') return null;
  if (multiWordUnits.length > 0) {
    const stripped = seg.replace(PRICE_UNIT_BEFORE_TRAILING_QUALS_RE, '');
    const mw = matchMultiWordUnitAtEnd(stripped, PRICE_UNIT_BEFORE_LEAD_RE, multiWordUnits);
    if (mw) return mw;
  }
  const pm = PRICE_UNIT_BEFORE_EXTRACT_RE.exec(seg);
  if (pm?.[1]) {
    const raw = pm[1].trim();
    const lower = raw.toLowerCase();
    const folded = foldDiacritics(raw).toLowerCase();
    if (itemUnits.has(lower) || itemUnitsFolded.has(folded) || QUANTITY_UNITS.has(lower) || QUANTITY_UNITS.has(folded)) {
      return raw;
    }
    if (!isNonUnitFollowWord(raw) && !PRICE_QUALIFIER_WORDS.has(folded) && !DURATION_UNITS.has(lower) && !DURATION_UNITS.has(folded)) {
      return raw;
    }
  }
  return null;
}

function isNonUnitFollowWord(word: string): boolean {
  const lower = word.trim().toLowerCase();
  const folded = foldDiacritics(word).trim().toLowerCase();
  return NON_UNIT_FOLLOW_WORDS.has(lower) || NON_UNIT_FOLLOW_WORDS.has(folded);
}

const PER_UNIT_SLASH_LEAD_RE = /^\s*\/\s*(?:1\s+)?/iu;
const PER_UNIT_WORD_LEAD_RE = /^\s*(?:(?:cho\s+)?(?:một|mot|mỗi|moi|1)|per|each)\s+/iu;
const PER_UNIT_ONE_LEAD_RE = /^\s*1\s+/iu;

function extractPerUnitAfter(
  after: string,
  itemUnits: ReadonlySet<string>,
  itemUnitsFolded: ReadonlySet<string>,
  multiWordUnits: readonly MultiWordItemUnit[] = [],
): string | null {
  // Any unit after `/` or `/1 ` (preferring full multi-word cited item units like `/hộp lớn` before single-word fallback).
  const slashLead = PER_UNIT_SLASH_LEAD_RE.exec(after);
  if (slashLead) {
    const rest = after.slice(slashLead[0].length);
    const mw = matchMultiWordUnitAtStart(rest, multiWordUnits);
    if (mw) return mw.raw;
    const single = /^([\p{L}]+)(?![\p{L}\p{N}_])/iu.exec(rest);
    if (single?.[1]) {
      const raw = single[1].trim();
      if (!isNonUnitFollowWord(raw) || itemUnits.has(raw.toLowerCase()) || itemUnitsFolded.has(foldDiacritics(raw).toLowerCase())) {
        return raw;
      }
    }
  }
  // After `một`/`per`, prefer full multi-word cited item units, else treat any non-particle/non-duration word as explicit unit.
  const wordLead = PER_UNIT_WORD_LEAD_RE.exec(after);
  if (wordLead) {
    const rest = after.slice(wordLead[0].length);
    const mw = matchMultiWordUnitAtStart(rest, multiWordUnits);
    if (mw) return mw.raw;
    const single = /^([\p{L}]+)(?![\p{L}\p{N}_])/iu.exec(rest);
    if (single?.[1]) {
      const raw = single[1].trim();
      const lower = raw.toLowerCase();
      const folded = foldDiacritics(raw).toLowerCase();
      if (itemUnits.has(lower) || itemUnitsFolded.has(folded) || QUANTITY_UNITS.has(lower) || QUANTITY_UNITS.has(folded)) {
        return raw;
      }
      if (!isNonUnitFollowWord(raw) && !DURATION_UNITS.has(lower) && !DURATION_UNITS.has(folded)) {
        return raw;
      }
    }
  }
  // After `1 <unit>` directly following a price ("250.000đ 1 túi", "250.000đ 1 hộp lớn"), accept known quantity/item units.
  const oneLead = PER_UNIT_ONE_LEAD_RE.exec(after);
  if (oneLead) {
    const rest = after.slice(oneLead[0].length);
    const mw = matchMultiWordUnitAtStart(rest, multiWordUnits);
    if (mw) return mw.raw;
    const single = /^([\p{L}]+)(?![\p{L}\p{N}_])/iu.exec(rest);
    if (single?.[1]) {
      const raw = single[1].trim();
      const lower = raw.toLowerCase();
      const folded = foldDiacritics(raw).toLowerCase();
      if (itemUnits.has(lower) || itemUnitsFolded.has(folded) || QUANTITY_UNITS.has(lower) || QUANTITY_UNITS.has(folded)) {
        return raw;
      }
    }
  }
  return null;
}

function isDurationUnitWord(wordLower: string, wordFolded: string, clauseHasDiacritics: boolean): boolean {
  if (clauseHasDiacritics) {
    return DURATION_UNITS_DIACRITIC.has(wordLower);
  }
  return DURATION_UNITS_FOLDED.has(wordFolded);
}

function extractFiguresFromClause(
  clause: string,
  items: readonly VerifiedReplyItemSource[],
  precomputedSpans?: readonly MentionSpan[],
): ExtractedFigure[] {
  const itemUnits = new Set(items.map((i) => normalizePreservingDiacritics(i.unit).trim().toLowerCase()).filter(Boolean));
  const itemUnitsFolded = new Set(items.map((i) => foldDiacritics(i.unit).trim().toLowerCase()).filter(Boolean));
  const multiWordItemUnits = buildMultiWordItemUnits(items);
  const spans = precomputedSpans ?? findMentionedItemSpans(clause, items);
  const cleaned = stripNonFigureTokens(maskMentionSpans(clause, spans), items);
  const clauseHasDiacritics = HAS_VI_DIACRITICS_RE.test(cleaned);
  const out: ExtractedFigure[] = [];

  let skipUntil = 0;
  for (const match of cleaned.matchAll(FIGURE_SCAN_RE)) {
    const raw = match[0];
    const idx = match.index ?? 0;
    if (idx < skipUntil) continue;
    const end = idx + raw.length;
    const before = cleaned.slice(Math.max(0, idx - 64), idx);
    const after = cleaned.slice(end, Math.min(cleaned.length, end + 64));
    const trailingCurrencyMatch = TRAILING_CURRENCY_RE.exec(after);
    const trailingCurrency = trailingCurrencyMatch ? currencyOfTag(trailingCurrencyMatch[1]) : null;
    const afterWithoutTrailingCur = trailingCurrencyMatch ? after.slice(trailingCurrencyMatch[0].length) : after;
    const perUnitAfter = extractPerUnitAfter(afterWithoutTrailingCur, itemUnits, itemUnitsFolded, multiWordItemUnits);
    const perUnitBefore = extractPerUnitBefore(before, itemUnits, itemUnitsFolded, multiWordItemUnits);
    const priceExplicitUnit = perUnitAfter ?? perUnitBefore;
    // Any explicit per-unit form (`/túi`, `/1 túi`, `một túi`, `mỗi thùng`, `đ/túi`) immediately disqualifies non-item fee/total exemption.
    const nonItemMoneyKind: NonItemMoneyKind = priceExplicitUnit === null ? classifyNonItemMoneyContext(before, afterWithoutTrailingCur) : 'none';
    const isUnitPriceCue =
      priceExplicitUnit !== null ||
      UNIT_PRICE_CUE_BEFORE_RE.test(before) ||
      (nonItemMoneyKind !== 'order_total' && PRICE_CONTEXT_BEFORE_RE.test(before));

    // Compound Vietnamese shorthand (e.g. `1tr5` = 1,500,000, `2k5` = 2,500).
    if (match.groups?.compLead && match.groups?.compMul && match.groups?.compFrac) {
      const mulLower = match.groups.compMul.toLowerCase();
      const scale = MULTIPLIER_SCALE.get(mulLower);
      if (!scale) continue;
      const val = scaleDecimal(`${match.groups.compLead}.${match.groups.compFrac}`, scale);
      if (val !== null) {
        out.push({
          raw,
          start: idx,
          end,
          kind: 'price',
          candidates: [val],
          explicitCurrency: currencyOfTag(match.groups.compCur) ?? trailingCurrency ?? currencyOfTag(mulLower),
          explicitUnit: priceExplicitUnit,
          isUnitPriceCue,
          nonItemMoneyKind,
          thousandsGrouped: false,
          largeBareNumber: false,
          cueDriven: true,
        });
      }
      continue;
    }

    const numPart = match.groups?.num;
    if (!numPart) continue;
    const prefix = match.groups?.prefix;
    const spaced = match.groups?.spaced;
    const attached = match.groups?.attached;

    // If a matched number ends directly before another digit or decimal/thousands group (e.g. malformed `250.0000đ`
    // where `NUMBER_CORE` matched only `250.000` leaving `0đ`), OR an attached/spaced suffix is immediately glued
    // to trailing digits (`1tr250k`, `12kg500`, `$1k5`), consume the full glued token and fail closed as cue-driven
    // `unrecognized` so a leading prefix can never verify on its own.
    const hasGluedTrailingDigits =
      (attached === undefined && spaced === undefined && /^(?:\d|[.,]\d)/.test(after)) ||
      ((attached !== undefined || spaced !== undefined) && /^\d/.test(after));
    if (hasGluedTrailingDigits) {
      const fullMalformed = cleaned.slice(idx).match(/^[^\s,;!?]+/)?.[0] ?? raw;
      skipUntil = idx + fullMalformed.length;
      out.push({
        raw: fullMalformed,
        start: idx,
        end: skipUntil,
        kind: 'unrecognized',
        candidates: [],
        explicitCurrency: null,
        explicitUnit: null,
        isUnitPriceCue: false,
        nonItemMoneyKind: 'none',
        thousandsGrouped: false,
        largeBareNumber: false,
        cueDriven: true,
      });
      continue;
    }

    const thousandsGrouped = THOUSANDS_GROUPED_RE.test(numPart.trim());

    const suffix = spaced ?? attached;
    const suffixLower = suffix?.trim().toLowerCase();
    const suffixFolded = suffix ? foldDiacritics(suffix).trim().toLowerCase() : undefined;
    const nextWord = NEXT_WORD_RE.exec(after)?.[1];

    // 1. Price token: currency prefix, money/multiplier suffix, compound `<multiplier><currency>` suffix (`199kđ`,
    // `199kvnd`, `199trđ`, `199nghìnđồng`), or VND/USD/EUR currency suffix (including `₫`).
    // Single-letter `m` when an item is sold in meters (`unit: 'm'`) is a stock quantity, not millions.
    const isMeterItemUnit = attached !== undefined && suffixLower === 'm' && (itemUnits.has('m') || itemUnitsFolded.has('m'));
    const compoundMoneyMatch = suffixLower ? COMPOUND_MONEY_SUFFIX_RE.exec(suffixLower) : null;
    const mulScale = compoundMoneyMatch?.[1]
      ? MULTIPLIER_SCALE.get(compoundMoneyMatch[1].toLowerCase())
      : suffixLower && !isMeterItemUnit
        ? MULTIPLIER_SCALE.get(suffixLower)
        : undefined;
    const isCurrencySuffix =
      compoundMoneyMatch !== null ||
      (suffixLower !== undefined && currencyOfTag(suffixLower) !== null);
    if (prefix !== undefined || mulScale !== undefined || isCurrencySuffix) {
      // Prefer any explicit currency code/symbol (prefix, compound currency suffix, non-multiplier suffix, or
      // trailing currency after a multiplier like `250 nghìn USD`) BEFORE inferring VND from a multiplier word.
      const explicitSuffixCurrency = compoundMoneyMatch
        ? currencyOfTag(compoundMoneyMatch[2])
        : suffixLower && !VND_ONLY_MULTIPLIERS.has(suffixLower)
          ? currencyOfTag(suffix)
          : null;
      const inferredMultiplierCurrency = compoundMoneyMatch
        ? currencyOfTag(compoundMoneyMatch[1])
        : currencyOfTag(suffix);
      const rawExplicitCurrency =
        currencyOfTag(prefix) ??
        explicitSuffixCurrency ??
        trailingCurrency ??
        inferredMultiplierCurrency;
      // Fail closed on unrecognized foreign currencies (`20 đô`, `£20`, `20 yên`, `20 baht`) so they never verify
      // against VND/USD/EUR records by skipping currency comparison.
      if (rawExplicitCurrency === 'OTHER') {
        out.push({
          raw,
          start: idx,
          end,
          kind: 'unrecognized',
          candidates: [],
          explicitCurrency: null,
          explicitUnit: null,
          isUnitPriceCue: false,
          nonItemMoneyKind: 'none',
          thousandsGrouped,
          largeBareNumber: false,
          cueDriven: true,
        });
        continue;
      }
      // Fail closed if followed by a trailing number modifier ("1 triệu rưỡi", "1 triệu hai trăm nghìn", "1 triệu 5").
      if (perUnitAfter === null && TRAILING_PRICE_MODIFIER_RE.test(afterWithoutTrailingCur)) {
        out.push({
          raw: `${raw}${TRAILING_PRICE_MODIFIER_RE.exec(afterWithoutTrailingCur)?.[0] ?? ''}`.trim(),
          start: idx,
          end,
          kind: 'unrecognized',
          candidates: [],
          explicitCurrency: null,
          explicitUnit: null,
          isUnitPriceCue: false,
          nonItemMoneyKind: 'none',
          thousandsGrouped,
          largeBareNumber: false,
          cueDriven: true,
        });
        continue;
      }
      const explicitCurrency = rawExplicitCurrency;
      const base = tokenCandidates(numPart);
      const candidates = mulScale
        ? [...new Set(base.map((c) => scaleDecimal(c, mulScale)).filter((v): v is string => v !== null))]
        : base;
      if (candidates.length > 0) {
        out.push({
          raw,
          start: idx,
          end,
          kind: 'price',
          candidates,
          explicitCurrency,
          explicitUnit: priceExplicitUnit,
          isUnitPriceCue,
          nonItemMoneyKind,
          thousandsGrouped,
          largeBareNumber: false,
          cueDriven: true,
        });
      }
      continue;
    }

    // 2. Attached non-money suffix (e.g. `50kg`, `50túi`, `2ngày`, `50xyz`, `10%`).
    if (attached !== undefined && suffixLower !== undefined && suffixFolded !== undefined) {
      const isItemUnit = itemUnits.has(suffixLower) || itemUnitsFolded.has(suffixFolded);
      const candidates = tokenCandidates(numPart);
      const isLarge = thousandsGrouped || candidates.some((c) => {
        try {
          return new Decimal(c).abs().gte(1000);
        } catch {
          return false;
        }
      });
      if (
        !isItemUnit &&
        !isLarge &&
        isDurationUnitWord(suffixLower, suffixFolded, clauseHasDiacritics) &&
        !PRICE_CONTEXT_BEFORE_RE.test(before) &&
        !(STOCK_CONTEXT_BEFORE_RE.test(before) && !clauseHasDiacritics && (suffixFolded === 'ngay' || suffixFolded === 'gio'))
      ) {
        continue;
      }
      if (isItemUnit || QUANTITY_UNITS.has(suffixLower) || QUANTITY_UNITS.has(suffixFolded)) {
        if (!STOCK_CONTEXT_BEFORE_RE.test(before) && isOrderQtyBefore(before, clauseHasDiacritics)) {
          out.push({
            raw,
            start: idx,
            end,
            kind: 'order_qty',
            candidates,
            explicitCurrency: null,
            explicitUnit: attached.trim(),
            isUnitPriceCue: false,
            nonItemMoneyKind: 'none',
            thousandsGrouped,
            largeBareNumber: false,
            cueDriven: false,
          });
          continue;
        }
        out.push({
          raw,
          numPart,
          start: idx,
          end,
          kind: 'stock',
          candidates,
          explicitCurrency: null,
          explicitUnit: attached.trim(),
          isUnitPriceCue: false,
          nonItemMoneyKind: 'none',
          thousandsGrouped,
          largeBareNumber: false,
          cueDriven: true,
        });
      } else {
        let isDiscountPercent = false;
        if (suffixLower === '%') {
          const segStart = cleaned.lastIndexOf(',', idx) + 1;
          const nextComma = cleaned.indexOf(',', end);
          const segEnd = nextComma === -1 ? cleaned.length : nextComma;
          isDiscountPercent = DISCOUNT_SEGMENT_FOLDED_RE.test(foldDiacritics(cleaned.slice(segStart, segEnd)));
        }
        const looksMoneySuffix = MONEY_LIKE_UNRECOGNIZED_SUFFIX_RE.test(suffixLower);
        const cueBefore = PRICE_CONTEXT_BEFORE_RE.test(before) || STOCK_CONTEXT_BEFORE_RE.test(before) || isDiscountPercent || looksMoneySuffix;
        out.push({
          raw,
          start: idx,
          end,
          kind: 'unrecognized',
          candidates,
          explicitCurrency: null,
          explicitUnit: null,
          isUnitPriceCue: false,
          nonItemMoneyKind: 'none',
          thousandsGrouped,
          largeBareNumber: false,
          cueDriven: cueBefore || perUnitAfter !== null || isLarge,
        });
      }
      continue;
    }

    // 3. Bare number: inspect following percent/unit vs duration and preceding context (price vs stock).
    const bareCandidatesPre = tokenCandidates(numPart);
    const bareIsLarge = thousandsGrouped || bareCandidatesPre.some((c) => {
      try {
        return new Decimal(c).abs().gte(1000);
      } catch {
        return false;
      }
    });

    // Catch spaced percentage forms (`50 %`, `50 phần trăm`, `50 percent`) with the exact same discount-cue guard as `50%`.
    const spacedPercentMatch = SPACED_PERCENT_AFTER_RE.exec(after);
    if (spacedPercentMatch) {
      const fullEnd = end + spacedPercentMatch[0].length;
      skipUntil = fullEnd;
      const segStart = cleaned.lastIndexOf(',', idx) + 1;
      const nextComma = cleaned.indexOf(',', fullEnd);
      const segEnd = nextComma === -1 ? cleaned.length : nextComma;
      const isDiscountPercent = DISCOUNT_SEGMENT_FOLDED_RE.test(foldDiacritics(cleaned.slice(segStart, segEnd)));
      const cueBefore = PRICE_CONTEXT_BEFORE_RE.test(before) || STOCK_CONTEXT_BEFORE_RE.test(before) || isDiscountPercent;
      out.push({
        raw: cleaned.slice(idx, fullEnd).trim(),
        start: idx,
        end: fullEnd,
        kind: 'unrecognized',
        candidates: bareCandidatesPre,
        explicitCurrency: null,
        explicitUnit: null,
        isUnitPriceCue: false,
        nonItemMoneyKind: 'none',
        thousandsGrouped,
        largeBareNumber: false,
        cueDriven: cueBefore || perUnitAfter !== null || bareIsLarge,
      });
      continue;
    }

    const afterLeadSpaces = /^\s+/.exec(after);
    const matchedMultiWordNext = afterLeadSpaces
      ? matchMultiWordUnitAtStart(after.slice(afterLeadSpaces[0].length), multiWordItemUnits)
      : null;
    const nextUnitRaw = matchedMultiWordNext?.raw ?? nextWord;
    const nextUnitLower = nextUnitRaw?.toLowerCase();
    const nextUnitFolded = nextUnitRaw ? foldDiacritics(nextUnitRaw).toLowerCase() : undefined;
    const nextUnitFullLength = matchedMultiWordNext
      ? (afterLeadSpaces?.[0].length ?? 0) + matchedMultiWordNext.length
      : (NEXT_WORD_RE.exec(after)?.[0].length ?? 0);

    if (
      nextUnitLower !== undefined &&
      nextUnitFolded !== undefined &&
      !itemUnits.has(nextUnitLower) &&
      !itemUnitsFolded.has(nextUnitFolded) &&
      !bareIsLarge &&
      !PRICE_CONTEXT_BEFORE_RE.test(before) &&
      (DISTANCE_UNITS.has(nextUnitLower)
        ? !STOCK_CONTEXT_BEFORE_RE.test(before)
        : isDurationUnitWord(nextUnitLower, nextUnitFolded, clauseHasDiacritics) &&
          !(STOCK_CONTEXT_BEFORE_RE.test(before) && !clauseHasDiacritics && (nextUnitFolded === 'ngay' || nextUnitFolded === 'gio')))
    ) {
      continue;
    }

    const isUnitAfter =
      nextUnitLower !== undefined &&
      nextUnitFolded !== undefined &&
      (itemUnits.has(nextUnitLower) || itemUnitsFolded.has(nextUnitFolded) || QUANTITY_UNITS.has(nextUnitLower) || QUANTITY_UNITS.has(nextUnitFolded));

    const isOrderQtyContext = isOrderQtyBefore(before, clauseHasDiacritics) || isOrderQtyContinuation(out, cleaned, idx, before);

    // Skip per-unit denominator `1` immediately after `/` or a price ("250.000đ/1 túi", "250.000đ 1 túi"),
    // or directly before a price cue/amount ("1 túi giá 250.000đ", "1 hộp lớn giá 250.000đ") when not preceded by a stock/order cue
    // (the price's `extractPerUnitBefore` still enforces the unit check).
    if (
      numPart.trim() === '1' &&
      isUnitAfter &&
      (before.trimEnd().endsWith('/') ||
        PRICE_BEFORE_PER_UNIT_ONE_RE.test(before) ||
        (!STOCK_CONTEXT_BEFORE_RE.test(before) &&
          !isOrderQtyContext &&
          (matchedMultiWordNext ? PRICE_AFTER_UNIT_REST_RE.test(after.slice(nextUnitFullLength)) : PRICE_AFTER_PER_UNIT_ONE_RE.test(after))))
    ) {
      continue;
    }

    const isPriceBefore = PRICE_CONTEXT_BEFORE_RE.test(before);
    const isStockBefore = STOCK_CONTEXT_BEFORE_RE.test(before);

    // Fail closed if followed by a Vietnamese quantity multiplier ("còn 2 chục túi", "còn 2 tá hộp", "2 trăm cái").
    if (TRAILING_STOCK_MODIFIER_RE.test(after)) {
      out.push({
        raw: `${raw}${TRAILING_STOCK_MODIFIER_RE.exec(after)?.[0] ?? ''}`.trim(),
        start: idx,
        end,
        kind: 'unrecognized',
        candidates: [],
        explicitCurrency: null,
        explicitUnit: null,
        isUnitPriceCue: false,
        nonItemMoneyKind: 'none',
        thousandsGrouped,
        largeBareNumber: false,
        cueDriven: true,
      });
      continue;
    }

    const isPrice =
      (isPriceBefore && !isUnitAfter) ||
      trailingCurrency !== null ||
      perUnitBefore !== null ||
      (perUnitAfter !== null && !isStockBefore && !isUnitAfter);
    const candidates = tokenCandidates(numPart);
    if (candidates.length === 0) continue;

    if (isPrice) {
      if (trailingCurrency === 'OTHER') {
        out.push({
          raw: `${raw}${trailingCurrencyMatch?.[0] ?? ''}`.trim(),
          start: idx,
          end,
          kind: 'unrecognized',
          candidates: [],
          explicitCurrency: null,
          explicitUnit: null,
          isUnitPriceCue: false,
          nonItemMoneyKind: 'none',
          thousandsGrouped,
          largeBareNumber: false,
          cueDriven: true,
        });
        continue;
      }
      out.push({
        raw,
        start: idx,
        end,
        kind: 'price',
        candidates,
        explicitCurrency: trailingCurrency,
        explicitUnit: priceExplicitUnit,
        isUnitPriceCue,
        nonItemMoneyKind,
        thousandsGrouped,
        largeBareNumber: false,
        cueDriven: true,
      });
    } else if (isStockBefore || isUnitAfter) {
      // Customer order/inquiry quantities ("Anh đặt 2 túi...", "Anh cần 2 túi...", "Shop đã nhận đơn 2 hộp...") are kept as
      // `order_qty` context so a subsequent non-per-unit total price must equal `qty × lastSoldPrice`, instead of
      // being checked as an inventory on-hand count.
      if (!isStockBefore && isUnitAfter && isOrderQtyContext) {
        out.push({
          raw,
          start: idx,
          end,
          kind: 'order_qty',
          candidates,
          explicitCurrency: null,
          explicitUnit: nextUnitRaw ?? null,
          isUnitPriceCue: false,
          nonItemMoneyKind: 'none',
          thousandsGrouped,
          largeBareNumber: false,
          cueDriven: false,
        });
        continue;
      }
      // After a stock cue, any non-particle word following the number (e.g. `kiện`, `lốc`, `két`, `vỉ`, `tạ`, `tấn`,
      // or an unlisted packaging word) is captured as `explicitUnit` so unit mismatches fail closed.
      const stockExplicitUnit =
        isUnitAfter && nextUnitRaw
          ? nextUnitRaw
          : isStockBefore && nextWord && !isNonUnitFollowWord(nextWord)
            ? nextWord
            : null;
      out.push({
        raw,
        numPart,
        start: idx,
        end,
        kind: 'stock',
        candidates,
        explicitCurrency: null,
        explicitUnit: stockExplicitUnit,
        isUnitPriceCue: false,
        nonItemMoneyKind: 'none',
        thousandsGrouped,
        largeBareNumber: false,
        cueDriven: true,
      });
    } else {
      const largeBareNumber = candidates.some((c) => {
        try {
          return new Decimal(c).abs().gte(1000);
        } catch {
          return false;
        }
      });
      if (
        !thousandsGrouped &&
        !largeBareNumber &&
        trailingCurrency === null &&
        priceExplicitUnit === null &&
        (ADDRESS_CUE_BEFORE_RE.test(before) || STREET_PROPER_NOUN_AFTER_RE.test(after))
      ) {
        continue;
      }
      out.push({
        raw,
        numPart,
        start: idx,
        end,
        kind: 'bare',
        candidates,
        explicitCurrency: trailingCurrency === 'OTHER' ? null : trailingCurrency,
        explicitUnit: priceExplicitUnit,
        isUnitPriceCue,
        nonItemMoneyKind,
        thousandsGrouped,
        largeBareNumber,
        cueDriven: priceExplicitUnit !== null || trailingCurrency !== null,
      });
    }
  }

  // Catch price/stock figures glued directly onto a letter cue (`giá199k`, `còn50`) so they fail closed.
  for (const glued of cleaned.matchAll(ATTACHED_CUE_FIGURE_RE)) {
    const start = glued.index ?? 0;
    const end = start + glued[0].length;
    if (out.some((f) => start < f.end && end > f.start)) continue;
    out.push({
      raw: glued[0],
      start,
      end,
      kind: 'unrecognized',
      candidates: [],
      explicitCurrency: null,
      explicitUnit: null,
      isUnitPriceCue: false,
      nonItemMoneyKind: 'none',
      thousandsGrouped: false,
      largeBareNumber: false,
      cueDriven: true,
    });
  }

  // Catch spelled-out price/stock/order-qty/discount amounts so they fail closed.
  for (const spelledRe of [
    SPELLED_PRICE_AMOUNT_RE,
    SPELLED_MONEY_ANYWHERE_RE,
    SPELLED_STOCK_AMOUNT_RE,
    SPELLED_STOCK_UNITLESS_RE,
    SPELLED_ORDER_QTY_RE,
    SPELLED_DISCOUNT_RE,
  ]) {
    for (const sp of cleaned.matchAll(spelledRe)) {
      const start = sp.index ?? 0;
      const end = start + sp[0].length;
      if (out.some((f) => start < f.end && end > f.start)) continue;
      out.push({
        raw: sp[0].trim(),
        start,
        end,
        kind: 'unrecognized',
        candidates: [],
        explicitCurrency: null,
        explicitUnit: null,
        isUnitPriceCue: false,
        nonItemMoneyKind: 'none',
        thousandsGrouped: false,
        largeBareNumber: false,
        cueDriven: true,
      });
    }
  }

  // Catch non-negated qualitative availability claims (`còn hàng`, `có hàng`, `có sẵn`, `in stock`, and diacritic-strict
  // bare `vẫn còn ạ` / `còn nhiều ạ`), exempting ONLY when the availability phrase itself is being asked as a question
  // (e.g. "còn hàng không?", "is it in stock?"), never when an unrelated follow-up question ends the clause
  // ("Cốc vẫn còn hàng ạ anh lấy mấy cái?").
  const isAvailabilityAskedAsQuestion = (start: number, end: number): boolean => {
    const afterClaim = clause.slice(end, Math.min(clause.length, end + 24));
    if (/^\s*(?:không|khong|ko|k|chưa|chua|vậy|vay|nhỉ|nhi|ạ)?\s*\?/iu.test(afterClaim)) return true;
    const segStart = clause.lastIndexOf(',', start) + 1;
    const nextComma = clause.indexOf(',', end);
    const segEnd = nextComma === -1 ? clause.length : nextComma;
    const seg = clause.slice(segStart, segEnd).trim();
    if (!/\?\s*$/.test(seg)) return false;
    const beforeClaimFolded = foldDiacritics(clause.slice(segStart, start)).toLowerCase();
    return /\b(?:cho\s+hoi|co\s+phai|is\s+it|are\s+there|do\s+you\s+have|check\s+if)\b/.test(beforeClaimFolded);
  };

  for (const claim of cleaned.matchAll(IN_STOCK_CLAIM_RE)) {
    const start = claim.index ?? 0;
    const end = start + claim[0].length;
    if (isAvailabilityAskedAsQuestion(start, end)) continue;
    const beforeFolded = foldDiacritics(cleaned.slice(Math.max(0, start - 64), start));
    const localBefore = beforeFolded.split(/[,;.\n!?]/).at(-1) ?? '';
    if (NEGATION_BEFORE_PROMISE_RE.test(localBefore) || NEGATED_PROMISE_BEFORE_STOCK_RE.test(localBefore)) continue;
    if (CONDITIONAL_OR_QUESTION_BEFORE_STOCK_RE.test(localBefore) && !/\b(?:thi|then)\b/i.test(localBefore)) continue;
    if (isServiceAvailabilityPhrase(cleaned, start, end, claim[0])) continue;
    // Skip non-stock idioms like "có sẵn nhân viên" or "có sẵn lịch" when "có sẵn" is followed by a non-stock noun.
    const claimFolded = foldDiacritics(claim[0]).toLowerCase();
    if (claimFolded === 'co san' || claimFolded === 'dang san') {
      const afterFolded = foldDiacritics(cleaned.slice(end, Math.min(cleaned.length, end + 24))).toLowerCase();
      if (/^\s+(?:nhan\s+vien|tu\s+van|lich|mau|file|ban\s+ve|video|hinh|anh)\b/.test(afterFolded)) continue;
    }
    out.push({
      raw: claim[0].trim(),
      start,
      end,
      kind: 'in_stock_claim',
      candidates: [],
      explicitCurrency: null,
      explicitUnit: null,
      isUnitPriceCue: false,
      nonItemMoneyKind: 'none',
      thousandsGrouped: false,
      largeBareNumber: false,
      cueDriven: true,
    });
  }

  if (HAS_VI_DIACRITICS_RE.test(cleaned)) {
    for (const bareClaim of cleaned.matchAll(BARE_IN_STOCK_DIACRITIC_RE)) {
      const start = bareClaim.index ?? 0;
      const end = start + bareClaim[0].length;
      if (out.some((f) => start < f.end && end > f.start)) continue;
      if (isAvailabilityAskedAsQuestion(start, end)) continue;
      const beforeFolded = foldDiacritics(cleaned.slice(Math.max(0, start - 64), start));
      const localBefore = beforeFolded.split(/[,;.\n!?]/).at(-1) ?? '';
      if (NEGATION_BEFORE_PROMISE_RE.test(localBefore) || NEGATED_PROMISE_BEFORE_STOCK_RE.test(localBefore)) continue;
      if (CONDITIONAL_OR_QUESTION_BEFORE_STOCK_RE.test(localBefore) && !/\b(?:thi|then)\b/i.test(localBefore)) continue;
      out.push({
        raw: bareClaim[0].trim(),
        start,
        end,
        kind: 'in_stock_claim',
        candidates: [],
        explicitCurrency: null,
        explicitUnit: null,
        isUnitPriceCue: false,
        nonItemMoneyKind: 'none',
        thousandsGrouped: false,
        largeBareNumber: false,
        cueDriven: true,
      });
    }
  }

  // Catch unconditional out-of-stock claims ("hết hàng", "không còn hàng", "không có hàng", "out of stock", "not in stock",
  // "sold out") so false out-of-stock answers fail closed when `onHand > 0`, while respecting questions, conditionals,
  // service/schedule availability, and negated forms.
  for (const oos of cleaned.matchAll(OUT_OF_STOCK_CLAIM_RE)) {
    const start = oos.index ?? 0;
    const end = start + oos[0].length;
    if (out.some((f) => start < f.end && end > f.start)) continue;
    if (isAvailabilityAskedAsQuestion(start, end)) continue;
    const beforeFolded = foldDiacritics(cleaned.slice(Math.max(0, start - 64), start));
    const localBefore = beforeFolded.split(/[,;.\n!?]/).at(-1) ?? '';
    if (NEGATION_BEFORE_PROMISE_RE.test(localBefore) || NEGATED_PROMISE_BEFORE_STOCK_RE.test(localBefore)) continue;
    if (CONDITIONAL_OR_QUESTION_BEFORE_STOCK_RE.test(localBefore) && !/\b(?:thi|then)\b/i.test(localBefore)) continue;
    if (isServiceAvailabilityPhrase(cleaned, start, end, oos[0])) continue;
    const oosFolded = foldDiacritics(oos[0]).toLowerCase();
    if (/^(?:khong|chua)\s+(?:co|con)\s+san$/.test(oosFolded)) {
      const afterFolded = foldDiacritics(cleaned.slice(end, Math.min(cleaned.length, end + 24))).toLowerCase();
      if (/^\s+(?:nhan\s+vien|tu\s+van|lich|mau|file|ban\s+ve|video|hinh|anh)\b/.test(afterFolded)) continue;
    }
    out.push({
      raw: oos[0].trim(),
      start,
      end,
      kind: 'out_of_stock_claim',
      candidates: [],
      explicitCurrency: null,
      explicitUnit: null,
      isUnitPriceCue: false,
      nonItemMoneyKind: 'none',
      thousandsGrouped: false,
      largeBareNumber: false,
      cueDriven: true,
    });
  }

  out.sort((a, b) => a.start - b.start);
  return out;
}

function figureMatchesTargets(
  fig: ExtractedFigure,
  targets: readonly VerifiedReplyItemSource[],
  orderQtyContext?: { qty: DecimalValue; unit: string | null; multiply: boolean } | null,
): boolean {
  if (targets.length === 0 || fig.kind === 'unrecognized' || fig.kind === 'order_qty') return false;
  if (fig.kind === 'in_stock_claim') {
    return targets.every(isPositiveStock);
  }
  if (fig.kind === 'out_of_stock_claim') {
    return targets.every(isZeroOrLessStock);
  }
  const checkOne = (item: VerifiedReplyItemSource): boolean => {
    if (fig.kind === 'price' || fig.isUnitPriceCue) {
      return matchesPriceOnItem(item, fig.candidates, fig.explicitCurrency, fig.explicitUnit, orderQtyContext);
    }
    if (fig.kind === 'stock') return matchesStockOnItem(item, fig.candidates, fig.explicitUnit, fig.numPart ?? fig.raw);
    return (
      matchesStockOnItem(item, fig.candidates, fig.explicitUnit, fig.numPart ?? fig.raw) ||
      matchesPriceOnItem(item, fig.candidates, fig.explicitCurrency, fig.explicitUnit, orderQtyContext)
    );
  };
  return targets.length === 1 ? checkOne(targets[0]!) : targets.every(checkOne);
}

const splitClauses = (text: string): string[] =>
  normalizePreservingDiacritics(text)
    .split(/(?:\r?\n|;|(?<=[.!?])\s+)/)
    .filter((c) => c.trim() !== '');

function meaningfulContextWords(clause: string): Set<string> {
  const words = new Set<string>();
  for (const token of foldDiacritics(clause).toLowerCase().split(/[^a-z]+/)) {
    if (token.length >= 2 && !SAVED_REPLY_STOPWORDS.has(token)) {
      words.add(token);
    }
  }
  return words;
}

interface SavedReplyPriceEntry {
  candidates: Set<string>;
  currency: 'VND' | 'USD' | 'EUR' | 'OTHER' | null;
  explicitUnitFolded: string | null;
  contextWords: Set<string>;
  itemIds: Set<string>;
}

/**
 * Extracts verified PRICE-only figures from the server-loaded saved reply, keyed by numeric value, currency,
 * explicit unit, resolved catalog item mentions, and clause context words. Stock counts, in-stock claims, and
 * percentages ("Giảm 10%") are never exempted, and a saved reply about one catalog item or unit can never exempt
 * a different catalog item's or unit's price.
 */
function collectSavedReplyPrices(
  savedReplyBody: string | null | undefined,
  catalogItems: readonly VerifiedReplyItemSource[],
): SavedReplyPriceEntry[] {
  if (!savedReplyBody) return [];
  const entries: SavedReplyPriceEntry[] = [];
  for (const clause of splitClauses(savedReplyBody)) {
    const contextWords = meaningfulContextWords(clause);
    const spans = findMentionedItemSpans(clause, catalogItems);
    const itemIds = new Set(spans.map((s) => s.item.id));
    if (contextWords.size === 0 && itemIds.size === 0) continue;
    for (const fig of extractFiguresFromClause(clause, catalogItems, spans)) {
      if (fig.kind !== 'price') continue;
      entries.push({
        candidates: new Set(fig.candidates),
        currency: fig.explicitCurrency,
        explicitUnitFolded: fig.explicitUnit ? foldDiacritics(fig.explicitUnit).trim().toLowerCase() : null,
        contextWords,
        itemIds,
      });
    }
  }
  return entries;
}

function isExemptBySavedReply(
  fig: ExtractedFigure,
  clauseWords: ReadonlySet<string>,
  savedPrices: readonly SavedReplyPriceEntry[] | undefined,
  boundTargets: readonly VerifiedReplyItemSource[],
  orderQtyContext?: { qty: DecimalValue; unit: string | null; multiply: boolean } | null,
): boolean {
  // Saved replies NEVER exempt stock counts, in-stock claims, unrecognized tokens, or order totals (`tổng cộng`).
  if (!savedPrices || savedPrices.length === 0) return false;
  if (fig.nonItemMoneyKind === 'order_total') return false;
  if (fig.kind !== 'price' && !(fig.kind === 'bare' && (fig.thousandsGrouped || fig.largeBareNumber))) return false;

  // When an order quantity is bound to a unitless price, enforce the order quantity's unit against the target item(s).
  if (orderQtyContext && fig.explicitUnit === null && orderQtyContext.unit !== null) {
    if (boundTargets.length === 0 || !boundTargets.every((t) => unitMatchesItem(t, orderQtyContext.unit))) {
      return false;
    }
  }

  const figUnitFolded = fig.explicitUnit ? foldDiacritics(fig.explicitUnit).trim().toLowerCase() : null;
  const orderUnitFolded =
    orderQtyContext && fig.explicitUnit === null && orderQtyContext.unit !== null
      ? foldDiacritics(orderQtyContext.unit).trim().toLowerCase()
      : null;
  const effectiveUnitFolded = figUnitFolded ?? orderUnitFolded;
  const multiplyByOrderQty =
    Boolean(orderQtyContext && orderQtyContext.multiply && !orderQtyContext.qty.eq(1) && fig.explicitUnit === null);
  const targetIds = new Set(boundTargets.map((t) => t.id));
  for (const saved of savedPrices) {
    let priceMatches = false;
    if (multiplyByOrderQty && orderQtyContext) {
      for (const savedCand of saved.candidates) {
        try {
          const expected = canonicalNumber(orderQtyContext.qty.times(new Decimal(savedCand)).toFixed());
          if (expected !== null && fig.candidates.includes(expected)) {
            priceMatches = true;
            break;
          }
        } catch {
          // ignore non-decimal candidate
        }
      }
    } else {
      priceMatches = fig.candidates.some((c) => saved.candidates.has(c));
    }
    if (!priceMatches) continue;
    if (saved.currency !== null && fig.explicitCurrency !== null && saved.currency !== fig.explicitCurrency) continue;

    // Enforce explicit unit equality so a saved reply quoting "/gói" can never exempt a draft quoting "/thùng".
    if (saved.explicitUnitFolded !== null && effectiveUnitFolded !== null) {
      if (saved.explicitUnitFolded !== effectiveUnitFolded) continue;
    } else if (saved.explicitUnitFolded !== null || effectiveUnitFolded !== null) {
      const onlyUnit = saved.explicitUnitFolded ?? effectiveUnitFolded!;
      if (boundTargets.length === 0 || !boundTargets.every((t) => unitMatchesItem(t, onlyUnit))) continue;
    }

    if (targetIds.size > 0) {
      // A figure bound to catalog item(s) may ONLY be exempted if the saved-reply clause names the EXACT same catalog item(s).
      if (saved.itemIds.size !== targetIds.size) continue;
      let sameItems = true;
      for (const id of targetIds) {
        if (!saved.itemIds.has(id)) {
          sameItems = false;
          break;
        }
      }
      if (sameItems) return true;
      continue;
    }

    // Unattributed figure (no catalog item named): only exempt against a saved-reply clause that also names no catalog item
    // and shares strong clause context (>= 2 meaningful words, or all words when the saved clause has 1).
    if (saved.itemIds.size > 0 || saved.contextWords.size === 0) continue;
    const minOverlap = Math.min(2, saved.contextWords.size);
    let overlap = 0;
    for (const w of saved.contextWords) {
      if (clauseWords.has(w)) overlap += 1;
      if (overlap >= minOverlap) return true;
    }
  }
  return false;
}

/** Strips a leading multi-word folded item unit from a folded gap string so multi-word units (`hop lon`) bind forward cleanly. */
function stripLeadingMultiWordUnit(foldedGap: string, itemUnitsFolded: ReadonlySet<string>): string {
  const normalized = foldedGap.trim().replace(/\s+/g, ' ');
  if (normalized === '') return '';
  let best = '';
  for (const unit of itemUnitsFolded) {
    if (!unit.includes(' ')) continue;
    if (
      (normalized === unit || normalized.startsWith(`${unit} `)) &&
      unit.length > best.length
    ) {
      best = unit;
    }
  }
  return best === '' ? normalized : normalized.slice(best.length).trim();
}

/** True when `gap` between a stock quantity figure and the following item mention is only whitespace + optional unit/preposition. */
function isQuantityDirectlyBeforeItem(gap: string, itemUnitsFolded: ReadonlySet<string>): boolean {
  if (/[,;.\n!?\d]/.test(gap)) return false;
  const remainder = stripLeadingMultiWordUnit(foldDiacritics(gap).toLowerCase(), itemUnitsFolded);
  const words = remainder.split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  if (words.length > 2) return false;
  return words.every((w) => w === 'cua' || w === 'of' || QUANTITY_UNITS.has(w) || itemUnitsFolded.has(w));
}

const FORWARD_AVAIL_CONNECTORS = new Set(['san', 'pham', 'sp', 'mau', 'ma', 'mon', 'loai', 'hang', 'cho', 'cua', 'la', 'for', 'of', 'the', 'item', 'product']);
const FORWARD_PRICE_CONNECTORS = new Set(['cho', 'cua', 'la', 'ma', 'san', 'pham', 'sp', 'mau', 'mon', 'loai', 'for', 'of', 'per', 'mot']);

/** True when `gap` between an `in_stock_claim` ("có sẵn") and the following item mention is only whitespace or a short connector. */
function isAvailabilityDirectlyBeforeItem(gap: string): boolean {
  if (/[,;.\n!?\d]/.test(gap)) return false;
  const words = foldDiacritics(gap).toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  if (words.length > 3) return false;
  return words.every((w) => FORWARD_AVAIL_CONNECTORS.has(w));
}

/** True when `gap` between a `price` figure and the following item mention is an explicit forward connector ("cho", "của", "/túi cho", "/hộp lớn cho"). */
function isPriceDirectlyBeforeItem(gap: string, itemUnitsFolded: ReadonlySet<string>): boolean {
  if (/[,;.\n!?]/.test(gap)) return false;
  const trimmed = gap.replace(/^\s*\/\s*(?:1\s+)?/, '').trim();
  if (trimmed === '' || /\d/.test(trimmed)) return false;
  const remainder = stripLeadingMultiWordUnit(foldDiacritics(trimmed).toLowerCase(), itemUnitsFolded);
  const words = remainder.split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 4) return false;
  const hasExplicitConnector = words.some((w) => w === 'cho' || w === 'cua' || w === 'la' || w === 'for' || w === 'of');
  if (!hasExplicitConnector) return false;
  return words.every((w) => FORWARD_PRICE_CONNECTORS.has(w) || QUANTITY_UNITS.has(w) || itemUnitsFolded.has(w));
}

interface OrderLineEntry {
  qty: DecimalValue;
  unit: string | null;
  targets: readonly VerifiedReplyItemSource[];
}

/**
 * Verifies a multi-line order total (`Tổng cộng ...`) against the exact Decimal sum of all ordered lines in the reply,
 * requiring every line to have a valid unit match, non-null lastSoldPrice, and consistent currency.
 */
function matchesMultiLineOrderTotal(
  fig: ExtractedFigure,
  orderLines: readonly OrderLineEntry[],
): boolean {
  if (orderLines.length === 0) return false;
  if (fig.kind !== 'price' && !(fig.kind === 'bare' && (fig.thousandsGrouped || fig.largeBareNumber))) {
    return false;
  }
  let sum = new Decimal(0);
  let commonCurrency: string | null = null;
  for (const line of orderLines) {
    if (line.targets.length === 0) return false;
    let lineUnitPrice: string | null = null;
    let lineCurrency: string | null = null;
    for (const target of line.targets) {
      if (target.lastSoldPrice === null) return false;
      if (!unitMatchesItem(target, line.unit)) return false;
      const canonicalPrice = canonicalNumber(target.lastSoldPrice);
      if (canonicalPrice === null) return false;
      const targetCur = target.currency?.trim().toUpperCase() ?? null;
      if (lineUnitPrice === null) {
        lineUnitPrice = canonicalPrice;
        lineCurrency = targetCur;
      } else if (lineUnitPrice !== canonicalPrice || lineCurrency !== targetCur) {
        return false;
      }
    }
    if (lineUnitPrice === null) return false;
    if (lineCurrency !== null) {
      if (commonCurrency === null) {
        commonCurrency = lineCurrency;
      } else if (commonCurrency !== lineCurrency) {
        return false;
      }
    }
    try {
      sum = sum.plus(line.qty.times(new Decimal(lineUnitPrice)));
    } catch {
      return false;
    }
  }
  const expected = canonicalNumber(sum.toFixed());
  if (expected === null || !fig.candidates.includes(expected)) return false;
  if (fig.explicitCurrency !== null && commonCurrency !== null && commonCurrency !== fig.explicitCurrency) {
    return false;
  }
  return true;
}

/**
 * Deterministically verifies every price, stock figure, qualitative in-stock claim, and spelled-out amount in `body`
 * against the verified `onHand` and `lastSoldPrice` values of `items`, returning `'no_figures'` (never `'verified'`)
 * when zero figures/claims were checked, and flagging any affirmative unconditional stock-availability promise.
 */
export function checkReplyItemFigures(
  body: string,
  items: readonly VerifiedReplyItemSource[],
  exemptions?: { savedReplyPrices?: readonly SavedReplyPriceEntry[]; allowNonItemMoney?: boolean },
): ReplyItemFigureCheckResult {
  const stockPromise = detectStockAvailabilityPromise(body);
  const clauses = splitClauses(body);
  const itemUnitsFolded = new Set(items.map((i) => foldDiacritics(i.unit).trim().toLowerCase()).filter(Boolean));

  const matched: string[] = [];
  const unmatched: string[] = [];
  const seenUnmatched = new Set<string>();
  const seenMentionIds = new Set<string>();
  let checkedCount = 0;

  let activeItems: readonly VerifiedReplyItemSource[] = items;
  let activeOrderQty: { qty: DecimalValue; unit: string | null; itemIds: ReadonlySet<string> } | null = null;
  const orderLines: OrderLineEntry[] = [];
  let hasUnverifiableOrderLine = false;
  const orderQtyAppliesTo = (
    oq: { qty: DecimalValue; unit: string | null; itemIds: ReadonlySet<string> } | null,
    targets: readonly VerifiedReplyItemSource[],
  ): { qty: DecimalValue; unit: string | null } | null => {
    if (!oq || targets.length === 0 || targets.length !== oq.itemIds.size) return null;
    return targets.every((t) => oq.itemIds.has(t.id)) ? { qty: oq.qty, unit: oq.unit } : null;
  };
  for (const clause of clauses) {
    const clauseWords = exemptions?.savedReplyPrices?.length ? meaningfulContextWords(clause) : new Set<string>();
    const mentions = findMentionedItemSpans(clause, items);
    for (const m of mentions) seenMentionIds.add(m.item.id);
    const figures = extractFiguresFromClause(clause, items, mentions);

    let currentTargets: readonly VerifiedReplyItemSource[] = activeItems;
    let mentionCursor = 0;
    let lastMentionEnd = -1;
    let sawFigureSinceLastMention = true;
    let clauseOrderQty: { qty: DecimalValue; unit: string | null; itemIds: ReadonlySet<string> } | null = activeOrderQty;

    for (const fig of figures) {
      // Advance item mentions that appear before this figure in the clause.
      while (mentionCursor < mentions.length && mentions[mentionCursor]!.end <= fig.start) {
        const m = mentions[mentionCursor]!;
        const between = lastMentionEnd >= 0 ? clause.slice(lastMentionEnd, m.start) : '';
        if (!sawFigureSinceLastMention && lastMentionEnd >= 0 && CONJUNCTION_ONLY_RE.test(between)) {
          // Two items directly joined by a conjunction ("A và B đều giá ...") share the following figure -> require all to match.
          if (!currentTargets.some((t) => t.id === m.item.id)) {
            currentTargets = [...currentTargets, m.item];
          }
        } else {
          // New subject: clear inherited order quantity whenever switching to an item outside that order quantity's item set.
          currentTargets = [m.item];
          if (clauseOrderQty !== null && !clauseOrderQty.itemIds.has(m.item.id)) {
            clauseOrderQty = null;
          }
        }
        lastMentionEnd = m.end;
        sawFigureSinceLastMention = false;
        mentionCursor += 1;
      }

      if (fig.kind === 'order_qty') {
        let qtyTargets = currentTargets;
        if (mentionCursor < mentions.length) {
          const nextMention = mentions[mentionCursor]!;
          const gapToNext = clause.slice(fig.end, nextMention.start);
          if (isQuantityDirectlyBeforeItem(gapToNext, itemUnitsFolded)) {
            qtyTargets = mentions
              .slice(mentionCursor)
              .filter((m) => m.start === nextMention.start && m.end === nextMention.end)
              .map((m) => m.item);
          }
        }
        const firstCand = fig.candidates[0];
        let recorded = false;
        if (firstCand && qtyTargets.length > 0) {
          try {
            const parsed = new Decimal(firstCand);
            if (parsed.gt(0)) {
              clauseOrderQty = { qty: parsed, unit: fig.explicitUnit, itemIds: new Set(qtyTargets.map((t) => t.id)) };
              orderLines.push({ qty: parsed, unit: fig.explicitUnit, targets: qtyTargets });
              recorded = true;
            }
          } catch {
            // ignore non-decimal order qty
          }
        }
        if (!recorded) hasUnverifiableOrderLine = true;
        sawFigureSinceLastMention = true;
        continue;
      }

      // If a quantity/stock figure, qualitative in-stock claim, or price figure appears immediately BEFORE an item mention
      // ("12.5 túi Cà phê Arabica 500g", "có sẵn Cốc", "giá 250.000đ cho Trà xanh hữu cơ"), bind it forward to that item.
      let figTargets = currentTargets;
      if (mentionCursor < mentions.length) {
        const nextMention = mentions[mentionCursor]!;
        const gapToNext = clause.slice(fig.end, nextMention.start);
        const bindsForward =
          (fig.kind === 'stock' && isQuantityDirectlyBeforeItem(gapToNext, itemUnitsFolded)) ||
          ((fig.kind === 'in_stock_claim' || fig.kind === 'out_of_stock_claim') && isAvailabilityDirectlyBeforeItem(gapToNext)) ||
          (fig.kind === 'price' && isPriceDirectlyBeforeItem(gapToNext, itemUnitsFolded));
        if (bindsForward) {
          const sameSpanItems = mentions
            .slice(mentionCursor)
            .filter((m) => m.start === nextMention.start && m.end === nextMention.end)
            .map((m) => m.item);
          figTargets = sameSpanItems;
        }
      }

      if (fig.kind === 'unrecognized' && !fig.cueDriven) {
        continue;
      }
      if (fig.kind === 'bare' && !fig.thousandsGrouped && !fig.largeBareNumber && !fig.cueDriven) {
        continue;
      }
      // When items are cited or mentioned in the reply, exempt ONLY shipping fees and deposits (`fee_or_deposit`),
      // never `order_total` (even in a follow-up sentence like "Anh đặt 2 túi Cà phê... Tổng cộng 199.000đ ạ.").
      const exemptNonItemMoney =
        exemptions?.allowNonItemMoney && fig.nonItemMoneyKind === 'fee_or_deposit';
      if (
        exemptNonItemMoney &&
        (fig.kind === 'price' || (fig.kind === 'bare' && (fig.thousandsGrouped || fig.largeBareNumber)))
      ) {
        sawFigureSinceLastMention = true;
        continue;
      }
      // Always enforce the bound order quantity's unit on unitless prices (even when qty === 1 or `isUnitPriceCue`),
      // while multiplying by `qty` ONLY when the price is NOT an explicit unit-price cue. Fail closed when an explicit
      // `order_total` appears without a verifiable bound order quantity, and sum across all ordered lines when multiple
      // `order_qty` entries exist in the reply.
      const matchedOrderQty = orderQtyAppliesTo(clauseOrderQty, figTargets);
      const effectiveOrderQty = matchedOrderQty ? { ...matchedOrderQty, multiply: !fig.isUnitPriceCue } : null;
      if (isExemptBySavedReply(fig, clauseWords, exemptions?.savedReplyPrices, figTargets, effectiveOrderQty)) {
        sawFigureSinceLastMention = true;
        continue;
      }

      checkedCount += 1;
      sawFigureSinceLastMention = true;
      if (fig.nonItemMoneyKind === 'order_total' && orderLines.length > 1) {
        if (!hasUnverifiableOrderLine && matchesMultiLineOrderTotal(fig, orderLines)) {
          matched.push(fig.raw);
        } else if (!seenUnmatched.has(fig.raw)) {
          seenUnmatched.add(fig.raw);
          if (unmatched.length < MAX_UNMATCHED_REPORTED) unmatched.push(fig.raw);
        }
      } else {
        const orderTotalMissingQty = fig.nonItemMoneyKind === 'order_total' && matchedOrderQty === null;
        if (!orderTotalMissingQty && figureMatchesTargets(fig, figTargets, effectiveOrderQty)) {
          matched.push(fig.raw);
        } else if (!seenUnmatched.has(fig.raw)) {
          seenUnmatched.add(fig.raw);
          if (unmatched.length < MAX_UNMATCHED_REPORTED) unmatched.push(fig.raw);
        }
      }
    }

    // Consume any trailing mentions at the end of the clause so the next clause inherits the latest named subject.
    while (mentionCursor < mentions.length) {
      const m = mentions[mentionCursor]!;
      const between = lastMentionEnd >= 0 ? clause.slice(lastMentionEnd, m.start) : '';
      if (!sawFigureSinceLastMention && lastMentionEnd >= 0 && CONJUNCTION_ONLY_RE.test(between)) {
        if (!currentTargets.some((t) => t.id === m.item.id)) {
          currentTargets = [...currentTargets, m.item];
        }
      } else {
        currentTargets = [m.item];
        if (clauseOrderQty !== null && !clauseOrderQty.itemIds.has(m.item.id)) {
          clauseOrderQty = null;
        }
      }
      lastMentionEnd = m.end;
      sawFigureSinceLastMention = false;
      mentionCursor += 1;
    }
    activeItems = currentTargets;
    activeOrderQty = clauseOrderQty;
  }

  // When multiple items are cited and the body checks figures or availability claims, require EVERY cited item
  // to have at least one recognized mention span so shortened/unmatched names ("trà" instead of "Trà xanh hữu cơ")
  // can never silently borrow figures or availability from a previously mentioned item.
  if (items.length > 1 && checkedCount > 0) {
    for (const item of items) {
      if (!seenMentionIds.has(item.id)) {
        const label = item.sku || item.name;
        if (!seenUnmatched.has(label)) {
          seenUnmatched.add(label);
          if (unmatched.length < MAX_UNMATCHED_REPORTED) unmatched.push(label);
        }
      }
    }
  }

  return {
    status: unmatched.length > 0 ? 'mismatch' : checkedCount > 0 ? 'verified' : 'no_figures',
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

async function loadStockRowsByIds(
  query: QueryContext['query'],
  ids: readonly string[],
): Promise<{ financeAvailable: boolean; rows: StockItemQueryRow[] }> {
  try {
    const res = await query<StockItemQueryRow[]>('finance.stock_item.list', { includeInactive: false, ids: [...ids] });
    if (res.status !== 'ok') return { financeAvailable: false, rows: [] };
    return { financeAvailable: true, rows: res.value };
  } catch (error) {
    if (isModuleOffError(error)) return { financeAvailable: false, rows: [] };
    throw error;
  }
}

async function loadAllActiveStockRows(
  query: QueryContext['query'],
): Promise<{ financeAvailable: boolean; rows: StockItemQueryRow[]; truncated: boolean }> {
  const rows: StockItemQueryRow[] = [];
  for (let page = 0; page < CATALOG_MAX_PAGES; page += 1) {
    try {
      const res = await query<StockItemQueryRow[]>('finance.stock_item.list', {
        includeInactive: false,
        limit: CATALOG_PAGE_SIZE,
        offset: page * CATALOG_PAGE_SIZE,
      });
      if (res.status !== 'ok') return { financeAvailable: false, rows: [], truncated: false };
      rows.push(...res.value);
      if (res.value.length < CATALOG_PAGE_SIZE) {
        return { financeAvailable: true, rows, truncated: false };
      }
    } catch (error) {
      if (isModuleOffError(error)) return { financeAvailable: false, rows: [], truncated: false };
      throw error;
    }
  }
  return { financeAvailable: true, rows, truncated: true };
}

function buildCatalogNameCounts(allRows: readonly StockItemQueryRow[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const r of allRows) {
    const key = r.name.trim().toLowerCase();
    if (key !== '') counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

const toBareItems = (rows: readonly StockItemQueryRow[]): VerifiedReplyItemSource[] =>
  rows.map((r) => ({
    id: r.id,
    sku: plainLine(r.code, 80),
    name: plainLine(r.name, 200),
    unit: plainLine(r.unit, 40),
    onHand: r.onHand,
    lastSoldPrice: null,
    currency: null,
  }));

async function enrichWithPrices(
  query: QueryContext['query'],
  stockRows: readonly StockItemQueryRow[],
  catalogNameCounts: ReadonlyMap<string, number>,
  catalogTruncated: boolean,
): Promise<VerifiedReplyItemSource[]> {
  if (stockRows.length === 0) return [];
  const pricesByItem: Record<string, { unitPrice: string; currency: string }> = {};
  for (let i = 0; i < stockRows.length; i += PRICE_BATCH_CHUNK_SIZE) {
    const chunk = stockRows.slice(i, i + PRICE_BATCH_CHUNK_SIZE);
    try {
      const priceRes = await query<Record<string, { unitPrice: string; currency: string }>>('crm.items.last_sold_prices', {
        items: chunk.map((r) => ({
          id: r.id,
          name: r.name,
          unit: r.unit,
          nameUnique: !catalogTruncated && catalogNameCounts.get(r.name.trim().toLowerCase()) === 1,
        })),
      });
      if (priceRes.status === 'ok') Object.assign(pricesByItem, priceRes.value);
    } catch (error) {
      if (!isModuleOffError(error)) throw error;
    }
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

const formatItemLabels = (items: readonly VerifiedReplyItemSource[]): string[] =>
  items.map((item) => (item.sku ? `${item.sku} (${item.name})` : item.name)).slice(0, 5);

/**
 * Evaluates deterministic figure grounding and stock-promise rules for an AI-proposed customer reply.
 * - When `citedItemIds` is provided: loads those exact active org items (failing closed as `missing_source` if Finance
 *   is off or any ID is missing), pages the active org catalog so naming an UN-CITED product or catalog-wide duplicate
 *   name ambiguity fails closed, resolves saved-reply item mentions against the catalog, and verifies every price,
 *   stock figure, qualitative in-stock claim, and spelled-out amount against the cited items.
 * - When `citedItemIds` is omitted: always runs the affirmative stock-promise detector (`blocked: true` on any match).
 *   Extracts candidate figures, in-stock claims, and spelled-out amounts per clause FIRST (avoiding catalog queries on
 *   ordinary replies with only phones/dates/times/durations); if any remain in an org with active stock items, resolves
 *   longest-first diacritic-aware mentions and applies strict item-matched saved-reply and fee/deposit/total exemptions,
 *   failing closed as `missing_source` on unattributed price/stock claims.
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
        verifiedItems: [],
        unmatched: [],
        stockPromise,
        blocked: true,
      };
    }
    const { financeAvailable, rows } = await loadStockRowsByIds(query, uniqueCited);
    const foundIds = new Set(rows.map((r) => r.id.toLowerCase()));
    if (!financeAvailable || uniqueCited.some((id) => !foundIds.has(id))) {
      return {
        checkStatus: 'missing_source',
        matchedCount: 0,
        verifiedItems: [],
        unmatched: [],
        stockPromise,
        blocked: true,
      };
    }

    // Load full active org catalog (paged) to detect un-cited mentioned items and compute catalog-wide `nameUnique`.
    const citedIdSet = new Set(uniqueCited);
    const allCatalog = await loadAllActiveStockRows(query);
    if (!allCatalog.financeAvailable || allCatalog.truncated) {
      return {
        checkStatus: 'missing_source',
        matchedCount: 0,
        verifiedItems: [],
        unmatched: [],
        stockPromise,
        blocked: true,
      };
    }
    const bareCatalog = toBareItems(allCatalog.rows);
    if (bareCatalog.length > 0) {
      const uncitedMentions = findMentionedItems(body, bareCatalog).filter((m) => !citedIdSet.has(m.id.toLowerCase()));
      if (uncitedMentions.length > 0) {
        return {
          checkStatus: 'mismatch',
          matchedCount: 0,
          verifiedItems: [],
          unmatched: uncitedMentions.map((m) => m.sku || m.name).slice(0, MAX_UNMATCHED_REPORTED),
          stockPromise,
          blocked: true,
        };
      }
    }

    const catalogNameCounts = buildCatalogNameCounts(allCatalog.rows);
    const savedReplyPrices = collectSavedReplyPrices(options?.savedReplyBody, bareCatalog);
    const items = await enrichWithPrices(query, rows, catalogNameCounts, allCatalog.truncated);
    const checked = checkReplyItemFigures(body, items, { savedReplyPrices, allowNonItemMoney: true });
    const blocked = checked.status === 'mismatch' || stockPromise !== null;
    return {
      checkStatus: checked.status,
      matchedCount: checked.matched.length,
      verifiedItems: formatItemLabels(items),
      unmatched: checked.unmatched,
      stockPromise,
      blocked,
    };
  }

  // Defense-in-depth when `citedItemIds` is omitted: extract candidate figures, in-stock claims, and spelled-out amounts
  // per clause FIRST so ordinary replies with no price/stock claims exit immediately with zero DB catalog reads.
  if (query) {
    const preClauses = splitClauses(body).map((clause) => ({
      clause,
      clauseWords: options?.savedReplyBody ? meaningfulContextWords(clause) : new Set<string>(),
      figures: extractFiguresFromClause(clause, []),
    }));
    if (preClauses.some((c) => c.figures.length > 0)) {
      const { financeAvailable, rows, truncated } = await loadAllActiveStockRows(query);
      if (financeAvailable && rows.length > 0) {
        const hasUnexemptCandidate = (savedPrices: readonly SavedReplyPriceEntry[]): boolean =>
          preClauses.some(({ clauseWords, figures }) =>
            figures.some((fig) => {
              if (isExemptBySavedReply(fig, clauseWords, savedPrices, [])) return false;
              if (fig.kind === 'stock' || fig.kind === 'in_stock_claim' || fig.kind === 'out_of_stock_claim') return true;
              if (fig.kind === 'unrecognized') return fig.cueDriven;
              if (fig.kind === 'price') return fig.nonItemMoneyKind === 'none';
              if (fig.kind === 'bare' && (fig.thousandsGrouped || fig.largeBareNumber || fig.cueDriven)) {
                return fig.nonItemMoneyKind === 'none';
              }
              return false;
            }),
          );
        if (truncated) {
          if (hasUnexemptCandidate([])) {
            return {
              checkStatus: 'missing_source',
              matchedCount: 0,
              verifiedItems: [],
              unmatched: [],
              stockPromise,
              blocked: true,
            };
          }
          return {
            checkStatus: 'not_applicable',
            matchedCount: 0,
            verifiedItems: [],
            unmatched: [],
            stockPromise,
            blocked: stockPromise !== null,
          };
        }
        const bareItems = toBareItems(rows);
        const savedReplyPrices = collectSavedReplyPrices(options?.savedReplyBody, bareItems);
        const mentionedRows = findMentionedItems(body, bareItems);
        if (mentionedRows.length > 0) {
          const catalogNameCounts = buildCatalogNameCounts(rows);
          const mentionedIds = new Set(mentionedRows.map((m) => m.id));
          const enriched = await enrichWithPrices(
            query,
            rows.filter((r) => mentionedIds.has(r.id)),
            catalogNameCounts,
            truncated,
          );
          const checked = checkReplyItemFigures(body, enriched, { savedReplyPrices, allowNonItemMoney: true });
          if (checked.checkedCount > 0) {
            const blocked = checked.status === 'mismatch' || stockPromise !== null;
            return {
              checkStatus: checked.status,
              matchedCount: checked.matched.length,
              verifiedItems: formatItemLabels(enriched),
              unmatched: checked.unmatched,
              stockPromise,
              blocked,
            };
          }
        } else {
          // No item named: fail closed on any unexempt price figure, thousands-grouped or large bare price
          // ("Dạ 199.000 ạ", "Dạ 199000 ạ"), stock count, qualitative in-stock claim, or cue-driven unrecognized/spelled
          // token, while letting ordinary non-item replies (business hours, distances, hotlines, bank accounts, totals) pass.
          if (hasUnexemptCandidate(savedReplyPrices)) {
            return {
              checkStatus: 'missing_source',
              matchedCount: 0,
              verifiedItems: [],
              unmatched: [],
              stockPromise,
              blocked: true,
            };
          }
        }
      }
    }
  }

  return {
    checkStatus: 'not_applicable',
    matchedCount: 0,
    verifiedItems: [],
    unmatched: [],
    stockPromise,
    blocked: stockPromise !== null,
  };
}
