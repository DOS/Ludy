// SPDX-License-Identifier: AGPL-3.0-only
// The org provisioning client against a fake gateway (#7278, #5673): the provisioning token (scope agents:provision, no grant),
// an idempotent create of the default assistant for the gm coworker, the removal of a disabled one, and the refusals that make no call.
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ExternalAgentHttpError, ExternalAgentValidationError, createAgentProvisioningHttpClient } from '../src/index.ts';

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const ORG = '0192f3c2-7a51-7c3e-9b0f-1a2b3c4d5e6f';
const AGENT = 'agent-123';

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | null;
}

function fakeGateway(answer: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? 'GET', url: String(input), headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)), body: typeof init?.body === 'string' ? init.body : null };
    calls.push(call);
    return answer(call);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const config = { gatewayUrl: 'https://gateway.example.test', clientId: 'client-1', keyId: 'key-1', privateKeyPem: privateKey };

describe('createAgentProvisioningHttpClient (#7278)', () => {
  it('asks for a provisioning token with no grant, then creates the default assistant of the org', async () => {
    const gateway = fakeGateway((call) => (call.url.endsWith('/oauth/token') ? json({ access_token: 'tok-1', expires_in: 300 }) : json({ agent_id: AGENT, role: 'vy', name: 'Vy', status: 'provisioning' }, 201)));
    const client = createAgentProvisioningHttpClient(config, { fetch: gateway.fetchImpl });
    const result = await client.provisionOrgDefault({ orgId: ORG, coworkerKey: 'gm', displayName: 'Vy' });
    expect(result).toEqual({ externalAgentId: AGENT, externalGrantId: null, status: 'active' });
    const [token, create] = gateway.calls;
    expect(token?.url).toBe('https://gateway.example.test/v1/apps/oauth/token');
    const form = new URLSearchParams(token?.body ?? '');
    expect(form.get('scope')).toBe('agents:provision');
    expect(form.get('grant_type')).toBe('client_credentials');
    expect(form.has('grant_id')).toBe(false);
    expect(form.has('member')).toBe(false);
    expect(create?.method).toBe('POST');
    expect(create?.url).toBe(`https://gateway.example.test/v1/apps/orgs/${ORG}/agents`);
    expect(create?.headers.authorization).toBe('Bearer tok-1');
    expect(JSON.parse(create?.body ?? '{}')).toEqual({ role: 'vy', name: 'Vy' });
  });

  it('reuses the token for later calls and asks again after it expired', async () => {
    let clock = 1_000_000;
    const gateway = fakeGateway((call) => (call.url.endsWith('/oauth/token') ? json({ access_token: `tok-${clock}`, expires_in: 60 }) : json({ agent_id: AGENT, status: 'running' })));
    const client = createAgentProvisioningHttpClient(config, { fetch: gateway.fetchImpl, now: () => clock });
    await client.provisionOrgDefault({ orgId: ORG, coworkerKey: 'gm' });
    await client.provisionOrgDefault({ orgId: ORG, coworkerKey: 'gm' });
    expect(gateway.calls.filter((c) => c.url.endsWith('/oauth/token'))).toHaveLength(1);
    clock += 120_000;
    await client.provisionOrgDefault({ orgId: ORG, coworkerKey: 'gm' });
    expect(gateway.calls.filter((c) => c.url.endsWith('/oauth/token'))).toHaveLength(2);
  });

  it('answers the same agent on a repeated create (the gateway is idempotent) and sends no name when none is given', async () => {
    const gateway = fakeGateway((call) => (call.url.endsWith('/oauth/token') ? json({ access_token: 't', expires_in: 300 }) : json({ agent_id: AGENT, role: 'vy', name: 'Vy', status: 'running' })));
    const client = createAgentProvisioningHttpClient(config, { fetch: gateway.fetchImpl });
    const first = await client.provisionOrgDefault({ orgId: ORG, coworkerKey: 'gm' });
    const second = await client.setEntitlement({ orgId: ORG, coworkerKey: 'gm', status: 'active' });
    expect(second.externalAgentId).toBe(first.externalAgentId);
    expect(JSON.parse(gateway.calls[1]?.body ?? '{}')).toEqual({ role: 'vy' });
  });

  it('ends only the agent the gateway lists for the org, never a stored id, and treats an agent that is already gone as removed', async () => {
    const gateway = fakeGateway((call) => {
      if (call.url.endsWith('/oauth/token')) return json({ access_token: 't', expires_in: 300 });
      if (call.method === 'GET') return json({ data: [{ agent_id: AGENT, role: 'vy', status: 'running' }] });
      return json({ error: { code: 'not_found_error' } }, 404);
    });
    const client = createAgentProvisioningHttpClient(config, { fetch: gateway.fetchImpl });
    // No stored id (a disabled row that holds none): the org's live agent is ended, and an agent that is already gone (404) counts as removed.
    const result = await client.setEntitlement({ orgId: ORG, coworkerKey: 'gm', status: 'disabled' });
    expect(result).toEqual({ orgId: ORG, coworkerKey: 'gm', status: 'disabled', externalAgentId: null, externalGrantId: null, removedAgentId: AGENT });
    // The stored id is another org's agent (an admin typed it): it is never sent anywhere. The live agent is still ended, but the row is kept (the gateway has not listed the stored id as gone).
    await expect(client.setEntitlement({ orgId: ORG, coworkerKey: 'gm', status: 'disabled', externalAgentId: 'foreign-agent' })).rejects.toMatchObject({ status: 409, errorCode: 'agent_not_confirmed_gone', retryable: true });
    const removals = gateway.calls.filter((c) => c.method === 'DELETE');
    expect(removals.map((c) => c.url)).toEqual([`https://gateway.example.test/v1/apps/orgs/${ORG}/agents/${AGENT}`, `https://gateway.example.test/v1/apps/orgs/${ORG}/agents/${AGENT}`]);
    expect(gateway.calls.some((c) => c.url.includes('foreign-agent'))).toBe(false);
  });

  it('finds the live agent of the org when a disabled entitlement holds no agent id, skipping gone, and ends provisioning agents too (L2, #7295)', async () => {
    for (const status of ['running', 'provisioning']) {
      const gateway = fakeGateway((call) => {
        if (call.url.endsWith('/oauth/token')) return json({ access_token: 't', expires_in: 300 });
        if (call.method === 'GET') return json({ data: [{ agent_id: 'old', role: 'vy', status: 'gone' }, { agent_id: AGENT, role: 'vy', status }] });
        return json({ agent_id: AGENT, removed: true });
      });
      const client = createAgentProvisioningHttpClient(config, { fetch: gateway.fetchImpl });
      await client.setEntitlement({ orgId: ORG, coworkerKey: 'gm', status: 'disabled' });
      expect(gateway.calls.find((c) => c.method === 'DELETE')?.url.endsWith(`/agents/${AGENT}`)).toBe(true);
    }
  });

  it('ends the live agent and keeps the removal open when an org has both a live and a pending agent (L2, #7295)', async () => {
    const gateway = fakeGateway((call) => {
      if (call.url.endsWith('/oauth/token')) return json({ access_token: 't', expires_in: 300 });
      if (call.method === 'GET') {
        return json({
          data: [
            { role: 'vy', name: 'Vy', status: 'pending' },
            { agent_id: AGENT, role: 'vy', status: 'running' },
          ],
        });
      }
      return json({ agent_id: AGENT, removed: true });
    });
    const client = createAgentProvisioningHttpClient(config, { fetch: gateway.fetchImpl });
    await expect(client.setEntitlement({ orgId: ORG, coworkerKey: 'gm', status: 'disabled', externalAgentId: AGENT })).rejects.toMatchObject({
      status: 409,
      errorCode: 'agent_pending',
      retryable: true,
    });
    expect(gateway.calls.find((c) => c.method === 'DELETE')?.url.endsWith(`/agents/${AGENT}`)).toBe(true);
  });

  it('keeps the removal pending while the only agent of the org is still being made, including when agent_id is omitted as the gateway sends (L2, #7295)', async () => {
    for (const pendingItem of [{ agent_id: AGENT, role: 'vy', status: 'pending' }, { role: 'vy', name: 'Vy', status: 'pending' }]) {
      const gateway = fakeGateway((call) => (call.url.endsWith('/oauth/token') ? json({ access_token: 't', expires_in: 300 }) : json({ data: [pendingItem] })));
      const client = createAgentProvisioningHttpClient(config, { fetch: gateway.fetchImpl });
      await expect(client.setEntitlement({ orgId: ORG, coworkerKey: 'gm', status: 'disabled' })).rejects.toMatchObject({ status: 409, errorCode: 'agent_pending', retryable: true });
      expect(gateway.calls.some((c) => c.method === 'DELETE')).toBe(false);
    }
  });

  it('never clears a stored agent id on the absence of an agent alone: it needs the gateway to list that agent as gone, and a list that is only a part proves nothing', async () => {
    const answer = (body: unknown) => fakeGateway((call) => (call.url.endsWith('/oauth/token') ? json({ access_token: 't', expires_in: 300 }) : json(body)));
    const disable = (gateway: ReturnType<typeof fakeGateway>) => createAgentProvisioningHttpClient(config, { fetch: gateway.fetchImpl }).setEntitlement({ orgId: ORG, coworkerKey: 'gm', status: 'disabled', externalAgentId: AGENT });
    // An empty list, or one that lists other agents only: the stored agent may be running and billed, so the row is kept (a retryable answer about the org).
    await expect(disable(answer({ data: [] }))).rejects.toMatchObject({ status: 409, errorCode: 'agent_not_confirmed_gone', retryable: true });
    await expect(disable(answer({ data: [{ agent_id: 'other', role: 'vy', status: 'gone' }] }))).rejects.toMatchObject({ errorCode: 'agent_not_confirmed_gone' });
    // A page with more after it (any usual marker) and no live agent on it: the agent may be on another page.
    await expect(disable(answer({ data: [], has_more: true }))).rejects.toMatchObject({ status: 409, errorCode: 'agent_list_incomplete', retryable: true });
    await expect(disable(answer({ data: [], next_cursor: 'abc' }))).rejects.toMatchObject({ errorCode: 'agent_list_incomplete' });
    await expect(disable(answer({ data: [{ agent_id: AGENT, role: 'vy', status: 'gone' }], has_more: true }))).rejects.toMatchObject({ errorCode: 'agent_list_incomplete' });
    // The gateway listing that very agent as gone is the proof: the ids are cleared. A live agent on a partial page is still ended.
    const gone = answer({ data: [{ agent_id: AGENT, role: 'vy', status: 'gone' }] });
    expect(await disable(gone)).toMatchObject({ externalAgentId: null, externalGrantId: null });
    const partialLive = fakeGateway((call) => {
      if (call.url.endsWith('/oauth/token')) return json({ access_token: 't', expires_in: 300 });
      if (call.method === 'GET') return json({ data: [{ agent_id: AGENT, role: 'vy', status: 'running' }], has_more: true });
      return json({ agent_id: AGENT, removed: true });
    });
    await disable(partialLive);
    expect(partialLive.calls.some((c) => c.method === 'DELETE')).toBe(true);
    // A live agent that is not the stored one, on a partial page (#7291): it is ended, and the row is still kept, because the stored agent may be on another page.
    const otherLive = fakeGateway((call) => {
      if (call.url.endsWith('/oauth/token')) return json({ access_token: 't', expires_in: 300 });
      if (call.method === 'GET') return json({ data: [{ agent_id: 'other-live', role: 'vy', status: 'running' }], has_more: true });
      return json({ agent_id: 'other-live', removed: true });
    });
    await expect(disable(otherLive)).rejects.toMatchObject({ status: 409, errorCode: 'agent_list_incomplete', retryable: true });
    expect(otherLive.calls.find((c) => c.method === 'DELETE')?.url.endsWith('/agents/other-live')).toBe(true);
    // A complete list that does not name the stored agent at all, next to the live one just ended: absence is not a confirmation, so the row is kept and a queue entry stays queued (#7291).
    const absent = fakeGateway((call) => {
      if (call.url.endsWith('/oauth/token')) return json({ access_token: 't', expires_in: 300 });
      if (call.method === 'GET') return json({ data: [{ agent_id: 'other-live', role: 'vy', status: 'running' }] });
      return json({ agent_id: 'other-live', removed: true });
    });
    await expect(disable(absent)).rejects.toMatchObject({ status: 409, errorCode: 'agent_not_confirmed_gone', retryable: true });
    expect(absent.calls.find((c) => c.method === 'DELETE')?.url.endsWith('/agents/other-live')).toBe(true);
    // A complete list that shows the stored agent too, in any state but gone, next to the live one just ended (N1): the row is kept, so the stored agent is not forgotten while it may still run.
    for (const status of ['running', 'stopped', 'provisioning', 'pending']) {
      const both = fakeGateway((call) => {
        if (call.url.endsWith('/oauth/token')) return json({ access_token: 't', expires_in: 300 });
        if (call.method === 'GET') return json({ data: [{ agent_id: 'other-live', role: 'vy', status: 'running' }, { agent_id: AGENT, role: 'vy', status }] });
        return json({ agent_id: 'other-live', removed: true });
      });
      await expect(disable(both)).rejects.toMatchObject({
        status: 409,
        errorCode: status === 'pending' ? 'agent_pending' : 'agent_not_confirmed_gone',
        retryable: true,
      });
      expect(both.calls.find((c) => c.method === 'DELETE')?.url.endsWith('/agents/other-live')).toBe(true);
    }
  });

  it('makes no call for a suspension and none for an org with no live agent to remove', async () => {
    const gateway = fakeGateway((call) => (call.url.endsWith('/oauth/token') ? json({ access_token: 't', expires_in: 300 }) : json({ data: [] })));
    const client = createAgentProvisioningHttpClient(config, { fetch: gateway.fetchImpl });
    const suspended = await client.setEntitlement({ orgId: ORG, coworkerKey: 'gm', status: 'suspended', externalAgentId: AGENT, externalGrantId: 'grant-1' });
    expect(suspended).toMatchObject({ status: 'suspended', externalAgentId: AGENT, externalGrantId: 'grant-1' });
    expect(gateway.calls).toHaveLength(0);
    await client.setEntitlement({ orgId: ORG, coworkerKey: 'gm', status: 'disabled' });
    expect(gateway.calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('refuses a coworker the gateway does not provision, with no call at all', async () => {
    const gateway = fakeGateway(() => json({}));
    const client = createAgentProvisioningHttpClient(config, { fetch: gateway.fetchImpl });
    await expect(client.provisionOrgDefault({ orgId: ORG, coworkerKey: 'system' })).rejects.toBeInstanceOf(ExternalAgentValidationError);
    await expect(client.setEntitlement({ orgId: ORG, coworkerKey: 'hr', status: 'active' })).rejects.toBeInstanceOf(ExternalAgentValidationError);
    expect(gateway.calls).toHaveLength(0);
  });

  it('provisions and removes all 4 Ludy coworker roles (vy, ly, dy, uy) with role-isolated GET/DELETE and grant_id extraction (#7289)', async () => {
    const cases = [
      { coworkerKey: 'gm', role: 'vy', displayName: 'Vy', agentId: 'agent-vy', grantId: 'grant-vy' },
      { coworkerKey: 'finance', role: 'ly', displayName: 'Ly', agentId: 'agent-ly', grantId: 'grant-ly' },
      { coworkerKey: 'sales', role: 'dy', displayName: 'Dy', agentId: 'agent-dy', grantId: 'grant-dy' },
      { coworkerKey: 'marketing', role: 'uy', displayName: 'Uy', agentId: 'agent-uy', grantId: 'grant-uy' },
    ] as const;

    const gateway = fakeGateway((call) => {
      if (call.url.endsWith('/oauth/token')) return json({ access_token: 'tok-all', expires_in: 300 });
      if (call.method === 'POST') {
        const body = JSON.parse(call.body ?? '{}') as { role?: string; name?: string };
        const match = cases.find((c) => c.role === body.role);
        if (!match) return json({ error: { code: 'unknown_role' } }, 400);
        return json({ agent_id: match.agentId, grant_id: match.grantId, role: match.role, name: body.name ?? match.displayName, status: 'running' }, 201);
      }
      if (call.method === 'GET') {
        return json({
          data: cases.map((c) => ({ agent_id: c.agentId, grant_id: c.grantId, role: c.role, status: 'running' })),
        });
      }
      if (call.method === 'DELETE') {
        return json({ removed: true });
      }
      return json({ error: { code: 'unexpected' } }, 500);
    });

    const client = createAgentProvisioningHttpClient(config, { fetch: gateway.fetchImpl });
    for (const item of cases) {
      const activated = await client.setEntitlement({
        orgId: ORG,
        coworkerKey: item.coworkerKey,
        status: 'active',
        displayName: item.displayName,
      });
      expect(activated).toEqual({
        orgId: ORG,
        coworkerKey: item.coworkerKey,
        status: 'active',
        externalAgentId: item.agentId,
        externalGrantId: item.grantId,
      });
    }

    const postBodies = gateway.calls.filter((c) => c.method === 'POST' && !c.url.endsWith('/oauth/token')).map((c) => JSON.parse(c.body ?? '{}'));
    expect(postBodies).toEqual([
      { role: 'vy', name: 'Vy' },
      { role: 'ly', name: 'Ly' },
      { role: 'dy', name: 'Dy' },
      { role: 'uy', name: 'Uy' },
    ]);

    // Removing each coworker deletes only that role's agent id.
    for (const item of cases) {
      const disabled = await client.setEntitlement({
        orgId: ORG,
        coworkerKey: item.coworkerKey,
        status: 'disabled',
        externalAgentId: item.agentId,
      });
      expect(disabled).toEqual({
        orgId: ORG,
        coworkerKey: item.coworkerKey,
        status: 'disabled',
        externalAgentId: null,
        externalGrantId: null,
        removedAgentId: item.agentId,
      });
    }

    const deletedUrls = gateway.calls.filter((c) => c.method === 'DELETE').map((c) => c.url);
    expect(deletedUrls).toEqual(cases.map((c) => `https://gateway.example.test/v1/apps/orgs/${ORG}/agents/${c.agentId}`));
  });

  it('refuses an org reference that could change the path, and a name that is empty, too long or has control characters', async () => {
    const gateway = fakeGateway((call) => (call.url.endsWith('/oauth/token') ? json({ access_token: 't', expires_in: 300 }) : json({ agent_id: AGENT })));
    const client = createAgentProvisioningHttpClient(config, { fetch: gateway.fetchImpl });
    await expect(client.provisionOrgDefault({ orgId: '../other', coworkerKey: 'gm' })).rejects.toBeInstanceOf(ExternalAgentValidationError);
    await expect(client.provisionOrgDefault({ orgId: ORG, coworkerKey: 'gm', displayName: 'x'.repeat(65) })).rejects.toBeInstanceOf(ExternalAgentValidationError);
    await expect(client.provisionOrgDefault({ orgId: ORG, coworkerKey: 'gm', displayName: 'a\nb' })).rejects.toBeInstanceOf(ExternalAgentValidationError);
    await expect(client.provisionOrgDefault({ orgId: ORG, coworkerKey: 'gm', displayName: '   ' })).rejects.toBeInstanceOf(ExternalAgentValidationError);
    expect(gateway.calls).toHaveLength(0);
  });

  it('turns a gateway refusal into a typed error that says whether to retry, and drops a rejected token', async () => {
    let tokens = 0;
    const gateway = fakeGateway((call) => {
      if (call.url.endsWith('/oauth/token')) {
        tokens += 1;
        return json({ access_token: `t${tokens}`, expires_in: 300 });
      }
      return tokens === 1 ? json({ error: { code: 'authentication_error', message: 'expired' } }, 401) : json({ error: { code: 'payment_required' } }, 402);
    });
    const client = createAgentProvisioningHttpClient(config, { fetch: gateway.fetchImpl });
    await expect(client.provisionOrgDefault({ orgId: ORG, coworkerKey: 'gm' })).rejects.toMatchObject({ status: 401, retryable: false });
    await expect(client.provisionOrgDefault({ orgId: ORG, coworkerKey: 'gm' })).rejects.toMatchObject({ status: 402, errorCode: 'payment_required' });
    expect(tokens).toBe(2);
    const unavailable = fakeGateway((call) => (call.url.endsWith('/oauth/token') ? json({ access_token: 't', expires_in: 300 }) : json({ error: { code: 'unavailable' } }, 503)));
    const retry = createAgentProvisioningHttpClient(config, { fetch: unavailable.fetchImpl });
    await expect(retry.provisionOrgDefault({ orgId: ORG, coworkerKey: 'gm' })).rejects.toMatchObject({ status: 503, retryable: true });
    // A refusal of the client at the token endpoint (a bad scope, say) is reported as a rejected credential, so a sweep stops on it.
    const badScope = fakeGateway(() => json({ error: { code: 'invalid_scope' } }, 400));
    const refused = createAgentProvisioningHttpClient(config, { fetch: badScope.fetchImpl });
    await expect(refused.provisionOrgDefault({ orgId: ORG, coworkerKey: 'gm' })).rejects.toMatchObject({ status: 401, errorCode: 'invalid_scope' });
  });

  it('fails when the answer carries no agent id, and refuses calls after close', async () => {
    const gateway = fakeGateway((call) => (call.url.endsWith('/oauth/token') ? json({ access_token: 't', expires_in: 300 }) : json({ role: 'vy' })));
    const client = createAgentProvisioningHttpClient(config, { fetch: gateway.fetchImpl });
    await expect(client.provisionOrgDefault({ orgId: ORG, coworkerKey: 'gm' })).rejects.toBeInstanceOf(ExternalAgentHttpError);
    client.close();
    await expect(client.provisionOrgDefault({ orgId: ORG, coworkerKey: 'gm' })).rejects.toBeInstanceOf(ExternalAgentValidationError);
  });

  it('refuses an http gateway that is not on localhost, as the chat client does', () => {
    expect(() => createAgentProvisioningHttpClient({ ...config, gatewayUrl: 'http://gateway.example.test' })).toThrow(ExternalAgentValidationError);
  });

  it('wires grant_id from POST responses into externalGrantId and omits it when absent, blank, pending, or gone (#7289)', async () => {
    const withGrant = fakeGateway((call) =>
      call.url.endsWith('/oauth/token')
        ? json({ access_token: 't', expires_in: 300 })
        : json({ agent_id: AGENT, grant_id: '  grant-123  ', role: 'vy', name: 'Vy', status: 'running' }, 201),
    );
    const client = createAgentProvisioningHttpClient(config, { fetch: withGrant.fetchImpl });
    expect(await client.provisionOrgDefault({ orgId: ORG, coworkerKey: 'gm', displayName: 'Vy', grantId: 'fallback-grant' })).toEqual({
      externalAgentId: AGENT,
      externalGrantId: 'grant-123',
      status: 'active',
    });
    expect(await client.setEntitlement({ orgId: ORG, coworkerKey: 'gm', status: 'active', externalGrantId: 'fallback-grant' })).toEqual({
      orgId: ORG,
      coworkerKey: 'gm',
      status: 'active',
      externalAgentId: AGENT,
      externalGrantId: 'grant-123',
    });

    const blankGrant = fakeGateway((call) =>
      call.url.endsWith('/oauth/token') ? json({ access_token: 't', expires_in: 300 }) : json({ agent_id: AGENT, grant_id: '   ', role: 'vy', status: 'running' }),
    );
    expect(await createAgentProvisioningHttpClient(config, { fetch: blankGrant.fetchImpl }).provisionOrgDefault({ orgId: ORG, coworkerKey: 'gm' })).toEqual({
      externalAgentId: AGENT,
      externalGrantId: null,
      status: 'active',
    });

    for (const status of ['pending', 'gone']) {
      const inactive = fakeGateway((call) =>
        call.url.endsWith('/oauth/token') ? json({ access_token: 't', expires_in: 300 }) : json({ agent_id: AGENT, grant_id: 'grant-should-omit', role: 'vy', status }),
      );
      expect(await createAgentProvisioningHttpClient(config, { fetch: inactive.fetchImpl }).provisionOrgDefault({ orgId: ORG, coworkerKey: 'gm' })).toEqual({
        externalAgentId: AGENT,
        externalGrantId: null,
        status: 'active',
      });
    }
  });

  it('rejects a malformed grant_id from POST or GET responses (#7289)', async () => {
    const badPost = fakeGateway((call) =>
      call.url.endsWith('/oauth/token') ? json({ access_token: 't', expires_in: 300 }) : json({ agent_id: AGENT, grant_id: 'grant\nbad', role: 'vy', status: 'running' }),
    );
    await expect(createAgentProvisioningHttpClient(config, { fetch: badPost.fetchImpl }).provisionOrgDefault({ orgId: ORG, coworkerKey: 'gm' })).rejects.toMatchObject({
      status: 502,
      retryable: false,
    });

    const tooLongPost = fakeGateway((call) =>
      call.url.endsWith('/oauth/token') ? json({ access_token: 't', expires_in: 300 }) : json({ agent_id: AGENT, grant_id: 'g'.repeat(129), role: 'vy', status: 'running' }),
    );
    await expect(createAgentProvisioningHttpClient(config, { fetch: tooLongPost.fetchImpl }).provisionOrgDefault({ orgId: ORG, coworkerKey: 'gm' })).rejects.toMatchObject({
      status: 502,
      retryable: false,
    });

    // GET accepts a valid grant_id on a live item, ignores grant_id on pending/gone items, and rejects a malformed grant_id on a live item.
    const validGet = fakeGateway((call) => {
      if (call.url.endsWith('/oauth/token')) return json({ access_token: 't', expires_in: 300 });
      if (call.method === 'GET') {
        return json({
          data: [
            { agent_id: 'old', grant_id: 'bad\ngrant', role: 'vy', status: 'gone' },
            { agent_id: AGENT, grant_id: 'grant-live', role: 'vy', status: 'running' },
          ],
        });
      }
      return json({ agent_id: AGENT, removed: true });
    });
    expect(await createAgentProvisioningHttpClient(config, { fetch: validGet.fetchImpl }).setEntitlement({ orgId: ORG, coworkerKey: 'gm', status: 'disabled' })).toMatchObject({
      externalAgentId: null,
      externalGrantId: null,
    });

    const badGet = fakeGateway((call) =>
      call.url.endsWith('/oauth/token')
        ? json({ access_token: 't', expires_in: 300 })
        : json({ data: [{ agent_id: AGENT, grant_id: 'grant\rbad', role: 'vy', status: 'running' }] }),
    );
    await expect(createAgentProvisioningHttpClient(config, { fetch: badGet.fetchImpl }).setEntitlement({ orgId: ORG, coworkerKey: 'gm', status: 'disabled' })).rejects.toMatchObject({
      status: 502,
      retryable: false,
    });
  });
});
