// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant cases for explicit date provenance on AI project kickoff proposals (#9089, #9293):
// self-contained under test/invariant/ so future PRs cannot loosen date grounding without failing the base-locked invariant suite.
import { describe, expect, it } from 'vitest';
import { checkProposedKickoff, collectExplicitDatesFromNote } from '../../src/member-vy/index.ts';

describe('member-vy kickoff date provenance security invariants (#9089, #9293)', () => {
  it('strips ungrounded targetOn, milestone targetOn, and task dueOn values absent from source note text', () => {
    const out = checkProposedKickoff(
      JSON.stringify({
        name: 'Launch Plan',
        description: null,
        targetOn: '2026-12-31',
        milestones: [
          { tempId: 'm-1', name: 'Phase 1', targetOn: '2026-11-30' },
          { tempId: 'm-2', name: 'Phase 2', targetOn: '2026-12-05' },
        ],
        tasks: [
          { title: 'Hallucinated due', milestoneTempId: 'm-1', priority: 'high', dueOn: '2026-11-25' },
          { title: 'Grounded due', milestoneTempId: 'm-2', priority: 'medium', dueOn: '2026-12-03' },
        ],
      }),
      {
        noteTitle: 'Launch Plan',
        noteBody: 'Mục tiêu mốc 2 vào 05/12/2026, hoàn thành task ngày 3-12-2026.',
      },
    );

    expect(out.proposal.targetOn).toBeNull();
    expect(out.proposal.milestones).toEqual([
      { tempId: 'm-1', name: 'Phase 1', targetOn: null },
      { tempId: 'm-2', name: 'Phase 2', targetOn: '2026-12-05' },
    ]);
    expect(out.proposal.tasks).toEqual([
      { title: 'Hallucinated due', milestoneTempId: 'm-1', priority: 'high', dueOn: null },
      { title: 'Grounded due', milestoneTempId: 'm-2', priority: 'medium', dueOn: '2026-12-03' },
    ]);
  });

  it('rejects ambiguous DMY->MDY flips, swapped ISO, URLs/filenames, semver, cross-field joins, and invalid dates', () => {
    const out = checkProposedKickoff(
      JSON.stringify({
        name: 'Adversarial Dates',
        description: null,
        targetOn: '2026-05-11',
        milestones: [
          { tempId: 'm-1', name: 'Ambiguous DMY flip', targetOn: '2026-05-12' },
          { tempId: 'm-2', name: 'Yearless', targetOn: '2026-12-20' },
          { tempId: 'm-3', name: 'Invalid calendar', targetOn: '2026-02-31' },
          { tempId: 'm-4', name: 'Cross-field join', targetOn: '2026-05-02' },
        ],
        tasks: [
          { title: 'From URL filename', milestoneTempId: null, priority: null, dueOn: '2026-12-22' },
          { title: 'From hyphenated ID', milestoneTempId: null, priority: null, dueOn: '2026-12-24' },
          { title: 'From pair chain', milestoneTempId: null, priority: null, dueOn: '2026-12-09' },
          { title: 'From semver', milestoneTempId: null, priority: null, dueOn: '2026-02-01' },
          { title: 'From link target', milestoneTempId: null, priority: null, dueOn: '2026-12-23' },
        ],
      }),
      {
        noteTitle: 'Phase 2',
        noteBody: [
          'May 2026 launch scope.',
          'ISO 2026-11-05 và VN 05/12/2026.',
          'Tỷ lệ 20/12 không có năm.',
          'https://evil.example/files/report_2026-12-22.pdf và [xem](2026-12-23) và mã 2026-12-24-1.',
          'Phiên bản v1.2.26 và 1.2.26, chuỗi số 09.12.26.45, ngày sai 2026-02-31, 31/02/2026, 02/31/2026.',
        ].join('\n'),
      },
    );

    expect(out.proposal.targetOn).toBeNull();
    expect(out.proposal.milestones.map((m) => m.targetOn)).toEqual([null, null, null, null]);
    expect(out.proposal.tasks.map((t) => t.dueOn)).toEqual([null, null, null, null, null]);
  });

  it('grounds valid ISO, VN, EN, unambiguous MDY, and noteTitle dates and stays O(n) linear at 60 KB', () => {
    const fromTitle = checkProposedKickoff(
      JSON.stringify({ name: 'Title Date', targetOn: '2026-12-28', milestones: [], tasks: [] }),
      { noteTitle: 'Kế hoạch ra mắt 28/12/2026', noteBody: '- Kiểm tra' },
    );
    expect(fromTitle.proposal.targetOn).toBe('2026-12-28');

    const extracted = collectExplicitDatesFromNote(
      [
        'ISO 2026-12-20 và 2026/12/21.',
        'VN 5/1/2027, 08-12-2026, 15.12.2026, 22/12/26, ngày 7 tháng 2 năm 2027.',
        'EN Dec 25, 2026, 18 November 2027, and 12/29/2026.',
      ].join('\n'),
    );
    expect([...extracted].sort()).toEqual([
      '2026-12-08',
      '2026-12-15',
      '2026-12-20',
      '2026-12-21',
      '2026-12-22',
      '2026-12-25',
      '2026-12-29',
      '2027-01-05',
      '2027-02-07',
      '2027-11-18',
    ]);

    const t0 = performance.now();
    const adversarial = collectExplicitDatesFromNote(`${'12-12-12-'.repeat(4_000)} ${'Dec '.repeat(6_000)}`);
    expect(adversarial.size).toBe(0);
    expect(performance.now() - t0).toBeLessThan(200);
  });
});
