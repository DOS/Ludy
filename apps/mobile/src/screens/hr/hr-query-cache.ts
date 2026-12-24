// SPDX-License-Identifier: AGPL-3.0-only
// Shared HR React Query cache purge registry for Stage 43 S43-4 (issue #12521):
// Centralizes HR_JOB_PAY_CHANGE_QUERY_PREFIX (gcTime: 0) and 5-trigger sensitive cache purge
// ('lock' | 'tab-leave' | 'app-background' | 'org-switch' | 'session-inactive').

import type { QueryClient } from '@tanstack/react-query';

export const HR_JOB_PAY_CHANGE_QUERY_PREFIX = ['hr', 'job-pay-change'] as const;
export const HR_JOB_PAY_CHANGE_GC_TIME_MS = 0;

export const JOB_PAY_CHANGE_CACHE_PURGE_TRIGGERS = [
  'lock',
  'tab-leave',
  'app-background',
  'org-switch',
  'session-inactive',
] as const;
export type JobPayChangeCachePurgeTrigger = (typeof JOB_PAY_CHANGE_CACHE_PURGE_TRIGGERS)[number];

export function hrJobPayChangeScopeKey(serverUrl: string, orgSlug: string) {
  return [...HR_JOB_PAY_CHANGE_QUERY_PREFIX, serverUrl, orgSlug] as const;
}

export function hrJobPayChangeListQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  status: string,
  employeeId = '',
) {
  return [
    ...HR_JOB_PAY_CHANGE_QUERY_PREFIX,
    'list',
    serverUrl,
    orgSlug,
    userId ?? '',
    status,
    employeeId,
  ] as const;
}

export function hrJobPayChangeEmployeesQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
) {
  return [...HR_JOB_PAY_CHANGE_QUERY_PREFIX, 'employees', serverUrl, orgSlug, userId ?? ''] as const;
}

export function hrJobPayChangeDepartmentsQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
) {
  return [
    ...HR_JOB_PAY_CHANGE_QUERY_PREFIX,
    'departments',
    serverUrl,
    orgSlug,
    userId ?? '',
  ] as const;
}

export function hrJobPayChangeLocationsQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  legalEntityId = '',
) {
  return [
    ...HR_JOB_PAY_CHANGE_QUERY_PREFIX,
    'locations',
    serverUrl,
    orgSlug,
    userId ?? '',
    legalEntityId,
  ] as const;
}

export function hrJobPayChangeQueueLocationsQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  entityIdsKey = '',
) {
  return [
    ...HR_JOB_PAY_CHANGE_QUERY_PREFIX,
    'queue-locations',
    serverUrl,
    orgSlug,
    userId ?? '',
    entityIdsKey,
  ] as const;
}

export function hrJobPayChangeTimelineQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  employeeId: string,
  includeSalary: boolean,
) {
  return [
    ...HR_JOB_PAY_CHANGE_QUERY_PREFIX,
    'timeline',
    serverUrl,
    orgSlug,
    userId ?? '',
    employeeId,
    includeSalary ? 'with-salary' : 'salary-free',
  ] as const;
}

export function hrJobPayChangePreviewQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  employeeId: string,
  fingerprint: string,
) {
  return [
    ...HR_JOB_PAY_CHANGE_QUERY_PREFIX,
    'preview',
    serverUrl,
    orgSlug,
    userId ?? '',
    employeeId,
    fingerprint,
  ] as const;
}

export function hrJobPayChangeBriefQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  targetKey: string,
  lang: 'vi' | 'en',
  checksOnly: boolean,
) {
  return [
    ...HR_JOB_PAY_CHANGE_QUERY_PREFIX,
    'brief',
    serverUrl,
    orgSlug,
    userId ?? '',
    targetKey,
    lang,
    checksOnly ? 'checks-only' : 'metered',
  ] as const;
}

/**
 * Cancels in-flight queries and removes all cached Stage 43 Job & Pay Change and Timeline data
 * from React Query memory (never persisted to disk).
 */
export function purgeJobPayChangeQueries(qc: Pick<QueryClient, 'cancelQueries' | 'removeQueries'>): void {
  void qc.cancelQueries({ queryKey: HR_JOB_PAY_CHANGE_QUERY_PREFIX });
  qc.removeQueries({ queryKey: HR_JOB_PAY_CHANGE_QUERY_PREFIX });
}

/**
 * Purges Stage 43 sensitive queries for one of the 5 security triggers:
 * `lock`, `tab-leave`, `app-background`, `org-switch`, or `session-inactive`.
 */
export function purgeJobPayChangeQueriesForTrigger(
  qc: Pick<QueryClient, 'cancelQueries' | 'removeQueries'>,
  trigger: JobPayChangeCachePurgeTrigger,
): JobPayChangeCachePurgeTrigger {
  purgeJobPayChangeQueries(qc);
  return trigger;
}

/**
 * Shared child HR query purge helper used by HrWorkspaceScreen and tests to clear
 * Stage 43 job-pay-change sensitive queries alongside org-scoped HR caches.
 */
export function clearChildHrQueries(
  qc: Pick<QueryClient, 'cancelQueries' | 'removeQueries'>,
  serverUrl: string,
  orgSlug: string,
  trigger: JobPayChangeCachePurgeTrigger = 'session-inactive',
): void {
  purgeJobPayChangeQueriesForTrigger(qc, trigger);
  qc.removeQueries({ queryKey: hrJobPayChangeScopeKey(serverUrl, orgSlug) });
}
