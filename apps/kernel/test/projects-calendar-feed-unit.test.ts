// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Project Calendar RFC 5545 formatting, escaping, 75-octet UTF-8 folding,
// deterministic UIDs, VALARM -PT10M, and ADR-0037 privacy masking (#9409, Refs #9407).
import { describe, expect, it } from 'vitest';
import {
  buildProjectCalendarIcs,
  escapeProjectIcsText,
  foldProjectIcsLine,
  formatProjectIcsUtcTime,
} from '@ludy/kernel-contract';

const UTF8 = new TextEncoder();

describe('project calendar RFC 5545 helpers (#9409)', () => {
  it('escapes RFC 5545 TEXT special characters and normalizes line breaks', () => {
    expect(escapeProjectIcsText('A\\B;C,D\r\nE\nF\rG\tH\u0007I')).toBe(
      'A\\\\B\\;C\\,D\\nE\\nF\\nG\tHI',
    );
  });

  it('folds lines to at most 75 UTF-8 octets without splitting Vietnamese diacritics or emoji', () => {
    const raw = `SUMMARY:${'Cột mốc 🚀 '.repeat(12)}kết thúc`;
    const folded = foldProjectIcsLine(raw);
    const segments = folded.split('\r\n');
    expect(segments.length).toBeGreaterThan(1);
    for (const seg of segments) {
      expect(UTF8.encode(seg).length).toBeLessThanOrEqual(75);
      // Ensure valid UTF-8 round-trip (no unpaired surrogates).
      expect(Buffer.from(seg, 'utf8').toString('utf8')).toBe(seg);
    }
    expect(folded.replace(/\r\n /g, '')).toBe(raw);
  });

  it('formats UTC timestamps as basic iCalendar format', () => {
    expect(formatProjectIcsUtcTime(new Date('2027-05-26T09:05:07.456Z'))).toBe('20270526T090507Z');
  });

  it('defaults to ADR-0037 privacy-masked summaries without sensitive descriptions or project URL IDs', () => {
    const ics = buildProjectCalendarIcs(
      {
        slug: 'acme',
        projectId: '00000000-0000-4000-8000-000000000001',
        projectName: 'Dự án Chiến lược M&A Bí mật',
        privacyMasked: true,
        includeMilestones: true,
        includeTasks: true,
        milestones: [
          { id: 'ms-1', targetOn: '2027-06-15', status: 'open', name: 'Ký NDA đối tác' },
          { id: 'ms-arch', targetOn: '2027-06-20', status: 'archived', name: 'Bỏ qua' },
        ],
        tasks: [
          {
            id: 'task-1',
            due: '2027-06-16T09:00:00.000Z',
            status: 'in_progress',
            priority: 'urgent',
            title: 'Chốt giá mua lại',
          },
          {
            id: 'task-cancelled',
            due: '2027-06-18T09:00:00.000Z',
            status: 'cancelled',
            priority: 'low',
            title: 'Việc đã hủy',
          },
        ],
      },
      {
        publicUrl: 'https://app.ludy.vn',
        now: new Date('2027-05-26T10:00:00Z'),
        locale: 'vi',
        uidPrefix: 'feed',
      },
    );

    for (const physicalLine of ics.split('\r\n')) {
      expect(UTF8.encode(physicalLine).length).toBeLessThanOrEqual(75);
    }
    const unfolded = ics.replace(/\r\n /g, '');
    expect(unfolded).toContain('REFRESH-INTERVAL;VALUE=DURATION:PT15M\r\n');
    expect(unfolded).toContain('X-PUBLISHED-TTL:PT15M\r\n');
    expect(unfolded).toContain('X-WR-CALNAME:Lịch dự án - Ludy\r\n');
    expect(unfolded).toContain('UID:feed-proj-milestone-ms-1@ludy\r\n');
    expect(unfolded).toContain('UID:feed-proj-task-task-1@ludy\r\n');
    expect(unfolded).toContain('SUMMARY:Ludy: Cột mốc dự án\r\n');
    expect(unfolded).toContain('SUMMARY:Ludy: Hạn dự án\r\n');
    expect(unfolded).toContain('TRIGGER:-PT10M\r\n');
    expect(unfolded).toContain('URL:https://app.ludy.vn/acme/projects\r\n');
    expect(unfolded).not.toContain('00000000-0000-4000-8000-000000000001');
    expect(unfolded).not.toContain('Chiến lược M&A');
    expect(unfolded).not.toContain('Ký NDA');
    expect(unfolded).not.toContain('Chốt giá mua lại');
    expect(unfolded).not.toContain('ms-arch');
    expect(unfolded).not.toContain('task-cancelled');
    // Only VALARM carries DESCRIPTION in privacy-masked mode (exact masked summary, no task link or secret body).
    const descriptionLines = unfolded.split('\r\n').filter((line) => line.startsWith('DESCRIPTION:'));
    expect(descriptionLines).toEqual([
      'DESCRIPTION:Ludy: Cột mốc dự án',
      'DESCRIPTION:Ludy: Hạn dự án',
    ]);
  });

  it('renders unmasked milestone & task titles, descriptions, and snap UIDs for 1-click export', () => {
    const ics = buildProjectCalendarIcs(
      {
        slug: 'acme',
        projectId: 'proj_123',
        projectName: 'Phát hành, V2; Q3',
        privacyMasked: false,
        includeMilestones: true,
        includeTasks: true,
        milestones: [{ id: 'ms-1', targetOn: '2027-06-30', status: 'open', name: 'Go-live; Phase 1' }],
        tasks: [{ id: 'task-1', due: '2027-06-29T10:30:00.000Z', status: 'todo', title: 'Kiểm tra, rà soát bảo mật' }],
      },
      {
        publicUrl: 'https://app.ludy.vn',
        now: new Date('2027-05-26T10:00:00Z'),
        locale: 'vi',
        uidPrefix: 'snap',
      },
    );

    const unfolded = ics.replace(/\r\n /g, '');
    expect(unfolded).not.toContain('REFRESH-INTERVAL');
    expect(unfolded).toContain('X-WR-CALNAME:Phát hành\\, V2\\; Q3 - Ludy\r\n');
    expect(unfolded).toContain('UID:snap-proj-milestone-ms-1@ludy\r\n');
    expect(unfolded).toContain('DTSTART;VALUE=DATE:20270630\r\n');
    expect(unfolded).toContain('DTEND;VALUE=DATE:20270701\r\n');
    expect(unfolded).toContain('SUMMARY:Go-live\\; Phase 1\r\n');
    expect(unfolded).toContain('UID:snap-proj-task-task-1@ludy\r\n');
    expect(unfolded).toContain('DTSTART:20270629T103000Z\r\n');
    expect(unfolded).toContain('DTEND:20270629T104500Z\r\n');
    expect(unfolded).toContain('SUMMARY:Kiểm tra\\, rà soát bảo mật\r\n');
    expect(unfolded).toContain('URL:https://app.ludy.vn/acme/projects/proj_123\r\n');
  });

  it('marks hidden bidi/zero-width characters in unmasked tainted AI titles while keeping masked feeds opaque', () => {
    const poisoned = 'Xem lại \u202ehopdong\u200B.pdf';
    const unmaskedIcs = buildProjectCalendarIcs(
      {
        slug: 'acme',
        projectId: 'proj_tainted',
        projectName: 'Dự án AI',
        privacyMasked: false,
        includeMilestones: false,
        includeTasks: true,
        milestones: [],
        tasks: [
          {
            id: 'tainted-1',
            due: '2027-06-29T10:30:00.000Z',
            status: 'todo',
            tainted: true,
            title: poisoned,
          },
        ],
      },
      { publicUrl: 'https://app.ludy.vn', now: new Date('2027-05-26T10:00:00Z'), locale: 'vi', uidPrefix: 'feed' },
    );
    const unfoldedUnmasked = unmaskedIcs.replace(/\r\n /g, '');
    expect(unfoldedUnmasked).toContain('\u27e8U+202E\u27e9');
    expect(unfoldedUnmasked).toContain('\u27e8U+200B\u27e9');
    expect(unfoldedUnmasked).not.toContain('\u202e');

    const maskedIcs = buildProjectCalendarIcs(
      {
        slug: 'acme',
        projectId: 'proj_tainted',
        projectName: 'Dự án AI',
        privacyMasked: true,
        includeMilestones: false,
        includeTasks: true,
        milestones: [],
        tasks: [
          {
            id: 'tainted-1',
            due: '2027-06-29T10:30:00.000Z',
            status: 'todo',
            tainted: true,
            title: poisoned,
          },
        ],
      },
      { publicUrl: 'https://app.ludy.vn', now: new Date('2027-05-26T10:00:00Z'), locale: 'vi', uidPrefix: 'feed' },
    );
    expect(maskedIcs).toContain('SUMMARY:Ludy: Hạn dự án\r\n');
    expect(maskedIcs).not.toContain('hopdong');
  });
});
