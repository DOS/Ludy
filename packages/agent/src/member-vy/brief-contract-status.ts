// SPDX-License-Identifier: AGPL-3.0-only
// Checks the STATUS a brief sentence gives an eSign contract against the status code wrote in the cited line (#11775). The figure checks never see it: "Hợp đồng đã hoàn tất." holds no figure, so it was kept beside a
// contract that is in progress with nobody signed.
// `briefLines` writes the line as "eSign contract for <name>: <title> (<status>; signed: A of B; expires: <date>)", with the status "sent", "in progress" or "completed". The status is read from that last parenthesis only: a
// person types the name and the title, which sit before it, so a title that spells a tail ("Bơ (completed; signed: 2 of 2)") changes nothing (#11771). A contract that was cancelled, declined or has expired is never among the
// facts (the kernel leaves it out when it reads them), so a sentence that says one of those of a cited contract is never true, and no clock is needed here.
// A closed list of Vietnamese wordings (and the plain English ones) is read, clause by clause; a wording that is not on the list is left to the other checks. The rule only ever DROPS a sentence.
import { safeNormalize } from '../mark-run-cap.ts';

export interface ContractStatusFact {
  text: string;
  title?: string | undefined;
  typed?: readonly string[] | undefined;
}

/** What a clause says of a contract: it is complete, everybody signed it, it still waits for something, it was cancelled or declined, or it has expired. */
type Claim = 'done' | 'signed' | 'open' | 'cancelled' | 'expired';

interface Contract {
  status: string;
  allSigned: boolean;
  /** The folded title, or '' when the caller did not give it. */
  title: string;
}

/** One shape for the wordings below: compatibility forms, lower case, no invisible characters, one spelling of "hủy" and "ký", single spaces. */
const fold = (text: string): string =>
  safeNormalize(text, 'NFKC')
    .toLowerCase()
    .replace(/[\p{Cf}\p{Co}]/gu, '')
    .replace(/huỷ/gu, 'hủy')
    .replace(/(?<!\p{L})kí(?!\p{L})/gu, 'ký')
    .replace(/\s+/gu, ' ')
    .trim();

const LINE_START = 'eSign contract';
const COUNTS = /^signed: (\d{1,6}) of (\d{1,6})$/u;

/** The contract of a line, read from its last parenthesis, or null when the line is not an eSign contract. A line without the tail has no known status: it supports no status at all. */
function contractOf(fact: ContractStatusFact): Contract | null {
  const text = fact.text.trim();
  if (!text.startsWith(`${LINE_START} for `) && !text.startsWith(`${LINE_START}:`)) return null;
  const title = fold(fact.title ?? '');
  const open = text.lastIndexOf('(');
  const parts = open >= 0 && text.endsWith(')') ? text.slice(open + 1, -1).split('; ') : [];
  const at = parts.findIndex((part) => COUNTS.test(part));
  // The status is the part before the counts; a line with no status starts with the counts.
  if (at !== 0 && at !== 1) return { status: '', allSigned: false, title };
  const counts = COUNTS.exec(parts[at] as string) as RegExpExecArray;
  return { status: at === 1 ? (parts[0] as string) : '', allSigned: Number(counts[2]) > 0 && Number(counts[1]) >= Number(counts[2]), title };
}

const L = '(?<!\\p{L})';
const R = '(?!\\p{L})';
const re = (body: string): RegExp => new RegExp(`${L}(?:${body})${R}`, 'gu');

const CLAIMS: readonly (readonly [Claim, RegExp])[] = [
  ['done', re('(?:đã )?(?:được )?(?:hoàn tất|hoàn thành)|(?:đã|xem như|coi như) xong|đã có hiệu lực|(?:is|was|been|has|already|now|fully) (?:completed|complete|finalized|finalised)')],
  ['signed', re('(?:đã )?(?:được )?ký (?:xong|hết|đủ|đầy đủ|trọn vẹn)|(?:đã|được) ký(?= ?$| rồi| với| ngày)|fully signed')],
  ['open', re('(?:chờ|đợi)(?: \\S+){0,4} ký|đang (?:được )?ký|ký dở|dở dang|đang tiến hành|in progress|(?:awaiting|pending)(?: \\S+){0,2} signatures?')],
  ['cancelled', re('(?:đã|bị|được)(?: \\S+){0,2} (?:hủy|chấm dứt|từ chối|thu hồi|vô hiệu)|hủy rồi|vô hiệu|(?:is|was|been|has) (?:cancelled|canceled|voided|declined|terminated)')],
  ['expired', re('(?:đã|bị) (?:hết|quá)(?: thời)? hạn|(?:hết|quá) hạn(?: ký)? rồi|hết hạn(?: ký)?(?= ?$)|hết hiệu lực|(?:is|was|been|has|already) expired')],
];

// The words just before a wording that take it back ("chưa hoàn tất"), put it in the future ("cần hoàn tất", "sắp hết hạn") or in a condition ("sau khi ký xong").
const NEGATED = /(?<!\p{L})(?:chưa|không|chẳng|chả|not|never)(?: \S+){0,2} ?$/u;
const AHEAD = /(?<!\p{L})(?:sẽ|sắp|cần|phải|để|dự kiến|hạn|chờ|đợi|nhằm|muốn|kịp|mong|hãy|nên|gần|gần như|will|must|to be)(?: \S+){0,2} ?$/u;
const CONDITION = /(?<!\p{L})(?:nếu|khi|if|when|once|until|after|before)(?: \S+){0,3} ?$/u;
// "hoàn tất trước ngày ...": a deadline; "hoàn tất 1 trên 2 chữ ký": a count, which the count labels check.
const DEADLINE = /^ (?:\S+ ){0,2}trước(?!\p{L})/u;
const COUNTED = /^[ :]*\d{1,3}(?![\d./-])/u;

// Where a name a person typed was taken out of the sentence: a title (one character per cited contract) and a party.
const TITLE_MARK = 0xe000;
const PARTY_MARK = '\uf000';

// Someone who signs, as the subject of "ký": one of the signers having signed says nothing of the contract ("mới 1 bên ký xong"), all of them does ("cả hai bên đã ký xong").
const EVERY_SIGNER = /(?<!\p{L})(?:cả|đủ|tất cả|mọi|các|toàn bộ|đôi|(?<!(?:trên|trong) )hai) ?(?:\S+ ){0,2}(?:bên|người|chữ ký)(?!\p{L})/u;
const SOME_SIGNER = /(?<!(?:với|của|cho|giữa) )(?:\d|\uf000|(?<!\p{L})(?:người|bên|anh|chị|ông|bà|khách|đối tác|công ty|giám đốc|mình|chúng ta|nhóm|một|hai|ba|bốn|năm)(?!\p{L}))/u;
const CONTRACT_WORD = /(?<!\p{L})(?:hợp đồng|contracts?|esign)(?!\p{L})|[\ue000-\uefff]/gu;

/** What a clause says of the contract, each wording once. */
function claimsOf(clause: string): Claim[] {
  const claims: Claim[] = [];
  for (const [claim, pattern] of CLAIMS) {
    for (const match of clause.matchAll(pattern)) {
      const before = clause.slice(0, match.index);
      const after = clause.slice(match.index + match[0].length);
      const past = /^(?:đã|bị|xem|coi) /u.test(match[0]);
      const unfinished = claim === 'done' || claim === 'signed';
      if (NEGATED.test(before)) {
        if (unfinished) claims.push('open');
        continue;
      }
      if (claim === 'open') {
        claims.push(claim);
        continue;
      }
      if (CONDITION.test(before)) continue;
      if ((!past && AHEAD.test(before)) || (unfinished && !past && DEADLINE.test(after))) {
        if (unfinished) claims.push('open');
        continue;
      }
      if (unfinished && COUNTED.test(after)) continue;
      if (claim === 'signed') {
        // The subject is what stands between the last "hợp đồng" and the verb.
        const from = [...before.matchAll(CONTRACT_WORD)].at(-1)?.index ?? 0;
        const subject = before.slice(from);
        if (!EVERY_SIGNER.test(subject) && SOME_SIGNER.test(subject)) continue;
      }
      claims.push(claim);
    }
  }
  if (/(?<!\p{L})chưa(?: \S+){0,2} ký(?!\p{L})/u.test(clause)) claims.push('open');
  return claims;
}

// What another cited fact (a decision, an item, an obligation) must write of a contract for a sentence that cites it too to say the same.
const CONTRACT_TALK = /(?<!\p{L})(?:hợp đồng|contract|ký|confirmed obligation)(?!\p{L})/u;
const SAID_ELSEWHERE: Readonly<Record<Claim, RegExp>> = {
  done: /hoàn tất|hoàn thành|(?<!\p{L})xong(?!\p{L})|hiệu lực|completed/u,
  signed: /đã ký|được ký|ký (?:xong|hết|đủ)|(?<!\p{L})signed/u,
  open: /chờ|đợi|chưa|dở|đang/u,
  cancelled: /hủy|chấm dứt|từ chối|thu hồi|vô hiệu|cancel|declin|terminat/u,
  expired: /hết hạn|quá hạn|hết hiệu lực|expire|overdue/u,
};

const supports = (contract: Contract, claim: Claim): boolean => {
  if (claim === 'done') return contract.status === 'completed';
  if (claim === 'signed') return contract.status === 'completed' || contract.allSigned;
  if (claim === 'open') return contract.status === 'in progress' || contract.status === 'sent';
  return false;
};

/**
 * Whether a typed piece may be taken out of a sentence before its status is read, so that a title such as "Hợp đồng hoàn thành công trình" is not read as a status. A piece that states a status itself ("đã hoàn tất", "Hợp đồng
 * hoàn tất") stays in: a sentence with those words is read as saying them.
 */
function isPlainName(piece: string): boolean {
  if (piece.length < 2) return false;
  for (const [, pattern] of CLAIMS) {
    for (const match of piece.matchAll(pattern)) {
      if (/^(?:đã|bị|đang|được|is|was|been|has) /u.test(match[0])) return false;
      if (/^(?:hợp đồng)? ?$/u.test(piece.slice(0, match.index))) {
        if (match.index + match[0].length === piece.length) return false;
      }
    }
  }
  return !/(?<!\p{L})(?:đã|chưa|bị)(?!\p{L})/u.test(piece);
}

const wordsIn = (text: string): Set<string> => new Set(text.match(/[\p{L}\p{N}]+/gu) ?? []);
// A new clause; a point or a comma inside a number or a date is not one, nor a colon before a count ("Đã ký: 1 trên 2").
const CLAUSE_END = /[;!?()\n]|:(?! ?\d)|[.,](?!\d)| (?:và|nhưng|còn|mà|song|and|but) /u;
// A clause that goes on about the same subject starts with what happened to it.
const GOES_ON = /^ ?(?:đã|đang|vẫn|hiện|bị|chưa|được|cũng|nay|mới|sắp|sẽ|chờ|hoàn|ký|hết)(?!\p{L})/u;
const ALL_OF_THEM = /(?<!\p{L})(?:cả|đều|các|tất cả|mọi|những|both|all)(?!\p{L})/u;

/**
 * Whether every status a sentence gives a contract is the status of a cited eSign contract line, read from the line's code-written tail. A sentence that cites no such line is not looked at. A clause that names one of several
 * cited contracts is held to that one, "cả hai hợp đồng" to all of them, any other clause to one of them. When the sentence cites other facts as well, only the clauses about a contract are read, and a status one of those
 * facts writes of a contract is supported too.
 */
export function contractStatusHolds(sentenceText: string, cited: readonly ContractStatusFact[]): boolean {
  const contracts: Contract[] = [];
  const others: string[] = [];
  const parties = new Set<string>();
  for (const fact of cited) {
    const contract = contractOf(fact);
    if (contract === null) {
      const other = fold(fact.text);
      if (other !== '') others.push(other);
      continue;
    }
    contracts.push(contract);
    for (const piece of fact.typed ?? []) if (fold(piece) !== contract.title) parties.add(fold(piece));
  }
  if (contracts.length === 0) return true;

  let text = fold(sentenceText);
  // The longest name first, so a title inside another one does not cut it.
  const names = [...contracts.map((c, i) => [c.title, String.fromCharCode(TITLE_MARK + i)] as const), ...[...parties].map((p) => [p, PARTY_MARK] as const)];
  for (const [name, mark] of names.sort((a, b) => b[0].length - a[0].length)) if (isPlainName(name)) text = text.replaceAll(name, mark);

  const titleWords = contracts.map((c) => wordsIn(c.title));
  const ownWords = titleWords.map((words, i) => [...words].filter((w) => !titleWords.some((other, j) => j !== i && contracts[j]?.title !== contracts[i]?.title && other.has(w))));
  // The contracts a clause names: by a whole title, else by the words only one of the titles has; none when it does not tell them apart.
  const namedIn = (clause: string): Contract[] => {
    const whole = contracts.filter((_, i) => clause.includes(String.fromCharCode(TITLE_MARK + i)));
    if (whole.length > 0) return contracts.filter((c) => whole.some((w) => w.title === c.title));
    if (contracts.length === 1) return [];
    const words = wordsIn(clause);
    const hits = contracts.filter((_, i) => (ownWords[i] ?? []).some((w) => words.has(w)));
    return hits.length < contracts.length ? hits : [];
  };

  const talk = others.filter((other) => CONTRACT_TALK.test(other));
  let subject: readonly Contract[] | null = others.length === 0 ? contracts : null;
  let every = false;
  for (const clause of text.split(CLAUSE_END)) {
    const named = namedIn(clause);
    const about = named.length > 0 || clause.search(CONTRACT_WORD) >= 0;
    if (about) {
      subject = named.length > 0 ? named : contracts;
      every = subject.length > 1 && ALL_OF_THEM.test(clause);
    } else if (others.length > 0 && !GOES_ON.test(clause)) subject = null;
    if (subject === null) continue;
    const held = subject;
    for (const claim of claimsOf(clause)) {
      if (every ? held.every((c) => supports(c, claim)) : held.some((c) => supports(c, claim))) continue;
      if (!talk.some((other) => SAID_ELSEWHERE[claim].test(other))) return false;
    }
  }
  return true;
}
