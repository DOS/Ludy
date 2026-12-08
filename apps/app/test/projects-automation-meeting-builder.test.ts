// SPDX-License-Identifier: AGPL-3.0-only
// The rule builder rows for a rule that starts from a meeting (#7090 step 2b): which actions it offers, how the rows change when the
// trigger changes, the create_task row round trip, and the vi/en copy of the new controls.
import {
  PROJECT_AUTOMATION_MEETING_TRIGGER_ACTION_TYPES,
  PROJECT_AUTOMATION_MEETING_TRIGGER_EVENTS,
  PROJECT_AUTOMATION_RULE_TASK_TITLE_MAX,
  projectAutomationMeetingRuleProblem,
} from '@ludy/kernel-contract';
import { describe, expect, it } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  MEETING_ACTION_TYPE_OPTIONS,
  actionRowPatchForType,
  actionRowsForTrigger,
  actionToDraftRow,
  createDefaultActionDraftRow,
  createDefaultActionDraftRowFor,
  draftRowToAction,
  taskAssigneeOptions,
  type ActionDraftRow,
} from '../src/lib/project-automation-templates.ts';

const row = (id: string, patch: Partial<ActionDraftRow>): ActionDraftRow => ({ ...createDefaultActionDraftRow(id), ...patch });

describe('meeting rule action options', () => {
  it('offers only actions the contract allows for a meeting rule, and never the wake the worker skips', () => {
    for (const type of MEETING_ACTION_TYPE_OPTIONS) {
      expect(PROJECT_AUTOMATION_MEETING_TRIGGER_ACTION_TYPES).toContain(type);
    }
    expect(MEETING_ACTION_TYPE_OPTIONS).not.toContain('wake_mcp_agent');
    for (const trigger of PROJECT_AUTOMATION_MEETING_TRIGGER_EVENTS) {
      expect(projectAutomationMeetingRuleProblem(trigger, [], MEETING_ACTION_TYPE_OPTIONS.map((type) => ({ type })))).toBeNull();
    }
  });
});

describe('create_task row', () => {
  it('builds the action from a title, trimmed, leaving an empty column and assignee out', () => {
    const built = draftRowToAction(row('a', { type: 'create_task', taskTitle: '  Send the minutes  ', priority: 'none', columnId: '', userId: '' }));
    expect(built).toEqual({ type: 'create_task', title: 'Send the minutes', priority: 'none' });
  });

  it('keeps a chosen column and assignee', () => {
    const column = '50000000-0000-4000-8000-000000000001';
    const user = '70000000-0000-4000-8000-000000000001';
    const built = draftRowToAction(row('a', { type: 'create_task', taskTitle: 'Follow up', priority: 'high', columnId: column, userId: user }));
    expect(built).toEqual({ type: 'create_task', title: 'Follow up', priority: 'high', columnId: column, assignUserId: user });
  });

  it('refuses a blank title', () => {
    expect(draftRowToAction(row('a', { type: 'create_task', taskTitle: '   ' }))).toBeNull();
  });

  it('round-trips through the draft row', () => {
    const action = { type: 'create_task' as const, title: 'Follow up', priority: 'low' as const };
    expect(draftRowToAction(actionToDraftRow(action, 'a'))).toEqual(action);
  });

  it('the title cap in the builder matches the contract', () => {
    expect(PROJECT_AUTOMATION_RULE_TASK_TITLE_MAX).toBe(200);
  });
});

describe('rows when the trigger changes', () => {
  const makeDefault = () => createDefaultActionDraftRowFor('meeting.minutes_published', 'new');

  it('starts a meeting rule with a task and no preset priority', () => {
    const first = createDefaultActionDraftRowFor('meeting.action_item_overdue', 'a');
    expect(first.type).toBe('create_task');
    expect(first.priority).toBe('none');
    expect(createDefaultActionDraftRowFor('task.created', 'a').type).toBe('set_priority');
  });

  it('a meeting trigger keeps its own actions, in order, and drops the rest', () => {
    const rows = [
      row('1', { type: 'set_priority' }),
      row('2', { type: 'notify_member' }),
      row('3', { type: 'wake_mcp_agent' }),
      row('4', { type: 'create_task', taskTitle: 'x' }),
    ];
    expect(actionRowsForTrigger('meeting.minutes_published', rows, makeDefault).map((r) => r.id)).toEqual(['2', '4']);
  });

  it('a meeting trigger with nothing it can run gets a default task row, never an empty list', () => {
    const next = actionRowsForTrigger('meeting.minutes_published', [row('1', { type: 'set_status' })], makeDefault);
    expect(next).toHaveLength(1);
    expect(next[0]?.type).toBe('create_task');
  });

  it('a task trigger drops create_task and keeps the others', () => {
    const rows = [row('1', { type: 'create_task', taskTitle: 'x' }), row('2', { type: 'notify_member' })];
    expect(actionRowsForTrigger('task.created', rows, () => createDefaultActionDraftRow('new')).map((r) => r.id)).toEqual(['2']);
  });

  it('a task trigger left with only create_task gets the usual default row', () => {
    const next = actionRowsForTrigger('task.created', [row('1', { type: 'create_task', taskTitle: 'x' })], () => createDefaultActionDraftRow('new'));
    expect(next.map((r) => r.id)).toEqual(['new']);
    expect(next[0]?.type).toBe('set_priority');
  });
});

describe('the assignee of a create_task row (#7090, found by the e2e)', () => {
  const MEMBER = '70000000-0000-4000-8000-000000000001';
  const defaults = { userId: MEMBER };

  it('a create_task row never starts with the default member', () => {
    expect(createDefaultActionDraftRowFor('meeting.minutes_published', 'a', defaults).userId).toBe('');
    // The action built from it carries no assignee at all.
    expect(draftRowToAction({ ...createDefaultActionDraftRowFor('meeting.minutes_published', 'a', defaults), taskTitle: 'x' })).toEqual({ type: 'create_task', title: 'x', priority: 'none' });
  });

  it('switching a row to create_task drops the member another type had defaulted to', () => {
    const start = row('a', { type: 'set_priority', userId: MEMBER });
    const patched = { ...start, ...actionRowPatchForType(start, 'create_task', defaults), taskTitle: 'x' };
    expect(patched.userId).toBe('');
    expect(patched.priority).toBe('none');
    expect(draftRowToAction(patched)).toEqual({ type: 'create_task', title: 'x', priority: 'none' });
  });

  it('switching away from create_task gives a type that needs a member the default one, and keeps a chosen one', () => {
    expect(actionRowPatchForType(row('a', { type: 'create_task', userId: '' }), 'assign_member', defaults)).toEqual({ type: 'assign_member', userId: MEMBER });
    expect(actionRowPatchForType(row('a', { type: 'create_task', userId: 'someone' }), 'notify_member', defaults)).toEqual({ type: 'notify_member', userId: 'someone' });
  });

  it('a loaded rule keeps the assignee it was saved with', () => {
    const action = { type: 'create_task' as const, title: 'x', priority: 'low' as const, assignUserId: MEMBER };
    expect(actionToDraftRow(action, 'a', defaults).userId).toBe(MEMBER);
    expect(draftRowToAction(actionToDraftRow(action, 'a'))).toEqual(action);
  });

  it('a rule saved without a priority loads with none, not the row default', () => {
    expect(actionToDraftRow({ type: 'create_task', title: 'x' }, 'a').priority).toBe('none');
    expect(draftRowToAction(actionToDraftRow({ type: 'create_task', title: 'x' }, 'a'))).toEqual({ type: 'create_task', title: 'x', priority: 'none' });
  });

  it('the assignee options list every member, and disable one known to hold no position', () => {
    const options = taskAssigneeOptions([
      { userId: 'u1', displayName: 'Lan', hasPosition: true },
      { userId: 'u2', displayName: null, email: 'nam@example.com', hasPosition: false },
      { userId: 'u3', displayName: 'Hằng' },
    ]);
    expect(options).toEqual([
      { userId: 'u1', label: 'Lan', disabled: false },
      { userId: 'u2', label: 'nam@example.com', disabled: true },
      { userId: 'u3', label: 'Hằng', disabled: false },
    ]);
  });
});

describe('copy for the meeting builder', () => {
  const keys = [
    'automations.form.meetingNoConditions',
    'automations.form.actionTaskTitleLabel',
    'automations.form.actionTaskTitlePlaceholder',
    'automations.form.actionTaskColumnDefault',
    'automations.form.actionTaskAssigneeNone',
    'automations.form.actionTaskAssigneeNoPosition',
    'automations.dryRun.meetingNotice',
    'automations.actions.create_task',
    'automations.triggers.meeting_minutes_published',
    'automations.triggers.meeting_action_item_overdue',
  ];
  const pick = (messages: unknown, path: string): unknown =>
    path.split('.').reduce<unknown>((node, part) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined), (messages as Record<string, unknown>)['projects']);

  it.each(['vi', 'en'] as const)('has every key in %s as non-empty text', (locale) => {
    const messages = catalog(locale);
    for (const key of keys) {
      const value = pick(messages, key);
      expect(typeof value, `${locale}: ${key}`).toBe('string');
      expect((value as string).length, `${locale}: ${key}`).toBeGreaterThan(0);
    }
  });
});
