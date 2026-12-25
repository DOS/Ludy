// SPDX-License-Identifier: AGPL-3.0-only
// Client-side search, filtering, and URL query-param helpers for the CRM Bookings & Event-Types
// workspace (#10658): accent-insensitive Vietnamese search, status/event-type/deal/needs-review
// predicates, and clean URL synchronization for ?tab=, ?period=, and ?booking=.
import type { BookingItem, EventType } from '@ludy/kernel-contract';
import { foldWord } from './search-fold.ts';

export type BookingsWorkspaceTab = 'bookings' | 'group-sessions' | 'event-types';
export type BookingPeriodFilter = 'upcoming' | 'past';
export type BookingStatusFilter = '' | 'awaiting_deposit' | 'confirmed' | 'cancelled' | 'no_show' | 'deposit_expired';
export type BookingDealFilter = '' | 'linked' | 'suggested' | 'unlinked';
export type BookingReviewFilter = '' | 'needs_review';
export type EventTypeActiveFilter = 'all' | 'active' | 'archived';

export interface BookingFilterState {
  search: string;
  status: BookingStatusFilter;
  eventTypeId: string;
  deal: BookingDealFilter;
  review: BookingReviewFilter;
}

export const EMPTY_BOOKING_FILTER: BookingFilterState = {
  search: '',
  status: '',
  eventTypeId: '',
  deal: '',
  review: '',
};

export interface EventTypeFilterState {
  search: string;
  active: EventTypeActiveFilter;
}

export const EMPTY_EVENT_TYPE_FILTER: EventTypeFilterState = {
  search: '',
  active: 'all',
};

export const BOOKING_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Fold Vietnamese accents and case for client-side substring matching. */
export function normalizeBookingSearch(raw: string): string {
  return foldWord(raw).trim().replace(/\s+/g, ' ');
}

const SEARCH_WORD_RE = /[\p{L}\p{N}]+/gu;

function matchesTokens(haystackParts: ReadonlyArray<string | null | undefined>, query: string): boolean {
  const normalized = normalizeBookingSearch(query);
  if (normalized === '') return true;
  const haystack = normalizeBookingSearch(haystackParts.filter((part): part is string => Boolean(part)).join(' '));
  if (haystack.includes(normalized)) return true;
  const tokens = normalized.match(SEARCH_WORD_RE) ?? [];
  if (tokens.length === 0) return false;
  const words = haystack.match(SEARCH_WORD_RE) ?? [];
  return tokens.every((token) => words.some((word) => word.startsWith(token)));
}

/** True when a booking still needs staff confirmation for an unverified contact, staged/late/overdue deposit hold, or (when enabled) unproven Zalo ZNS consent. */
export function bookingNeedsReview(booking: BookingItem, options?: { znsVisible?: boolean; nowMs?: number }): boolean {
  const znsVisible = options?.znsVisible ?? true;
  const nowMs = options?.nowMs ?? Date.now();
  const unverifiedContact = Boolean(booking.partyId && booking.partyUnverified);
  const overduePendingDeposit = Boolean(
    booking.status === 'awaiting_deposit' &&
      booking.deposit?.status === 'pending' &&
      booking.deposit.expiresAt !== null &&
      Date.parse(booking.deposit.expiresAt) <= nowMs,
  );
  const depositNeedsAction =
    booking.deposit?.status === 'proposed' || booking.deposit?.status === 'late_received' || overduePendingDeposit;
  const unprovenZns = Boolean(
    znsVisible && booking.status === 'confirmed' && booking.visitor.phone && booking.znsConsent.recorded && !booking.znsConsent.proven,
  );
  return unverifiedContact || depositNeedsAction || unprovenZns;
}

/** Number of active popover filters (excluding the inline search box). */
export function countPopoverBookingFilters(filter: BookingFilterState): number {
  return (
    (filter.status !== '' ? 1 : 0) +
    (filter.eventTypeId !== '' ? 1 : 0) +
    (filter.deal !== '' ? 1 : 0) +
    (filter.review !== '' ? 1 : 0)
  );
}

/** Whether any search term or popover filter is active on the Bookings table. */
export function hasActiveBookingFilters(filter: BookingFilterState): boolean {
  return filter.search.trim() !== '' || countPopoverBookingFilters(filter) > 0;
}

/** Filter bookings by search text, status, event type, deal link state, and review flags. */
export function filterBookings(
  bookings: readonly BookingItem[],
  filter: BookingFilterState,
  hostNameOf?: (userId: string) => string | null,
  options?: { znsVisible?: boolean },
): BookingItem[] {
  return bookings.filter((booking) => {
    if (filter.status !== '' && booking.status !== filter.status) return false;
    if (filter.eventTypeId !== '' && booking.eventType.id !== filter.eventTypeId) return false;
    if (filter.deal === 'linked' && booking.deal === null) return false;
    if (filter.deal === 'suggested' && (booking.deal !== null || booking.dealSuggestions.length === 0)) return false;
    if (filter.deal === 'unlinked' && booking.deal !== null) return false;
    if (filter.review === 'needs_review' && !bookingNeedsReview(booking, options)) return false;
    if (filter.search.trim() !== '') {
      const hosts = hostNameOf
        ? booking.hostUserIds
            .map(hostNameOf)
            .filter((name): name is string => name !== null)
            .join(' ')
        : '';
      return matchesTokens(
        [
          booking.visitor.name,
          booking.visitor.email,
          booking.visitor.phone,
          booking.visitor.note,
          booking.eventType.title,
          booking.eventType.slug,
          booking.deal?.title,
          booking.deposit?.paymentCode,
          hosts,
        ],
        filter.search,
      );
    }
    return true;
  });
}

/** Filter event types in the workspace tab by search text and active/archived state. */
export function filterEventTypes(
  types: readonly EventType[],
  filter: EventTypeFilterState,
  hostNameOf?: (userId: string) => string | null,
): EventType[] {
  return types.filter((type) => {
    if (filter.active === 'active' && !type.active) return false;
    if (filter.active === 'archived' && type.active) return false;
    if (filter.search.trim() !== '') {
      const host = hostNameOf ? hostNameOf(type.hostUserId) : null;
      return matchesTokens([type.title, type.slug, type.description, type.locationValue, host], filter.search);
    }
    return true;
  });
}

/** Merge ?tab=, ?period=, and ?booking= updates into a query string while keeping default URLs clean. */
export function withBookingsSearchParams(
  currentSearch: string,
  patch: {
    tab?: BookingsWorkspaceTab | undefined;
    period?: BookingPeriodFilter | undefined;
    booking?: string | null | undefined;
  },
): string {
  const params = new URLSearchParams(currentSearch.startsWith('?') ? currentSearch.slice(1) : currentSearch);
  if (patch.tab !== undefined) {
    if (patch.tab === 'event-types') params.set('tab', 'event-types');
    else if (patch.tab === 'group-sessions') params.set('tab', 'group-sessions');
    else params.delete('tab');
  }
  if (patch.period !== undefined) {
    if (patch.period === 'past') params.set('period', 'past');
    else params.delete('period');
  }
  if (patch.booking !== undefined) {
    if (patch.booking !== null && BOOKING_UUID_RE.test(patch.booking)) {
      params.set('booking', patch.booking.toLowerCase());
    } else {
      params.delete('booking');
    }
  }
  const serialized = params.toString();
  return serialized ? `?${serialized}` : '';
}
