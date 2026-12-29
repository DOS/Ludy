// SPDX-License-Identifier: AGPL-3.0-only
// The one list of other modules' provider prefixes (#6567, now in @ludy/kernel-contract, #6687): the channel lists and the notification dispatch are built from it, so they cannot drift.
import { describe, expect, it } from 'vitest';
import { likePattern, OTHER_MODULE_PROVIDER_PREFIXES } from '@ludy/kernel-contract';
import { NOT_TOLD_BY_SOCIAL_PREFIXES } from '../src/other-module-providers.ts';

describe('other modules\' provider prefixes (#6567)', () => {
  it('writes each prefix as a LIKE pattern with a literal underscore, as the channel lists always did', () => {
    expect(OTHER_MODULE_PROVIDER_PREFIXES.map(likePattern)).toEqual(['bank\\_%', 'einvoice\\_%', 'marketplace\\_%', 'accounting\\_%', 'github\\_%', 'gitlab\\_%', 'bitbucket\\_%', 'shipping\\_%', 'gdt\\_%']);
  });

  it('tells no Social notice for a bank feed, an e-invoice provider, an accounting (MISA AMIS) connection, shipping, or GDT portal credentials, and keeps marketplace_ on Social\'s path until finance tells it', () => {
    expect([...NOT_TOLD_BY_SOCIAL_PREFIXES]).toEqual(['bank_', 'einvoice_', 'accounting_', 'shipping_', 'gdt_']);
    expect(NOT_TOLD_BY_SOCIAL_PREFIXES).not.toContain('marketplace_');
  });

  it('only skips prefixes that are also left off the Social channel lists, so the two checks agree except where it is on purpose', () => {
    const lists = new Set<string>(OTHER_MODULE_PROVIDER_PREFIXES);
    for (const prefix of NOT_TOLD_BY_SOCIAL_PREFIXES) expect(lists.has(prefix), prefix).toBe(true);
    // The one difference: marketplace_ is off the channel lists but still told by Social's dispatch.
    expect(OTHER_MODULE_PROVIDER_PREFIXES.filter((p) => !(NOT_TOLD_BY_SOCIAL_PREFIXES as readonly string[]).includes(p))).toEqual(['marketplace_', 'github_', 'gitlab_', 'bitbucket_']);
  });
});
