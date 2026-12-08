// SPDX-License-Identifier: AGPL-3.0-only
// The input of projects.automation.dispatch for a meeting event (#7090): the overdue event names its action item by id and no other event may, and a meeting event still has no task, cycle or triage item.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { zProjectAutomationDispatchInput } from '../src/projects-automations.ts';

const id = () => randomUUID();
const meetingEvent = (triggerEvent: string, over: Record<string, unknown> = {}) => ({
  projectId: id(),
  meetingId: id(),
  ruleIds: [id()],
  triggerEventId: id(),
  triggerEvent,
  ...over,
});

describe('the dispatch input of a meeting event', () => {
  it('needs actionItemId for the overdue event, and refuses it for every other trigger', () => {
    expect(zProjectAutomationDispatchInput.safeParse(meetingEvent('meeting.action_item_overdue', { actionItemId: id() })).success).toBe(true);
    expect(zProjectAutomationDispatchInput.safeParse(meetingEvent('meeting.action_item_overdue')).success).toBe(false);
    expect(zProjectAutomationDispatchInput.safeParse(meetingEvent('meeting.minutes_published')).success).toBe(true);
    expect(zProjectAutomationDispatchInput.safeParse(meetingEvent('meeting.minutes_published', { actionItemId: id() })).success).toBe(false);
    expect(zProjectAutomationDispatchInput.safeParse({ projectId: id(), triggerEventId: id(), triggerEvent: 'task.created', actionItemId: id() }).success).toBe(false);
    expect(zProjectAutomationDispatchInput.safeParse({ projectId: id(), triggerEventId: id(), triggerEvent: 'task.created' }).success).toBe(true);
  });

  it('keeps the rest of the meeting rules: the meeting, the project and the rules by id, and no task, cycle or triage item', () => {
    const full = { actionItemId: id() };
    for (const missing of ['projectId', 'meetingId', 'ruleIds']) {
      const input: Record<string, unknown> = { ...meetingEvent('meeting.action_item_overdue', full) };
      delete input[missing];
      expect(zProjectAutomationDispatchInput.safeParse(input).success, missing).toBe(false);
    }
    for (const extra of [{ taskId: id() }, { cycleId: id() }, { triageItemId: id() }]) {
      expect(zProjectAutomationDispatchInput.safeParse(meetingEvent('meeting.action_item_overdue', { ...full, ...extra })).success).toBe(false);
    }
    expect(zProjectAutomationDispatchInput.safeParse(meetingEvent('meeting.action_item_overdue', { ...full, actionItemId: 'not an id' })).success).toBe(false);
  });
});
