// SPDX-License-Identifier: AGPL-3.0-only
// Pure TS models, RBAC helpers, salary-safe directory projection, <=93-day absence window math,
// input builders, query keys, and error classifiers for mobile HR People & Docs (issue #9620).

import type { LudyClient } from '@ludy/client';
import type { MessageKey } from '../../i18n.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import type { OrgRole } from '../conversations/model.ts';
import {
  canAccessHrSelfService,
  classifyHrActionError,
  hrFailureMessageKey,
  vietnamTodayDate,
  type HrActionFailureReason,
  type HrSelfProfile,
} from './model.ts';

export type HrTeamDirectoryInput = Parameters<LudyClient['hr']['team']['directory']>[0];
export type HrTeamDirectoryResult = Awaited<ReturnType<LudyClient['hr']['team']['directory']>>;
export type HrTeamDirectoryMember = HrTeamDirectoryResult['items'][number];
export type HrTenureBucket = HrTeamDirectoryMember['tenureBucket'];

export type HrTeamAbsencesInput = Parameters<LudyClient['hr']['team']['absences']>[0];
export type HrTeamAbsencesResult = Awaited<ReturnType<LudyClient['hr']['team']['absences']>>;
export type HrTeamAbsenceItem = HrTeamAbsencesResult['items'][number];
export type HrTeamAbsenceSource = HrTeamAbsenceItem['source'];

export type HrSelfPolicyListInput = Parameters<LudyClient['hr']['self']['policies']['list']>[0];
export type HrSelfPolicyListResult = Awaited<ReturnType<LudyClient['hr']['self']['policies']['list']>>;
export type HrSelfPolicyItem = HrSelfPolicyListResult[number];
export type HrPolicyAckStatus = HrSelfPolicyItem['status'];
export type HrSelfPolicyAcknowledgeInput = Parameters<
  LudyClient['hr']['self']['policies']['acknowledge']
>[0];

export type HrSelfAssetsListResult = Awaited<ReturnType<LudyClient['hr']['self']['assets']['list']>>;
export type HrSelfAssetItem = HrSelfAssetsListResult[number];
export type HrAssetStatus = HrSelfAssetItem['status'];
export type HrSelfAssetAcknowledgeInput = Parameters<
  LudyClient['hr']['self']['assets']['acknowledge']
>[0];
export type HrSelfAssetAcknowledgeResult = Awaited<
  ReturnType<LudyClient['hr']['self']['assets']['acknowledge']>
>;

export const HR_PEOPLE_DOCS_SECTIONS = ['directory', 'absences', 'policies', 'assets'] as const;
export type PeopleDocsSection = (typeof HR_PEOPLE_DOCS_SECTIONS)[number];

export const HR_DIRECTORY_SEARCH_MAX = 120;
export const HR_TEAM_ABSENCE_MAX_SPAN_DAYS = 93;
export const HR_ABSENCE_WINDOW_PRESETS = [14, 30] as const;
export type AbsenceWindowPresetDays = (typeof HR_ABSENCE_WINDOW_PRESETS)[number];

export const HR_POLICY_FILTERS = ['all', 'pending', 'acknowledged'] as const;
export type PolicyFilter = (typeof HR_POLICY_FILTERS)[number];

export const HR_SELF_POLICY_LIST_LIMIT = 100;
export const HR_ASSET_ACK_NOTE_MAX = 500;

const DAY_MS = 86_400_000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function hrDirectoryQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  departmentId: string,
  search: string,
) {
  return ['hr', 'directory', serverUrl, orgSlug, userId ?? '', departmentId, search] as const;
}

export function hrAbsencesQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  startOn: string,
  endOn: string,
  departmentId: string,
) {
  return ['hr', 'absences', serverUrl, orgSlug, userId ?? '', startOn, endOn, departmentId] as const;
}

export function hrPoliciesQueryKey(
  serverUrl: string,
  orgSlug: string,
  userId: string | null,
  status: PolicyFilter,
) {
  return ['hr', 'policies', serverUrl, orgSlug, userId ?? '', status] as const;
}

export function hrAssetsQueryKey(serverUrl: string, orgSlug: string, userId: string | null) {
  return ['hr', 'assets', serverUrl, orgSlug, userId ?? ''] as const;
}

export function canOpenPeopleDocsSubTab(params: {
  role: OrgRole;
  profile: Pick<HrSelfProfile, 'linked' | 'managesDepartmentCount' | 'status'> | null | undefined;
  canOpenAttendance: boolean;
  canOpenTeam: boolean;
}): boolean {
  if (!canAccessHrSelfService(params.role)) return false;
  if (!params.profile) return false;
  if (params.role === 'owner' || params.role === 'admin') return true;
  if (params.canOpenAttendance && canAccessSelfDocsData({ role: params.role, profile: params.profile })) {
    return true;
  }
  if (params.canOpenTeam && canAccessTeamPeopleData({ role: params.role, profile: params.profile })) {
    return true;
  }
  return false;
}

export function canAccessTeamPeopleData(params: {
  role: OrgRole;
  profile: Pick<HrSelfProfile, 'linked' | 'managesDepartmentCount' | 'status'> | null | undefined;
}): boolean {
  if (!canAccessHrSelfService(params.role)) return false;
  if (params.role === 'owner' || params.role === 'admin') return true;
  if (!params.profile) return false;
  return (
    (params.profile.linked && params.profile.status === 'active') ||
    params.profile.managesDepartmentCount > 0
  );
}

export function canAccessSelfDocsData(params: {
  role: OrgRole;
  profile: Pick<HrSelfProfile, 'linked'> | null | undefined;
}): boolean {
  if (!canAccessHrSelfService(params.role)) return false;
  return params.profile?.linked === true;
}

export function resolveDefaultPeopleDocsSection(params: {
  initialEmployeeId?: string | null;
  canViewTeam: boolean;
  canViewSelfDocs: boolean;
}): PeopleDocsSection {
  if (params.initialEmployeeId?.trim() && params.canViewTeam) {
    return 'directory';
  }
  if (!params.canViewTeam && params.canViewSelfDocs) {
    return 'policies';
  }
  return 'directory';
}

export type PeopleDocsFailureReason =
  | HrActionFailureReason
  | 'absence-range-too-long'
  | 'invalid-date-range'
  | 'policy-not-found'
  | 'asset-not-found'
  | 'asset-already-cleared'
  | 'employee-erased'
  | 'validation'
  | 'conflict'
  | 'rate-limited';

export function classifyPeopleDocsError(error: unknown): {
  reason: PeopleDocsFailureReason;
  code: string | null;
  status: number | null;
  message: string;
} {
  const base = classifyHrActionError(error);
  if (
    base.reason === 'kernel-step-up' ||
    base.reason === 'auth' ||
    base.reason === 'module-disabled'
  ) {
    return base;
  }
  const { code, status, message } = readErrorCodeAndStatus(error);
  if (code === 'HR_ABSENCE_RANGE_TOO_LONG') {
    return { reason: 'absence-range-too-long', code, status, message };
  }
  if (code === 'HR_POLICY_ACK_NOT_FOUND') {
    return { reason: 'policy-not-found', code, status, message };
  }
  if (code === 'HR_ASSET_NOT_FOUND') {
    return { reason: 'asset-not-found', code, status, message };
  }
  if (code === 'HR_ASSET_ALREADY_CLEARED') {
    return { reason: 'asset-already-cleared', code, status, message };
  }
  if (code === 'HR_EMPLOYEE_ERASED') {
    return { reason: 'employee-erased', code, status, message };
  }
  if (code === 'RATE_LIMITED' || status === 429) {
    return { reason: 'rate-limited', code, status, message };
  }
  if (code === 'VALIDATION' || status === 422) {
    return { reason: 'validation', code, status, message };
  }
  if (status === 409) {
    return { reason: 'conflict', code, status, message };
  }
  return base;
}

export function peopleDocsFailureMessageKey(reason: PeopleDocsFailureReason): MessageKey {
  switch (reason) {
    case 'absence-range-too-long':
      return 'hr.peopleDocs.error.absenceRangeTooLong';
    case 'invalid-date-range':
      return 'hr.peopleDocs.error.invalidDateRange';
    case 'policy-not-found':
      return 'hr.peopleDocs.error.policyNotFound';
    case 'asset-not-found':
      return 'hr.peopleDocs.error.assetNotFound';
    case 'asset-already-cleared':
      return 'hr.peopleDocs.error.assetAlreadyCleared';
    case 'employee-erased':
      return 'hr.peopleDocs.error.employeeErased';
    case 'validation':
      return 'hr.peopleDocs.error.validation';
    case 'conflict':
      return 'hr.peopleDocs.error.conflict';
    case 'rate-limited':
      return 'hr.peopleDocs.error.rateLimited';
    case 'forbidden':
      return 'hr.peopleDocs.error.forbidden';
    case 'refused':
      return 'hr.peopleDocs.error.generic';
    default:
      return hrFailureMessageKey(reason);
  }
}

export interface SafeDirectoryCardModel {
  id: string;
  displayName: string;
  jobTitle: string | null;
  departmentId: string | null;
  departmentName: string | null;
  workEmail: string | null;
  tenureBucket: HrTenureBucket;
  isManager: boolean;
  highlighted: boolean;
}

export interface DirectoryDepartmentChoice {
  id: string;
  name: string;
  count: number;
}

/**
 * Projects ONLY non-sensitive directory fields onto the UI card model.
 * Explicitly strips any unexpected salary or sealed PII keys (CCCD/MST/bank/phone/address).
 */
export function toSafeDirectoryCard(
  member: HrTeamDirectoryMember,
  highlightedEmployeeId?: string | null,
): SafeDirectoryCardModel {
  const normalizedHighlight = highlightedEmployeeId?.trim().toLowerCase() || '';
  return {
    id: member.id,
    displayName: member.displayName,
    jobTitle: member.jobTitle ?? null,
    departmentId: member.departmentId ?? null,
    departmentName: member.departmentName ?? null,
    workEmail: member.workEmail ?? null,
    tenureBucket: member.tenureBucket,
    isManager: Boolean(member.isManager),
    highlighted: normalizedHighlight.length > 0 && member.id.toLowerCase() === normalizedHighlight,
  };
}

export function buildSafeDirectoryCards(
  items: readonly HrTeamDirectoryMember[],
  highlightedEmployeeId?: string | null,
): SafeDirectoryCardModel[] {
  const cards = items.map((member) => toSafeDirectoryCard(member, highlightedEmployeeId));
  const highlightedIndex = cards.findIndex((card) => card.highlighted);
  if (highlightedIndex <= 0) return cards;
  const target = cards[highlightedIndex];
  if (!target) return cards;
  return [target, ...cards.slice(0, highlightedIndex), ...cards.slice(highlightedIndex + 1)];
}

export function extractDirectoryDepartments(
  items: readonly Pick<HrTeamDirectoryMember, 'departmentId' | 'departmentName'>[],
): DirectoryDepartmentChoice[] {
  const byId = new Map<string, DirectoryDepartmentChoice>();
  for (const item of items) {
    if (!item.departmentId || !item.departmentName) continue;
    const existing = byId.get(item.departmentId);
    if (existing) {
      existing.count += 1;
    } else {
      byId.set(item.departmentId, {
        id: item.departmentId,
        name: item.departmentName,
        count: 1,
      });
    }
  }
  return [...byId.values()].sort((a, b) => {
    const cmp = a.name.localeCompare(b.name, 'vi');
    return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
  });
}

export function tenureBucketMessageKey(bucket: HrTenureBucket): MessageKey {
  switch (bucket) {
    case 'under_1y':
      return 'hr.peopleDocs.directory.tenure.under_1y';
    case '1_to_3y':
      return 'hr.peopleDocs.directory.tenure.1_to_3y';
    case '3_to_5y':
      return 'hr.peopleDocs.directory.tenure.3_to_5y';
    case '5y_plus':
      return 'hr.peopleDocs.directory.tenure.5y_plus';
    case 'unknown':
    default:
      return 'hr.peopleDocs.directory.tenure.unknown';
  }
}

export function parseLocalDateUtcMs(dateStr: string): number | null {
  const match = DATE_RE.exec(dateStr.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = Date.UTC(year, month - 1, day);
  const check = new Date(utc);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return utc;
}

export function addLocalDays(dateStr: string, deltaDays: number): string | null {
  const utc = parseLocalDateUtcMs(dateStr);
  if (utc === null || !Number.isFinite(deltaDays)) return null;
  return new Date(utc + Math.trunc(deltaDays) * DAY_MS).toISOString().slice(0, 10);
}

export function diffLocalCalendarDays(startOn: string, endOn: string): number | null {
  const startUtc = parseLocalDateUtcMs(startOn);
  const endUtc = parseLocalDateUtcMs(endOn);
  if (startUtc === null || endUtc === null) return null;
  return Math.round((endUtc - startUtc) / DAY_MS);
}

export function validateAbsenceRange(
  startOn: string,
  endOn: string,
):
  | { ok: true; startOn: string; endOn: string; spanDays: number }
  | { ok: false; reason: 'invalid-date-range' | 'absence-range-too-long' } {
  const cleanStart = startOn.trim();
  const cleanEnd = endOn.trim();
  const spanDays = diffLocalCalendarDays(cleanStart, cleanEnd);
  if (spanDays === null || spanDays < 0) {
    return { ok: false, reason: 'invalid-date-range' };
  }
  if (spanDays > HR_TEAM_ABSENCE_MAX_SPAN_DAYS) {
    return { ok: false, reason: 'absence-range-too-long' };
  }
  return { ok: true, startOn: cleanStart, endOn: cleanEnd, spanDays };
}

export function buildAbsenceWindow(
  anchorDate: string,
  spanDays: AbsenceWindowPresetDays | number,
): { startOn: string; endOn: string; spanDays: number } {
  const safeStart = parseLocalDateUtcMs(anchorDate) !== null ? anchorDate.trim() : vietnamTodayDate();
  const safeSpan = Math.min(
    HR_TEAM_ABSENCE_MAX_SPAN_DAYS,
    Math.max(0, Number.isFinite(spanDays) ? Math.trunc(spanDays) : 14),
  );
  const endOn = addLocalDays(safeStart, safeSpan) ?? safeStart;
  return { startOn: safeStart, endOn, spanDays: safeSpan };
}

function cleanOptionalId(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function cleanDirectorySearch(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replaceAll('\u0000', '').trim();
  if (!cleaned) return undefined;
  return cleaned.length <= HR_DIRECTORY_SEARCH_MAX
    ? cleaned
    : cleaned.slice(0, HR_DIRECTORY_SEARCH_MAX).trim() || undefined;
}

export function buildDirectoryAskInput(input?: {
  legalEntityId?: string | null;
  departmentId?: string | null;
  search?: string | null;
}): HrTeamDirectoryInput {
  const legalEntityId = cleanOptionalId(input?.legalEntityId);
  const departmentId = cleanOptionalId(input?.departmentId);
  const search = cleanDirectorySearch(input?.search);
  return {
    ...(legalEntityId ? { legalEntityId } : {}),
    ...(departmentId ? { departmentId } : {}),
    ...(search ? { search } : {}),
  };
}

export function buildAbsencesAskInput(input: {
  startOn: string;
  endOn: string;
  legalEntityId?: string | null;
  departmentId?: string | null;
}):
  | { ok: true; payload: HrTeamAbsencesInput }
  | { ok: false; reason: 'invalid-date-range' | 'absence-range-too-long' } {
  const checked = validateAbsenceRange(input.startOn, input.endOn);
  if (!checked.ok) return checked;
  const legalEntityId = cleanOptionalId(input.legalEntityId);
  const departmentId = cleanOptionalId(input.departmentId);
  return {
    ok: true,
    payload: {
      startOn: checked.startOn,
      endOn: checked.endOn,
      ...(legalEntityId ? { legalEntityId } : {}),
      ...(departmentId ? { departmentId } : {}),
    },
  };
}

export function buildSelfPolicyListInput(input?: {
  status?: PolicyFilter | HrPolicyAckStatus | null;
  limit?: number;
}): HrSelfPolicyListInput {
  const status =
    input?.status === 'pending' || input?.status === 'acknowledged' ? input.status : undefined;
  const rawLimit = input?.limit;
  const limit =
    rawLimit !== undefined && Number.isFinite(rawLimit)
      ? Math.min(200, Math.max(1, Math.trunc(rawLimit)))
      : HR_SELF_POLICY_LIST_LIMIT;
  return {
    ...(status ? { status } : {}),
    limit,
  };
}

export function buildSelfPolicyAcknowledgeInput(
  acknowledgementId: string,
): { ok: true; payload: HrSelfPolicyAcknowledgeInput } | { ok: false; reason: 'validation' } {
  const cleanId = cleanOptionalId(acknowledgementId);
  if (!cleanId) return { ok: false, reason: 'validation' };
  return { ok: true, payload: { acknowledgementId: cleanId } };
}

export function buildSelfAssetsListInput(): Record<string, never> {
  return {};
}

export function cleanAssetAckNote(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const stripped = raw.replaceAll('\u0000', '').trim();
  if (!stripped) return undefined;
  return stripped.length <= HR_ASSET_ACK_NOTE_MAX
    ? stripped
    : stripped.slice(0, HR_ASSET_ACK_NOTE_MAX).trim() || undefined;
}

export function buildSelfAssetAcknowledgeInput(input: {
  assetId: string;
  note?: string | null;
}): { ok: true; payload: HrSelfAssetAcknowledgeInput } | { ok: false; reason: 'validation' } {
  const assetId = cleanOptionalId(input.assetId);
  if (!assetId) return { ok: false, reason: 'validation' };
  const note = cleanAssetAckNote(input.note);
  return {
    ok: true,
    payload: {
      assetId,
      ...(note ? { note } : {}),
    },
  };
}

export function absenceSourceMessageKey(source: HrTeamAbsenceSource): MessageKey {
  return source === 'trip'
    ? 'hr.peopleDocs.absences.source.trip'
    : 'hr.peopleDocs.absences.source.leave';
}

export function policyStatusMessageKey(status: HrPolicyAckStatus): MessageKey {
  return status === 'acknowledged'
    ? 'hr.peopleDocs.policies.status.acknowledged'
    : 'hr.peopleDocs.policies.status.pending';
}

export function summarizePolicies(items: readonly HrSelfPolicyItem[]): {
  total: number;
  pendingCount: number;
  acknowledgedCount: number;
} {
  let pendingCount = 0;
  let acknowledgedCount = 0;
  for (const item of items) {
    if (item.status === 'pending') pendingCount += 1;
    else acknowledgedCount += 1;
  }
  return { total: items.length, pendingCount, acknowledgedCount };
}

export function canAcknowledgeAsset(
  asset: Pick<HrSelfAssetItem, 'status' | 'acknowledgedByEmployeeAt'>,
): boolean {
  return asset.status === 'assigned' && asset.acknowledgedByEmployeeAt === null;
}

export function summarizeAssets(items: readonly HrSelfAssetItem[]): {
  total: number;
  assignedCount: number;
  unacknowledgedCount: number;
  overdueCount: number;
} {
  let assignedCount = 0;
  let unacknowledgedCount = 0;
  let overdueCount = 0;
  for (const item of items) {
    if (item.status === 'assigned') assignedCount += 1;
    if (canAcknowledgeAsset(item)) unacknowledgedCount += 1;
    if (item.overdue) overdueCount += 1;
  }
  return {
    total: items.length,
    assignedCount,
    unacknowledgedCount,
    overdueCount,
  };
}

export function assetStatusBadgeTone(status: HrAssetStatus): 'info' | 'success' | 'warn' {
  if (status === 'returned') return 'success';
  if (status === 'lost_waived') return 'warn';
  return 'info';
}

export function assetStatusMessageKey(status: HrAssetStatus): MessageKey {
  switch (status) {
    case 'assigned':
      return 'hr.peopleDocs.assets.status.assigned';
    case 'returned':
      return 'hr.peopleDocs.assets.status.returned';
    case 'lost_waived':
      return 'hr.peopleDocs.assets.status.lost_waived';
  }
}
