// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for staff advance settlement candidate selection (#6927, slice 2).
// Nothing here reads the database or calls a model. Money arithmetic uses decimal.js.
import { ADVANCE_SETTLE_SELECTED_MAX, type AdvanceSettleCandidate, type AdvanceSettleMatchReason } from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { canonical } from './money.ts';

export interface CandidateAttributionFlags {
  namedParty: boolean;
  uploader: boolean;
  creator: boolean;
}

/** Deterministic attribution priority: direct named party, then file uploader, then document creator. */
export function classifyAdvanceMatchReason(flags: CandidateAttributionFlags): AdvanceSettleMatchReason | null {
  if (flags.namedParty) return 'named_party';
  if (flags.uploader) return 'uploader';
  if (flags.creator) return 'creator';
  return null;
}

/** Collapse whitespace and bound a purchase line description for display and AI context (O(n)). */
export function compactAdvanceSummary(raw: string | null | undefined, maxLen = 200): string {
  if (!raw) return '';
  let out = '';
  let prevSpace = true;
  for (let i = 0; i < raw.length && out.length < maxLen; i++) {
    const ch = raw[i] as string;
    const code = raw.charCodeAt(i);
    if (code <= 32 || code === 127) {
      if (!prevSpace) {
        out += ' ';
        prevSpace = true;
      }
      continue;
    }
    out += ch;
    prevSpace = false;
  }
  return out.trim();
}

export interface SelectedBatchResult {
  selectedIds: string[];
  total: string;
  droppedUnknown: number;
  droppedOverCap: number;
  droppedOverLimit: number;
}

/**
 * Deterministically filter proposed document IDs against the closed candidate list and open 141 balance.
 * Rejects unknown IDs, deduplicates, caps count at ADVANCE_SETTLE_SELECTED_MAX, and guarantees sum <= openBalance.
 */
export function selectDocumentsWithinCap(
  candidates: readonly Pick<AdvanceSettleCandidate, 'documentId' | 'total'>[],
  requestedIds: readonly string[],
  openBalance: string,
): SelectedBatchResult {
  const byId = new Map<string, Pick<AdvanceSettleCandidate, 'documentId' | 'total'>>();
  for (const c of candidates) {
    byId.set(c.documentId.toLowerCase(), c);
  }
  const cap: InstanceType<typeof Decimal> = new Decimal(openBalance);
  let sum: InstanceType<typeof Decimal> = new Decimal(0);
  const seen = new Set<string>();
  const selectedIds: string[] = [];
  let droppedUnknown = 0;
  let droppedOverCap = 0;
  let droppedOverLimit = 0;

  for (const rawId of requestedIds) {
    const key = rawId.trim().toLowerCase();
    if (key === '') {
      droppedUnknown++;
      continue;
    }
    if (seen.has(key)) continue;
    const cand = byId.get(key);
    if (!cand) {
      droppedUnknown++;
      continue;
    }
    if (selectedIds.length >= ADVANCE_SETTLE_SELECTED_MAX) {
      droppedOverLimit++;
      continue;
    }
    const amt: InstanceType<typeof Decimal> = new Decimal(cand.total);
    if (!amt.isFinite() || !amt.greaterThan(0)) {
      droppedUnknown++;
      continue;
    }
    if (sum.plus(amt).greaterThan(cap)) {
      droppedOverCap++;
      continue;
    }
    seen.add(key);
    sum = sum.plus(amt);
    selectedIds.push(cand.documentId);
  }

  return {
    selectedIds,
    total: canonical(sum),
    droppedUnknown,
    droppedOverCap,
    droppedOverLimit,
  };
}
