// The Facebook Page connector against recorded Graph API answers (shapes from Meta's docs); no live call.
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  allowlistedFetch,
  ConnectorError,
  FacebookPageConnector,
  FacebookPagePublisher,
  fetchFacebookPageAvatarUrl,
  Graph,
  GraphError,
  META_BUC_MAX_RETRY_MINUTES,
  META_GRAPH_MAX_BODY_BYTES,
  newOAuthAttempt,
  oauthStateHash,
  platformUserHash,
  subscribeFacebookPageWebhooks,
  type Fetch,
} from '../src/index.ts';

const APP = { appId: '1234567890', appSecret: 'test-app-secret-not-real' };
const REDIRECT = 'https://ludy.example/channels/oauth/facebook_page/callback';

interface Seen {
  url: URL;
  method: string;
  authorization: string | null;
  form: URLSearchParams;
}

// Answers by path (and `after` cursor for the accounts list); records what was asked.
function graphFake(answers: Record<string, { status?: number; body: unknown }>) {
  const seen: Seen[] = [];
  const fetchImpl: Fetch = async (input, init) => {
    const url = new URL(input);
    const headers = new Headers(init?.headers);
    const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
    seen.push({ url, method: init?.method ?? 'GET', authorization: headers.get('authorization'), form });
    const grant = form.get('grant_type');
    const after = url.searchParams.get('after');
    const key = `${url.pathname}${grant ? `#${grant}` : ''}${after ? `@${after}` : ''}`;
    const answer = answers[key];
    if (!answer) return new Response(JSON.stringify({ error: { message: `no fake for ${key}`, code: 1 } }), { status: 500 });
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  return { seen, fetchImpl };
}

const happy = {
  '/v24.0/oauth/access_token': { body: { access_token: 'short-user-token', token_type: 'bearer', expires_in: 5183 } },
  '/v24.0/oauth/access_token#fb_exchange_token': { body: { access_token: 'long-user-token', token_type: 'bearer', expires_in: 5183944 } },
  '/v24.0/me/permissions': {
    body: {
      data: [
        { permission: 'pages_show_list', status: 'granted' },
        { permission: 'pages_manage_posts', status: 'granted' },
        { permission: 'pages_read_engagement', status: 'granted' },
        { permission: 'pages_manage_engagement', status: 'granted' },
        { permission: 'public_profile', status: 'granted' },
      ],
    },
  },
  '/v24.0/me/accounts': {
    body: {
      data: [
        { id: '111', name: 'Quán Cà Phê A', access_token: 'page-token-111', tasks: ['ANALYZE', 'ADVERTISE', 'MODERATE', 'CREATE_CONTENT', 'MANAGE'] },
        { id: '222', name: 'Trang chỉ kiểm duyệt', access_token: 'page-token-222', tasks: ['MODERATE'] },
      ],
      paging: { cursors: { before: 'b1', after: 'c1' }, next: 'https://graph.facebook.com/v24.0/me/accounts?after=c1' },
    },
  },
  '/v24.0/me/accounts@c1': {
    body: { data: [{ id: '333', name: 'Tiệm Bánh B', access_token: 'page-token-333', tasks: ['CREATE_CONTENT'] }], paging: { cursors: { before: 'b2', after: 'c2' } } },
  },
};

describe('FacebookPageConnector', () => {
  it('builds the dialog URL with the state, redirect and Page scopes, without PKCE', () => {
    const connector = new FacebookPageConnector(APP);
    expect(connector.pkce).toBe(false);
    const url = new URL(connector.authorizeUrl({ state: 'st', redirectUri: REDIRECT, codeChallenge: null }));
    expect(`${url.origin}${url.pathname}`).toBe('https://www.facebook.com/v24.0/dialog/oauth');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: APP.appId,
      redirect_uri: REDIRECT,
      state: 'st',
      response_type: 'code',
      scope: 'pages_show_list,pages_manage_posts,pages_read_engagement,pages_manage_engagement',
      auth_type: 'rerequest',
    });
  });

  it('exchanges the code for every Page the user may post to, with its Page token', async () => {
    const { seen, fetchImpl } = graphFake(happy);
    const accounts = await new FacebookPageConnector(APP, fetchImpl).exchange({ code: 'the-code', redirectUri: REDIRECT, codeVerifier: null });
    expect(accounts).toEqual([
      { provider: 'facebook_page', externalAccountId: '111', displayName: 'Quán Cà Phê A', scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'pages_manage_engagement'], expiresAt: null, secret: JSON.stringify({ accessToken: 'page-token-111' }) },
      { provider: 'facebook_page', externalAccountId: '333', displayName: 'Tiệm Bánh B', scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'pages_manage_engagement'], expiresAt: null, secret: JSON.stringify({ accessToken: 'page-token-333' }) },
    ]);
    // The code goes to the token endpoint with the same redirect; user tokens travel in the header, never the URL,
    // with appsecret_proof.
    // The code and the app secret go in a POST body, never in a URL.
    expect(seen[0]).toMatchObject({ method: 'POST' });
    expect(seen[0]?.form.get('code')).toBe('the-code');
    expect(seen[0]?.form.get('redirect_uri')).toBe(REDIRECT);
    for (const s of seen) expect(s.url.toString()).not.toContain(APP.appSecret);
    for (const s of seen.slice(2)) {
      expect(s.url.toString()).not.toContain('long-user-token');
      expect(s.authorization).toBe('Bearer long-user-token');
      expect(s.url.searchParams.get('appsecret_proof')).toBe(createHmac('sha256', APP.appSecret).update('long-user-token').digest('hex'));
    }
    expect(seen.every((s) => s.url.hostname === 'graph.facebook.com')).toBe(true);
  });

  it('maps a refused code to invalid_grant and a missing permission to denied', async () => {
    const refused = graphFake({ '/v24.0/oauth/access_token': { status: 400, body: { error: { message: 'This authorization code has been used.', type: 'OAuthException', code: 100, error_subcode: 36009 } } } });
    await expect(new FacebookPageConnector(APP, refused.fetchImpl).exchange({ code: 'used', redirectUri: REDIRECT, codeVerifier: null })).rejects.toMatchObject({ kind: 'invalid_grant' });
    // A rate limit or a wrong app secret is not the user's code.
    const limited = graphFake({ '/v24.0/oauth/access_token': { status: 400, body: { error: { message: 'Application request limit reached', type: 'OAuthException', code: 4 } } } });
    await expect(new FacebookPageConnector(APP, limited.fetchImpl).exchange({ code: 'c', redirectUri: REDIRECT, codeVerifier: null })).rejects.toMatchObject({ kind: 'provider' });

    const partial = graphFake({ ...happy, '/v24.0/me/permissions': { body: { data: [{ permission: 'pages_show_list', status: 'granted' }, { permission: 'pages_manage_posts', status: 'declined' }] } } });
    const error = await new FacebookPageConnector(APP, partial.fetchImpl).exchange({ code: 'c', redirectUri: REDIRECT, codeVerifier: null }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConnectorError);
    expect(error).toMatchObject({ kind: 'denied', code: 'MISSING_PERMISSION' });
    expect((error as Error).message).not.toContain('token');
  });

  it('connects a Page without the first-comment permission when Meta holds it back (#609)', async () => {
    const declined = graphFake({
      ...happy,
      '/v24.0/me/permissions': {
        body: {
          data: [
            { permission: 'pages_show_list', status: 'granted' },
            { permission: 'pages_manage_posts', status: 'granted' },
            { permission: 'pages_read_engagement', status: 'granted' },
            { permission: 'pages_manage_engagement', status: 'declined' },
          ],
        },
      },
    });
    const accounts = await new FacebookPageConnector(APP, declined.fetchImpl).exchange({ code: 'c', redirectUri: REDIRECT, codeVerifier: null });
    expect(accounts.map((a) => a.scopes)).toEqual([
      ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement'],
      ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement'],
    ]);
  });

  it('turns a Graph outage into a provider error', async () => {
    const down = graphFake({ ...happy, '/v24.0/me/accounts': { status: 503, body: { error: { message: 'Service temporarily unavailable', code: 2 } } } });
    await expect(new FacebookPageConnector(APP, down.fetchImpl).exchange({ code: 'c', redirectUri: REDIRECT, codeVerifier: null })).rejects.toMatchObject({ kind: 'provider' });
  });

  it('requests comment and messaging scopes on opt-in, records grantedByHash, and subscribes each Page (#2307, #2308)', async () => {
    const connector = new FacebookPageConnector(APP);
    const optInUrl = new URL(connector.authorizeUrl({ state: 'st', redirectUri: REDIRECT, codeChallenge: null, comments: true }));
    expect(optInUrl.searchParams.get('scope')).toBe(
      'pages_show_list,pages_manage_posts,pages_read_engagement,pages_manage_engagement,pages_read_user_content,pages_manage_metadata,pages_messaging,leads_retrieval',
    );

    const withComments = graphFake({
      ...happy,
      '/v24.0/me': { body: { id: '987654321012345' } },
      '/v24.0/me/permissions': {
        body: {
          data: [
            { permission: 'pages_show_list', status: 'granted' },
            { permission: 'pages_manage_posts', status: 'granted' },
            { permission: 'pages_read_engagement', status: 'granted' },
            { permission: 'pages_manage_engagement', status: 'granted' },
            { permission: 'pages_read_user_content', status: 'granted' },
            { permission: 'pages_manage_metadata', status: 'granted' },
            { permission: 'pages_messaging', status: 'granted' },
          ],
        },
      },
      '/v24.0/111/subscribed_apps': { body: { success: true } },
      '/v24.0/333/subscribed_apps': { body: { success: true } },
    });
    const accounts = await new FacebookPageConnector(APP, withComments.fetchImpl).exchange({ code: 'the-code', redirectUri: REDIRECT, codeVerifier: null });
    const expectedHash = platformUserHash(APP.appSecret, '987654321012345');
    expect(accounts).toEqual([
      {
        provider: 'facebook_page',
        externalAccountId: '111',
        displayName: 'Quán Cà Phê A',
        scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'pages_manage_engagement', 'pages_read_user_content', 'pages_manage_metadata', 'pages_messaging'],
        expiresAt: null,
        secret: JSON.stringify({ accessToken: 'page-token-111' }),
        grantedByHash: expectedHash,
      },
      {
        provider: 'facebook_page',
        externalAccountId: '333',
        displayName: 'Tiệm Bánh B',
        scopes: ['pages_show_list', 'pages_manage_posts', 'pages_read_engagement', 'pages_manage_engagement', 'pages_read_user_content', 'pages_manage_metadata', 'pages_messaging'],
        expiresAt: null,
        secret: JSON.stringify({ accessToken: 'page-token-333' }),
        grantedByHash: expectedHash,
      },
    ]);
    const subscriptions = withComments.seen.filter((s) => s.url.pathname.endsWith('/subscribed_apps'));
    expect(subscriptions.map((s) => ({ path: s.url.pathname, method: s.method, fields: s.form.get('subscribed_fields'), auth: s.authorization }))).toEqual([
      { path: '/v24.0/111/subscribed_apps', method: 'POST', fields: 'feed,messages,message_echoes', auth: 'Bearer page-token-111' },
      { path: '/v24.0/333/subscribed_apps', method: 'POST', fields: 'feed,messages,message_echoes', auth: 'Bearer page-token-333' },
    ]);
  });

  it('defers webhook subscription during exchange when deferSubscribe is true, and subscribes only selected Pages via subscribe() (#9012)', async () => {
    const deferred = graphFake({
      ...happy,
      '/v24.0/me/permissions': {
        body: {
          data: [
            { permission: 'pages_show_list', status: 'granted' },
            { permission: 'pages_manage_posts', status: 'granted' },
            { permission: 'pages_read_engagement', status: 'granted' },
            { permission: 'pages_read_user_content', status: 'granted' },
            { permission: 'pages_manage_metadata', status: 'granted' },
            { permission: 'pages_messaging', status: 'granted' },
          ],
        },
      },
      '/v24.0/111/subscribed_apps': { body: { success: true } },
      '/v24.0/333/subscribed_apps': { body: { success: true } },
    });
    const connector = new FacebookPageConnector(APP, deferred.fetchImpl);
    const accounts = await connector.exchange({ code: 'the-code', redirectUri: REDIRECT, codeVerifier: null, deferSubscribe: true });
    expect(accounts).toHaveLength(2);
    expect(deferred.seen.filter((s) => s.url.pathname.endsWith('/subscribed_apps'))).toEqual([]);

    // Only subscribe the second Page ('333'); Page '111' remains unsubscribed.
    await connector.subscribe(accounts[1]!);
    const subscriptions = deferred.seen.filter((s) => s.url.pathname.endsWith('/subscribed_apps'));
    expect(subscriptions.map((s) => ({ path: s.url.pathname, method: s.method, fields: s.form.get('subscribed_fields'), auth: s.authorization }))).toEqual([
      { path: '/v24.0/333/subscribed_apps', method: 'POST', fields: 'feed,messages,message_echoes', auth: 'Bearer page-token-333' },
    ]);
  });

  it('refuses a malformed app id or Graph version', () => {
    expect(() => new FacebookPageConnector({ ...APP, appId: 'abc' })).toThrow();
    expect(() => new FacebookPageConnector({ ...APP, graphVersion: '24' })).toThrow();
  });

  it('extracts non-silhouette HTTPS Page avatars during OAuth exchange and publisher lookup (#9013)', async () => {
    const pageAvatar = 'https://scontent.xx.fbcdn.net/v/t39.30808-1/page-111.jpg';
    const { seen, fetchImpl } = graphFake({
      ...happy,
      '/v24.0/me/accounts': {
        body: {
          data: [
            {
              id: '111',
              name: 'Quán Cà Phê A',
              access_token: 'page-token-111',
              tasks: ['CREATE_CONTENT'],
              picture: { data: { url: pageAvatar, is_silhouette: false } },
            },
            {
              id: '222',
              name: 'Silhouette Page',
              access_token: 'page-token-222',
              tasks: ['CREATE_CONTENT'],
              picture: { data: { url: 'https://scontent.xx.fbcdn.net/silhouette.png', is_silhouette: true } },
            },
            {
              id: '444',
              name: 'Http Page',
              access_token: 'page-token-444',
              tasks: ['CREATE_CONTENT'],
              picture: { data: { url: 'http://scontent.xx.fbcdn.net/insecure.jpg', is_silhouette: false } },
            },
          ],
        },
      },
      '/v24.0/111': {
        body: { id: '111', picture: { data: { url: pageAvatar, is_silhouette: false } } },
      },
      '/v24.0/222': {
        body: { id: '222', picture: { data: { url: 'https://scontent.xx.fbcdn.net/default.png', is_silhouette: true } } },
      },
    });

    const accounts = await new FacebookPageConnector(APP, fetchImpl).exchange({
      code: 'the-code',
      redirectUri: REDIRECT,
      codeVerifier: null,
    });
    expect(accounts.map((a) => ({ id: a.externalAccountId, avatarUrl: a.avatarUrl }))).toEqual([
      { id: '111', avatarUrl: pageAvatar },
      { id: '222', avatarUrl: undefined },
      { id: '444', avatarUrl: undefined },
    ]);
    const accountsReq = seen.find((s) => s.url.pathname === '/v24.0/me/accounts');
    expect(accountsReq?.url.searchParams.get('fields')).toContain('picture.width(160).height(160){url,is_silhouette}');

    const publisher = new FacebookPagePublisher(APP, fetchImpl);
    await expect(publisher.avatarUrl({ externalAccountId: '111', secret: JSON.stringify({ accessToken: 'page-token-111' }) })).resolves.toBe(pageAvatar);
    await expect(publisher.avatarUrl({ externalAccountId: '222', secret: JSON.stringify({ accessToken: 'page-token-222' }) })).resolves.toBeNull();
    await expect(fetchFacebookPageAvatarUrl(new Graph(APP.appSecret, 'v24.0', fetchImpl), '111', JSON.stringify({ accessToken: 'page-token-111' }))).resolves.toBe(pageAvatar);
  });
});

describe('OAuth helpers', () => {
  it('makes a 43-character state, its sha256 hash, and an S256 PKCE pair when asked', () => {
    const plain = newOAuthAttempt(false);
    expect(plain.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(plain.stateHash).toBe(oauthStateHash(plain.state));
    expect(plain.stateHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(plain).toMatchObject({ codeVerifier: null, codeChallenge: null });
    const pkce = newOAuthAttempt(true);
    expect(pkce.codeVerifier).toMatch(/^[A-Za-z0-9_-]{64}$/);
    expect(pkce.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('keeps requests on the allowlisted https hosts and does not follow redirects', async () => {
    const calls: { url: string; redirect: RequestInit['redirect'] }[] = [];
    const guarded = allowlistedFetch(['graph.facebook.com'], async (url, init) => {
      calls.push({ url, redirect: init?.redirect });
      return new Response('{}');
    });
    await guarded('https://graph.facebook.com/v24.0/me');
    await expect(guarded('https://evil.example/v24.0/me')).rejects.toThrow(/not allowed/);
    await expect(guarded('http://graph.facebook.com/v24.0/me')).rejects.toThrow(/not allowed/);
    expect(calls).toEqual([{ url: 'https://graph.facebook.com/v24.0/me', redirect: 'manual' }]);
  });
});

describe('Graph', () => {
  it('caps streamed response bodies before JSON.parse so unbounded pages cannot exhaust memory', async () => {
    const chunkSize = 1024 * 1024;
    const chunksNeededToExceed = Math.floor(META_GRAPH_MAX_BODY_BYTES / chunkSize) + 1;
    let pulled = 0;
    let cancelled = false;
    const graph = new Graph(APP.appSecret, 'v24.0', async () => {
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulled++;
            if (pulled === 1) {
              controller.enqueue(new TextEncoder().encode('{"data":["' + 'a'.repeat(chunkSize - 10)));
            } else {
              controller.enqueue(new Uint8Array(chunkSize).fill(97));
            }
          },
          cancel() {
            cancelled = true;
          },
        },
        new CountQueuingStrategy({ highWaterMark: 0 }),
      );
      return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const err = await graph.call('GET', 'me/accounts', { token: 'user-token' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GraphError);
    expect((err as GraphError).status).toBe(200);
    expect((err as GraphError).message).toContain('too large');
    expect(cancelled).toBe(true);
    expect(pulled).toBe(chunksNeededToExceed);
  });

  it('rejects responses whose declared Content-Length exceeds META_GRAPH_MAX_BODY_BYTES without reading the body', async () => {
    let pulled = 0;
    let cancelled = false;
    const graph = new Graph(APP.appSecret, 'v24.0', async () => {
      const stream = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulled++;
            controller.enqueue(new TextEncoder().encode('{"ok":true}'));
            controller.close();
          },
          cancel() {
            cancelled = true;
          },
        },
        new CountQueuingStrategy({ highWaterMark: 0 }),
      );
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json', 'content-length': String(META_GRAPH_MAX_BODY_BYTES + 1) },
      });
    });

    const err = await graph.call('GET', 'me', { token: 'user-token' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GraphError);
    expect((err as GraphError).message).toContain('too large');
    expect(cancelled).toBe(true);
    expect(pulled).toBe(0);
  });

  it('parses multi-chunk UTF-8 JSON within the body cap', async () => {
    const payload = new TextEncoder().encode(JSON.stringify({ name: 'Quán Cà Phê Việt' }));
    const split = 12;
    const graph = new Graph(APP.appSecret, 'v24.0', async () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(payload.slice(0, split));
          controller.enqueue(payload.slice(split));
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
    });
    await expect(graph.call<{ name: string }>('GET', 'me', { token: 'user-token' })).resolves.toEqual({ name: 'Quán Cà Phê Việt' });
  });

  it('extracts the longest estimated_time_to_regain_access from x-business-use-case-usage onto GraphError', async () => {
    const callWithHeader = async (headerValue: string | null): Promise<GraphError> => {
      const graph = new Graph(
        APP.appSecret,
        'v24.0',
        async () =>
          new Response(JSON.stringify({ error: { code: 80004, message: 'Too many calls' } }), {
            status: 400,
            headers: {
              'content-type': 'application/json',
              ...(headerValue === null ? {} : { 'x-business-use-case-usage': headerValue }),
            },
          }),
      );
      return graph.call('GET', 'act_1001/insights', { token: 'user-token' }).then(
        () => {
          throw new Error('expected GraphError');
        },
        (e: unknown) => {
          expect(e).toBeInstanceOf(GraphError);
          return e as GraphError;
        },
      );
    };

    const withBuc = await callWithHeader(
      JSON.stringify({
        act_1001: [
          { type: 'ads_insights', call_count: 100, estimated_time_to_regain_access: 12 },
          { type: 'ads_management', call_count: 100, estimated_time_to_regain_access: 27 },
        ],
      }),
    );
    expect(withBuc.retryAfterMs).toBe(27 * 60_000);

    const cappedBuc = await callWithHeader(
      JSON.stringify({ act_1001: [{ type: 'ads_insights', estimated_time_to_regain_access: META_BUC_MAX_RETRY_MINUTES + 500 }] }),
    );
    expect(cappedBuc.retryAfterMs).toBe(META_BUC_MAX_RETRY_MINUTES * 60_000);

    expect((await callWithHeader(JSON.stringify({ act_1001: [{ estimated_time_to_regain_access: 0 }] }))).retryAfterMs).toBeUndefined();
    expect((await callWithHeader('not json')).retryAfterMs).toBeUndefined();
    expect((await callWithHeader(null)).retryAfterMs).toBeUndefined();
  });

  it('returns false when Meta rejects leadgen even if best-effort fallback without leadgen succeeds (#13746)', async () => {
    const requestedFields: string[] = [];
    const graph = new Graph(APP.appSecret, 'v24.0', async (_input, init) => {
      const form = new URLSearchParams(String(init?.body ?? ''));
      const fields = form.get('subscribed_fields') ?? '';
      requestedFields.push(fields);
      if (fields.includes('leadgen')) {
        return new Response(JSON.stringify({ error: { code: 200, message: '(#200) Requires leads_retrieval permission' } }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const fullScopes = ['pages_manage_metadata', 'pages_read_user_content', 'pages_messaging', 'leads_retrieval'];
    expect(await subscribeFacebookPageWebhooks(graph, '111', 'page-token-111', fullScopes)).toBe(false);
    expect(requestedFields).toEqual(['feed,messages,message_echoes,leadgen', 'feed,messages,message_echoes']);

    // Lead-only Page makes one attempt and reports false when leadgen is rejected.
    requestedFields.length = 0;
    expect(await subscribeFacebookPageWebhooks(graph, '111', 'page-token-111', ['pages_manage_metadata', 'leads_retrieval'])).toBe(false);
    expect(requestedFields).toEqual(['leadgen']);

    // Returns true only when Meta confirms the full request including leadgen.
    const okGraph = new Graph(APP.appSecret, 'v24.0', async () =>
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(await subscribeFacebookPageWebhooks(okGraph, '111', 'page-token-111', fullScopes)).toBe(true);
  });
});
