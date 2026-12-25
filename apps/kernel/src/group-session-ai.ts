// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrators for Wave H2 (#12628) Group Sessions AI coworkers:
// - Dy zero-fact waitlist seat-opening offer wording (`crm.group_session_waitlist_offer`).
// - Uy workshop / group class invite & promo copy draft (`social.workshop_promo_draft`).
// Every model call runs strictly outside any DB transaction through DraftBudget + AI budget meter,
// respects global/org/module kill switches and conversation_setting.auto_draft, and degrades cleanly
// to 100% deterministic VI/EN fallbacks when AI is off, busy, over budget, refused, or fails.
import {
  AiBudgetExhaustedError,
  buildFallbackGroupSessionWaitlistOffer,
  buildFallbackWorkshopPromoDraft,
  composeGroupSessionWaitlistOffer,
  type GroupSessionWaitlistOfferFacts,
  type GroupSessionWaitlistLocale,
  type InboxReader,
  type WorkshopPromoAiDraftCheckResult,
  type WorkshopPromoAiDraftInput,
} from '@ludy/agent';
import type {
  GroupSessionAiState,
  GroupSessionPromoDraftInput,
  GroupSessionPromoDraftResult,
  GroupSessionWaitlistOfferDraftInput,
  GroupSessionWaitlistOfferDraftResult,
} from '@ludy/kernel-contract';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import type { GroupSessionPromoDraftSource, GroupSessionWaitlistOfferDraftSource } from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface GroupSessionAi {
  groupSessionWaitlistOfferWords?: InboxReader['groupSessionWaitlistOfferWords'] | null;
  draftWorkshopPromo?: ((input: WorkshopPromoAiDraftInput) => Promise<WorkshopPromoAiDraftCheckResult>) | null;
  budget: DraftBudget;
}

export function groupSessionAi(
  ports: {
    groupSessionWaitlistOfferWords?: InboxReader['groupSessionWaitlistOfferWords'] | null;
    draftWorkshopPromo?: ((input: WorkshopPromoAiDraftInput) => Promise<WorkshopPromoAiDraftCheckResult>) | null;
  },
  budget: DraftBudget,
): GroupSessionAi {
  return { ...ports, budget };
}

function formatSessionStartsAtLabel(isoAt: string, locale: GroupSessionWaitlistLocale): string {
  const date = new Date(isoAt);
  if (Number.isNaN(date.getTime())) return isoAt;
  return new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'vi-VN', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

export async function draftGroupSessionWaitlistOffer(
  runtime: Runtime,
  ai: GroupSessionAi,
  orgId: string,
  actor: UserActor,
  input: GroupSessionWaitlistOfferDraftInput,
): Promise<GroupSessionWaitlistOfferDraftResult> {
  const source = await runtime.query<GroupSessionWaitlistOfferDraftSource>(
    'crm.group_session.waitlist_offer_draft_source',
    { registrationId: input.registrationId, ...(input.locale ? { locale: input.locale } : {}) },
    { actor, orgId },
  );
  const locale: GroupSessionWaitlistLocale = source.locale;
  const facts: GroupSessionWaitlistOfferFacts = {
    locale,
    sessionTitle: source.sessionTitle,
    startsAtLabel: formatSessionStartsAtLabel(source.startsAt, locale),
    locationLabel: source.locationLabel,
    remainingSeats: source.remainingSeats,
    maxAttendees: source.maxAttendees,
    orgName: source.orgName,
  };
  const fallback = (state: GroupSessionAiState): GroupSessionWaitlistOfferDraftResult => {
    const composed = buildFallbackGroupSessionWaitlistOffer(facts);
    return {
      registrationId: source.registrationId,
      sessionId: source.sessionId,
      ai: state,
      tainted: false,
      subject: composed.subject,
      body: composed.body,
      remainingSeats: source.remainingSeats,
      maxAttendees: source.maxAttendees,
    };
  };

  const ask = ai.groupSessionWaitlistOfferWords;
  if (source.aiBlocked || !ask) return fallback('off');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');
  try {
    const res = await ask({ locale }, [source.orgName, source.sessionTitle, source.locationLabel ?? '', source.visitorName ?? '']);
    if (res.kind === 'none') {
      console.error(`[group-session-ai] waitlist offer wording refused: ${res.code}`);
      return fallback('refused');
    }
    const composed = composeGroupSessionWaitlistOffer(facts, res.words);
    return {
      registrationId: source.registrationId,
      sessionId: source.sessionId,
      ai: 'used',
      tainted: true,
      subject: composed.subject,
      body: composed.body,
      remainingSeats: source.remainingSeats,
      maxAttendees: source.maxAttendees,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    if (error instanceof Error && error.name === 'AiMeterMissingError') throw error;
    console.error('[group-session-ai] waitlist offer wording failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}

export async function draftGroupSessionPromo(
  runtime: Runtime,
  ai: GroupSessionAi,
  orgId: string,
  actor: UserActor,
  input: GroupSessionPromoDraftInput,
): Promise<GroupSessionPromoDraftResult> {
  const source = await runtime.query<GroupSessionPromoDraftSource>(
    'crm.group_session.promo_draft_source',
    {
      sessionId: input.sessionId,
      channel: input.channel,
      ...(input.language ? { language: input.language } : {}),
      ...(input.audienceNote ? { audienceNote: input.audienceNote } : {}),
    },
    { actor, orgId },
  );
  const bookingPath = `/-/b/${source.orgSlug}/${source.eventTypeSlug}`;
  const draftInput: WorkshopPromoAiDraftInput = {
    language: source.locale,
    channel: input.channel,
    sessionTitle: source.sessionTitle,
    sessionDescription: source.sessionDescription,
    startsAtLabel: formatSessionStartsAtLabel(source.startsAt, source.locale),
    remainingSeats: source.remainingSeats,
    maxAttendees: source.maxAttendees,
    orgName: source.orgName,
    ...(input.audienceNote ? { audienceNote: input.audienceNote } : {}),
  };
  const fallback = (state: GroupSessionAiState): GroupSessionPromoDraftResult => {
    const built = buildFallbackWorkshopPromoDraft(draftInput);
    return {
      sessionId: source.sessionId,
      channel: input.channel,
      ai: state,
      tainted: false,
      headline: built.headline,
      body: built.body,
      ctaLabel: built.ctaLabel,
      bookingPath,
    };
  };

  if (source.aiBlocked || !ai.draftWorkshopPromo) return fallback('off');
  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) return fallback('busy');
  try {
    const res = await ai.draftWorkshopPromo(draftInput);
    if (res.kind !== 'ok') {
      console.error(`[group-session-ai] workshop promo draft refused: ${res.code}`);
      return fallback('refused');
    }
    return {
      sessionId: source.sessionId,
      channel: input.channel,
      ai: 'used',
      tainted: true,
      headline: res.draft.headline,
      body: res.draft.body,
      ctaLabel: res.draft.ctaLabel,
      bookingPath,
    };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) return fallback('budget');
    if (error instanceof Error && error.name === 'AiMeterMissingError') throw error;
    console.error('[group-session-ai] workshop promo draft failed', error instanceof Error ? error.name : typeof error);
    return fallback('failed');
  } finally {
    ticket.release();
  }
}
