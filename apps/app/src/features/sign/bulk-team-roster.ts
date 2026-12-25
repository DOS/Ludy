// SPDX-License-Identifier: AGPL-3.0-only
// Pure workspace team roster filtering, selection, deduplication, and Bulk Send draft-row mapping (#12485, Wave 43B Slice 134).
import { SIGN_BULK_MAX_RECIPIENTS, sanitizeBulkSingleLineText } from '@ludy/kernel-contract';
import type { BulkDraftRowInput } from '../../lib/sign-bulk-csv.ts';

export const BULK_TEAM_ROLES = ['owner', 'admin', 'member', 'viewer'] as const;
export type BulkTeamMemberRole = (typeof BULK_TEAM_ROLES)[number];
export type BulkTeamRoleFilter = 'all' | BulkTeamMemberRole;

export interface BulkTeamMemberCandidate {
  readonly userId: string;
  readonly email: string;
  readonly displayName: string | null;
  readonly role: BulkTeamMemberRole;
}

export interface NormalizedTeamRoster {
  readonly members: readonly BulkTeamMemberCandidate[];
  readonly skippedDuplicateUserIds: number;
  readonly skippedDuplicateEmails: number;
}

export interface TeamRosterFilter {
  readonly role: BulkTeamRoleFilter;
  readonly search: string;
}

export type TeamRosterSelectionAction =
  | 'select_all_active'
  | 'select_filtered'
  | 'clear_filtered'
  | 'clear_all'
  | 'toggle';

export interface SelectTeamRosterIdsInput {
  readonly allMembers: readonly BulkTeamMemberCandidate[];
  readonly filteredMembers: readonly BulkTeamMemberCandidate[];
  readonly selectedIds: readonly string[];
  readonly action: TeamRosterSelectionAction;
  readonly targetUserId?: string | undefined;
  readonly maxRecipients?: number | undefined;
}

export interface SelectTeamRosterIdsResult {
  readonly selectedIds: string[];
  readonly capped: boolean;
  readonly skippedOverCap: number;
}

export interface BuildTeamBulkDraftRowsInput {
  readonly members: readonly BulkTeamMemberCandidate[];
  readonly selectedIds: readonly string[];
  readonly mergeOverrides?: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined;
  readonly trimmedIds?: readonly string[] | undefined;
  readonly maxRecipients?: number | undefined;
}

export interface BuildTeamBulkDraftRowsResult {
  readonly rows: BulkDraftRowInput[];
  readonly rowUserIds: string[];
  readonly omittedOverCap: number;
  readonly skippedDuplicateEmails: number;
}

function resolveCap(maxRecipients?: number): number {
  if (typeof maxRecipients !== 'number' || !Number.isFinite(maxRecipients)) {
    return SIGN_BULK_MAX_RECIPIENTS;
  }
  const floored = Math.floor(maxRecipients);
  return Math.max(1, Math.min(SIGN_BULK_MAX_RECIPIENTS, floored));
}

export function normalizeTeamSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .trim();
}

export function normalizeTeamMemberEmail(email: string): string {
  return sanitizeBulkSingleLineText(email).toLowerCase();
}

export function resolveTeamMemberDisplayName(member: BulkTeamMemberCandidate, trim = false): string {
  const rawName = member.displayName ?? '';
  const cleanedName = sanitizeBulkSingleLineText(rawName);
  if (cleanedName) {
    return trim ? cleanedName : rawName;
  }
  const cleanedEmail = sanitizeBulkSingleLineText(member.email);
  if (!cleanedEmail) return '';
  const atIndex = cleanedEmail.indexOf('@');
  if (atIndex > 0) {
    return cleanedEmail.slice(0, atIndex);
  }
  return cleanedEmail;
}

export function normalizeTeamMembers(
  members: readonly BulkTeamMemberCandidate[],
): NormalizedTeamRoster {
  const seenUserIds = new Set<string>();
  const seenEmails = new Set<string>();
  const deduped: BulkTeamMemberCandidate[] = [];
  let skippedDuplicateUserIds = 0;
  let skippedDuplicateEmails = 0;

  for (const member of members) {
    if (!member.userId) continue;
    if (seenUserIds.has(member.userId)) {
      skippedDuplicateUserIds += 1;
      continue;
    }
    const normalizedEmail = normalizeTeamMemberEmail(member.email);
    if (normalizedEmail && seenEmails.has(normalizedEmail)) {
      skippedDuplicateEmails += 1;
      continue;
    }
    seenUserIds.add(member.userId);
    if (normalizedEmail) {
      seenEmails.add(normalizedEmail);
    }
    deduped.push(member);
  }

  return {
    members: deduped,
    skippedDuplicateUserIds,
    skippedDuplicateEmails,
  };
}

export function countTeamMembersByRole(
  members: readonly BulkTeamMemberCandidate[],
): Record<BulkTeamRoleFilter, number> {
  const counts: Record<BulkTeamRoleFilter, number> = {
    all: members.length,
    owner: 0,
    admin: 0,
    member: 0,
    viewer: 0,
  };
  for (const member of members) {
    if (Object.hasOwn(counts, member.role)) {
      counts[member.role] += 1;
    }
  }
  return counts;
}

export function filterTeamMembers(
  members: readonly BulkTeamMemberCandidate[],
  filter: TeamRosterFilter,
): BulkTeamMemberCandidate[] {
  const normalizedQuery = normalizeTeamSearchText(filter.search);
  return members.filter((member) => {
    if (filter.role !== 'all' && member.role !== filter.role) {
      return false;
    }
    if (!normalizedQuery) return true;
    const nameMatch = normalizeTeamSearchText(member.displayName ?? '').includes(normalizedQuery);
    const emailMatch = normalizeTeamSearchText(member.email).includes(normalizedQuery);
    const roleMatch = member.role.includes(normalizedQuery);
    return nameMatch || emailMatch || roleMatch;
  });
}

export function selectTeamRosterIds(input: SelectTeamRosterIdsInput): SelectTeamRosterIdsResult {
  const cap = resolveCap(input.maxRecipients);
  const memberById = new Map(input.allMembers.map((m) => [m.userId, m]));

  if (input.action === 'clear_all') {
    return { selectedIds: [], capped: false, skippedOverCap: 0 };
  }

  if (input.action === 'clear_filtered') {
    const filteredSet = new Set(input.filteredMembers.map((m) => m.userId));
    return {
      selectedIds: input.selectedIds.filter((id) => memberById.has(id) && !filteredSet.has(id)),
      capped: false,
      skippedOverCap: 0,
    };
  }

  const next: string[] = [];
  const nextSet = new Set<string>();
  const nextEmails = new Set<string>();

  const tryAdd = (userId: string): 'added' | 'duplicate' | 'capped' => {
    const member = memberById.get(userId);
    if (!member || nextSet.has(userId)) return 'duplicate';
    const normEmail = normalizeTeamMemberEmail(member.email);
    if (normEmail && nextEmails.has(normEmail)) return 'duplicate';
    if (next.length >= cap) return 'capped';
    next.push(userId);
    nextSet.add(userId);
    if (normEmail) nextEmails.add(normEmail);
    return 'added';
  };

  if (input.action === 'select_all_active') {
    let skippedOverCap = 0;
    for (const member of input.allMembers) {
      const outcome = tryAdd(member.userId);
      if (outcome === 'capped') skippedOverCap += 1;
    }
    return {
      selectedIds: next,
      capped: skippedOverCap > 0,
      skippedOverCap,
    };
  }

  // Preserve valid existing selection first for 'select_filtered' and 'toggle'.
  for (const existingId of input.selectedIds) {
    tryAdd(existingId);
  }

  if (input.action === 'toggle') {
    const targetId = input.targetUserId;
    if (!targetId || !memberById.has(targetId)) {
      return { selectedIds: next, capped: false, skippedOverCap: 0 };
    }
    if (nextSet.has(targetId)) {
      return {
        selectedIds: next.filter((id) => id !== targetId),
        capped: false,
        skippedOverCap: 0,
      };
    }
    const outcome = tryAdd(targetId);
    return {
      selectedIds: next,
      capped: outcome === 'capped',
      skippedOverCap: outcome === 'capped' ? 1 : 0,
    };
  }

  // 'select_filtered'
  let skippedOverCap = 0;
  for (const member of input.filteredMembers) {
    const outcome = tryAdd(member.userId);
    if (outcome === 'capped') skippedOverCap += 1;
  }
  return {
    selectedIds: next,
    capped: skippedOverCap > 0,
    skippedOverCap,
  };
}

export function buildTeamBulkDraftRows(
  input: BuildTeamBulkDraftRowsInput,
): BuildTeamBulkDraftRowsResult {
  const cap = resolveCap(input.maxRecipients);
  const memberById = new Map(input.members.map((m) => [m.userId, m]));
  const trimmedSet = new Set(input.trimmedIds ?? []);
  const seenUserIds = new Set<string>();
  const seenEmails = new Set<string>();

  const rows: BulkDraftRowInput[] = [];
  const rowUserIds: string[] = [];
  let omittedOverCap = 0;
  let skippedDuplicateEmails = 0;

  for (const userId of input.selectedIds) {
    if (seenUserIds.has(userId)) continue;
    const member = memberById.get(userId);
    if (!member) continue;
    seenUserIds.add(userId);

    const normalizedEmail = normalizeTeamMemberEmail(member.email);
    if (normalizedEmail && seenEmails.has(normalizedEmail)) {
      skippedDuplicateEmails += 1;
      continue;
    }

    if (rows.length >= cap) {
      omittedOverCap += 1;
      continue;
    }

    if (normalizedEmail) {
      seenEmails.add(normalizedEmail);
    }

    const shouldTrim = trimmedSet.has(userId);
    const overrides =
      input.mergeOverrides && Object.hasOwn(input.mergeOverrides, userId)
        ? input.mergeOverrides[userId]
        : undefined;

    rows.push({
      rowIndex: rows.length + 1,
      name: resolveTeamMemberDisplayName(member, shouldTrim),
      email: shouldTrim ? sanitizeBulkSingleLineText(member.email) : member.email,
      phone: '',
      crmPartyId: null,
      mergeValues: overrides ? { ...overrides } : {},
      rawCells: { role: member.role },
    });
    rowUserIds.push(userId);
  }

  return {
    rows,
    rowUserIds,
    omittedOverCap,
    skippedDuplicateEmails,
  };
}
