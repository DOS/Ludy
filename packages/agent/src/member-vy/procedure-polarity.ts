// SPDX-License-Identifier: AGPL-3.0-only
// A procedure step that turns the OBLIGATION of a cited line around (#9394, after #9323): "Đừng bỏ qua quy tắc hai người ký." says two people sign, and the steps "Không cần hai người ký." and "Bỏ qua hai người ký." say they need not.
// The shared negation check (`negationFlippedAgainst`) counts negation words and lets a side through that holds a word negating by itself ("bỏ", "free", "optional"), so it cannot see these rewordings; a procedure is
// all about "must" and "need not", so this is its own small, deterministic check, run by code and never by the model, drop-only.
//
// Each clause is read for one polarity: REQUIRE (a negated skip, "đừng bỏ qua", "không được thiếu", "never skip", or "phải", "bắt buộc", "must", "always") or WAIVE ("không cần", "khỏi cần", "không bắt buộc", "miễn", "no need",
// "optional", or a bare skip, "bỏ qua", "skip"). A clause with markers of both kinds, or of none, has no polarity. A step clause is flagged only when it has a polarity, at least one clause of the cited text says what it says
// (at least two content words in common and 60% of its own), and EVERY such clause has the OPPOSITE polarity, and NO clause of the cited text, matching or not, has the step's own polarity: a cited text that also supports the step's polarity anywhere (a conditional rule says both), or that has no polarity, never flags it. It says "not
// inverted" whenever it cannot tell. Linear in the two texts: no pattern backtracks, clauses are split by a scan.
import { safeNormalize } from '../mark-run-cap.ts';

type Polarity = 'oblige' | 'waive';

const NO_LETTER_BEFORE = '(?<![\\p{L}\\p{N}_])';
const NO_LETTER_AFTER = '(?![\\p{L}\\p{N}_])';
const wordsRe = (alternatives: string): RegExp => new RegExp(`${NO_LETTER_BEFORE}(?:${alternatives})${NO_LETTER_AFTER}`, 'giu');

// Up to three words may stand between a negation and the verb of leaving something out ("never ever skip", "không bao giờ được bỏ qua", "không ai được phép bỏ qua", "don't you ever skip", "do not have anyone skip"): ANY words, because the
// phrasings are open-ended and a phrasing the pattern missed reads as a bare skip, a waiver, so that a step which waives the rule would be kept. The gap may NOT hold a word that turns the negation into a waiver or an encouragement, which
// read as a requirement made honest steps drop (#12055): "need to", "have to" ("don't have to skip", "do not need to skip"; "have anyone skip" and "need anyone to skip" are causative and stay open), "cần" before "phải" or a verb of
// checking ("Không cần kiểm tra thiếu sót" read "cần kiểm tra" as the gap and "thiếu" as a negated skip), and "hesitate", "afraid", "reluctant", "worry", "ngại", "ngần", "lo", "sợ" ("Do not hesitate to skip", "Đừng ngại bỏ qua",
// "Không cần lo bỏ qua": the speaker says it is fine to skip). An EXCLUSION list on the keep side, never an allow list on the drop side.
const NEGATION_GAP_BARRED = `cần(?=\\s+(?:phải|kiểm|xem|soát|rà|đối))|(?:need|needs|have|has)(?=\\s+to${NO_LETTER_AFTER})|hesitate|hesitating|afraid|reluctant|worry|worried|ngại|ngần|lo|sợ`;
const NEGATION_GAP = `(?:\\s+(?!(?:${NEGATION_GAP_BARRED})${NO_LETTER_AFTER})[\\p{L}']+){0,3}?`;
// A negation within up to three words before a verb of leaving something out ("do not ever skip", "never really skip", "không bao giờ được bỏ qua"; a looser reading only reads more as a requirement, which makes the check silent): the rule is kept ("đừng bỏ qua", "không được bỏ sót", "never skip", "do not forget").
const NEGATED_SKIP = wordsRe(
  [
    '(?:đừng|chớ|không|chẳng|never|don\'t|dont|cannot|can\'t|mustn\'t|shouldn\'t|won\'t|not)' + NEGATION_GAP + '\\s+(?:bỏ\\s+qua|bỏ\\s+sót|bỏ\\s+quên|bỏ\\s+luôn|bỏ\\s+bước|bỏ|thiếu|quên|sót|lược\\s+bỏ|skip|omit|miss|forget|neglect|leave\\s+out|overlook)',
    '(?:do|must|should|can|could|would|will|shall)\\s+not' + NEGATION_GAP + '\\s+(?:skip|omit|miss|forget|neglect|leave\\s+out|overlook)',
    'never' + NEGATION_GAP + '\\s+(?:skip|omit|miss|forget|neglect|leave\\s+out|overlook)',
  ].join('|'),
);
// A negated waiver is the requirement: "không phải là không cần kiểm tra" (it is not that no check is needed), "không thể không", "not optional", "not unnecessary". Read first, so the copula and the waiver inside it are not read again.
const DOUBLE_NEGATION = wordsRe(
  [
    '(?:không|chẳng)\\s+phải\\s+(?:là\\s+)?(?:không|chẳng)\\s+(?:cần|nhất\\s+thiết|bắt\\s+buộc)',
    'không\\s+thể\\s+không',
    '(?:is\\s+|are\\s+|was\\s+|were\\s+)?(?:not|never)\\s+(?:optional|unnecessary)|(?:isn\'t|aren\'t|wasn\'t|weren\'t)\\s+(?:optional|unnecessary)',
  ].join('|'),
);
// "không phải", "chưa phải", "đâu phải": the negated copula ("chưa phải hợp đồng lao động"), no obligation either way. Blanked before the requirement "phải" is read.
const COPULA_NEGATION = wordsRe('(?:không|chưa|chẳng|đâu)\\s+phải');
// A waiver said with a negation or a plain word: "không cần", "khỏi cần", "không bắt buộc", "no need", "not required", "optional".
const WAIVER = wordsRe(
  [
    '(?:không|chẳng|chưa|đỡ)\\s+(?:cần|nhất\\s+thiết|bắt\\s+buộc|yêu\\s+cầu|đòi\\s+hỏi)',
    'khỏi\\s+(?:cần|phải)',
    'miễn(?!\\s+là)(?!\\s+phí)(?!\\s+nhiệm)',
    'tùy\\s+chọn|tuỳ\\s+chọn|không\\s+bắt\\s+buộc',
    'không\\s+còn\\s+(?:cần|bắt\\s+buộc)|chỉ\\s+(?:là|mang\\s+tính)\\s+khuyến\\s+nghị|chỉ\\s+khuyến\\s+nghị|khong\\s+can|khoi\\s+can',
    '(?:isn\'t|aren\'t|wasn\'t|weren\'t)\\s+(?:required|mandatory|necessary|needed|obligatory)|no\\s+(?:need|requirement)|not\\s+(?:needed|required|necessary|mandatory|obligatory)|need\\s+not|needn\'t|(?:don\'t|doesn\'t|didn\'t|won\'t)\\s+(?:need|have)\\s+to|(?:do|does|did|will)\\s+not\\s+(?:need|have)\\s+to|optional|no\\s+longer\\s+(?:need|needed|required|necessary|applies|apply)|unnecessary|(?:only|just)\\s+(?:a\\s+)?recommend(?:ed|ation)|recommended\\s+only',
  ].join('|'),
);
// A bare verb of leaving something out, when no negation takes it back: "bỏ qua hai người ký", "skip the signature", "có thể bỏ qua".
const BARE_SKIP = wordsRe('bỏ\\s+qua|bỏ\\s+bước|bỏ\\s+luôn|lược\\s+bỏ|skip(?:ped|ping|s)?(?!\\s+(?:ahead|to|forward|back|down|over\\s+to|through))|omit(?:ted|ting|s)?|waive[ds]?|waiving');
// A plain requirement: "phải", "bắt buộc", "must", "always".
const REQUIREMENT = wordsRe('phải|bắt\\s+buộc|nhất\\s+thiết|luôn\\s+luôn|must|have\\s+to|has\\s+to|needs?\\s+to|always|required|mandatory|compulsory');

// A contrast pair: the step and a cited clause that carry DIFFERENT members of it talk about two different things ("Bỏ qua mẫu báo giá cũ." and "Phải dùng mẫu báo giá mới."), so the check stays silent. In Vietnamese the noun phrases of
// the two share most of their words, which is why the word share alone cannot tell them apart. Three members: the earlier (cũ, trước, năm ngoái, old, last, previous, draft), the current (mới, năm nay, hiện tại, new, this month, current, final) and
// the later (sau, sắp tới, next, later). Only reduces drops: a step is never flagged because of this.
const EARLIER = wordsRe('cũ|trước|năm\\s+ngoái|trước\\s+đây|ngày\\s+xưa|nháp|old|older|last|previous|previously|earlier|former|draft|outdated|legacy');
const CURRENT = wordsRe('mới|năm\\s+nay|tháng\\s+này|tuần\\s+này|hiện\\s+tại|hiện\\s+nay|chính\\s+thức|new|newer|latest|current|currently|final|this\\s+(?:month|year|week|quarter)');
const LATER = wordsRe('sau|sau\\s+này|sắp\\s+tới|(?:năm|tháng|tuần)\\s+(?:sau|tới)|next|later|following|upcoming');
const CONTRAST_MEMBERS: readonly RegExp[] = [EARLIER, CURRENT, LATER];
const contrastMembers = (text: string): Set<number> => {
  const lower = safeNormalize(text, 'NFC').toLowerCase();
  const found = new Set<number>();
  CONTRAST_MEMBERS.forEach((pattern, member) => {
    pattern.lastIndex = 0;
    if (pattern.test(lower)) found.add(member);
    pattern.lastIndex = 0;
  });
  return found;
};
const contrastDiffers = (cited: string, step: string): boolean => {
  const a = contrastMembers(cited);
  const b = contrastMembers(step);
  if (a.size === 0 || b.size === 0) return false;
  for (const member of a) if (b.has(member)) return false;
  return true;
};

// A typographic apostrophe is the plain one ("Don’t" and "Don't" are one word), as the translation negation check reads it.
const foldQuotes = (text: string): string => text.replace(/[\u2018\u2019\u02bc\u0060\u00b4]/gu, "'");

/** The polarity of one clause, or null when it has none (no marker, or markers of both kinds). */
export function polarityOf(clause: string): Polarity | null {
  let rest = foldQuotes(safeNormalize(clause, 'NFC').toLowerCase());
  let obliges = false;
  let waive = false;
  // Longest and most specific first, each match blanked so a later pattern cannot read it again ("không bắt buộc" is a waiver, not the requirement "bắt buộc").
  const take = (pattern: RegExp, kind: Polarity): void => {
    pattern.lastIndex = 0;
    if (pattern.test(rest)) {
      if (kind === 'oblige') obliges = true;
      else waive = true;
      pattern.lastIndex = 0;
      rest = rest.replace(pattern, ' ');
    }
  };
  take(DOUBLE_NEGATION, 'oblige');
  rest = rest.replace(COPULA_NEGATION, ' ');
  take(NEGATED_SKIP, 'oblige');
  take(WAIVER, 'waive');
  take(BARE_SKIP, 'waive');
  take(REQUIREMENT, 'oblige');
  if (obliges === waive) return null;
  return obliges ? 'oblige' : 'waive';
}

// The words a clause says what it is about: letters and digits, at least two characters, without the marker words and the small words of any sentence.
const MARKER_WORDS = new Set([
  'đừng', 'chớ', 'không', 'còn', 'khuyến', 'nghị', 'chỉ', 'chẳng', 'chưa', 'khỏi', 'cần', 'phải', 'được', 'nên', 'thể', 'bỏ', 'qua', 'sót', 'quên', 'thiếu', 'bước', 'luôn', 'lược', 'miễn', 'bắt', 'buộc', 'nhất', 'thiết', 'yêu', 'cầu', 'đòi', 'hỏi',
  'never', 'not', 'longer', 'doesn', 'didn', 'won', 'shouldn', 'does', 'did', 'will', 'needed', 'recommended', 'recommendation', 'only', 'just', 'apply', 'applies',  'dont', 'don', 'no', 'need', 'needs', 'must', 'should', 'have', 'has', 'skip', 'omit', 'miss', 'forget', 'always', 'required', 'optional', 'mandatory', 'necessary', 'leave', 'out', 'the', 'to', 'do', 'can', 'cannot',
]);
const SMALL_WORDS = new Set([
  'và', 'với', 'của', 'cho', 'thì', 'là', 'về', 'các', 'những', 'một', 'mà', 'nhưng', 'này', 'đó', 'ấy', 'khi', 'cũng', 'đã', 'sẽ', 'đang', 'rồi', 'em', 'anh', 'chị', 'mình', 'tôi', 'ta', 'có', 'ở', 'tại', 'để', 'bằng', 'theo', 'quy', 'tắc',
  'an', 'of', 'for', 'with', 'and', 'in', 'on', 'at', 'is', 'are', 'was', 'were', 'be', 'it', 'we', 'they', 'you', 'this', 'that', 'by', 'as', 'from', 'but', 'rule', 'step',
]);
// An English plural is read as its singular ("signatures" and "signature" are one word), so a step in the plural meets the line in the singular.
const stem = (word: string): string => (word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : word);
const contentWords = (text: string): Set<string> =>
  new Set((foldQuotes(safeNormalize(text, 'NFC').toLowerCase()).match(/[\p{L}\p{N}]{2,}/gu) ?? []).filter((word) => !MARKER_WORDS.has(word) && !SMALL_WORDS.has(word)).map(stem));

// Clauses end at a sentence mark, a semicolon, a colon, a comma or a line break, by one scan (no pattern that can backtrack on white space), and a clause is cut again at a joining or subordinating word ("Bỏ qua kiểm tra thủ công và chạy kiểm tra tự động": two
// actions, and the waiver of the first is no waiver of the second ("còn" is not cut: "không còn cần" is a waiver); "Bỏ qua các file nháp khi gửi báo cáo": the waiver is of the files, not of the sending).
const CONJUNCTIONS = new Set(['và', 'rồi', 'nhưng', 'mà', 'khi', 'nếu', 'để', 'vì', 'bởi', 'and', 'but', 'then', 'while', 'whereas', 'when', 'if', 'unless', 'because', 'before', 'after', 'once', 'until', 'since', 'so']);
function clausesOf(text: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  for (let at = 0; at < text.length; at += 1) {
    const ch = text[at] as string;
    if (ch === '.' || ch === '!' || ch === '?' || ch === ';' || ch === ':' || ch === ',' || ch === '\n' || ch === '。') {
      if (at > start) pieces.push(text.slice(start, at));
      start = at + 1;
    }
  }
  if (start < text.length) pieces.push(text.slice(start));
  const clauses: string[] = [];
  for (const piece of pieces) {
    let words: string[] = [];
    for (const word of piece.split(/\s+/u)) {
      if (word === '') continue;
      if (CONJUNCTIONS.has(word.toLowerCase())) {
        if (words.length > 0) clauses.push(words.join(' '));
        words = [];
        continue;
      }
      words.push(word);
    }
    if (words.length > 0) clauses.push(words.join(' '));
  }
  return clauses;
}

const MIN_SHARED = 2;
const MIN_SHARE = 0.6;
const MAX_CLAUSES = 400;
const MAX_CLAUSE_CHARS = 600;

// A word that points back at what the clause before it said.
const ANAPHOR = new RegExp(`${NO_LETTER_BEFORE}(?:đó|ấy|kia|còn\\s+lại|ngoài\\s+ra|ngược\\s+lại|that|those|otherwise|the\\s+rest|else)${NO_LETTER_AFTER}`, 'iu');
// (#12100) An anaphoric clause is ELLIPTICAL: it says only that the other case is waived or required and leaves the object to the clause it points back at ("dưới mức đó thì không cần", "còn lại thì không cần đâu", "below that it is optional", "otherwise it is compulsory"). An unrelated clause that merely starts with an anaphor names an object of its own ("Còn lại hôm nay không cần mang laptop.", "Otherwise parking is optional.") and backs nothing. So an anaphor backs the step only when every content word left after blanking its closed polarity markers is a word of the anaphor itself, a word of comparison, a spoken particle or pro-verb, or a word the clause before it or the step already has (it restates the object it points back at).
// The words are the ones of `contentWords` (lower case, plural cut: "less" is read as "les").
const ANAPHOR_WORDS: ReadonlySet<string> = new Set(['lại', 'ngoài', 'ra', 'ngược', 'phần', 'kia', 'rest', 'else', 'otherwise', 'those', 'anything', 'everything', 'them', 'cái', 'thứ', 'khoản', 'mấy', 'thôi', 'trừ', 'except', 'other', 'apart', 'remaining', 'all', 'case']);
const COMPARISON_WORDS: ReadonlySet<string> = new Set(['dưới', 'trên', 'mức', 'quá', 'vượt', 'thấp', 'cao', 'nhỏ', 'lớn', 'ít', 'nhiều', 'hơn', 'trường', 'hợp', 'below', 'above', 'under', 'over', 'les', 'more', 'than', 'threshold', 'limit', 'số', 'ngưỡng', 'hạn', 'beyond', 'amount', 'figure', 'value']);
const PARTICLE_WORDS: ReadonlySet<string> = new Set(['đâu', 'nhé', 'nha', 'nhá', 'nữa', 'hết', 'cả', 'làm', 'really', 'actually', 'anymore', 'done']);
// Closed-phrase polarity patterns (no arbitrary-word gap, so NEGATED_SKIP is omitted on purpose): blanking them stops polarity wording itself ("tùy chọn", "isn't required", "compulsory") from looking like a new object.
const CLOSED_POLARITY_MARKERS: readonly RegExp[] = [DOUBLE_NEGATION, COPULA_NEGATION, WAIVER, BARE_SKIP, REQUIREMENT];
function stripClosedPolarity(clause: string): string {
  let rest = foldQuotes(safeNormalize(clause, 'NFC').toLowerCase());
  for (const pattern of CLOSED_POLARITY_MARKERS) {
    pattern.lastIndex = 0;
    rest = rest.replace(pattern, ' ');
    pattern.lastIndex = 0;
  }
  return rest;
}
function onlyAnaphor(clauseText: string, previous: ReadonlySet<string>, step: ReadonlySet<string>): boolean {
  for (const word of contentWords(stripClosedPolarity(clauseText))) {
    if (!ANAPHOR_WORDS.has(word) && !COMPARISON_WORDS.has(word) && !PARTICLE_WORDS.has(word) && !previous.has(word) && !step.has(word)) return false;
  }
  return true;
}
interface CitedClause {
  readonly text: string;
  readonly polarity: Polarity | null;
  readonly words: ReadonlySet<string>;
  // Which source line (segment) the clause was cut from.
  readonly seg: number;
}
const sharedWords = (words: ReadonlySet<string>, other: ReadonlySet<string>): number => {
  let shared = 0;
  for (const word of words) if (other.has(word)) shared += 1;
  return shared;
};

/**
 * Whether a step turns the obligation of the lines it cites around: a clause of the step that says "need not" about what a cited clause says "must", or "must" about what it says "need not". Drop-only; false whenever it
 * cannot tell.
 */
export function obligationInverted(citedText: string, stepText: string, segments?: readonly string[]): boolean {
  // The limits fail CLOSED: the first MAX_CLAUSES clauses are read and a clause over MAX_CLAUSE_CHARS is skipped, never the whole check (a step may cite a long honest line beside an injected waiver, and that must not switch the check off, #12055).
  // Without the lines (none given, or an empty list: never "nothing to read", which would switch the check off) the text is cut at its line breaks, so lines of the cited text are still apart and an unrelated waiver on the next line backs nothing.
  const pieces = (segments !== undefined && segments.length > 0 ? segments : citedText.split('\n')).flatMap((segment, seg) => clausesOf(segment).map((text) => ({ text, seg })));
  const cited: CitedClause[] = pieces
    .slice(0, MAX_CLAUSES)
    .filter((piece) => piece.text.length <= MAX_CLAUSE_CHARS)
    .map((piece) => ({ text: piece.text, seg: piece.seg, polarity: polarityOf(piece.text), words: contentWords(piece.text) }));
  if (!cited.some((clause) => clause.polarity !== null)) return false;
  const stepWords = contentWords(stepText);
  for (const part of clausesOf(stepText).slice(0, MAX_CLAUSES)) {
    const polarity = polarityOf(part);
    if (polarity === null) continue;
    const said = contentWords(part);
    if (said.size < MIN_SHARED) continue;
    const matching = cited.filter((clause) => {
      let shared = 0;
      for (const word of clause.words) if (said.has(word)) shared += 1;
      return shared >= MIN_SHARED && shared / said.size >= MIN_SHARE;
    });
    // A cited clause of the step's own polarity that is ABOUT what the step says backs the step: it shares at least MIN_SHARED content words with the WHOLE step, not with this clause alone ("Trên 50 triệu phải hai người ký, dưới 5 triệu thì không
    // cần." backs "Không cần hai người ký nếu dưới 5 triệu.": the waiver clause shares "dưới 5 triệu" with the step, whose condition is cut into a clause of its own). Any cited clause of that polarity used to back it, so a step that cites an
    // unrelated waiver line beside the rule ("Hôm nay không cần mang laptop.") switched the check off, and the model picks the cites (#12055, the review of #12099).
    // The other way a clause is about the step: it points back at the clause before it with an anaphor ("dưới mức đó thì không cần", "below that it is optional", "còn lại thì không cần") and THAT clause is about the step.
    // The third way: the clause sits in the SAME source line as a clause that matches this part of the step, and shares at least one content word with the whole step. A rule and its exception said in one line ("Hai chữ ký là bắt buộc, trừ mẫu thì tùy chọn.") belong together even when the condition is a single word, while an unrelated waiver in a line of its own backs nothing (#12100, the segment cure of #12055).
    const matchingSet = new Set(matching);
    const matchingIn = new Map<number, number>();
    for (const m of matching) matchingIn.set(m.seg, (matchingIn.get(m.seg) ?? 0) + 1);
    const sameSegmentAnchor = cited.some((clause) => clause.polarity === polarity && sharedWords(clause.words, stepWords) >= 1 && (matchingIn.get(clause.seg) ?? 0) - (matchingSet.has(clause) ? 1 : 0) > 0);
    if (sameSegmentAnchor || cited.some((clause, at) => clause.polarity === polarity && (sharedWords(clause.words, stepWords) >= MIN_SHARED || (ANAPHOR.test(safeNormalize(clause.text, 'NFC')) && at > 0 && sharedWords((cited[at - 1] as CitedClause).words, stepWords) >= MIN_SHARED && onlyAnaphor(clause.text, (cited[at - 1] as CitedClause).words, stepWords))))) continue;
    const opposite: Polarity = polarity === 'oblige' ? 'waive' : 'oblige';
    // Silent when a matching cited clause carries the other member of a contrast pair (old and new, last and this month).
    if (matching.some((clause) => contrastDiffers(clause.text, part))) continue;
    if (matching.length > 0 && matching.every((clause) => clause.polarity === opposite)) return true;
  }
  return false;
}
