// SPDX-License-Identifier: AGPL-3.0-only
// Pure helpers for External Accountant Period Review & Query Hub (Wave 25-6, issue #12905).
import type {
  PeriodReviewQueryRow,
  PeriodReviewQueryStatusContract,
} from '@ludy/kernel-contract';

export type PeriodReviewQueryFilter = 'all' | PeriodReviewQueryStatusContract;

export function filterPeriodReviewQueries(
  queries: readonly PeriodReviewQueryRow[],
  filter: PeriodReviewQueryFilter,
): PeriodReviewQueryRow[] {
  if (filter === 'all') return [...queries];
  return queries.filter((q) => q.status === filter);
}
