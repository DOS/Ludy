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

/** What a clause says of a contract: a signature is missing, nobody signed, it is complete, everybody signed it, it still waits for something, it was cancelled or declined, or it has expired. */
type Claim = 'missing' | 'nobody' | 'done' | 'signed' | 'open' | 'cancelled' | 'expired';

interface Contract {
  status: string;
  signed: number;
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
    .replace(/hoá(?!\p{L})/gu, 'hóa')
    .replace(/\s+/gu, ' ')
    // The "bị" of "thiết bị" and "trang bị" is no passive.
    .replace(/(?<!\p{L})(thiết|trang) bị(?!\p{L})/gu, '$1bị')
    // "HĐ" is a contract, but an invoice in "số HĐ", "xuất HĐ" and "2 HĐ".
    .replace(/(?<!(?:số|xuất|lập|\d) )(?<!\p{L})hđ(?!\p{L})/gu, 'hợp đồng')
    // "đăng ký", "ký quỹ" and "ký gửi" sign nothing: written as one word, they are read as none of the wordings.
    .replace(/(?<!\p{L})(?:đăng ký|ký (?:quỹ|gửi))(?!\p{L})/gu, (word) => word.replace(' ', '').replace('ký', 'ky'))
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
  if (at !== 0 && at !== 1) return { status: '', signed: 0, allSigned: false, title };
  const counts = COUNTS.exec(parts[at] as string) as RegExpExecArray;
  return { status: at === 1 ? (parts[0] as string) : '', signed: Number(counts[1]), allSigned: Number(counts[2]) > 0 && Number(counts[1]) >= Number(counts[2]), title };
}

const L = '(?<!\\p{L})';
const R = '(?!\\p{L})';
const re = (body: string): RegExp => new RegExp(`${L}(?:${body})${R}`, 'gu');

const CLAIMS: readonly (readonly [Claim, RegExp])[] = [
  ['done', re('(?:đã )?(?:được )?(?:hoàn tất|hoàn thành)|(?:đã|xem như|coi như|chưa) xong|(?:đã )?có hiệu lực|(?:is|was|been|has|already|now|fully) (?:completed|complete|finalized|finalised)')],
  // "đã được hai bên ký" is a signature; "đã được gửi cho khách ký" is not.
  ['signed', re('(?:đã )?(?:được )?ký (?:xong|hết|đủ|đầy đủ|trọn vẹn|thành công)|(?:đã|được) ký|ký rồi|đã (?:có |nhận |thu )?(?:đầy )?đủ (?:\\S+ )?chữ ký|(?:đã|vừa)(?: (?:chính thức|kịp(?: thời)?|sớm|vừa|mới|thực sự|cuối cùng|cùng|nhanh chóng)){1,2} ký|vừa ký|đã có chữ ký của (?:khách|đối tác|bên|phía|mình|chúng ta|\uf000)|đã có chữ ký của (?:cả )?(?:hai|các|mọi) (?:bên|người)|đã được(?: (?!(?:gửi|chuyển|đưa|trình|nhắc|mời|để|chờ|đợi|trước|khi|sẵn)(?!\\p{L}))\\S+){1,4} ký|(?:is|was|been|has|already|now|fully) signed')],
  ['open', re('(?:chờ|đợi)(?: (?!(?:sau|từ|khi|kể)(?!\\p{L}))\\S+){0,4} ký|đang (?:(?:được|trong quá trình|(?:ở|trong) (?:bước|giai đoạn)) )?ký|ký dở|dở dang|đang tiến hành(?= ?$| ký)|thiếu (?:\\S+ ){0,2}chữ ký|in progress|(?:awaiting|pending)(?: \\S+){0,2} signatures?')],
  ['cancelled', re('(?:đã|(?<!chuẩn )bị|được)(?: (?!(?:chuẩn|đề nghị|yêu cầu|muốn|định|dọa|đòi|xin|hỏi|bàn|thảo luận|xem xét|cân nhắc)(?!\\p{L}))\\S+){0,2} (?:hủy|chấm dứt|từ chối|thu hồi|vô hiệu)|hủy rồi|vô hiệu|(?:hủy|hủy bỏ|chấm dứt|từ chối)(?: ký)? hợp đồng|từ chối ký|(?:is|was|been|has) (?:cancelled|canceled|voided|declined|terminated)')],
  ['expired', re('(?:đã|(?<!chuẩn )bị) (?:hết|quá)(?: thời)? hạn|(?:hết|quá) hạn(?: ký)? rồi|(?:hết|quá) hạn(?: ký)?(?= ?$)|hết hiệu lực|không còn hiệu lực|(?:is|was|been|has|already) expired')],
];

// The words the wordings above are made of, and words no title is told apart by: a title or a name made of these only is never taken out of a sentence, and none of them names a contract.
const STATUS_WORDS: ReadonlySet<string> = new Set(
  ('hợp đồng đã đang chưa bị được hoàn tất thành xong ký kết hết quá hạn thời hiệu lực có hủy bỏ chấm dứt từ chối thu hồi vô chờ đợi dở dang tiến hành thiếu chữ đủ đầy rồi không còn sắp sẽ cần phải '
    + 'và với cho của ngày từ vào trong theo về là các hai bên người khách lại mới này cũng contract esign completed signed expired cancelled in progress').split(' '),
);

// The words just before a wording that take it back ("chưa hoàn tất"), put it in the future ("cần hoàn tất", "sắp hết hạn") or in a condition ("sau khi ký xong"; "trong khi" sets no condition).
const NEGATED = /(?<!\p{L})(?:chưa|không(?! (?:những|chỉ)(?!\p{L}))|chẳng|chả|not(?! only)|never)(?: \S+){0,2} ?$|(?<!\p{L})(?:chưa|không) (?:có |còn )?hợp đồng nào(?: \S+){0,2} ?$|(?<!\p{L})chưa được (?:cả )?(?:hai|các) bên ?$/u;
// "còn 0 người chưa ký", "không còn ai chưa ký": nobody is left to sign.
const NOBODY_LEFT = /(?:(?<![\d.,/])0 (?:người|bên|chữ ký)|(?<!\p{L})không (?:còn|có) (?:ai|(?:người|bên) nào))(?: (?:còn|vẫn|là))? $/u;
// "chưa có hợp đồng nào hoàn tất" speaks of every contract.
const NONE_OF_THEM = /(?<!\p{L})(?:chưa|không) (?:có |còn )?hợp đồng nào(?!\p{L})/u;
// A wording with its own "đã" is taken back only by a word that governs it ("không phải đã hoàn tất"), not by one before it ("không may đã bị hủy").
const NEGATED_PAST = /(?<!\p{L})(?:chưa|(?:không|chẳng|chả) phải(?: \S+){0,2}|not|never) ?$/u;
const AHEAD = /(?<!\p{L})(?:sẽ|sắp|cần|phải|để|dự kiến|(?<!(?:dài|ngắn|trung|thời|đúng|gia) )hạn|chờ|đợi|nhằm|muốn|kịp|mong|hãy|nên|gần(?! đây)|chuẩn bị|có thể|tránh|kẻo|will|must|to be)(?: \S+){0,2} ?$/u;
// "đang hoàn tất", "đang được hoàn tất", "đang trong quá trình hoàn tất": not complete yet, unless it is another thing of the contract that is being completed ("đang hoàn tất thanh toán").
const UNDER_WAY = /(?<!\p{L})đang(?: (?:được|dần|gấp rút|(?:trong|ở) (?:quá trình|giai đoạn)))* ?$/u;
const OTHER_THING = /^ (?:(?:nốt|các|những|việc|phần|thủ tục|hồ sơ) )*(?:thanh toán|giao hàng|bàn giao|nghiệm thu|báo giá|nghĩa vụ|hóa đơn|triển khai)(?!\p{L})/u;
// A reminder, a goal or a question ("nhắc khách hoàn tất ký hợp đồng", "mục tiêu là hoàn tất"), in closed shapes only: "như đã nhắc" and "đã sớm hoàn tất" are none.
const TO_DO = /^ ?(?:(?:cần|nên|hãy) )?(?:nhắc|đề nghị) (?:khách(?: hàng)?(?: \uf000)?|đối tác|hai bên|các bên|\uf000) (?:sớm )?$|(?<!\p{L})mục tiêu (?:(?:cuộc họp|buổi họp|của \S+|lần này) ){0,2}là (?:sớm )?$|(?<!\p{L})(?:theo dõi|thúc đẩy|hỗ trợ) việc $|(?<!\p{L})để (?:khách(?: hàng)?(?: \uf000)?|đối tác|hai bên|các bên|\uf000) sớm $|(?<!\p{L})hỏi (?:khách(?: hàng)?|đối tác) về việc $/u;
// "thúc đẩy khách ký xong", "nhắc anh Nam hoàn tất", "ưu tiên hoàn tất": a verb that asks for it, with whom it asks; "như đã nhắc" asks for nothing, and a contract in between starts a clause of its own.
const ASKED = /(?<!\p{L})(?<!(?:đã|đồng) )(?:nhắc|đề nghị|thúc đẩy|đốc thúc|giục|ưu tiên|cơ hội)(?: (?!(?:đã|vừa|rồi|là|thì|hợp)(?!\p{L}))[^\s\ue000-\uefff]+){0,5} $/u;
// "khách đã ký hợp đồng bơ chưa": a question.
const ASKS_WHETHER = /(?<!\p{L})chưa ?$/u;
// Where the words that govern a wording start again: after a causal "nên" ("đã ký xong nên hợp đồng có hiệu lực"), and for "bị hủy" and "bị hết hạn" after another verb too ("chưa ký nên bị hủy", "đang chờ ký bị hủy").
const CAUSAL = /(?<!\p{L})nên (?=(?:hợp đồng|khách|đối tác|hai bên|các bên|bên|đã|đang|chưa|bị|vẫn|có hiệu lực)(?!\p{L})|[\ue000-\uf000])/gu;
const OTHER_VERB = /(?<!\p{L})(?:nên|vì|do|ký(?: (?:xong|kết))?|hoàn tất|hoàn thành|thanh toán|trả lời|phản hồi|gia hạn) /gu;
const CONDITION = /(?<!\p{L})(?:nếu|(?<!trong )khi(?! (?:đó|ấy|này)(?!\p{L}))|if|when|once|until|after|before)(?: \S+){0,3} ?$|(?<!\p{L})(?:nếu|(?<!trong )khi(?! (?:đó|ấy|này)(?!\p{L}))) .* thì /u;
// "sau khi họp hợp đồng đã hoàn tất": the event is over and the contract starts the main clause; "sau khi hợp đồng đã hoàn tất" is still a condition.
const AFTER_EVENT = /(?<!\p{L})sau khi (?:(?!(?:cả|hai|các|mọi|toàn|tất|nào|những|hợp)(?!\p{L}))[^\s\ue000-\uefff]+ ){1,3}(?:hợp đồng|[\ue000-\uefff])|(?<!\p{L})sau khi (?:(?!(?:cả|hai|các|mọi|toàn|tất|nào|những|hợp)(?!\p{L}))[^\s\ue000-\uefff]+ ){1,8}thì (?:hợp đồng|[\ue000-\uefff])/u;
const CONDITION_AFTER = /^(?: \S+){0,3} (?:nếu|(?<!(?:trong|sau) )khi|if|when|once)(?!\p{L})/u;
// "hoàn tất trước ngày ...": a deadline; "hoàn tất 1 trên 2 chữ ký": a count, which the count labels check.
const DEADLINE = /^ (?!trước (?:thời )?hạn)(?:(?:\S+ ){0,2}|(?:(?:việc )?ký (?:kết )?)?(?:hợp đồng |[\ue000-\uefff] )(?:\S+ ){0,4})trước(?!\p{L})/u;
const PAST_BEFORE = /(?<!\p{L})(?:đã|vừa)(?: (?:chính thức|kịp(?: thời)?|sớm|vừa|mới|thực sự|cuối cùng|cùng|đều|cơ bản|nhanh chóng|gần đây)){0,2} $/u;
// "0 trên 2 người đã ký": a count before the verb, which the count labels check too.
const COUNT_BEFORE = /(?<!\d)\d+ (?:trên|trong|of) \d+ (?:người|bên|chữ ký)(?: đã)? $/u;
// "có 0 người đã ký": nobody signed.
const ZERO_BEFORE = /(?<![\d.,/])(?<!(?:trên|trong|of) )0 (?:người|bên|chữ ký)(?: (?:đã|là))? $/u;
// "phí hủy hợp đồng", "điều khoản chấm dứt hợp đồng", "khách dọa hủy hợp đồng": talk of a cancellation, not one.
const CANCEL_TALK = /(?<!\p{L})(?:phí|điều khoản|quyền|đề nghị|yêu cầu|muốn|định|dọa|đòi|xin|hỏi|bàn|thảo luận|xem xét|cân nhắc|việc|thủ tục|nguy cơ|rủi ro|về)(?: \S+)? ?$/u;
const COUNTED = /^(?: được)?[ :]*\d{1,4} ?(?:(?:trên|trong|of)(?!\p{L})|\/|(?:bên|người|chữ ký|phần)(?!\p{L}))/u;
// "hoàn tất việc ký" and "phần chữ ký của khách đã hoàn tất" speak of signatures, not of the contract.
const SIGNING_AFTER = /^ (?:(?:việc|phần|thủ tục|quá trình) )?(?:chữ )?ký(?!\p{L})/u;
const SIGNING_BEFORE = /(?<!\p{L})(?:chữ ký|(?:việc|phần) ký)(?!\p{L})/u;

// Where a name a person typed was taken out of the sentence: a title (one character per cited contract) and a party.
const TITLE_MARK = 0xe000;
const PARTY_MARK = '\uf000';
// A date, so that its digits are not read as a count of signers.
const DATE_MARK = '\uf001';
const DATE_BEFORE = /\uf001(?: (?:là|thì))?(?: ngày)? ?$/u;
// "hết hiệu lực từ ngày 2026-12-05".
const DATE_AFTER = /^ (?:(?:vào|từ|kể từ|sau|đến) )?(?:ngày )?\uf001/u;
// "trước ngày hết hạn", "nguy cơ hết hạn", "kẻo hợp đồng bơ bị hết hạn": the day it will expire, or the risk of it.
const NOT_EXPIRED_YET = /(?<!\p{L})(?:(?:ngày|thời điểm|thời hạn|mốc) |(?:nguy cơ|rủi ro|tránh|kẻo)(?: \S+){0,4} ?)$/u;
// "ngày 2026-12-05 hợp đồng bơ hết hạn": the date opens the clause.
const DATE_FIRST = /^ ?(?:(?:đến|vào|tới) )?(?:ngày )?\uf001 (?:thì )?(?:hợp đồng|[\ue000-\uefff])/u;
// "cần thống nhất và hoàn tất hợp đồng": what governs the first verb governs a bare one after "và" too, though a clause ends there.
const GOVERNED_TWO = /(?<!\p{L})(cần|phải|sẽ|sắp|hãy|muốn|nhắc|đề nghị|thúc đẩy)(?!\p{L})([^;!?()\n.,:]*) và (?=(?:hoàn tất|hoàn thành|ký)(?!\p{L}))/gu;
// "đã rà soát và ký": the "đã" of the first verb is the second one's too; "đã gửi cho khách xem và ký" hands it over to be signed.
const PAST_TWO = /(?<!\p{L})đã(?!\p{L})([^;!?()\n.,:]*) và (?=(?:hoàn tất|hoàn thành|ký)(?!\p{L}))/gu;
const NOT_PAST = /(?<!\p{L})(?:cần|phải|sẽ|sắp|hãy|muốn|nhắc|đề nghị|thúc đẩy|chưa|chờ|đợi|để|(?:gửi|chuyển|đưa|trình|mời)(?: \S+){0,4}? (?:cho|khách|đối tác|hai bên|các bên|bên|sếp|giám đốc|\uf000))(?!\p{L})/u;
// "cần làm: ký xong hợp đồng bơ", "mục tiêu buổi họp: ...": the label says what follows is still to do.
const TO_DO_LABEL = /((?:^|[.;!?\n] ?)(?:(?:các |những )?việc )?(?:cần làm|mục tiêu|ưu tiên|đề xuất|gợi ý)(?: [^\s.,;:!?()]+){0,4}) ?: ?(?=(?:hoàn tất|hoàn thành|ký)(?!\p{L}))/gu;
const DATES = /\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/.-]\d{1,2}(?:[/.-]\d{4})?(?!\d)/gu;

// Someone who signs, as the subject of "ký": one of the signers having signed says nothing of the contract ("mới 1 bên ký xong") when the line counts a signature, all of them does ("cả hai bên đã ký xong").
const EVERY_SIGNER = /(?<!\p{L})(?:cả|đủ|tất cả|mọi|các|toàn bộ|đôi|(?<!(?:trên|trong) )hai) ?(?:\S+ ){0,2}(?:bên|người|chữ ký)(?!\p{L})/u;
const SOME_SIGNER = /(?<!(?:với|của|cho|giữa) )(?:\d|\uf000|(?<!\p{L})(?:người|bên|anh|chị|ông|bà|khách|đối tác|công ty|nhà cung cấp|giám đốc|sếp|phần|mình|chúng ta|nhóm|một|hai|ba|bốn|năm)(?!\p{L}))/u;
// Beside a contract as the subject, only a count of signers is a signer: "hợp đồng phần mềm đã ký xong" and "hợp đồng với bên đối tác đã ký xong" speak of the contract.
const COUNTED_SIGNER = /(?<![\p{L}\d])(?:\d+ ?|(?:một|hai|ba|bốn|năm) )(?:bên|người|chữ ký)(?!\p{L})/u;
// The same after the verb: "đã ký một phần", "đã ký bởi khách hàng", "đã ký ở phía khách".
const PARTIAL_AFTER = /^ (?:(?:một|1) (?:phần|bên|người)|bởi|(?:(?:ở|từ) )?(?:phía|bên))(?!\p{L})/u;
// Not when the words after the verb or in it say it is everybody ("đã ký bởi cả hai", "ký đủ bởi hai phía"), or name a second signer after "và" ("đã ký bởi bên A và bên B") who is not said to be still waiting.
const EVERY_AFTER = /(?<!\p{L})(?:cả|đủ|tất cả|mọi|các|toàn bộ|đôi|hai|lẫn|cùng|đầy đủ|hết|trọn vẹn|toàn thể|everyone|both|all)(?!\p{L})/u;
const SECOND_SIGNER = /(?<!\p{L})ký(?: xong)? (?:bởi|(?:ở |từ )?(?:phía|bên))(?: \S+){1,5} và (?!(?:\S+ ){0,4}(?:chưa|đang|chờ|đợi|sẽ|cần|còn|vẫn)(?!\p{L}))/u;
// Two signers joined before the verb ("khách và bên mình đã ký"), read on the whole sentence because a clause ends at "và"; "khách đã ký và bên mình chưa ký" is not one.
const SIGNER = '(?:\uf000|(?<!\\p{L})(?:khách|bên|đối tác|công ty|mình|chúng ta|anh|chị|ông|bà|sếp|giám đốc)(?!\\p{L}))';
const BOTH_SIGNERS = new RegExp(`${SIGNER}(?: (?!(?:ký|đã|chưa|đang|chờ|đợi)(?!\\p{L}))\\S+){0,3} (?:và|cùng|với) ${SIGNER}(?: (?!(?:ký|chưa|đang|chờ|đợi|và)(?!\\p{L}))\\S+){0,5} ký(?!\\p{L})`, 'u');
// "việc gửi hợp đồng cho khách (đã hoàn thành)": a task is the subject up to the verb; "việc chuẩn bị đã xong nên hợp đồng ..." has a new one.
const TASK_SUBJECT = /^ ?(?:công )?việc (?!ký)(?:(?!(?:đã|xong|nên|vì|do|mà|để|thì|nhưng|khiến|làm|giúp)(?!\p{L}))\S+ )*$/u;
// "nghĩa vụ thanh toán theo hợp đồng đã quá hạn" beside a fact code marked overdue: the obligation or the payment is late, the contract has not expired.
const LATE_SUBJECT = /(?:(?<!\p{L})(?:nghĩa vụ|khoản|công nợ|hóa đơn)|(?:^ ?|(?<!\p{L})(?:có|còn) )(?:việc )?thanh toán)(?: (?!(?:vì|do|bởi|tại|mà|nên|khi|thì|là|để)(?!\p{L}))\S+)* ?$/u;
const OVERDUE = /(?<!(?<!\d)0 )(?<!\p{L})overdue(?!\p{L})/u;
// "hợp đồng bơ khách đã ký": the signer right before the verb; "hợp đồng với khách đã ký" speaks of the contract.
const NEXT_SIGNER = /(?<!(?:với|của|cho|giữa)(?: bên)? )(?<!\p{L})(?:khách(?: hàng)?|đối tác|bên mình) $/u;
// Words before a verb that name nobody ("hiện đã ký xong").
const ADVERBS: ReadonlySet<string> = new Set('hiện tại nay vẫn nhìn chung mới vừa trước đó đây sau thực tế vậy như thế cũng đều tất cả mọi thứ thì đến giờ hôm qua tuần tháng trong khi cuối cùng cơ bản rốt cuộc coi xem về phía now currently already finally basically'.split(' '));
const CONTRACT_WORD = /(?<!\p{L})(?:hợp đồng|contracts?|esign)(?!\p{L})|[\ue000-\uefff]/gu;

const wordsIn = (text: string): Set<string> => new Set(text.match(/[\p{L}\p{N}]+/gu) ?? []);

/** A claim and the wording that makes it. */
interface Said {
  claim: Claim;
  words: string;
  /** The contract stands after the wording, as its object ("đã hoàn tất hợp đồng bơ"). */
  verbFirst: boolean;
}

/** What the facts of a sentence tell the reader of one of its clauses. */
interface Reading {
  /** The line counts a signature, so that one signer may have signed. */
  someSigned?: boolean;
  /** The signer a clause names may be the only one the sentence says signed. */
  oneSide?: boolean;
  /** Told the words that name a signer who is said to have signed alone. */
  onSigner?: (words: string) => void;
  /** A word a cited fact gives as part of a name ("Bách đã ký hợp đồng"). */
  isName?: (word: string) => boolean;
  /** Tells a "hoàn tất" of something else ("đã hoàn thành việc gửi hợp đồng"). */
  isOther?: (before: string, after: string) => boolean;
  /** Another cited fact is overdue. */
  overdue?: boolean;
  /** A confirmed obligation is cited. */
  obligation?: boolean;
}

/** What a clause says of the contract. */
function claimsOf(clause: string, { someSigned = false, oneSide = true, onSigner = () => undefined, isName = () => false, isOther = () => false, overdue = false, obligation = false }: Reading = {}): Said[] {
  const claims: Said[] = [];
  for (const [wording, pattern] of CLAIMS) {
    for (const match of clause.matchAll(pattern)) {
      const before = clause.slice(0, match.index);
      const after = clause.slice(match.index + match[0].length);
      // "đã được ký trước ...", "đã chính thức hoàn tất": the "đã" stands before the wording.
      const past = /^(?:đã|vừa|xem|coi) /u.test(match[0]) || PAST_BEFORE.test(before);
      const claim: Claim = wording === 'done' && (SIGNING_AFTER.test(after) || SIGNING_BEFORE.test(before)) ? 'signed' : wording;
      const unfinished = claim === 'done' || claim === 'signed';
      // What is left to do: a signature ("đang chờ ký", "chưa ký xong"), which no contract with every signature waits for, or the rest ("chưa hoàn tất").
      const left: Claim = claim === 'signed' || (claim === 'open' && /ký|signature/u.test(match[0])) ? 'missing' : 'open';
      if (wording === 'done' && isOther(before, after)) continue;
      const suffered = match[0].startsWith('bị ');
      const cut = [...clause.slice(0, match.index + match[0].length).matchAll(CAUSAL), ...(suffered ? before.matchAll(OTHER_VERB) : [])].reduce((end, m) => (m.index + m[0].length <= match.index ? Math.max(end, m.index + m[0].length) : end), 0);
      // The words that may govern the wording.
      const near = before.slice(cut);
      const verbFirst = before.search(CONTRACT_WORD) < 0 && after.search(CONTRACT_WORD) >= 0;
      const negated = match[0].startsWith('chưa ') || (match[0].startsWith('đã ') ? NEGATED_PAST : NEGATED).test(near);
      const underWay = wording === 'done' && !past && match[0].includes('hoàn t') && UNDER_WAY.test(before);
      // "nghĩa vụ thanh toán theo hợp đồng chưa hoàn thành", "... cần hoàn thành trước ...": the obligation is open, not the contract.
      const unmet = negated || underWay || (!past && (AHEAD.test(near) || DEADLINE.test(after)));
      if (obligation && wording === 'done' && unmet && LATE_SUBJECT.test(before)) continue;
      if (underWay) {
        if (!OTHER_THING.test(after)) claims.push({ claim: left, words: match[0], verbFirst });
        continue;
      }
      // "đến 2026-12-05 hết hạn", "2026-12-05 là ngày hết hạn": the date it will expire.
      if (/^(?:hết hạn(?: ký)?|hết hiệu lực|không còn hiệu lực)$/u.test(match[0]) && !past && (DATE_BEFORE.test(before) || DATE_FIRST.test(before) || DATE_AFTER.test(after))) continue;
      if (wording === 'expired' && !past && NOT_EXPIRED_YET.test(before)) continue;
      // "còn 2 hóa đơn quá hạn", "có 3 việc quá hạn": not the contract, unless it is the subject.
      if (match[0].startsWith('quá hạn') && (before.search(CONTRACT_WORD) < 0 || LATE_SUBJECT.test(before))) continue;
      if (overdue && match[0].includes('quá hạn') && LATE_SUBJECT.test(before)) continue;
      if (negated) {
        if (unfinished) claims.push({ claim: left === 'missing' && NOBODY_LEFT.test(clause.slice(0, clause.lastIndexOf('chưa', match.index))) ? 'signed' : left, words: match[0], verbFirst });
        // "không còn chờ ký": nothing is left to sign.
        else if (claim === 'open' && NONE_OF_THEM.test(before)) claims.push({ claim: 'signed', words: match[0], verbFirst });
        else if (claim === 'open' && /(?<!\p{L})(?:không còn|no longer)(?: \S+)? ?$/u.test(before)) claims.push({ claim: 'signed', words: match[0], verbFirst });
        continue;
      }
      if (claim === 'open') {
        claims.push({ claim: left, words: match[0], verbFirst });
        continue;
      }
      if ((CONDITION.test(before) && !((past || (suffered && !AHEAD.test(near))) && AFTER_EVENT.test(before))) || (!past && CONDITION_AFTER.test(after))) continue;
      if ((!past && (AHEAD.test(near) || TO_DO.test(before) || ASKED.test(before))) || (unfinished && !past && DEADLINE.test(after))) {
        if (unfinished && !(wording === 'done' && OTHER_THING.test(after))) claims.push({ claim: left, words: match[0], verbFirst });
        continue;
      }
      if (past && ASKS_WHETHER.test(after)) continue;
      if (claim === 'cancelled' && !past && CANCEL_TALK.test(before)) continue;
      if (claim === 'signed' && ZERO_BEFORE.test(before)) {
        claims.push({ claim: 'nobody', words: match[0], verbFirst });
        continue;
      }
      if (unfinished && (COUNTED.test(after) || COUNT_BEFORE.test(before) || /\d+ trên \d/u.test(match[0]) || /^ bởi \d+ trên \d/u.test(after))) continue;
      if (claim === 'signed' && someSigned && oneSide && !/(?<!\p{L})đều(?!\p{L})/u.test(before)) {
        if (PARTIAL_AFTER.test(after) && !EVERY_AFTER.test(match[0] + after)) {
          onSigner(after);
          continue;
        }
        // The subject is what stands between the last "hợp đồng" and the verb, with a signer named inside the wording ("đã được khách ký").
        const from = [...before.matchAll(CONTRACT_WORD)].at(-1)?.index;
        const subject = before.slice(from ?? 0) + match[0];
        const signer =
          from === undefined
            ? // A name a cited fact holds is a person ("Bách đã ký hợp đồng"); any other word is not ("cuối cùng đã ký xong").
              SOME_SIGNER.test(subject) || [...wordsIn(before)].some((word) => !STATUS_WORDS.has(word) && !ADVERBS.has(word) && isName(word))
            : COUNTED_SIGNER.test(subject) || NEXT_SIGNER.test(before) || SOME_SIGNER.test(match[0]) || /^đã có chữ ký của (?!cả|hai|các|mọi)/u.test(match[0]);
        if (!EVERY_SIGNER.test(subject) && signer) {
          onSigner(from === undefined || NEXT_SIGNER.test(before) ? before : match[0]);
          continue;
        }
      }
      claims.push({ claim, words: match[0], verbFirst });
    }
  }
  // "chưa được hai bên ký", but not "chưa thanh toán từ khi ký".
  const unsigned = /(?<!\p{L})chưa(?: (?!(?:từ|sau|khi|kể|đã)(?!\p{L}))[^\s\ue000-\uefff]+){0,4} ký(?!\p{L})/u.exec(clause);
  if (unsigned !== null) claims.push({ claim: NOBODY_LEFT.test(clause.slice(0, unsigned.index)) ? 'signed' : /^chưa (?:có )?(?:ai|bên nào|người nào)(?!\p{L})/u.test(unsigned[0]) || /^ nào(?!\p{L})/u.test(clause.slice(unsigned.index + unsigned[0].length)) || /(?:bên|người) đều $/u.test(clause.slice(0, unsigned.index)) ? 'nobody' : 'missing', words: unsigned[0], verbFirst: false });
  return claims;
}

const supports = (contract: Contract, claim: Claim): boolean => {
  if (claim === 'done') return contract.status === 'completed' && contract.allSigned;
  if (claim === 'signed') return contract.allSigned;
  if (claim === 'nobody') return contract.signed === 0 && contract.status !== 'completed' && contract.status !== '';
  if (claim === 'missing' && contract.allSigned) return false;
  if (claim === 'open' || claim === 'missing') return contract.status === 'in progress' || contract.status === 'sent';
  return false;
};

/**
 * Whether a typed piece may be taken out of a sentence before its status is read, so that a title such as "Hợp đồng hoàn thành công trình" is not read as a status. A piece that states a status itself ("đã hoàn tất", "Hợp đồng
 * hoàn tất") stays in: a sentence with those words is read as saying them.
 */
function isPlainName(piece: string): boolean {
  if ([...wordsIn(piece)].every((word) => STATUS_WORDS.has(word))) return false;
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

// "Hợp đồng đã hoàn thành việc ký." states a status even when a title is "Hoàn thành việc ký": such a name is not taken out right after "đã".
const opensWithStatus = (name: string): boolean => STATUS_WORDS.has(/^[\p{L}\p{N}]+/u.exec(name)?.[0] ?? '');
// A new clause; a point or a comma inside a number or a date is not one, nor a colon before a count ("Đã ký: 1 trên 2").
const CLAUSE_END = /[;!?()\n]|:(?! ?[\d\uf001])|[.,](?!\d)| (?:và|nhưng|(?<!không )còn(?! lại)|mà|song|and|but) /u;
// No sentence of a brief is this long (`BRIEF_LIMITS.sentenceChars` is 400): a longer text is refused, so the reading stays bounded.
const TEXT_MAX = 2000;
const escaped = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/]/gu, '\\$&');
// A clause that goes on about the same subject starts with what happened to it.
const GOES_ON = /^ ?(?:đã|đang|vẫn|hiện|bị|chưa|được|cũng|nay|mới|sắp|sẽ|chờ|hoàn|ký|hết|trạng thái|tình trạng|trị giá|giá trị)(?!\p{L})/u;
// A clause that says something of its subject; one that does not is the first part of a list ("hợp đồng bơ và hợp đồng sữa đã hoàn tất").
const PREDICATE = /[\d\uf001]|(?<!\p{L})(?:đã|đang|chưa|còn|có|hết|sẽ|sắp|cần|phải|bị|được|chờ|đợi|là|ký|trị giá|is|has|was)(?!\p{L})/u;
const ALL_OF_THEM = /(?<!\p{L})(?:cả|đều|các|tất cả|mọi|những|toàn bộ|both|all|(?:hai|ba|2|3) hợp đồng)(?!\p{L})/u;
const OUR_SIDE = /(?<!\p{L})(?:mình|chúng ta|sếp|giám đốc)(?!\p{L})/u;
const THEIR_SIDE = /\uf000|(?<!\p{L})(?:khách|đối tác|nhà cung cấp)(?!\p{L})/u;
const COLLECTIVE = /(?<!\p{L})(?:tất cả|cả (?:hai|ba|bốn|năm|\d+)|toàn bộ|đều|both|all)(?!\p{L})/u;
const SIGNERS = /[\uf000]|(?<!\p{L})(?:bên|người|chữ ký|khách|đối tác|mình|phía|parties|signers)(?!\p{L})/u;
// "một trong hai hợp đồng đã hoàn tất", "có hai hợp đồng: một đã hoàn tất, một đang chờ ký": one of them, whatever the clause before said of all of them; "một bên" is a signer.
const ONE_OF_THEM = /(?<!\p{L})(?:một|1|one) (?:trong|of) (?:\S+ ){0,2}(?:hợp đồng|contracts)(?!\p{L})|(?:^|(?<!\p{L})gồm) ?(?:một|1|one)(?: (?:hợp đồng|cái|bản))? (?=(?:đã|đang|chưa|còn|vẫn|bị|được|chờ|is|has)(?!\p{L}))/u;

/**
 * Whether every status a sentence gives a contract is the status of a cited eSign contract line, read from the line's code-written tail. A sentence that cites no such line is not looked at. A clause that names one of several
 * cited contracts is held to that one, "cả hai hợp đồng" to all of them, any other clause to one of them. When the sentence cites other facts as well, only the clauses about a contract are read; a status such a
 * fact itself states of a contract, in the same words, supports a clause that does not name a cited eSign contract, and a confirmed obligation (code writes one for a completed contract only) says its own contract is complete.
 */
export function contractStatusHolds(sentenceText: string, cited: readonly ContractStatusFact[]): boolean {
  const contracts: Contract[] = [];
  const others: { text: string; title: string }[] = [];
  const parties = new Set<string>();
  // The words of a party, and the words another fact writes with a capital: the ones that may name who signed.
  const nameWords = new Set<string>();
  for (const fact of cited) {
    const contract = contractOf(fact);
    if (contract === null) {
      const other = fold(fact.text);
      for (const word of safeNormalize(fact.text, 'NFC').match(/(?<![\p{L}\p{N}])\p{Lu}[\p{L}\p{N}]*/gu) ?? []) nameWords.add(fold(word));
      if (other !== '') others.push({ text: other, title: fold(fact.title ?? '') });
      continue;
    }
    contracts.push(contract);
    // A line without a customer ("eSign contract: <title>") gives no name.
    if (fact.text.trim().startsWith(`${LINE_START} for `)) for (const word of wordsIn(fold(fact.typed?.[0] ?? fact.text.slice(LINE_START.length, fact.text.indexOf(':'))))) nameWords.add(word);
    for (const piece of fact.typed ?? []) if (fold(piece) !== contract.title) parties.add(fold(piece));
  }
  if (contracts.length === 0) return true;

  if (sentenceText.length > TEXT_MAX) return false;
  let text = fold(sentenceText).replace(DATES, DATE_MARK).replace(/^((?:(?:đến|vào|tới) )?(?:ngày )?\uf001), /u, '$1 ');
  // The longest name first, so a title inside another one does not cut it.
  const names = [...contracts.map((c, i) => [c.title, String.fromCharCode(TITLE_MARK + i)] as const), ...[...parties].map((p) => [p, PARTY_MARK] as const)];
  for (const [name, mark] of names.sort((a, b) => b[0].length - a[0].length)) if (isPlainName(name)) text = text.replace(new RegExp(`${opensWithStatus(name) ? '(?<!(?:đã|bị|được) )' : ''}(?<![\\p{L}\\p{N}])${escaped(name.replace(DATES, DATE_MARK))}(?![\\p{L}\\p{N}])`, 'gu'), mark);

  text = text.replace(TO_DO_LABEL, '$1: cần ').replace(PAST_TWO, (whole, middle: string) => (NOT_PAST.test(middle) ? whole : `đã${middle} và đã `));
  text = text.replace(GOVERNED_TWO, (whole, verb: string, middle: string) => (/(?<!\p{L})(?:đã|vừa)(?!\p{L})/u.test(middle) ? whole : `${verb}${middle} và cần `));

  const titleWords = contracts.map((c) => wordsIn(c.title));
  // A word that a confirmed obligation of another contract has too ("cung cấp") does not name the cited one.
  const obligationWords = new Set(others.filter((o) => o.text.startsWith('confirmed obligation') && !contracts.some((c) => c.title === o.title)).flatMap((o) => [...wordsIn(o.title)]));
  const ownWords = titleWords.map((words, i) => [...words].filter((w) => !STATUS_WORDS.has(w) && !obligationWords.has(w) && !titleWords.some((other, j) => j !== i && contracts[j]?.title !== contracts[i]?.title && other.has(w))));
  const namedByWords = (clause: string): Contract[] => {
    const words = wordsIn(clause);
    return contracts.filter((_, i) => (ownWords[i] ?? []).some((w) => words.has(w)));
  };
  // The contracts a clause names: by a whole title, else by the words only one of the titles has; none when it holds no such word.
  const namedIn = (clause: string): Contract[] => {
    const whole = contracts.filter((_, i) => clause.includes(String.fromCharCode(TITLE_MARK + i)));
    if (whole.length > 0) return contracts.filter((c) => whole.some((w) => w.title === c.title));
    return namedByWords(clause);
  };

  // "hợp đồng bơ cùng hợp đồng sữa đã hoàn tất": two names with no predicate between them share the one of the clause; "hợp đồng bơ đã hoàn tất trong khi hợp đồng sữa đang chờ" is two.
  const joinedIn = (clause: string): Contract[] =>
    clause.split(PREDICATE).map((part) => [...new Set([...namedIn(part), ...namedByWords(part)])]).find((names) => new Set(names.map((c) => c.title)).size > 1) ?? [];

  const otherWords = new Set(others.flatMap((other) => [...wordsIn(other.text)]));
  // "hoàn thành việc gửi hợp đồng", "việc gửi hợp đồng đã hoàn thành", "hoàn thành báo giá" beside a fact about a quote: something else is complete.
  const isOther = (before: string, after: string): boolean => {
    if (others.length === 0 || SIGNING_AFTER.test(after)) return false;
    if (/^ (?:công )?việc (?!ký)/u.test(after) || TASK_SUBJECT.test(before)) return true;
    // "hợp đồng bơ đã hoàn thành đúng hạn": the contract is the subject, whatever word another fact shares.
    if (before.search(CONTRACT_WORD) >= 0) return false;
    const next = /^ ([\p{L}\p{N}]+)/u.exec(after)?.[1];
    return next !== undefined && !STATUS_WORDS.has(next) && otherWords.has(next);
  };
  // "các bên đã ký xong" speaks of the contract whatever else is cited, unless what was signed is a thing another fact names ("khách đã ký báo giá").
  const speaksOfSigning = (clause: string): boolean => {
    const match = /(?<!\p{L})(?:ký(?: (?:xong|hết|đủ|kết))?(?: ([\p{L}\p{N}]+))?|signed)(?!\p{L})/u.exec(clause);
    return match !== null && (match[1] === undefined || STATUS_WORDS.has(match[1]) || !otherWords.has(match[1]));
  };
  // "đang chờ khách ký biên bản" beside a fact about that record: the signature is not the contract's, though the clause goes on after one about the contract.
  const signsOther = (clause: string): boolean => /(?<!\p{L})ký(?: (?:xong|hết|đủ|kết))? \p{L}/u.test(clause) && !speaksOfSigning(clause);
  const saidElsewhere = (clause: string, { claim, words: wording }: Said): boolean =>
    others.some((other) => {
      if (other.text.startsWith('confirmed obligation')) {
        const words = wordsIn(clause);
        return (claim === 'done' || claim === 'signed') && [...wordsIn(other.title)].some((word) => !STATUS_WORDS.has(word) && words.has(word));
      }
      return other.text.split(CLAUSE_END).some((part) => part.search(CONTRACT_WORD) >= 0 && part.includes(wording) && claimsOf(part).some((said) => said.claim === claim));
    });
  const overdue = others.some((other) => OVERDUE.test(other.text));
  const obligation = others.some((other) => other.text.startsWith('confirmed obligation'));
  // "Bách và Lan đã ký": two names a cited fact holds, right beside the conjunction, are two signers.
  const people = [...nameWords].filter((word) => word !== '' && !STATUS_WORDS.has(word) && !ADVERBS.has(word));
  const person = `(?:${[SIGNER, ...(people.length > 0 ? [`(?<![\\p{L}\\p{N}])(?:${people.map(escaped).join('|')})(?![\\p{L}\\p{N}])`] : [])].join('|')})`;
  const twoPeople = new RegExp(`${person} (?:và|cùng|với) ${person}(?: (?!(?:ký|chưa|đang|chờ|đợi|và)(?!\\p{L}))\\S+){0,5} ký(?!\\p{L})`, 'u');
  const twoSigners = SECOND_SIGNER.test(text) || BOTH_SIGNERS.test(text) || twoPeople.test(text);
  let subject: readonly Contract[] | null = others.length === 0 ? contracts : null;
  let every = false;
  let listed: readonly Contract[] = [];
  // "đã hoàn tất hợp đồng bơ và hợp đồng sữa": the claims of a verb-first clause, and the contracts named after it that have no predicate of their own.
  let carried: readonly Said[] = [];
  let further: readonly Contract[] = [];
  const carriedHolds = (): boolean => carried.every((said) => further.every((c) => supports(c, said.claim)));
  // Who the sentence says signed each contract, one clause at a time ("khách đã ký, bên mình cũng đã ký").
  const signers = new Map<Contract, { sides: Set<string>; people: Set<string> }>();
  for (const clause of text.split(CLAUSE_END)) {
    const joined = contracts.length > 1 ? joinedIn(clause) : [];
    const named = joined.length > 0 ? joined : namedIn(clause);
    const about = named.length > 0 || clause.search(CONTRACT_WORD) >= 0;
    // A date after a contract is no predicate of its own ("... và hợp đồng sữa ngày 2026-12-01").
    if (PREDICATE.test(clause.replace(/[\d\uf001]/gu, ''))) {
      // A clause about something else ends the list; one that goes on speaks of the last contract named ("hợp đồng sữa (Nắng Mai) đang chờ ký").
      if (!about && !GOES_ON.test(clause) && !carriedHolds()) return false;
      carried = [];
      further = [];
    } else if (carried.length > 0) further = [...further, ...named];
    if (about) {
      subject = named.length > 0 ? named : contracts;
      const list = [...new Set([...listed, ...subject])];
      every = listed.length > 0 || (list.length > 1 && (ALL_OF_THEM.test(clause) || NONE_OF_THEM.test(clause) || joined.length > 0));
      subject = list;
      // An aside with no predicate ("hợp đồng bơ (Tiệm Bánh Nắng Mai) đã hoàn tất") keeps the subject.
    } else if (others.length > 0 && (!GOES_ON.test(clause) || signsOther(clause)) && (PREDICATE.test(clause) || speaksOfSigning(clause))) subject = speaksOfSigning(clause) ? (subject ?? contracts) : null;
    // "tất cả đều đã hoàn tất": all of the contracts the sentence is about, unless it counts the signers.
    if (!about && subject !== null && subject.length > 1 && COLLECTIVE.test(clause) && !SIGNERS.test(clause)) every = true;
    if (subject === null) {
      listed = [];
      continue;
    }
    const held = subject;
    const inList = listed.length > 0;
    // An empty clause or an aside ("hợp đồng bơ, và hợp đồng sữa ...") does not end a list.
    // Nor is an opening topic that names none of them ("về hợp đồng, hợp đồng bơ ...") the first item of one.
    listed = PREDICATE.test(clause) ? [] : named.length > 0 ? held : listed;
    const onSigner = (words: string): void => {
      const contract = held[0];
      if (held.length !== 1 || contract === undefined) return;
      const said = signers.get(contract) ?? { sides: new Set<string>(), people: new Set<string>() };
      signers.set(contract, said);
      if (OUR_SIDE.test(words)) said.sides.add('ours');
      else if (THEIR_SIDE.test(words)) said.sides.add('theirs');
      // The given name, the last word of a full name.
      const name = [...(words.match(/[\p{L}\p{N}]+/gu) ?? [])].filter((word) => people.includes(word)).at(-1);
      if (name !== undefined) said.people.add(name);
    };
    const all = every && !ONE_OF_THEM.test(clause);
    const claims = claimsOf(clause, { someSigned: all ? held.every((c) => c.signed > 0) : held.some((c) => c.signed > 0), onSigner, oneSide: !twoSigners || held.some((c) => c.signed > 1), isName: (word) => nameWords.has(word), isOther, overdue, obligation });
    if (claims.length > 0) carried = claims.filter((said) => said.verbFirst);
    for (const said of claims) {
      if (all ? held.every((c) => supports(c, said.claim)) : held.some((c) => supports(c, said.claim))) continue;
      if (named.length > 0 || inList || !saidElsewhere(clause, said)) return false;
    }
  }
  for (const [contract, { sides, people: names }] of signers) if (Math.max(sides.size, names.size) > contract.signed) return false;
  return carriedHolds();
}
