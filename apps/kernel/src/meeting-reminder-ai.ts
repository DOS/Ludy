// SPDX-License-Identifier: AGPL-3.0-only
// The meetings coworker's wording of the reminder for an overdue action item, on the API side (#6055 step 2). "Soạn nhắc việc" builds the message in the browser from one item's title and due day and fixed
// words; this is the click that asks the coworker for the greeting and the closing instead of the fixed ones. The request holds the language and how late the work is as a coarse bucket (a few days, about a
// week, several weeks) and nothing else: no title, day, name, meeting or contact is read here or sent to the model. The model call runs outside any transaction, through the AI budget meter (the request's AI
// scope names the org and the member, so the budgets and the kill switches stop it), and its two lines are held to the checks of packages/agent (no figure, link, address, name, brace or line break).
//
// The wording is read, never written: nothing here stores a text or sends a message, and it is not a command. The person reads the whole message in the reply box, edits it and sends it from Hộp thư. When the
// model is off, the member's calls are too frequent, the AI budget is spent or a kill switch is on, the call fails or its text is refused, the answer names the state (`ai`) with no words and the screen keeps its
// fixed ones. A call that was never made gives the ticket back. A failure is named, never quoted.
import { AiBudgetExhaustedError, AiMeterMissingError, type InboxReader } from '@ludy/agent';
import { REMINDER_CLOSING_MAX, REMINDER_GREETING_MAX, type ReminderWordsAsk, type ReminderWording } from '@ludy/kernel-contract';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface MeetingReminderAi {
  reader: Pick<InboxReader, 'meetingReminderWords'> | null;
  budget: DraftBudget;
}

export async function wordMeetingReminder(ai: MeetingReminderAi, orgId: string, userId: string, ask: ReminderWordsAsk): Promise<ReminderWording> {
  const answer = (state: ReminderWording['ai'], words: ReminderWording['words'] = null): ReminderWording => ({ ai: state, words });
  if (!ai.reader) return answer('off');
  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return answer('busy');
  try {
    const result = await ai.reader.meetingReminderWords({ language: ask.language, late: ask.late });
    if (result.kind === 'none') {
      console.error(`[meeting-reminder-ai] wording refused: ${result.code}`);
      return answer('failed');
    }
    // The route's own bound, the contract's: what the screen shows is never a line the contract would refuse.
    const { greeting, closing } = result.words;
    if (Array.from(greeting).length > REMINDER_GREETING_MAX || Array.from(closing).length > REMINDER_CLOSING_MAX) {
      console.error('[meeting-reminder-ai] wording refused: BOUND');
      return answer('failed');
    }
    return answer('used', { greeting, closing });
  } catch (error: unknown) {
    if (error instanceof AiMeterMissingError) {
      // No meter scope for this member: no call was made, so the ticket goes back, and the screen is told what it is told when there is no model.
      ticket.refund?.();
      return answer('off');
    }
    if (error instanceof AiBudgetExhaustedError) {
      // The meter refused before any call: the member's slot of the rate limit and the org's are given back.
      ticket.refund?.();
      return answer('budget');
    }
    console.error('[meeting-reminder-ai] wording failed', error instanceof Error ? error.name : typeof error);
    return answer('failed');
  } finally {
    ticket.release();
  }
}

// The route's whole answer (#7502): who may ask and whether Vy may be used come first, then the model. A viewer or an agent is refused by the access; a member whose vy.use was taken away is refused with
// VY_NOT_ALLOWED; the deployment's switch off answers `off`, and a kill switch or a spent budget answers `budget`; all before any ticket is taken, so the same budget answers once the member has Vy back.
// The status is the one every other Vy box of Meetings reads (`vyReason`), and the follow-up wording route does the same (followupWordingOf).
export async function meetingReminderWordsOf(
  deps: { runtime: Pick<Runtime, 'query'>; ai: MeetingReminderAi },
  orgId: string,
  actor: UserActor,
  ask: ReminderWordsAsk,
): Promise<ReminderWording> {
  const access = await deps.runtime.query<{ ok: true; reason: 'off' | 'forbidden' | 'paused' | 'budget' | null }>('meetings.reminder.words_access', {}, { actor, orgId });
  if (access.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
  if (access.reason === 'off') return { ai: 'off', words: null };
  if (access.reason === 'paused' || access.reason === 'budget') return { ai: 'budget', words: null };
  return wordMeetingReminder(deps.ai, orgId, actor.userId, ask);
}
