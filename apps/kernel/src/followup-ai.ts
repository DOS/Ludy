// SPDX-License-Identifier: AGPL-3.0-only
// The meetings coworker's wording of a follow-up email, on the API side (L3, #2590). meetings.followup.draft runs in the recorder's own transaction and gives the language
// and the sender's name; the model call then runs here, outside any transaction, through the AI budget meter (the request's AI scope names the org and the member, so the
// budgets and the kill switches stop it). The model is told none of the meeting (not the summary, a decision, an action item, a name or a date), and its text is refused when
// it holds a figure, a link or an address (packages/agent followup.ts).
//
// The wording is read, never written: nothing here stores a text or sends a mail, and it is not a command. The recorder reads it, edits it and sends it through
// meetings.followup.send, which checks every text the same way whatever its origin and rebuilds the facts from the published result. When the model is off, the AI budget is
// spent or a kill switch is on, the member's calls are too frequent, the call fails or its text is refused, the answer names the state (`ai`) with no words, and the dialog keeps
// the fixed words. A failure is named, never quoted: neither the org's name, the hint nor the model's answer is logged.
import { AiBudgetExhaustedError, type InboxReader } from '@ludy/agent';
import { FOLLOWUP_CLOSING_MAX, FOLLOWUP_LEAD_MAX, followupClean, followupWordsProblem, type FollowupDraft, type FollowupNoteStatus, type FollowupWording, type FollowupWordingAsk } from '@ludy/kernel-contract';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface FollowupAi {
  reader: Pick<InboxReader, 'followupWords'> | null;
  budget: DraftBudget;
}

export async function wordFollowup(ai: FollowupAi, orgId: string, userId: string, facts: { lang: 'vi' | 'en'; org: string }, hint: string | undefined): Promise<FollowupWording> {
  const answer = (state: FollowupWording['ai'], words: FollowupWording['words'] = null): FollowupWording => ({ ai: state, words });
  if (!ai.reader) return answer('off');
  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return answer('busy');
  try {
    const result = await ai.reader.followupWords({ language: facts.lang, orgName: facts.org, ...(hint ? { hint } : {}) });
    if (result.kind === 'none') {
      console.error(`[followup-ai] wording refused: ${result.code}`);
      return answer('failed');
    }
    // The send command's own checks, run here too: what the dialog shows is never a text the send would refuse.
    const lead = followupClean(result.words.lead, false);
    const closing = followupClean(result.words.closing, false);
    if (followupWordsProblem(lead, FOLLOWUP_LEAD_MAX) !== null || followupWordsProblem(closing, FOLLOWUP_CLOSING_MAX) !== null) {
      console.error('[followup-ai] wording refused: SEND_CHECK');
      return answer('failed');
    }
    return answer('used', { lead, closing });
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return answer('budget');
    console.error('[followup-ai] wording failed', error instanceof Error ? error.name : typeof error);
    return answer('failed');
  } finally {
    ticket.release();
  }
}

// The route's whole answer (#7444): who may ask and whether Vy may be used come first, then the draft's facts (the language and the sender), then the model. The recorder only, and a member
// whose vy.use was taken away, or for whom the deployment switch, a kill switch or the budget says no, is turned away before the draft is read and before any ticket is taken: the status is
// the one the personal-note follow-up reads (meetings.followup.note_status: recorder, deployment switch, vy.use, kill switches, budget), so the two paths of one dialog agree.
export async function followupWordingOf(
  deps: { runtime: Pick<Runtime, 'query'>; ai: FollowupAi },
  orgId: string,
  actor: UserActor,
  input: FollowupWordingAsk,
): Promise<FollowupWording> {
  const as = { actor, orgId };
  const status = await deps.runtime.query<FollowupNoteStatus>('meetings.followup.note_status', { meetingId: input.meetingId }, as);
  if (status.reason === 'not_recorder') throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy for the follow-up words');
  if (status.reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'Bạn chưa được phép làm việc với Vy');
  if (status.reason === 'off') return { ai: 'off', words: null };
  if (status.reason === 'paused' || status.reason === 'budget') return { ai: 'budget', words: null };
  const draft = await deps.runtime.query<FollowupDraft>(
    'meetings.followup.draft',
    {
      meetingId: input.meetingId,
      ...(input.stage ? { stage: input.stage } : {}),
      ...(input.versionLanguage ? { versionLanguage: input.versionLanguage } : {}),
    },
    as,
  );
  return wordFollowup(deps.ai, orgId, actor.userId, { lang: draft.lang, org: draft.org }, input.hint);
}
