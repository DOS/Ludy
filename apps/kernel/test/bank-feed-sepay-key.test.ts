// SPDX-License-Identifier: AGPL-3.0-only
// The key of a SePay connection (S2 of #5492): the same token in the same org gives the same key, another token or another org another key, the key is `sepay-` and 32 hex characters, it is not
// a plain hash of the token (so a row that shows it cannot be checked against a guessed token without the server key), and a broker that holds no key gives none.
import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CredentialVault, parseVaultKey, type CredentialBroker } from '@ludy/kernel-runtime';
import { sepayConnectionKey } from '../src/bank-feed-sepay-key.ts';

const ORG_A = '0192b2c0-0000-7000-8000-00000000000a';
const ORG_B = '0192b2c0-0000-7000-8000-00000000000b';
const TOKEN = 'sepay-api-token-for-tests-0123456789abcdef0123456789abcdef';
const newVault = () => new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);

describe('the key of a SePay connection', () => {
  const vault = newVault();

  it('is sepay- and 32 hex characters, the same for the same token in the same org', () => {
    const key = sepayConnectionKey(vault, ORG_A, TOKEN);
    expect(key).toMatch(/^sepay-[0-9a-f]{32}$/);
    expect(sepayConnectionKey(vault, ORG_A, TOKEN)).toBe(key);
  });

  it('differs for another token, another org and another deployment key', () => {
    const key = sepayConnectionKey(vault, ORG_A, TOKEN);
    expect(sepayConnectionKey(vault, ORG_A, `${TOKEN}x`)).not.toBe(key);
    expect(sepayConnectionKey(vault, ORG_B, TOKEN)).not.toBe(key);
    expect(sepayConnectionKey(newVault(), ORG_A, TOKEN)).not.toBe(key);
  });

  it('is not a plain hash of the token, and does not hold the token', () => {
    const key = sepayConnectionKey(vault, ORG_A, TOKEN) as string;
    expect(key).not.toBe(`sepay-${createHash('sha256').update(TOKEN, 'utf8').digest('hex').slice(0, 32)}`);
    expect(key).not.toContain(TOKEN);
  });

  it('is null when the broker holds no key to derive from', () => {
    const none = { id: 'none', seal: () => { throw new Error('no key'); }, open: () => { throw new Error('no key'); } } as unknown as CredentialBroker;
    expect(sepayConnectionKey(none, ORG_A, TOKEN)).toBeNull();
  });
});
