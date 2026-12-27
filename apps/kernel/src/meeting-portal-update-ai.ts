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
  MEETING_PORTAL_UPDATE_DECISIONS_MAX,
  MEETING_PORTAL_UPDATE_ESTIMATE,
  MEETING_PORTAL_UPDATE_ITEMS_MAX,
  heldInSentSequence,
  type MeetingPortalUpdateDraftWithVyResult,
  type MeetingPortalUpdateSource,
} from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';
import { isPositivePrice } from './price.ts';

export interface MeetingPortalUpdateAi {
  reader: Partial<Pick<InboxReader, 'meetingPortalUpdateDraft'>> | null;
  budget: Pick<DraftBudget, 'take'>;
  price?: { inputPerMTok: string; outputPerMTok: string } | undefined;
}

export function meetingPortalUpdateAi(
  reader: MeetingPortalUpdateAi['reader'],
  budget: Pick<DraftBudget, 'take'>,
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

const PORTAL_GUARD_ROUNDS_MAX = 6;

/**
 * Guards the exact strings `meetingPortalUpdateDraftPrompt` would place in `<summary>`, `<decisions>`, and `<items>`
 * against contact details formed alone or across neighbours (including after `stripStealthControls` deletes invisible or control characters; #9110).
 * Runs a bounded dual-pass convergence loop over both full item lines (with `target_date`) and bare sanitized item titles (without `target_date`),
 * failing closed if still unsettled after `PORTAL_GUARD_ROUNDS_MAX` rounds, and drops blank or invisible-only entries so counts and target dates stay aligned.
 */
export function guardPortalDraftFacts(facts: MeetingPortalUpdateDraftFacts): MeetingPortalUpdateDraftFacts {
  let summary = facts.summary;
  let decisions = facts.decisions.slice(0, MEETING_PORTAL_UPDATE_DECISIONS_MAX);
  let items = facts.items.slice(0, MEETING_PORTAL_UPDATE_ITEMS_MAX);

  for (let round = 0; round < PORTAL_GUARD_ROUNDS_MAX; round += 1) {
    const sent = meetingPortalUpdateSentTexts({ summary, decisions, items });
    const heldFull = heldInSentSequence([sent.summary, ...sent.decisions, ...sent.items]);
    const heldTitles = heldInSentSequence([sent.summary, ...sent.decisions, ...sent.itemTitles]);
    const isHeld = (index: number): boolean => heldFull[index] === true || heldTitles[index] === true;

    const nextSummary = sent.summary.trim() === '' || isHeld(0) ? '' : summary;
    const decisionsOffset = 1;
    const itemsOffset = 1 + sent.decisions.length;
    const nextDecisions = decisions.filter(
      (_, index) => (sent.decisions[index]?.trim() ?? '') !== '' && !isHeld(decisionsOffset + index),
    );
    const nextItems = items.filter(
      (_, index) => (sent.items[index]?.trim() ?? '') !== '' && !isHeld(itemsOffset + index),
    );

    const changed =
      nextSummary !== summary || nextDecisions.length !== decisions.length || nextItems.length !== items.length;
    summary = nextSummary;
    decisions = nextDecisions;
    items = nextItems;
    if (!changed) {
      return { ...facts, summary, decisions, items };
    }
    if (summary === '' && decisions.length === 0 && items.length === 0) {
      return { ...facts, summary: '', decisions: [], items: [] };
    }
  }

  return { ...facts, summary: '', decisions: [], items: [] };
}

/** True when nothing remains to send to the model after prompt sanitization and the sent-sequence guard (#9110). */
export function portalDraftHasNothingToSend(
  facts: Pick<MeetingPortalUpdateDraftFacts, 'summary' | 'decisions' | 'items'>,
): boolean {
  const sent = meetingPortalUpdateSentTexts(facts);
  return (
    sent.summary.trim() === '' &&
    sent.decisions.every((d) => d.trim() === '') &&
    sent.items.every((i) => i.trim() === '')
  );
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
  const rawFacts: MeetingPortalUpdateDraftFacts = {
    language: options?.language ?? minutes.language,
    projectName: target.projectName,
    portalLabel: target.portalLabel,
    meetingTitle: minutes.title,
    meetingDate: minutes.date,
    summary: minutes.summary,
    decisions: minutes.decisions,
    items: minutes.items.map((i) => ({ title: i.title, whenDate: i.whenDate })),
  };
  const facts = guardPortalDraftFacts(rawFacts);
  if (portalDraftHasNothingToSend(facts)) {
    return empty('empty');
  }

  // The ticket is the per-user and per-org rate of drafts, not the spend: every call is metered by the AI meter and stopped by the budget whatever happens to the ticket. It is given back when the call
  // fails, is refused by the checks or comes back empty, so a person who got no draft can ask again at once (the db test pins it, #6674). The one-in-flight rule and ai_budget_exhausted bound the spend of
  // a loop of refused drafts; a rate that counted them would punish the person for what the model wrote (#7197, left on purpose).
  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return empty('busy');

  try {
    const out = await ai.reader.meetingPortalUpdateDraft(facts);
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
