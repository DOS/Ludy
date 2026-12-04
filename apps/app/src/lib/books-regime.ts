// SPDX-License-Identifier: AGPL-3.0-only
// The regime of an entity's books on the Settings card "Chế độ kế toán" (#1403, slice B2; #5310 switchback): who is offered which action, and which words say why a
// switch between Circular 133 and Circular 99 is not offered earlier. The kernel decides every rule again (finance.books.set_regime and cancel_regime); this only shapes the screen.
import type { BooksBlocker, BooksRegimeEntity } from '@ludy/kernel-contract';

// An owner chooses Circular 99 or Circular 133, from the date the state offers, while no choice is waiting and no posting proposal holds the switch (the kernel refuses it then, BOOKS_PENDING_PROPOSALS, so it is not offered);
// an owner or an admin takes a waiting choice back while no entry falls under it yet and no posting proposal holds taking it back (BOOKS_PENDING_PROPOSALS).
export function booksRegimeActions(
  role: string | null | undefined,
  entity: Pick<BooksRegimeEntity, 'nextSwitchDate' | 'nextSwitchRegime' | 'scheduled' | 'blockers'>,
): { canChoose: boolean; canTakeBack: boolean } {
  const hasPendingProposals = entity.blockers.some((b) => b.code === 'PENDING_PROPOSALS');
  return {
    canChoose: role === 'owner' && entity.nextSwitchDate !== null && entity.nextSwitchRegime !== null && entity.scheduled === null && !hasPendingProposals,
    canTakeBack: (role === 'owner' || role === 'admin') && entity.scheduled?.cancellable === true && !hasPendingProposals,
  };
}

// The message key under `booksRegime.blockers` for each blocker code, and the values its sentence names (dates stay YYYY-MM-DD here; the screen formats them).
export interface BlockerWording {
  key: BooksBlocker['code'];
  date: string | null;
  count: number;
}

export function blockerWording(blocker: BooksBlocker): BlockerWording {
  switch (blocker.code) {
    case 'ALREADY_TT99':
      return { key: blocker.code, date: blocker.effectiveFrom ?? null, count: 0 };
    case 'MIN_PERIOD_REQUIRED':
      return { key: blocker.code, date: blocker.earliestSwitchDate ?? blocker.nextSwitchDate ?? blocker.effectiveFrom ?? null, count: 0 };
    case 'ENTRIES_ON_OR_AFTER':
      return { key: blocker.code, date: blocker.lastEntryDate ?? null, count: 0 };
    case 'OPENING_ENTRY_BLOCKS':
      return { key: blocker.code, date: blocker.entryDate ?? null, count: 0 };
    case 'PENDING_PROPOSALS':
      return { key: blocker.code, date: null, count: blocker.proposalIds?.length ?? 0 };
    case 'FISCAL_YEAR_UNSUPPORTED':
      return { key: blocker.code, date: null, count: 0 };
  }
}

// The message key under `booksRegime` of the line the closed card shows for one entity:
// Circular 99 with Circular 133 chosen, Circular 99 in force, Circular 133 with Circular 99 chosen, or Circular 133.
export type StatusKey = 'status99' | 'statusScheduled' | 'statusScheduled133' | 'status133';
export function statusKey(entity: Pick<BooksRegimeEntity, 'regime' | 'scheduled'>): StatusKey {
  if (entity.scheduled?.regime === 'tt133') return 'statusScheduled133';
  if (entity.scheduled?.regime === 'tt99') return 'statusScheduled';
  if (entity.regime === 'tt99') return 'status99';
  return 'status133';
}

export type ScheduledMessageKey =
  | 'scheduledOpen'
  | 'scheduledPending'
  | 'scheduledLocked'
  | 'scheduledOpen133'
  | 'scheduledPending133'
  | 'scheduledLocked133';
export function scheduledMessageKey(
  scheduled: NonNullable<BooksRegimeEntity['scheduled']>,
  hasPendingProposals: boolean,
): ScheduledMessageKey {
  if (scheduled.regime === 'tt133') {
    return scheduled.cancellable ? (hasPendingProposals ? 'scheduledPending133' : 'scheduledOpen133') : 'scheduledLocked133';
  }
  return scheduled.cancellable ? (hasPendingProposals ? 'scheduledPending' : 'scheduledOpen') : 'scheduledLocked';
}

// The posting proposals that hold a switch, across the blockers of an entity, in the order the state lists them and each once.
export function waitingProposalIds(blockers: readonly BooksBlocker[]): string[] {
  return [...new Set(blockers.flatMap((b) => (b.code === 'PENDING_PROPOSALS' ? (b.proposalIds ?? []) : [])))];
}
