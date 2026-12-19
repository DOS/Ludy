// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Vy's client-safe portal status update draft from linked published project meetings (#6674, Round 4 #932).
// Consumes caller-scoped `meetings.portal_update.source`, calls metered InboxReader outside DB transactions,
// unconditionally refunds the DraftBudget ticket on any throw/abort/refusal/empty output, and never writes or publishes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  aiCost,
  meetingPortalUpdateSentTexts,
  type InboxReader,
  type MeetingPortalUpdateDraftFacts,
} from '@ludy/agent';
import {
  MEETING_PORTAL_UPDATE_ESTIMATE,
  heldInSentSequence,
  type MeetingPortalUpdateDraftWithVyResult,
  type MeetingPortalUpdateSource,
} from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';
import { isPositivePrice } from './price.ts';

export interface MeetingPortalUpdateAi {
  reader: Partial<Pick<InboxReader, 'meetingPortalUpdateDraft'>> | null;
  budget: DraftBudget;
  price?: { inputPerMTok: string; outputPerMTok: string } | undefined;
}

/**
 * The facts the model may be given: what the draft prompt will send (`meetingPortalUpdateSentTexts`, the prompt's own cleaning and cuts) is judged as one sequence, summary then decisions then items, and a text that
 * holds a contact detail alone or with its neighbours is left out (#9110). A held summary is blank, a held decision or item is not in the lists; what the prompt would not read (past its caps) is dropped. Pure.
 */
export function guardPortalDraftFacts(facts: MeetingPortalUpdateDraftFacts): MeetingPortalUpdateDraftFacts {
  const sent = meetingPortalUpdateSentTexts(facts);
  const held = heldInSentSequence([sent.summary, ...sent.decisions, ...sent.items]);
  const decisions = facts.decisions.slice(0, sent.decisions.length).filter((_d, index) => held[1 + index] !== true);
  const items = facts.items.slice(0, sent.items.length).filter((_item, index) => held[1 + sent.decisions.length + index] !== true);
  return { ...facts, summary: held[0] === true ? '' : facts.summary, decisions, items };
}

/**
 * Whether the prompt would carry no minutes at all: the sent texts (the prompt's own cleaning, which deletes a control or format character) of the summary, the decisions and the items are all empty. A decision made
 * only of invisible characters is empty, so no call is made for it. Pure.
 */
export function portalDraftHasNothingToSend(facts: MeetingPortalUpdateDraftFacts): boolean {
  const sent = meetingPortalUpdateSentTexts(facts);
  return sent.summary === '' && sent.decisions.every((d) => d === '') && sent.items.every((i) => i === '');
}

export function meetingPortalUpdateAi(
  reader: MeetingPortalUpdateAi['reader'],
  budget: DraftBudget,
  price?: { inputPerMTok: string; outputPerMTok: string },
): MeetingPortalUpdateAi {
  return { reader, budget, ...(price ? { price } : {}) };
}

export function meetingPortalUpdateEstimate(
  price?: { inputPerMTok: string; outputPerMTok: string },
): NonNullable<MeetingPortalUpdateSource['ai']['estimate']> {
  const priced = price !== undefined && (isPositivePrice(price.inputPerMTok) || isPositivePrice(price.outputPerMTok));
  return {
    ...MEETING_PORTAL_UPDATE_ESTIMATE,
    cost: priced ? aiCost([MEETING_PORTAL_UPDATE_ESTIMATE], price) : null,
  };
}

export function enrichMeetingPortalUpdateSource(
  ai: MeetingPortalUpdateAi,
  source: MeetingPortalUpdateSource,
): MeetingPortalUpdateSource {
  if (!ai.reader?.meetingPortalUpdateDraft) {
    return { ...source, ai: { enabled: false, reason: 'off', estimate: null } };
  }
  if (!source.ai.enabled) {
    return { ...source, ai: { ...source.ai, estimate: null } };
  }
  return {
    ...source,
    ai: {
      enabled: true,
      reason: null,
      estimate: meetingPortalUpdateEstimate(ai.price),
    },
  };
}

function resolvePortalTarget(
  source: MeetingPortalUpdateSource,
  portalLinkId?: string,
): { projectName: string; portalLabel: string } | null {
  if (portalLinkId) {
    for (const project of source.projects) {
      const link = project.links.find((l) => l.portalLinkId === portalLinkId);
      if (link) return { projectName: project.projectName, portalLabel: link.label };
    }
    return null;
  }
  const firstProject = source.projects[0];
  const firstLink = firstProject?.links[0];
  if (!firstProject || !firstLink) return null;
  return { projectName: firstProject.projectName, portalLabel: firstLink.label };
}

export async function draftMeetingPortalUpdateWithVy(
  ai: MeetingPortalUpdateAi,
  orgId: string,
  userId: string,
  source: MeetingPortalUpdateSource,
  options?: { portalLinkId?: string; language?: 'vi' | 'en' },
): Promise<MeetingPortalUpdateDraftWithVyResult> {
  const empty = (state: MeetingPortalUpdateDraftWithVyResult['ai']): MeetingPortalUpdateDraftWithVyResult => ({
    ai: state,
    title: null,
    bodyMd: null,
    tainted: true,
  });

  if (!ai.reader?.meetingPortalUpdateDraft) return empty('off');
  if (source.ai.reason === 'paused') return empty('paused');
  if (source.ai.reason === 'budget') return empty('budget');
  if (!source.hasPublishedMinutes || !source.minutes) return empty('empty');

  const target = resolvePortalTarget(source, options?.portalLinkId);
  if (!target) return empty('empty');

  const minutes = source.minutes;
  if (
    minutes.summary.trim() === '' &&
    minutes.decisions.every((d) => d.trim() === '') &&
    minutes.items.length === 0
  ) {
    return empty('empty');
  }

  const given = guardPortalDraftFacts({
    language: options?.language ?? minutes.language,
    projectName: target.projectName,
    portalLabel: target.portalLabel,
    meetingTitle: minutes.title,
    meetingDate: minutes.date,
    summary: minutes.summary,
    decisions: minutes.decisions,
    items: minutes.items.map((i) => ({ title: i.title, whenDate: i.whenDate })),
  });
  // What the model may be given is judged before anything is spent: nothing left, nothing asked.
  if (portalDraftHasNothingToSend(given)) return empty('empty');

  // The ticket is the per-user and per-org rate of drafts, not the spend: every call is metered by the AI meter and stopped by the budget whatever happens to the ticket. It is given back when the call
  // fails, is refused by the checks or comes back empty, so a person who got no draft can ask again at once (the db test pins it, #6674). The one-in-flight rule and ai_budget_exhausted bound the spend of
  // a loop of refused drafts; a rate that counted them would punish the person for what the model wrote (#7197, left on purpose).
  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return empty('busy');

  try {
    const out = await ai.reader.meetingPortalUpdateDraft(given);
    if (!out || out.kind === 'none') {
      ticket.refund?.();
      console.error(`[meeting-portal-update-ai] draft refused: ${out?.code ?? 'EMPTY'}`);
      return empty(out?.code === 'EMPTY' ? 'empty' : 'refused');
    }
    if (out.title.trim() === '' || out.bodyMd.trim() === '') {
      ticket.refund?.();
      return empty('empty');
    }
    return {
      ai: 'used',
      title: out.title,
      bodyMd: out.bodyMd,
      tainted: true,
    };
  } catch (error: unknown) {
    ticket.refund?.();
    if (error instanceof AiBudgetExhaustedError) return empty('budget');
    if (error instanceof AiMeterMissingError) return empty('off');
    console.error('[meeting-portal-update-ai] draft failed', error instanceof Error ? error.name : typeof error);
    return empty('failed');
  } finally {
    ticket.release();
  }
}
