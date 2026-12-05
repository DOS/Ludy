// SPDX-License-Identifier: AGPL-3.0-only
// The provider ids of other modules' connections, which share the channel layer with Social's channels but are not Social channels (#6567, follow-up of #6563). ONE list of prefixes, so the places that ask
// "is this a Social channel?" cannot drift: the SQL patterns of the channel lists and counts (attention-inbox.ts) and the JS check of Social's notification dispatch (notifications.ts) are both built from it.
// Prefixes only: the ad platforms (AD_PROVIDERS), the Inbox's `email` connection and GitHub's own ids are told apart by their own lists beside it.
export const OTHER_MODULE_PROVIDER_PREFIXES = ['bank_', 'einvoice_', 'marketplace_', 'accounting_', 'github_'] as const;

// Of those, the connections whose "channel expired" Social does NOT tell: Social's notice opens its Channels screen, which lists none of them, so it would only mislead. A bank feed and an e-invoice
// provider are told by finance's own notice (finance.connection_attention, #6549, #6564); an accounting integration (MISA AMIS) never was a Social channel. `marketplace_` is left out on purpose: nobody else
// tells a marketplace seller account yet, so Social's notice stays until the marketplace slice (after #2522) adds finance's own and takes `marketplace_` off Social's path in the same change.
export const NOT_TOLD_BY_SOCIAL_PREFIXES = ['bank_', 'einvoice_', 'accounting_'] as const satisfies readonly (typeof OTHER_MODULE_PROVIDER_PREFIXES)[number][];

// A prefix as a SQL LIKE pattern (`\_` is a literal underscore).
export const likePattern = (prefix: string): string => `${prefix.replaceAll('_', '\\_')}%`;
