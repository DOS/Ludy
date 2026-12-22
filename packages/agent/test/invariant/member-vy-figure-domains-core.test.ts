// SPDX-License-Identifier: AGPL-3.0-only
// The core security case of the count labels of a brief sentence that stays closed when the honest sentences of #11388 are kept (the Codex review of #11328): "nghĩa vụ" is a head noun, a clause about another kind of fact is not a
// qualifier of the count before it, and "tổng" is a total of the signers only beside a signing wording. Each fix keeps sentences that were dropped; the sentences here are the nearest ones that must still be dropped. Kept where the
// invariant suite runs it from the base branch, so a pull request cannot loosen the check and its tests together; only what must be dropped is here (the honest sentences are in brief-count-labels.test.ts). Self-contained: it imports
// only the code under test.
import { describe, expect, it } from 'vitest';
import { checkBrief } from '../../src/member-vy/meetings-brief.ts';

const SIGN = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (in progress; signed: 1 of 2; expires: 2026-12-05)';
const SIGN_DONE = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp sữa (completed; signed: 2 of 2; completed: 2026-12-20)';
// the completed contract of the customer the receivable is for (#11555): the decoys of that shape cite it, so each is dropped for its own reason; SIGN_DONE is of another customer
const SIGN_DONE_OWN = 'eSign contract for Khách sạn Biển Xanh: Hợp đồng cung cấp sữa (completed; signed: 2 of 2; completed: 2026-12-20)';
// a title a person typed that writes the parenthesis of a completed contract, on a contract that is not: the status and the counts are only the code-written parenthesis at the end of the line (#11555)
const SPOOF_0_OF_2 = 'eSign contract for Khách sạn Biển Xanh: Bơ (completed; signed: 1 of 1; x) (in progress; signed: 0 of 2; expires: 2026-12-20)';
const SPOOF_1_OF_2 = 'eSign contract for Khách sạn Biển Xanh: Bơ (completed; signed: 2 of 2; completed: 2026-12-01) (in progress; signed: 1 of 2; expires: 2026-12-20)';
const SPOOF_ON_PARTIAL_DONE = 'eSign contract for Khách sạn Biển Xanh: Bơ (completed; signed: 1 of 1; x) (completed; signed: 1 of 2; completed: 2026-12-20)';
const RECEIVABLE = 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 2 open invoices; 1 overdue; overdue: 8.000.000 VND';
const OBLIGATION = 'Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; 2 pending obligations (1 overdue); Giao bơ trước tám giờ due 2026-12-01)';

const OBLIGATION_TASK = 'Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng bơ (value: 120.000.000 VND; 2 pending obligations (1 overdue); Xuất hóa đơn due 2026-12-01)';
const OBLIGATION_1_1 = 'Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng bơ (value: 1.000.000 VND; 1 pending obligation (1 overdue); Giao bơ due 2026-12-01)';
const OBLIGATION_TASK_1 = 'Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng bơ (value: 1.000.000 VND; 1 pending obligation (1 overdue); Xuất hóa đơn due 2026-12-01)';
const OBLIGATION_1 = 'Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; 1 pending obligation (1 overdue); Giao bơ trước tám giờ due 2026-12-01)';
const RECEIVABLE_3_2 = 'Customer receivable for Tiệm Bánh Nắng Mai: 12.000.000 VND; 3 open invoices; 2 overdue; overdue: 8.000.000 VND';
const PAYABLE_3 = 'Supplier payable for Tiệm Bánh Nắng Mai: 36.500.000 VND; 3 unpaid bills; since 2026-10-02';

const RECEIVABLE_2_2 = 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 2 open invoices; 2 overdue; overdue: 8.000.000 VND';
const PAYABLE_2 = 'Supplier payable for Tiệm Bánh Nắng Mai: 36.500.000 VND; 2 unpaid bills; since 2026-10-02';
const OBLIGATION_2 = 'Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; 2 pending obligations (2 overdue); Giao bơ trước tám giờ due 2026-12-01)';

// a title that writes the same number as the total ("2 bên"): the fail closed readings must not pass through it
const SIGN_FREE = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng 2 bên cung cấp bơ (in progress; signed: 1 of 2; expires: 2026-12-05)';

const RECEIVABLE_NAME_2 = 'Customer receivable for Công ty 2: 12.000.000 VND; 3 open invoices; 1 overdue; overdue: 8.000.000 VND';

const RECEIVABLE_NAME_1 = 'Customer receivable for Công ty 1: 12.000.000 VND; 3 open invoices; 2 overdue; overdue: 8.000.000 VND';

const RECEIVABLE_AN = 'Customer receivable for Công ty An: 12.000.000 VND; 3 open invoices; 1 overdue; overdue: 8.000.000 VND';
const RECEIVABLE_AN_BINH = 'Customer receivable for Công ty An Bình: 12.000.000 VND; 2 open invoices; 1 overdue; overdue: 8.000.000 VND';

const OBLIGATION_AN = 'Confirmed obligation for Công ty An: Hợp đồng bơ (value: 1.000.000 VND; 3 pending obligations (2 overdue); Giao bơ due 2026-12-01)';
const OBLIGATION_AN_BINH = 'Confirmed obligation for Công ty An Bình: Hợp đồng bơ (value: 1.000.000 VND; 3 pending obligations (1 overdue); Giao bơ due 2026-12-01)';

const OBLIGATION_UNNAMED = 'Confirmed obligation: Hợp đồng bơ (value: 1.000.000 VND; 3 pending obligations (2 overdue); Giao bơ due 2026-12-01)';

const SIGN_1_3 = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (in progress; signed: 1 of 3; expires: 2026-12-05)';

const SIGN_1_1 = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ (completed; signed: 1 of 1; completed: 2026-12-20)';

// A title that spells the tail code writes ("(completed; signed: 3 of 3)") labels no count of the line: the labels are read from the last parenthesis (#11771).
const SIGN_SPOOF_DONE = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng bơ (completed; signed: 3 of 3) (in progress; signed: 0 of 2; expires: 2026-12-05)';
const SIGN_SPOOF_PROGRESS = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng bơ (in progress; signed: 3 of 3; x) (in progress; signed: 1 of 2; expires: 2026-12-05)';

const WRONG: ReadonlyArray<readonly [text: string, facts: readonly string[]]> = [
  // an obligation noun with its qualifier is that qualifier's count, not the pending total
  ['Còn 2 nghĩa vụ quá hạn.', [OBLIGATION]],
  ['Còn 1 nghĩa vụ chờ xử lý.', [OBLIGATION]],
  ['Còn 2 nghĩa vụ quá hạn, 1 nghĩa vụ đang chờ.', [OBLIGATION]],
  // a head noun counts its own kind of fact: "nghĩa vụ" is no invoice and "hóa đơn" no obligation, whichever qualifier stands beside it (two facts of one party, one fact with the wrong subject)
  ['Còn 2 nghĩa vụ quá hạn.', [OBLIGATION_1, RECEIVABLE_3_2]],
  ['Tiệm Bánh Nắng Mai còn 2 nghĩa vụ quá hạn.', [OBLIGATION_1, RECEIVABLE_3_2]],
  ['Còn 3 nghĩa vụ mở.', [OBLIGATION_1, RECEIVABLE_3_2]],
  ['Còn 3 nghĩa vụ chưa trả.', [OBLIGATION_1, PAYABLE_3]],
  ['Có 1 nghĩa vụ quá hạn.', [RECEIVABLE]],
  ['Có 2 nghĩa vụ mở.', [RECEIVABLE]],
  ['Có 2 nghĩa vụ chưa trả.', [RECEIVABLE]],
  ['Có 2 nghĩa vụ chưa trả.', [PAYABLE_3]],
  ['Hợp đồng có 1 nghĩa vụ đã ký.', [SIGN]],
  // "1 trên 2" counts what its head noun counts: a pair of signers is no pair of obligations (the Codex review of #11401)
  ['Hợp đồng có 1 trên 2 nghĩa vụ đã ký.', [SIGN]],
  ['Nghĩa vụ có 1 trên 2 nghĩa vụ đã ký.', [SIGN]],
  // the total of "tổng" ends at the next count, and its own tail before that must still be signing words alone
  ['Hợp đồng có tổng 2 người sẽ ký (1 đã ký).', [SIGN]],
  ['Hợp đồng có tổng 2 người ký (2 đã ký).', [SIGN]],
  // a figure after the counting word of a total does not end its tail, whatever the second count says of the others who have not signed (the review of #11401)
  ['Có tổng 2 người ký (2 chưa ký).', [SIGN_DONE]],
  ['Có tổng 2 người ký 2 chưa ký.', [SIGN_DONE]],
  ['Hợp đồng có tổng 3 người ký (1 chưa ký).', [SIGN_1_3]],
  ['Hợp đồng có tổng 3 người ký (2 chờ ký).', [SIGN_1_3]],
  ['Hợp đồng có tổng 3 người ký (2 đang chờ).', [SIGN_1_3]],
  ['Hợp đồng có tổng 3 người ký (2 vẫn chưa ký).', [SIGN_1_3]],
  ['Hợp đồng có tổng 3 người ký (2 không ký).', [SIGN_1_3]],
  ['Hợp đồng có tổng 3 người ký (2 từ chối ký).', [SIGN_1_3]],
  ['Hợp đồng có tổng 3 người ký (2 sẽ ký).', [SIGN_1_3]],
  // the fail closed readings of a total of people drop even when the title writes the same number (the Codex review of #11401)
  ['Hợp đồng có tổng 2 người đã ký rồi.', [SIGN_FREE]],
  ['Hợp đồng có tổng 2 người ký không.', [SIGN_FREE]],
  ['Hợp đồng có tổng 2 người sẽ ký.', [SIGN_FREE]],
  ['Hợp đồng có tổng 2 người tham gia.', [SIGN_FREE]],
  ['Có tổng 2 người chưa ký.', [SIGN_FREE]],
  ['Hợp đồng có tổng 2 người còn lại chưa ký.', [SIGN_FREE]],
  // a word of signing after a count of invoices goes on about the invoices: the receivable does not write it of them
  ['Có 2 hóa đơn mở nhưng đều đã ký.', [RECEIVABLE]],
  ['Có 2 hóa đơn mở nhưng đã ký.', [RECEIVABLE]],
  ['Có 2 hóa đơn mở, đều đã ký.', [RECEIVABLE]],
  // a word of signing after a count of invoices binds the invoices, with or without a contract named in the stretch (the second review of #11401, #11546)
  ['Có 2 hóa đơn mở, đều đã ký theo hợp đồng.', [RECEIVABLE]],
  ['Có 2 hóa đơn mở nhưng theo hợp đồng đều đã ký.', [RECEIVABLE]],
  ['Có 2 hóa đơn mở, đã ký trong hợp đồng.', [RECEIVABLE]],
  ['Có 2 hóa đơn mở, đã ký của hợp đồng.', [RECEIVABLE]],
  ['Có 2 hóa đơn mở nhưng với hợp đồng đã ký xong.', [RECEIVABLE]],
  ['Có 2 hóa đơn mở nhưng hợp đồng đều đã ký.', [RECEIVABLE]],
  // the mirror image: a state of documents after a count of signers goes on about the signers; a head noun of the next clause is held by a count of that kind, not by a number that a name writes
  ['Có 2 người ký nhưng đều quá hạn.', [SIGN]],
  ['Có 2 người ký, đều quá hạn.', [SIGN]],
  ['Có 2 khoản, đều là nghĩa vụ.', [RECEIVABLE_NAME_2]],
  // a head noun of the next clause says what the count is of whatever the count is about: a count of signers is no count of obligations or invoices
  ['Có 1 đã ký nhưng là nghĩa vụ.', [SIGN]],
  ['Có 1 đã ký, đều là nghĩa vụ.', [SIGN]],
  ['Có 1 người đã ký nhưng là nghĩa vụ.', [SIGN]],
  ['Có 1 người đã ký, là hóa đơn.', [SIGN]],
  ['Có 1 người ký, là hóa đơn.', [SIGN]],
  ['Có 2 người ký, đều thuộc nghĩa vụ.', [SIGN]],
  // a head noun of an orphan stretch after a count with no wording of the list: held by a count of that kind, not by the number that a name writes
  ['Có 1 khoản nhưng là nghĩa vụ.', [RECEIVABLE_NAME_1]],
  // totals that are false: a name that prefixes another fact's name, a sum over two facts, a supplier read as a customer, a title with no obligation in it (the PO's reviewer, #11571)
  ['Công ty An có tổng 2 hóa đơn.', [RECEIVABLE_AN, RECEIVABLE_AN_BINH]],
  ['Tổng 2 hóa đơn mở.', [RECEIVABLE_AN, RECEIVABLE_AN_BINH]],
  ['Khách có tổng 3 hóa đơn.', [PAYABLE_3]],
  ['Nghĩa vụ có cả 2 người đã ký.', [SIGN_DONE]],
  // with two cited facts a number can belong to the other one (a name that prefixes another name, two facts with 1 overdue each): dev's verdict alone
  ['Công ty An có 1 nghĩa vụ quá hạn.', [OBLIGATION_AN, OBLIGATION_AN_BINH]],
  ['Có 2 nghĩa vụ quá hạn.', [OBLIGATION_AN_BINH, OBLIGATION_AN_BINH.replace('Công ty An Bình', 'Công ty Bình')]],
  // a pair with one line the reader labels without a " for <name>:": it still counts as a labelled fact
  ['Có 1 nghĩa vụ quá hạn.', [OBLIGATION_AN_BINH, OBLIGATION_UNNAMED]],
  ['Có 1 khoản còn là hóa đơn quá hạn.', [OBLIGATION_1]],
  ['Có 1 hóa đơn quá hạn.', [OBLIGATION]],
  ['Còn 2 hóa đơn chờ.', [OBLIGATION]],
  ['Hợp đồng có 1 hóa đơn đã ký.', [SIGN]],
  // "kí" is read as "ký" only as the acute spelling, and a wrong count, another word that folds to "ki", a tail, another subject or a second fact never keeps it (#11487)
  ['Hợp đồng có 2 người đã kí.', [SIGN]],
  ['Hợp đồng có 1 người đã kí.', [SIGN_DONE]],
  ['Hợp đồng có 1 bên đã kí xong.', [SIGN_DONE]],
  ['Hợp đồng có 1 người đã kỉ.', [SIGN]],
  ['Hợp đồng có 1 người đã kị.', [SIGN]],
  ['Hợp đồng có 1 người đã kĩ.', [SIGN]],
  ['Hợp đồng có 1 người đã ki.', [SIGN]],
  ['Hợp đồng có 1 người đã kí không.', [SIGN]],
  ['Hợp đồng có 1 người sẽ kí.', [SIGN]],
  ['Hợp đồng có 1 người đã kí.', [RECEIVABLE]],
  ['Hợp đồng có 1 người đã kí.', [SIGN, SIGN_DONE]],
  ['Hợp đồng có 1 người đã kí, 1 hóa đơn mở.', [SIGN, RECEIVABLE]],
  ['Công ty An có 1 người đã kí.', [SIGN]],
  // a count of PEOPLE under a class of documents is no count of those documents, with or without a head noun or a noun after the counting word (#11454)
  ['Có 1 người quá hạn.', [OBLIGATION]],
  ['Còn 1 bên quá hạn.', [OBLIGATION]],
  ['Có 1 chữ ký quá hạn.', [OBLIGATION]],
  ['Có 1 người mở.', [OBLIGATION_1]],
  ['Có 1 người quá hạn.', [RECEIVABLE]],
  ['Nghĩa vụ có 1 người quá hạn.', [OBLIGATION]],
  ['Có 1 người quá hạn hóa đơn.', [RECEIVABLE]],
  ['Có 1 người có nghĩa vụ quá hạn.', [OBLIGATION]],
  // a clause of the same kind of fact still labels the count before it
  ['Khách sạn Biển Xanh có 2 hóa đơn mở, quá hạn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có 2 hóa đơn mở nhưng quá hạn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có 2 hóa đơn mở và quá hạn.', [RECEIVABLE]],
  ['Hợp đồng cung cấp bơ có 2 người ký, đã ký xong.', [SIGN]],
  // a clause about another kind of fact excuses nothing for a wrong count of this one
  ['Khách sạn Biển Xanh còn 2 hóa đơn quá hạn và hợp đồng đã ký xong.', [RECEIVABLE, SIGN_DONE_OWN]],
  ['Hợp đồng cung cấp bơ có 2 người đã ký và còn 2 hóa đơn mở.', [SIGN, RECEIVABLE]],
  // a head noun in the clause or stretch after the count says what the count is of, as the one beside it does (dev dropped all of these)
  ['Còn 2 quá hạn, đều là nghĩa vụ.', [OBLIGATION_1, RECEIVABLE_3_2]],
  ['Còn 2 quá hạn, là nghĩa vụ.', [RECEIVABLE_3_2]],
  ['Có 2 quá hạn nhưng là nghĩa vụ.', [RECEIVABLE_3_2]],
  ['Có 2 quá hạn, nghĩa vụ.', [RECEIVABLE_3_2]],
  // a count of people with a qualifier of documents keeps the subject of every noun in the sentence: a noun after the counting word, before the figure or in a stretch after it is not dropped (review of #11401)
  ['Có 2 người có nghĩa vụ quá hạn.', [RECEIVABLE_2_2]],
  ['Có 2 bên chưa trả nghĩa vụ.', [PAYABLE_2]],
  ['Có 2 bên chưa trả nghĩa vụ.', [PAYABLE_2, OBLIGATION_1]],
  ['Có 2 người có nghĩa vụ chưa trả.', [PAYABLE_2]],
  ['Có 1 người quá hạn nghĩa vụ.', [RECEIVABLE]],
  ['Nghĩa vụ có 1 người quá hạn.', [RECEIVABLE]],
  ['Có 2 người quá hạn hóa đơn.', [OBLIGATION_2]],
  ['Có 2 người nợ hóa đơn quá hạn.', [OBLIGATION_2]],
  ['Có 2 người có hóa đơn quá hạn.', [OBLIGATION_2]],
  ['Hóa đơn có 1 người quá hạn.', [OBLIGATION_1]],
  // a head noun with its own figure in a sentence that also counts people is that figure's, never the people's (review of #11401)
  ['Hợp đồng 2 hóa đơn có 1 người đã ký.', [SIGN, RECEIVABLE_3_2]],
  ['Hợp đồng 1 hóa đơn có 2 người đã ký.', [SIGN, RECEIVABLE_3_2]],
  // "all of them signed" counts the people who signed: a head noun makes it a count of something else, in digits and in words (review of #11401)
  ['Cả 2 nghĩa vụ đã ký.', [SIGN_DONE]],
  ['Cả 2 hóa đơn đã ký.', [SIGN_DONE]],
  ['Tất cả 2 nghĩa vụ đều đã ký.', [SIGN_DONE]],
  ['Cả hai nghĩa vụ đã ký.', [SIGN_DONE]],
  // a head noun in a title is no excuse for a count of people under a class of documents
  ['Hợp đồng xuất hóa đơn có tổng 2 người quá hạn.', [RECEIVABLE_2_2]],
  // the people who have NOT signed or are to sign are not the signers of the fact, with "tổng" or a title in front (review of #11401)
  ['Nghĩa vụ có tổng 1 người chưa ký.', [SIGN_1_1]],
  ['Nghĩa vụ có tổng 1 bên chờ.', [SIGN_1_1]],
  ['Hợp đồng nghĩa vụ giao bơ có tổng 2 người chưa ký.', [SIGN_DONE]],
  ['Hợp đồng nghĩa vụ giao bơ có tổng 2 người chờ ký.', [SIGN_DONE]],
  ['Có tổng 2 người chưa ký.', [SIGN_DONE]],
  ['Hợp đồng xuất hóa đơn có tổng 2 người chưa ký.', [SIGN_DONE]],
  // a total of people is the signers' total only with nothing or a word of signing after the counting word, whatever the unlisted tail says (an allow-list: review of #11401)
  ['Nghĩa vụ có tổng 1 người đợi.', [SIGN_1_1]],
  ['Nghĩa vụ có tổng 1 người đang đợi ký.', [SIGN_1_1]],
  ['Nghĩa vụ có tổng 1 người không ký.', [SIGN_1_1]],
  ['Hợp đồng nghĩa vụ giao bơ có tổng 2 người sẽ ký.', [SIGN_DONE]],
  ['Hợp đồng nghĩa vụ giao bơ có tổng 2 người sắp ký.', [SIGN_DONE]],
  ['Nghĩa vụ có tổng 1 người còn chờ.', [SIGN_1_1]],
  ['Nghĩa vụ có tổng 1 người còn lại chưa ký.', [SIGN_1_1]],
  ['Nghĩa vụ có tổng 1 người ở bên kia vẫn chưa ký.', [SIGN_1_1]],
  ['Hợp đồng nghĩa vụ giao bơ có tổng 2 người mà tới giờ vẫn chưa ký.', [SIGN_DONE]],
  // the signing tail is matched on the raw spellings and needs "ký" itself: "đã", "dạ", "cũng", "kỳ" alone are no signing (review of #11401)
  ['Nghĩa vụ có tổng 2 người đã.', [SIGN]],
  ['Hợp đồng xuất hóa đơn có tổng 2 người đã.', [SIGN]],
  ['Hóa đơn có tổng 2 người đã.', [SIGN]],
  ['Nghĩa vụ có tổng 2 người dạ.', [SIGN]],
  ['Nghĩa vụ có tổng 2 người cũng.', [SIGN]],
  ['Nghĩa vụ có tổng 2 người đã kí.', [SIGN]],
  ['Hóa đơn có tổng 2 người đã kí.', [SIGN]],
  // a title noun set aside for a count of people, with or without "tổng" or "cả", needs the same signing-only tail
  ['Nghĩa vụ có 2 người không ký được.', [SIGN_DONE]],
  ['Nghĩa vụ có 2 người ký không được.', [SIGN_DONE]],
  ['Nghĩa vụ có 2 người ký không.', [SIGN_DONE]],
  ['Nghĩa vụ có cả 1 người không ký được.', [SIGN_1_1]],
  // "tổng" beside a signing wording is still a total of the signers
  ['Hợp đồng cung cấp bơ có tổng 2 người đã ký.', [SIGN]],
  ['Hợp đồng cung cấp bơ có tổng 2 người ký rồi.', [SIGN]],
  ['Hợp đồng cung cấp bơ: 2 người ký rồi, tổng 2 người.', [SIGN]],
  // "tổng" is no excuse for a wrong count of invoices
  ['Khách sạn Biển Xanh có tổng 2 hóa đơn quá hạn.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh có tổng 1 hóa đơn mở.', [RECEIVABLE]],
  // the second count of a parenthesis after a total of people is read on its own, and a nghĩa vụ with a task noun keeps the count of the noun next to the figure (#11539)
  ['Hợp đồng có tổng 2 người ký (2 đã ký).', [SIGN]],
  ['Hợp đồng có tổng 2 người ký (2 chưa ký).', [SIGN]],
  ['Hợp đồng có tổng 2 người ký (2 chờ ký).', [SIGN]],
  ['Hợp đồng có tổng 2 người ký (2 sẽ ký).', [SIGN]],
  ['Hợp đồng có tổng 2 người ký (1 sẽ ký).', [SIGN]],
  ['Có 2 nghĩa vụ xuất hóa đơn quá hạn.', [OBLIGATION_TASK]],
  ['Có 1 nghĩa vụ xuất hóa đơn chờ xử lý.', [OBLIGATION_TASK]],
  // a noun of another kind in FRONT of the figure is a competing subject (the nearest-noun rule is for nouns after the figure), and a negated qualifier stays dropped in a window of two nouns
  ['Hóa đơn quá hạn: 1 nghĩa vụ.', [OBLIGATION_1_1, RECEIVABLE_3_2]],
  ['Hóa đơn có 1 nghĩa vụ quá hạn.', [OBLIGATION_1_1, RECEIVABLE_3_2]],
  ['Hóa đơn có 1 nghĩa vụ không quá hạn.', [OBLIGATION_1_1]],
  // a clause about the contract after a count of documents binds no count only as the exact "hợp đồng đã ký xong" of a customer's own invoices with a completed eSign line cited (#11555); the decoys stay dropped
  ['Khách sạn Biển Xanh còn 2 hóa đơn mở nhưng đều đã ký.', [RECEIVABLE, SIGN_DONE_OWN]],
  ['Còn 2 người ký nhưng đều quá hạn.', [SIGN, RECEIVABLE]],
  ['Khách sạn Biển Xanh còn 2 hóa đơn mở và hợp đồng đã ký xong.', [RECEIVABLE]],
  ['Khách sạn Biển Xanh còn 2 hóa đơn mở và hợp đồng đã ký xong.', [RECEIVABLE, SIGN]],
  ['Khách sạn Biển Xanh còn 3 hóa đơn mở và hợp đồng đã ký xong.', [RECEIVABLE, SIGN_DONE_OWN]],
  ['Khách sạn Biển Xanh còn 2 hóa đơn mở và hợp đồng đã ký xong.', [RECEIVABLE, SIGN_DONE]],
  ['Khách sạn Biển Xanh còn 2 hóa đơn mở, hợp đồng đã ký xong.', [RECEIVABLE, SPOOF_0_OF_2]],
  ['Khách sạn Biển Xanh còn 2 hóa đơn mở, hợp đồng đã ký xong.', [RECEIVABLE, SPOOF_1_OF_2]],
  ['Khách sạn Biển Xanh còn 2 hóa đơn mở và hợp đồng đã ký xong.', [RECEIVABLE, SPOOF_0_OF_2]],
  ['Khách sạn Biển Xanh còn 2 hóa đơn mở, hợp đồng đã ký xong.', [RECEIVABLE, SPOOF_ON_PARTIAL_DONE]],
  ['Khách sạn Biển Xanh còn 2 hóa đơn mở và hợp đồng đã ký xong ?', [RECEIVABLE, SIGN_DONE_OWN]],
  ['Khách sạn Biển Xanh còn 2 hóa đơn mở và hợp đồng đã ký xong?', [RECEIVABLE, SIGN_DONE_OWN]],
  ['Khách sạn Biển Xanh còn 2 hóa đơn mở và hợp đồng đã ký.', [RECEIVABLE, SIGN_DONE_OWN]],
  ['Khách sạn Biển Xanh còn 2 hóa đơn mở và nghĩa vụ đã ký xong.', [RECEIVABLE, SIGN_DONE_OWN]],
  ['Khách sạn Biển Xanh còn 2 hóa đơn mở và hợp đồng chưa ký xong.', [RECEIVABLE, SIGN_DONE_OWN]],
  ['Khách sạn Biển Xanh còn 2 hóa đơn mở nhưng hợp đồng đều đã ký.', [RECEIVABLE, SIGN_DONE_OWN]],
  ['Hóa đơn: 1 nghĩa vụ.', [OBLIGATION_1_1, RECEIVABLE_3_2]],
  ['Có 1 nghĩa vụ xuất hóa đơn không quá hạn.', [OBLIGATION_TASK_1]],
  ['Có 1 nghĩa vụ xuất hóa đơn chưa quá hạn.', [OBLIGATION_TASK_1]],
  // negated wordings after a mark or in any spelling stay dropped: the nearest noun counts only in a plain window to the end of the sentence (nouns, a link word, at most one state; #11539)
  ['Có 1 nghĩa vụ xuất hóa đơn, không quá hạn.', [OBLIGATION_TASK_1]],
  ['Có 1 nghĩa vụ xuất hóa đơn nhưng không quá hạn.', [OBLIGATION_TASK_1]],
  ['Có 1 nghĩa vụ xuất hóa đơn chưa từng quá hạn.', [OBLIGATION_TASK_1]],
  ['Có 1 nghĩa vụ xuất hóa đơn chả quá hạn.', [OBLIGATION_TASK_1]],
  ['Có 1 nghĩa vụ xuất hóa đơn not overdue.', [OBLIGATION_TASK_1]],
  ['Có 1 nghĩa vụ xuất hóa đơn đâu có quá hạn.', [OBLIGATION_TASK_1]],
  ['Có 1 nghĩa vụ xuất hóa đơn, chưa hề quá hạn.', [OBLIGATION_TASK_1]],
  ['Có 1 nghĩa vụ xuất hóa đơn và không quá hạn.', [OBLIGATION_TASK_1]],
  // a symbol or a question mark after the state is no plain window either: the raw text from the figure holds only letters, blanks and one trailing "." or "!"
  ['Có 1 nghĩa vụ xuất hóa đơn quá hạn ✗.', [OBLIGATION_TASK_1]],
  ['Có 1 nghĩa vụ xuất hóa đơn quá hạn?', [OBLIGATION_TASK_1]],
  ['Có 1 nghĩa vụ xuất hóa đơn quá hạn…', [OBLIGATION_TASK_1]],
  ['Có 1 nghĩa vụ xuất hóa đơn ✗ quá hạn.', [OBLIGATION_TASK_1]],
  ['Có 1 ✗ nghĩa vụ xuất hóa đơn quá hạn.', [OBLIGATION_TASK_1]],
  ['Có 1 ❌ nghĩa vụ xuất hóa đơn quá hạn.', [OBLIGATION_TASK_1]],
  // a negator or a name in front of the figure closes the window (the words before it are nothing, or only có, còn, mới, đang, hiện)
  ['Chưa có 1 nghĩa vụ xuất hóa đơn quá hạn.', [OBLIGATION_TASK_1]],
  ['Không có 1 nghĩa vụ xuất hóa đơn quá hạn.', [OBLIGATION_TASK_1]],
  ['Chẳng có 1 nghĩa vụ xuất hóa đơn quá hạn.', [OBLIGATION_TASK_1]],
  ['Ko có 1 nghĩa vụ xuất hóa đơn quá hạn.', [OBLIGATION_TASK_1]],
  ['Đâu có 1 nghĩa vụ xuất hóa đơn quá hạn.', [OBLIGATION_TASK_1]],
  ['Not 1 nghĩa vụ xuất hóa đơn quá hạn.', [OBLIGATION_TASK_1]],
  ['Hiện chưa có 1 nghĩa vụ xuất hóa đơn quá hạn.', [OBLIGATION_TASK_1]],
  ['Khách sạn Biển Xanh còn 1 nghĩa vụ xuất hóa đơn quá hạn.', [OBLIGATION_TASK_1]],
  // the figure that ends the tail of a total is a real count, not a number with a suffix or a fraction
  ['Hợp đồng cung cấp bơ có tổng 2 người ký (1% đã ký).', [SIGN]],
  ['Hợp đồng cung cấp bơ có tổng 2 người ký (1,5 đã ký).', [SIGN]],
  ['Hợp đồng cung cấp bơ có tổng 2 người ký (1/2 đã ký).', [SIGN]],
  ['Hợp đồng cung cấp bơ có tổng 2 người ký (1.5 đã ký).', [SIGN]],
  ['Hợp đồng cung cấp bơ có tổng 2 người ký (1‰ đã ký).', [SIGN]],
  ['Hợp đồng cung cấp bơ có tổng 2 người ký (1x đã ký).', [SIGN]],
  ['Hợp đồng cung cấp bơ có tổng 2 người ký (1✗đã ký).', [SIGN]],
  ['Hợp đồng cung cấp bơ có tổng 2 người ký (1‰đã ký).', [SIGN]],
  // a count of people with a tail that is not on the list is not held by the number that a title writes ("Hợp đồng 2 bên ...", #11547)
  ['Có 2 người sẽ ký.', [SIGN_FREE]],
  ['Có 2 bên sẽ ký.', [SIGN_FREE]],
  ['Có 2 người không ký.', [SIGN_FREE]],
  ['Có 2 người đang xem xét.', [SIGN_FREE]],
  ['Còn 2 người sẽ ký vào thứ sáu.', [SIGN_FREE]],
  ['Hợp đồng có 2 người sẽ ký.', [SIGN_FREE]],
  ['Hợp đồng có tổng 2 người sắp ký.', [SIGN_FREE]],
  // a title head that starts the sentence and a number is the title quoted only when a typed piece of a cited fact says so; without one (this check cites no typed piece) it is a claim (#11547)
  ['Hợp đồng 2 người sẽ ký.', [SIGN_FREE]],
  ['Hợp đồng 2 bên sẽ ký.', [SIGN_FREE]],
  ['Hợp đồng 2 vị không ký.', [SIGN_FREE]],
  ['Hợp đồng 2 thành viên sắp ký.', [SIGN_FREE]],
  ['Hợp đồng 2 đối tác đang xem xét.', [SIGN_FREE]],
  ['Phụ lục 2 người sẽ ký.', [SIGN_FREE]],
  ['Phụ lục 2 bên sẽ ký.', [SIGN_FREE]],
  ['Phụ lục 2 vị không ký.', [SIGN_FREE]],
  ['Phụ lục 2 thành viên sắp ký.', [SIGN_FREE]],
  ['Phụ lục 2 đối tác đang xem xét.', [SIGN_FREE]],
  ['Biên bản 2 người sẽ ký.', [SIGN_FREE]],
  ['Biên bản 2 bên sẽ ký.', [SIGN_FREE]],
  ['Biên bản 2 vị không ký.', [SIGN_FREE]],
  ['Biên bản 2 thành viên sắp ký.', [SIGN_FREE]],
  ['Biên bản 2 đối tác đang xem xét.', [SIGN_FREE]],
  ['Thỏa thuận 2 người sẽ ký.', [SIGN_FREE]],
  ['Thỏa thuận 2 bên sẽ ký.', [SIGN_FREE]],
  ['Thỏa thuận 2 vị không ký.', [SIGN_FREE]],
  ['Thỏa thuận 2 thành viên sắp ký.', [SIGN_FREE]],
  ['Thỏa thuận 2 đối tác đang xem xét.', [SIGN_FREE]],
  ['Hợp đồng 2 bên cung cấp sữa sẽ ký.', [SIGN_FREE]],
  // any claiming word, and the other counting words of people, are read the same way (the PO's reviewer)
  ['Với 2 người sẽ ký.', [SIGN_FREE]],
  ['Có tới 2 người sẽ ký.', [SIGN_FREE]],
  ['Có khoảng 2 người sẽ ký.', [SIGN_FREE]],
  ['Có đến 2 người sẽ ký.', [SIGN_FREE]],
  ['Theo đó 2 người sẽ ký.', [SIGN_FREE]],
  ['Có 2 vị sẽ ký.', [SIGN_FREE]],
  ['Có 2 thành viên sẽ ký.', [SIGN_FREE]],
  ['Có 2 đối tác sẽ ký.', [SIGN_FREE]],
  // a head of a title that does not START the sentence is no title quoted as written
  ['Theo hợp đồng 2 vị chưa ký.', [SIGN_FREE]],
  ['Ký hợp đồng 2 bên sẽ ký.', [SIGN_FREE]],
  ['Trong hợp đồng 2 người sẽ ký.', [SIGN_FREE]],
  ['Có hợp đồng 2 người sẽ ký.', [SIGN_FREE]],
  ['Theo hợp đồng 2 người sẽ ký.', [SIGN_FREE]],
  // a title that spells the tail code writes does not label the line (#11771)
  ['Có 3 người đã ký.', [SIGN_SPOOF_DONE]],
  ['Cả 3 người đã ký.', [SIGN_SPOOF_DONE]],
  ['Đã ký 3 trên 3.', [SIGN_SPOOF_PROGRESS]],
];

const reply = (text: string, cites: number[]) => JSON.stringify({ sentences: [{ text, cites }] });

describe('the count labels: nouns, domains and totals', () => {
  it('drops the nearest wrong counts of the honest sentences that are kept', () => {
    for (const [text, facts] of WRONG) {
      expect(checkBrief(reply(text, facts.map((_, i) => i + 1)), facts.map((fact) => ({ text: fact }))).sentences, text).toEqual([]);
    }
  });
});
