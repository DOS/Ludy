// SPDX-License-Identifier: AGPL-3.0-only
// Unified Calendar Slice 3 (#13333, Refs #13237): API-side orchestration for Vy's metered
// scheduling proposals ('vy.calendar_schedule'). Gathers deterministic open slots, caller conflicts,
// and optional upcoming meeting prep facts via short read-only Runtime queries, then calls the
// OpenAI-compatible model OUTSIDE any DB transaction through the AI budget meter and DraftBudget.
// Always returns tainted proposals requiring explicit human approval; degrades cleanly to ai: 'off'
// when AI is disabled or unconfigured. Never writes to tenant tables and never logs facts or prose.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type VyCalendarScheduleConflictFact,
  type VyCalendarScheduleFacts,
  type VyCalendarScheduleMeetingFact,
} from '@ludy/agent';
import {
  CALENDAR_TEAMMATE_OVERLAY_MAX,
  DEFAULT_TIME_ZONE,
  zCalendarVyScheduleResult,
  type AgendaPrep,
  type CalendarFindOpenSlotsResult,
  type CalendarVyAiState,
  type CalendarVyScheduleInput,
  type CalendarVyScheduleResult,
} from '@ludy/kernel-contract';
import type { CalendarVyScheduleGate } from '@ludy/kernel';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { MeetingBriefSource } from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter } from './ai-meter.ts';
import { readUnifiedCalendarRange } from './calendar-layers.ts';

class CalendarVyScheduleStoppedError extends Error {
  constructor() {
    super('AI kill switch or permission guard stopped calendar schedule proposals');
    this.name = 'CalendarVyScheduleStoppedError';
  }
}

export interface CalendarVyScheduleAi {
  readonly reader: Pick<InboxReader, 'vyCalendarSchedule'> | null;
  readonly budget: DraftBudget;
}

export interface ProposeCalendarScheduleOptions {
  readonly meter?: AiMeter | null | undefined;
  readonly now?: Date | undefined;
}

export function calendarVyScheduleAi(
  reader: CalendarVyScheduleAi['reader'],
  budget: DraftBudget,
): CalendarVyScheduleAi {
  return { reader, budget };
}

function emptyResult(ai: CalendarVyAiState): CalendarVyScheduleResult {
  return {
    ai,
    proposedByAi: false,
    tainted: true,
    slotProposals: [],
    rescheduleProposals: [],
    preMeetingBriefs: [],
  };
}

function isOptionalUnavailable(error: unknown): boolean {
  return (
    error instanceof DomainError &&
    (error.code === 'FORBIDDEN' ||
      error.code === 'NOT_FOUND' ||
      error.code === 'MODULE_NOT_INSTALLED' ||
      error.code === 'QUERY_NOT_FOUND' ||
      error.code === 'APP_DISABLED' ||
      error.code === 'NOT_ENTITLED' ||
      error.code === 'BOOKING_NO_DEAL' ||
      error.code === 'BOOKING_NOT_UPCOMING')
  );
}

export async function proposeCalendarSchedule(
  ai: CalendarVyScheduleAi,
  runtime: Pick<Runtime, 'query'>,
  input: CalendarVyScheduleInput,
  ctx: { actor: Actor; orgId: string },
  options: ProposeCalendarScheduleOptions = {},
): Promise<CalendarVyScheduleResult> {
  // Off: no model is configured, so zero DB work and zero AI tokens are spent.
  if (!ai.reader) return emptyResult('off');
  if (ctx.actor.type !== 'user') return emptyResult('off');

  // Pre-check viewer/vy.use, kill switches, and budget BEFORE taking a DraftBudget ticket or reading facts.
  const gate = await runtime.query<CalendarVyScheduleGate>('kernel.calendar.vy_schedule_gate', {}, ctx);
  if (!gate.aiAllowed || gate.aiStopped) return emptyResult('off');
  if (gate.aiBudgetSpent) return emptyResult('budget');

  const ticket = ai.budget.take(ctx.orgId, ctx.actor.userId);
  if (!ticket.allowed) return emptyResult('busy');

  try {
    const now = options.now ?? new Date();
    const timeZone = input.timeZone ?? DEFAULT_TIME_ZONE;
    const durationMin = input.durationMin ?? 30;
    const locale = input.locale ?? 'vi';

    const [openSlots, unified] = await Promise.all([
      runtime.query<CalendarFindOpenSlotsResult>(
        'kernel.calendar.find_open_slots',
        {
          ...(input.teammateUserIds && input.teammateUserIds.length > 0
            ? { userIds: input.teammateUserIds }
            : {}),
          from: input.from,
          to: input.to,
          durationMin,
          timeZone,
          limit: 12,
          ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
        },
        ctx,
      ),
      readUnifiedCalendarRange(
        runtime,
        {
          from: input.from,
          to: input.to,
          timeZone,
          layers: ['my_calendar', 'meetings', 'crm_bookings'],
          ...(input.teammateUserIds && input.teammateUserIds.length > 0
            ? { teammateUserIds: input.teammateUserIds }
            : {}),
          ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
        },
        ctx,
      ),
    ]);

    const nowMs = now.getTime();
    // Compute deterministic alternate slots for up to 2 upcoming/ongoing editable conflicts whose
    // original duration fits find_open_slots (15..480 min) so Vy never reschedules past events or alters duration.
    const editableConflicts = openSlots.conflicts
      .filter((c) => {
        if (!c.editable) return false;
        const startMs = Date.parse(c.startsAt);
        const endMs = Date.parse(c.endsAt);
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= nowMs) return false;
        const durMin = Math.round((endMs - startMs) / 60_000);
        return durMin >= 15 && durMin <= 480;
      })
      .slice(0, 2);
    const conflictFacts: VyCalendarScheduleConflictFact[] = [];
    const itemsById = new Map(unified.items.map((item) => [item.id, item]));
    for (const conflict of editableConflicts) {
      const durMin = Math.round((Date.parse(conflict.endsAt) - Date.parse(conflict.startsAt)) / 60_000);
      const eventItem = itemsById.get(`ev:${conflict.eventId}`);
      const activeAttendeeIds = [
        ...new Set(
          (eventItem?.attendees ?? [])
            .filter((a) => a.rsvpStatus !== 'declined')
            .map((a) => a.userId),
        ),
      ];
      // Fail closed if the event has more active internal attendees than find_open_slots can verify in one query.
      if (activeAttendeeIds.length > CALENDAR_TEAMMATE_OVERLAY_MAX) continue;
      let altRes: CalendarFindOpenSlotsResult;
      try {
        altRes = await runtime.query<CalendarFindOpenSlotsResult>(
          'kernel.calendar.find_open_slots',
          {
            ...(activeAttendeeIds.length > 0 ? { userIds: activeAttendeeIds } : {}),
            from: input.from,
            to: input.to,
            durationMin: durMin,
            timeZone,
            limit: 5,
            excludeEventId: conflict.eventId,
            ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
          },
          ctx,
        );
      } catch (err: unknown) {
        if (err instanceof DomainError && err.code === 'CALENDAR_TEAMMATE_NOT_MEMBER') continue;
        throw err;
      }
      const alternateSlots = altRes.slots
        .filter((s) => s.start !== conflict.startsAt || s.end !== conflict.endsAt)
        .slice(0, 5)
        .map((s) => ({ start: s.start, end: s.end }));
      if (alternateSlots.length > 0) {
        conflictFacts.push({
          eventId: conflict.eventId,
          title: conflict.title,
          startsAt: conflict.startsAt,
          endsAt: conflict.endsAt,
          editable: conflict.editable,
          conflictsWithTitle: conflict.conflictsWithTitle,
          conflictsWithStartsAt: conflict.conflictsWithStartsAt,
          conflictsWithEndsAt: conflict.conflictsWithEndsAt,
          alternateSlots,
        });
      }
    }

    // Collect up to 3 upcoming timed meetings within the next 48 hours for pre-meeting briefs.
    const horizonMs = nowMs + 48 * 3_600_000;
    const isMeetingSource = (src: string): boolean => src === 'external_agenda' || src === 'meeting';
    const upcomingCandidates = unified.items
      .filter(
        (item) =>
          !item.allDay &&
          item.rsvpStatus !== 'declined' &&
          (isMeetingSource(item.source) || item.source === 'crm_booking' || item.source === 'calendar_event') &&
          Date.parse(item.endsAt) > nowMs &&
          Date.parse(item.startsAt) <= horizonMs,
      )
      .sort((a, b) => a.startsAt.localeCompare(b.startsAt))
      .slice(0, 3);

    // Optional prep enrichment via existing meetings.agenda.prep and crm.booking.meeting_brief_source.
    const agendaPrepById = new Map<string, string[]>();
    if (upcomingCandidates.some((c) => isMeetingSource(c.source)) && unified.layerMeta.meetings.available) {
      try {
        const prep = await runtime.query<AgendaPrep>('meetings.agenda.prep', {}, ctx);
        if (prep.enabled) {
          for (const item of prep.items) {
            const notes: string[] = [];
            if (item.previousMeetingTitle) notes.push(`Previous: ${item.previousMeetingTitle}`);
            for (const d of item.decisions.slice(0, 2)) notes.push(`Decision: ${d}`);
            for (const a of item.openActions.slice(0, 2)) notes.push(`Open action: ${a.title}`);
            agendaPrepById.set(`ag:${item.agendaId}`, notes.slice(0, 4));
          }
        }
      } catch (err: unknown) {
        if (!isOptionalUnavailable(err)) throw err;
      }
    }

    const upcomingMeetings: VyCalendarScheduleMeetingFact[] = [];
    for (const item of upcomingCandidates) {
      const notes: string[] = [...(agendaPrepById.get(item.id) ?? [])];
      if (item.source === 'crm_booking' && item.id.startsWith('bk:') && unified.layerMeta.crm_bookings.available) {
        const bookingId = item.id.slice(3);
        try {
          const briefSrc = await runtime.query<MeetingBriefSource>(
            'crm.booking.meeting_brief_source',
            { bookingId },
            ctx,
          );
          notes.push(`Deal: ${briefSrc.deal.title} (${briefSrc.deal.stage})`);
          if (briefSrc.deal.contactName) notes.push(`Customer: ${briefSrc.deal.contactName}`);
          for (const ns of briefSrc.nextSteps.slice(0, 2)) {
            notes.push(`Next step: ${ns.reason} (${ns.sinceOn})`);
          }
        } catch (err: unknown) {
          if (!isOptionalUnavailable(err)) throw err;
        }
      }
      upcomingMeetings.push({
        id: item.id,
        title: item.title,
        startsAt: item.startsAt,
        endsAt: item.endsAt,
        source: isMeetingSource(item.source)
          ? 'meeting_agenda'
          : item.source === 'crm_booking'
            ? 'crm_booking'
            : 'calendar_event',
        href: item.href,
        contextNotes: notes.slice(0, 4),
      });
    }

    const facts: VyCalendarScheduleFacts = {
      locale,
      timeZone,
      durationMin,
      teammates: (unified.teammates ?? []).map((tm) => ({
        userId: tm.userId,
        displayName: tm.displayName,
      })),
      candidateSlots: openSlots.slots.slice(0, 12),
      conflicts: conflictFacts,
      upcomingMeetings,
    };

    const runReader = () => ai.reader!.vyCalendarSchedule(facts);
    const result = options.meter
      ? await withAiScope(
          {
            orgId: ctx.orgId,
            meter: guardAiMeter(options.meter, {
              isStopped: async () => {
                const liveGate = await runtime.query<CalendarVyScheduleGate>('kernel.calendar.vy_schedule_gate', {}, ctx);
                return !liveGate.aiAllowed || liveGate.aiStopped;
              },
              stoppedError: () => new CalendarVyScheduleStoppedError(),
              checkStoppedAfterAdmit: true,
              onAdmitRejected: () => ticket.refund?.(),
            }),
          },
          runReader,
        )
      : await runReader();

    // Re-check kill switch / vy.use right after the model finishes so a mid-flight revoke/stop discards proposals.
    const postGate = await runtime.query<CalendarVyScheduleGate>('kernel.calendar.vy_schedule_gate', {}, ctx);
    if (!postGate.aiAllowed || postGate.aiStopped) {
      return emptyResult('off');
    }

    if (result.kind === 'none') {
      if (result.code === 'EMPTY') ticket.refund?.();
      return emptyResult(result.code === 'EMPTY' ? 'used' : 'failed');
    }

    return zCalendarVyScheduleResult.parse({
      ai: 'used',
      proposedByAi: true,
      tainted: true,
      slotProposals: result.proposals.slotProposals,
      rescheduleProposals: result.proposals.rescheduleProposals,
      preMeetingBriefs: result.proposals.preMeetingBriefs,
    });
  } catch (error: unknown) {
    if (error instanceof AiMeterMissingError) throw error;
    if (error instanceof CalendarVyScheduleStoppedError) {
      ticket.refund?.();
      return emptyResult('off');
    }
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return emptyResult('budget');
    }
    if (error instanceof DomainError) throw error;
    ticket.refund?.();
    console.error(
      '[calendar-vy-schedule-ai] proposal failed',
      error instanceof Error ? error.name : typeof error,
    );
    return emptyResult('failed');
  } finally {
    ticket.release();
  }
}
