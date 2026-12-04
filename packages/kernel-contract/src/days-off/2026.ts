// SPDX-License-Identifier: AGPL-3.0-only
// The days off of 2026 for a tax deadline, beyond the fixed holidays (1 Jan, 30 Apr, 1 May, 2 Sep). Pure data, held to schema.ts by days-off.test.ts.
// Evidence: the signed text of dispatch 10065/VPCP-KGVX was read; the Ministry's notices were read in copies and news reports only (each source's note says so).
import type { DaysOffYear } from './schema.ts';

export const DAYS_OFF_2026: DaysOffYear = {
  year: 2026,
  status: 'announced',
  sources: [
    {
      id: '9441/TB-BNV',
      issuer: 'Bộ Nội vụ',
      date: '2025-10-16',
      evidence: 'reported',
      note: 'Tết Nguyên đán and Quốc khánh 2026 (it passes on dispatch 9859/VPCP-KGVX of 2025-10-13). Read in news copies (VOV, the Hà Tĩnh portal); the notice itself was not read.',
    },
    {
      id: '3383/BNV-CVL',
      issuer: 'Bộ Nội vụ',
      date: '2026-04-10',
      evidence: 'reported',
      note: 'The Giỗ Tổ Hùng Vương and 30/4-1/5 2026 days: no swapped day. The date is the news report ("Tối 10/4"); the dispatch itself was not read. The Monday 27 April is the make-up day of Labor Code Article 111(3) for the Sunday 26 April, as the news reports it.',
    },
    {
      id: '10065/VPCP-KGVX',
      issuer: 'Văn phòng Chính phủ',
      date: '2026-10-02',
      evidence: 'signed',
      note: 'Item 2: the Government agrees to one day off for Ngày Văn hóa Việt Nam 2026 (Tờ trình 10137/TTr-BNV of 2026-09-14). The text does not name the date: it is the holiday itself, Tuesday 24 November.',
    },
  ],
  days: [
    { date: '2026-02-16', kind: 'statutory', name: 'Tết Nguyên đán', source: '9441/TB-BNV', note: 'One day before Tết and four after (16 to 20 February).' },
    { date: '2026-02-17', kind: 'statutory', name: 'Tết Nguyên đán', source: '9441/TB-BNV' },
    { date: '2026-02-18', kind: 'statutory', name: 'Tết Nguyên đán', source: '9441/TB-BNV' },
    { date: '2026-02-19', kind: 'statutory', name: 'Tết Nguyên đán', source: '9441/TB-BNV' },
    { date: '2026-02-20', kind: 'statutory', name: 'Tết Nguyên đán', source: '9441/TB-BNV' },
    { date: '2026-04-26', kind: 'statutory', name: 'Giỗ Tổ Hùng Vương', source: '3383/BNV-CVL', note: '10th day of the third lunar month, a Sunday.' },
    { date: '2026-04-27', kind: 'compensatory', name: 'Nghỉ bù Giỗ Tổ Hùng Vương', source: '3383/BNV-CVL' },
    { date: '2026-08-31', kind: 'swapped', name: 'Nghỉ hoán đổi trước Quốc khánh', source: '9441/TB-BNV', note: 'Worked on Saturday 22 August instead.' },
    { date: '2026-09-01', kind: 'statutory', name: 'Quốc khánh (ngày liền kề)', source: '9441/TB-BNV', note: 'The adjacent day of the two National Day days (1 and 2 September).' },
    { date: '2026-11-24', kind: 'extra', name: 'Ngày Văn hóa Việt Nam', source: '10065/VPCP-KGVX' },
  ],
  workDays: [{ date: '2026-08-22', swappedFor: '2026-08-31', source: '9441/TB-BNV' }],
};
