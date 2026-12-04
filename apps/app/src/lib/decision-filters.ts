// SPDX-License-Identifier: AGPL-3.0-only
// The filters of the decision register (Meetings #6257) and what they ask the server: kept apart from the screen so the rule is one pure function.
import { DECISIONS_PAGE_DEFAULT, type DecisionAskInput, type DecisionRegisterInput } from '@ludy/kernel-contract';

export interface Filters {
  q: string;
  seriesId: string;
  dealId: string;
  projectId: string;
  from: string;
  to: string;
}
export type ScopeFilters = Pick<Filters, 'seriesId' | 'dealId' | 'projectId' | 'from' | 'to'>;
export const NO_FILTERS: Filters = { q: '', seriesId: '', dealId: '', projectId: '', from: '', to: '' };

// Only the active scope filters, shared by the register list and "Hỏi Vy về các quyết định".
export function decisionScope(filters: ScopeFilters): Omit<DecisionAskInput, 'question'> {
  return {
    ...(filters.seriesId !== '' ? { seriesId: filters.seriesId } : {}),
    ...(filters.dealId !== '' ? { dealId: filters.dealId } : {}),
    ...(filters.projectId !== '' ? { projectId: filters.projectId } : {}),
    ...(filters.from !== '' ? { from: filters.from } : {}),
    ...(filters.to !== '' ? { to: filters.to } : {}),
  };
}

// What the server is asked: only the filters that are set, so an empty box is no filter.
export function decisionInput(filters: Filters, page: number): DecisionRegisterInput {
  return {
    ...(filters.q.trim() !== '' ? { q: filters.q.trim() } : {}),
    ...decisionScope(filters),
    limit: DECISIONS_PAGE_DEFAULT,
    offset: page * DECISIONS_PAGE_DEFAULT,
  };
}
