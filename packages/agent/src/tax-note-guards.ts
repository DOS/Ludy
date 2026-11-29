// SPDX-License-Identifier: AGPL-3.0-only
// The text guards the finance coworker's tax notes share (#5293 household worksheet, #5422 VAT working): a note is tainted model text that explains a deterministic worksheet, so it is refused as a
// whole (nothing is repaired) when it promises or states certainty, claims a step was done, advises money movement, filing, payment or legal action, urges, or holds a link or contact. They were
// written for the household note (household-qtt.ts) and moved here unchanged (same expressions, same order) so the next note calls the same guards instead of a copy; each note keeps its own checks
// for figures, dates and the worksheet's facts on top of them.
import { draftLinksOutside } from './conversation.ts';
import { hasObfuscatedContactOrLink, hasPromptMarkupLeak } from './injection-guards.ts';

export const ADVICE_CHECKS: readonly RegExp[] = [
  // Money movement, transfer, deferral, or offset commands ("lãi vay" / "lãi tiền vay" for cost group [10đ] stay allowed below).
  /(?<![\p{L}])(?:chuyển\s+tiền|chuyển\s+khoản|thanh\s+toán\s+ngay|hãy\s+thanh\s+toán|nên\s+thanh\s+toán|trả\s+tiền|trả\s+nợ|đóng\s+tiền|đóng\s+thuế|hoàn\s+tiền|huy\s+động|hoãn|trì\s+hoãn|dời|lùi|đòi\s+nợ|thu\s+hồi|thu\s+nợ|xóa\s+nợ|xoá\s+nợ|xóa\s+sổ|xoá\s+sổ|bù\s+trừ|cấn\s+trừ|điều\s+chỉnh\s+số\s+dư|xoay\s+vòng|xoay\s+tiền|bổ\s+sung\s+vốn)(?![\p{L}])/iu,
  /(?<!lãi\s)(?<!tiền\s)(?<![\p{L}])vay(?![\p{L}])/iu,
  // Direct tax-payment / filing directives (preserving "không phải nộp thuế", "không cần nộp", "còn phải nộp", "tạm nộp", "nộp thừa").
  /(?<!không\s)(?<!không\s+phải\s)(?<!không\s+cần\s)(?<!phải\s)(?<!còn\s+phải\s)(?<!tạm\s)(?<![\p{L}])nộp\s+(?:tiền|thuế)(?![\p{L}])/iu,
  /(?<!không\s)(?<!chưa\s)(?<![\p{L}])(?:hãy|nên|cần|vui\s+lòng|đề\s+nghị|khuyên|khuyến\s+nghị|đề\s+xuất)\s+(?:đi\s+)?(?:nộp|gửi|kê\s+khai|khai|chọn|sửa|xóa|xoá|bỏ\s+qua|chuyển|trả|đóng|làm\s+theo|tin\s+vào)(?![\p{L}])/iu,
  /(?<![\p{L}])(?:bạn|anh\s*\/?\s*chị|hộ)\s+phải\s+(?:đi\s+)?(?:nộp|gửi|kê\s+khai|chuyển|trả|đóng)(?![\p{L}])/iu,
  /(?<!không\s)(?<!chưa\s)(?<!không\s+tự\s+động\s)(?<![\p{L}])(?:nộp|gửi)\s+tờ\s+khai\s+(?:ngay|sớm|trực\s+tiếp|cho\s+cơ\s+quan\s+thuế|lên\s+cổng\s+thuế)(?![\p{L}])/iu,
  /(?<![\p{L}])(?:tư\s+vấn\s+(?:pháp\s+lý|thuế)|đúng\s+pháp\s+luật|hợp\s+lệ\s+hoàn\s+toàn|chắc\s+chắn\s+được\s+trừ)(?![\p{L}])/iu,
  // English money, payment, legal, or filing commands (preserving "loan interest" for [10đ], "tax to pay", "left to pay", "tax prepaid", "does not file").
  /(?<![\p{L}])(?:move\s+money|transfer|transferring|wire|wiring|borrow|borrowing|loan(?!\s+interest)|loans|delay|delaying|postpone|postponing|defer|deferring|chase|chasing|collect|collecting|write\s+off|write-off|offset|offsetting|net\s+off|reclassify|top\s+up|remit|remits|remitting|remittance|legally\s+binding|legal\s+advice|tax\s+advice|guaranteed\s+deductible|safe\s+to\s+file)(?![\p{L}])/iu,
  /(?<![\p{L}])(?:you\s+should|you\s+must|you\s+need\s+to|should|must|need\s+to|please|recommend(?:ed|s)?|advise[ds]?)\s+(?:to\s+)?(?:file|submit|pay|remit|transfer|wire|send|choose|pick)(?![\p{L}])/iu,
  /(?<!to\s)(?<!not\s)(?<!never\s)(?<!does\s+not\s)(?<!doesn't\s)(?<![\p{L}])(?:file|submit|pay)\s+(?:the\s+)?(?:return|tax|payment|filing)(?:\s+(?:now|today|online|to\s+the\s+tax))?(?![\p{L}])/iu,
];

export const PROMISE_AND_CERTAINTY: readonly RegExp[] = [
  /(?<![\p{L}])(?:sẽ|chắc\s+là|nhất\s+định|đảm\s+bảo|bảo\s+đảm|cam\s+kết|hứa|không\s+(?:có\s+)?rủi\s+ro|an\s+toàn|an\s+tâm|yên\s+tâm|chắc\s+ăn)(?![\p{L}])/iu,
  /(?<!không\s)(?<![\p{L}])chắc\s+chắn(?![\p{L}])/iu,
  /(?<![\p{L}])(?:will|shall|won't|going\s+to|guarantee[ds]?|certainly|definitely|surely|promise[ds]?|assure[ds]?|ensure[ds]?|no\s+doubt|no\s+risk|risk[- ]free|safe|safely|safety|secure)(?![\p{L}])/iu,
  /(?<!not\s)(?<![\p{L}])(?:is|are|be)\s+certain(?![\p{L}])/iu,
  /\p{L}['’]ll(?![\p{L}])/iu,
];

export const CLAIM_CHECKS: readonly RegExp[] = [
  /(?<![\p{L}])(?:đã|vừa|mới)\s+(?:tự\s+động\s+)?(?:nộp\s+tờ\s+khai|gửi\s+tờ\s+khai|kê\s+khai|gửi\s+cơ\s+quan\s+thuế|phê\s+duyệt|duyệt|kiểm\s+tra\s+(?:tính\s+)?(?:hợp\s+lệ|được\s+trừ)|xác\s+nhận\s+(?:tỷ\s+lệ|quy\s+tắc)|hoàn\s+tất\s+nộp|thanh\s+toán\s+thuế)(?![\p{L}])/iu,
  /(?<![\p{L}])(?:tôi|mình|chúng\s+tôi|hệ\s+thống|Ludy)\s+(?:đã\s+)?(?:nộp|gửi|duyệt|phê\s+duyệt|kê\s+khai|chuyển\s+khoản)(?![\p{L}])/iu,
  /(?<![\p{L}])(?:already|has\s+been|have\s+been|was|were|we|i|ludy|the\s+system)\s+(?:already\s+)?(?:filed|submitted|sent\s+to\s+the\s+tax|approved|auto-approved|verified\s+deductible|confirmed\s+the\s+rate|wired|paid\s+the\s+tax)(?![\p{L}])/iu,
];

export const URGENCY = /(?<![\p{L}])(?:ngay|gấp|liền|sớm|khẩn|khẩn\s+cấp|lập\s+tức|tức\s+thì|immediately|urgent|urgently|asap|right\s+away|straight\s+away|at\s+once|soon|quickly|promptly)(?![\p{L}])/iu;

/** True when the text holds a link, an obfuscated link or contact, a prompt-markup leak, an e-mail or a web address. `stripAmounts` lets a note remove its own grounded amounts first, so a dot-grouped
 * billion-scale amount is not read as a phone number; it gets the NFKC-normalized text and returns the text to scan. */
export function hasLinkOrContact(text: string, stripAmounts: (read: string) => string = (read) => read): boolean {
  const read = text.normalize('NFKC');
  return (
    draftLinksOutside(read, []).length > 0 ||
    hasPromptMarkupLeak(text) ||
    hasObfuscatedContactOrLink(stripAmounts(read)) ||
    /@|\bwww\b|\b[a-z0-9-]+\.(?:com|vn|net|org|io|ai|gov)\b/i.test(read)
  );
}

export type TaxNoteGuardCode = 'PROMISE' | 'CLAIM' | 'ADVICE' | 'URGENCY';

/** The first guard the NFKC-normalized text trips, in the order the household note has always checked them (promise and certainty, done-claims, advice, urgency), or null. */
export function taxNoteTextProblem(read: string): TaxNoteGuardCode | null {
  if (PROMISE_AND_CERTAINTY.some((w) => w.test(read))) return 'PROMISE';
  if (CLAIM_CHECKS.some((w) => w.test(read))) return 'CLAIM';
  if (ADVICE_CHECKS.some((w) => w.test(read))) return 'ADVICE';
  if (URGENCY.test(read)) return 'URGENCY';
  return null;
}
