// SPDX-License-Identifier: AGPL-3.0-only
// The provider ids of other modules' connections, which share the channel layer (ludy_kernel.channel_connection) with Social's channels and the Inbox's messaging channels but are not Social channels
// (#6567, #6687). ONE list of prefixes, so every place that asks "is this a Social channel?" cannot drift: the kernel's channel list (kernel.channel.list, packages/kernel/src/channels.ts) and Social's
// channel lists and counts (modules/social/src/attention-inbox.ts) both build their filters from it. Prefixes only: the ad platforms (AD_PROVIDERS), the Inbox's `email` connection and WhatsApp's messaging-only
// channel are told apart by their own checks beside it.
// - bank_: a bank feed's connection (ADR-0039): the finance module's, listed with its accounts by finance.bank_feed.accounts.
// - einvoice_: an e-invoice provider's (ADR-0044): its external account id holds the seller's tax code and the legal entity, which only the finance module's list shows, to the members of that entity.
// - marketplace_: a marketplace seller account's (ADR-0045 point 7): its external account id names the legal entity, which only the finance module's list shows.
// - accounting_: an accounting software connection's (#3875): the finance module lists it; the entity it is for is in its external account id.
// - github_: a Projects GitHub App or PAT connection (ADR-0060, #5158): configured under Project Settings -> GitHub, never Social or the Inbox.
// - gitlab_: a Projects GitLab.com PAT connection (#7031): configured under Project Settings -> Git, never Social or the Inbox.
// - bitbucket_: a Projects Bitbucket Cloud token connection (#7031): configured under Project Settings -> Git, never Social or the Inbox.
// - shipping_: a CRM shipping carrier connection (#6823, e.g. shipping_ghn): configured on sales orders, never Social or the Inbox.
// - gdt_: an opt-in GDT e-invoice tax portal credential (Wave 36-2, #13684): strictly scoped per legal entity inside Finance portal sync, never Social or the Inbox.
export const OTHER_MODULE_PROVIDER_PREFIXES = ['bank_', 'einvoice_', 'marketplace_', 'accounting_', 'github_', 'gitlab_', 'bitbucket_', 'shipping_', 'gdt_'] as const;

// A prefix as a SQL LIKE pattern (`\_` is a literal underscore).
export const likePattern = (prefix: string): string => `${prefix.replaceAll('_', '\\_')}%`;
