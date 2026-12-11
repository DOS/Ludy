// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for grouping and filtering signer progress rows by responsible staff member (Wave 11 / Package AN / Slice 56, #8072).
import type { SignSignerProgressItem } from '@ludy/kernel-contract';

export const SIGNER_PROGRESS_STAFF_ALL = 'all';
const SIGNER_PROGRESS_STAFF_SYSTEM = '__system__';

export interface SignerProgressStaffSummary {
  staffKey: string;
  staffId: string | null;
  displayName: string;
  totalPending: number;
  urgentCount: number;
  remindableCount: number;
}

function resolveStaffKey(createdBy: string | null | undefined): string {
  const trimmed = createdBy?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : SIGNER_PROGRESS_STAFF_SYSTEM;
}

/**
 * Groups signer progress items by responsible staff member (`createdBy ?? '__system__'`),
 * returning a deterministic list sorted by urgentCount desc, totalPending desc, displayName asc.
 */
export function summarizeSignerProgressByStaff(
  items: readonly SignSignerProgressItem[],
  fallbackLabel: string,
): SignerProgressStaffSummary[] {
  const byStaff = new Map<string, SignerProgressStaffSummary>();

  for (const item of items) {
    const staffKey = resolveStaffKey(item.createdBy);
    const staffId = staffKey === SIGNER_PROGRESS_STAFF_SYSTEM ? null : staffKey;
    const resolvedName = item.createdByName?.trim() || fallbackLabel;
    const isUrgent = item.bucket === 'expiring_soon' || item.bucket === 'opened_not_signed';
    const isRemindable = !item.autoPaused;

    const existing = byStaff.get(staffKey);
    if (existing) {
      existing.totalPending += 1;
      if (isUrgent) existing.urgentCount += 1;
      if (isRemindable) existing.remindableCount += 1;
      if (existing.displayName === fallbackLabel && item.createdByName?.trim()) {
        existing.displayName = item.createdByName.trim();
      }
    } else {
      byStaff.set(staffKey, {
        staffKey,
        staffId,
        displayName: resolvedName,
        totalPending: 1,
        urgentCount: isUrgent ? 1 : 0,
        remindableCount: isRemindable ? 1 : 0,
      });
    }
  }

  return Array.from(byStaff.values()).sort((a, b) => {
    if (a.urgentCount !== b.urgentCount) return b.urgentCount - a.urgentCount;
    if (a.totalPending !== b.totalPending) return b.totalPending - a.totalPending;
    if (a.staffKey === SIGNER_PROGRESS_STAFF_SYSTEM && b.staffKey !== SIGNER_PROGRESS_STAFF_SYSTEM) return 1;
    if (b.staffKey === SIGNER_PROGRESS_STAFF_SYSTEM && a.staffKey !== SIGNER_PROGRESS_STAFF_SYSTEM) return -1;
    return a.displayName.localeCompare(b.displayName);
  });
}

/**
 * Filters signer progress items by selected staff key:
 * - `'all'` returns all items
 * - `'__system__'` returns items where `createdBy` is null or undefined
 * - any other key matches `item.createdBy === selectedStaffKey`
 */
export function filterSignerProgressByStaff(
  items: readonly SignSignerProgressItem[],
  selectedStaffKey: string,
): SignSignerProgressItem[] {
  if (selectedStaffKey === SIGNER_PROGRESS_STAFF_ALL) {
    return [...items];
  }
  if (selectedStaffKey === SIGNER_PROGRESS_STAFF_SYSTEM) {
    return items.filter((item) => !item.createdBy || item.createdBy.trim().length === 0);
  }
  return items.filter((item) => item.createdBy === selectedStaffKey);
}
