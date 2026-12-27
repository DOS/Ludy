// SPDX-License-Identifier: AGPL-3.0-only
// URL search param parsing for the Email Marketing screen (?tab=). No React imports, so it is unit tested.

export const EMAIL_TABS = [
  'campaigns',
  'sequences',
  'journeys',
  'audiences',
  'contacts',
  'templates',
  'topics',
  'import',
  'domains',
  'messages',
  'api',
] as const;

export type EmailTab = (typeof EMAIL_TABS)[number];

export const DEFAULT_EMAIL_TAB: EmailTab = 'campaigns';

export interface EmailSearch {
  tab?: EmailTab;
}

export function parseEmailSearch(search: Record<string, unknown>): EmailSearch {
  if (typeof search.tab === 'string' && (EMAIL_TABS as readonly string[]).includes(search.tab)) {
    return { tab: search.tab as EmailTab };
  }
  return {};
}
