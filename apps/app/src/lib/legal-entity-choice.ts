// The legal entity the finance screens work in (issue #1486, the screens of #1280). One choice per org, kept in this
// browser, made in the app shell's switcher and read by every finance screen. The server decides what the caller may
// see (le_scope); the choice only picks among the entities it answered, and falls back when the kept one is gone.
import { useSyncExternalStore } from 'react';
import { readMigratedItem, writeMigratedItem } from './storage-migrate.ts';
import { parseOrgPathname } from './org-path.ts';

export interface VisibleEntity {
  id: string;
  name: string;
  isDefault: boolean;
  kind?: string;
}

// Effective fiscal year end month for the selected legal entity: household entities always follow calendar month 12.
export function effectiveFiscalYearEndMonth(
  entities: readonly VisibleEntity[] | undefined,
  legalEntityId: string | null | undefined,
  profileFiscalYearEndMonth: number | undefined,
): number {
  const chosen = entities?.find((e) => e.id === legalEntityId) ?? entities?.find((e) => e.isDefault) ?? entities?.[0];
  return chosen?.kind === 'household' ? 12 : (profileFiscalYearEndMonth ?? 12);
}

// The screens that work in one entity: the finance books (the tax portal's purchase list and recurring sales invoices
// under `sales-invoices/recurring` among them), the Overview (the VAT return filed per entity) and Settings (the learned
// account rules per entity). The switcher shows on these only.
const ENTITY_SCREENS: ReadonlySet<string> = new Set(['accounting', 'documents', 'journal', 'vouchers', 'bank', 'fixed-assets', 'budgets', 'ledger', 'vat', 'portal-invoices', 'customers', 'payment-reminders', 'sales-invoices', 'stock', 'marketplace', 'overview', 'settings']);

// Whether a path (/<slug>/<screen>/... or legacy /<slug>/<screen>/...) is one of the screens that work in one entity.
export function isEntityPath(pathname: string): boolean {
  const parsed = parseOrgPathname(pathname);
  const screen = parsed?.segments[0];
  return screen !== undefined && ENTITY_SCREENS.has(screen);
}

// The entity to work in: the kept one while the caller still sees it, else the default entity, else the first one
// seen; null when the caller sees none.
export function chooseEntity(entities: readonly VisibleEntity[], kept: string | null): string | null {
  if (kept && entities.some((e) => e.id === kept)) return kept;
  return (entities.find((e) => e.isDefault) ?? entities[0])?.id ?? null;
}

// The entity the Inbox list shows beside a proposal (#1543), only to a caller who sees several: the one the list gives
// (its revision's, else the proposal's own since #1764), else, for an older row that gives none, the default one. Nothing for an entity the caller does not see: with the default out of sight, approval
// refuses to guess (LEGAL_ENTITY_REQUIRED), so neither does the list.
export function listedEntity(entities: readonly VisibleEntity[], legalEntityId: string | null, postsToDefault: boolean): VisibleEntity | null {
  if (entities.length < 2) return null;
  if (legalEntityId === null) return postsToDefault ? (entities.find((e) => e.isDefault) ?? null) : null;
  return entities.find((e) => e.id === legalEntityId) ?? null;
}

// The query string of an /api/export download: its own parameters, and the chosen entity's legalEntityId when there
// is one (the server answers for the default entity without it).
export function exportQuery(params: Record<string, string>, legalEntityId: string | undefined): URLSearchParams {
  const query = new URLSearchParams(params);
  if (legalEntityId) query.set('legalEntityId', legalEntityId);
  return query;
}

// The kept choice per org. Browser storage may be missing or refuse (a private window): the choice then lasts for the
// page's life only.
const memory = new Map<string, string>();
const listeners = new Set<() => void>();
const storageKey = (slug: string) => `ludy.legalEntity.${slug}`;
const legacyStorageKey = (slug: string) => `crove.legalEntity.${slug}`;

export function keptEntity(slug: string): string | null {
  try {
    const stored = readMigratedItem(window.localStorage, storageKey(slug), legacyStorageKey(slug));
    if (stored) return stored;
  } catch {
    // Storage refused: fall through to the page's own memory.
  }
  return memory.get(slug) ?? null;
}

export function keepEntity(slug: string, id: string): void {
  memory.set(slug, id);
  try {
    writeMigratedItem(window.localStorage, storageKey(slug), legacyStorageKey(slug), id);
  } catch {
    // Kept in memory only.
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useKeptEntity(slug: string): string | null {
  return useSyncExternalStore(
    subscribe,
    () => keptEntity(slug),
    () => null,
  );
}
