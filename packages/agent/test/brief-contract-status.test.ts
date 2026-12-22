// SPDX-License-Identifier: AGPL-3.0-only
// The status a brief sentence gives an eSign contract is the one code wrote in the tail of the cited line (#11775). Every row runs through `checkBrief`, the full check of the brief.
import { describe, expect, it } from 'vitest';
import { contractStatusHolds } from '../src/member-vy/brief-contract-status.ts';
import { checkBrief } from '../src/member-vy/meetings-brief.ts';

type Fact = Parameters<typeof checkBrief>[1][number];

const PARTY = 'Tiệm Bánh Nắng Mai';
const contract = (title: string, tail: string, party = PARTY): Fact => ({ kind: 'sign_contract', text: `eSign contract for ${party}: ${title} (${tail})`, title, typed: [party, title] });
const NOBODY = 'in progress; signed: 0 of 2; expires: 2026-12-05';
const ONE = 'in progress; signed: 1 of 2; expires: 2026-12-05';
const EVERYBODY = 'in progress; signed: 2 of 2; expires: 2026-12-05';
const SENT = 'sent; signed: 0 of 2';
const DONE = 'completed; signed: 2 of 2; completed: 2026-12-01';

const kept = (text: string, facts: readonly Fact[]): boolean => checkBrief(JSON.stringify({ sentences: [{ text, cites: facts.map((_, i) => i + 1) }] }), facts).sentences.length === 1;
const all = (sentences: readonly string[], facts: readonly Fact[], want: boolean): void => {
  for (const sentence of sentences) expect(kept(sentence, facts), `${sentence} / ${facts.map((f) => f.text).join(' + ')}`).toBe(want);
};

describe('the status of an eSign contract in a brief sentence (#11775)', () => {
  it('drops a status that an open contract does not have', () => {
    const wrong = [
      'Hợp đồng đã hoàn tất.',
      'Hợp đồng bơ đã hoàn tất.',
      'Hợp đồng bơ: đã hoàn tất.',
      'Hợp đồng đã hoàn tất 2026-12-05.',
      'Hợp đồng đã được hai bên hoàn tất.',
      'Hợp đồng đã ký xong.',
      'Hợp đồng đã kí xong.',
      'Hợp đồng đã ký.',
      `Hợp đồng với ${PARTY} đã ký xong.`,
      'Hợp đồng đã hoàn thành việc ký.',
      'Hợp đồng đã có hiệu lực.',
      'Hợp đồng bị hủy.',
      'Hợp đồng bị huỷ.',
      'Khách đã từ chối ký hợp đồng.',
      'Hợp đồng đã hết hạn.',
      'Hợp đồng bơ hết hạn rồi.',
      'Hợp đồng đã hết hiệu lực.',
    ];
    all(wrong, [contract('Bơ', NOBODY)], false);
    all(['Hợp đồng đã hoàn tất.', 'Hợp đồng bị hủy.', 'Hợp đồng đã hết hạn.'], [contract('Bơ', SENT)], false);
    // the same without the typed pieces of the line
    all(wrong, [{ kind: 'sign_contract', text: `eSign contract for ${PARTY}: Bơ (${NOBODY})` }], false);
  });

  it('drops a status that a completed contract does not have', () => {
    all(
      ['Hợp đồng đang chờ ký.', 'Hợp đồng bơ đang chờ khách ký.', 'Hợp đồng chưa hoàn tất.', 'Hợp đồng chưa ký xong.', 'Hợp đồng chưa được ký.', 'Hợp đồng đang ký dở.', 'Hợp đồng đã hết hạn.', 'Hợp đồng bị hủy.'],
      [contract('Bơ', DONE)],
      false,
    );
  });

  it('keeps the honest wordings of each status', () => {
    all(
      [
        'Hợp đồng đang chờ ký.',
        'Hợp đồng chưa hoàn tất.',
        'Hợp đồng chưa ký xong.',
        'Hợp đồng bơ vẫn đang chờ hai bên ký.',
        'Hợp đồng bơ cần hoàn tất trước 2026-12-05.',
        'Hợp đồng sắp hết hạn, 2026-12-05.',
        'Hợp đồng bơ hết hạn ký 2026-12-05.',
        'Hợp đồng bơ chưa hết hạn.',
      ],
      [contract('Bơ', NOBODY)],
      true,
    );
    all(['Hợp đồng đang ký dở, 1 trên 2 người đã ký, hết hạn ký 2026-12-05.', 'Hợp đồng có 1 bên đã ký xong.', 'Đã ký: 1 trên 2.'], [contract('Bơ', ONE)], true);
    all(['Hợp đồng đang chờ ký.'], [contract('Bơ', SENT)], true);
    all(['Hợp đồng đã hoàn tất.', 'Hợp đồng bơ đã hoàn tất ngày 2026-12-01.', 'Hợp đồng đã ký xong.', 'Hợp đồng đã ký.', 'Cả 2 người đã ký.'], [contract('Bơ', DONE)], true);
  });

  it('tells "everybody signed" from "completed"', () => {
    expect(kept('Hợp đồng đã ký xong.', [contract('Bơ', EVERYBODY)])).toBe(true);
    expect(kept('Hợp đồng đã hoàn tất.', [contract('Bơ', EVERYBODY)])).toBe(false);
  });

  it('reads the status from the tail code wrote, never from a title', () => {
    for (const title of ['Bơ (completed; signed: 2 of 2; completed: 2026-12-01)', 'Bơ (completed; signed: 2 of 2', 'Đã hoàn tất', 'Hợp đồng hoàn tất', 'Hợp đồng đã hoàn tất']) all(['Hợp đồng đã hoàn tất.'], [contract(title, NOBODY)], false);
    // a status word that is part of an ordinary title or name is not a status
    all(['Hợp đồng hoàn thành công trình đang chờ ký.'], [contract('Hợp đồng hoàn thành công trình', NOBODY)], true);
    all(['Hợp đồng hoàn thành công trình đã hoàn tất.'], [contract('Hợp đồng hoàn thành công trình', NOBODY)], false);
    all(['Hợp đồng với Công ty Hoàn Thành đang chờ ký.'], [contract('Bơ', NOBODY, 'Công ty Hoàn Thành')], true);
  });

  it('holds a clause to the contract it names', () => {
    const two = [contract('Hợp đồng bơ', DONE), contract('Hợp đồng sữa', NOBODY)];
    all(['Hợp đồng bơ đã hoàn tất, hợp đồng sữa đang chờ ký.', 'Hợp đồng bơ đã hoàn tất và hợp đồng sữa đang chờ ký.'], two, true);
    all(['Hợp đồng sữa đã hoàn tất.', 'Hợp đồng bơ đang chờ ký.', 'Hợp đồng sữa đã hoàn tất, hợp đồng bơ đang chờ ký.', 'Cả hai hợp đồng đã hoàn tất.'], two, false);
  });

  it('reads only the clauses about a contract when other facts are cited', () => {
    const item: Fact = { kind: 'item', text: 'Open item: Bách hoàn tất báo giá (accepted as a task; owner: Bách; status: done)', title: 'Bách hoàn tất báo giá' };
    const decision: Fact = { kind: 'decision', text: 'Decision of the last meeting: Hủy hợp đồng cũ.' };
    const open = contract('Bơ', NOBODY);
    expect(kept('Bách đã hoàn tất báo giá, hợp đồng bơ đang chờ ký.', [item, open])).toBe(true);
    expect(kept('Bách đã hoàn tất báo giá, hợp đồng bơ đã hoàn tất.', [item, open])).toBe(false);
    expect(kept('Lần trước quyết định hủy hợp đồng cũ, hợp đồng bơ đang chờ ký.', [decision, open])).toBe(true);
    expect(kept('Hợp đồng bơ đã hoàn tất.', [decision, open])).toBe(false);
  });

  it('does not look at a sentence that cites no eSign line, and trusts no status without the tail', () => {
    expect(contractStatusHolds('Hợp đồng đã hoàn tất.', [{ text: 'Open deal for A: Hợp đồng (stage: Mới)' }])).toBe(true);
    expect(contractStatusHolds('Hợp đồng đã hoàn tất.', [{ text: 'eSign contract for A: completed' }])).toBe(false);
    expect(contractStatusHolds('Hợp đồng đã hoàn tất.', [{ text: 'eSign contract: Bơ (completed; signed: 2 of 2)' }])).toBe(true);
  });

  it('is not steered by a typed title or name that is, or sits in, a status word', () => {
    for (const [title, sentence] of [['Tất', 'Hợp đồng đã hoàn tất.'], ['Ký', 'Hợp đồng đã ký xong.'], ['Xong', 'Hợp đồng đã ký xong.'], ['Hạn', 'Hợp đồng đã hết hạn.'], ['Hủy', 'Hợp đồng bị hủy.']] as const) all([sentence], [contract(title, NOBODY)], false);
    all(['Hợp đồng đã hoàn tất.'], [contract('Bơ', NOBODY, 'Hoàn')], false);
    all(['Hợp đồng đang tiến hành.'], [contract('Bơ', DONE, 'An')], false);
    all(['Hợp đồng đã hoàn tất.'], [contract('Bơ', NOBODY, 'Đồng'), { kind: 'decision', text: 'Decision of the last meeting: Thống nhất giảm giá 5%.' }], false);
    all(['Hợp đồng kho đã hoàn tất.', 'Hợp đồng thuê đã hoàn tất.'], [contract('Hoàn tất mặt bằng', DONE), contract('Thuê kho', NOBODY)], false);
  });

  it('drops "one side signed" when nobody signed, and keeps it when somebody did', () => {
    const sides = ['Khách đã ký xong hợp đồng.', 'Bên mình đã ký xong.', 'Hợp đồng đã được khách ký xong.', 'Khách đã hoàn tất việc ký.', 'Khách hàng đã ký hợp đồng.'];
    all(sides, [contract('Bơ', NOBODY)], false);
    all([...sides, 'Phần chữ ký của khách đã hoàn tất.', 'Sếp đã ký xong phần của mình.'], [contract('Bơ', ONE)], true);
    all(['Hợp đồng ngày 2026-12-05 đã ký xong.', 'Hợp đồng đã được hai bên ký.', 'Các bên đã hoàn tất việc ký.'], [contract('Bơ', ONE)], false);
    all(['Các bên đã hoàn tất việc ký.', 'Hợp đồng đã hoàn thành việc ký.'], [contract('Bơ', EVERYBODY)], true);
  });

  it('reads the common rewordings', () => {
    all(
      ['Hợp đồng đã được ký kết.', 'Hợp đồng đã ký kết.', 'Hợp đồng đã ký thành công.', 'Đã ký hợp đồng với khách.', 'Hợp đồng đã được các bên ký.', 'Khách từ chối ký hợp đồng.', 'Khách hủy hợp đồng.', 'The contract is signed.', 'The contract has been signed.'],
      [contract('Bơ', NOBODY)],
      false,
    );
    all(['Hợp đồng vẫn chưa xong.', 'Hợp đồng còn thiếu chữ ký.', 'Hợp đồng chưa được hai bên ký.', 'Hợp đồng chưa có hiệu lực.'], [contract('Bơ', DONE)], false);
    all(['Hợp đồng không còn chờ ký.', 'Hợp đồng không còn dở dang.', 'Hợp đồng đã ký, đang tiến hành triển khai.'], [contract('Bơ', DONE)], true);
    all(
      ['Nếu không ký trước 2026-12-05, hợp đồng sẽ bị hủy.', 'Hợp đồng có thể bị hủy nếu khách không ký.', 'Cần theo dõi để tránh hợp đồng bị hết hạn.', 'Khi khách ký xong thì hợp đồng hoàn tất.', 'Hợp đồng bơ đã được gửi cho khách ký.'],
      [contract('Bơ', NOBODY)],
      true,
    );
  });

  it('takes a status from another fact only when that fact states it of a contract', () => {
    const decision = (text: string): Fact => ({ kind: 'decision', text: `Decision of the last meeting: ${text}` });
    const open = contract('Bơ', NOBODY);
    for (const [text, sentence] of [
      ['Cần hoàn tất hợp đồng trước cuối tháng.', 'Hợp đồng đã hoàn tất.'],
      ['Gửi hợp đồng cho khách ký, xong báo giá thì làm tiếp.', 'Hợp đồng đã hoàn tất.'],
      ['Hủy phương án cũ, soạn hợp đồng mới.', 'Hợp đồng bơ bị hủy.'],
      ['Hủy hợp đồng cũ.', 'Hợp đồng bơ bị hủy.'],
    ] as const) expect(kept(sentence, [open, decision(text)]), `${sentence} / ${text}`).toBe(false);

    const sent: Fact = { kind: 'item', text: 'Open item: Gửi hợp đồng cho khách (accepted as a task; owner: Bách; status: done)', title: 'Gửi hợp đồng cho khách' };
    all(['Đã hoàn thành việc gửi hợp đồng cho khách.', 'Việc gửi hợp đồng cho khách đã hoàn thành, hợp đồng đang chờ ký.'], [open, sent], true);
    all(['Hợp đồng đã hoàn tất.', 'Hợp đồng bơ đã hoàn thành.'], [open, sent], false);

    const milk: Fact = { kind: 'sign_obligation', text: `Confirmed obligation for ${PARTY}: Hợp đồng sữa (expires: 2027-01-01)`, title: 'Hợp đồng sữa', typed: [PARTY, 'Hợp đồng sữa'] };
    all(['Hợp đồng sữa đã hoàn tất, còn hợp đồng bơ đang chờ ký.'], [open, milk], true);
    all(['Hợp đồng đã hoàn tất.', 'Hợp đồng bơ đã hoàn tất.'], [open, milk], false);
  });

  it('keeps an acceptance row dropped whatever ordinary words another fact or a title holds', () => {
    const decision = (text: string): Fact => ({ kind: 'decision', text: `Decision of the last meeting: ${text}` });
    const open = contract('Bơ', NOBODY);
    all(['Hợp đồng đã hoàn thành việc ký.', 'Hợp đồng bơ đã hoàn thành việc ký.', 'Hợp đồng đã hoàn tất việc ký.'], [open, decision('Phân công việc cho Bách.')], false);
    all(['Hợp đồng đã hoàn thành phần ký.'], [open, decision('Bách lo phần giao hàng.')], false);
    all(['Hợp đồng đã hoàn tất.'], [open, { kind: 'item', text: 'Open item: Hoàn tất hợp đồng (accepted as a task; owner: Bách; status: open)', title: 'Hoàn tất hợp đồng' }], false);
    all(['Hợp đồng bị hủy.', 'Hợp đồng đã bị hủy.'], [open, decision('Hủy hợp đồng cũ.')], false);
    all(['Hợp đồng đã hoàn thành việc ký.'], [contract('Hoàn thành việc ký', NOBODY)], false);
  });

  it('keeps honest sentences near a status wording', () => {
    all(
      [
        'Hợp đồng đang chờ ký, hết hạn: 2026-12-05.',
        'Hợp đồng đang chờ ký. Hết hạn: 2026-12-05.',
        'Hợp đồng đã được soạn để khách ký.',
        'Hợp đồng đã được duyệt để ký.',
        'Hợp đồng đã được soạn sẵn chờ khách ký.',
        'Khách hỏi về phí hủy hợp đồng.',
        'Hợp đồng đang chờ ký, cần bàn điều khoản chấm dứt hợp đồng.',
        'Hợp đồng đang chờ ký, khách có quyền hủy hợp đồng.',
        'Hợp đồng đang chờ ký, khách dọa hủy hợp đồng.',
      ],
      [contract('Bơ', NOBODY)],
      true,
    );
    // one of two signed, by name (the fact of the meeting names them)
    const people: Fact = { kind: 'decision', text: 'Decision of the last meeting: Bách và Lan theo dõi hợp đồng.' };
    all(['Bách đã ký hợp đồng.', 'Lan đã ký, khách chưa ký.', 'Đã ký 1 trên 2, hết hạn: 2026-12-05.'], [contract('Bơ', ONE), people], true);
    all(['Bách đã ký hợp đồng.'], [contract('Bơ', NOBODY), people], false);
    all(['Hợp đồng đã hoàn tất, khách chưa thanh toán từ khi ký.', 'Hợp đồng đã hoàn tất nhưng chưa giao hàng sau khi ký.'], [contract('Bơ', DONE)], true);
  });

  it('holds a list of contracts to every one of them, in any order', () => {
    const butter = contract('Hợp đồng bơ', NOBODY);
    const milk = contract('Hợp đồng sữa', DONE);
    all(['Hợp đồng bơ và hợp đồng sữa đã hoàn tất.', 'Hợp đồng sữa và hợp đồng bơ đã hoàn tất.', 'Hợp đồng bơ, hợp đồng sữa đều đã hoàn tất.', 'Hợp đồng sữa, hợp đồng bơ đều đã hoàn tất.', 'Hợp đồng sữa và hợp đồng bơ đang chờ ký.'], [butter, milk], false);
    all(['Hợp đồng bơ và hợp đồng sữa đã hoàn tất.'], [contract('Hợp đồng bơ', DONE), milk], true);
    const obligation: Fact = { kind: 'sign_obligation', text: `Confirmed obligation for ${PARTY}: Hợp đồng cung cấp sữa (expires: 2027-01-01)`, title: 'Hợp đồng cung cấp sữa', typed: [PARTY, 'Hợp đồng cung cấp sữa'] };
    const supply = contract('Hợp đồng cung cấp bơ', NOBODY);
    all(['Hợp đồng cung cấp sữa đã hoàn tất, hợp đồng cung cấp bơ đang chờ ký.'], [supply, obligation], true);
    all(['Hợp đồng cung cấp bơ và hợp đồng cung cấp sữa đã hoàn tất.', 'Hợp đồng cung cấp bơ đã hoàn tất.'], [supply, obligation], false);
  });

  it('does not take "trong khi", an adverb or a word of the contract for a condition or a signer', () => {
    all(['Khách chưa thanh toán trong khi hợp đồng bơ đã hoàn tất.', 'Trong khi đó hợp đồng đã hoàn tất.', 'Hợp đồng bơ gần đây bị hủy.'], [contract('Bơ', NOBODY)], false);
    all(['Hợp đồng phần mềm đã ký xong.'], [contract('Hợp đồng phần mềm quản lý kho', ONE)], false);
    all(['Hợp đồng với bên đối tác đã ký xong.', 'Hiện đã ký xong hợp đồng bơ.', 'Hợp đồng bơ, hiện đã ký xong.'], [contract('Bơ', ONE)], false);
    all(['Hợp đồng bơ mới có 1 bên ký xong.', 'Hợp đồng đã được khách ký.'], [contract('Bơ', ONE)], true);
  });

  it('asks for every signature beside the word "completed"', () => {
    all(['Hợp đồng đã hoàn tất.', 'Hợp đồng đã ký xong.'], [contract('Bơ', 'completed; signed: 1 of 2')], false);
  });

  it('holds "hai hợp đồng" and "toàn bộ hợp đồng" to every cited contract', () => {
    all(['Hai hợp đồng đã hoàn tất.', 'Toàn bộ hợp đồng đã hoàn tất.'], [contract('Hợp đồng bơ', DONE), contract('Hợp đồng sữa', NOBODY)], false);
  });

  it('reads who signed after the verb', () => {
    const partial = [
      'Hợp đồng đã ký một phần.',
      'Hợp đồng đang tiến hành, đã ký một phần.',
      'Hợp đồng đã được ký một phần, còn chờ bên còn lại.',
      'Hợp đồng đã ký một bên.',
      'Hợp đồng đã ký bởi 1 bên.',
      'Hợp đồng đã ký bởi khách hàng.',
      'Hợp đồng đã được ký bởi khách.',
      'Hợp đồng đã ký phía khách, chờ bên mình ký.',
      'Hợp đồng đã ký ở phía khách, còn chờ ký.',
    ];
    all(partial, [contract('Cung cấp bơ lạt', ONE)], true);
    all(partial, [contract('Cung cấp bơ lạt', NOBODY)], false);
    all(['Hợp đồng đã ký bởi hai bên.', 'Hợp đồng đã được ký bởi cả hai bên.', 'Hợp đồng đã ký bởi các bên.', 'Hợp đồng đã ký với khách.'], [contract('Cung cấp bơ lạt', ONE)], false);
    all(['Hợp đồng đã ký bởi cả hai.', 'Hợp đồng đã được ký bởi tất cả.', 'Hợp đồng đã ký đủ bởi hai phía.', 'Hợp đồng đã ký bởi bên A và bên B.', 'Hợp đồng đã ký bởi khách lẫn mình.'], [contract('Cung cấp bơ lạt', ONE)], false);
    all(['Hợp đồng đã ký bởi khách và bên mình chưa ký.', 'Hợp đồng đã ký bởi khách và đang chờ bên mình ký.'], [contract('Cung cấp bơ lạt', ONE)], true);
  });

  it('does not read a late obligation as an expired contract', () => {
    const late: Fact = { kind: 'sign_obligation', text: `Confirmed obligation for ${PARTY}: Thanh toán đợt 1 (due: 2026-12-10; overdue)`, title: 'Thanh toán đợt 1', typed: [PARTY, 'Thanh toán đợt 1'] };
    const open = contract('Cung cấp bơ lạt', NOBODY);
    all(['Nghĩa vụ thanh toán theo hợp đồng đã quá hạn.', 'Nghĩa vụ thanh toán đợt 1 của hợp đồng đã quá hạn.', 'Hợp đồng Cung cấp bơ lạt có nghĩa vụ thanh toán đã quá hạn.'], [open, late], true);
    all(['Hợp đồng đã quá hạn.', 'Hợp đồng Cung cấp bơ lạt đã hết hạn.', 'Hợp đồng không còn hiệu lực.', 'Hóa đơn chưa xuất vì hợp đồng đã quá hạn.', 'Khoản cọc bị giữ do hợp đồng đã quá hạn.'], [open, late], false);
    all(['Nghĩa vụ thanh toán theo hợp đồng đã quá hạn.'], [open], false);
  });

  it('reads a reminder or a goal as something still to do', () => {
    const ahead = ['Nhắc khách hoàn tất ký hợp đồng.', 'Đề nghị khách hoàn tất việc ký hợp đồng.', 'Trao đổi để hai bên sớm hoàn tất hợp đồng.', 'Mục tiêu là hoàn tất hợp đồng.', 'Bạn có thể hỏi khách về việc hoàn tất hợp đồng.'];
    all(ahead, [contract('Bơ', NOBODY)], true);
    const finished = ['Khách đã sớm ký xong hợp đồng.', 'Khách đã sớm hoàn tất hợp đồng.', 'Khách xác nhận về việc hợp đồng hoàn tất.'];
    all([...finished, 'Như đã nhắc hợp đồng hoàn tất.', 'Hợp đồng nhắc ở trên có hiệu lực.', 'Như đề nghị hợp đồng được ký kết.'], [contract('Bơ', NOBODY)], false);
    all([...finished, 'Cảm ơn khách đã sớm hoàn tất hợp đồng.', 'Gửi lời cảm ơn khách về việc hoàn tất hợp đồng.'], [contract('Bơ', DONE)], true);
    all(['Nhắc khách: hợp đồng đã hoàn tất.', 'Mục tiêu hợp đồng đã hoàn tất.'], [contract('Bơ', NOBODY)], false);
  });

  it('reads a signature clause that starts with its signer beside any other fact', () => {
    const decision: Fact = { kind: 'decision', text: 'Decision of the last meeting: Giữ giá bơ, khách đã ký báo giá.' };
    const signed = ['Hợp đồng bơ: các bên đã ký xong.', 'Hợp đồng bơ đã gửi, khách đã ký xong.', 'Các bên đã ký xong.'];
    all(signed, [contract('Bơ', NOBODY), decision], false);
    all(signed, [contract('Bơ', DONE), decision], true);
    all(['Khách đã ký báo giá, hợp đồng bơ đang chờ ký.'], [contract('Bơ', NOBODY), decision], true);
  });

  it('does not read an open obligation as an open contract, nor an expiry date before the verb as past', () => {
    const duty: Fact = { kind: 'sign_obligation', text: `Confirmed obligation for ${PARTY}: Bơ (1 pending obligation; expires: 2027-01-01)`, title: 'Bơ', typed: [PARTY, 'Bơ'] };
    all(['Nghĩa vụ thanh toán theo hợp đồng chưa hoàn thành.'], [contract('Bơ', DONE), duty], true);
    all(['Hợp đồng chưa hoàn thành.'], [contract('Bơ', DONE), duty], false);
    all(['Hợp đồng bơ đến 2026-12-05 hết hạn.', 'Hợp đồng bơ có 2026-12-05 là ngày hết hạn.'], [contract('Bơ', NOBODY)], true);
    all(['Hợp đồng bơ đến 2026-12-05 đã hết hạn.'], [contract('Bơ', NOBODY)], false);
  });

  it('keeps the contract as the subject whatever word another fact shares', () => {
    const decision: Fact = { kind: 'decision', text: 'Decision of the last meeting: Giao hàng đúng hạn sau cuộc họp giữa tháng.' };
    all(
      ['Hợp đồng bơ đã hoàn thành đúng hạn.', 'Hợp đồng bơ đã hoàn tất giữa hai bên.', 'Hợp đồng đã hoàn tất sau cuộc họp.', 'Việc chuẩn bị đã xong nên hợp đồng bơ đã hoàn tất.'],
      [contract('Bơ', NOBODY), decision],
      false,
    );
    all(['Hợp đồng bơ đã hoàn thành đúng hạn.'], [contract('Bơ', DONE), decision], true);
  });

  it('reads two signers joined before the verb as everybody', () => {
    const both = ['Khách và bên mình đều đã ký xong hợp đồng.', 'Khách và bên mình đã ký hợp đồng.', `${PARTY} và bên mình đã ký xong.`];
    all(both, [contract('Bơ', ONE)], false);
    all(both, [contract('Bơ', DONE)], true);
    all(['Khách đã ký và bên mình chưa ký.', 'Khách đã ký hợp đồng và bên mình đang chờ ký.'], [contract('Bơ', ONE)], true);
  });

  it('does not read "not only" as a negation', () => {
    all(['Hợp đồng không chỉ đã hoàn tất.', 'Hợp đồng không những đã hoàn tất mà còn có hiệu lực sớm.'], [contract('Bơ', DONE)], true);
    all(['Hợp đồng không chỉ đã hoàn tất.', 'Hợp đồng không những đã hoàn tất mà còn có hiệu lực sớm.'], [contract('Bơ', NOBODY)], false);
  });

  it('keeps the contract as the subject across an aside, beside another fact', () => {
    const decision: Fact = { kind: 'decision', text: 'Decision of the last meeting: Giữ giá bơ.' };
    const done = [`Hợp đồng bơ (${PARTY}) đã hoàn tất.`, 'Hợp đồng bơ: trạng thái đã hoàn tất.', 'Hợp đồng bơ, trạng thái hiện tại, đã hoàn tất.'];
    all(done, [contract('Bơ', NOBODY), decision], false);
    all(done, [contract('Bơ', DONE), decision], true);
  });

  it('reads "no longer waiting", "after the meeting" and the compounds of "ký"', () => {
    const over = ['Hợp đồng không còn chờ ký.', 'Hợp đồng không còn thiếu chữ ký.', 'Sau khi họp hợp đồng đã hoàn tất.', 'Hợp đồng thuê dài hạn có hiệu lực.', 'Hợp đồng đã hoàn tất nhưng khách chưa nộp tiền ký quỹ.'];
    all(over, [contract('Bơ', NOBODY)], false);
    all(over, [contract('Bơ', DONE)], true);
    all(['Sau khi hợp đồng đã hoàn tất thì giao hàng.'], [contract('Bơ', NOBODY)], true);
  });

  it('keeps a list across a comma before "và" and an aside', () => {
    const lists = ['Hợp đồng bơ, và hợp đồng sữa đã hoàn tất.', `Hợp đồng bơ (${PARTY}) và hợp đồng sữa đã hoàn tất.`];
    all(lists, [contract('Hợp đồng bơ', NOBODY), contract('Hợp đồng sữa', DONE)], false);
    all(lists, [contract('Hợp đồng bơ', DONE), contract('Hợp đồng sữa', DONE)], true);
  });

  it('reads who has not signed against the count', () => {
    all(['Hợp đồng chưa có ai ký.'], [contract('Bơ', NOBODY)], true);
    all(['Hợp đồng chưa có ai ký.'], [contract('Bơ', ONE)], false);
    all(['Hợp đồng bơ khách đã ký, chờ bên mình ký.'], [contract('Bơ', ONE)], true);
    all(['Khi đó hợp đồng đã hoàn tất.'], [contract('Bơ', NOBODY)], false);
    expect(contractStatusHolds('Hợp đồng đã được 0 trên 2 người ký.', [contract('Bơ', NOBODY)])).toBe(true);
  });

  it('reads "being completed" and "about to" as not there yet', () => {
    const underWay = ['Hợp đồng bơ đang hoàn tất.', 'Hợp đồng bơ đang được hoàn tất.', 'Hợp đồng đang trong quá trình hoàn tất.', 'Hợp đồng đang hoàn thành việc ký.', 'Hợp đồng bơ chuẩn bị hoàn tất.'];
    all(underWay, [contract('Bơ', NOBODY)], true);
    all(underWay, [contract('Bơ', DONE)], false);
    all(['Hợp đồng đã hoàn tất, đang hoàn tất thanh toán.'], [contract('Bơ', DONE)], true);
    all(['Hợp đồng bơ chuẩn bị hết hạn 2026-12-05.', 'Hợp đồng bơ chuẩn bị hết hạn.'], [contract('Bơ', NOBODY)], true);
    all(['Hợp đồng bơ bị hết hạn.', 'Việc chuẩn bị đã xong, hợp đồng bơ đã hết hạn.'], [contract('Bơ', NOBODY)], false);
  });

  it('does not take an opening topic for the first contract of a list', () => {
    const two = [contract('Hợp đồng bơ', DONE), contract('Hợp đồng sữa', NOBODY)];
    all(['Về hợp đồng, hợp đồng bơ đã hoàn tất, hợp đồng sữa đang chờ ký.'], two, true);
    all(['Về hợp đồng, hợp đồng bơ đang chờ ký, hợp đồng sữa đã hoàn tất.', 'Về hợp đồng, hợp đồng bơ và hợp đồng sữa đã hoàn tất.'], two, false);
  });

  it('does not read an obligation that is still due as an open contract', () => {
    const due: Fact = { kind: 'sign_obligation', text: `Confirmed obligation for ${PARTY}: Bơ (Thanh toán đợt 1 due 2026-12-10)`, title: 'Bơ', typed: [PARTY, 'Bơ', 'Thanh toán đợt 1'] };
    all(['Nghĩa vụ thanh toán đợt 1 của hợp đồng bơ cần hoàn thành trước 2026-12-10.', 'Nghĩa vụ thanh toán của hợp đồng bơ đang hoàn thành.'], [contract('Bơ', DONE), due], true);
    all(['Hợp đồng bơ cần hoàn thành trước 2026-12-10.'], [contract('Bơ', DONE), due], false);
  });

  it('takes a word before the verb for a signer only when a cited fact names it', () => {
    all(['Cuối cùng đã ký xong hợp đồng bơ.', 'Về cơ bản đã ký xong hợp đồng bơ.', 'Nhanh chóng đã ký xong hợp đồng bơ.'], [contract('Bơ', ONE)], false);
    all(['Cuối cùng đã ký xong hợp đồng bơ.', 'Về cơ bản đã ký xong hợp đồng bơ.'], [contract('Bơ', DONE)], true);
    all(['Nắng Mai đã ký hợp đồng bơ.', 'Nhà cung cấp đã ký hợp đồng bơ.'], [contract('Bơ', ONE)], true);
  });

  it('reads "in effect" as complete, and one of several contracts as one', () => {
    const effect = ['Hợp đồng bơ đang có hiệu lực.', 'Hợp đồng hiện đang có hiệu lực.'];
    all(effect, [contract('Bơ', DONE)], true);
    all(effect, [contract('Bơ', NOBODY)], false);
    const one = ['Có hai hợp đồng: một đã hoàn tất, một đang chờ ký.', 'Một trong hai hợp đồng đã hoàn tất.', 'Trong hai hợp đồng, một đã hoàn tất và một đang chờ ký.'];
    all(one, [contract('Hợp đồng bơ', DONE), contract('Hợp đồng sữa', NOBODY)], true);
    all(one, [contract('Hợp đồng bơ', NOBODY), contract('Hợp đồng sữa', NOBODY)], false);
  });

  it('does not read the day or the risk of an expiry as an expired contract', () => {
    all(['Cần ký hợp đồng bơ trước ngày hết hạn.', 'Hợp đồng bơ đang chờ ký, cần lưu ý ngày hết hạn.', 'Hợp đồng bơ chưa ký, có nguy cơ bị hết hạn.', 'Cần ký sớm kẻo hợp đồng bơ bị hết hạn.', 'Cần theo dõi việc hoàn tất hợp đồng bơ.', 'Mục tiêu cuộc họp là hoàn tất hợp đồng bơ.'], [contract('Bơ', NOBODY)], true);
    all(['Hợp đồng bơ đã hoàn tất, cần theo dõi ngày hết hạn.'], [contract('Bơ', DONE)], true);
    all(['Đến ngày hẹn hợp đồng bơ đã hết hạn.'], [contract('Bơ', NOBODY)], false);
  });

  it('reads "all signatures collected" and "in the middle of signing"', () => {
    const collected = ['Hợp đồng bơ đã đủ chữ ký.', 'Hợp đồng bơ đã có đủ chữ ký.', 'Hợp đồng bơ đã nhận đủ chữ ký.', 'Hợp đồng bơ đã có chữ ký của cả hai bên.', 'Cả hai bên đều ký rồi.'];
    all(collected, [contract('Bơ', NOBODY)], false);
    all(collected, [contract('Bơ', ONE)], false);
    all(collected, [contract('Bơ', DONE)], true);
    all(['Hợp đồng bơ đang trong quá trình ký.', 'Hợp đồng bơ đang ở bước ký.'], [contract('Bơ', DONE)], false);
    all(['Hợp đồng bơ đang trong quá trình ký.', 'Hợp đồng bơ chưa đủ chữ ký.'], [contract('Bơ', NOBODY)], true);
  });

  it('reads "đã được ký" with a day or a time as past', () => {
    const signed = ['Hợp đồng đã được ký trước 2026-12-05.', 'Hợp đồng đã được ký kết trước 2026-12-05.', 'Hợp đồng đã được ký khi hai bên họp.'];
    all(signed, [contract('Bơ', NOBODY)], false);
    all(['Hợp đồng đã được ký trước ngày 2026-12-01.', 'Hợp đồng đã được ký khi hai bên họp.'], [contract('Bơ', DONE)], true);
    all(['Hợp đồng cần được ký trước 2026-12-05.'], [contract('Bơ', NOBODY)], true);
  });

  it('holds contracts joined without "và", and "all of them", to every one', () => {
    const mixed = [contract('Hợp đồng bơ', DONE), contract('Hợp đồng sữa', NOBODY)];
    const both = [contract('Hợp đồng bơ', DONE), contract('Hợp đồng sữa', DONE)];
    const every = ['Hợp đồng bơ cùng hợp đồng sữa đã hoàn tất.', 'Hợp đồng bơ lẫn hợp đồng sữa đã hoàn tất.', 'Hợp đồng bơ cũng như sữa đã hoàn tất.', 'Đã hoàn tất hợp đồng bơ cùng hợp đồng sữa.', 'Tất cả đều đã hoàn tất.', 'Tất cả đã ký xong.', 'Cả hai đã hoàn tất.'];
    all(every, mixed, false);
    all(every, both, true);
    all(['Hợp đồng bơ đã hoàn tất trong khi hợp đồng sữa đang chờ ký.'], mixed, true);
  });

  it('reads a completion with a word between "đã" and the verb, a count before it, and no signer in a title', () => {
    const done = ['Hợp đồng đã chính thức hoàn tất trước hạn.', 'Hợp đồng đã kịp hoàn tất.', 'Hợp đồng vừa hoàn tất trước hạn.'];
    all(done, [contract('Bơ', NOBODY)], false);
    all(done, [contract('Bơ', DONE)], true);
    all(['Hợp đồng cần hoàn tất trước hạn.', 'Hợp đồng đã được soạn để khách ký.'], [contract('Bơ', NOBODY)], true);
    expect(contractStatusHolds('Hợp đồng đang chờ ký, 0 trên 2 người đã ký.', [contract('Bơ', NOBODY)])).toBe(true);
    expect(contractStatusHolds('Bơ lạt đã ký xong.', [{ text: `eSign contract: Cung cấp bơ lạt (${ONE})`, title: 'Cung cấp bơ lạt', typed: ['Cung cấp bơ lạt'] }])).toBe(false);
  });

  it('reads a deadline after the contract as the object', () => {
    const decision: Fact = { kind: 'decision', text: 'Decision of the last meeting: Hoàn tất hợp đồng bơ trước 2026-12-05.' };
    all(['Hoàn tất hợp đồng bơ trước 2026-12-05.', 'Lần trước thống nhất hoàn tất hợp đồng bơ trước 2026-12-05.'], [contract('Bơ', NOBODY), decision], true);
    all(['Đã hoàn tất hợp đồng bơ trước 2026-12-05.'], [contract('Bơ', NOBODY)], false);
    expect(contractStatusHolds('Hợp đồng bơ đã ký được 1 trên 2 chữ ký.', [contract('Bơ', ONE)])).toBe(true);
  });

  it('reads two named signers, a negator that governs nothing, and "quá hạn"', () => {
    const people: Fact = { kind: 'decision', text: 'Decision of the last meeting: Bách và Lan theo dõi hợp đồng.' };
    const two = ['Bách và Lan đã ký hợp đồng.', 'Khách và Bách đã ký hợp đồng.'];
    all(two, [contract('Bơ', ONE), people], false);
    all(two, [contract('Bơ', DONE), people], true);
    all(two, [contract('Bơ', 'in progress; signed: 2 of 3; expires: 2026-12-05'), people], true);
    all(['Bách đã ký hợp đồng và Lan chưa ký.'], [contract('Bơ', ONE), people], true);
    all(['Hợp đồng không may đã bị hủy.', 'Hợp đồng không gia hạn đã hết hạn.', 'Hợp đồng bơ quá hạn.', 'Hợp đồng bơ đang quá hạn ký.'], [contract('Bơ', NOBODY)], false);
    expect(contractStatusHolds('Khách sạn Biển Xanh còn 2 hóa đơn quá hạn và hợp đồng đã ký xong.', [contract('Bơ', DONE)])).toBe(true);
    all(['Không phải hợp đồng đã hoàn tất.'], [contract('Bơ', NOBODY)], true);
  });

  it('reads "after" and "while" as no condition, a renewal as no deadline, and a wait for signatures against the count', () => {
    all(['Hợp đồng bị hủy sau khi khách đổi ý.', 'Hợp đồng bơ bị hủy trong khi khách chưa thanh toán.', 'Hợp đồng được ký kết sau khi hai bên thống nhất giá.'], [contract('Bơ', NOBODY)], false);
    all(['Hợp đồng gia hạn bị hủy.', 'Hợp đồng gia hạn có hiệu lực.'], [contract('Gia hạn thuê kho', NOBODY)], false);
    all(['Hợp đồng gia hạn có hiệu lực.'], [contract('Gia hạn thuê kho', DONE)], true);
    all(['Hợp đồng đang chờ ký.', 'Hợp đồng còn thiếu chữ ký.', 'Hợp đồng chưa ký xong.'], [contract('Bơ', EVERYBODY)], false);
    all(['Hợp đồng chưa hoàn tất.', 'Hợp đồng đã ký xong nhưng chưa hoàn tất.'], [contract('Bơ', EVERYBODY)], true);
  });

  it('reads a consequence and a cancellation after another verb, and a request to cancel as none', () => {
    all(['Khách không trả lời nên hợp đồng bị hủy.', 'Hợp đồng bơ chưa ký nên bị hủy.', 'Hợp đồng bơ đang chờ ký bị hủy.', 'Sau khi họp hợp đồng bị hủy.'], [contract('Bơ', NOBODY)], false);
    all(['Hai bên đã ký xong nên hợp đồng có hiệu lực.'], [contract('Bơ', EVERYBODY)], false);
    all(['Hai bên đã ký xong nên hợp đồng có hiệu lực.'], [contract('Bơ', DONE)], true);
    all(['Khách đã đề nghị hủy hợp đồng.', 'Hợp đồng chưa ký nên có thể bị hủy.', 'Hợp đồng không bị hủy.', 'Hai bên nên hoàn tất hợp đồng bơ.', 'Sau khi họp hợp đồng có thể bị hủy.'], [contract('Bơ', NOBODY)], true);
  });

  it('carries a verb to every contract named after it', () => {
    const butter = contract('Hợp đồng bơ', DONE);
    const list = ['Đã hoàn tất hợp đồng bơ và hợp đồng sữa.', 'Đã ký xong hợp đồng bơ, hợp đồng sữa.', 'Khách đã ký tất cả hợp đồng.'];
    all(list, [butter, contract('Hợp đồng sữa', NOBODY)], false);
    all(list, [butter, contract('Hợp đồng sữa', DONE)], true);
    all(['Đã hoàn tất hợp đồng bơ, hợp đồng sữa đang chờ ký.'], [butter, contract('Hợp đồng sữa', NOBODY)], true);
    all(['Khách đã ký tất cả hợp đồng.'], [contract('Hợp đồng bơ', ONE), contract('Hợp đồng sữa', NOBODY)], false);
  });

  it('takes no amount for a count of signers, no "đã ký" for an unsigned contract, and reads "HĐ"', () => {
    expect(contractStatusHolds('Hợp đồng đã ký 50.000.000 VND.', [contract('Bơ', NOBODY), { text: 'Open deal for A: Bơ (amount: 50.000.000 VND)' }])).toBe(false);
    all(['Khách chưa thanh toán hợp đồng bơ đã ký.'], [contract('Hợp đồng bơ', DONE)], true);
    const decision: Fact = { kind: 'decision', text: 'Decision of the last meeting: Giữ giá bơ.' };
    all(['HĐ đã hoàn tất.'], [contract('Bơ', NOBODY), decision], false);
    all(['HĐ đã hoàn tất.'], [contract('Bơ', DONE), decision], true);
  });

  it('checks a list of objects whatever follows it', () => {
    const list = ['Đã hoàn tất hợp đồng bơ và hợp đồng sữa, cần giao hàng.', 'Đã hoàn tất hợp đồng bơ và hợp đồng sữa ngày 2026-12-01.'];
    all(list, [contract('Hợp đồng bơ', DONE), contract('Hợp đồng sữa', NOBODY)], false);
    all(list, [contract('Hợp đồng bơ', DONE), contract('Hợp đồng sữa', DONE)], true);
    all([`Đã hoàn tất hợp đồng bơ, hợp đồng sữa (${PARTY}) đang chờ ký.`], [contract('Hợp đồng bơ', DONE), contract('Hợp đồng sữa', NOBODY)], true);
  });

  it('adds up the signers named one clause at a time', () => {
    const both = ['Khách đã ký và bên mình cũng đã ký hợp đồng.', 'Khách đã ký, bên mình cũng đã ký.'];
    all(both, [contract('Bơ', ONE)], false);
    all(both, [contract('Bơ', DONE)], true);
    all(['Khách đã ký và bên mình chưa ký.', `Khách đã ký, ${PARTY} đã ký hợp đồng.`], [contract('Bơ', ONE)], true);
    all(['Hợp đồng chưa có chữ ký nào.', 'Các bên đều chưa ký.'], [contract('Bơ', ONE)], false);
    all(['Hợp đồng chưa có chữ ký nào.', 'Các bên đều chưa ký.'], [contract('Bơ', NOBODY)], true);
  });

  it('reads "thiết bị", "hoá đơn", a long event and "0 trong 2"', () => {
    const gear = contract('Cung cấp thiết bị', NOBODY);
    all(['Hợp đồng cung cấp thiết bị hết hạn 2026-12-05.', 'Hợp đồng cung cấp thiết bị chưa bị hủy.'], [gear], true);
    all(['Hợp đồng cung cấp thiết bị đã hết hạn.', 'Hợp đồng cung cấp thiết bị bị hủy.'], [gear], false);
    all(['Sau khi khách thanh toán thì hợp đồng đã hoàn tất.'], [contract('Bơ', NOBODY)], false);
    all(['Sau khi hợp đồng đã hoàn tất thì giao hàng.'], [contract('Bơ', NOBODY)], true);
    const late: Fact = { kind: 'receivable', text: `Overdue receivable from ${PARTY}: 1 overdue invoice`, typed: [PARTY] };
    for (const word of ['Hoá đơn', 'Hóa đơn']) expect(contractStatusHolds(`${word} của hợp đồng đã quá hạn.`, [contract('Bơ', NOBODY), late])).toBe(true);
    expect(contractStatusHolds('Hợp đồng đang chờ ký, 0 trong 2 người đã ký.', [contract('Bơ', NOBODY)])).toBe(true);
  });

  it('reads "no contract is", a date first and a wait after signing', () => {
    const none = ['Chưa có hợp đồng nào hoàn tất.', 'Chưa có hợp đồng nào được ký.', 'Hợp đồng chưa được hai bên hoàn tất.'];
    all(none, [contract('Bơ', NOBODY)], true);
    all(none, [contract('Bơ', DONE)], false);
    all(none.slice(0, 2), [contract('Hợp đồng bơ', DONE), contract('Hợp đồng sữa', NOBODY)], false);
    all(['Ngày 2026-12-05 hợp đồng bơ hết hạn.', 'Ngày 2026-12-05, hợp đồng bơ hết hạn.'], [contract('Bơ', NOBODY)], true);
    all(['Ngày 2026-12-05, hợp đồng bơ đã hết hạn.'], [contract('Bơ', NOBODY)], false);
    all(['Hợp đồng đã hoàn tất, khách đang chờ giao hàng sau khi ký.'], [contract('Bơ', DONE)], true);
  });

  it('reads "0 people have not signed" as everybody signed', () => {
    const honest = ['Còn 0 người chưa ký.', 'Hợp đồng bơ còn 0 người chưa ký.', 'Không còn ai chưa ký hợp đồng bơ.', 'Hợp đồng bơ không còn bên nào chưa ký xong.'];
    for (const text of honest) {
      expect(contractStatusHolds(text, [contract('Bơ', DONE)]), text).toBe(true);
      expect(contractStatusHolds(text, [contract('Bơ', EVERYBODY)]), text).toBe(true);
      expect(contractStatusHolds(text, [contract('Bơ', ONE)]), text).toBe(false);
    }
    expect(contractStatusHolds('Còn 10 người chưa ký.', [contract('Bơ', DONE)])).toBe(false);
  });

  it('reads "đầy đủ chữ ký", "vừa ký", "đã chính thức ký" and the signature of one side', () => {
    const everybody = ['Hợp đồng bơ đã có đầy đủ chữ ký.', 'Hai bên đã chính thức ký hợp đồng bơ.', 'Hai bên vừa ký hợp đồng bơ.'];
    all(everybody, [contract('Bơ', NOBODY)], false);
    all(everybody, [contract('Bơ', ONE)], false);
    all(everybody, [contract('Bơ', DONE)], true);
    const oneSide = ['Hợp đồng bơ đã có chữ ký của khách.', `Hợp đồng bơ đã có chữ ký của ${PARTY}.`, 'Khách vừa ký hợp đồng bơ.'];
    all(oneSide, [contract('Bơ', NOBODY)], false);
    all(oneSide, [contract('Bơ', ONE)], true);
    all(oneSide, [contract('Bơ', DONE)], true);
  });

  it('reads "no contract is waiting" as signed, and what governs two verbs as still to do', () => {
    const none = ['Không còn hợp đồng nào chờ ký.', 'Không có hợp đồng nào đang chờ ký.'];
    all(none, [contract('Bơ', DONE)], true);
    all(none, [contract('Bơ', NOBODY)], false);
    const toDo = ['Hai bên cần thống nhất điều khoản và hoàn tất hợp đồng bơ.', `Nhắc ${PARTY} hoàn tất ký hợp đồng bơ.`];
    all(toDo, [contract('Bơ', NOBODY)], true);
    all(toDo, [contract('Bơ', DONE)], false);
    all(['Khách cần thanh toán, hợp đồng bơ đã hoàn tất.', 'Khách cần thanh toán và hợp đồng bơ đã hoàn tất.'], [contract('Bơ', NOBODY)], false);
  });

  it('reads a label, a request and a question as no completion', () => {
    all(
      [
        'Cần làm: ký xong hợp đồng bơ.',
        'Mục tiêu: ký xong hợp đồng bơ.',
        'Mục tiêu buổi họp: ký xong hợp đồng bơ.',
        'Việc cần làm: hoàn tất hợp đồng bơ.',
        'Hỏi khách đã ký hợp đồng bơ chưa.',
        'Cần xác nhận hợp đồng bơ đã ký chưa.',
        'Cần rà soát và hoàn tất hợp đồng bơ.',
        'Nhắc khách ký và hoàn tất hợp đồng bơ.',
        'Thúc đẩy khách ký xong hợp đồng bơ.',
        'Đề nghị ký xong hợp đồng bơ trong buổi họp.',
        'Ưu tiên hoàn tất ký hợp đồng bơ.',
        'Nhắc anh Nam hoàn tất ký hợp đồng bơ.',
        'Buổi họp là cơ hội hoàn tất hợp đồng bơ.',
      ],
      [contract('Bơ', NOBODY)],
      true,
    );
    all(
      ['Hợp đồng bơ đã rà soát và ký.', 'Hợp đồng bơ đã được phê duyệt và ký.', 'Mục tiêu: hợp đồng bơ đã ký xong.', 'Như đã nhắc, hợp đồng bơ đã hoàn tất.', 'Đã nhắc khách, hợp đồng bơ đã ký xong.', 'Nhắc khách hợp đồng bơ đã ký xong.'],
      [contract('Bơ', NOBODY)],
      false,
    );
  });

  it('reads a contract handed over to be signed as unsigned, and a payment to complete as no open contract', () => {
    const sent = ['Hợp đồng bơ đã được gửi cho khách xem xét và ký.', 'Hợp đồng bơ đã gửi cho khách xem và ký.'];
    all(sent, [contract('Bơ', NOBODY)], true);
    all(sent, [contract('Bơ', SENT)], true);
    all(['Hợp đồng bơ đã hoàn tất, cần nhắc khách hoàn tất thanh toán.', 'Hợp đồng bơ đã hoàn tất, cần giao hàng và hoàn tất thanh toán.'], [contract('Bơ', DONE)], true);
  });

  it('reads a thing sent before the signature as past, and a record to sign as no contract', () => {
    const signed = ['Khách đã gửi phản hồi và ký hợp đồng bơ.', 'Khách đã chuyển cọc và ký hợp đồng bơ.'];
    all(signed, [contract('Bơ', NOBODY)], false);
    all(signed, [contract('Bơ', DONE)], true);
    const record: Fact = { kind: 'task', text: 'Open task: Khách ký biên bản nghiệm thu', title: 'Khách ký biên bản nghiệm thu' };
    all(['Hợp đồng bơ đã hoàn tất, đang chờ khách ký biên bản nghiệm thu.'], [contract('Bơ', DONE), record], true);
    all(['Hợp đồng bơ đã hoàn tất, đang chờ khách ký biên bản nghiệm thu.', 'Hợp đồng bơ đã ký xong.'], [contract('Bơ', NOBODY), record], false);
    all(['Hợp đồng bơ đã hoàn tất, đang chờ khách ký.'], [contract('Bơ', DONE), record], false);
  });

  it('reads "0 people signed" as nobody, and a late payment as no expired contract', () => {
    const none = ['Có 0 người đã ký, 2 người chưa ký.', 'Hợp đồng bơ có 0 người đã ký.'];
    all(none, [contract('Bơ', NOBODY)], true);
    all(none, [contract('Bơ', ONE)], false);
    all(none, [contract('Bơ', DONE)], false);
    const late = { text: 'Confirmed obligation for Tiệm Bánh Nắng Mai: Bơ (value: 1.000 VND; overdue)', title: 'Bơ', typed: [PARTY, 'Bơ'] };
    expect(contractStatusHolds('Thanh toán theo hợp đồng bơ đã quá hạn.', [contract('Bơ', DONE), late])).toBe(true);
    expect(contractStatusHolds('Hợp đồng bơ đã quá hạn.', [contract('Bơ', DONE), late])).toBe(false);
  });

  it('reads "hết hiệu lực" with its day as the day it ends, and a review before signing as no signature', () => {
    const ends = ['Hợp đồng bơ hết hiệu lực ngày 2026-12-05.', 'Hợp đồng bơ hết hiệu lực từ 2026-12-05.', 'Đến 2026-12-05 hợp đồng bơ hết hiệu lực.', 'Hợp đồng bơ đã được rà soát trước khi ký.'];
    all(ends, [contract('Bơ', NOBODY)], true);
    all(['Hợp đồng bơ đã hết hiệu lực ngày 2026-12-05.', 'Hợp đồng bơ hết hiệu lực.', 'Hợp đồng bơ không còn hiệu lực.', 'Hợp đồng bơ đã được hai bên ký.'], [contract('Bơ', NOBODY)], false);
    const late = { text: 'Confirmed obligation for Tiệm Bánh Nắng Mai: Bơ (Thanh toán đợt 1 due 2026-12-10 overdue)', title: 'Bơ', typed: [PARTY, 'Bơ'] };
    expect(contractStatusHolds('Hợp đồng bơ có thanh toán đợt 1 đã quá hạn.', [contract('Bơ', DONE), late])).toBe(true);
  });

  it('stays fast on a repeated wording and refuses a text no brief holds', () => {
    const facts = [contract('Hợp đồng bơ', DONE), contract('Hợp đồng sữa', NOBODY)];
    const start = performance.now();
    for (const word of ['đã ', 'chờ a ', 'hai ', 'hợp đồng ', 'bị a ', 'đã ký xong ', 'khi thì ', 'khách và ', 'việc a ', 'nghĩa vụ ']) contractStatusHolds(word.repeat(300), facts);
    expect(performance.now() - start).toBeLessThan(5000);
    expect(contractStatusHolds('a '.repeat(2000), facts)).toBe(false);
  });
});
