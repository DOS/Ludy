// SPDX-License-Identifier: AGPL-3.0-only
// Stage 34 S34-2 (#9515): Vietnamese diacritic folding and token matching in hr.team.directory search.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { foldDirectorySearch, matchesDirectorySearch } from '../src/team-directory.ts';

describe('HR Stage 34 teamDirectoryList Vietnamese diacritic folding (#9515)', () => {
  const members = [
    {
      displayName: 'Nguyễn Văn An',
      jobTitle: 'Kế toán trưởng',
      departmentName: 'Tài chính - Kế toán',
      workEmail: 'an.nguyen@example.test',
    },
    {
      displayName: 'Trần Thị Đức',
      jobTitle: 'Trưởng nhóm Kỹ thuật',
      departmentName: 'Công nghệ',
      workEmail: 'duc.tran@example.test',
    },
  ] as const;

  it('folds Vietnamese diacritics including đ and Đ into ASCII d', () => {
    expect(foldDirectorySearch('Nguyễn Văn An')).toBe('nguyen van an');
    expect(foldDirectorySearch('Đào Minh Đức')).toBe('dao minh duc');
    expect(foldDirectorySearch('Kỹ thuật ĐÀ NẴNG')).toBe('ky thuat da nang');
  });

  it('matches unaccented multi-word queries across name, title, department, and email', () => {
    expect(matchesDirectorySearch(members[0], 'nguyen an')).toBe(true);
    expect(matchesDirectorySearch(members[0], 'Nguyễn Văn An')).toBe(true);
    expect(matchesDirectorySearch(members[0], 'ke toan truong')).toBe(true);
    expect(matchesDirectorySearch(members[0], 'tai chinh')).toBe(true);
    expect(matchesDirectorySearch(members[0], 'an.nguyen@example.test')).toBe(true);

    expect(matchesDirectorySearch(members[1], 'duc')).toBe(true);
    expect(matchesDirectorySearch(members[1], 'tran duc')).toBe(true);
    expect(matchesDirectorySearch(members[1], 'ky thuat cong nghe')).toBe(true);

    expect(matchesDirectorySearch(members[0], 'duc')).toBe(false);
    expect(matchesDirectorySearch(members[0], 'nguyen binh')).toBe(false);
    expect(matchesDirectorySearch(members[0], '   ')).toBe(true);
    expect(matchesDirectorySearch(members[0], undefined)).toBe(true);
  });

  it('wires matchesDirectorySearch directly into teamDirectoryList without exposing salary or sealed PII', () => {
    const src = readFileSync(new URL('../src/team-directory.ts', import.meta.url), 'utf8');
    expect(src).toContain('matchesDirectorySearch(m, input.search)');
    expect(src).not.toContain('base_wage');
    expect(src).not.toContain('national_id');
    expect(src).not.toContain('bank_account');
  });
});
