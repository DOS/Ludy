// SPDX-License-Identifier: AGPL-3.0-only
// What Social's notification dispatch needs about other modules' connections (#6567, #6687). The list of their provider prefixes itself, OTHER_MODULE_PROVIDER_PREFIXES, is in @ludy/kernel-contract
// (channel-providers.ts) and is the one list the kernel's channel list and Social's channel lists are built from, so they cannot drift.
import type { OTHER_MODULE_PROVIDER_PREFIXES } from '@ludy/kernel-contract';

// Of those, the connections whose "channel expired" Social does NOT tell: Social's notice opens its Channels screen, which lists none of them, so it would only mislead. A bank feed and an e-invoice
// provider are told by finance's own notice (finance.connection_attention, #6549, #6564); an accounting integration (MISA AMIS) never was a Social channel. `marketplace_` is left out on purpose: nobody else
// tells a marketplace seller account yet, so Social's notice stays until the marketplace slice (after #2522) adds finance's own and takes `marketplace_` off Social's path in the same change.
export const NOT_TOLD_BY_SOCIAL_PREFIXES = ['bank_', 'einvoice_', 'accounting_', 'shipping_', 'gdt_'] as const satisfies readonly (typeof OTHER_MODULE_PROVIDER_PREFIXES)[number][];
