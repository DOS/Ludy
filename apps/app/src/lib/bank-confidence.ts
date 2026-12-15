// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic confidence helpers for Bank Statement lines (#8838).
import type { BankLine, BankMatchGroups, BankMatchLine, ConfidenceReasonCode, ConfidenceTier } from '@ludy/kernel-contract';
import type { ConfidenceFilter } from './review.ts';

export interface BankLineConfidenceSummary {
  confidenceTier: ConfidenceTier;
  confidenceScore?: string | undefined;
  confidenceReasons: ConfidenceReasonCode[];
}

export function indexBankMatchConfidence(groups: BankMatchGroups | undefined): Map<string, BankMatchLine> {
  const map = new Map<string, BankMatchLine>();
  if (!groups) return map;
  for (const item of groups.clean) map.set(item.line.id, item);
  for (const item of groups.look) map.set(item.line.id, item);
  return map;
}

export function bankLineConfidenceOf(
  line: Pick<BankLine, 'id' | 'ambiguous' | 'state'>,
  matchByLine: ReadonlyMap<string, BankMatchLine>,
  groupsReady: boolean,
): BankLineConfidenceSummary | null {
  if (line.state.status !== 'open') return null;
  const matched = matchByLine.get(line.id);
  if (matched?.confidenceTier) {
    return {
      confidenceTier: matched.confidenceTier,
      confidenceScore: matched.confidenceScore,
      confidenceReasons: matched.confidenceReasons ?? [],
    };
  }
  if (!groupsReady) return null;
  return {
    confidenceTier: 'low',
    confidenceScore: '0.00',
    confidenceReasons: line.ambiguous ? ['bank_match_ambiguous', 'bank_match_none'] : ['bank_match_none'],
  };
}

export function filterBankLinesByConfidence<T extends Pick<BankLine, 'id' | 'ambiguous' | 'state'>>(
  lines: readonly T[],
  filter: ConfidenceFilter,
  matchByLine: ReadonlyMap<string, BankMatchLine>,
  groupsReady: boolean,
): T[] {
  if (filter === 'all') return [...lines];
  return lines.filter((line) => bankLineConfidenceOf(line, matchByLine, groupsReady)?.confidenceTier === filter);
}
