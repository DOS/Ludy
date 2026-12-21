// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for Wave 35B Slice 2 (#10867):
// Engage/Email <-> Projects Triage ticket loop (channel mapping, SLA countdown, pill status, cache invalidation).
import type { QueryClient } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import type {
  ProjectTriageItem,
  ProjectTriageLinkedTaskStatus,
  ProjectTriageSourceChannel,
} from '@ludy/kernel-contract';
import { orpc } from './api.ts';
import * as orgModules from './org-modules.ts';

const NOOP_SUBSCRIBE = () => () => undefined;

function readInstalledModulesSafe(): string[] {
  try {
    const list = orgModules.installedModules?.();
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function readSubscribeOrgModulesSafe(): (onStoreChange: () => void) => () => void {
  try {
    const sub = orgModules.subscribeOrgModules;
    return typeof sub === 'function' ? sub : NOOP_SUBSCRIBE;
  } catch {
    return NOOP_SUBSCRIBE;
  }
}

/** Reactive, partial-mock-safe check for whether the projects module is installed in the current org. */
export function useProjectsModuleInstalled(): boolean {
  const snapshot = useSyncExternalStore(
    readSubscribeOrgModulesSafe(),
    () => readInstalledModulesSafe().join(','),
    () => readInstalledModulesSafe().join(','),
  );
  return snapshot.split(',').includes('projects');
}

export type ChannelProvider = string;
export type TriageSlaPreset = 'none' | '4h' | '24h' | '48h' | 'custom';

export interface TriageSlaCountdown {
  state: 'overdue' | 'due_soon' | 'on_track';
  unit: 'minutes' | 'hours' | 'days';
  value: number;
}

export type TriagePillStatusKey = 'pending' | 'snoozed' | 'declined' | ProjectTriageLinkedTaskStatus;
export type TriageStatusBadgeVariant = 'outline' | 'secondary' | 'brand' | 'warning' | 'success' | 'destructive';

const FOUR_HOURS_MS = 4 * 3_600_000;

/** Maps a conversation channel provider (e.g. zalo_oa, facebook_page, email, whatsapp) to a triage sourceChannel. */
export function mapChannelProviderToTriageChannel(
  provider: string | null | undefined,
): ProjectTriageSourceChannel {
  switch (provider) {
    case 'zalo_oa':
    case 'zalo':
      return 'zalo';
    case 'facebook_page':
    case 'messenger':
      return 'messenger';
    case 'email':
      return 'email';
    case 'whatsapp':
      return 'whatsapp';
    case 'portal':
      return 'portal';
    case 'manual':
      return 'manual';
    default:
      return 'other';
  }
}

/** Computes a deterministic ISO-8601 SLA target timestamp for a quick preset. */
export function computeSlaPresetIso(
  preset: Exclude<TriageSlaPreset, 'none' | 'custom'>,
  nowMs: number = Date.now(),
): string {
  const hours = preset === '4h' ? 4 : preset === '24h' ? 24 : 48;
  return new Date(nowMs + hours * 3_600_000).toISOString();
}

/**
 * Deterministic SLA countdown classification:
 * - Returns null when slaDueAt is missing/invalid, the item is declined (dismissed), or its linked task is done/cancelled.
 * - overdue: now >= slaDueAt
 * - due_soon: 0 < remaining < 4h
 * - on_track: remaining >= 4h
 */
export function computeTriageSlaCountdown(
  item: Pick<ProjectTriageItem, 'slaDueAt' | 'status' | 'linkedTask'>,
  nowMs: number = Date.now(),
): TriageSlaCountdown | null {
  if (!item.slaDueAt) return null;
  if (item.status === 'declined') return null;
  if (item.linkedTask?.status === 'done' || item.linkedTask?.status === 'cancelled') return null;

  const targetMs = Date.parse(item.slaDueAt);
  if (Number.isNaN(targetMs)) return null;

  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) {
    const elapsedMinutes = Math.max(1, Math.ceil(Math.abs(diffMs) / 60_000));
    if (elapsedMinutes < 60) {
      return { state: 'overdue', unit: 'minutes', value: elapsedMinutes };
    }
    if (elapsedMinutes < 48 * 60) {
      return { state: 'overdue', unit: 'hours', value: Math.max(1, Math.round(elapsedMinutes / 60)) };
    }
    return { state: 'overdue', unit: 'days', value: Math.max(1, Math.round(elapsedMinutes / (60 * 24))) };
  }

  const state: 'due_soon' | 'on_track' = diffMs < FOUR_HOURS_MS ? 'due_soon' : 'on_track';
  const remainingMinutes = Math.max(1, Math.ceil(diffMs / 60_000));
  if (remainingMinutes < 60) {
    return { state, unit: 'minutes', value: remainingMinutes };
  }
  if (remainingMinutes < 48 * 60) {
    return { state, unit: 'hours', value: Math.max(1, Math.ceil(remainingMinutes / 60)) };
  }
  return { state, unit: 'days', value: Math.max(1, Math.ceil(remainingMinutes / (60 * 24))) };
}

/** Maps a triage SLA countdown to the semantic message key under projects.triage.ticketLoop.sla.* */
export function triageSlaMessageKey(
  countdown: TriageSlaCountdown,
):
  | 'overdueMinutes'
  | 'overdueHours'
  | 'overdueDays'
  | 'dueSoonMinutes'
  | 'dueSoonHours'
  | 'onTrackMinutes'
  | 'onTrackHours'
  | 'onTrackDays' {
  if (countdown.state === 'overdue') {
    return countdown.unit === 'minutes'
      ? 'overdueMinutes'
      : countdown.unit === 'hours'
        ? 'overdueHours'
        : 'overdueDays';
  }
  if (countdown.state === 'due_soon') {
    return countdown.unit === 'minutes' ? 'dueSoonMinutes' : 'dueSoonHours';
  }
  return countdown.unit === 'minutes'
    ? 'onTrackMinutes'
    : countdown.unit === 'hours'
      ? 'onTrackHours'
      : 'onTrackDays';
}

/** Maps a triage SLA countdown state to a Ludy OKLCH Badge variant. */
export function triageSlaBadgeVariant(state: TriageSlaCountdown['state']): TriageStatusBadgeVariant {
  if (state === 'overdue') return 'destructive';
  if (state === 'due_soon') return 'warning';
  return 'outline';
}

/** Resolves the live pill/task status key and OKLCH Badge variant for a triage item. */
export function resolveTriagePillStatus(
  item: Pick<ProjectTriageItem, 'status' | 'linkedTask'>,
): { key: TriagePillStatusKey; variant: TriageStatusBadgeVariant } {
  if (item.linkedTask) {
    switch (item.linkedTask.status) {
      case 'done':
        return { key: 'done', variant: 'success' };
      case 'in_progress':
        return { key: 'in_progress', variant: 'brand' };
      case 'in_review':
        return { key: 'in_review', variant: 'brand' };
      case 'waiting':
        return { key: 'waiting', variant: 'warning' };
      case 'cancelled':
        return { key: 'cancelled', variant: 'outline' };
      case 'todo':
      default:
        return { key: 'todo', variant: 'secondary' };
    }
  }
  if (item.status === 'snoozed') return { key: 'snoozed', variant: 'warning' };
  if (item.status === 'declined') return { key: 'declined', variant: 'outline' };
  return { key: 'pending', variant: 'outline' };
}

/**
 * Picks the primary item to highlight in the conversation thread header pill:
 * 1) First item with readyToNotifyClient === true (surfaces human follow-up CTA immediately),
 * 2) Otherwise newest non-declined item,
 * 3) Otherwise newest item.
 */
export function selectPrimaryConversationTriageItem(
  items: readonly ProjectTriageItem[],
): ProjectTriageItem | null {
  if (items.length === 0) return null;
  const ready = items.find((item) => item.readyToNotifyClient);
  if (ready) return ready;
  const active = items.find((item) => item.status !== 'declined');
  if (active) return active;
  return items[0] ?? null;
}

/** Returns the ID of the latest inbound customer message in a conversation timeline, if any. */
export function findLatestInboundMessageId(
  messages: ReadonlyArray<{ id: string; direction: 'in' | 'out' }> | undefined,
): string | undefined {
  if (!messages || messages.length === 0) return undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg && msg.direction === 'in') return msg.id;
  }
  return undefined;
}

/** Returns the linked task ID of a triage item, preferring live linkedTask over raw foreign keys. */
export function linkedTaskIdOf(
  item: Pick<ProjectTriageItem, 'linkedTask' | 'acceptedTaskId' | 'mergedIntoTaskId'>,
): string | null {
  return item.linkedTask?.id ?? item.acceptedTaskId ?? item.mergedIntoTaskId ?? null;
}

/** Invalidates all triage, conversation-pill, project board, and Home today queries after ticket-loop writes. */
export function invalidateTicketLoopQueries(qc: Pick<QueryClient, 'invalidateQueries'>): void {
  const safeInvalidate = (getKey: () => unknown) => {
    try {
      const key = getKey();
      if (Array.isArray(key) && key.length > 0) {
        void qc.invalidateQueries({ queryKey: key });
      }
    } catch {
      // Ignore partial oRPC mocks in isolated unit tests.
    }
  };

  safeInvalidate(() => orpc.projects?.triage?.key?.());
  safeInvalidate(() => orpc.projects?.triage?.byConversation?.key?.());
  safeInvalidate(() => orpc.projects?.triage?.list?.key?.());
  safeInvalidate(() => orpc.projects?.board?.key?.());
  safeInvalidate(() => orpc.projects?.listCycles?.key?.());
  safeInvalidate(() => orpc.today?.list?.key?.());
}
