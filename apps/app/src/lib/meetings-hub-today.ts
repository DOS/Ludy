// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers of the Meetings home "Today" panel (Epic #13354, Slice 3): which entries of the member's Unified
// Calendar are meetings still to attend today, in what order, and where their Join button leads.
// Works on data the member already reads; no model call, no write.
import {
  DEFAULT_TIME_ZONE,
  joinServiceFromUrl,
  safeCalendarJoinUrl,
  zonedInstant,
  type CalendarGridItem,
  type CalendarLayerId,
  type MeetingPlatform,
} from '@ludy/kernel-contract';
import { getAgendaTimeStatus, vietnamDayForMs, type AgendaTimeStatus } from './meeting-prep-copy.ts';

export const HUB_TODAY_MAX = 5;
/**
 * `my_calendar` carries the events made in Ludy, customer bookings the member hosts included; `meetings` the member's
 * Google or Outlook events. The `crm_bookings` layer is left out on purpose: it shows an owner or admin the bookings of
 * the whole org, and this panel lists only the meetings the member is expected at.
 */
export const HUB_TODAY_LAYERS: CalendarLayerId[] = ['my_calendar', 'meetings'];

export interface HubTodayMeeting {
  readonly id: string;
  readonly title: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly joinUrl: string | null;
  readonly service: MeetingPlatform | null;
  readonly status: AgendaTimeStatus;
  /** A customer booking: the calendar does not carry its meeting link, the booking screen does. */
  readonly booking: boolean;
}

export interface HubTodayList {
  readonly meetings: readonly HubTodayMeeting[];
  /** Meetings left today beyond the ones listed. */
  readonly more: number;
}

/** The range of the Vietnam calendar day `nowMs` falls in. It only changes at midnight, so it is a stable query input. */
export function hubTodayRange(nowMs: number): { from: string; to: string } {
  const start = zonedInstant(DEFAULT_TIME_ZONE, vietnamDayForMs(nowMs), 0);
  return {
    from: new Date(start).toISOString(),
    // Vietnam has no daylight saving time: a day is always 24 hours.
    to: new Date(start + 86_400_000).toISOString(),
  };
}

/**
 * A timed entry the member is expected at. Recorded meetings (`meeting`) are left out: the list below the panel shows
 * them, and one made from a calendar event would appear twice. Busy blocks and time off are not meetings.
 */
function isMeetingToAttend(item: CalendarGridItem): boolean {
  if (item.allDay || item.rsvpStatus === 'declined' || item.myRsvpStatus === 'declined') return false;
  if (item.source === 'external_agenda') return true;
  return item.source === 'calendar_event' && (item.meta?.kind === 'manual' || item.meta?.kind === 'booking');
}

/** Meetings running now or still to come, soonest first, at most `max` of them. */
export function buildHubTodayMeetings(
  items: readonly CalendarGridItem[] | null | undefined,
  nowMs: number,
  max: number = HUB_TODAY_MAX,
): HubTodayList {
  if (!Array.isArray(items)) return { meetings: [], more: 0 };
  const left = (items as readonly CalendarGridItem[])
    .filter((item) => isMeetingToAttend(item) && Number.isFinite(Date.parse(item.startsAt)) && Date.parse(item.endsAt) > nowMs)
    .sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt) || a.id.localeCompare(b.id));
  const meetings = left.slice(0, max).map((item): HubTodayMeeting => {
    const joinUrl = safeCalendarJoinUrl(item.joinUrl);
    return {
      id: item.id,
      // The server fills an untitled event with a Vietnamese default; the panel says it in the member's language.
      title: item.meta?.untitled === true ? '' : item.title.trim(),
      startsAt: item.startsAt,
      endsAt: item.endsAt,
      joinUrl,
      service: joinServiceFromUrl(joinUrl),
      status: getAgendaTimeStatus(item.startsAt, item.endsAt, nowMs),
      booking: item.source === 'calendar_event' && item.meta?.kind === 'booking',
    };
  });
  return { meetings, more: left.length - meetings.length };
}
