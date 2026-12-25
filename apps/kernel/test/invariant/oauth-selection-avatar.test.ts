// SPDX-License-Identifier: AGPL-3.0-only
// Security properties of the pictures shown while picking the accounts of an OAuth grant (#12694),
// GET /api/channels/oauth-selections/:selectionId/accounts/:externalAccountId/avatar:
// - only a signed-in owner or admin with a live, non-revoked session in that org (ADR-0028 §4) reaches it, and only the member who
//   made the grant, in the org it was made in, gets a picture;
// - an unknown, expired or used selection, another member's or org's one, and an account outside the selection answer the same 404, and
//   nothing is downloaded for them;
// - the server downloads only the address the platform gave for that account, through the guarded fetcher (host allowlist, no private
//   addresses), and answers only bytes that are a PNG, JPEG or WebP; the platform's address never appears in an answer.
// Part of the invariant suite: CI runs this file from the base branch on protected-path PRs (AGENTS.md). No database is needed.
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { DomainError, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import type { AuthUser } from '../../src/auth.ts';
import { loadConfig } from '../../src/config.ts';
import { createHttpApp, type HttpDeps } from '../../src/http.ts';
import { OAuthPendingSelectionStore, type SealedPendingAccount } from '../../src/oauth-pending-selection.ts';
import { STREAM_CHECK_QUERY } from '../../src/stream.ts';

const ORG_A = '01950000-0000-7000-8000-00000000000a';
const ORG_B = '01950000-0000-7000-8000-00000000000b';
const USERS = {
  owner: '01950000-0000-7000-8000-000000000001',
  admin: '01950000-0000-7000-8000-000000000002',
  member: '01950000-0000-7000-8000-000000000003',
  outsider: '01950000-0000-7000-8000-000000000004',
} as const;
type Who = keyof typeof USERS;
// The owner also owns the second org, so a request can name it.
const ORGS: Record<string, { orgId: string; slug: string; name: string; role: string }[]> = {
  [USERS.owner]: [
    { orgId: ORG_A, slug: 'org-a', name: 'A', role: 'owner' },
    { orgId: ORG_B, slug: 'org-b', name: 'B', role: 'owner' },
  ],
  [USERS.admin]: [{ orgId: ORG_A, slug: 'org-a', name: 'A', role: 'admin' }],
  [USERS.member]: [{ orgId: ORG_A, slug: 'org-a', name: 'A', role: 'member' }],
  [USERS.outsider]: [{ orgId: ORG_B, slug: 'org-b', name: 'B', role: 'owner' }],
};
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
const PICTURE_URL = 'https://scontent.xx.fbcdn.net/page.png';

const account = (externalAccountId: string, avatarUrl?: string): SealedPendingAccount => ({
  provider: 'facebook_page',
  externalAccountId,
  displayName: `Page ${externalAccountId}`,
  scopes: [],
  expiresAt: null,
  credential: { keyId: 'k', envelope: 'sealed' },
  ...(avatarUrl ? { avatarUrl } : {}),
});

// `download` unset: the app's own guarded fetcher.
function setup(
  download?: (url: string) => Promise<string | null>,
  options: { query?: (name: string, input: unknown, ctx: { actor: unknown; orgId: string }) => Promise<unknown> } = {},
) {
  let now = 1_800_000_000_000;
  const asked: string[] = [];
  const queries: { name: string; input: unknown; ctx: { actor: unknown; orgId: string } }[] = [];
  const store = new OAuthPendingSelectionStore({ ttlMs: 60_000, now: () => now });
  const channels = {
    broker: { id: 'none' },
    sandbox: false,
    oauthPendingSelections: store,
    ...(download
      ? {
          fetchChannelAvatar: (url: string) => {
            asked.push(url);
            return download(url);
          },
        }
      : {}),
  } as unknown as NonNullable<HttpDeps['channels']>;
  const app = createHttpApp({
    config: loadConfig({ DATABASE_URL: 'postgres://localhost/x', AUTH_JWT_SECRET: 'x'.repeat(32), AUTH_ISSUER: 'ludy-auth', WEB_DIST: '/nonexistent' }),
    runtime: {
      installed: () => true,
      modules: () => ['kernel', 'social'],
      forUser: async (actor: { userId: string }) => ORGS[actor.userId] ?? [],
      query: async (name: string, input: unknown, ctx: { actor: unknown; orgId: string }) => {
        queries.push({ name, input, ctx });
        if (options.query) return options.query(name, input, ctx);
        return {};
      },
    } as unknown as Runtime,
    store: {} as BlobStore,
    channels,
    authenticate: async (header): Promise<AuthUser> => {
      const who = header?.replace(/^Bearer /, '') as Who | undefined;
      if (!who || !Object.hasOwn(USERS, who)) throw new DomainError('UNAUTHENTICATED', 401, 'no session');
      return { userId: USERS[who], email: `${who}@example.test`, name: null, aal: 'aal1', sessionId: '01950000-0000-7000-8000-0000000000ff', mfaAt: null };
    },
    pool: {} as pg.Pool,
    aiEnabled: false,
  });
  const make = (accounts: SealedPendingAccount[]) => store.create({ orgId: ORG_A, userId: USERS.owner, provider: 'facebook_page', accounts }).selectionId;
  const get = (selectionId: string, id: string, who: Who | null = 'owner', slug = 'org-a') =>
    app.request(`/api/channels/oauth-selections/${selectionId}/accounts/${encodeURIComponent(id)}/avatar`, {
      headers: { 'x-ludy-org': slug, ...(who ? { authorization: `Bearer ${who}` } : {}) },
    });
  return { store, asked, queries, make, get, tick: (ms: number) => (now += ms) };
}

const png = async () => `data:image/png;base64,${PNG.toString('base64')}`;

describe('pictures of the accounts of an OAuth selection (#12694)', () => {
  it('answers verified raster bytes to the member who made the grant, downloaded once', async () => {
    const { make, get, asked } = setup(png);
    const selectionId = make([account('111', PICTURE_URL), account('accounts/1/locations/2', PICTURE_URL)]);
    for (const id of ['111', '111', 'accounts/1/locations/2']) {
      const response = await get(selectionId, id);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/png');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('cache-control')).toBe('private, max-age=300');
      expect(Buffer.from(await response.arrayBuffer()).equals(PNG)).toBe(true);
    }
    expect(asked).toEqual([PICTURE_URL, PICTURE_URL]);
  });

  it('refuses everyone but the member who made the grant, in its org, and downloads nothing for them', async () => {
    const { make, get, asked } = setup(png);
    const selectionId = make([account('111', PICTURE_URL)]);
    expect((await get(selectionId, '111', null)).status).toBe(401);
    expect((await get(selectionId, '111', 'member')).status).toBe(403);
    // Not a member of the org named.
    expect((await get(selectionId, '111', 'outsider')).status).toBe(403);
    // Another admin of the same org, another org's owner, and the same person in another org of theirs.
    expect((await get(selectionId, '111', 'admin')).status).toBe(404);
    expect((await get(selectionId, '111', 'outsider', 'org-b')).status).toBe(404);
    expect((await get(selectionId, '111', 'owner', 'org-b')).status).toBe(404);
    expect(asked).toEqual([]);
  });

  it('refuses a session revoked in the org with 401 SESSION_REVOKED_IN_ORG before reading or downloading any picture', async () => {
    const { make, get, asked, queries } = setup(png, {
      query: async () => {
        throw new DomainError('SESSION_REVOKED_IN_ORG', 401, 'Phiên đăng nhập này đã bị thu hồi trong tổ chức này');
      },
    });
    const selectionId = make([account('111', PICTURE_URL)]);
    const response = await get(selectionId, '111');
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ code: 'SESSION_REVOKED_IN_ORG' });
    expect(queries).toEqual([
      {
        name: STREAM_CHECK_QUERY,
        input: {},
        ctx: {
          actor: {
            type: 'user',
            userId: USERS.owner,
            aal: 'aal1',
            sessionId: '01950000-0000-7000-8000-0000000000ff',
            mfaAt: null,
          },
          orgId: ORG_A,
        },
      },
    ]);
    expect(asked).toEqual([]);
  });

  it('answers the same 404 for an unknown, expired or used selection and for an account outside it', async () => {
    const { store, make, get, asked, tick } = setup(png);
    const used = make([account('111', PICTURE_URL)]);
    store.consume({ selectionId: used, orgId: ORG_A, userId: USERS.owner, provider: 'facebook_page', externalAccountIds: ['111'] });
    const open = make([account('111', PICTURE_URL), account('222')]);
    const answers = [
      await get('01950000-0000-7000-8000-0000000000ee', '111'),
      await get('not-a-selection', '111'),
      await get(used, '111'),
      await get(open, '999'),
      await get(open, '222'),
    ];
    tick(60_000);
    answers.push(await get(open, '111'));
    const bodies = await Promise.all(answers.map((a) => a.text()));
    expect(answers.map((a) => a.status)).toEqual(answers.map(() => 404));
    expect(new Set(bodies).size).toBe(1);
    expect(asked).toEqual([]);
  });

  it('shows no picture that was still loading when the selection was used', async () => {
    let finish!: (dataUrl: string) => void;
    const { store, make, get } = setup(() => new Promise((resolve) => (finish = resolve)));
    const selectionId = make([account('111', PICTURE_URL)]);
    const pending = get(selectionId, '111');
    await expect.poll(() => typeof finish).toBe('function');
    store.consume({ selectionId, orgId: ORG_A, userId: USERS.owner, provider: 'facebook_page', externalAccountIds: ['111'] });
    finish(await png());
    expect((await pending).status).toBe(404);
  });

  it('never reaches a private or unlisted address, and never names the address in the answer', async () => {
    const { make, get } = setup();
    const urls = [
      'https://169.254.169.254/latest/meta-data/',
      'https://127.0.0.1/page.png',
      'https://evil.example/page.png',
      'http://scontent.xx.fbcdn.net/page.png',
      'https://user:pass@scontent.xx.fbcdn.net/page.png',
      'https://scontent.xx.fbcdn.net:8443/page.png',
    ];
    const selectionId = make(urls.map((url, i) => account(String(i), url)));
    for (const [i, url] of urls.entries()) {
      const response = await get(selectionId, String(i));
      expect(response.status, url).toBe(404);
      expect(await response.text()).not.toContain(new URL(url).hostname);
    }
  });

  it('refuses anything that is not a raster picture, whatever its label says', async () => {
    const encode = (text: string) => Buffer.from(text).toString('base64');
    for (const dataUrl of [
      `data:image/svg+xml;base64,${encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>')}`,
      `data:image/png;base64,${encode('<html><script>alert(1)</script></html>')}`,
      `data:text/html;base64,${encode('<p>hello there</p>')}`,
      PICTURE_URL,
    ]) {
      const { make, get } = setup(async () => dataUrl);
      expect((await get(make([account('111', PICTURE_URL)]), '111')).status, dataUrl.slice(0, 24)).toBe(404);
    }
  });
});
