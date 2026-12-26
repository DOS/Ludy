// SPDX-License-Identifier: AGPL-3.0-only
import { Hono, type Context } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import {
  ExternalAgentHttpError,
  NOOP_EXTERNAL_AGENT_CONNECTORS_PORT,
  type ExternalAgentConnectorsPort,
} from '@ludy/agent';
import {
  externalConnectorConnectStart,
  externalConnectorDisconnect,
  externalConnectorPreflight,
} from '@ludy/kernel';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import type { AuthUser } from '../src/auth.ts';
import type { Config } from '../src/config.ts';
import { mountExternalConnectorRoutes } from '../src/external-connectors.ts';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = '22222222-2222-4222-8222-222222222222';

const TEST_CONFIG = {
  PUBLIC_URL: 'https://api.example.test',
  APP_URL: 'https://app.example.test',
  APP_URL_ALIASES: [],
  CORS_ALLOWED_ORIGINS: [],
} as unknown as Config;

interface MockRuntime {
  query: (name: string, input: unknown, opts: unknown) => Promise<unknown>;
  execute: (name: string, input: unknown, opts: unknown) => Promise<unknown>;
}

function problem(c: Context, error: unknown): Response {
  if (error instanceof DomainError) {
    return c.json({ code: error.code, message: error.message }, error.status as 400);
  }
  return c.json({ code: 'INTERNAL', message: String(error) }, 500);
}

function buildTestApp(opts: {
  user?: Partial<AuthUser>;
  runtime: MockRuntime;
  externalAgentConnectors: ExternalAgentConnectorsPort;
}) {
  const app = new Hono<{ Variables: { user: AuthUser } }>();
  app.use('*', async (c, next) => {
    c.set('user', {
      userId: USER_ID,
      email: 'owner@example.test',
      issuer: 'https://auth.example.test',
      subject: 'sub-owner',
      ...opts.user,
    } as AuthUser);
    await next();
  });
  mountExternalConnectorRoutes(app, {
    config: TEST_CONFIG,
    runtime: opts.runtime as Runtime,
    externalAgentConnectors: opts.externalAgentConnectors,
    problem,
  });
  return app;
}

describe('mountExternalConnectorRoutes (#11756)', () => {
  it('returns enabled=false with zero external calls in standalone self-host mode', async () => {
    const query = vi.fn(async () => ({ vyActive: false, externalAgentId: null }));
    const execute = vi.fn();
    const app = buildTestApp({
      runtime: { query, execute },
      externalAgentConnectors: NOOP_EXTERNAL_AGENT_CONNECTORS_PORT,
    });

    const getRes = await app.request(`https://api.example.test/api/orgs/${ORG_ID}/external-connectors`);
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({ enabled: false, vyActive: false, connectors: [] });
    expect(query).toHaveBeenCalledWith('kernel.external_connector.preflight', {}, expect.objectContaining({ orgId: ORG_ID }));

    const postRes = await app.request(`https://api.example.test/api/orgs/${ORG_ID}/external-connectors/slack/connect`, {
      method: 'POST',
      headers: { origin: 'https://app.example.test', 'content-type': 'application/json' },
      body: JSON.stringify({ redirectUri: 'https://app.example.test/acme/settings/integrations' }),
    });
    expect(postRes.status).toBe(503);
    expect(execute).not.toHaveBeenCalled();

    const delRes = await app.request(`https://api.example.test/api/orgs/${ORG_ID}/external-connectors/slack`, {
      method: 'DELETE',
      headers: { origin: 'https://app.example.test' },
    });
    expect(delRes.status).toBe(503);
    expect(execute).not.toHaveBeenCalled();
  });

  it('enforces owner/admin role and tenancy via Runtime before calling the gateway', async () => {
    expect(externalConnectorPreflight.access).toEqual(['owner', 'admin']);
    expect(externalConnectorConnectStart.access).toEqual(['owner', 'admin']);
    expect(externalConnectorDisconnect.access).toEqual(['owner', 'admin']);

    const query = vi.fn(async () => {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ quản trị viên mới quản lý được kết nối này');
    });
    const execute = vi.fn();
    const port: ExternalAgentConnectorsPort = {
      listConnectors: vi.fn(),
      startConnect: vi.fn(),
      disconnect: vi.fn(),
    };
    const app = buildTestApp({ runtime: { query, execute }, externalAgentConnectors: port });

    const getRes = await app.request(`https://api.example.test/api/orgs/${ORG_ID}/external-connectors`);
    expect(getRes.status).toBe(403);
    expect(port.listConnectors).not.toHaveBeenCalled();

    const postRes = await app.request(`https://api.example.test/api/orgs/${ORG_ID}/external-connectors/slack/connect`, {
      method: 'POST',
      headers: { origin: 'https://app.example.test', 'content-type': 'application/json' },
      body: JSON.stringify({ redirectUri: 'https://app.example.test/acme/settings/integrations' }),
    });
    expect(postRes.status).toBe(403);
    expect(port.startConnect).not.toHaveBeenCalled();

    const delRes = await app.request(`https://api.example.test/api/orgs/${ORG_ID}/external-connectors/slack`, {
      method: 'DELETE',
      headers: { origin: 'https://app.example.test' },
    });
    expect(delRes.status).toBe(403);
    expect(port.disconnect).not.toHaveBeenCalled();
  });

  it('rejects extension tokens and foreign redirectUri origins', async () => {
    const query = vi.fn(async () => ({ vyActive: true, externalAgentId: 'ag-1' }));
    const execute = vi.fn();
    const port: ExternalAgentConnectorsPort = {
      listConnectors: vi.fn(),
      startConnect: vi.fn(),
      disconnect: vi.fn(),
    };

    const extApp = buildTestApp({
      user: { extension: { tokenId: 't1', orgId: ORG_ID, scope: 'meetings' } } as unknown as Partial<AuthUser>,
      runtime: { query, execute },
      externalAgentConnectors: port,
    });
    const extRes = await extApp.request(`https://api.example.test/api/orgs/${ORG_ID}/external-connectors`);
    expect(extRes.status).toBe(403);

    const app = buildTestApp({ runtime: { query, execute }, externalAgentConnectors: port });
    const badRedirectRes = await app.request(
      `https://api.example.test/api/orgs/${ORG_ID}/external-connectors/slack/connect`,
      {
        method: 'POST',
        headers: { origin: 'https://app.example.test', 'content-type': 'application/json' },
        body: JSON.stringify({ redirectUri: 'https://evil.example.net/steal' }),
      },
    );
    expect(badRedirectRes.status).toBe(422);
    expect(execute).not.toHaveBeenCalled();
    expect(port.startConnect).not.toHaveBeenCalled();
  });

  it('audits connect_start and disconnect through Runtime.execute() for owners/admins', async () => {
    const query = vi.fn(async () => ({ vyActive: true, externalAgentId: 'ag-1' }));
    const execute = vi.fn(async (_cmd: string, input: unknown) => ({
      connectorId: (input as { connectorId: string }).connectorId,
      recorded: true,
    }));
    const port: ExternalAgentConnectorsPort = {
      listConnectors: vi.fn(async () => [
        { id: 'google-workspace', slug: 'google-workspace', name: 'Google Workspace', category: 'productivity', status: 'connected' as const },
      ]),
      startConnect: vi.fn(async () => ({ authorizationUrl: 'https://oauth.example.test/start' })),
      disconnect: vi.fn(async ({ connectorId }) => ({ connectorId, disconnected: true })),
    };

    const app = buildTestApp({ runtime: { query, execute }, externalAgentConnectors: port });

    const listRes = await app.request(`https://api.example.test/api/orgs/${ORG_ID}/external-connectors`);
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toMatchObject({ enabled: true, vyActive: true });

    const connectRes = await app.request(
      `https://api.example.test/api/orgs/${ORG_ID}/external-connectors/slack/connect`,
      {
        method: 'POST',
        headers: { origin: 'https://app.example.test', 'content-type': 'application/json' },
        body: JSON.stringify({ redirectUri: 'https://app.example.test/acme/settings/integrations' }),
      },
    );
    expect(connectRes.status).toBe(200);
    expect(await connectRes.json()).toEqual({ connectorId: 'slack', authorizationUrl: 'https://oauth.example.test/start' });
    expect(execute).toHaveBeenCalledWith(
      'kernel.external_connector.connect_start',
      { connectorId: 'slack' },
      expect.objectContaining({ orgId: ORG_ID }),
    );

    const delRes = await app.request(
      `https://api.example.test/api/orgs/${ORG_ID}/external-connectors/slack`,
      {
        method: 'DELETE',
        headers: { origin: 'https://app.example.test' },
      },
    );
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ connectorId: 'slack', disconnected: true });
    expect(execute).toHaveBeenCalledWith(
      'kernel.external_connector.disconnect',
      { connectorId: 'slack', phase: 'requested' },
      expect.objectContaining({ orgId: ORG_ID }),
    );
    expect(execute).toHaveBeenCalledWith(
      'kernel.external_connector.disconnect',
      { connectorId: 'slack', phase: 'completed' },
      expect.objectContaining({ orgId: ORG_ID }),
    );
  });

  it('audits disconnect requested and unknown on 503 gateway outage, and refuses connect when Vy is inactive', async () => {
    const query = vi.fn(async () => ({ vyActive: false, externalAgentId: null }));
    const execute = vi.fn(async (_cmd: string, input: unknown) => ({
      connectorId: (input as { connectorId: string }).connectorId,
      recorded: true,
    }));
    const port: ExternalAgentConnectorsPort = {
      listConnectors: vi.fn(),
      startConnect: vi.fn(),
      disconnect: vi.fn(async () => {
        throw new ExternalAgentHttpError(503, 'gateway down');
      }),
    };

    const app = buildTestApp({ runtime: { query, execute }, externalAgentConnectors: port });
    const connectRes = await app.request(
      `https://api.example.test/api/orgs/${ORG_ID}/external-connectors/slack/connect`,
      {
        method: 'POST',
        headers: { origin: 'https://app.example.test', 'content-type': 'application/json' },
        body: JSON.stringify({ redirectUri: 'https://app.example.test/acme/settings/integrations' }),
      },
    );
    expect(connectRes.status).toBe(403);
    expect(await connectRes.json()).toMatchObject({ code: 'COWORKER_NOT_ACTIVE' });
    expect(port.startConnect).not.toHaveBeenCalled();

    const delRes = await app.request(
      `https://api.example.test/api/orgs/${ORG_ID}/external-connectors/slack`,
      {
        method: 'DELETE',
        headers: { origin: 'https://app.example.test' },
      },
    );
    expect(delRes.status).toBe(503);
    expect(execute).toHaveBeenCalledWith(
      'kernel.external_connector.disconnect',
      { connectorId: 'slack', phase: 'requested' },
      expect.objectContaining({ orgId: ORG_ID }),
    );
    expect(execute).toHaveBeenCalledWith(
      'kernel.external_connector.disconnect',
      { connectorId: 'slack', phase: 'unknown' },
      expect.objectContaining({ orgId: ORG_ID }),
    );
  });

  it('allows disconnect when Vy is inactive and audits requested then completed', async () => {
    const query = vi.fn(async () => ({ vyActive: false, externalAgentId: null }));
    const execute = vi.fn(async (_cmd: string, input: unknown) => ({
      connectorId: (input as { connectorId: string }).connectorId,
      recorded: true,
    }));
    const port: ExternalAgentConnectorsPort = {
      listConnectors: vi.fn(),
      startConnect: vi.fn(),
      disconnect: vi.fn(async ({ connectorId }) => ({ connectorId, disconnected: true })),
    };

    const app = buildTestApp({ runtime: { query, execute }, externalAgentConnectors: port });
    const delRes = await app.request(
      `https://api.example.test/api/orgs/${ORG_ID}/external-connectors/slack`,
      {
        method: 'DELETE',
        headers: { origin: 'https://app.example.test' },
      },
    );
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ connectorId: 'slack', disconnected: true });
    expect(execute).toHaveBeenCalledWith(
      'kernel.external_connector.disconnect',
      { connectorId: 'slack', phase: 'requested' },
      expect.objectContaining({ orgId: ORG_ID }),
    );
    expect(execute).toHaveBeenCalledWith(
      'kernel.external_connector.disconnect',
      { connectorId: 'slack', phase: 'completed' },
      expect.objectContaining({ orgId: ORG_ID }),
    );
  });
});
