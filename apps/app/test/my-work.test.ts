// My work (#1673, #1674): the groups of the screen with the tasks of my positions, where a move puts a to-do, the keyboard
// shortcuts and the text a hand-over proposes.
import { describe, expect, it } from 'vitest';
import { zTodoUpdate, type MyWorkTask, type TodoSummary } from '@ludy/kernel-contract';
import {
  addMinutesToTime,
  calendarDayRange,
  computeReminderPreset,
  effectiveTodoTimeZone,
  filterMyWork,
  formatInstantInTimeZone,
  groupTodos,
  groupTodosBySection,
  handOverDescription,
  initialTodoReminderState,
  mergeMyWorkCalendarItems,
  moveTarget,
  myWorkProjects,
  myWorkShortcut,
  projectInstantToLocal,
  resolveTodoReminder,
  stepSelection,
} from '../src/lib/my-work.ts';

const todo = (id: string, group: TodoSummary['group'], extra: Partial<TodoSummary> = {}): TodoSummary => ({
  id,
  title: id,
  status: 'open',
  priority: 4,
  tags: [],
  listId: null,
  sectionId: null,
  dueOn: null,
  dueAt: null,
  dueTime: null,
  deadlineDate: null,
  durationMinutes: null,
  calendarEventId: null,
  timeZone: 'Asia/Ho_Chi_Minh',
  remindAt: null,
  group,
  overdue: group === 'overdue',
  steps: { done: 0, total: 0 },
  sourceNoteId: null,
  sourceNote: null,
  taskId: null,
  recurrence: null,
  seriesId: null,
  tainted: false,
  revision: 1,
  createdAt: '2026-11-03T00:00:00.000Z',
  updatedAt: '2026-11-03T00:00:00.000Z',
  doneAt: null,
  deletedAt: null,
  ...extra,
});

const key = (k: string, more: Partial<{ altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; repeat: boolean; target: EventTarget | null }> = {}) => ({
  key: k,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  repeat: false,
  target: null,
  ...more,
});

describe('My work', () => {
  it('groups open to-dos in the order of the screen, keeping the list order within a group', () => {
    const list = [todo('a', 'none'), todo('b', 'today'), todo('c', 'overdue'), todo('d', 'today'), todo('e', 'later')];
    expect(groupTodos(list).map((g) => [g.id, g.items.map((t) => t.id)])).toEqual([
      ['overdue', ['c']],
      ['today', ['b', 'd']],
      ['later', ['e']],
      ['none', ['a']],
    ]);
  });

  it('puts the tasks of my positions in their groups after the to-dos, and keeps a group with tasks only (#1674)', () => {
    const task = (id: string, group: MyWorkTask['group'], project: MyWorkTask['project'] = null): MyWorkTask => ({
      id,
      title: id,
      status: 'todo',
      positionId: null,
      due: null,
      group,
      overdue: false,
      tainted: false,
      project,
    });
    const groups = groupTodos([todo('a', 'today')], [task('t1', 'today'), task('t2', 'none')]);
    expect(groups.map((g) => [g.id, g.items.map((t) => t.id), g.tasks.map((t) => t.id)])).toEqual([
      ['today', ['a'], ['t1']],
      ['none', [], ['t2']],
    ]);

    const pA = { id: 'p-a', name: 'Alpha' };
    const pB = { id: 'p-b', name: 'Beta' };
    const tasksWithProjects = [task('t1', 'today', pB), task('t2', 'today', pA), task('t3', 'none', pB), task('t4', 'none', null)];
    expect(myWorkProjects(tasksWithProjects)).toEqual([pA, pB]);
    expect(filterMyWork([todo('a', 'today')], tasksWithProjects, '')).toEqual({
      todos: [todo('a', 'today')],
      tasks: tasksWithProjects,
    });
    expect(filterMyWork([todo('a', 'today')], tasksWithProjects, 'p-b')).toEqual({
      todos: [],
      tasks: [tasksWithProjects[0], tasksWithProjects[2]],
    });
    expect(filterMyWork([todo('a', 'today')], tasksWithProjects, 'none')).toEqual({
      todos: [],
      tasks: [tasksWithProjects[3]],
    });
  });

  it('proposes the details and the steps as the description a hand-over gives the team (#1674)', () => {
    const steps = [
      { text: 'Xin bảng kê', done: true },
      { text: 'Nộp tờ khai', done: false },
    ];
    expect(handOverDescription({ details: '  Hỏi kế toán trưởng  ', checklist: steps })).toBe('Hỏi kế toán trưởng\n\n- [x] Xin bảng kê\n- [ ] Nộp tờ khai');
    expect(handOverDescription({ details: '', checklist: steps })).toBe('- [x] Xin bảng kê\n- [ ] Nộp tờ khai');
    expect(handOverDescription({ details: '', checklist: [] })).toBe('');
    expect(handOverDescription({ details: 'x'.repeat(20), checklist: [] }, 10)).toHaveLength(10);
  });

  it('moves a to-do next to its neighbor in the group', () => {
    const group = [todo('a', 'today'), todo('b', 'today'), todo('c', 'today')];
    expect(moveTarget(group, 'b', 'up')).toEqual({ place: 'before', anchorId: 'a' });
    expect(moveTarget(group, 'b', 'down')).toEqual({ place: 'after', anchorId: 'c' });
    expect(moveTarget(group, 'a', 'up')).toBeNull();
    expect(moveTarget(group, 'c', 'down')).toBeNull();
    expect(moveTarget(group, 'x', 'up')).toBeNull();
  });

  it('reads N, J, K, X and E, but not in a field, with a modifier or held down', () => {
    expect(['n', 'j', 'k', 'x', 'e', 'N'].map((k) => myWorkShortcut(key(k)))).toEqual(['new', 'next', 'previous', 'done', 'edit', 'new']);
    expect(myWorkShortcut(key('q'))).toBeNull();
    expect(myWorkShortcut(key('j', { ctrlKey: true }))).toBeNull();
    expect(myWorkShortcut(key('j', { metaKey: true }))).toBeNull();
    expect(myWorkShortcut(key('j', { repeat: true }))).toBeNull();
    for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) {
      expect(myWorkShortcut(key('x', { target: { tagName, closest: () => null } as unknown as EventTarget })), tagName).toBeNull();
    }
    expect(myWorkShortcut(key('x', { target: { tagName: 'DIV', isContentEditable: true } as unknown as EventTarget }))).toBeNull();
    expect(myWorkShortcut(key('x', { target: { tagName: 'BUTTON', closest: () => null } as unknown as EventTarget }))).toBe('done');
  });

  it('steps the selection through the list, stopping at its ends', () => {
    const order = ['a', 'b', 'c'];
    expect(stepSelection(order, null, 1)).toBe('a');
    expect(stepSelection(order, null, -1)).toBe('c');
    expect(stepSelection(order, 'a', 1)).toBe('b');
    expect(stepSelection(order, 'c', 1)).toBe('c');
    expect(stepSelection(order, 'a', -1)).toBe('a');
    expect(stepSelection(order, 'gone', 1)).toBe('a');
    expect(stepSelection([], 'a', 1)).toBeNull();
  });

  it('groups list to-dos by section order and preserves unsectioned items (#3558)', () => {
    const sections = [
      { id: 'sec-1', name: 'Sáng' },
      { id: 'sec-2', name: 'Chiều' },
    ];
    const items = [
      todo('a', 'none', { listId: 'l1', sectionId: 'sec-2' }),
      todo('b', 'none', { listId: 'l1', sectionId: null }),
      todo('c', 'none', { listId: 'l1', sectionId: 'sec-1' }),
    ];
    expect(groupTodosBySection(items, sections).map((s) => [s.id, s.name, s.items.map((x) => x.id)])).toEqual([
      [null, null, ['b']],
      ['sec-1', 'Sáng', ['c']],
      ['sec-2', 'Chiều', ['a']],
    ]);
  });

  it('computes Mon-Sun week ranges and merges My Work calendar overlays with ADR-0037 privacy (#6751)', () => {
    const vn = 'Asia/Ho_Chi_Minh';
    // 2026-11-18 is a Wednesday -> Mon 2026-11-16 .. Sun 2026-11-22.
    const week = calendarDayRange('2026-11-18', 'week', vn);
    expect(week.days).toEqual([
      '2026-11-16',
      '2026-11-17',
      '2026-11-18',
      '2026-11-19',
      '2026-11-20',
      '2026-11-21',
      '2026-11-22',
    ]);
    expect(addMinutesToTime('09:30', 45)).toBe('10:15');

    const evTodoId = '40000000-0000-4000-8000-000000000001';
    const richTodo = todo('todo-1', 'today', {
      title: 'Lập tờ khai quý',
      dueOn: '2026-11-18',
      dueTime: '09:00',
      durationMinutes: 60,
      calendarEventId: evTodoId,
    });
    const merged = mergeMyWorkCalendarItems({
      days: ['2026-11-18'],
      timeZone: vn,
      todos: [richTodo],
      events: [
        // Own todo event -> covered by richTodo so omitted as duplicate.
        {
          id: evTodoId,
          startsAt: '2026-11-18T02:00:00.000Z',
          endsAt: '2026-11-18T03:00:00.000Z',
          timeZone: vn,
          title: null,
          kind: 'todo',
        },
        // Opaque external Google block matching agenda meeting -> deduplicated.
        {
          id: '40000000-0000-4000-8000-000000000002',
          startsAt: '2026-11-18T07:00:00.000Z',
          endsAt: '2026-11-18T08:00:00.000Z',
          timeZone: vn,
          title: null,
          kind: 'google',
        },
        // Separate opaque external busy block -> kept with title: null.
        {
          id: '40000000-0000-4000-8000-000000000003',
          startsAt: '2026-11-18T09:00:00.000Z',
          endsAt: '2026-11-18T09:30:00.000Z',
          timeZone: vn,
          title: null,
          kind: 'caldav',
        },
      ],
      agendaEvents: [
        {
          id: '50000000-0000-4000-8000-000000000001',
          title: 'Họp chốt kế hoạch',
          startsAt: '2026-11-18T07:00:00.000Z',
          endsAt: '2026-11-18T08:00:00.000Z',
          timeZone: vn,
          joinUrl: null,
          invitees: 3,
          meetingId: null,
        },
      ],
    });

    expect(merged['2026-11-18']?.map((item) => [item.source, item.startTime, item.endTime, item.title])).toEqual([
      ['todo', '09:00', '10:00', 'Lập tờ khai quý'],
      ['meeting', '14:00', '15:00', 'Họp chốt kế hoạch'],
      ['calendar', '16:00', '16:30', null],
    ]);
  });

  it('derives initial reminder mode accurately for off, auto, and custom across time zones', () => {
    expect(
      initialTodoReminderState({ dueOn: null, dueAt: null, timeZone: 'Asia/Ho_Chi_Minh', remindAt: null }),
    ).toEqual({ mode: 'auto', customDate: '', customTime: '' });

    expect(
      initialTodoReminderState({ dueOn: '2026-12-30', dueAt: null, timeZone: 'Asia/Ho_Chi_Minh', remindAt: null }),
    ).toEqual({ mode: 'off', customDate: '', customTime: '' });

    // Auto reminder for all-day due in America/New_York (EST UTC-5: 08:00 local -> 13:00Z)
    expect(
      initialTodoReminderState({
        dueOn: '2026-12-30',
        dueAt: null,
        timeZone: 'America/New_York',
        remindAt: '2026-12-30T13:00:00.000Z',
      }),
    ).toEqual({ mode: 'auto', customDate: '', customTime: '' });

    // Auto reminder for timed due (30m before 09:00 ICT -> 08:30 ICT = 01:30Z)
    expect(
      initialTodoReminderState({
        dueOn: '2026-12-30',
        dueAt: '2026-12-30T02:00:00.000Z',
        timeZone: 'Asia/Ho_Chi_Minh',
        remindAt: '2026-12-30T01:30:00.000Z',
      }),
    ).toEqual({ mode: 'auto', customDate: '', customTime: '' });

    // Custom reminder (15m before 09:00 ICT -> 08:45 ICT = 01:45Z)
    expect(
      initialTodoReminderState({
        dueOn: '2026-12-30',
        dueAt: '2026-12-30T02:00:00.000Z',
        timeZone: 'Asia/Ho_Chi_Minh',
        remindAt: '2026-12-30T01:45:00.000Z',
      }),
    ).toEqual({ mode: 'custom', customDate: '2026-12-30', customTime: '08:45' });

    // Custom reminder in America/New_York crossing UTC midnight
    expect(
      initialTodoReminderState({
        dueOn: '2026-12-30',
        dueAt: '2026-12-31T01:00:00.000Z',
        timeZone: 'America/New_York',
        remindAt: '2026-12-31T00:00:00.000Z',
      }),
    ).toEqual({ mode: 'custom', customDate: '2026-12-30', customTime: '19:00' });

    // Custom reminder on an undated to-do
    expect(
      initialTodoReminderState({
        dueOn: null,
        dueAt: null,
        timeZone: 'Europe/London',
        remindAt: '2026-12-31T09:15:00.000Z',
      }),
    ).toEqual({ mode: 'custom', customDate: '2026-12-31', customTime: '09:15' });

    // Invalid remindAt falls back safely without throwing
    expect(
      initialTodoReminderState({
        dueOn: '2026-12-30',
        dueAt: null,
        timeZone: 'Asia/Ho_Chi_Minh',
        remindAt: 'not-a-date',
      }),
    ).toEqual({ mode: 'off', customDate: '', customTime: '' });
  });

  it('computes before-due reminder presets including midnight crossings and real DST transitions', () => {
    expect(computeReminderPreset('2026-12-30', '00:15', 'Asia/Ho_Chi_Minh', 30)).toEqual({
      date: '2026-12-29',
      time: '23:45',
      iso: '2026-12-29T16:45:00.000Z',
    });
    // Real DST spring-forward in America/New_York (2026-03-08: 02:00 jumps to 03:00 EDT)
    // 03:15 EDT is 07:15Z; 30m before is 01:45 EST = 06:45Z
    expect(computeReminderPreset('2026-03-08', '03:15', 'America/New_York', 30)).toEqual({
      date: '2026-03-08',
      time: '01:45',
      iso: '2026-03-08T06:45:00.000Z',
    });
    // Real DST fall-back in America/New_York (2026-11-01: 01:00-02:00 repeats)
    // 02:15 EST is 07:15Z; 30m before is the second 01:45 (EST) = 06:45Z
    const fallBackPreset = computeReminderPreset('2026-11-01', '02:15', 'America/New_York', 30);
    expect(fallBackPreset).toEqual({
      date: '2026-11-01',
      time: '01:45',
      iso: '2026-11-01T06:45:00.000Z',
    });
    // Preserving presetIso prevents DST fall-back ambiguity from shifting back to the first 01:45 EDT (05:45Z)
    expect(
      resolveTodoReminder(
        { mode: 'custom', customDate: fallBackPreset!.date, customTime: fallBackPreset!.time, presetIso: fallBackPreset!.iso },
        'America/New_York',
        true,
        new Date('2026-11-01T06:00:00.000Z'),
      ),
    ).toEqual({
      ok: true,
      reminder: { at: '2026-11-01T06:45:00.000Z' },
      iso: '2026-11-01T06:45:00.000Z',
    });
    // Missing or malformed inputs return null cleanly
    expect(computeReminderPreset('', '09:00', 'Asia/Ho_Chi_Minh', 15)).toBeNull();
    expect(computeReminderPreset('2026-12-30', '', 'Asia/Ho_Chi_Minh', 15)).toBeNull();
    expect(computeReminderPreset('2026-02-31', '09:00', 'Asia/Ho_Chi_Minh', 15)).toBeNull();
    expect(computeReminderPreset('2026-12-30', '25:00', 'Asia/Ho_Chi_Minh', 15)).toBeNull();
  });

  it('re-projects and formats reminder instants in the active time zone', () => {
    expect(projectInstantToLocal('2026-12-30T13:45:00.000Z', 'America/New_York')).toEqual({
      date: '2026-12-30',
      time: '08:45',
    });
    expect(projectInstantToLocal('2026-12-30T13:45:00.000Z', 'Asia/Ho_Chi_Minh')).toEqual({
      date: '2026-12-30',
      time: '20:45',
    });
    // Regression: a preset picked in America/New_York stays consistent when projected into Asia/Ho_Chi_Minh
    const nyPreset = computeReminderPreset('2026-12-30', '09:00', 'America/New_York', 15);
    expect(nyPreset).toEqual({ date: '2026-12-30', time: '08:45', iso: '2026-12-30T13:45:00.000Z' });
    expect(projectInstantToLocal(nyPreset!.iso, 'Asia/Ho_Chi_Minh')).toEqual({
      date: '2026-12-30',
      time: '20:45',
    });
    expect(formatInstantInTimeZone('2026-12-30T13:45:00.000Z', 'America/New_York', 'en')).toContain('08:45');
    expect(formatInstantInTimeZone('2026-12-30T13:45:00.000Z', 'Asia/Ho_Chi_Minh', 'vi')).toContain('20:45');
  });

  it('validates custom reminders cleanly and matches zTodoUpdate contract', () => {
    const now = new Date('2026-12-29T10:00:00.000Z');
    const todoId = '10000000-0000-4000-8000-000000000099';

    // Untouched reminder omits the field so backend preserves existing state
    expect(
      resolveTodoReminder({ mode: 'custom', customDate: '', customTime: '' }, 'Asia/Ho_Chi_Minh', false, now),
    ).toEqual({ ok: true, reminder: undefined, iso: null });

    expect(
      resolveTodoReminder({ mode: 'off', customDate: '', customTime: '' }, 'Asia/Ho_Chi_Minh', true, now),
    ).toEqual({ ok: true, reminder: 'off', iso: null });

    expect(
      resolveTodoReminder({ mode: 'auto', customDate: '', customTime: '' }, 'Asia/Ho_Chi_Minh', true, now),
    ).toEqual({ ok: true, reminder: 'auto', iso: null });

    // Empty / partial custom input
    expect(
      resolveTodoReminder({ mode: 'custom', customDate: '', customTime: '09:00' }, 'Asia/Ho_Chi_Minh', true, now),
    ).toEqual({ ok: false, error: 'missing' });
    expect(
      resolveTodoReminder({ mode: 'custom', customDate: '2026-12-30', customTime: '' }, 'Asia/Ho_Chi_Minh', true, now),
    ).toEqual({ ok: false, error: 'missing' });

    // Raw invalid text flagged by DateInput/TimeInput surfaces 'invalid' instead of silently reverting
    expect(
      resolveTodoReminder({ mode: 'custom', customDate: '2026-12-30', customTime: '09:00' }, 'Asia/Ho_Chi_Minh', true, now, true),
    ).toEqual({ ok: false, error: 'invalid' });

    // Malformed custom input
    expect(
      resolveTodoReminder({ mode: 'custom', customDate: '2026-02-31', customTime: '09:00' }, 'Asia/Ho_Chi_Minh', true, now),
    ).toEqual({ ok: false, error: 'invalid' });
    expect(
      resolveTodoReminder({ mode: 'custom', customDate: '2026-12-30', customTime: '24:00' }, 'Asia/Ho_Chi_Minh', true, now),
    ).toEqual({ ok: false, error: 'invalid' });

    // Past custom timestamp
    expect(
      resolveTodoReminder({ mode: 'custom', customDate: '2026-12-29', customTime: '09:00' }, 'Asia/Ho_Chi_Minh', true, now),
    ).toEqual({ ok: false, error: 'past' });

    // Valid future custom timestamp in non-Vietnam timezone
    const resolved = resolveTodoReminder(
      { mode: 'custom', customDate: '2026-12-30', customTime: '08:15' },
      'America/New_York',
      true,
      now,
    );
    expect(resolved).toEqual({
      ok: true,
      reminder: { at: '2026-12-30T13:15:00.000Z' },
      iso: '2026-12-30T13:15:00.000Z',
    });
    if (resolved.ok) {
      const parsed = zTodoUpdate.safeParse({
        todoId,
        revision: 1,
        title: 'Submit quarterly report',
        details: '',
        checklist: [],
        dueOn: '2026-12-30',
        dueTime: '09:00',
        timeZone: 'America/New_York',
        reminder: resolved.reminder,
      });
      expect(parsed.success).toBe(true);
    }

    expect(effectiveTodoTimeZone('America/New_York', '2026-12-30', '2026-12-30')).toBe('America/New_York');
  });
});
