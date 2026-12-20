// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic client-side L30 smart transcript filters for Ludy Mobile (issue #9632, Refs #4889):
// pure VN/EN word and pattern detectors matching Web (`apps/app/src/lib/transcript-filters.ts`).
// Zero AI calls, zero server requests, nothing stored, and zero JS number arithmetic on monetary amounts.

export const LINE_FILTERS = ['question', 'figure', 'date'] as const;
export type LineFilter = (typeof LINE_FILTERS)[number];

const FORMAT_CHARS_RE = /\p{Cf}/gu;

/**
 * Strips lone UTF-16 surrogates, the full Unicode Tags block (U+E0000..U+E007F), and C0/C1
 * control characters, converting whitespace controls (tab, newline, CR, VT, FF, NEL, LS, PS)
 * to spaces so adjacent words stay separated.
 */
function stripLoneSurrogatesAndControls(text: string): string {
  let out = '';
  let chunkStart = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        if (code === 0xdb40 && next <= 0xdc7f) {
          out += text.slice(chunkStart, i);
          chunkStart = i + 2;
        }
        i += 1;
        continue;
      }
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
      continue;
    }
    if (
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0b ||
      code === 0x0c ||
      code === 0x0d ||
      code === 0x85 ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      out += `${text.slice(chunkStart, i)} `;
      chunkStart = i + 1;
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      out += text.slice(chunkStart, i);
      chunkStart = i + 1;
    }
  }
  if (chunkStart === 0) return text;
  return out + text.slice(chunkStart);
}

function safeText(text: unknown): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  return stripLoneSurrogatesAndControls(text).replace(FORMAT_CHARS_RE, '').normalize('NFC');
}

// A line's words, lower case (already NFC from safeText, so "ai" is who, "ải" is not),
// punctuation read as a space, a space at each end so a whole word is found with its spaces.
function wordsOf(text: string): string {
  return ` ${text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
}

const has = (words: string, phrase: string): boolean => words.includes(` ${phrase} `);
const hasAny = (words: string, phrases: readonly string[]): boolean =>
  phrases.some((p) => has(words, p));

// ---------------------------------------------------------------------------
// Questions

// A sentence ends at . ! ? … followed by a space (so "3.5" and "9:30" stay whole).
function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?…])\s+/u)
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

// Phrases that ask by themselves in Vietnamese.
const VI_ASKING: readonly string[] = [
  'bao nhiêu',
  'bao giờ',
  'bao lâu',
  'bao xa',
  'khi nào',
  'lúc nào',
  'ở đâu',
  'cái gì',
  'làm gì',
  'là gì',
  'việc gì',
  'chuyện gì',
  'thế nào',
  'như thế nào',
  'ra sao',
  'tại sao',
  'vì sao',
  'làm sao',
  'mấy giờ',
  'có phải',
  'phải không',
  'đúng không',
  'được không',
  'ai',
];

// The last word of a sentence that turns it into a question: "anh gửi báo giá chưa", "chị có đi không".
const VI_LAST_WORD: readonly string[] = ['không', 'chưa', 'nhỉ', 'hả', 'hử'];

// "bao nhiêu cũng được", "ở đâu cũng", "ai cũng biết": the same words said as "any", not as a question.
const ANY_AFTER: readonly string[] = ['cũng', 'nấy', 'đó', 'đấy', 'mà'];

// "không ai", "chẳng ai", "chưa ai", "không có ai", "đâu phải ai", "bất cứ ai", "dù thế nào":
// said as "nobody", "not yet anyone", "anyone", "however". ("có ai ở đó" alone still asks.)
const NOT_ASKING_BEFORE: readonly string[] = [
  'không',
  'không có',
  'không phải',
  'chẳng',
  'chẳng có',
  'chẳng phải',
  'chả',
  'chả có',
  'chả phải',
  'chưa',
  'chưa có',
  'chưa phải',
  'đâu có',
  'đâu phải',
  'bất cứ',
  'bất kỳ',
  'bất kể',
  'mọi',
  'dù',
  'cho dù',
  'bất luận',
  'dẫu',
];

// English: a question word that opens a sentence, or an auxiliary and its subject.
const EN_OPENING: readonly string[] = [
  'what',
  'when',
  'where',
  'why',
  'how',
  'who',
  'whom',
  'whose',
  'which',
];
const EN_AUX: readonly string[] = [
  'do you',
  'does it',
  'does he',
  'does she',
  'did you',
  'can you',
  'could you',
  'would you',
  'will you',
  'are you',
  'is it',
  'is there',
  'are there',
  'have you',
  'should we',
  'shall we',
];

function viAsks(words: string, stated: boolean): boolean {
  for (const phrase of VI_ASKING) {
    let from = 0;
    for (;;) {
      const at = words.indexOf(` ${phrase} `, from);
      if (at === -1) break;
      from = at + 1;
      const before = words.slice(0, at + 1);
      const after = words.slice(at + phrase.length + 1);
      if (ANY_AFTER.some((w) => after.startsWith(` ${w} `))) continue;
      if (NOT_ASKING_BEFORE.some((w) => before.endsWith(` ${w} `))) continue;
      // Earlier "dù"/"bất kể" in the sentence makes "thế nào" a "however".
      if (
        phrase.endsWith('thế nào') &&
        (has(before, 'dù') || has(before, 'bất kể') || has(before, 'bất luận'))
      ) {
        continue;
      }
      return true;
    }
  }
  // A bare answer ("Dạ không.", "Em chưa.") is not a question: the last-word rule needs at least three words.
  const parts = words.trim().split(' ');
  return !stated && parts.length >= 3 && VI_LAST_WORD.includes(parts[parts.length - 1] ?? '');
}

function enAsks(words: string): boolean {
  const trimmed = words.trimStart();
  return (
    EN_OPENING.some((w) => trimmed.startsWith(`${w} `)) ||
    EN_AUX.some((p) => trimmed.startsWith(`${p} `))
  );
}

/**
 * True when a sentence of the line asks something: ends with a question mark, or holds a
 * VN/EN question word/phrase and is not an indefinite ("any"/"nobody") expression.
 */
export function looksLikeQuestion(text: string): boolean {
  const raw = safeText(text);
  if (raw.trim() === '') return false;
  return sentences(raw).some((sentence) => {
    // A closing quote or bracket after the mark: "...đúng không?"
    if (/\?[\s"'”’)\]»]*$/u.test(sentence)) return true;
    // A full stop or exclamation mark ends a statement; the last-word rule below is for unmarked sentences.
    const stated = /[.!…][\s"'”’)\]»]*$/u.test(sentence);
    // "AI" in capitals is the product term, not "ai" (who).
    const words = wordsOf(sentence.replace(/(?<![\p{L}\p{N}])AI(?![\p{L}\p{N}])/gu, ' '));
    return viAsks(words, stated) || enAsks(words);
  });
}

// ---------------------------------------------------------------------------
// Figures: money, percentages, quantities (token matching only; zero money arithmetic)

const NUMBER_WORDS =
  '(?:một|hai|ba|bốn|tư|năm|sáu|bảy|tám|chín|mười|mươi|vài|trăm|rưỡi)';
const AMOUNT = String.raw`\d{1,3}(?:[.,]\d{3})+(?:[.,]\d+)?|\d{1,15}(?:[.,]\d+)?`;
const CURRENCY_UNIT = String.raw`(?:đ|₫|vnd|vnđ|đồng|usd|đô la|đô|dollars?|euros?|eur)`;
const MAGNITUDE = String.raw`(?:triệu|tỷ|tỉ|nghìn|ngàn|k|tr)`;
const QUANTITY_UNIT = String.raw`(?:cái|chiếc|người|bộ|hộp|thùng|gói|suất|lô|đơn|hợp đồng|khách|nhân viên|kg|kí|ký|gam|lít|mét|cm|km|m2|m²|users?|seats?|licen[cs]es?|items?|units?|pieces?|pcs|orders?|people|hours?|minutes?|days?|weeks?|months?|giờ|phút|ngày|tuần|tháng(?!\s*\d))`;

const FIGURE_RULES: readonly RegExp[] = [
  // 15%, 12,5 %, "mười phần trăm", "15 percent"
  new RegExp(String.raw`(?:${AMOUNT})\s*(?:%|phần trăm|percent)`, 'iu'),
  new RegExp(String.raw`(?:^|[^\p{L}\p{N}])${NUMBER_WORDS}\s+phần trăm(?![\p{L}\p{N}])`, 'iu'),
  // $500, 500$, 2.500.000đ, 2tr5, 500k, 3 triệu, 1.2 tỷ, 50 usd
  new RegExp(String.raw`\$\s*(?:${AMOUNT})`, 'iu'),
  new RegExp(String.raw`(?:${AMOUNT})\s*(?:\$|${CURRENCY_UNIT}(?![\p{L}\p{N}]))`, 'iu'),
  new RegExp(String.raw`(?:${AMOUNT})\s*${MAGNITUDE}(?![\p{L}])`, 'iu'),
  // two million: a number word, then a magnitude ("hai triệu rưỡi", "năm trăm nghìn")
  new RegExp(
    String.raw`(?:^|[^\p{L}\p{N}])${NUMBER_WORDS}(?:\s+${NUMBER_WORDS}){0,6}\s+(?:triệu|tỷ|tỉ|nghìn|ngàn)(?![\p{L}])`,
    'iu',
  ),
  // 50 người, 3 tháng, 20 cái
  new RegExp(
    String.raw`(?<![\p{L}\p{N}/:.,-])(?:${AMOUNT})\s*${QUANTITY_UNIT}(?![\p{L}\p{N}])`,
    'iu',
  ),
];

// A bare number that is clearly a figure: a thousands or decimal separator, or at least three digits;
// not a date, a time, or a year after "năm".
const DATE_LIKE =
  /(?<!\d)\d{4}([/.-])\d{2}\1\d{2}(?!\d)|\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?|\d{1,2}\.\d{1,2}\.\d{2,4}/gu;
const TIME_LIKE = /\d{1,2}(?::\d{2}){1,2}|\d{1,2}h\d{0,2}/giu;
const BARE_NUMBER_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(${AMOUNT})(?![\p{L}\p{N}])`,
  'gu',
);

function bareFigure(text: string): boolean {
  const scrubbed = text.replace(DATE_LIKE, ' ').replace(TIME_LIKE, ' ');
  BARE_NUMBER_RE.lastIndex = 0;
  for (const match of scrubbed.matchAll(BARE_NUMBER_RE)) {
    const value = match[1] ?? '';
    const at = match.index ?? 0;
    const before = scrubbed.slice(0, at).toLowerCase().trimEnd();
    const isYear =
      /^\d{4}$/u.test(value) && /(?:^|\s)(?:năm|in|since|until|đến|từ|vào)$/u.test(before);
    if (isYear) continue;
    if (/[.,]/u.test(value) || value.length >= 3) return true;
  }
  return false;
}

/**
 * True when the line holds a money amount, a percentage, a quantity with its unit, or a plain figure.
 * Amounts are matched as text tokens only and never converted to JS numbers.
 */
export function hasFigure(text: string): boolean {
  const raw = safeText(text);
  if (raw.trim() === '') return false;
  return FIGURE_RULES.some((rule) => rule.test(raw)) || bareFigure(raw);
}

// ---------------------------------------------------------------------------
// Dates and deadlines

const WEEKDAYS: readonly string[] = [
  'thứ hai',
  'thứ ba',
  'thứ tư',
  'thứ năm',
  'thứ sáu',
  'thứ bảy',
  'chủ nhật',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
];

const RELATIVE: readonly string[] = [
  'hôm nay',
  'hôm qua',
  'hôm kia',
  'ngày mai',
  'ngày kia',
  'sáng mai',
  'chiều mai',
  'tối mai',
  'sáng nay',
  'chiều nay',
  'tối nay',
  'tuần sau',
  'tuần tới',
  'tuần này',
  'tuần trước',
  'tháng sau',
  'tháng tới',
  'tháng này',
  'tháng trước',
  'cuối tuần',
  'cuối tháng',
  'đầu tháng',
  'cuối quý',
  'cuối năm',
  'năm sau',
  'năm tới',
  'today',
  'tomorrow',
  'yesterday',
  'tonight',
  'next week',
  'next month',
  'next quarter',
  'last week',
  'last month',
  'end of the week',
  'end of the month',
  'end of the quarter',
  'end of the year',
  'this week',
  'this month',
];

const DEADLINE: readonly string[] = [
  'hạn chót',
  'hạn cuối',
  'hạn nộp',
  'hạn thanh toán',
  'đến hạn',
  'quá hạn',
  'trước hạn',
  'deadline',
  'due date',
  'due by',
  'due on',
];

const DAYS_IN_MONTH: readonly number[] = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

// Parses a 1-4 ASCII digit calendar field (day, month, year) without JS numeric coercion calls.
// Never used on monetary amounts.
function parseCalendarDigits(token: string): number {
  if (token.length === 0 || token.length > 4) return -1;
  let value = 0;
  for (let i = 0; i < token.length; i += 1) {
    const digit = token.charCodeAt(i) - 48;
    if (digit < 0 || digit > 9) return -1;
    value = value * 10 + digit;
  }
  return value;
}

function parseCalendarYear(token: string): number {
  const value = parseCalendarDigits(token);
  if (value < 0) return -1;
  if (token.length === 2) return 2000 + value;
  if (token.length === 4) return value >= 1 ? value : -1;
  return -1;
}

/**
 * Pure Gregorian calendar check. Applies leap-year rules when year is provided;
 * allows Feb 29 when year is omitted (e.g. "29/02" or "Feb 29").
 */
function isValidDayMonth(day: number, month: number, year?: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  if (month === 2) {
    if (year === undefined) return day <= 29;
    if (year < 1) return false;
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return day <= (isLeap ? 29 : 28);
  }
  const maxDay = DAYS_IN_MONTH[month - 1] ?? 0;
  return day <= maxDay;
}

const MONTHS_EN = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`;

const EN_MONTH_MAP: Readonly<Record<string, number>> = Object.assign(
  Object.create(null) as Record<string, number>,
  {
    jan: 1,
    january: 1,
    feb: 2,
    february: 2,
    mar: 3,
    march: 3,
    apr: 4,
    april: 4,
    may: 5,
    jun: 6,
    june: 6,
    jul: 7,
    july: 7,
    aug: 8,
    august: 8,
    sep: 9,
    sept: 9,
    september: 9,
    oct: 10,
    october: 10,
    nov: 11,
    november: 11,
    dec: 12,
    december: 12,
  },
);

const VI_MONTH_WORDS: Readonly<Record<string, number>> = Object.assign(
  Object.create(null) as Record<string, number>,
  {
    'một': 1,
    'hai': 2,
    'ba': 3,
    'bốn': 4,
    'tư': 4,
    'năm': 5,
    'sáu': 6,
    'bảy': 7,
    'tám': 8,
    'chín': 9,
    'mười': 10,
    'mười một': 11,
    'mười hai': 12,
  },
);

function parseViMonthOrQuarter(raw: string): number {
  const key = raw.toLowerCase().replace(/\s+/gu, ' ').trim();
  if (Object.hasOwn(VI_MONTH_WORDS, key)) return VI_MONTH_WORDS[key] ?? -1;
  return parseCalendarDigits(key);
}

// 15/12/2026, 15-12-2026, 15.12.2026 (consistent separators)
const DMY_DATE_RE =
  /(?<![\p{L}\p{N}/.:-])(\d{1,2})([/.-])(\d{1,2})\2(\d{4}|\d{2})(?![\p{L}\p{N}/:-]|\.\d)/gu;
// 2026-12-15, 2026/12/15, 2026.12.15 (consistent separators)
const YMD_DATE_RE =
  /(?<![\p{L}\p{N}/.:-])(\d{4})([/.-])(\d{2})\2(\d{2})(?![\p{L}\p{N}/:-]|\.\d)/gu;

const VI_MONTH_TOKEN = String.raw`(?:\d{1,2}|mười\s+(?:một|hai)|một|hai|ba|bốn|tư|năm|sáu|bảy|tám|chín|mười)`;
const VI_MONTH_LOOKAHEAD_TOKEN = String.raw`(?:\d+|mười\s+(?:một|hai)|một|hai|ba|bốn|tư|năm|sáu|bảy|tám|chín|mười)`;

// 15 tháng 12, ngày 15 tháng 12, 29 tháng 2 năm 2024, 15 tháng hai
// Left boundary excludes /.:- so clock times ("9:30 tháng 2"), decimals ("12.50 tháng 3"),
// and ratios ("1/50 tháng 2") are not misread as day-of-month prefixes.
const VI_DAY_MONTH_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}/.:-])(\d{1,2})\s+tháng\s+(${VI_MONTH_TOKEN})(?:\s+năm\s+(\d{4,}))?(?![\p{L}\p{N}])`,
  'giu',
);

// ngày 15, mùng 5, mồng 5 (excluding ngày DD/MM, ngày DD-MM-YYYY, and ngày DD tháng MM which are validated with their month)
const VI_DAY_ONLY_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(?:ngày|mùng|mồng)\s+(\d{1,2})(?![\p{L}\p{N}]|\/\d|[-.]\d{1,2}[-.]\d{2,4}|\s+tháng\s+${VI_MONTH_LOOKAHEAD_TOKEN}(?![\p{L}\p{N}]))`,
  'giu',
);

// tháng 1..12, tháng một..mười hai (skipping tokens preceded by a standalone 1-2 digit day handled by VI_DAY_MONTH_RE)
const VI_MONTH_ONLY_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}])tháng\s+(${VI_MONTH_TOKEN})(?![\p{L}\p{N}])`,
  'giu',
);
const PRECEDED_BY_DAY_RE = /(?:^|[^\p{L}\p{N}/.:-])\d{1,2}\s+$/u;

// quý 1..4, quý một..tư
const VI_QUARTER_RE =
  /(?<![\p{L}\p{N}])quý\s+(\d{1,2}|một|hai|ba|bốn|tư)(?![\p{L}\p{N}])/giu;

// thứ 2 .. thứ 7
const VI_WEEKDAY_NUM_RE = /(?<![\p{L}\p{N}])thứ\s+[2-7](?![\p{L}\p{N}])/iu;

// 15 December, December 15, Dec 15th, Feb 29, 2024, 29 Feb 2025
// Comma-separated years accept any 4+ digit year token (rejecting 5+ digit malformed years);
// space-separated years match plausible 19xx-21xx years so unrelated counts like "Feb 29 1500 units" stay valid.
const EN_YEAR_OPT = String.raw`(?:\s*,\s*(\d{4,})|\s+((?:19|20|21)\d{2}))?`;
const EN_MONTH_DAY_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(?:(\d{1,2})(?:st|nd|rd|th)?\s+(${MONTHS_EN})${EN_YEAR_OPT}|(${MONTHS_EN})\s+(\d{1,2})(?:st|nd|rd|th)?${EN_YEAR_OPT})(?![\p{L}\p{N}])`,
  'giu',
);

function hasFullNumericDate(text: string): boolean {
  DMY_DATE_RE.lastIndex = 0;
  for (const match of text.matchAll(DMY_DATE_RE)) {
    const day = parseCalendarDigits(match[1] ?? '');
    const month = parseCalendarDigits(match[3] ?? '');
    const year = parseCalendarYear(match[4] ?? '');
    if (year >= 1 && isValidDayMonth(day, month, year)) return true;
  }
  YMD_DATE_RE.lastIndex = 0;
  for (const match of text.matchAll(YMD_DATE_RE)) {
    const year = parseCalendarYear(match[1] ?? '');
    const month = parseCalendarDigits(match[3] ?? '');
    const day = parseCalendarDigits(match[4] ?? '');
    if (year >= 1 && isValidDayMonth(day, month, year)) return true;
  }
  return false;
}

function hasVietnameseDate(text: string): boolean {
  if (VI_WEEKDAY_NUM_RE.test(text)) return true;

  VI_DAY_MONTH_RE.lastIndex = 0;
  for (const match of text.matchAll(VI_DAY_MONTH_RE)) {
    const day = parseCalendarDigits(match[1] ?? '');
    const month = parseViMonthOrQuarter(match[2] ?? '');
    const year = match[3] !== undefined ? parseCalendarYear(match[3]) : undefined;
    if (year !== -1 && isValidDayMonth(day, month, year)) return true;
  }

  VI_DAY_ONLY_RE.lastIndex = 0;
  for (const match of text.matchAll(VI_DAY_ONLY_RE)) {
    const day = parseCalendarDigits(match[1] ?? '');
    if (day >= 1 && day <= 31) return true;
  }

  VI_MONTH_ONLY_RE.lastIndex = 0;
  for (const match of text.matchAll(VI_MONTH_ONLY_RE)) {
    const before = text.slice(0, match.index ?? 0);
    if (PRECEDED_BY_DAY_RE.test(before)) continue;
    const month = parseViMonthOrQuarter(match[1] ?? '');
    if (month >= 1 && month <= 12) return true;
  }

  VI_QUARTER_RE.lastIndex = 0;
  for (const match of text.matchAll(VI_QUARTER_RE)) {
    const quarter = parseViMonthOrQuarter(match[1] ?? '');
    if (quarter >= 1 && quarter <= 4) return true;
  }

  return false;
}

function hasEnglishMonthDay(text: string): boolean {
  EN_MONTH_DAY_RE.lastIndex = 0;
  for (const match of text.matchAll(EN_MONTH_DAY_RE)) {
    let day = -1;
    let month = -1;
    let year: number | undefined;
    if (match[1] !== undefined && match[2] !== undefined) {
      day = parseCalendarDigits(match[1]);
      month = EN_MONTH_MAP[match[2].toLowerCase()] ?? -1;
      const yearToken = match[3] ?? match[4];
      year = yearToken !== undefined ? parseCalendarYear(yearToken) : undefined;
    } else if (match[5] !== undefined && match[6] !== undefined) {
      month = EN_MONTH_MAP[match[5].toLowerCase()] ?? -1;
      day = parseCalendarDigits(match[6]);
      const yearToken = match[7] ?? match[8];
      year = yearToken !== undefined ? parseCalendarYear(yearToken) : undefined;
    }
    if (year !== -1 && isValidDayMonth(day, month, year)) return true;
  }
  return false;
}

// The words before a bare "15/12" that say it is a date; a day above 12 ("20/10") needs none.
const DATE_LEAD: readonly string[] = [
  'ngày',
  'mùng',
  'mồng',
  'vào',
  'trước',
  'đến',
  'tới',
  'hạn',
  'chốt',
  'hẹn',
  'on',
  'by',
  'before',
  'until',
  'due',
  'from',
  'từ',
];

// "1/2 ngày", "10/10 người": a slash pair followed by a count word is a ratio.
const SLASH_PAIR =
  /(?<![\p{L}\p{N}/.:-])(0?[1-9]|[12]\d|3[01])\/(0?[1-9]|1[0-2])(?![\p{L}\p{N}/:-]|\.\d)(?!\s*(?:%|ngày|tuần|tháng|người|giờ|phút|days?|weeks?|months?|people|hours?))/gu;

function slashDate(text: string): boolean {
  SLASH_PAIR.lastIndex = 0;
  for (const match of text.matchAll(SLASH_PAIR)) {
    const day = parseCalendarDigits(match[1] ?? '');
    const month = parseCalendarDigits(match[2] ?? '');
    if (!isValidDayMonth(day, month)) continue;
    if (day > 12) return true;
    const leadParts = text
      .slice(0, match.index ?? 0)
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim()
      .split(' ');
    const lead = leadParts[leadParts.length - 1];
    if (lead !== undefined && lead !== '' && DATE_LEAD.includes(lead)) return true;
  }
  return false;
}

/**
 * True when the line names a day, a date or a deadline: a weekday, "ngày mai", "15/12",
 * "ngày 15", "cuối tháng", "hạn chót", "next week".
 */
export function hasDate(text: string): boolean {
  const raw = safeText(text);
  if (raw.trim() === '') return false;
  // "24/7" is a round-the-clock service, not the 24th of July.
  const flat = raw.replace(/(?<![\p{L}\p{N}/])24\/7(?![\p{L}\p{N}/])/gu, ' ');
  if (
    hasFullNumericDate(flat) ||
    hasVietnameseDate(flat) ||
    hasEnglishMonthDay(flat) ||
    slashDate(flat)
  ) {
    return true;
  }
  const words = wordsOf(flat);
  return hasAny(words, WEEKDAYS) || hasAny(words, RELATIVE) || hasAny(words, DEADLINE);
}

// ---------------------------------------------------------------------------

const DETECTORS: Readonly<Record<LineFilter, (text: string) => boolean>> = Object.assign(
  Object.create(null) as Record<LineFilter, (text: string) => boolean>,
  {
    question: looksLikeQuestion,
    figure: hasFigure,
    date: hasDate,
  },
);

function getDetector(filter: unknown): ((text: string) => boolean) | undefined {
  if (typeof filter !== 'string' || !Object.hasOwn(DETECTORS, filter)) return undefined;
  return DETECTORS[filter as LineFilter];
}

/** True when the line text passes the filter. Fails closed on unknown or prototype keys. */
export function lineMatches(filter: LineFilter, text: string): boolean {
  const detector = getDetector(filter);
  return detector ? detector(text) : false;
}

/** Counts how many lines pass each deterministic filter in a single pass. */
export function filterCounts(lines: readonly { text: string }[]): Record<LineFilter, number> {
  const counts: Record<LineFilter, number> = { question: 0, figure: 0, date: 0 };
  if (!Array.isArray(lines)) return counts;
  for (const line of lines) {
    if (!line || typeof line.text !== 'string') continue;
    for (const filter of LINE_FILTERS) {
      if (DETECTORS[filter](line.text)) counts[filter] += 1;
    }
  }
  return counts;
}

/** Filters transcript segments using the active L30 filter, or returns all segments when null. */
export function filterTranscriptSegments<T extends { text: string }>(
  segments: readonly T[],
  activeFilter: LineFilter | null,
): T[] {
  if (!Array.isArray(segments)) return [];
  if (activeFilter === null || activeFilter === undefined) return [...segments];
  const detector = getDetector(activeFilter);
  if (!detector) return [];
  return segments.filter(
    (segment) =>
      segment !== null &&
      segment !== undefined &&
      typeof segment.text === 'string' &&
      detector(segment.text),
  );
}
