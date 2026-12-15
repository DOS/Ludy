// SPDX-License-Identifier: AGPL-3.0-only
// The pure code of the project status (#9051): the facts Vy is given (a contact detail kept out, the cap spread over the meetings so a month is read and not only its newest few), the meetings a point stands on (counted
// from its citations), the code-only timeline of decisions and the still-open items per meeting.
import { describe, expect, it } from 'vitest';
import {
  PROJECT_STATUS_CITES_MAX,
  PROJECT_STATUS_FACTS_MAX,
  PROJECT_STATUS_OPEN_PER_MEETING_MAX,
  PROJECT_STATUS_TIMELINE_PER_MEETING_MAX,
  projectStatusEligible,
  projectStatusEligibleCount,
  projectStatusFlat,
  projectStatusLines,
  projectStatusOpen,
  projectStatusPointOf,
  projectStatusTimeline,
  zProjectStatusAnswer,
  zProjectStatusFacts,
  type ProjectStatusFacts,
  type ProjectStatusMeeting,
} from '../src/meeting-project-status.ts';

const id = (n: number): string => `0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a${String(n).padStart(2, '0')}`;
const meeting = (n: number, over: Partial<ProjectStatusMeeting> = {}): ProjectStatusMeeting => ({
  meetingId: id(n),
  title: `Họp dự án ${n}`,
  startedAt: `2026-12-${String(10 - n).padStart(2, '0')}T03:00:00.000Z`,
  facts: [],
  open: [],
  openMore: 0,
  ...over,
});
const facts = (meetings: ProjectStatusMeeting[], cut = false): ProjectStatusFacts => ({ projectId: id(99), meetings, cut, empty: meetings.length === 0 });

describe('projectStatusEligible and projectStatusFlat', () => {
  it('keeps a contact detail out, as stored and as flattened, and puts a text on one line', () => {
    for (const bad of ['Gọi 0901234567', 'Gọi 0901 234 567', 'Gọi 0901 234 567', 'Mail ceo@acme.example', 'Xem https://acme.example/x', '   ']) expect(projectStatusEligible(bad), bad).toBe(false);
    expect(projectStatusEligible('Chốt gói A giá 120.000.000 đồng')).toBe(true);
    expect(projectStatusFlat('a\n\n  b\t​c')).toBe('a b c');
    expect(Array.from(projectStatusFlat('x'.repeat(500))).length).toBe(300);
  });
});

describe('projectStatusLines', () => {
  it('numbers the facts from 1 with their kind and meeting, and leaves out a fact that holds a contact detail', () => {
    const out = projectStatusLines(
      facts([
        meeting(1, {
          facts: [
            { kind: 'decision', text: 'Chốt gói A' },
            { kind: 'summary', text: 'Gọi 0901234567 để chốt' },
            { kind: 'item', text: 'Gửi báo giá' },
          ],
        }),
      ]),
    );
    expect(out).toEqual([
      { n: 1, meetingId: id(1), kind: 'decision', text: 'Chốt gói A', meeting: 'Họp dự án 1', date: '2026-12-09' },
      { n: 2, meetingId: id(1), kind: 'item', text: 'Gửi báo giá', meeting: 'Họp dự án 1', date: '2026-12-09' },
    ]);
  });

  it('does not give the title of a meeting that holds a contact detail, and keeps its facts', () => {
    const out = projectStatusLines(facts([meeting(1, { title: 'Họp gọi 0901234567', facts: [{ kind: 'decision', text: 'Chốt gói A' }] })]));
    expect(out).toHaveLength(1);
    expect(out[0]?.meeting).toBe('');
  });

  it('takes the cap in rounds over the meetings, newest first, so a month is read and not only its newest few', () => {
    const many = Array.from({ length: 8 }, (_, i) => meeting(i + 1, { facts: Array.from({ length: 12 }, (_, k) => ({ kind: 'decision' as const, text: `Quyết định ${i + 1}.${k + 1}` })) }));
    const out = projectStatusLines(facts(many));
    expect(out).toHaveLength(PROJECT_STATUS_FACTS_MAX);
    // The first round holds the first fact of each of the 8 meetings, in order; every meeting is seen.
    expect(out.slice(0, 8).map((l) => l.meetingId)).toEqual(many.map((m) => m.meetingId));
    expect(new Set(out.map((l) => l.meetingId)).size).toBe(8);
    expect(out.map((l) => l.n)).toEqual(out.map((_, index) => index + 1));
    // The count of what could have been given is more than what was, so the card can say so.
    expect(projectStatusEligibleCount(facts(many))).toBe(96);
  });
});

describe('projectStatusPointOf', () => {
  const read = facts([
    meeting(1, { facts: [{ kind: 'decision', text: 'a' }, { kind: 'decision', text: 'b' }] }),
    meeting(2, { facts: [{ kind: 'summary', text: 'c' }] }),
  ]);
  const lines = projectStatusLines(read);

  it('names the distinct meetings of the cited facts, in the order they are first cited, and counts them', () => {
    const point = projectStatusPointOf('Một điểm.', [2, 1, 3], lines, read);
    expect(point?.count).toBe(2);
    expect(point?.meetings.map((m) => m.meetingId)).toEqual([id(2), id(1)]);
    expect(point?.text).toBe('Một điểm.');
  });

  it('leaves out a citation that names no fact, and gives nothing when none does', () => {
    expect(projectStatusPointOf('x', [9, 0, -1], lines, read)).toBeNull();
    expect(projectStatusPointOf('x', [9, 1], lines, read)?.count).toBe(1);
  });

  it('never names more meetings than a point may cite', () => {
    const wide = facts(Array.from({ length: 9 }, (_, i) => meeting(i + 1, { facts: [{ kind: 'decision', text: `d${i}` }] })));
    const point = projectStatusPointOf('x', [1, 2, 3, 4, 5, 6, 7, 8, 9], projectStatusLines(wide), wide);
    expect(point?.count).toBe(PROJECT_STATUS_CITES_MAX);
    expect(point?.meetings).toHaveLength(PROJECT_STATUS_CITES_MAX);
  });
});

describe('projectStatusTimeline', () => {
  it('lists the decisions of each meeting, newest first as read, leaves out contact details, summary lines and items, and says how many more', () => {
    const decisions = Array.from({ length: PROJECT_STATUS_TIMELINE_PER_MEETING_MAX + 2 }, (_, k) => ({ kind: 'decision' as const, text: `Quyết định ${k + 1}` }));
    const out = projectStatusTimeline(
      facts([
        meeting(1, { facts: [...decisions, { kind: 'decision', text: 'Gọi 0901234567' }, { kind: 'summary', text: 'Tóm tắt' }] }),
        meeting(2, { facts: [{ kind: 'item', text: 'Chỉ có việc' }] }),
        meeting(3, { facts: [{ kind: 'decision', text: 'Giữ lịch' }] }),
      ]),
    );
    expect(out.map((r) => r.meetingId)).toEqual([id(1), id(3)]);
    expect(out[0]?.texts).toHaveLength(PROJECT_STATUS_TIMELINE_PER_MEETING_MAX);
    expect(out[0]?.more).toBe(2);
    expect(out[1]).toMatchObject({ texts: ['Giữ lịch'], more: 0, title: 'Họp dự án 3' });
  });
});

describe('projectStatusOpen', () => {
  it('lists the open items of each meeting, leaves out a contact detail, caps a meeting and counts what the read and the cap left out', () => {
    const open = Array.from({ length: PROJECT_STATUS_OPEN_PER_MEETING_MAX }, (_, k) => `Việc ${k + 1}`);
    const out = projectStatusOpen(
      facts([
        meeting(1, { open: [...open.slice(0, 7), 'Gọi 0901234567'], openMore: 3 }),
        meeting(2, { open: [] }),
        meeting(3, { open: ['Gửi báo giá'] }),
      ]),
    );
    expect(out.map((r) => r.meetingId)).toEqual([id(1), id(3)]);
    expect(out[0]?.texts).toEqual(open.slice(0, 7));
    // The 8 read less the 7 shown (the contact line), and the 3 the read itself left out.
    expect(out[0]?.more).toBe(4);
    expect(out[1]).toMatchObject({ texts: ['Gửi báo giá'], more: 0 });
  });
});

describe('zProjectStatusFacts and zProjectStatusAnswer', () => {
  it('hold what the module reads and what the route answers, and nothing the shapes do not name', () => {
    expect(zProjectStatusFacts.safeParse(facts([meeting(1, { facts: [{ kind: 'decision', text: 'a' }] })])).success).toBe(true);
    expect(zProjectStatusFacts.safeParse({ ...facts([]), extra: 1 }).success).toBe(false);
    expect(zProjectStatusFacts.safeParse(facts([meeting(1, { facts: [{ kind: 'secret' as 'decision', text: 'a' }] })])).success).toBe(false);
    const base = { by: 'rules', why: null, decided: [], risks: [], open: [], timeline: [], meetings: 0, facts: 0, offered: 0, cut: false, dropped: 0 };
    expect(zProjectStatusAnswer.safeParse(base).success).toBe(true);
    expect(zProjectStatusAnswer.safeParse({ ...base, by: 'nobody' }).success).toBe(false);
    expect(zProjectStatusAnswer.safeParse({ ...base, decided: [{ text: 'x', meetings: [], count: 0 }] }).success).toBe(false);
  });
});
