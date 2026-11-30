// SPDX-License-Identifier: AGPL-3.0-only
// Mobile contact lookup RPC loaders, read-only Vy draft summary request, and typed quick note submission executors (issue #5637, parent #4887).

import { isMfaRequired, isStepUpRequired, type LudyClient } from '@ludy/client';
import type { Locale } from '../approvals/format.ts';
import type { ConversationDetail, OrgRole } from '../conversations/model.ts';
import {
  buildContactSearchInput,
  CONTACT_OPEN_DEALS_LIMIT,
  filterOpenDeals,
  isAuthBlockingError,
  isContactForbiddenOrMissing,
  isLikelyNetworkError,
  isModuleUnavailableError,
  isRateLimitedError,
  readErrorCodeAndStatus,
  validateQuickNoteInput,
  type ContactConversationRef,
  type ContactDeal,
  type ContactNoteSummary,
  type ContactPage,
  type ContactRecord,
  type LinkedMeetingItem,
  type MeetingBriefStatus,
  type NoteVyStatus,
  type PipelineStage,
  type QuickNoteTargetMode,
  type VyDraftSummaryContent,
  type VySummaryRequestSource,
} from './model.ts';

export interface ContactsActionDeps {
  client: LudyClient;
  isOffline?: boolean;
  onKernelError?: (error: unknown) => void;
}

export type ContactActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason:
        | 'offline'
        | 'viewer'
        | 'ai-off'
        | 'ai-paused'
        | 'ai-budget'
        | 'ai-forbidden'
        | 'rate-limited'
        | 'module-disabled'
        | 'not-found'
        | 'empty'
        | 'invalid-char'
        | 'title-too-long'
        | 'body-too-long'
        | 'kernel-step-up'
        | 'auth'
        | 'refused';
      max?: number;
      retryAfterSeconds?: number | null;
      code?: string | null;
      message?: string;
    };

function mapContactError<T>(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): ContactActionOutcome<T> {
  if (isStepUpRequired(error) || isMfaRequired(error)) {
    onKernelError?.(error);
    return { ok: false, reason: 'kernel-step-up' };
  }
  if (isAuthBlockingError(error)) {
    onKernelError?.(error);
    return { ok: false, reason: 'auth' };
  }
  if (isModuleUnavailableError(error)) {
    const { code, message } = readErrorCodeAndStatus(error);
    return { ok: false, reason: 'module-disabled', code, message };
  }
  const { code, message } = readErrorCodeAndStatus(error);
  if (code === 'AI_OFF' || code === 'BRIEF_OFF') return { ok: false, reason: 'ai-off', code, message };
  if (code === 'AI_PAUSED' || code === 'AI_STOPPED') return { ok: false, reason: 'ai-paused', code, message };
  if (code === 'AI_BUDGET_EXHAUSTED') return { ok: false, reason: 'ai-budget', code, message };
  if (code === 'VY_NOT_ALLOWED') return { ok: false, reason: 'ai-forbidden', code, message };
  const rate = isRateLimitedError(error);
  if (rate.rateLimited || code === 'AI_BUSY' || code === 'BRIEF_BUSY') {
    return {
      ok: false,
      reason: 'rate-limited',
      retryAfterSeconds: rate.retryAfterSeconds,
      code: code ?? 'RATE_LIMITED',
      message,
    };
  }
  if (isContactForbiddenOrMissing(error)) {
    return { ok: false, reason: 'not-found', code, message };
  }
  if (isLikelyNetworkError(error)) {
    return { ok: false, reason: 'offline' };
  }
  return { ok: false, reason: 'refused', code, message };
}

export async function searchContacts(
  deps: ContactsActionDeps,
  input: { query: string; cursor?: string; limit?: number },
): Promise<ContactActionOutcome<ContactPage>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  try {
    const payload = buildContactSearchInput(input.query, {
      ...(input.cursor ? { cursor: input.cursor } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
    const value = await deps.client.crm.contacts.list(payload);
    return { ok: true, value };
  } catch (error) {
    return mapContactError(error, deps.onKernelError);
  }
}

export interface ContactLookupDetail {
  contact: ContactRecord;
  openDeals: ContactDeal[];
  openDealsHasMore: boolean;
  stages: PipelineStage[];
  conversations: ContactConversationRef[];
  latestConversationDetail: ConversationDetail | null;
  latestConversationRestricted: boolean;
  notesModuleAvailable: boolean;
  recentNotes: ContactNoteSummary[];
  noteVyStatus: NoteVyStatus | null;
  latestMeeting: LinkedMeetingItem | null;
  meetingBriefStatus: MeetingBriefStatus | null;
  partialFailureCount: number;
}

function noteSummaryOrderKey(note: ContactNoteSummary): string {
  return note.updatedAt || note.createdAt || '';
}

function mergePanelNotes(pinned: readonly ContactNoteSummary[], latest: readonly ContactNoteSummary[]): ContactNoteSummary[] {
  const seen = new Set<string>();
  const merged: ContactNoteSummary[] = [];
  for (const item of [...pinned, ...latest]) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    merged.push(item);
  }
  merged.sort((a, b) => noteSummaryOrderKey(b).localeCompare(noteSummaryOrderKey(a)));
  return merged;
}

/**
 * Loads a contact's detail view strictly through existing read RPCs:
 * `crm.contacts.get`, `crm.deals.list(status=open)`, `crm.pipeline.stages`, `crm.contacts.conversations`,
 * `conversations.get` (for the newest thread), `notes.panel`, and (only when AI is on and caller is not a viewer)
 * `notes.vyStatus` + `meetings.links.byTarget` + `meetings.brief.status`.
 */
export async function loadContactLookupDetail(
  deps: ContactsActionDeps,
  input: { partyId: string; role: OrgRole; aiEnabled: boolean },
): Promise<ContactActionOutcome<ContactLookupDetail>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };

  let contact: ContactRecord;
  try {
    contact = await deps.client.crm.contacts.get({ partyId: input.partyId });
  } catch (error) {
    return mapContactError(error, deps.onKernelError);
  }

  const canUseNotes = input.role !== 'viewer' && typeof deps.client.notes?.panel === 'function';
  const canCheckAi = input.aiEnabled && input.role !== 'viewer';
  const canCheckMeetings =
    canCheckAi &&
    typeof deps.client.meetings?.links?.byTarget === 'function' &&
    typeof deps.client.meetings?.brief?.status === 'function';

  const [dealsRes, stagesRes, convsRes, notesPanelRes, noteVyRes, meetingsRes, meetingBriefStatusRes] =
    await Promise.allSettled([
      deps.client.crm.deals.list({
        partyId: input.partyId,
        status: 'open',
        limit: CONTACT_OPEN_DEALS_LIMIT,
      }),
      deps.client.crm.pipeline.stages({}),
      deps.client.crm.contacts.conversations({ partyId: input.partyId }),
      canUseNotes
        ? deps.client.notes.panel({ targetType: 'kernel.party', targetId: input.partyId })
        : Promise.resolve(null),
      canCheckAi && typeof deps.client.notes?.vyStatus === 'function'
        ? deps.client.notes.vyStatus({})
        : Promise.resolve(null),
      canCheckMeetings
        ? deps.client.meetings.links.byTarget({ kind: 'party', targetId: input.partyId })
        : Promise.resolve(null),
      canCheckMeetings ? deps.client.meetings.brief.status({}) : Promise.resolve(null),
    ]);

  const settledList = [
    dealsRes,
    stagesRes,
    convsRes,
    notesPanelRes,
    noteVyRes,
    meetingsRes,
    meetingBriefStatusRes,
  ];
  for (const res of settledList) {
    if (res.status === 'rejected' && (isAuthBlockingError(res.reason) || isStepUpRequired(res.reason))) {
      return mapContactError(res.reason, deps.onKernelError);
    }
  }

  let partialFailureCount = 0;

  let openDeals: ContactDeal[] = [];
  let openDealsHasMore = false;
  if (dealsRes.status === 'fulfilled') {
    openDeals = filterOpenDeals(dealsRes.value.items);
    openDealsHasMore = dealsRes.value.next !== null;
  } else {
    partialFailureCount += 1;
  }

  const stages: PipelineStage[] = stagesRes.status === 'fulfilled' ? stagesRes.value : [];

  let conversations: ContactConversationRef[] = [];
  if (convsRes.status === 'fulfilled') {
    conversations = convsRes.value;
  } else {
    partialFailureCount += 1;
  }

  let latestConversationDetail: ConversationDetail | null = null;
  let latestConversationRestricted = false;
  const newestConv = conversations[0];
  if (newestConv && typeof deps.client.conversations?.get === 'function') {
    try {
      latestConversationDetail = await deps.client.conversations.get({ conversationId: newestConv.id });
    } catch (error) {
      if (isAuthBlockingError(error) || isStepUpRequired(error)) {
        return mapContactError(error, deps.onKernelError);
      }
      if (isContactForbiddenOrMissing(error)) {
        latestConversationRestricted = true;
      } else {
        partialFailureCount += 1;
      }
    }
  }

  let notesModuleAvailable = false;
  let recentNotes: ContactNoteSummary[] = [];
  if (canUseNotes) {
    if (notesPanelRes.status === 'fulfilled' && notesPanelRes.value) {
      notesModuleAvailable = true;
      recentNotes = mergePanelNotes(notesPanelRes.value.pinned, notesPanelRes.value.latest);
    } else if (notesPanelRes.status === 'rejected') {
      if (!isModuleUnavailableError(notesPanelRes.reason) && !isContactForbiddenOrMissing(notesPanelRes.reason)) {
        partialFailureCount += 1;
      }
    }
  }

  const noteVyStatus: NoteVyStatus | null =
    noteVyRes.status === 'fulfilled' && noteVyRes.value ? noteVyRes.value : null;

  let latestMeeting: LinkedMeetingItem | null = null;
  if (meetingsRes.status === 'fulfilled' && Array.isArray(meetingsRes.value) && meetingsRes.value.length > 0) {
    latestMeeting = meetingsRes.value[0] ?? null;
  }

  const meetingBriefStatus: MeetingBriefStatus | null =
    meetingBriefStatusRes.status === 'fulfilled' && meetingBriefStatusRes.value
      ? meetingBriefStatusRes.value
      : null;

  return {
    ok: true,
    value: {
      contact,
      openDeals,
      openDealsHasMore,
      stages,
      conversations,
      latestConversationDetail,
      latestConversationRestricted,
      notesModuleAvailable,
      recentNotes,
      noteVyStatus,
      latestMeeting,
      meetingBriefStatus,
      partialFailureCount,
    },
  };
}

/**
 * Requests an ephemeral, strictly read-only Vy draft summary of recent interactions via `meetings.brief.write`
 * or `notes.summarize`. Never creates public links, mutates tenant records, or sends outbound messages;
 * fails closed when AI is off, offline, or caller is a viewer.
 */
function mapVyErrorCodeOutcome(errorCode: string | null | undefined): ContactActionOutcome<VyDraftSummaryContent> {
  if (errorCode === 'AI_OFF' || errorCode === 'BRIEF_OFF') {
    return { ok: false, reason: 'ai-off', code: errorCode };
  }
  if (errorCode === 'AI_PAUSED' || errorCode === 'AI_STOPPED') {
    return { ok: false, reason: 'ai-paused', code: errorCode };
  }
  if (errorCode === 'AI_BUDGET_EXHAUSTED') {
    return { ok: false, reason: 'ai-budget', code: errorCode };
  }
  if (errorCode === 'VY_NOT_ALLOWED') {
    return { ok: false, reason: 'ai-forbidden', code: errorCode };
  }
  if (errorCode === 'AI_BUSY' || errorCode === 'BRIEF_BUSY') {
    return { ok: false, reason: 'rate-limited', code: errorCode };
  }
  return { ok: false, reason: 'empty', code: errorCode ?? null };
}

export async function requestContactVySummary(
  deps: ContactsActionDeps,
  input: {
    source: VySummaryRequestSource;
    role: OrgRole;
    aiEnabled: boolean;
    locale: Locale;
  },
): Promise<ContactActionOutcome<VyDraftSummaryContent>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };
  if (!input.aiEnabled) return { ok: false, reason: 'ai-off' };

  try {
    if (input.source.kind === 'meeting-brief') {
      const answer = await deps.client.meetings.brief.write({
        meetingId: input.source.meetingId,
        agendaId: null,
      });
      if (answer.state !== 'written' || answer.sentences.length === 0) {
        return mapVyErrorCodeOutcome(answer.errorCode);
      }
      const lines = answer.sentences.map((s) => s.text.trim()).filter((line) => line.length > 0);
      if (lines.length === 0) return { ok: false, reason: 'empty' };
      return {
        ok: true,
        value: {
          sourceKind: 'meeting-brief',
          sourceLabel: input.source.label,
          summary: lines[0] ?? '',
          bullets: lines.slice(1),
          tainted: true,
        },
      };
    }

    const result = await deps.client.notes.summarize({
      noteId: input.source.noteId,
      language: input.locale,
    });
    if (result.state !== 'ready' || !result.summary.trim()) {
      return mapVyErrorCodeOutcome(result.errorCode);
    }
    return {
      ok: true,
      value: {
        sourceKind: 'note-summary',
        sourceLabel: input.source.label,
        summary: result.summary.trim(),
        bullets: result.bullets.map((b) => b.trim()).filter((b) => b.length > 0),
        tainted: true,
      },
    };
  } catch (error) {
    return mapContactError(error, deps.onKernelError);
  }
}

export interface SubmitQuickNoteInput {
  partyId: string;
  contactName: string;
  title?: string;
  body: string;
  visibility: 'org' | 'private';
  role: OrgRole;
  locale: Locale;
  targetMode: QuickNoteTargetMode;
  conversationId?: string | null;
}

export interface SubmitQuickNoteValue {
  targetMode: QuickNoteTargetMode;
  noteId: string;
  revision?: number;
}

/**
 * Saves a typed quick note strictly through existing server command write paths:
 * primary `notes.create` (linked to `kernel.party`), or `conversations.note` when Notes is unavailable
 * and a linked conversation exists.
 */
export async function submitContactQuickNote(
  deps: ContactsActionDeps,
  input: SubmitQuickNoteInput,
): Promise<ContactActionOutcome<SubmitQuickNoteValue>> {
  if (deps.isOffline) return { ok: false, reason: 'offline' };
  if (input.role === 'viewer') return { ok: false, reason: 'viewer' };

  const validated = validateQuickNoteInput({
    title: input.title,
    body: input.body,
    contactName: input.contactName,
    locale: input.locale,
    targetMode: input.targetMode,
  });
  if (!validated.ok) {
    return { ok: false, reason: validated.reason, max: validated.max };
  }

  try {
    if (input.targetMode === 'conversation') {
      if (!input.conversationId) {
        return { ok: false, reason: 'not-found' };
      }
      const created = await deps.client.conversations.note({
        conversationId: input.conversationId,
        body: validated.body,
      });
      return {
        ok: true,
        value: {
          targetMode: 'conversation',
          noteId: created.noteId,
        },
      };
    }

    const created = await deps.client.notes.create({
      title: validated.title,
      body: validated.body,
      visibility: input.visibility,
      link: { targetType: 'kernel.party', targetId: input.partyId },
    });
    return {
      ok: true,
      value: {
        targetMode: 'notes',
        noteId: created.noteId,
        revision: created.revision,
      },
    };
  } catch (error) {
    return mapContactError(error, deps.onKernelError);
  }
}
