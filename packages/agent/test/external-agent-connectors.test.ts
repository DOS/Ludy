// SPDX-License-Identifier: AGPL-3.0-only
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  ExternalAgentNotConfiguredError,
  ExternalAgentValidationError,
  NOOP_EXTERNAL_AGENT_CONNECTORS_PORT,
  createExternalAgentConnectorsHttpClient,
} from '../src/index.ts';

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const TEST_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const BASE_CONFIG = {
  gatewayUrl: 'https://gateway.example.test',
  clientId: 'ludy-test-client',
  keyId: 'kid-1',
  privateKeyPem: TEST_PEM,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('NOOP_EXTERNAL_AGENT_CONNECTORS_PORT (self-host fallback)', () => {
  it('fails closed on every operation with ExternalAgentNotConfiguredError', async () => {
    await expect(NOOP_EXTERNAL_AGENT_CONNECTORS_PORT.listConnectors({ orgId: 'org-1' })).rejects.toBeInstanceOf(
      ExternalAgentNotConfiguredError,
    );
    await expect(
      NOOP_EXTERNAL_AGENT_CONNECTORS_PORT.startConnect({
        orgId: 'org-1',
        connectorId: 'slack',
        redirectUri: 'https://app.example.test/org/settings/integrations',
      }),
    ).rejects.toBeInstanceOf(ExternalAgentNotConfiguredError);
    await expect(
      NOOP_EXTERNAL_AGENT_CONNECTORS_PORT.disconnect({ orgId: 'org-1', connectorId: 'slack' }),
    ).rejects.toBeInstanceOf(ExternalAgentNotConfiguredError);
  });
});

describe('createExternalAgentConnectorsHttpClient', () => {
  it('exchanges RFC 7523 token, lists connectors, starts OAuth, and disconnects idempotently', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://gateway.example.test/v1/apps/oauth/token') {
        expect(init?.method).toBe('POST');
        const body = String(init?.body ?? '');
        expect(body).toContain('scope=connectors%3Amanage');
        return jsonResponse({ access_token: 'tok-connectors-1', expires_in: 600 });
      }
      if (url === 'https://gateway.example.test/v1/apps/orgs/org-1/connectors' && init?.method === 'GET') {
        return jsonResponse({
          connectors: [
            {
              id: 'google-workspace',
              slug: 'google-workspace',
              name: 'Google Workspace\u200B',
              category: 'productivity',
              status: 'connected',
              account_label: 'ops@example.test',
            },
            {
              id: 'slack',
              slug: 'slack',
              name: 'Slack',
              category: 'communication',
              status: 'unknown-status',
            },
            {
              id: 'INVALID UPPERCASE ID',
              name: 'Should Be Skipped',
              category: 'general',
              status: 'connected',
            },
          ],
        });
      }
      if (url === 'https://gateway.example.test/v1/apps/orgs/org-1/connectors/slack/oauth/start' && init?.method === 'POST') {
        return jsonResponse({ authorization_url: 'https://oauth.example.test/authorize?client_id=1', state: 'st-1' });
      }
      if (url === 'https://gateway.example.test/v1/apps/orgs/org-1/connectors/slack' && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      if (url === 'https://gateway.example.test/v1/apps/orgs/org-1/connectors/hubspot' && init?.method === 'DELETE') {
        return new Response(null, { status: 404 });
      }
      return new Response('not found', { status: 404 });
    });

    const client = createExternalAgentConnectorsHttpClient(BASE_CONFIG, { fetch: fetchMock });

    const list = await client.listConnectors({ orgId: 'org-1' });
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({
      id: 'google-workspace',
      name: 'Google Workspace',
      status: 'connected',
      accountLabel: 'ops@example.test',
    });
    expect(list[1]).toMatchObject({
      id: 'slack',
      status: 'disconnected',
    });

    const oauth = await client.startConnect({
      orgId: 'org-1',
      connectorId: 'slack',
      redirectUri: 'https://app.example.test/acme/settings/integrations',
    });
    expect(oauth.authorizationUrl).toBe('https://oauth.example.test/authorize?client_id=1');
    expect(oauth.state).toBe('st-1');

    const disc = await client.disconnect({ orgId: 'org-1', connectorId: 'slack' });
    expect(disc).toEqual({ connectorId: 'slack', disconnected: true });

    const disc404 = await client.disconnect({ orgId: 'org-1', connectorId: 'hubspot' });
    expect(disc404).toEqual({ connectorId: 'hubspot', disconnected: true });

    // Token was cached across all three calls.
    const tokenCalls = fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/oauth/token'));
    expect(tokenCalls).toHaveLength(1);
    client.close();
  });

  it('rejects unsafe authorization_url schemes and path traversal ids', async () => {
    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/oauth/token')) {
        return jsonResponse({ access_token: 'tok-1', expires_in: 300 });
      }
      return jsonResponse({ authorization_url: 'javascript:alert(1)' });
    });

    const client = createExternalAgentConnectorsHttpClient(BASE_CONFIG, { fetch: fetchMock });

    await expect(
      client.startConnect({
        orgId: 'org-1',
        connectorId: 'slack',
        redirectUri: 'https://app.example.test/acme/settings/integrations',
      }),
    ).rejects.toBeInstanceOf(ExternalAgentValidationError);

    await expect(client.listConnectors({ orgId: '../other-org' })).rejects.toBeInstanceOf(
      ExternalAgentValidationError,
    );
    client.close();
  });

  it('maps fetch network failures and stalled response body reads to retryable 503/504 ExternalAgentHttpError', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => {
      throw new TypeError('fetch failed');
    });
    const client = createExternalAgentConnectorsHttpClient(BASE_CONFIG, { fetch: fetchMock });
    await expect(client.listConnectors({ orgId: 'org-1' })).rejects.toMatchObject({
      name: 'ExternalAgentHttpError',
      status: 503,
      retryable: true,
    });
    client.close();

    const bodyFailFetch = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/oauth/token')) {
        return jsonResponse({ access_token: 'tok-1', expires_in: 300 });
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new TypeError('connection reset'));
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
    });
    const client2 = createExternalAgentConnectorsHttpClient(BASE_CONFIG, { fetch: bodyFailFetch });
    await expect(client2.listConnectors({ orgId: 'org-1' })).rejects.toMatchObject({
      name: 'ExternalAgentHttpError',
      status: 503,
      retryable: true,
    });
    client2.close();
  });
});
