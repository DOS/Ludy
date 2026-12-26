// SPDX-License-Identifier: AGPL-3.0-only
// Shared HR React Query cache purge registry for Stage 43 S43-4 (issue #12521),
// Stage 44 S44-4 (issue #12706), Stage 45 S45-4 (issue #12892), and Stage 46 S46-4 (issue #13066):
// Centralizes HR_JOB_PAY_CHANGE_QUERY_PREFIX, HR_LEAVE_CALENDAR_QUERY_PREFIX,
// HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX, and HR_RECRUITING_PIPELINE_QUERY_PREFIX (gcTime: 0)
// plus 5-trigger sensitive cache purge
// ('lock' | 'tab-leave' | 'app-background' | 'org-switch' | 'session-inactive').

import type { QueryClient } from '@tanstack/react-query';

export const HR_JOB_PAY_CHANGE_QUERY_PREFIX = ['hr', 'job-pay-change'] as const;
export const HR_JOB_PAY_CHANGE_GC_TIME_MS = 0;

export const HR_LEAVE_CALENDAR_QUERY_PREFIX = ['hr', 'leave-calendar'] as const;
export const HR_LEAVE_CALENDAR_GC_TIME_MS = 0;

export const HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX = ['hr', 'attendance-workbench'] as const;
export const HR_ATTENDANCE_WORKBENCH_GC_TIME_MS = 0;

export const HR_RECRUITING_PIPELINE_QUERY_PREFIX = ['hr', 'recruiting-pipeline'] as const;
export const HR_RECRUITING_PIPELINE_GC_TIME_MS = 0;

export const JOB_PAY_CHANGE_CACHE_PURGE_TRIGGERS = [
  'lock',
  'tab-leave',
  'app-background',
  'org-switch',
  'session-inactive',
] as const;
export type JobPayChangeCachePurgeTrigger = (typeof JOB_PAY_CHANGE_CACHE_PURGE_TRIGGERS)[number];

export const LEAVE_CALENDAR_CACHE_PURGE_TRIGGERS = [
  'lock',
  'tab-leave',
  'app-background',
  'org-switch',
  'session-inactive',
] as const;
export type LeaveCalendarCachePurgeTrigger = (typeof LEAVE_CALENDAR_CACHE_PURGE_TRIGGERS)[number];

export const ATTENDANCE_WORKBENCH_CACHE_PURGE_TRIGGERS = [
  'lock',
  'tab-leave',
  'app-background',
  'org-switch',
  'session-inactive',
] as const;
export type AttendanceWorkbenchCachePurgeTrigger =
  (typeof ATTENDANCE_WORKBENCH_CACHE_PURGE_TRIGGERS)[number];

export const RECRUITING_PIPELINE_CACHE_PURGE_TRIGGERS = [
  'lock',
  'tab-leave',
  'app-background',
  'org-switch',
  'session-inactive',
] as const;
export type RecruitingPipelineCachePurgeTrigger =
  (typeof RECRUITING_PIPELINE_CACHE_PURGE_TRIGGERS)[number];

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
 * Stage 44 S44-4 (issue #12706) query keys under HR_LEAVE_CALENDAR_QUERY_PREFIX (`gcTime: 0`).
 */
export function hrLeaveCalendarScopeKey(serverUrl: string, orgSlug: string) {
  return [...HR_LEAVE_CALENDAR_QUERY_PREFIX, serverUrl, orgSlug] as const;
}

export function hrSelfLeavePreviewQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  startOn: string,
  endOn: string,
  kind: string,
  days = '',
) {
  return [
    ...HR_LEAVE_CALENDAR_QUERY_PREFIX,
    'self-preview',
    serverUrl,
    orgSlug,
    userId ?? '',
    startOn,
    endOn,
    kind,
    days,
  ] as const;
}

export function hrTeamLeaveCalendarReadQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  startOn: string,
  endOn: string,
  viewMode: string,
  departmentId = '',
  workLocationId = '',
  includePending = true,
) {
  return [
    ...HR_LEAVE_CALENDAR_QUERY_PREFIX,
    'read',
    serverUrl,
    orgSlug,
    userId ?? '',
    startOn,
    endOn,
    viewMode,
    departmentId,
    workLocationId,
    includePending ? 'with-pending' : 'approved-only',
  ] as const;
}

export function hrTeamLeaveCalendarAiStatusQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  departmentId = '',
  workLocationId = '',
) {
  return [
    ...HR_LEAVE_CALENDAR_QUERY_PREFIX,
    'ai-status',
    serverUrl,
    orgSlug,
    userId ?? '',
    departmentId,
    workLocationId,
  ] as const;
}

export function hrTeamLeaveCalendarBriefQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  startOn: string,
  endOn: string,
  departmentId = '',
  workLocationId = '',
  lang: 'vi' | 'en' = 'vi',
  checksOnly = true,
) {
  return [
    ...HR_LEAVE_CALENDAR_QUERY_PREFIX,
    'brief',
    serverUrl,
    orgSlug,
    userId ?? '',
    startOn,
    endOn,
    departmentId,
    workLocationId,
    lang,
    checksOnly ? 'checks-only' : 'metered',
  ] as const;
}

/**
 * Cancels in-flight queries and removes all cached Stage 44 Leave Smart Preview and Team OOO
 * Calendar data from React Query memory (never persisted to disk).
 */
export function purgeLeaveCalendarQueries(
  qc: Pick<QueryClient, 'cancelQueries' | 'removeQueries'>,
): void {
  void qc.cancelQueries({ queryKey: HR_LEAVE_CALENDAR_QUERY_PREFIX });
  qc.removeQueries({ queryKey: HR_LEAVE_CALENDAR_QUERY_PREFIX });
}

/**
 * Purges Stage 44 leave-calendar queries for one of the 5 security triggers:
 * `lock`, `tab-leave`, `app-background`, `org-switch`, or `session-inactive`.
 */
export function purgeLeaveCalendarQueriesForTrigger(
  qc: Pick<QueryClient, 'cancelQueries' | 'removeQueries'>,
  trigger: LeaveCalendarCachePurgeTrigger,
): LeaveCalendarCachePurgeTrigger {
  purgeLeaveCalendarQueries(qc);
  return trigger;
}

/**
 * Stage 45 S45-4 (issue #12892) query keys under HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX (`gcTime: 0`).
 */
export function hrAttendanceWorkbenchScopeKey(serverUrl: string, orgSlug: string) {
  return [...HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX, serverUrl, orgSlug] as const;
}

export function hrAttendanceWorkbenchReadQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  month: string,
  departmentId = '',
  bucket = 'all',
) {
  return [
    ...HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX,
    'read',
    serverUrl,
    orgSlug,
    userId ?? '',
    month,
    departmentId,
    bucket,
  ] as const;
}

export function hrAttendanceWorkbenchAiStatusQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  month: string,
  departmentId = '',
) {
  return [
    ...HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX,
    'ai-status',
    serverUrl,
    orgSlug,
    userId ?? '',
    month,
    departmentId,
  ] as const;
}

export function hrAttendanceWorkbenchBriefQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  month: string,
  departmentId = '',
  lang: 'vi' | 'en' = 'vi',
  checksOnly = true,
) {
  return [
    ...HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX,
    'brief',
    serverUrl,
    orgSlug,
    userId ?? '',
    month,
    departmentId,
    lang,
    checksOnly ? 'checks-only' : 'metered',
  ] as const;
}

/**
 * Cancels in-flight queries and removes all cached Stage 45 Attendance & OT Exception Workbench
 * data from React Query memory (never persisted to disk).
 */
export function purgeAttendanceWorkbenchQueries(
  qc: Pick<QueryClient, 'cancelQueries' | 'removeQueries'>,
): void {
  void qc.cancelQueries({ queryKey: HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX });
  qc.removeQueries({ queryKey: HR_ATTENDANCE_WORKBENCH_QUERY_PREFIX });
}

/**
 * Purges Stage 45 attendance-workbench queries for one of the 5 security triggers:
 * `lock`, `tab-leave`, `app-background`, `org-switch`, or `session-inactive`.
 */
export function purgeAttendanceWorkbenchQueriesForTrigger(
  qc: Pick<QueryClient, 'cancelQueries' | 'removeQueries'>,
  trigger: AttendanceWorkbenchCachePurgeTrigger,
): AttendanceWorkbenchCachePurgeTrigger {
  purgeAttendanceWorkbenchQueries(qc);
  return trigger;
}

/**
 * Stage 46 S46-4 (issue #13066) query keys under HR_RECRUITING_PIPELINE_QUERY_PREFIX (`gcTime: 0`).
 */
export function hrRecruitingPipelineScopeKey(serverUrl: string, orgSlug: string) {
  return [...HR_RECRUITING_PIPELINE_QUERY_PREFIX, serverUrl, orgSlug] as const;
}

export function hrRecruitingPipelineBoardQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  focus: string,
  openingId = '',
) {
  return [
    ...hrRecruitingPipelineScopeKey(serverUrl, orgSlug),
    userId ?? '',
    'board',
    focus,
    openingId,
  ] as const;
}

export function hrRecruitingCandidate360QueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  candidateId: string,
) {
  return [
    ...hrRecruitingPipelineScopeKey(serverUrl, orgSlug),
    userId ?? '',
    'detail360',
    candidateId,
  ] as const;
}

export function hrRecruitingPipelineAiStatusQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  openingId = '',
) {
  return [
    ...hrRecruitingPipelineScopeKey(serverUrl, orgSlug),
    userId ?? '',
    'ai-status',
    openingId,
  ] as const;
}

/**
 * Cancels in-flight queries and removes all cached Stage 46 recruiting board, candidate detail,
 * and pipeline check data from React Query memory (never persisted to disk).
 */
export function purgeRecruitingPipelineQueries(
  qc: Pick<QueryClient, 'cancelQueries' | 'removeQueries'>,
): void {
  void qc.cancelQueries({ queryKey: HR_RECRUITING_PIPELINE_QUERY_PREFIX });
  qc.removeQueries({ queryKey: HR_RECRUITING_PIPELINE_QUERY_PREFIX });
}

/**
 * Purges Stage 46 recruiting-pipeline queries for one of the 5 security triggers:
 * `lock`, `tab-leave`, `app-background`, `org-switch`, or `session-inactive`.
 */
export function purgeRecruitingPipelineQueriesForTrigger(
  qc: Pick<QueryClient, 'cancelQueries' | 'removeQueries'>,
  trigger: RecruitingPipelineCachePurgeTrigger,
): RecruitingPipelineCachePurgeTrigger {
  purgeRecruitingPipelineQueries(qc);
  return trigger;
}

/**
 * Shared child HR query purge helper used by HrWorkspaceScreen and tests to clear
 * Stage 43 job-pay-change, Stage 44 leave-calendar, Stage 45 attendance-workbench, and
 * Stage 46 recruiting-pipeline sensitive queries alongside org-scoped HR caches.
 */
export function clearChildHrQueries(
  qc: Pick<QueryClient, 'cancelQueries' | 'removeQueries'>,
  serverUrl: string,
  orgSlug: string,
  trigger: JobPayChangeCachePurgeTrigger = 'session-inactive',
): void {
  purgeJobPayChangeQueriesForTrigger(qc, trigger);
  qc.removeQueries({ queryKey: hrJobPayChangeScopeKey(serverUrl, orgSlug) });
  purgeLeaveCalendarQueriesForTrigger(qc, trigger);
  qc.removeQueries({ queryKey: hrLeaveCalendarScopeKey(serverUrl, orgSlug) });
  purgeAttendanceWorkbenchQueriesForTrigger(qc, trigger);
  qc.removeQueries({ queryKey: hrAttendanceWorkbenchScopeKey(serverUrl, orgSlug) });
  purgeRecruitingPipelineQueriesForTrigger(qc, trigger);
}
