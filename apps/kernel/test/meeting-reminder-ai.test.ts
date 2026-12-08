// SPDX-License-Identifier: AGPL-3.0-only
// The meetings coworker's wording of the overdue-item reminder on the API side (#6055 step 2) with a stand-in for the reader: the model is asked once with the language and a coarse bucket of lateness and
// nothing else, every state of `ai` but `used` is an answer with no words (the screen keeps its fixed ones), a call that was never made gives the ticket back, and the contract's bounds are the agent's.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiBudgetExhaustedError, AiMeterMissingError, MEETING_REMINDER_CLOSING_MAX, MEETING_REMINDER_GREETING_MAX, type MeetingReminderWordsRequest, type MeetingReminderWordsResult } from '@ludy/agent';
import { REMINDER_CLOSING_MAX, REMINDER_GREETING_MAX, zReminderWording } from '@ludy/kernel-contract';
import { DraftBudget } from '../src/ai-draft-limit.ts';
import { meetingReminderWordsOf, wordMeetingReminder, type MeetingReminderAi } from '../src/meeting-reminder-ai.ts';

const ORG = 'org-1';
const USER = 'user-1';
const ASK = { late: 'week' as const, language: 'vi' as const };
const WORDS = { greeting: 'Chào anh/chị, em nhắn nhắc nhẹ về công việc ạ.', closing: 'Anh/chị cho bên em biết khi nào xong nhé.' };

function setup(answer: ((request: MeetingReminderWordsRequest) => Promise<MeetingReminderWordsResult>) | null, budget = new DraftBudget()) {
  const asked: MeetingReminderWordsRequest[] = [];
  const ai: MeetingReminderAi = {
    reader: answer
      ? {
          meetingReminderWords: async (request) => {
            asked.push(request);
            return answer(request);
          },
        }
      : null,
    budget,
  };
  return { ai, asked };
}

afterEach(() => vi.restoreAllMocks());

describe('wordMeetingReminder', () => {
  it('asks the model once with the language and the bucket and nothing else, and answers its words', async () => {
    const { ai, asked } = setup(async () => ({ kind: 'words', words: WORDS }));
    const wording = await wordMeetingReminder(ai, ORG, USER, ASK);
    expect(wording).toEqual({ ai: 'used', words: WORDS });
    expect(zReminderWording.safeParse(wording).success).toBe(true);
    expect(asked).toEqual([{ language: 'vi', late: 'week' }]);
  });

  it('says off, with no words and no call, when the deployment has no model, and takes no ticket', async () => {
    const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const { ai, asked } = setup(null, budget);
    expect(await wordMeetingReminder(ai, ORG, USER, ASK)).toEqual({ ai: 'off', words: null });
    expect(asked).toEqual([]);
    // The one slot of the minute is still there for a deployment with a model.
    const on = setup(async () => ({ kind: 'words', words: WORDS }), budget);
    expect((await wordMeetingReminder(on.ai, ORG, USER, ASK)).ai).toBe('used');
  });

  it('says busy when the member asks too often', async () => {
    const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const first = setup(async () => ({ kind: 'words', words: WORDS }), budget);
    expect((await wordMeetingReminder(first.ai, ORG, USER, ASK)).ai).toBe('used');
    expect(await wordMeetingReminder(first.ai, ORG, USER, ASK)).toEqual({ ai: 'busy', words: null });
    expect(first.asked).toHaveLength(1);
  });

  it('says budget when a budget or a kill switch stops the call, and gives the ticket back because no call was made', async () => {
    const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const spent = setup(async () => {
      throw new AiBudgetExhaustedError('module', null);
    }, budget);
    expect(await wordMeetingReminder(spent.ai, ORG, USER, ASK)).toEqual({ ai: 'budget', words: null });
    // The refund: the one slot of the minute is free again.
    const next = setup(async () => ({ kind: 'words', words: WORDS }), budget);
    expect((await wordMeetingReminder(next.ai, ORG, USER, ASK)).ai).toBe('used');
  });

  it('says off and gives the ticket back when the member has no meter scope, because no call was made', async () => {
    const budget = new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 1 });
    const none = setup(async () => {
      throw new AiMeterMissingError('meetings.reminder_words');
    }, budget);
    expect(await wordMeetingReminder(none.ai, ORG, USER, ASK)).toEqual({ ai: 'off', words: null });
    const next = setup(async () => ({ kind: 'words', words: WORDS }), budget);
    expect((await wordMeetingReminder(next.ai, ORG, USER, ASK)).ai).toBe('used');
  });

  it('says failed, with no words, when the call fails or its text is refused, and logs only a name', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const refused = setup(async () => ({ kind: 'none', code: 'FIGURES' }));
    expect(await wordMeetingReminder(refused.ai, ORG, USER, ASK)).toEqual({ ai: 'failed', words: null });
    const broken = setup(async () => {
      throw new Error('provider said: the secret answer');
    });
    expect(await wordMeetingReminder(broken.ai, ORG, USER, ASK)).toEqual({ ai: 'failed', words: null });
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).toContain('FIGURES');
    expect(logged).not.toContain('secret answer');
  });

  it('holds the words to the contract bounds, which are the agent ones, whatever the reader gave', async () => {
    expect([REMINDER_GREETING_MAX, REMINDER_CLOSING_MAX]).toEqual([MEETING_REMINDER_GREETING_MAX, MEETING_REMINDER_CLOSING_MAX]);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const long = setup(async () => ({ kind: 'words', words: { greeting: 'x'.repeat(REMINDER_GREETING_MAX + 1), closing: 'ok' } }));
    expect(await wordMeetingReminder(long.ai, ORG, USER, ASK)).toEqual({ ai: 'failed', words: null });
  });
});

// The route's status gate (#7502) with a stand-in for the query: each reason the access reports is answered before any ticket is taken and before the model is asked.
describe('meetingReminderWordsOf', () => {
  const actor = { type: 'user' as const, userId: USER, aal: 'aal1' as const };
  const runtimeWith = (reason: 'off' | 'forbidden' | 'paused' | 'budget' | null) => ({ query: async () => ({ ok: true, reason }) }) as never;

  it('answers each reason of the status before a ticket is taken or the model is asked', async () => {
    const { ai, asked } = setup(async () => ({ kind: 'words', words: WORDS }), new DraftBudget({ perUserPerMinute: 1, perOrgPerMinute: 100 }));
    await expect(meetingReminderWordsOf({ runtime: runtimeWith('forbidden'), ai }, ORG, actor, ASK)).rejects.toMatchObject({ code: 'VY_NOT_ALLOWED' });
    expect(await meetingReminderWordsOf({ runtime: runtimeWith('off'), ai }, ORG, actor, ASK)).toEqual({ ai: 'off', words: null });
    expect(await meetingReminderWordsOf({ runtime: runtimeWith('paused'), ai }, ORG, actor, ASK)).toEqual({ ai: 'budget', words: null });
    expect(await meetingReminderWordsOf({ runtime: runtimeWith('budget'), ai }, ORG, actor, ASK)).toEqual({ ai: 'budget', words: null });
    expect(asked).toEqual([]);
    // None of those took the member's one ticket a minute: the first served ask is not busy.
    expect((await meetingReminderWordsOf({ runtime: runtimeWith(null), ai }, ORG, actor, ASK)).ai).toBe('used');
    expect(asked).toHaveLength(1);
  });
});
