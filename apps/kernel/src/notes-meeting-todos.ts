// SPDX-License-Identifier: AGPL-3.0-only
// Reads a meeting's published action items (or the recorder's reviewed draft items) through the audited
// sensitive-query path and creates owner-only personal to-dos linked to the meeting (#6750, ADR-0067).
import {
  DEFAULT_TIME_ZONE,
  type MeetingResults,
  type TodoFromMeetingActionItemsInput,
  type TodoFromMeetingActionItemsResult,
} from '@ludy/kernel-contract';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';

const MEETINGS_OFF = () => new DomainError('NOTES_MEETING_UNAVAILABLE', 400, 'Tính năng Biên bản cuộc họp đang tắt');

async function queryMeetingOrUnavailable<T>(
  runtime: Runtime,
  name: string,
  input: Record<string, unknown>,
  as: { actor: UserActor; orgId: string },
): Promise<T> {
  try {
    return await runtime.query<T>(name, input, as);
  } catch (error: unknown) {
    if (error instanceof DomainError && error.code === 'MODULE_OFF') {
      throw MEETINGS_OFF();
    }
    throw error;
  }
}

export async function saveMeetingActionItemsAsTodos(
  runtime: Runtime,
  orgId: string,
  actor: UserActor,
  input: TodoFromMeetingActionItemsInput,
): Promise<TodoFromMeetingActionItemsResult> {
  const as = { actor, orgId };
  // Fail before issuing any sensitive read when Notes is disabled for the org or Meetings is absent/disabled.
  await runtime.query('notes.todo.list', { view: 'open', limit: 1 }, as);
  if (!runtime.installed('meetings')) {
    throw MEETINGS_OFF();
  }

  await queryMeetingOrUnavailable(runtime, 'meetings.meeting.get', { meetingId: input.meetingId }, as);
  const results = await queryMeetingOrUnavailable<MeetingResults>(runtime, 'meetings.result.get', { meetingId: input.meetingId }, as);

  const byId = new Map(results.items.map((item) => [item.id.toLowerCase(), item]));
  const itemsToSave: Array<{ actionItemId: string; title: string; dueOn: string | null; tainted: boolean }> = [];
  const seen = new Set<string>();
  for (const rawId of input.itemIds) {
    const key = rawId.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const item = byId.get(key);
    if (!item) {
      throw new DomainError('ACTION_ITEM_NOT_FOUND', 404, 'Không tìm thấy việc cần làm trong cuộc họp này');
    }
    // An accepted item already has its team task (#7522): a personal to-do beside it is a second copy of the same work, as the batch path refuses (#8859).
    if (item.status === 'accepted') {
      throw new DomainError('ACTION_ITEM_ACCEPTED', 409, 'A task was already made from this action item');
    }
    if (item.status === 'dismissed') {
      throw new DomainError('ACTION_ITEM_DISMISSED', 409, 'This action item has already been dismissed');
    }
    if (item.stage === 'draft' && (!results.isRecorder || item.tainted)) {
      throw new DomainError('DRAFT_NOT_REVIEWED', 409, 'Hãy rà soát bản nháp của Vy trước khi lưu thành việc cá nhân');
    }
    const title = item.title.trim();
    if (title === '') continue;
    itemsToSave.push({
      actionItemId: item.id,
      title,
      dueOn: item.whenDate,
      tainted: Boolean(item.fromAi || item.tainted),
    });
  }

  if (itemsToSave.length === 0) {
    throw new DomainError('ACTION_ITEM_NOT_FOUND', 404, 'Không tìm thấy việc cần làm hợp lệ trong cuộc họp này');
  }

  return runtime.execute<TodoFromMeetingActionItemsResult>(
    'notes.todo.from_meeting_action_item',
    {
      meetingId: input.meetingId,
      items: itemsToSave,
      timeZone: input.timeZone ?? DEFAULT_TIME_ZONE,
    },
    as,
  );
}
