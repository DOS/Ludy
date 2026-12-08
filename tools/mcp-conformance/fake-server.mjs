// SPDX-License-Identifier: AGPL-3.0-only
// A fake MCP server with an OAuth 2.1 authorization server, for the test of the conformance tool (issue #4592): it follows the rules the tool
// checks, and `flaws` break one each, so the test can show that the tool names the check that fails. Not a Ludy: it keeps no data and signs with
// a key made at start. Plain Node, no dependencies.
//
// Flaws: 'no-resource-metadata', 'wrong-resource', 'no-challenge-pointer', 'no-pkce', 'any-resource', 'wrong-audience', 'readonly-missing',
// 'read-destructive', 'proposal-readonly', 'proposal-executes', 'no-proposal-tool', 'foreign-issuer', 'foreign-endpoint', 'foreign-redirect', 'missing-iss',
// for the pairing code (#7640): 'pairing-reusable', 'pairing-tells-apart', 'pairing-token-on-api', 'pairing-write-scope', 'pairing-no-token'.
// and for the member-bound grant (#7641): 'member-offered-when-off', 'member-write-allowed', 'member-gets-writes', 'grant-list-sees-all', 'revoke-keeps-working',
// 'switch-off-keeps-working', 'refusal-names-reason'. Accounts, the org and the invite are made with --sign-up as on a throwaway Ludy.
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { totpCode } from './totp.mjs';

export const FAKE_OWNER_TOKEN = 'fake-owner-token';
export const FAKE_ORG_ID = '00000000-0000-4000-8000-0000000000f0';

/** @param {{ flaws?: string[] }} [options] */
export async function startFakeServer(options = {}) {
  const flaws = new Set(options.flaws ?? []);
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'fake-key', alg: 'ES256', use: 'sig' };
  /** @type {Map<string, { redirectUri: string, state: string, challenge: string | null, resource: string | null, clientId: string, scope: string, code?: string }>} */
  const interactions = new Map();
  /** @type {Map<string, { challenge: string | null, resource: string | null, redirectUri: string, clientId: string, scope: string }>} */
  const codes = new Map();
  const tokens = new Set();
  /** @type {Set<string>} pairing codes made and not yet traded (the shape the real route takes: three groups of four) */
  const pairingCodes = new Set();
  const pairingTokens = new Set();
  const usedPairingCodes = new Set();
  /** @type {Map<string, { id: string, email: string, role: 'owner' | 'member' | null, aal2?: boolean }>} accounts made by /auth/v1/signup, by their token; aal2 once a TOTP factor was verified (inviting a member is R3, as on Ludy) */
  const accounts = new Map();
  /** @type {Map<string, { secret: string, token: string }>} factors enrolled by /auth/v1/factors, by id */
  const factors = new Map();
  const owner0 = { id: 'owner-0', email: 'owner@example.com', role: /** @type {'owner'} */ ('owner') };
  /** @type {Map<string, string>} invite token -> email */
  const invites = new Map();
  let memberSwitch = false;
  /** @type {Map<string, { id: string, userId: string, kind: 'company' | 'member', revoked: boolean, role: string | null }>} access token -> its grant */
  const grantOf = new Map();
  /** @type {{ id: string, userId: string, kind: 'company' | 'member', revoked: boolean, role: string | null }[]} */
  const grantRows = [];
  const accountOf = (/** @type {string | undefined} */ token) => (token === FAKE_OWNER_TOKEN ? owner0 : token ? accounts.get(token) : undefined);
  /** @type {Map<string, string[]>} registered redirect addresses per client (an authorization request with any other is refused, never redirected to) */
  const clients = new Map();
  /** @type {string[]} */
  const executed = [];
  let base = '';

  const json = (/** @type {import('node:http').ServerResponse} */ res, /** @type {number} */ status, /** @type {unknown} */ body, /** @type {Record<string, string>} */ headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
  const redirect = (/** @type {import('node:http').ServerResponse} */ res, /** @type {string} */ location, /** @type {Record<string, string>} */ headers = {}) => {
    res.writeHead(303, { location, ...headers });
    res.end();
  };

  const annotations = (/** @type {Record<string, unknown>} */ a) => a;
  const tools = () => {
    const list = [
      { name: 'ludy_about', title: 'About', description: 'The org.', inputSchema: { type: 'object', properties: {} }, ...(flaws.has('readonly-missing') ? {} : { annotations: annotations({ readOnlyHint: true, destructiveHint: flaws.has('read-destructive'), idempotentHint: true, openWorldHint: false }) }) },
      { name: 'ludy_conversation_note', title: 'Note', description: 'Adds a note (R1).', inputSchema: { type: 'object', properties: { conversationId: { type: 'string', format: 'uuid' } }, required: ['conversationId'] }, annotations: annotations({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }) },
    ];
    if (!flaws.has('no-proposal-tool')) {
      list.push({
        name: 'ludy_conversation_reply',
        title: 'Propose a reply',
        description: 'Proposes a reply to a customer.',
        inputSchema: { type: 'object', properties: { conversationId: { type: 'string', format: 'uuid' }, body: { type: 'string', minLength: 1 } }, required: ['conversationId', 'body'] },
        outputSchema: { type: 'object', properties: { proposalId: { type: 'string' }, status: { enum: ['pending'] } }, required: ['proposalId', 'status'] },
        annotations: annotations({ readOnlyHint: flaws.has('proposal-readonly'), destructiveHint: false, idempotentHint: false, openWorldHint: false }),
      });
    }
    return list;
  };

  const server = createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', base || 'http://localhost');
      const body = Buffer.concat(chunks).toString('utf8');
      const path = url.pathname;
      const bearer = /^Bearer (.+)$/i.exec(String(req.headers.authorization ?? ''))?.[1];
      const resource = `${base}/mcp`;

      if (path === '/.well-known/oauth-protected-resource/mcp') {
        if (flaws.has('no-resource-metadata')) return json(res, 404, { error: 'not_found' });
        return json(res, 200, { resource: flaws.has('wrong-resource') ? `${base}/elsewhere` : resource, authorization_servers: [flaws.has('foreign-issuer') ? 'http://127.0.0.1:1' : base], scopes_supported: ['ludy.read', 'ludy.engage.write'], bearer_methods_supported: ['header'], resource_name: 'Fake' });
      }
      if (path === '/.well-known/oauth-authorization-server') {
        return json(res, 200, {
          issuer: base,
          authorization_endpoint: `${base}/oauth/authorize`,
          token_endpoint: flaws.has('foreign-endpoint') ? 'http://127.0.0.1:1/oauth/token' : `${base}/oauth/token`,
          registration_endpoint: `${base}/oauth/register`,
          jwks_uri: `${base}/oauth/jwks`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          authorization_response_iss_parameter_supported: true,
          token_endpoint_auth_methods_supported: ['none'],
          scopes_supported: ['ludy.read', 'ludy.engage.write'],
        });
      }
      if (path === '/oauth/jwks') return json(res, 200, { keys: [jwk] });
      if (path === '/oauth/register' && req.method === 'POST') {
        const clientId = `client-${randomUUID()}`;
        const registered = JSON.parse(body || '{}').redirect_uris;
        clients.set(clientId, Array.isArray(registered) ? registered.filter((u) => typeof u === 'string') : []);
        return json(res, 201, { client_id: clientId });
      }

      if (path === '/oauth/authorize') {
        const q = url.searchParams;
        if (!clients.get(q.get('client_id') ?? '')?.includes(q.get('redirect_uri') ?? '')) return json(res, 400, { error: 'invalid_redirect_uri' });
        const fail = (/** @type {string} */ error) => redirect(res, `${q.get('redirect_uri')}?error=${error}&state=${q.get('state') ?? ''}`);
        if (!q.get('code_challenge') && !flaws.has('no-pkce')) return fail('invalid_request');
        if (q.get('resource') !== resource && !flaws.has('any-resource')) return fail('invalid_target');
        const uid = randomUUID();
        interactions.set(uid, { redirectUri: q.get('redirect_uri') ?? '', state: q.get('state') ?? '', challenge: q.get('code_challenge'), resource: q.get('resource'), clientId: q.get('client_id') ?? '', scope: q.get('scope') ?? '' });
        if (flaws.has('foreign-redirect')) return redirect(res, 'http://127.0.0.1:1/elsewhere');
        return redirect(res, `/oauth/interaction/${uid}`, { 'set-cookie': `_interaction=${uid}; Path=/oauth/interaction/${uid}; HttpOnly` });
      }
      const interaction = /^\/oauth\/interaction\/([^/]+)\/(details|consent)$/.exec(path);
      if (interaction) {
        const found = interactions.get(interaction[1] ?? '');
        const who = accountOf(bearer);
        if (!who) return json(res, 401, { error: 'unauthorized' });
        if (!found || !String(req.headers.cookie ?? '').includes(`_interaction=${interaction[1]}`)) return json(res, 404, { error: 'interaction_gone' });
        const offered = who.role === 'owner' || (who.role === 'member' && (memberSwitch || flaws.has('member-offered-when-off')));
        if (interaction[2] === 'details') return json(res, 200, { orgs: offered ? [{ orgId: FAKE_ORG_ID, slug: 'fake-org', name: 'Fake', role: who.role, memberGrants: memberSwitch }] : [] });
        const asked = JSON.parse(body || '{}');
        const kind = asked.kind === 'member' ? 'member' : 'company';
        if (!offered || (kind === 'company' && who.role !== 'owner')) return json(res, 403, { error: 'forbidden' });
        if (kind === 'member' && Array.isArray(asked.writes) && asked.writes.length > 0 && !flaws.has('member-write-allowed')) return json(res, 422, { error: 'invalid' });
        found.account = who;
        found.kind = kind;
        return json(res, 200, { redirectTo: `${base}/oauth/authorize/${interaction[1]}` });
      }
      const resume = /^\/oauth\/authorize\/([^/]+)$/.exec(path);
      if (resume) {
        const found = interactions.get(resume[1] ?? '');
        if (!found) return json(res, 404, { error: 'interaction_gone' });
        const code = randomUUID();
        codes.set(code, { challenge: found.challenge, resource: found.resource, redirectUri: found.redirectUri, clientId: found.clientId, scope: found.scope, account: found.account ?? owner0, kind: found.kind ?? 'company' });
        return redirect(res, `${found.redirectUri}?code=${code}&state=${found.state}${flaws.has('missing-iss') ? '' : `&iss=${encodeURIComponent(base)}`}`);
      }
      if (path === '/oauth/token' && req.method === 'POST') {
        const form = new URLSearchParams(body);
        const grant = codes.get(form.get('code') ?? '');
        if (!grant) return json(res, 400, { error: 'invalid_grant' });
        if (grant.challenge && createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== grant.challenge) return json(res, 400, { error: 'invalid_grant' });
        const header = Buffer.from(JSON.stringify({ alg: 'ES256', typ: 'at+jwt', kid: 'fake-key' })).toString('base64url');
        const payload = Buffer.from(JSON.stringify({ iss: base, aud: flaws.has('wrong-audience') ? `${base}/elsewhere` : resource, exp: Math.floor(Date.now() / 1000) + 600, client_id: grant.clientId, scope: grant.scope, sub: 'fake-user' })).toString('base64url');
        const signature = sign('sha256', Buffer.from(`${header}.${payload}`), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
        const access = `${header}.${payload}.${signature}`;
        tokens.add(access);
        const made = { id: randomUUID(), userId: grant.account.id, kind: grant.kind, revoked: false, role: grant.account.role };
        grantOf.set(access, made);
        grantRows.push(made);
        return json(res, 200, { access_token: access, token_type: 'Bearer', expires_in: 600, refresh_token: randomUUID(), scope: grant.scope });
      }

      // The pairing token is for /mcp alone: one that the API accepts is the flaw, whichever procedure it asks (before the routes of the accounts, which would answer first).
      if (path.startsWith('/api/rpc/') && bearer && pairingTokens.has(bearer) && flaws.has('pairing-token-on-api')) return json(res, 200, { json: [] });
      if (path === '/api/rpc/mcp/pairing/issue' && req.method === 'POST') {
        if (accountOf(bearer)?.role !== 'owner') return json(res, 401, { error: 'unauthorized' });
        if (req.headers['x-ludy-org'] !== 'fake-org') return json(res, 400, { error: 'org_required' });
        const symbols = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
        const group = () => Array.from({ length: 4 }, () => symbols[Math.floor(Math.random() * symbols.length)]).join('');
        const code = `${group()}-${group()}-${group()}`;
        pairingCodes.add(code);
        return json(res, 200, { json: { code, expiresAt: new Date(Date.now() + 600_000).toISOString() } });
      }
      if (path === '/oauth/pairing/redeem' && req.method === 'POST') {
        let raw = '';
        try {
          raw = String(JSON.parse(body || '{}').code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        } catch {
          raw = '';
        }
        const dashed = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
        const known = pairingCodes.has(dashed) && (!usedPairingCodes.has(dashed) || flaws.has('pairing-reusable'));
        if (!known) {
          const wasUsed = usedPairingCodes.has(dashed) && flaws.has('pairing-tells-apart');
          return json(res, 400, { error: 'invalid_grant', error_description: wasUsed ? 'The pairing code was already used' : 'The pairing code is not valid' }, { 'cache-control': 'no-store' });
        }
        usedPairingCodes.add(dashed);
        const token = `lpt_${randomUUID().replace(/-/g, '')}`;
        pairingTokens.add(token);
        return json(res, 200, { access_token: flaws.has('pairing-no-token') ? 'plain-token' : token, token_type: 'Bearer', expires_in: 2_592_000, scope: flaws.has('pairing-write-scope') ? 'ludy.read ludy.engage.write' : 'ludy.read' }, { 'cache-control': 'no-store' });
      }
      if (path === '/auth/v1/signup' && req.method === 'POST') {
        const email = String(JSON.parse(body || '{}').email ?? '');
        const token = `acct-${randomUUID()}`;
        accounts.set(token, { id: `user-${accounts.size + 1}`, email, role: null });
        return json(res, 200, { access_token: token });
      }
      if (path === '/api/rpc/org/create' && req.method === 'POST') {
        const who = accountOf(bearer);
        if (!who) return json(res, 401, { error: 'unauthorized' });
        who.role = 'owner';
        return json(res, 200, { json: { orgId: FAKE_ORG_ID, slug: 'fake-org', name: 'Fake', role: 'owner' } });
      }
      if (path === '/auth/v1/factors' && req.method === 'POST') {
        if (!accountOf(bearer)) return json(res, 401, { error: 'unauthorized' });
        const secret = Array.from({ length: 32 }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[Math.floor(Math.random() * 32)]).join('');
        const id = randomUUID();
        factors.set(id, { secret, token: bearer ?? '' });
        return json(res, 200, { id, type: 'totp', totp: { secret } });
      }
      const factorRoute = /^\/auth\/v1\/factors\/([^/]+)\/(challenge|verify)$/.exec(path);
      if (factorRoute && req.method === 'POST') {
        const factor = factors.get(factorRoute[1] ?? '');
        if (!factor || factor.token !== bearer) return json(res, 404, { error: 'not_found' });
        if (factorRoute[2] === 'challenge') return json(res, 200, { id: randomUUID() });
        const now = Date.now();
        const sent = String(JSON.parse(body || '{}').code ?? '');
        if (![now - 30_000, now, now + 30_000].some((at) => totpCode(factor.secret, at) === sent)) return json(res, 422, { error: 'invalid_code' });
        const account = accounts.get(bearer ?? '');
        if (!account) return json(res, 401, { error: 'unauthorized' });
        account.aal2 = true;
        return json(res, 200, { access_token: bearer });
      }
      if (path === '/api/rpc/org/invite' && req.method === 'POST') {
        if (accountOf(bearer)?.role !== 'owner') return json(res, 403, { error: 'forbidden' });
        if (!accountOf(bearer)?.aal2) return json(res, 403, { error: 'STEP_UP_REQUIRED' });
        const email = String(JSON.parse(body || '{}').json?.email ?? '');
        const token = randomUUID();
        invites.set(token, email);
        return json(res, 200, { json: { inviteId: randomUUID(), email, role: 'member', expiresAt: new Date(Date.now() + 86_400_000).toISOString(), acceptPath: `/accept#${token}` } });
      }
      if (path === '/api/rpc/invites/accept' && req.method === 'POST') {
        const who = accountOf(bearer);
        const email = invites.get(String(JSON.parse(body || '{}').json?.token ?? ''));
        if (!who || !email || email !== who.email) return json(res, 400, { error: 'invalid_invite' });
        who.role = 'member';
        return json(res, 200, { json: { orgId: FAKE_ORG_ID, slug: 'fake-org', name: 'Fake', role: 'member' } });
      }
      if (path === '/api/rpc/mcp/memberGrants/set' && req.method === 'POST') {
        if (accountOf(bearer)?.role !== 'owner') return json(res, 403, { error: 'forbidden' });
        memberSwitch = JSON.parse(body || '{}').json?.enabled === true;
        return json(res, 200, { json: { enabled: memberSwitch } });
      }
      if (path === '/api/rpc/mcp/grant/list' && req.method === 'POST') {
        const who = accountOf(bearer);
        if (!who || who.role === null) return json(res, 401, { error: 'unauthorized' });
        const rows = grantRows
          .filter((g) => who.role === 'owner' || g.userId === who.id || flaws.has('grant-list-sees-all'))
          .map((g) => ({ id: g.id, userId: g.userId, clientId: 'conformance', clientName: 'Ludy MCP conformance check', clientHost: '127.0.0.1', scopes: ['ludy.read'], createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(), lastUsedAt: null, revokedAt: g.revoked ? new Date().toISOString() : null, kind: g.kind, mine: g.userId === who.id }));
        return json(res, 200, { json: rows });
      }
      if (path === '/api/rpc/mcp/grant/revoke' && req.method === 'POST') {
        const who = accountOf(bearer);
        const target = grantRows.find((g) => g.id === JSON.parse(body || '{}').json?.grantId);
        if (!who || !target || (who.role !== 'owner' && target.userId !== who.id)) return json(res, 404, { error: 'not_found' });
        target.revoked = true;
        return json(res, 200, { json: { grantId: target.id, revoked: true } });
      }
      if (path.startsWith('/api/rpc/') && req.method === 'POST') {
        return json(res, 401, { error: 'unauthorized' });
      }

      if (path === '/mcp' && req.method === 'POST') {
        const g = bearer ? grantOf.get(bearer) : undefined;
        const ended = g && ((g.revoked && !flaws.has('revoke-keeps-working')) || (g.kind === 'member' && g.role === 'member' && !memberSwitch && !flaws.has('switch-off-keeps-working')));
        if (!bearer || !(tokens.has(bearer) || pairingTokens.has(bearer)) || ended) {
          const pointer = flaws.has('no-challenge-pointer') ? '' : `, resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`;
          return json(res, 401, { error: flaws.has('refusal-names-reason') && ended ? 'the grant was revoked' : 'unauthorized' }, { 'www-authenticate': `Bearer scope="ludy.read"${pointer}` });
        }
        const call = JSON.parse(body || '{}');
        if (call.method === 'initialize') return json(res, 200, { jsonrpc: '2.0', id: call.id, result: { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } } });
        if (call.method === 'tools/list') {
          const g = grantOf.get(bearer);
          const listed = g?.kind === 'member' && !flaws.has('member-gets-writes') ? tools().filter((t) => t.annotations?.readOnlyHint === true) : tools();
          return json(res, 200, { jsonrpc: '2.0', id: call.id, result: { tools: listed } });
        }
        if (call.method === 'tools/call') {
          if (call.params?.name === 'ludy_conversation_reply') {
            if (flaws.has('proposal-executes')) {
              executed.push(call.params.name);
              return json(res, 200, { jsonrpc: '2.0', id: call.id, result: { content: [{ type: 'text', text: '{}' }], structuredContent: { sent: true, messageId: randomUUID() }, isError: false } });
            }
            const out = { proposalId: randomUUID(), status: 'pending' };
            return json(res, 200, { jsonrpc: '2.0', id: call.id, result: { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out, isError: false } });
          }
          return json(res, 200, { jsonrpc: '2.0', id: call.id, error: { code: -32602, message: 'Unknown tool' } });
        }
        return json(res, 200, { jsonrpc: '2.0', id: call.id ?? null, error: { code: -32601, message: 'Method not found' } });
      }
      return json(res, 404, { error: 'not_found' });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  base = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;
  return { url: base, executed, close: () => new Promise((resolve) => server.close(() => resolve(undefined))) };
}
