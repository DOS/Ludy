// SPDX-License-Identifier: AGPL-3.0-only
// Agent-level checks for Vy free-window timeblock slot proposals in member-vy/todo-plan.ts (#6751).
import { describe, expect, it } from 'vitest';
import {
  bindPorts,
  buildTodoPlanSubjectJson,
  checkTodoPlan,
  noKnowledge,
  planTodosForToday,
  type MemoryPort,
  type TodoPlanFreeWindow,
  type TodoPlanInputItem,
} from '../src/member-vy/index.ts';

const noopMemory: MemoryPort = {
  read: async () => [],
  write: async () => ({ id: 'm-1' }),
  forget: async () => {},
};

const TODAY = '2026-11-18';

const TODOS: TodoPlanInputItem[] = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    title: 'Gửi báo giá khách A',
    priority: 1,
    tags: [],
    dueOn: TODAY,
    dueTime: null,
    durationMinutes: null,
    overdue: false,
    group: 'today',
    revision: 1,
  },
  {
    id: '22222222-2222-4222-8222-222222222222',
    title: 'Kiểm tra hợp đồng',
    priority: 2,
    tags: [],
    dueOn: TODAY,
    dueTime: null,
    durationMinutes: 30,
    overdue: false,
    group: 'today',
    revision: 1,
  },
  {
    id: '33333333-3333-4333-8333-333333333333',
    title: 'Đối soát công nợ',
    priority: 3,
    tags: [],
    dueOn: TODAY,
    dueTime: null,
    durationMinutes: null,
    overdue: false,
    group: 'today',
    revision: 1,
  },
];

const WINDOWS: TodoPlanFreeWindow[] = [
  { startMinute: 480, endMinute: 570, startTime: '08:00', endTime: '09:30', minutes: 90 },
  { startMinute: 840, endMinute: 960, startTime: '14:00', endTime: '16:00', minutes: 120 },
];

describe('Vy free-slot timeblock validation (#6751)', () => {
  it('accepts proposedTime & proposedDurationMinutes inside freeWindows and drops overlapping or out-of-window slots', () => {
    const result = checkTodoPlan(
      JSON.stringify({
        focus: [
          {
            // Valid inside 08:00-09:30
            todoId: '11111111-1111-4111-8111-111111111111',
            reason: 'Khách cần trong sáng nay',
            proposedTime: '08:30',
            proposedDurationMinutes: 60,
          },
          {
            // Overlaps busy gap (09:00 + 60m extends past 09:30) -> slot stripped, focus kept
            todoId: '22222222-2222-4222-8222-222222222222',
            reason: 'Cần xem kỹ điều khoản',
            proposedTime: '09:00',
            proposedDurationMinutes: 60,
          },
          {
            // Completely inside busy lunch gap 12:00-13:00 -> slot stripped, focus kept
            todoId: '33333333-3333-4333-8333-333333333333',
            reason: 'Xử lý đầu giờ chiều',
            proposedTime: '12:00',
            proposedDurationMinutes: 30,
          },
        ],
        reschedules: [],
      }),
      { todos: TODOS, today: TODAY, freeWindows: WINDOWS },
    );

    expect(result.focus).toEqual([
      {
        todoId: '11111111-1111-4111-8111-111111111111',
        reason: 'Khách cần trong sáng nay',
        proposedTime: '08:30',
        proposedDurationMinutes: 60,
      },
      {
        todoId: '22222222-2222-4222-8222-222222222222',
        reason: 'Cần xem kỹ điều khoản',
      },
      {
        todoId: '33333333-3333-4333-8333-333333333333',
        reason: 'Xử lý đầu giờ chiều',
      },
    ]);
  });

  // #8965: a short link, a bare domain, an IP address or a word with a slash in a reason that the fixed list misses is a link the to-do does not write.
  it('blanks a focus or a reschedule whose reason writes a short link, a bare domain, an IP address or a word with a slash the to-do does not write, and keeps one it holds (#8965)', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const todos: TodoPlanInputItem[] = [{ ...TODOS[0]!, title: 'Gửi biểu mẫu rb.gy/x cho khách' }];
    const bad = ['Xem rb.gy/y', 'Xem shorturl.at/x', 'Xem GOO.GL', 'Xem abc.app', 'Xem goo。gl', 'Xem 1.2.3.4', 'Xem 360.cn', 'Xem docs/bao-gia'];
    for (const reason of bad) {
      const result = checkTodoPlan(JSON.stringify({ focus: [{ todoId: id, reason }], reschedules: [] }), { todos, today: TODAY });
      expect(result, reason).toEqual({ focus: [], reschedules: [], dropped: 1 });
    }
    const kept = checkTodoPlan(JSON.stringify({ focus: [{ todoId: id, reason: 'Xem rb.gy/x' }], reschedules: [] }), { todos, today: TODAY });
    expect(kept.focus).toEqual([{ todoId: id, reason: 'Xem rb.gy/x' }]);
  });

  it('drops proposed slot when freeWindows is empty or duration is outside 15..480', () => {
    const result = checkTodoPlan(
      JSON.stringify({
        focus: [
          {
            todoId: '11111111-1111-4111-8111-111111111111',
            reason: 'Không có cửa sổ rảnh',
            proposedTime: '08:00',
            proposedDurationMinutes: 30,
          },
          {
            todoId: '22222222-2222-4222-8222-222222222222',
            reason: 'Thời lượng quá ngắn',
            proposedTime: '14:00',
            proposedDurationMinutes: 10,
          },
        ],
        reschedules: [],
      }),
      { todos: TODOS, today: TODAY, freeWindows: [] },
    );

    expect(result.focus).toEqual([
      { todoId: '11111111-1111-4111-8111-111111111111', reason: 'Không có cửa sổ rảnh' },
      { todoId: '22222222-2222-4222-8222-222222222222', reason: 'Thời lượng quá ngắn' },
    ]);
  });

  it('forwards freeWindows into the model prompt and preserves valid slot through planTodosForToday', async () => {
    let seenPrompt: { system: string; user: string } | undefined;
    const ports = bindPorts(
      { orgId: 'org-1', memberUserId: 'user-1' },
      {
        model: {
          generate: async (_who, prompt) => {
            seenPrompt = prompt;
            return {
              text: JSON.stringify({
                focus: [
                  {
                    todoId: '22222222-2222-4222-8222-222222222222',
                    reason: 'Khớp khung giờ trống chiều',
                    proposedTime: '14:00',
                    proposedDurationMinutes: 30,
                  },
                ],
                reschedules: [],
              }),
              usage: { inputTokens: 100, outputTokens: 50 },
            };
          },
        },
        memory: noopMemory,
        knowledge: noKnowledge,
      },
    );

    const plan = await planTodosForToday({ todos: TODOS, today: TODAY, language: 'vi', freeWindows: WINDOWS }, ports);
    expect(seenPrompt?.user).toContain('"startTime":"08:00","endTime":"09:30"');
    expect(seenPrompt?.user).toContain('"startTime":"14:00","endTime":"16:00"');
    expect(buildTodoPlanSubjectJson(TODOS)).toContain('"durationMinutes":30');
    expect(plan.focus).toEqual([
      {
        todoId: '22222222-2222-4222-8222-222222222222',
        reason: 'Khớp khung giờ trống chiều',
        proposedTime: '14:00',
        proposedDurationMinutes: 30,
      },
    ]);
  });
});
