// SPDX-License-Identifier: AGPL-3.0-only
// The days off of 2027 for a tax deadline, beyond the fixed holidays (1 Jan, 30 Apr, 1 May, 2 Sep). Pure data, held to schema.ts by days-off.test.ts.
// Not here until a notice exists: the compensatory Monday 3 May for the Saturday 1 May (the notice for 30/4 and 1/5 comes around March 2027) and 24 November.
import type { DaysOffYear } from './schema.ts';

export const DAYS_OFF_2027: DaysOffYear = {
  year: 2027,
  status: 'announced',
  sources: [
    {
      id: '10065/VPCP-KGVX',
      issuer: 'Văn phòng Chính phủ',
      date: '2026-10-02',
      evidence: 'signed',
      note: 'The Government agrees to 7 days off for Tết Âm lịch and 4 days for Quốc khánh 2027 (Tờ trình 10033/TTr-BNV of 2026-09-11). The text gives the counts, not the dates.',
    },
    {
      id: '11483/TB-BNV',
      issuer: 'Bộ Nội vụ',
      date: '2026-10-09',
      evidence: 'reported',
      note: 'Read in a commercial copy, not the Ministry PDF. Tết: five days (two before, three after) plus two make-up days, Thursday 4 to Wednesday 10 February; the dates of the two make-up days are not written, so 4 to 8 February as the five and 9 and 10 February as the make-up days is an inference (the span is what matters). Quốc khánh: 2 and 3 September.',
    },
    {
      id: 'Labor Code Art. 112(1)(e)',
      issuer: 'Quốc hội',
      date: '2019-11-20',
      evidence: 'reported',
      note: 'The Hùng Kings day is the 10th day of the third lunar month; Friday 16 April 2027 is the lunar date as news reports it. No notice yet.',
    },
  ],
  days: [
    { date: '2027-02-04', kind: 'compensatory', name: 'Tết Nguyên đán', source: '10065/VPCP-KGVX', note: 'First day of the 7-day break (28 tháng Chạp). The dispatch gives the 7 days; the dates are from notice 11483/TB-BNV. Kept as `compensatory`, not `statutory`, on purpose (#6385): which five of the seven days are the Labor Code\'s Tết days is an inference (see the source note; 4 to 8 or 5 to 9 February), so only 5 to 8 February, which every reading counts, are `statutory`. A tax deadline counts every listed day, so this changes none.' },
    { date: '2027-02-05', kind: 'statutory', name: 'Tết Nguyên đán', source: '10065/VPCP-KGVX' },
    { date: '2027-02-06', kind: 'statutory', name: 'Tết Nguyên đán', source: '10065/VPCP-KGVX', note: 'A Saturday.' },
    { date: '2027-02-07', kind: 'statutory', name: 'Tết Nguyên đán', source: '10065/VPCP-KGVX', note: 'A Sunday.' },
    { date: '2027-02-08', kind: 'statutory', name: 'Tết Nguyên đán', source: '10065/VPCP-KGVX' },
    { date: '2027-02-09', kind: 'compensatory', name: 'Nghỉ bù Tết', source: '10065/VPCP-KGVX' },
    { date: '2027-02-10', kind: 'compensatory', name: 'Nghỉ bù Tết', source: '10065/VPCP-KGVX', note: 'Last day of the break; work resumes on Thursday 11 February.' },
    // Listed without a notice: the law fixes this holiday (the 10th day of the third lunar month), only its Gregorian date is read from the lunar calendar. No filing deadline is on or near it.
    { date: '2027-04-16', kind: 'statutory', name: 'Giỗ Tổ Hùng Vương', source: 'Labor Code Art. 112(1)(e)' },
    { date: '2027-09-03', kind: 'statutory', name: 'Quốc khánh (ngày liền kề)', source: '11483/TB-BNV', note: 'The adjacent day of the two National Day days (2 and 3 September).' },
  ],
  workDays: [],
};
