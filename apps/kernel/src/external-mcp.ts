// SPDX-License-Identifier: AGPL-3.0-only
// Pillar 3 External MCP Connectors kernel edge service (#11758).
// Seals and opens bearer/OAuth tokens with CredentialBroker (bound to orgId + serverId),
// performs SSRF-guarded outbound MCP JSON-RPC calls via @ludy/kernel-runtime guardedRequest,
// and executes Vy (gm) read-only calls under the AI budget meter with tainted-output fencing.
import { randomUUID } from 'node:crypto';
import {
  AiBudgetExhaustedError,
  ExternalMcpClientError,
  invokeExternalMcpTool,
  invokeExternalMcpToolForVy,
  testAndDiscoverExternalMcpServer,
  withAiScope,
  type AiMeter,
  type ExternalMcpHttpTransport,
} from '@ludy/agent';
import { EXTERNAL_MCP_CREDENTIAL_PROVIDER, type ExternalMcpExecutionContext } from '@ludy/kernel';
import type {
  ExternalMcpActionDecideInput,
  ExternalMcpProposalView,
  ExternalMcpReadInvokeInput,
  ExternalMcpServerTestResult,
  ExternalMcpServerUpsertInput,
  ExternalMcpServerView,
  ExternalMcpTaintedToolResult,
} from '@ludy/kernel-contract';
import {
  DomainError,
  EgressError,
  guardedRequest,
  type Actor,
  type CredentialBroker,
  type Runtime,
} from '@ludy/kernel-runtime';

function maskTokenSuffix(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length <= 4) return '****';
  return trimmed.slice(-4);
}

function defaultTransport(): ExternalMcpHttpTransport {
  return async (url, request, options) => {
    const res = await guardedRequest(
      url,
      {
        method: request.method,
        headers: request.headers,
        body: Buffer.from(request.body, 'utf8'),
      },
      {
        httpsOnly: options.httpsOnly,
        timeoutMs: options.timeoutMs,
        maxBytes: options.maxBytes,
        overLimit: options.onTooLarge ?? 'fail',
      },
    );
    const headers: Record<string, string | string[] | undefined> = {
      ...(res.headers ?? {}),
      ...(res.contentType ? { 'content-type': res.contentType } : {}),
    };
    return {
      status: res.status,
      headers,
      body: res.body,
    };
  };
}

function sanitizeErrorMessage(error: unknown): string {
  if (error instanceof EgressError) {
    return `Egress blocked (${error.code}): ${error.message}`.slice(0, 500);
  }
  if (error instanceof ExternalMcpClientError) {
    return `${error.code}: ${error.message}`.slice(0, 500);
  }
  if (error instanceof DomainError) {
    return `${error.code}: ${error.message}`.slice(0, 500);
  }
  return 'External MCP server request failed';
}

export function externalMcpCredentialAccountId(serverId: string, serverUrl: string): string {
  return `${serverId}:${new URL(serverUrl).href}`;
}

function mapExternalMcpError(error: unknown): never {
  if (error instanceof DomainError) throw error;
  if (error instanceof AiBudgetExhaustedError) {
    throw new DomainError('AI_BUDGET_EXHAUSTED', 429, 'Đã hết hạn mức ngân sách AI cho kỳ này');
  }
  if (error instanceof EgressError) {
    if (error.code === 'timeout') {
      throw new DomainError('EXTERNAL_MCP_TIMEOUT', 504, 'Máy chủ MCP ngoài phản hồi quá thời gian cho phép');
    }
    if (error.code === 'blocked' || error.code === 'invalid_url') {
      throw new DomainError('EXTERNAL_MCP_EGRESS_BLOCKED', 422, 'Địa chỉ máy chủ MCP ngoài bị chặn bởi chính sách bảo vệ SSRF');
    }
    throw new DomainError('EXTERNAL_MCP_EGRESS_ERROR', 502, 'Không thể kết nối tới máy chủ MCP ngoài');
  }
  if (error instanceof ExternalMcpClientError) {
    if (error.code === 'BLOCKED_HOST' || error.code === 'INVALID_URL' || error.code === 'INVALID_HEADER') {
      throw new DomainError('EXTERNAL_MCP_EGRESS_BLOCKED', 422, error.message);
    }
    if (error.code === 'TOOL_DISABLED') {
      throw new DomainError('EXTERNAL_MCP_TOOL_NOT_ENABLED', 403, error.message);
    }
    if (error.code === 'APPROVAL_REQUIRED') {
      throw new DomainError('EXTERNAL_MCP_APPROVAL_REQUIRED', 403, error.message);
    }
    throw new DomainError('EXTERNAL_MCP_UPSTREAM_ERROR', 502, error.message);
  }
  throw new DomainError('EXTERNAL_MCP_UPSTREAM_ERROR', 502, 'Lỗi khi gọi máy chủ MCP ngoài');
}

function openServerToken(
  broker: CredentialBroker | null,
  orgId: string,
  execCtx: ExternalMcpExecutionContext,
): string | null {
  if (execCtx.authMode === 'none') return null;
  if (!execCtx.sealedCredential) {
    throw new DomainError(
      'EXTERNAL_MCP_CREDENTIAL_REQUIRED',
      422,
      'Máy chủ MCP này yêu cầu token xác thực nhưng chưa có token được lưu',
    );
  }
  if (!broker || broker.id === 'none') {
    throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
  }
  return broker.open(
    {
      keyId: execCtx.sealedCredential.keyId,
      envelope: Buffer.from(execCtx.sealedCredential.envelopeBase64, 'base64'),
    },
    {
      orgId,
      provider: EXTERNAL_MCP_CREDENTIAL_PROVIDER,
      externalAccountId: externalMcpCredentialAccountId(execCtx.serverId, execCtx.serverUrl),
    },
  );
}

export async function upsertExternalMcpServer(
  deps: { runtime: Runtime; broker: CredentialBroker | null },
  orgId: string,
  actor: Actor,
  input: ExternalMcpServerUpsertInput,
): Promise<ExternalMcpServerView> {
  const isNew = !input.serverId;
  const serverId = input.serverId ?? randomUUID();

  let sealedCredential: { keyId: string; envelope: string } | undefined;
  let maskedTokenSuffix: string | null | undefined;

  if (input.authMode === 'none' || input.clearToken) {
    maskedTokenSuffix = null;
  } else if (input.token) {
    if (!deps.broker || deps.broker.id === 'none') {
      throw new DomainError('BROKER_NOT_CONFIGURED', 503, 'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)');
    }
    const sealed = deps.broker.seal(input.token.trim(), {
      orgId,
      provider: EXTERNAL_MCP_CREDENTIAL_PROVIDER,
      externalAccountId: externalMcpCredentialAccountId(serverId, input.serverUrl),
    });
    sealedCredential = {
      keyId: sealed.keyId,
      envelope: sealed.envelope.toString('base64'),
    };
    maskedTokenSuffix = maskTokenSuffix(input.token);
  }

  return deps.runtime.execute<ExternalMcpServerView>(
    'kernel.external_mcp.server.upsert',
    {
      serverId,
      isNew,
      name: input.name,
      serverUrl: input.serverUrl,
      authMode: input.authMode,
      authHeaderName: input.authHeaderName ?? 'Authorization',
      ...(maskedTokenSuffix !== undefined ? { maskedTokenSuffix } : {}),
      ...(sealedCredential ? { sealedCredential } : {}),
      ...(input.clearToken !== undefined ? { clearToken: input.clearToken } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
    },
    { actor, orgId },
  );
}

export async function testAndDiscoverExternalMcp(
  deps: { runtime: Runtime; broker: CredentialBroker | null; transport?: ExternalMcpHttpTransport },
  orgId: string,
  actor: Actor,
  serverId: string,
): Promise<ExternalMcpServerTestResult> {
  const execCtx = await deps.runtime.query<ExternalMcpExecutionContext>(
    'kernel.external_mcp.execution_context',
    { serverId, requireManager: true },
    { actor, orgId },
  );
  const token = openServerToken(deps.broker, orgId, execCtx);
  const transport = deps.transport ?? defaultTransport();

  try {
    const discovered = await testAndDiscoverExternalMcpServer(
      {
        serverId: execCtx.serverId,
        serverUrl: execCtx.serverUrl,
        authMode: execCtx.authMode,
        authHeaderName: execCtx.authHeaderName,
        token,
      },
      transport,
    );
    const server = await deps.runtime.execute<ExternalMcpServerView>(
      'kernel.external_mcp.server.record_discovery',
      {
        serverId,
        expectedServerUrl: execCtx.serverUrl,
        status: execCtx.enabled ? 'connected' : 'disabled',
        protocolVersion: discovered.protocolVersion,
        serverInfo: discovered.serverInfo,
        lastError: null,
        tools: discovered.tools,
        complete: discovered.complete,
      },
      { actor, orgId },
    );
    return {
      ok: true,
      status: server.status,
      protocolVersion: discovered.protocolVersion,
      serverInfo: discovered.serverInfo,
      discoveredToolsCount: discovered.tools.length,
      error: null,
      server,
    };
  } catch (error) {
    const message = sanitizeErrorMessage(error);
    const server = await deps.runtime.execute<ExternalMcpServerView>(
      'kernel.external_mcp.server.record_discovery',
      {
        serverId,
        expectedServerUrl: execCtx.serverUrl,
        status: 'error',
        protocolVersion: null,
        serverInfo: {},
        lastError: message,
      },
      { actor, orgId },
    );
    return {
      ok: false,
      status: 'error',
      protocolVersion: null,
      serverInfo: {},
      discoveredToolsCount: 0,
      error: message,
      server,
    };
  }
}

export async function decideAndExecuteExternalMcpProposal(
  deps: { runtime: Runtime; broker: CredentialBroker | null; transport?: ExternalMcpHttpTransport },
  orgId: string,
  actor: Actor,
  input: ExternalMcpActionDecideInput,
): Promise<ExternalMcpProposalView> {
  const decided = await deps.runtime.execute<ExternalMcpProposalView>(
    'kernel.external_mcp.action.decide',
    input,
    { actor, orgId },
  );
  if (input.decision === 'reject') {
    return decided;
  }

  const execCtx = await deps.runtime.query<ExternalMcpExecutionContext>(
    'kernel.external_mcp.execution_context',
    { serverId: decided.serverId, toolName: decided.toolName, requireManager: true },
    { actor, orgId },
  );
  if (!execCtx.enabled || !execCtx.tool || !execCtx.tool.enabled) {
    return deps.runtime.execute<ExternalMcpProposalView>(
      'kernel.external_mcp.action.record_result',
      {
        proposalId: decided.id,
        outcome: 'failed',
        resultPreview: null,
        errorMessage: 'External MCP server or tool is no longer enabled',
      },
      { actor, orgId },
    );
  }
  const transport = deps.transport ?? defaultTransport();

  let dispatched = false;
  let output: { isError: boolean; content: string } | null = null;
  let caughtError: unknown = null;

  try {
    const token = openServerToken(deps.broker, orgId, execCtx);
    output = await invokeExternalMcpTool(
      {
        serverId: execCtx.serverId,
        serverUrl: execCtx.serverUrl,
        authMode: execCtx.authMode,
        authHeaderName: execCtx.authHeaderName,
        token,
      },
      decided.toolName,
      decided.arguments,
      transport,
      () => {
        dispatched = true;
      },
    );
  } catch (error) {
    caughtError = error;
  }

  if (output) {
    return deps.runtime.execute<ExternalMcpProposalView>(
      'kernel.external_mcp.action.record_result',
      {
        proposalId: decided.id,
        outcome: output.isError ? 'failed' : 'executed',
        resultPreview: output.content.slice(0, 4000),
        errorMessage: output.isError ? output.content.slice(0, 500) : null,
      },
      { actor, orgId },
    );
  }

  const definiteRejection =
    !dispatched ||
    (caughtError instanceof ExternalMcpClientError &&
      caughtError.code === 'HTTP_ERROR' &&
      caughtError.status !== undefined &&
      caughtError.status >= 400 &&
      caughtError.status < 500);
  const outcome = definiteRejection ? 'failed' : 'unknown';
  const errorMessage = definiteRejection
    ? sanitizeErrorMessage(caughtError)
    : `Outcome unknown after dispatch (verify on remote MCP server before retrying): ${sanitizeErrorMessage(caughtError)}`.slice(0, 500);

  return deps.runtime.execute<ExternalMcpProposalView>(
    'kernel.external_mcp.action.record_result',
    {
      proposalId: decided.id,
      outcome,
      resultPreview: null,
      errorMessage,
    },
    { actor, orgId },
  );
}

export async function invokeExternalMcpReadTool(
  deps: {
    runtime: Runtime;
    broker: CredentialBroker | null;
    meter?: AiMeter | null;
    transport?: ExternalMcpHttpTransport;
  },
  orgId: string,
  actor: Actor,
  input: ExternalMcpReadInvokeInput,
): Promise<ExternalMcpTaintedToolResult> {
  const execCtx = await deps.runtime.query<ExternalMcpExecutionContext>(
    'kernel.external_mcp.execution_context',
    { serverId: input.serverId, toolName: input.toolName },
    { actor, orgId },
  );
  if (!execCtx.enabled) {
    throw new DomainError('EXTERNAL_MCP_SERVER_NOT_ENABLED', 403, 'Máy chủ MCP ngoài chưa được bật');
  }
  if (!execCtx.tool || !execCtx.tool.enabled) {
    throw new DomainError('EXTERNAL_MCP_TOOL_NOT_ENABLED', 403, 'Công cụ MCP ngoài chưa được bật');
  }
  if (
    execCtx.tool.accessMode !== 'read_only' ||
    execCtx.tool.annotations.destructiveHint === true ||
    execCtx.tool.annotations.readOnlyHint === false
  ) {
    throw new DomainError('EXTERNAL_MCP_APPROVAL_REQUIRED', 403, 'Công cụ MCP này yêu cầu người dùng phê duyệt trước khi thực thi');
  }

  const token = openServerToken(deps.broker, orgId, execCtx);
  const transport = deps.transport ?? defaultTransport();
  const target = {
    serverId: execCtx.serverId,
    serverUrl: execCtx.serverUrl,
    authMode: execCtx.authMode,
    authHeaderName: execCtx.authHeaderName,
    token,
  };

  try {
    if (deps.meter) {
      const outcome = await withAiScope({ orgId, meter: deps.meter }, () =>
        invokeExternalMcpToolForVy({
          target,
          policy: {
            toolName: execCtx.tool!.toolName,
            enabled: execCtx.tool!.enabled,
            accessMode: execCtx.tool!.accessMode,
            annotations: execCtx.tool!.annotations,
          },
          args: input.arguments,
          summary: `Read-only external MCP call: ${execCtx.tool!.toolName}`,
          transport,
          proposeAction: async () => {
            throw new DomainError('EXTERNAL_MCP_APPROVAL_REQUIRED', 403, 'Công cụ MCP này yêu cầu người dùng phê duyệt trước khi thực thi');
          },
        }),
      );
      if (outcome.kind !== 'executed') {
        throw new DomainError('EXTERNAL_MCP_APPROVAL_REQUIRED', 403, 'Công cụ MCP này yêu cầu người dùng phê duyệt trước khi thực thi');
      }
      return outcome.result;
    }

    // Core works with AI off: still enforces SSRF egress + read_only + tainted-output fencing.
    return await invokeExternalMcpTool(target, execCtx.tool.toolName, input.arguments, transport);
  } catch (error) {
    mapExternalMcpError(error);
  }
}

// Vy (gm) unified dispatcher: executes enabled read_only tools under the AI budget meter,
// and stages human-approved proposals in ludy_kernel.external_mcp_action_proposal for any
// approval_required or write/destructive tool.
export async function dispatchExternalMcpToolForVy(
  deps: {
    runtime: Runtime;
    broker: CredentialBroker | null;
    meter?: AiMeter | null;
    transport?: ExternalMcpHttpTransport;
  },
  orgId: string,
  actor: Actor,
  input: { serverId: string; toolName: string; arguments: Record<string, unknown>; summary: string },
) {
  const execCtx = await deps.runtime.query<ExternalMcpExecutionContext>(
    'kernel.external_mcp.execution_context',
    { serverId: input.serverId, toolName: input.toolName },
    { actor, orgId },
  );
  if (!execCtx.enabled) {
    throw new DomainError('EXTERNAL_MCP_SERVER_NOT_ENABLED', 403, 'Máy chủ MCP ngoài chưa được bật');
  }
  if (!execCtx.tool || !execCtx.tool.enabled) {
    throw new DomainError('EXTERNAL_MCP_TOOL_NOT_ENABLED', 403, 'Công cụ MCP ngoài chưa được bật');
  }

  const token = openServerToken(deps.broker, orgId, execCtx);
  const transport = deps.transport ?? defaultTransport();
  const target = {
    serverId: execCtx.serverId,
    serverUrl: execCtx.serverUrl,
    authMode: execCtx.authMode,
    authHeaderName: execCtx.authHeaderName,
    token,
  };
  const run = () =>
    invokeExternalMcpToolForVy({
      target,
      policy: {
        toolName: execCtx.tool!.toolName,
        enabled: execCtx.tool!.enabled,
        accessMode: execCtx.tool!.accessMode,
        annotations: execCtx.tool!.annotations,
      },
      args: input.arguments,
      summary: input.summary,
      transport,
      proposeAction: (proposalInput) =>
        deps.runtime.execute<ExternalMcpProposalView>('kernel.external_mcp.action.propose', proposalInput, { actor, orgId }),
    });

  try {
    if (deps.meter) {
      return await withAiScope({ orgId, meter: deps.meter }, run);
    }
    // Core works with AI off: approval_required still stages a proposal, read_only runs directly.
    if (
      execCtx.tool.accessMode !== 'read_only' ||
      execCtx.tool.annotations.destructiveHint === true ||
      execCtx.tool.annotations.readOnlyHint === false
    ) {
      const proposal = await deps.runtime.execute<ExternalMcpProposalView>(
        'kernel.external_mcp.action.propose',
        input,
        { actor, orgId },
      );
      return { kind: 'approval_required' as const, proposal };
    }
    const result = await invokeExternalMcpTool(target, execCtx.tool.toolName, input.arguments, transport);
    return { kind: 'executed' as const, result };
  } catch (error) {
    mapExternalMcpError(error);
  }
}
