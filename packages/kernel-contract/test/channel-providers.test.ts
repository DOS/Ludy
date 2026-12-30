// SPDX-License-Identifier: AGPL-3.0-only
// The one list of other modules' provider prefixes (#6687), as pure functions: the five prefixes the channel lists leave out, and the LIKE pattern each is written as (a literal underscore, then any rest).
import { describe, expect, it } from 'vitest';
import { likePattern, OTHER_MODULE_PROVIDER_PREFIXES } from '../src/index.ts';

describe('the provider prefixes of other modules\' connections (#6687)', () => {
  it('are the five the kernel\'s channel list always left out by hand, in the order it listed them (bank feeds first)', () => {
    expect([...OTHER_MODULE_PROVIDER_PREFIXES]).toEqual(['bank_', 'einvoice_', 'marketplace_', 'accounting_', 'github_', 'gitlab_', 'bitbucket_', 'shipping_', 'pos_']);
  });

  it('are written as LIKE patterns with a literal underscore: the pattern the kernel\'s five hand-written clauses used', () => {
    expect(OTHER_MODULE_PROVIDER_PREFIXES.map(likePattern)).toEqual(['bank\\_%', 'einvoice\\_%', 'marketplace\\_%', 'accounting\\_%', 'github\\_%', 'gitlab\\_%', 'bitbucket\\_%', 'shipping\\_%', 'pos\\_%']);
    expect(likePattern('x_y_')).toBe('x\\_y\\_%');
  });

  it('end in an underscore, so a Social provider that merely starts with the same letters is never left out', () => {
    for (const prefix of OTHER_MODULE_PROVIDER_PREFIXES) expect(prefix.endsWith('_'), prefix).toBe(true);
    // A Social channel's id such as `bankruptcy` or `githubby` does not start with a prefix.
    for (const provider of ['bankruptcy', 'githubby', 'facebook_page', 'linkedin']) expect(OTHER_MODULE_PROVIDER_PREFIXES.some((p) => provider.startsWith(p)), provider).toBe(false);
  });
});
