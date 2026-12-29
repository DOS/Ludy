// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for coworker chat upstream error mapping, safe structured warning logs,
// and non-secret org MCP connection status on GET /api/orgs/:orgId/coworkers (#13485).
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ExternalAgentHttpError,
  ExternalAgentStreamError,
  type AiMeter,
  type ExternalAgentChatPort,
  type ExternalAgentStreamEvent,
} from '@ludy/agent';
import type {
  CoworkerChatPreflightResult,
  CoworkerEntitlementView,
  CoworkerMcpStatusView,
  CoworkerThreadView,
} from '@ludy/kernel';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import type { AuthUser } from '../src/auth.ts';
import type { Config } from '../src/config.ts';
import { mountCoworkerChatRoutes } from '../src/coworker-chat.ts';

const ORG_ID = '01950000-0000-7000-8000-000000000001';
const USER_ID = '01950000-0000-7000-8000-000000000002';
const THREAD_ID = '01950000-0000-7000-8000-000000000003';
const ISSUER = 'https://auth.ludy.test';
const SUBJECT = 'oauth-subject-secret-user-123';
const SECRET_AGENT_ID = 'agent-secret-id-999';
const SECRET_GRANT_ID = 'grant-secret-id-888';
const SECRET_SESSION_ID = 'sess-secret-id-777';

const SAMPLE_ENTITLEMENT: CoworkerEntitlementView = {
  id: '01950000-0000-7000-8000-000000000010',
  coworkerKey: 'gm',
  status: 'active',
  billingEntitled: true,
  externalAgentId: SECRET_AGENT_ID,
  externalGrantId: SECRET_GRANT_ID,
  externalGrantMode: 'company',
  updatedAt: '2026-12-01T00:00:00Z',
  updatedBy: USER_ID,
};

const SAMPLE_THREAD: CoworkerThreadView = {
  id: THREAD_ID,
  coworkerKey: 'gm',
  externalAgentId: SECRET_AGENT_ID,
  externalSessionId: SECRET_SESSION_ID,
  title: 'Test thread',
  archivedAt: null,
  pinnedAt: null,
  taskId: null,
  proposalId: null,
  channelId: null,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};

const SAMPLE_PREFLIGHT: CoworkerChatPreflightResult = {
  entitlement: SAMPLE_ENTITLEMENT,
  thread: SAMPLE_THREAD,
  killSwitchTargets: ['gm'],
};

function failingStream(error: unknown): AsyncIterable<ExternalAgentStreamEvent> {
  return {
    [Symbol.asyncIterator]() {
      return {
        async next() {
          throw error;
        },
      };
    },
  };
}

function createTestHarness(opts: {
  sendMessageImpl?: ExternalAgentChatPort['sendMessage'];
  createSessionImpl?: ExternalAgentChatPort['createSession'];
  mcpStatusImpl?: () => Promise<CoworkerMcpStatusView>;
} = {}) {
  const runtime = {
    query: vi.fn(async (name: string) => {
      if (name === 'kernel.coworker.entitlement.list') {
        return { entitlements: [SAMPLE_ENTITLEMENT] };
      }
      if (name === 'kernel.coworker.mcp_status') {
        if (opts.mcpStatusImpl) return opts.mcpStatusImpl();
        return { connected: true, scope: 'org' } satisfies CoworkerMcpStatusView;
      }
      if (name === 'kernel.coworker.chat.preflight') {
        return SAMPLE_PREFLIGHT;
      }
      if (name === 'kernel.coworker.kill_switch.check') {
        return { stopped: false };
      }
      throw new Error(`Unexpected runtime.query(${name})`);
    }),
    execute: vi.fn(async (name: string) => {
      if (name === 'kernel.coworker.thread.update') {
        return { thread: SAMPLE_THREAD };
      }
      throw new Error(`Unexpected runtime.execute(${name})`);
    }),
  } as unknown as Runtime;

  const externalAgentChat: ExternalAgentChatPort = {
    createSession:
      opts.createSessionImpl ??
      (async () => ({ sessionId: SECRET_SESSION_ID, agentId: SECRET_AGENT_ID, status: 'active' })),
    sendMessage:
      opts.sendMessageImpl ??
      (async function* (): AsyncIterable<ExternalAgentStreamEvent> {
        yield { type: 'session.status_idle', sessionId: SECRET_SESSION_ID };
      }),
    listEvents: async () => ({ events: [], nextCursor: null }),
    interruptRun: async () => ({ sessionId: SECRET_SESSION_ID, interrupted: true }),
  };

  const meter: AiMeter = {
    admit: async () => 'res-1',
    record: async () => {},
  };

  const app = new Hono<{ Variables: { user: AuthUser } }>();
  app.use('*', async (c, next) => {
    c.set('user', {
      userId: USER_ID,
      issuer: ISSUER,
      subject: SUBJECT,
      aal: 'aal1',
    } as AuthUser);
    await next();
  });

  mountCoworkerChatRoutes(app, {
    config: {
      AUTH_ISSUER: ISSUER,
      PUBLIC_URL: 'http://localhost',
      APP_URL: 'http://localhost',
    } as unknown as Config,
    runtime,
    externalAgentChat,
    aiMeter: () => meter,
    problem: (c, error) => {
      if (error instanceof DomainError) {
        return c.json({ code: error.code, message: error.message }, error.status as 400);
      }
      return c.json({ code: 'INTERNAL', message: 'Internal error' }, 500);
    },
  });

  return { app, runtime };
}

describe('coworker-chat upstream error mapping, safe logging, and MCP status (#13485)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maps 409 session_busy and run_not_active to 409 CHAT_TURN_BUSY with bounded Retry-After and logs safe metadata only', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const secretPrompt = 'CONFIDENTIAL_PROMPT_TEXT_DO_NOT_LOG_12345';
    const secretToken = 'Bearer_sk-secret-token-99999';

    for (const tc of [
      { errorCode: 'session_busy', retryAfterMs: 3500, expectedRetryAfter: '4' },
      { errorCode: 'run_not_active', retryAfterMs: null, expectedRetryAfter: '2' },
      { errorCode: 'session_busy', retryAfterMs: 180_000, expectedRetryAfter: '60' },
    ]) {
      warnSpy.mockClear();
      const { app } = createTestHarness({
        sendMessageImpl: () =>
          failingStream(
            new ExternalAgentHttpError(
              409,
              `Upstream rejected prompt ${secretPrompt} with ${secretToken} for ${SECRET_AGENT_ID} ${SECRET_GRANT_ID}`,
              {
                errorCode: tc.errorCode,
                retryAfterMs: tc.retryAfterMs,
                retryable: true,
              },
            ),
          ),
      });

      const res = await app.request(`/api/orgs/${ORG_ID}/coworkers/gm/threads/${THREAD_ID}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: secretPrompt }),
      });

      expect(res.status).toBe(409);
      expect(res.headers.get('retry-after')).toBe(tc.expectedRetryAfter);
      expect(await res.json()).toEqual({
        code: 'CHAT_TURN_BUSY',
        message: 'Vy đang xử lý lượt trước trong cuộc trò chuyện này, hãy đợi vài giây rồi thử lại',
      });

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const [prefix, payload] = warnSpy.mock.calls[0]!;
      expect(prefix).toBe('[coworker-chat] external agent error');
      expect(payload).toEqual({
        route: 'POST /coworkers/:key/threads/:threadId/messages',
        orgIdPrefix: ORG_ID.slice(0, 8),
        coworkerKey: 'gm',
        upstreamStatus: 409,
        upstreamCode: tc.errorCode,
      });
      const serialized = JSON.stringify(warnSpy.mock.calls);
      expect(serialized).not.toContain(secretPrompt);
      expect(serialized).not.toContain(secretToken);
      expect(serialized).not.toContain(SECRET_AGENT_ID);
      expect(serialized).not.toContain(SECRET_GRANT_ID);
      expect(serialized).not.toContain(SUBJECT);
      expect(serialized).not.toContain(ORG_ID);
    }
  });

  it('maps 402 to 402 EXTERNAL_AGENT_BILLING_REQUIRED and collapses unrecognized upstreamCode to a safe sentinel', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dirtyCode = 'payment required\n\r/token=abc!@#'.repeat(4);

    const { app } = createTestHarness({
      createSessionImpl: async () => {
        throw new ExternalAgentHttpError(402, `Billing failed for ${SECRET_AGENT_ID}`, {
          errorCode: dirtyCode,
          retryable: false,
        });
      },
    });

    const res = await app.request(`/api/orgs/${ORG_ID}/coworkers/gm/threads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Secret thread title' }),
    });

    expect(res.status).toBe(402);
    expect(await res.json()).toEqual({
      code: 'EXTERNAL_AGENT_BILLING_REQUIRED',
      message: 'Tài khoản cổng đồng nghiệp AI đã hết hạn mức hoặc chưa sẵn sàng thanh toán',
    });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const [, payload] = warnSpy.mock.calls[0] as [string, Record<string, unknown>];
    expect(payload).toEqual({
      route: 'POST /coworkers/:key/threads',
      orgIdPrefix: ORG_ID.slice(0, 8),
      coworkerKey: 'gm',
      upstreamStatus: 402,
      upstreamCode: 'unrecognized',
    });
    expect(JSON.stringify(payload)).not.toContain('token');
    expect(JSON.stringify(payload)).not.toContain('Secret thread title');
    expect(JSON.stringify(payload)).not.toContain(SECRET_AGENT_ID);
  });

  it('keeps other 4xx errors and non-turn 409 conflicts mapped to 422 EXTERNAL_AGENT_REJECTED', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    for (const tc of [
      { status: 400, errorCode: 'invalid_request' },
      { status: 422, errorCode: 'unprocessable_payload' },
      { status: 409, errorCode: 'provision_limit_reached' },
    ]) {
      warnSpy.mockClear();
      const { app } = createTestHarness({
        sendMessageImpl: () =>
          failingStream(
            new ExternalAgentHttpError(tc.status, 'upstream detail', {
              errorCode: tc.errorCode,
              retryable: false,
            }),
          ),
      });

      const res = await app.request(`/api/orgs/${ORG_ID}/coworkers/gm/threads/${THREAD_ID}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'Hello' }),
      });

      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ code: 'EXTERNAL_AGENT_REJECTED' });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]![1]).toEqual({
        route: 'POST /coworkers/:key/threads/:threadId/messages',
        orgIdPrefix: ORG_ID.slice(0, 8),
        coworkerKey: 'gm',
        upstreamStatus: tc.status,
        upstreamCode: tc.errorCode,
      });
    }

    // An unclassified 409 during session creation (not a turn route) stays 422 EXTERNAL_AGENT_REJECTED.
    warnSpy.mockClear();
    const { app: sessionConflictApp } = createTestHarness({
      createSessionImpl: async () => {
        throw new ExternalAgentHttpError(409, 'duplicate resource', { errorCode: null, retryable: false });
      },
    });
    const conflictRes = await sessionConflictApp.request(`/api/orgs/${ORG_ID}/coworkers/gm/threads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Conflict check' }),
    });
    expect(conflictRes.status).toBe(422);
    expect(await conflictRes.json()).toMatchObject({ code: 'EXTERNAL_AGENT_REJECTED' });
  });

  it('logs mid-stream ExternalAgentStreamError safely and emits sanitized SSE session.error', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const secretDetail = 'SECRET_STREAM_PAYLOAD_PII_user@example.com';

    const { app } = createTestHarness({
      sendMessageImpl: async function* () {
        yield { type: 'session.status_running', sessionId: SECRET_SESSION_ID, runId: 'run-1' };
        throw new ExternalAgentStreamError('upstream_reset', `stream failed: ${secretDetail}`);
      },
    });

    const res = await app.request(`/api/orgs/${ORG_ID}/coworkers/gm/threads/${THREAD_ID}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Check stream' }),
    });

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain('event: session.error');
    expect(body).toContain('"code":"EXTERNAL_AGENT_STREAM_ERROR"');
    expect(body).not.toContain(secretDetail);

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]![1]).toEqual({
      route: 'POST /coworkers/:key/threads/:threadId/messages (stream)',
      orgIdPrefix: ORG_ID.slice(0, 8),
      coworkerKey: 'gm',
      upstreamStatus: 'stream',
      upstreamCode: 'upstream_reset',
    });
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(secretDetail);
  });

  it('returns non-secret mcpConnected boolean on GET /api/orgs/:orgId/coworkers and fails closed on query error', async () => {
    const connectedHarness = createTestHarness({
      mcpStatusImpl: async () => ({ connected: true, scope: 'org' }),
    });
    const connectedRes = await connectedHarness.app.request(`/api/orgs/${ORG_ID}/coworkers`);
    expect(connectedRes.status).toBe(200);
    const connectedBody = (await connectedRes.json()) as Record<string, unknown>;
    expect(connectedBody.mcpConnected).toBe(true);
    expect(connectedBody.mcpStatusScope).toBe('org');
    expect(connectedBody).not.toHaveProperty('grants');
    expect(connectedBody).not.toHaveProperty('tokens');

    const disconnectedHarness = createTestHarness({
      mcpStatusImpl: async () => ({ connected: false, scope: 'org' }),
    });
    const disconnectedRes = await disconnectedHarness.app.request(`/api/orgs/${ORG_ID}/coworkers`);
    expect(disconnectedRes.status).toBe(200);
    expect(await disconnectedRes.json()).toMatchObject({
      enabled: true,
      mcpConnected: false,
      mcpStatusScope: 'org',
    });

    const failingHarness = createTestHarness({
      mcpStatusImpl: async () => {
        throw new Error('db connection dropped');
      },
    });
    const failingRes = await failingHarness.app.request(`/api/orgs/${ORG_ID}/coworkers`);
    expect(failingRes.status).toBe(200);
    expect(await failingRes.json()).toMatchObject({
      enabled: true,
      mcpConnected: false,
      mcpStatusScope: 'member',
    });
  });
});
