// SPDX-License-Identifier: AGPL-3.0-only
// Authenticated HTTP bridge for external agent connectors (DOS Claw Connectors, #11756).
// Enforces session auth, owner/admin role + org tenancy via Runtime, CSRF origin checks,
// strict redirectUri origin validation, audit logging, and safe no-op self-host fallback.
import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  ExternalAgentHttpError,
  ExternalAgentNotConfiguredError,
  ExternalAgentValidationError,
  NOOP_EXTERNAL_AGENT_CONNECTORS_PORT,
  type ExternalAgentConnectorsPort,
} from '@ludy/agent';
import { zId } from '@ludy/kernel-contract';
import {
  zExternalConnectorId,
  type ExternalConnectorPreflightResult,
} from '@ludy/kernel';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import { z } from 'zod';
import { actorOf, type AuthUser } from './auth.ts';
import { appUrl, isAllowedAppOrigin, type Config } from './config.ts';

const zConnectStartBody = z.strictObject({
  redirectUri: z.string().trim().min(1).max(2048).optional(),
});

export interface ExternalConnectorRouteDeps {
  config: Config;
  runtime: Runtime;
  externalAgentConnectors: ExternalAgentConnectorsPort;
  problem: (c: Context, error: unknown) => Response;
}

function assertNotExtension(user: AuthUser): void {
  if (user.extension) {
    throw new DomainError('FORBIDDEN', 403, 'Mã của tiện ích Ludy không được dùng cho việc này', {
      rule: 'extension_scope',
    });
  }
}

function assertAllowedBrowserOrigin(c: Context, config: Config): void {
  const origin = c.req.header('origin');
  if (origin !== undefined) {
    const reqOrigin = new URL(c.req.url).origin;
    if (!isAllowedAppOrigin(origin, config, reqOrigin)) {
      throw new DomainError('FORBIDDEN', 403, 'Nguồn gốc yêu cầu không hợp lệ');
    }
    return;
  }
  if (c.req.header('sec-fetch-site') === 'cross-site') {
    throw new DomainError('FORBIDDEN', 403, 'Nguồn gốc yêu cầu không hợp lệ');
  }
}

function requireParamOrgId(c: Context): string {
  const parsed = zId.safeParse(c.req.param('orgId'));
  if (!parsed.success) {
    throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tổ chức này');
  }
  return parsed.data;
}

function requireParamConnectorId(c: Context): string {
  const parsed = zExternalConnectorId.safeParse(c.req.param('connectorId'));
  if (!parsed.success) {
    throw new DomainError('INVALID', 422, 'Mã kết nối không hợp lệ');
  }
  return parsed.data;
}

function resolveValidatedRedirectUri(raw: string | undefined, config: Config, reqUrl: string): string {
  const baseAppOrigin = new URL(appUrl(config)).origin;
  if (!raw) {
    return `${baseAppOrigin}/`;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new DomainError('INVALID', 422, 'Địa chỉ quay lại sau xác thực không hợp lệ');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new DomainError('INVALID', 422, 'Địa chỉ quay lại sau xác thực không hợp lệ');
  }
  const reqOrigin = new URL(reqUrl).origin;
  if (!isAllowedAppOrigin(parsed.origin, config, reqOrigin)) {
    throw new DomainError('INVALID', 422, 'Địa chỉ quay lại phải thuộc cùng nguồn gốc ứng dụng Ludy');
  }
  return parsed.toString();
}

function mapConnectorError(error: unknown): unknown {
  if (error instanceof DomainError) return error;
  if (error instanceof ExternalAgentNotConfiguredError) {
    return new DomainError(
      'EXTERNAL_AGENT_NOT_CONFIGURED',
      503,
      'Cổng kết nối DOS Claw chưa được cấu hình trên máy chủ này',
    );
  }
  if (error instanceof ExternalAgentValidationError) {
    return new DomainError('INVALID', 422, 'Yêu cầu kết nối không hợp lệ');
  }
  if (error instanceof ExternalAgentHttpError) {
    if (error.status === 401 || error.status === 403) {
      return new DomainError('EXTERNAL_AGENT_AUTH_FAILED', 503, 'Không thể xác thực với cổng kết nối đồng nghiệp AI');
    }
    if (error.status === 404) {
      return new DomainError('NOT_FOUND', 404, 'Không tìm thấy kết nối này trên cổng đồng nghiệp AI');
    }
    if (error.status === 429) {
      return new DomainError('RATE_LIMITED', 429, 'Quá nhiều yêu cầu tới cổng kết nối, hãy thử lại sau');
    }
    if (error.status >= 400 && error.status < 500) {
      return new DomainError('EXTERNAL_AGENT_REJECTED', 422, 'Yêu cầu kết nối bị cổng đồng nghiệp AI từ chối');
    }
    return new DomainError('EXTERNAL_AGENT_UNAVAILABLE', 503, 'Cổng kết nối đồng nghiệp AI tạm thời không phản hồi');
  }
  return error;
}

/**
 * Mounts authenticated org-scoped external agent connector bridge routes under /api/orgs/:orgId/external-connectors*.
 * Must be mounted after the global /api/* bearer authentication middleware.
 */
export function mountExternalConnectorRoutes(
  app: Hono<{ Variables: { user: AuthUser } }>,
  deps: ExternalConnectorRouteDeps,
): void {
  const { config, runtime, externalAgentConnectors, problem } = deps;
  const enabled = externalAgentConnectors !== NOOP_EXTERNAL_AGENT_CONNECTORS_PORT;

  app.get('/api/orgs/:orgId/external-connectors', async (c) => {
    c.header('cache-control', 'no-store');
    try {
      const user = c.get('user');
      assertNotExtension(user);
      const orgId = requireParamOrgId(c);
      const preflight = await runtime.query<ExternalConnectorPreflightResult>(
        'kernel.external_connector.preflight',
        {},
        { actor: actorOf(user), orgId },
      );
      if (!enabled) {
        return c.json({ enabled: false, vyActive: preflight.vyActive, connectors: [] });
      }
      const connectors = await externalAgentConnectors.listConnectors({ orgId, signal: c.req.raw.signal });
      return c.json({ enabled: true, vyActive: preflight.vyActive, connectors });
    } catch (error) {
      return problem(c, mapConnectorError(error));
    }
  });

  app.post('/api/orgs/:orgId/external-connectors/:connectorId/connect', bodyLimit({ maxSize: 16 * 1024 }), async (c) => {
    c.header('cache-control', 'no-store');
    try {
      const user = c.get('user');
      assertNotExtension(user);
      assertAllowedBrowserOrigin(c, config);
      const orgId = requireParamOrgId(c);
      const connectorId = requireParamConnectorId(c);
      const text = await c.req.text();
      let rawBody: unknown = {};
      if (text.trim() !== '') {
        try {
          rawBody = JSON.parse(text) as unknown;
        } catch {
          throw new DomainError('INVALID', 422, 'Dữ liệu JSON không hợp lệ');
        }
      }
      const parsed = zConnectStartBody.safeParse(rawBody);
      if (!parsed.success) {
        throw new DomainError('INVALID', 422, 'Tham số kết nối không hợp lệ');
      }
      const actor = actorOf(user);
      const preflight = await runtime.query<ExternalConnectorPreflightResult>(
        'kernel.external_connector.preflight',
        {},
        { actor, orgId },
      );
      if (!enabled) {
        throw new ExternalAgentNotConfiguredError();
      }
      if (!preflight.vyActive) {
        throw new DomainError(
          'COWORKER_NOT_ACTIVE',
          403,
          'Vy chưa được kích hoạt cho tổ chức này nên chưa thể kết nối connector mới',
        );
      }
      const redirectUri = resolveValidatedRedirectUri(parsed.data.redirectUri, config, c.req.url);
      await runtime.execute(
        'kernel.external_connector.connect_start',
        { connectorId },
        { actor, orgId },
      );
      const result = await externalAgentConnectors.startConnect({
        orgId,
        connectorId,
        redirectUri,
        signal: c.req.raw.signal,
      });
      return c.json({ connectorId, authorizationUrl: result.authorizationUrl });
    } catch (error) {
      return problem(c, mapConnectorError(error));
    }
  });

  app.delete('/api/orgs/:orgId/external-connectors/:connectorId', async (c) => {
    c.header('cache-control', 'no-store');
    try {
      const user = c.get('user');
      assertNotExtension(user);
      assertAllowedBrowserOrigin(c, config);
      const orgId = requireParamOrgId(c);
      const connectorId = requireParamConnectorId(c);
      const actor = actorOf(user);
      const preflight = await runtime.query<ExternalConnectorPreflightResult>(
        'kernel.external_connector.preflight',
        {},
        { actor, orgId },
      );
      if (!enabled) {
        throw new ExternalAgentNotConfiguredError();
      }
      if (!preflight.vyActive) {
        throw new DomainError(
          'COWORKER_NOT_ACTIVE',
          403,
          'Vy chưa được kích hoạt cho tổ chức này nên chưa thể kết nối connector mới',
        );
      }
      // Record intent BEFORE calling the external gateway so an org-wide credential revocation
      // always leaves an audit trail even if the client disconnects mid-flight or the gateway times out.
      // Intentionally omit c.req.raw.signal on DELETE so a closed tab cannot leave an untracked revocation;
      // the HTTP client's own requestTimeoutMs bounds the upstream call.
      await runtime.execute(
        'kernel.external_connector.disconnect',
        { connectorId, phase: 'requested' },
        { actor, orgId },
      );
      let result: { connectorId: string; disconnected: boolean };
      try {
        result = await externalAgentConnectors.disconnect({ orgId, connectorId });
      } catch (error) {
        // 503/504 gateway outages or timeouts leave revocation outcome uncertain (may have committed upstream).
        const uncertain = error instanceof ExternalAgentHttpError && error.status >= 500;
        await runtime
          .execute(
            'kernel.external_connector.disconnect',
            { connectorId, phase: uncertain ? 'unknown' : 'failed' },
            { actor, orgId },
          )
          .catch(() => undefined);
        throw error;
      }
      try {
        await runtime.execute(
          'kernel.external_connector.disconnect',
          { connectorId, phase: 'completed' },
          { actor, orgId },
        );
      } catch {
        // Revocation succeeded upstream and `requested` was already audited; do not turn a succeeded disconnect into 500.
      }
      return c.json(result);
    } catch (error) {
      return problem(c, mapConnectorError(error));
    }
  });
}
