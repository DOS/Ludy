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

  it('stays fast on a repeated wording', () => {
    const facts = [contract('Hợp đồng bơ', DONE), contract('Hợp đồng sữa', NOBODY)];
    const start = performance.now();
    for (const word of ['đã ', 'chờ a ', 'hai ', 'hợp đồng ', 'bị a ']) contractStatusHolds(word.repeat(2000), facts);
    expect(performance.now() - start).toBeLessThan(5000);
  });
});
