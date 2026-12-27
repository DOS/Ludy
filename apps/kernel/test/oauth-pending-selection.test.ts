// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for OAuthPendingSelectionStore (#9012): TTL expiry, max capacity cap, atomic single-use
// consumption, strict (orgId, userId, provider) binding, and zero plaintext secret storage.
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CredentialVault, parseVaultKey } from '@ludy/kernel-runtime';
import {
  OAUTH_PENDING_SELECTION_MAX_ENTRIES,
  OAUTH_PENDING_SELECTION_TTL_MS,
  OAUTH_SELECTION_AVATAR_CONCURRENCY,
  OAuthPendingSelectionStore,
  type SealedPendingAccount,
} from '../src/oauth-pending-selection.ts';

function sealedAccount(vault: CredentialVault, orgId: string, provider: string, id: string, token: string): SealedPendingAccount {
  const secret = JSON.stringify({ accessToken: token });
  const sealed = vault.seal(secret, { orgId, provider, externalAccountId: id });
  return {
    provider,
    externalAccountId: id,
    displayName: `Page ${id}`,
    scopes: ['pages_show_list', 'pages_manage_posts'],
    expiresAt: null,
    credential: { keyId: sealed.keyId, envelope: sealed.envelope.toString('base64') },
  };
}

describe('OAuthPendingSelectionStore (#9012)', () => {
  const vault = new CredentialVault([parseVaultKey(randomBytes(32).toString('base64'))]);
  const org1 = '00000000-0000-4000-8000-000000000001';
  const org2 = '00000000-0000-4000-8000-000000000002';
  const user1 = '00000000-0000-4000-8000-000000000011';
  const user2 = '00000000-0000-4000-8000-000000000012';

  it('uses 10-minute TTL and 2,000 max entries by default', () => {
    expect(OAUTH_PENDING_SELECTION_TTL_MS).toBe(10 * 60 * 1000);
    expect(OAUTH_PENDING_SELECTION_MAX_ENTRIES).toBe(2_000);
  });

  it('seals accounts, binds strictly to (orgId, userId, provider), and consumes atomically once', () => {
    let now = 1_700_000_000_000;
    const store = new OAuthPendingSelectionStore({ now: () => now });
    const accounts = [
      sealedAccount(vault, org1, 'facebook_page', '111', 'secret-token-111'),
      sealedAccount(vault, org1, 'facebook_page', '222', 'secret-token-222'),
      sealedAccount(vault, org1, 'facebook_page', '333', 'secret-token-333'),
    ];
    const { selectionId, expiresAt } = store.create({
      orgId: org1,
      userId: user1,
      provider: 'facebook_page',
      accounts,
    });
    expect(expiresAt).toBe(new Date(now + OAUTH_PENDING_SELECTION_TTL_MS).toISOString());

    // Wrong org, wrong user, and wrong provider are rejected without invalidating the owner's selection.
    expect(() =>
      store.consume({ selectionId, orgId: org2, userId: user1, provider: 'facebook_page', externalAccountIds: ['111'] }),
    ).toThrowError(expect.objectContaining({ code: 'OAUTH_SELECTION_INVALID', status: 400 }));
    expect(() =>
      store.consume({ selectionId, orgId: org1, userId: user2, provider: 'facebook_page', externalAccountIds: ['111'] }),
    ).toThrowError(expect.objectContaining({ code: 'OAUTH_SELECTION_INVALID', status: 400 }));
    expect(() =>
      store.consume({ selectionId, orgId: org1, userId: user1, provider: 'instagram', externalAccountIds: ['111'] }),
    ).toThrowError(expect.objectContaining({ code: 'OAUTH_SELECTION_INVALID', status: 400 }));

    // Unknown or duplicate account IDs are rejected without consuming.
    expect(() =>
      store.consume({ selectionId, orgId: org1, userId: user1, provider: 'facebook_page', externalAccountIds: ['111', '999'] }),
    ).toThrowError(expect.objectContaining({ code: 'OAUTH_SELECTION_ACCOUNT_INVALID', status: 400 }));
    expect(() =>
      store.consume({ selectionId, orgId: org1, userId: user1, provider: 'facebook_page', externalAccountIds: ['111', '111'] }),
    ).toThrowError(expect.objectContaining({ code: 'OAUTH_SELECTION_ACCOUNT_INVALID', status: 400 }));
    expect(() =>
      store.consume({ selectionId, orgId: org1, userId: user1, provider: 'facebook_page', externalAccountIds: [] }),
    ).toThrowError(expect.objectContaining({ code: 'OAUTH_SELECTION_ACCOUNT_INVALID', status: 400 }));

    // Valid consume returns only the requested sealed accounts and opens cleanly with the right binding.
    const chosen = store.consume({
      selectionId,
      orgId: org1,
      userId: user1,
      provider: 'facebook_page',
      externalAccountIds: ['222'],
    });
    expect(chosen).toHaveLength(1);
    expect(chosen[0]?.externalAccountId).toBe('222');
    const opened = vault.open(
      { keyId: chosen[0]!.credential.keyId, envelope: Buffer.from(chosen[0]!.credential.envelope, 'base64') },
      { orgId: org1, provider: 'facebook_page', externalAccountId: '222' },
    );
    expect(JSON.parse(opened)).toEqual({ accessToken: 'secret-token-222' });

    // Replay after single-use consumption fails with 409 OAUTH_SELECTION_USED.
    expect(() =>
      store.consume({ selectionId, orgId: org1, userId: user1, provider: 'facebook_page', externalAccountIds: ['222'] }),
    ).toThrowError(expect.objectContaining({ code: 'OAUTH_SELECTION_USED', status: 409 }));
  });

  it('expires entries after TTL and prevents cross-tenant expiry oracle', () => {
    let now = 1_700_000_000_000;
    const store = new OAuthPendingSelectionStore({ ttlMs: 60_000, now: () => now });
    const { selectionId } = store.create({
      orgId: org1,
      userId: user1,
      provider: 'google_business',
      accounts: [sealedAccount(vault, org1, 'google_business', 'accounts/1/locations/10', 'tok-1')],
    });
    now += 60_000;

    // Cross-org caller still gets OAUTH_SELECTION_INVALID (400), not OAUTH_SELECTION_EXPIRED.
    expect(() =>
      store.consume({ selectionId, orgId: org2, userId: user1, provider: 'google_business', externalAccountIds: ['accounts/1/locations/10'] }),
    ).toThrowError(expect.objectContaining({ code: 'OAUTH_SELECTION_INVALID', status: 400 }));

    // Owner gets OAUTH_SELECTION_EXPIRED (409), and the entry is removed.
    expect(() =>
      store.consume({ selectionId, orgId: org1, userId: user1, provider: 'google_business', externalAccountIds: ['accounts/1/locations/10'] }),
    ).toThrowError(expect.objectContaining({ code: 'OAUTH_SELECTION_EXPIRED', status: 409 }));
    expect(store.size).toBe(0);
  });

  it('caps stored entries at maxEntries, evicting consumed entries before oldest active entries', () => {
    const now = 1_700_000_000_000;
    const store = new OAuthPendingSelectionStore({ maxEntries: 2, now: () => now });
    const s1 = store.create({ orgId: org1, userId: user1, provider: 'linkedin_page', accounts: [sealedAccount(vault, org1, 'linkedin_page', '1', 't1')] });
    const s2 = store.create({ orgId: org1, userId: user1, provider: 'linkedin_page', accounts: [sealedAccount(vault, org1, 'linkedin_page', '2', 't2')] });
    // Consume s2, then create s3 -> consumed s2 should be evicted first so active s1 survives.
    store.consume({ selectionId: s2.selectionId, orgId: org1, userId: user1, provider: 'linkedin_page', externalAccountIds: ['2'] });
    const s3 = store.create({ orgId: org1, userId: user1, provider: 'linkedin_page', accounts: [sealedAccount(vault, org1, 'linkedin_page', '3', 't3')] });
    expect(store.size).toBe(2);
    expect(store.consume({ selectionId: s1.selectionId, orgId: org1, userId: user1, provider: 'linkedin_page', externalAccountIds: ['1'] })).toHaveLength(1);

    // Create s4 while s1 is consumed and s3 is active -> s1 evicted, s3 survives; then s5 evicts s3 when all active.
    store.create({ orgId: org1, userId: user1, provider: 'linkedin_page', accounts: [sealedAccount(vault, org1, 'linkedin_page', '4', 't4')] });
    store.create({ orgId: org1, userId: user1, provider: 'linkedin_page', accounts: [sealedAccount(vault, org1, 'linkedin_page', '5', 't5')] });
    expect(store.size).toBe(2);
    expect(() =>
      store.consume({ selectionId: s3.selectionId, orgId: org1, userId: user1, provider: 'linkedin_page', externalAccountIds: ['3'] }),
    ).toThrowError(expect.objectContaining({ code: 'OAUTH_SELECTION_INVALID', status: 400 }));
  });

  describe('pictures of the accounts (#12694)', () => {
    const pictured = (id: string): SealedPendingAccount => ({ ...sealedAccount(vault, org1, 'facebook_page', id, `t${id}`), avatarUrl: `https://cdn.example.test/${id}` });
    const make = (store: OAuthPendingSelectionStore, ids: string[]) =>
      store.create({ orgId: org1, userId: user1, provider: 'facebook_page', accounts: ids.map(pictured) }).selectionId;
    const mine = { orgId: org1, userId: user1 };

    it('downloads a picture once for requests at the same time and after, and hands it over with the chosen account', async () => {
      const store = new OAuthPendingSelectionStore();
      const asked: string[] = [];
      const download = async (url: string) => {
        asked.push(url);
        return url.endsWith('/1') ? 'data:one' : null;
      };
      const selectionId = make(store, ['1', '2', '3']);
      const read = (externalAccountId: string) => store.avatar({ ...mine, selectionId, externalAccountId }, download);
      await expect(Promise.all([read('1'), read('1'), read('2')])).resolves.toEqual(['data:one', 'data:one', null]);
      await expect(read('1')).resolves.toBe('data:one');
      // One that could not be loaded is not asked for again.
      await expect(read('2')).resolves.toBeNull();
      expect(asked).toEqual(['https://cdn.example.test/1', 'https://cdn.example.test/2']);

      const chosen = store.consume({ ...mine, selectionId, provider: 'facebook_page', externalAccountIds: ['1', '2', '3'] });
      expect(chosen.map((a) => a.avatarDataUrl)).toEqual(['data:one', undefined, undefined]);
      await expect(read('1')).resolves.toBeNull();
    });

    it('answers null when a download throws, and runs few downloads at once', async () => {
      const store = new OAuthPendingSelectionStore();
      const ids = Array.from({ length: 12 }, (_, i) => String(i));
      const selectionId = make(store, ids);
      let running = 0;
      let most = 0;
      const answers = await Promise.all(
        ids.map((externalAccountId) =>
          store.avatar({ ...mine, selectionId, externalAccountId }, async (url) => {
            running += 1;
            most = Math.max(most, running);
            await new Promise((resolve) => setTimeout(resolve, 1));
            running -= 1;
            if (url.endsWith('/5')) throw new Error('CDN timeout');
            return url;
          }),
        ),
      );
      expect(most).toBe(OAUTH_SELECTION_AVATAR_CONCURRENCY);
      expect(answers).toEqual(ids.map((id) => (id === '5' ? null : `https://cdn.example.test/${id}`)));
    });

    it('keeps at most maxCachedAvatars pictures, dropping the oldest', async () => {
      const store = new OAuthPendingSelectionStore({ maxCachedAvatars: 2 });
      const selectionId = make(store, ['1', '2', '3']);
      const asked: string[] = [];
      const read = (externalAccountId: string) =>
        store.avatar({ ...mine, selectionId, externalAccountId }, async (url) => {
          asked.push(url.slice(-1));
          return url;
        });
      for (const id of ['1', '2', '3', '3', '2', '1']) await read(id);
      expect(asked).toEqual(['1', '2', '3', '1']);
    });
  });
});
