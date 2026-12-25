// SPDX-License-Identifier: AGPL-3.0-only
// The filter bar of the contacts screen as a Filter AST of the `crm.party` scope (CRM K4, #2228), and back. The bar edits
// the conditions it has a control for (search, kind, has an email, a phone, a tax code); any other condition of a saved
// view (created within N days, has an open deal) stays in `rest`, shown as a chip the person can remove, so opening a view
// and saving it again never drops a condition the bar cannot draw. No browser or API imports, so it is unit tested.
import {
  PARTY_LIFECYCLE_STAGES,
  SAVED_VIEW_SCOPES,
  TARGET_ACCOUNT_TIERS,
  type FilterAst,
  type FilterCondition,
  type PartyLifecycleStage,
  type SavedViewSort,
  type TargetAccountTier,
} from '@ludy/kernel-contract';

export type Tri = '' | 'yes' | 'no';
export type ContactKind = '' | 'organization' | 'person';
export type ContactLifecycleFilter = '' | PartyLifecycleStage;
export type ContactTargetTierFilter = '' | TargetAccountTier;

const LIFECYCLE_SET = new Set<string>(PARTY_LIFECYCLE_STAGES);
const TIER_SET = new Set<string>(TARGET_ACCOUNT_TIERS);

export interface ContactFilterState {
  search: string;
  kind: ContactKind;
  email: Tri;
  phone: Tri;
  taxCode: Tri;
  lifecycleStage: ContactLifecycleFilter;
  targetTier: ContactTargetTierFilter;
  loyaltyTier?: string;
  tag?: string;
  archived?: boolean;
  // Conditions the bar has no control for, kept as stored.
  rest: FilterCondition[];
}

export const EMPTY_CONTACT_FILTER: ContactFilterState = {
  search: '',
  kind: '',
  email: '',
  phone: '',
  taxCode: '',
  lifecycleStage: '',
  targetTier: '',
  loyaltyTier: '',
  tag: '',
  archived: false,
  rest: [],
};

const FLAGS = { has_email: 'email', has_phone: 'phone', has_tax_code: 'taxCode' } as const;

export function contactFilterToAst(state: ContactFilterState): FilterAst {
  const all: FilterCondition[] = [];
  const search = state.search.trim();
  if (search) all.push({ field: 'search', op: 'contains', value: search });
  if (state.kind) all.push({ field: 'kind', op: 'is', value: state.kind });
  for (const [field, key] of Object.entries(FLAGS)) {
    const value = state[key as 'email' | 'phone' | 'taxCode'];
    if (value) all.push({ field, op: 'is', value: value === 'yes' });
  }
  if (state.lifecycleStage) all.push({ field: 'lifecycle_stage', op: 'is', value: state.lifecycleStage });
  if (state.targetTier) all.push({ field: 'target_tier', op: 'is', value: state.targetTier });
  const loyaltyTier = (state.loyaltyTier ?? '').trim();
  if (loyaltyTier) all.push({ field: 'loyalty_tier', op: 'is', value: loyaltyTier });
  const tag = (state.tag ?? '').trim();
  if (tag) all.push({ field: 'tag', op: 'is', value: tag });
  if (state.archived === true) all.push({ field: 'archived', op: 'is', value: true });
  return { v: 1, all: [...all, ...state.rest] };
}

export function astToContactFilter(ast: FilterAst): ContactFilterState {
  const state: ContactFilterState = { ...EMPTY_CONTACT_FILTER, rest: [] };
  for (const c of ast.all) {
    if (c.field === 'search' && c.op === 'contains' && typeof c.value === 'string' && state.search === '') state.search = c.value;
    else if (c.field === 'kind' && c.op === 'is' && (c.value === 'organization' || c.value === 'person') && state.kind === '') state.kind = c.value;
    else if (c.field === 'lifecycle_stage' && c.op === 'is' && typeof c.value === 'string' && LIFECYCLE_SET.has(c.value) && state.lifecycleStage === '') {
      state.lifecycleStage = c.value as PartyLifecycleStage;
    } else if (c.field === 'target_tier' && c.op === 'is' && typeof c.value === 'string' && TIER_SET.has(c.value) && state.targetTier === '') {
      state.targetTier = c.value as TargetAccountTier;
    } else if (c.field === 'loyalty_tier' && c.op === 'is' && typeof c.value === 'string' && c.value.trim() !== '' && (state.loyaltyTier ?? '') === '') {
      state.loyaltyTier = c.value.trim();
    } else if (c.field === 'tag' && c.op === 'is' && typeof c.value === 'string' && c.value.trim() !== '' && (state.tag ?? '') === '') {
      state.tag = c.value.trim();
    } else if (c.field === 'archived' && c.op === 'is' && c.value === true && !state.archived) {
      state.archived = true;
    } else if (c.field in FLAGS && c.op === 'is' && typeof c.value === 'boolean') {
      const key = FLAGS[c.field as keyof typeof FLAGS];
      if (state[key] === '') state[key] = c.value ? 'yes' : 'no';
      else state.rest.push(c);
    } else state.rest.push(c);
  }
  return state;
}

// The sorts the contacts screen offers, as `field:dir` option values; the empty value is the list's own order (by name).
export const CONTACT_SORT_OPTIONS = SAVED_VIEW_SCOPES['crm.party'].sortable.flatMap((field) => [`${field}:asc`, `${field}:desc`]);

export function sortValue(sort: SavedViewSort | null | undefined): string {
  return sort ? `${sort.field}:${sort.dir}` : '';
}

export function sortOfValue(value: string): SavedViewSort | null {
  const [field, dir] = value.split(':');
  return field && (dir === 'asc' || dir === 'desc') && CONTACT_SORT_OPTIONS.includes(value) ? { field, dir } : null;
}
