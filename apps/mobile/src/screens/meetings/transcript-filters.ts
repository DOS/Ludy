// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic client-side L30 smart transcript filters for Ludy Mobile (issue #9632, Refs #4889):
// pure VN/EN word and pattern detectors matching Web (`apps/app/src/lib/transcript-filters.ts`).
// Zero AI calls, zero server requests, nothing stored, and zero JS number arithmetic on monetary amounts.

export const LINE_FILTERS = ['question', 'figure', 'date'] as const;
export type LineFilter = (typeof LINE_FILTERS)[number];

function safeText(text: unknown): string {
  return typeof text === 'string' ? text : '';
}

// A line's words, lower case, Unicode form C (the marks stay: "ai" is who, "ải" is not),
// punctuation read as a space, a space at each end so a whole word is found with its spaces.
function wordsOf(text: string): string {
  return ` ${text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
}

const has = (words: string, phrase: string): boolean => words.includes(` ${phrase} `);
const hasAny = (words: string, phrases: readonly string[]): boolean =>
  phrases.some((p) => has(words, p));

// ---------------------------------------------------------------------------
// Questions

// A sentence ends at . ! ? … followed by a space (so "3.5" and "9:30" stay whole).
function sentences(text: string): string[] {
  return text
    .normalize('NFC')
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
    String.raw`(?:^|[^\p{L}\p{N}])${NUMBER_WORDS}(?:\s+${NUMBER_WORDS})*\s+(?:triệu|tỷ|tỉ|nghìn|ngàn)(?![\p{L}])`,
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
const DATE_LIKE = /\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?|\d{4}-\d{2}-\d{2}|\d{1,2}\.\d{1,2}\.\d{2,4}/gu;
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
  const flat = raw.normalize('NFC');
  return FIGURE_RULES.some((rule) => rule.test(flat)) || bareFigure(flat);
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

const MONTHS_EN = String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)`;

const DATE_RULES: readonly RegExp[] = [
  // 15/12/2026, 15-12-2026, 15.12.2026, 2026-12-15: a date with its year.
  // A bare "15/12" is checked by `slashDate`, since "1/2", "10/10" and "3-5" are also fractions, scores and ranges.
  /(?<![\p{L}\p{N}/.:-])(?:(?:0?[1-9]|[12]\d|3[01])[/.-](?:0?[1-9]|1[0-2])[/.-](?:\d{4}|\d{2})|\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))(?![\p{L}\p{N}/:-])/u,
  // ngày 15, ngày 15 tháng 12, ngày 15/12, mùng 5, mồng 5
  /(?<![\p{L}\p{N}])(?:ngày|mùng|mồng)\s+[0-3]?\d(?![\p{L}\p{N}])/iu,
  // 15 tháng 12, tháng 12, quý 3
  /(?<![\p{L}\p{N}])(?:tháng|quý)\s+(?:\d{1,2}|một|hai|ba|bốn|tư|năm|sáu|bảy|tám|chín|mười)(?![\p{L}\p{N}])/iu,
  /(?<![\p{L}\p{N}])[0-3]?\d\s+tháng\s+[01]?\d(?![\p{L}\p{N}])/iu,
  // 15 December, December 15, Dec 15th
  new RegExp(
    String.raw`(?<![\p{L}\p{N}])(?:[0-3]?\d(?:st|nd|rd|th)?\s+${MONTHS_EN}|${MONTHS_EN}\s+[0-3]?\d(?:st|nd|rd|th)?)(?![\p{L}\p{N}])`,
    'iu',
  ),
  // thứ 2 .. thứ 7
  /(?<![\p{L}\p{N}])thứ\s+[2-7](?![\p{L}\p{N}])/iu,
];

// The words before a bare "15/12" that say it is a date; a day above 12 ("20/10") needs none.
const DATE_LEAD: readonly string[] = [
  'ngày',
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
  /(?<![\p{L}\p{N}/.:-])(0?[1-9]|[12]\d|3[01])\/(0?[1-9]|1[0-2])(?![\p{L}\p{N}/:-])(?!\s*(?:%|ngày|tuần|tháng|người|giờ|phút|days?|weeks?|months?|people|hours?))/gu;
const DAY_ABOVE_TWELVE_RE = /^(?:1[3-9]|2\d|3[01])$/;

function slashDate(text: string): boolean {
  SLASH_PAIR.lastIndex = 0;
  for (const match of text.matchAll(SLASH_PAIR)) {
    const dayToken = match[1] ?? '';
    if (DAY_ABOVE_TWELVE_RE.test(dayToken)) return true;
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
  const flat = raw.normalize('NFC').replace(/(?<![\p{L}\p{N}/])24\/7(?![\p{L}\p{N}/])/gu, ' ');
  if (DATE_RULES.some((rule) => rule.test(flat)) || slashDate(flat)) return true;
  const words = wordsOf(flat);
  return hasAny(words, WEEKDAYS) || hasAny(words, RELATIVE) || hasAny(words, DEADLINE);
}

// ---------------------------------------------------------------------------

const DETECTORS: Readonly<Record<LineFilter, (text: string) => boolean>> = {
  question: looksLikeQuestion,
  figure: hasFigure,
  date: hasDate,
};

/** True when the line text passes the filter. */
export function lineMatches(filter: LineFilter, text: string): boolean {
  return DETECTORS[filter](text);
}

/** Counts how many lines pass each deterministic filter in a single pass. */
export function filterCounts(lines: readonly { text: string }[]): Record<LineFilter, number> {
  const counts: Record<LineFilter, number> = { question: 0, figure: 0, date: 0 };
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
  if (!activeFilter) return [...segments];
  return segments.filter((segment) => segment && typeof segment.text === 'string' && DETECTORS[activeFilter](segment.text));
}
