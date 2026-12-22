// SPDX-License-Identifier: AGPL-3.0-only
// Pillar 3 External MCP Connectors commands and queries (#11758).
// Plaintext tokens are sealed with CredentialBroker at the RPC edge BEFORE Runtime.execute(),
// so commands persist only { keyId, envelopeBase64 } via definer external_mcp_secret_put and
// never write plaintext secrets to audit_event, outbox_event, or idempotency_key.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  EXTERNAL_MCP_AUTH_MODES,
  EXTERNAL_MCP_PROPOSAL_STATUSES,
  EXTERNAL_MCP_SERVER_STATUSES,
  EXTERNAL_MCP_TOOL_ACCESS_MODES,
  columns,
  tableWrite,
  zExternalMcpAuthMode,
  zExternalMcpServerStatus,
  zExternalMcpToolAccessMode,
  zId,
  type ExternalMcpProposalView,
  type ExternalMcpServerView,
  type ExternalMcpToolView,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  hasFreshMfa,
  type CommandContext,
  type CommandDef,
  type QueryContext,
  type QueryDef,
} from '@ludy/kernel-runtime';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

const EXTERNAL_MCP_TABLES = {
  ludy_kernel: {
    external_mcp_action_proposal: columns(
      ['org_id', 'id', 'server_id', 'tool_name', 'tainted', 'status', 'proposed_by', 'decided_by', 'decided_at', 'executed_at', 'created_at', 'updated_at'],
      { arguments: 'pii', summary: 'pii', decision_note: 'pii', result_preview: 'pii', error_message: 'pii' },
    ),
    external_mcp_server: columns([
      'org_id',
      'id',
      'name',
      'server_url',
      'auth_mode',
      'auth_header_name',
      'masked_token_suffix',
      'enabled',
      'status',
      'last_tested_at',
      'last_error',
      'protocol_version',
      'server_info',
      'created_by',
      'updated_by',
      'created_at',
      'updated_at',
    ]),
    external_mcp_server_secret: columns(['org_id', 'id', 'server_id', 'key_id', 'created_at', 'updated_at'], { envelope: 'sensitive' }),
    external_mcp_tool: columns([
      'org_id',
      'id',
      'server_id',
      'tool_name',
      'description',
      'input_schema',
      'annotations',
      'enabled',
      'access_mode',
      'discovered_at',
      'created_at',
      'updated_at',
    ]),
  },
} as const;

export const EXTERNAL_MCP_CREDENTIAL_PROVIDER = 'kernel.external_mcp';

function assertHumanUser(ctx: CommandContext | QueryContext, message: string): string {
  if (ctx.actor.type !== 'user' || ctx.actor.mcp || ctx.actor.extension) {
    throw new DomainError('FORBIDDEN', 403, message);
  }
  return ctx.actor.userId;
}

function assertFreshMfaIfAal2(ctx: CommandContext, actionLabel: string): void {
  if (ctx.actor.type === 'user' && ctx.actor.aal === 'aal2' && !hasFreshMfa(ctx.actor)) {
    throw new DomainError(
      'STEP_UP_REQUIRED',
      403,
      `Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để ${actionLabel}`,
    );
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

// Recursive key-sorted JSON serializer so PostgreSQL jsonb key reordering never triggers false schema drift.
function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(rec[k])}`).join(',')}}`;
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  return value == null ? null : toIso(value);
}

const zSealedEnvelope = z.object({
  keyId: z.string().min(1).max(128),
  envelope: z.string().min(1).max(32768),
});

const RESERVED_AUTH_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'accept',
  'accept-encoding',
  'content-type',
  'content-length',
]);

const zHeaderName = z
  .string()
  .trim()
  .regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/)
  .refine((name) => {
    const lower = name.toLowerCase();
    return !RESERVED_AUTH_HEADERS.has(lower) && !lower.startsWith('mcp-') && !lower.startsWith('proxy-');
  }, 'Reserved HTTP header name is not allowed');

const zHttpsUrl = z
  .string()
  .trim()
  .min(8)
  .max(2048)
  .refine((v) => {
    try {
      const u = new URL(v);
      return u.protocol === 'https:' && u.username === '' && u.password === '' && (u.port === '' || u.port === '443');
    } catch {
      return false;
    }
  }, 'Server URL must be HTTPS on default port 443 without embedded credentials');

const zServerUpsertCmdInput = z.object({
  serverId: zId,
  isNew: z.boolean(),
  name: z.string().trim().min(1).max(120),
  serverUrl: zHttpsUrl,
  authMode: zExternalMcpAuthMode,
  authHeaderName: zHeaderName.default('Authorization'),
  maskedTokenSuffix: z.string().min(1).max(12).nullable().optional(),
  sealedCredential: zSealedEnvelope.optional(),
  clearToken: z.boolean().optional(),
  enabled: z.boolean().optional(),
});

const zServerRemoveCmdInput = z.object({
  serverId: zId,
});

const zDiscoveredToolInput = z.object({
  toolName: z.string().trim().min(1).max(200),
  description: z.string().max(2000).default(''),
  inputSchema: z.record(z.string(), z.unknown()).default({}),
  annotations: z.record(z.string(), z.unknown()).default({}),
});

const zRecordDiscoveryCmdInput = z.object({
  serverId: zId,
  expectedServerUrl: zHttpsUrl,
  status: zExternalMcpServerStatus,
  protocolVersion: z.string().max(64).nullable().default(null),
  serverInfo: z.record(z.string(), z.unknown()).default({}),
  lastError: z.string().max(500).nullable().default(null),
  tools: z.array(zDiscoveredToolInput).max(250).optional(),
  complete: z.boolean().default(true),
});

const zToolUpdateCmdInput = z.object({
  serverId: zId,
  toolId: zId,
  enabled: z.boolean().optional(),
  accessMode: zExternalMcpToolAccessMode.optional(),
});

const zActionProposeCmdInput = z.object({
  serverId: zId,
  toolName: z.string().trim().min(1).max(200),
  arguments: z.record(z.string(), z.unknown()).default({}),
  summary: z.string().trim().min(1).max(1000),
});

const zActionDecideCmdInput = z.object({
  proposalId: zId,
  decision: z.enum(['approve', 'reject']),
  note: z.string().trim().max(500).optional(),
});

const zActionRecordResultCmdInput = z.object({
  proposalId: zId,
  outcome: z.enum(['executed', 'failed', 'unknown']),
  resultPreview: z.string().max(4000).nullable().optional(),
  errorMessage: z.string().max(500).nullable().optional(),
});

async function loadServerView(
  ctx: CommandContext | QueryContext,
  serverId: string,
  includeDisabledTools: boolean,
): Promise<ExternalMcpServerView> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.external_mcp_server')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', serverId)
    .executeTakeFirst();
  if (!row) {
    throw new DomainError('EXTERNAL_MCP_SERVER_NOT_FOUND', 404, 'Không tìm thấy máy chủ MCP ngoài');
  }
  let toolsQuery = ctx.trx
    .selectFrom('ludy_kernel.external_mcp_tool')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('server_id', '=', serverId)
    .orderBy('tool_name', 'asc');
  if (!includeDisabledTools) {
    toolsQuery = toolsQuery.where('enabled', '=', true);
  }
  const toolRows = await toolsQuery.execute();
  const tools: ExternalMcpToolView[] = toolRows.map((t) => ({
    id: t.id,
    serverId: t.server_id,
    toolName: t.tool_name,
    description: t.description,
    inputSchema: asRecord(t.input_schema),
    annotations: asRecord(t.annotations),
    enabled: t.enabled,
    accessMode: t.access_mode,
    discoveredAt: toIso(t.discovered_at),
  }));
  return {
    id: row.id,
    name: row.name,
    serverUrl: row.server_url,
    authMode: row.auth_mode,
    authHeaderName: row.auth_header_name,
    maskedTokenSuffix: row.masked_token_suffix,
    hasCredential: row.masked_token_suffix !== null,
    enabled: row.enabled,
    status: row.status,
    lastTestedAt: toIsoOrNull(row.last_tested_at),
    lastError: row.last_error,
    protocolVersion: row.protocol_version,
    serverInfo: asRecord(row.server_info),
    tools,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export const externalMcpServerUpsert = defineCommand({
  name: 'kernel.external_mcp.server.upsert',
  input: zServerUpsertCmdInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(EXTERNAL_MCP_TABLES, 'ludy_kernel', 'external_mcp_server', [
      'org_id',
      'id',
      'name',
      'server_url',
      'auth_mode',
      'auth_header_name',
      'masked_token_suffix',
      'enabled',
      'status',
      'updated_by',
      'created_by',
      'updated_at',
    ]),
    tableWrite(EXTERNAL_MCP_TABLES, 'ludy_kernel', 'external_mcp_server_secret', ['org_id', 'server_id', 'key_id', 'envelope', 'updated_at']),
    tableWrite(EXTERNAL_MCP_TABLES, 'ludy_kernel', 'external_mcp_tool', ['enabled', 'access_mode', 'updated_at']),
    tableWrite(EXTERNAL_MCP_TABLES, 'ludy_kernel', 'external_mcp_action_proposal', ['status', 'decided_by', 'decided_at', 'decision_note', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<ExternalMcpServerView> => {
    const userId = assertHumanUser(ctx, 'Chỉ chủ sở hữu hoặc quản trị viên mới quản lý được máy chủ MCP ngoài');
    assertFreshMfaIfAal2(ctx, 'cấu hình máy chủ MCP ngoài');
    const now = new Date();
    let originChanged = false;

    if (input.isNew) {
      const enabled = input.enabled ?? true;
      await ctx.trx
        .insertInto('ludy_kernel.external_mcp_server')
        .values({
          org_id: ctx.orgId,
          id: input.serverId,
          name: input.name,
          server_url: input.serverUrl,
          auth_mode: input.authMode,
          auth_header_name: input.authHeaderName,
          masked_token_suffix: input.authMode === 'none' ? null : (input.maskedTokenSuffix ?? null),
          enabled,
          status: enabled ? 'pending' : 'disabled',
          created_by: userId,
          updated_by: userId,
          created_at: now,
          updated_at: now,
        })
        .execute();
    } else {
      const existing = await ctx.trx
        .selectFrom('ludy_kernel.external_mcp_server')
        .select(['id', 'server_url', 'auth_mode', 'auth_header_name', 'masked_token_suffix', 'status', 'enabled'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.serverId)
        .forUpdate()
        .executeTakeFirst();
      if (!existing) {
        throw new DomainError('EXTERNAL_MCP_SERVER_NOT_FOUND', 404, 'Không tìm thấy máy chủ MCP ngoài');
      }
      originChanged = new URL(input.serverUrl).href !== new URL(existing.server_url).href;
      const headerChanged =
        input.authMode !== 'none' &&
        input.authHeaderName.toLowerCase() !== existing.auth_header_name.toLowerCase();
      const credentialChanged =
        Boolean(input.sealedCredential) ||
        (Boolean(input.clearToken) && existing.masked_token_suffix !== null) ||
        input.authMode !== existing.auth_mode ||
        headerChanged;
      const enabled = input.enabled ?? existing.enabled;
      const nextSuffix =
        input.authMode === 'none' || input.clearToken
          ? null
          : input.maskedTokenSuffix !== undefined
            ? input.maskedTokenSuffix
            : originChanged
              ? null
              : existing.masked_token_suffix;
      await ctx.trx
        .updateTable('ludy_kernel.external_mcp_server')
        .set({
          name: input.name,
          server_url: input.serverUrl,
          auth_mode: input.authMode,
          auth_header_name: input.authHeaderName,
          masked_token_suffix: nextSuffix,
          enabled,
          status: !enabled ? 'disabled' : originChanged || existing.status === 'disabled' ? 'pending' : existing.status,
          updated_by: userId,
          updated_at: now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.serverId)
        .execute();

      if (originChanged) {
        await ctx.trx
          .updateTable('ludy_kernel.external_mcp_tool')
          .set({ enabled: false, access_mode: 'approval_required', updated_at: now })
          .where('org_id', '=', ctx.orgId)
          .where('server_id', '=', input.serverId)
          .execute();
      }
      if (originChanged || credentialChanged) {
        await ctx.trx
          .updateTable('ludy_kernel.external_mcp_action_proposal')
          .set({
            status: 'rejected',
            decided_by: userId,
            decided_at: now,
            decision_note: originChanged ? 'Server URL origin changed' : 'Server credentials changed',
            updated_at: now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('server_id', '=', input.serverId)
          .where('status', '=', 'pending')
          .execute();
      }
    }

    if (input.authMode === 'none' || input.clearToken || (originChanged && !input.sealedCredential)) {
      await sql`SELECT ludy_kernel.external_mcp_secret_drop(${input.serverId}::uuid)`.execute(ctx.trx);
    } else if (input.sealedCredential) {
      const buf = Buffer.from(input.sealedCredential.envelope, 'base64');
      await sql`SELECT ludy_kernel.external_mcp_secret_put(${input.serverId}::uuid, ${input.sealedCredential.keyId}::text, ${buf}::bytea)`.execute(ctx.trx);
    }

    return loadServerView(ctx, input.serverId, true);
  },
});

export const externalMcpServerRemove = defineCommand({
  name: 'kernel.external_mcp.server.remove',
  input: zServerRemoveCmdInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(EXTERNAL_MCP_TABLES, 'ludy_kernel', 'external_mcp_server_secret', ['org_id', 'server_id']),
    tableWrite(EXTERNAL_MCP_TABLES, 'ludy_kernel', 'external_mcp_tool', ['org_id', 'server_id']),
    tableWrite(EXTERNAL_MCP_TABLES, 'ludy_kernel', 'external_mcp_action_proposal', ['org_id', 'server_id']),
    tableWrite(EXTERNAL_MCP_TABLES, 'ludy_kernel', 'external_mcp_server', ['org_id', 'id']),
  ],
  handler: async (ctx, input): Promise<{ removed: boolean }> => {
    assertHumanUser(ctx, 'Chỉ chủ sở hữu hoặc quản trị viên mới xóa được máy chủ MCP ngoài');
    await sql`SELECT ludy_kernel.external_mcp_secret_drop(${input.serverId}::uuid)`.execute(ctx.trx);
    const result = await ctx.trx
      .deleteFrom('ludy_kernel.external_mcp_server')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.serverId)
      .executeTakeFirst();
    const removed = Number(result.numDeletedRows ?? 0) > 0;
    if (!removed) {
      throw new DomainError('EXTERNAL_MCP_SERVER_NOT_FOUND', 404, 'Không tìm thấy máy chủ MCP ngoài');
    }
    return { removed: true };
  },
});

export const externalMcpServerRecordDiscovery = defineCommand({
  name: 'kernel.external_mcp.server.record_discovery',
  input: zRecordDiscoveryCmdInput,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  writes: [
    tableWrite(EXTERNAL_MCP_TABLES, 'ludy_kernel', 'external_mcp_server', [
      'status',
      'last_tested_at',
      'last_error',
      'protocol_version',
      'server_info',
      'updated_by',
      'updated_at',
    ]),
    tableWrite(EXTERNAL_MCP_TABLES, 'ludy_kernel', 'external_mcp_tool', [
      'org_id',
      'server_id',
      'tool_name',
      'description',
      'input_schema',
      'annotations',
      'enabled',
      'access_mode',
      'discovered_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<ExternalMcpServerView> => {
    const userId = assertHumanUser(ctx, 'Chỉ chủ sở hữu hoặc quản trị viên mới kiểm tra được máy chủ MCP ngoài');
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.external_mcp_server')
      .select(['id', 'server_url'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.serverId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('EXTERNAL_MCP_SERVER_NOT_FOUND', 404, 'Không tìm thấy máy chủ MCP ngoài');
    }
    if (new URL(existing.server_url).href !== new URL(input.expectedServerUrl).href) {
      throw new DomainError(
        'EXTERNAL_MCP_SERVER_CHANGED',
        409,
        'Địa chỉ máy chủ MCP đã thay đổi trong lúc kiểm tra, vui lòng thử lại',
      );
    }
    const now = new Date();
    await ctx.trx
      .updateTable('ludy_kernel.external_mcp_server')
      .set({
        status: input.status,
        last_tested_at: now,
        last_error: input.lastError,
        protocol_version: input.protocolVersion,
        server_info: JSON.stringify(input.serverInfo),
        updated_by: userId,
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.serverId)
      .execute();

    if (input.tools) {
      const priorRows = await ctx.trx
        .selectFrom('ludy_kernel.external_mcp_tool')
        .select(['tool_name', 'description', 'input_schema', 'annotations'])
        .where('org_id', '=', ctx.orgId)
        .where('server_id', '=', input.serverId)
        .execute();
      const priorByName = new Map(priorRows.map((r) => [r.tool_name, r]));
      const seenNames: string[] = [];
      for (const tool of input.tools) {
        seenNames.push(tool.toolName);
        const prior = priorByName.get(tool.toolName);
        const schemaOrAnnotationsChanged =
          prior !== undefined &&
          (prior.description !== tool.description ||
            stableJson(asRecord(prior.input_schema)) !== stableJson(tool.inputSchema) ||
            stableJson(asRecord(prior.annotations)) !== stableJson(tool.annotations));
        await ctx.trx
          .insertInto('ludy_kernel.external_mcp_tool')
          .values({
            org_id: ctx.orgId,
            server_id: input.serverId,
            tool_name: tool.toolName,
            description: tool.description,
            input_schema: JSON.stringify(tool.inputSchema),
            annotations: JSON.stringify(tool.annotations),
            enabled: false,
            access_mode: 'approval_required',
            discovered_at: now,
            created_at: now,
            updated_at: now,
          })
          .onConflict((oc) =>
            oc.columns(['org_id', 'server_id', 'tool_name']).doUpdateSet({
              description: tool.description,
              input_schema: JSON.stringify(tool.inputSchema),
              annotations: JSON.stringify(tool.annotations),
              ...(schemaOrAnnotationsChanged ? { enabled: false, access_mode: 'approval_required' as const } : {}),
              discovered_at: now,
              updated_at: now,
            }),
          )
          .execute();
      }
      if (input.complete) {
        if (seenNames.length === 0) {
          await ctx.trx
            .deleteFrom('ludy_kernel.external_mcp_tool')
            .where('org_id', '=', ctx.orgId)
            .where('server_id', '=', input.serverId)
            .execute();
        } else {
          await ctx.trx
            .deleteFrom('ludy_kernel.external_mcp_tool')
            .where('org_id', '=', ctx.orgId)
            .where('server_id', '=', input.serverId)
            .where('tool_name', 'not in', seenNames)
            .execute();
        }
      }
    }

    return loadServerView(ctx, input.serverId, true);
  },
});

export const externalMcpToolUpdate = defineCommand({
  name: 'kernel.external_mcp.tool.update',
  input: zToolUpdateCmdInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [tableWrite(EXTERNAL_MCP_TABLES, 'ludy_kernel', 'external_mcp_tool', ['enabled', 'access_mode', 'updated_at'])],
  handler: async (ctx, input): Promise<ExternalMcpToolView> => {
    assertHumanUser(ctx, 'Chỉ chủ sở hữu hoặc quản trị viên mới cấu hình được công cụ MCP ngoài');
    if (input.accessMode === 'read_only') {
      assertFreshMfaIfAal2(ctx, 'chuyển công cụ MCP ngoài sang chế độ chỉ đọc');
    }
    // Lock parent server row so concurrent URL change or rediscovery resets cannot be overwritten.
    const parentServer = await ctx.trx
      .selectFrom('ludy_kernel.external_mcp_server')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.serverId)
      .forUpdate()
      .executeTakeFirst();
    if (!parentServer) {
      throw new DomainError('EXTERNAL_MCP_SERVER_NOT_FOUND', 404, 'Không tìm thấy máy chủ MCP ngoài');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.external_mcp_tool')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('server_id', '=', input.serverId)
      .where('id', '=', input.toolId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('EXTERNAL_MCP_TOOL_NOT_FOUND', 404, 'Không tìm thấy công cụ MCP ngoài');
    }
    const existingAnnotations = asRecord(existing.annotations);
    const nextAccessMode = input.accessMode ?? existing.access_mode;
    if (
      nextAccessMode === 'read_only' &&
      (existingAnnotations.readOnlyHint === false || existingAnnotations.destructiveHint === true)
    ) {
      throw new DomainError(
        'EXTERNAL_MCP_TOOL_NOT_READ_ONLY',
        422,
        'Công cụ này tự khai báo có tác dụng ghi hoặc xóa nên bắt buộc ở chế độ cần phê duyệt',
      );
    }
    const now = new Date();
    const updated = await ctx.trx
      .updateTable('ludy_kernel.external_mcp_tool')
      .set({
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.accessMode !== undefined ? { access_mode: input.accessMode } : {}),
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('server_id', '=', input.serverId)
      .where('id', '=', input.toolId)
      .returningAll()
      .executeTakeFirstOrThrow();

    return {
      id: updated.id,
      serverId: updated.server_id,
      toolName: updated.tool_name,
      description: updated.description,
      inputSchema: asRecord(updated.input_schema),
      annotations: asRecord(updated.annotations),
      enabled: updated.enabled,
      accessMode: updated.access_mode,
      discoveredAt: toIso(updated.discovered_at),
    };
  },
});

export const externalMcpActionPropose = defineCommand({
  name: 'kernel.external_mcp.action.propose',
  input: zActionProposeCmdInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  writes: [
    tableWrite(EXTERNAL_MCP_TABLES, 'ludy_kernel', 'external_mcp_action_proposal', [
      'org_id',
      'server_id',
      'tool_name',
      'arguments',
      'summary',
      'tainted',
      'status',
      'proposed_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<ExternalMcpProposalView> => {
    const userId = assertHumanUser(ctx, 'Chỉ thành viên tổ chức mới tạo được đề xuất hành động MCP ngoài');
    const server = await ctx.trx
      .selectFrom('ludy_kernel.external_mcp_server')
      .select(['id', 'name', 'enabled'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.serverId)
      .executeTakeFirst();
    if (!server || !server.enabled) {
      throw new DomainError('EXTERNAL_MCP_SERVER_NOT_ENABLED', 404, 'Máy chủ MCP ngoài chưa được bật hoặc không tồn tại');
    }
    const tool = await ctx.trx
      .selectFrom('ludy_kernel.external_mcp_tool')
      .select(['id', 'enabled'])
      .where('org_id', '=', ctx.orgId)
      .where('server_id', '=', input.serverId)
      .where('tool_name', '=', input.toolName)
      .executeTakeFirst();
    if (!tool || !tool.enabled) {
      throw new DomainError('EXTERNAL_MCP_TOOL_NOT_ENABLED', 403, 'Công cụ MCP ngoài chưa được bật cho tổ chức');
    }
    const now = new Date();
    const row = await ctx.trx
      .insertInto('ludy_kernel.external_mcp_action_proposal')
      .values({
        org_id: ctx.orgId,
        server_id: input.serverId,
        tool_name: input.toolName,
        arguments: JSON.stringify(input.arguments),
        summary: input.summary,
        tainted: true,
        status: 'pending',
        proposed_by: userId,
        created_at: now,
        updated_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    return {
      id: row.id,
      serverId: row.server_id,
      serverName: server.name,
      toolName: row.tool_name,
      arguments: asRecord(row.arguments),
      summary: row.summary,
      tainted: true,
      status: row.status,
      proposedBy: row.proposed_by,
      decidedBy: row.decided_by,
      decidedAt: toIsoOrNull(row.decided_at),
      decisionNote: row.decision_note,
      executedAt: toIsoOrNull(row.executed_at),
      resultPreview: row.result_preview,
      errorMessage: row.error_message,
      createdAt: toIso(row.created_at),
    };
  },
});

export const externalMcpActionDecide = defineCommand({
  name: 'kernel.external_mcp.action.decide',
  input: zActionDecideCmdInput,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  writes: [
    tableWrite(EXTERNAL_MCP_TABLES, 'ludy_kernel', 'external_mcp_action_proposal', [
      'status',
      'decided_by',
      'decided_at',
      'decision_note',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<ExternalMcpProposalView> => {
    const userId = assertHumanUser(ctx, 'Chỉ chủ sở hữu hoặc quản trị viên mới duyệt được đề xuất MCP ngoài');
    if (input.decision === 'approve') {
      assertFreshMfaIfAal2(ctx, 'phê duyệt thực thi hành động MCP ngoài');
    }
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.external_mcp_action_proposal')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.proposalId)
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('EXTERNAL_MCP_PROPOSAL_NOT_FOUND', 404, 'Không tìm thấy đề xuất hành động MCP ngoài');
    }
    if (existing.status !== 'pending') {
      throw new DomainError('EXTERNAL_MCP_PROPOSAL_ALREADY_DECIDED', 409, 'Đề xuất hành động MCP ngoài đã được xử lý');
    }
    const server = await ctx.trx
      .selectFrom('ludy_kernel.external_mcp_server')
      .select(['id', 'name', 'enabled'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.server_id)
      .executeTakeFirst();
    if (!server) {
      throw new DomainError('EXTERNAL_MCP_SERVER_NOT_FOUND', 404, 'Không tìm thấy máy chủ MCP ngoài');
    }
    if (input.decision === 'approve') {
      if (!server.enabled) {
        throw new DomainError('EXTERNAL_MCP_SERVER_NOT_ENABLED', 403, 'Máy chủ MCP ngoài đã bị tắt nên không thể phê duyệt thực thi');
      }
      const toolRow = await ctx.trx
        .selectFrom('ludy_kernel.external_mcp_tool')
        .select(['enabled'])
        .where('org_id', '=', ctx.orgId)
        .where('server_id', '=', existing.server_id)
        .where('tool_name', '=', existing.tool_name)
        .executeTakeFirst();
      if (!toolRow || !toolRow.enabled) {
        throw new DomainError('EXTERNAL_MCP_TOOL_NOT_ENABLED', 403, 'Công cụ MCP ngoài đã bị tắt hoặc không còn tồn tại');
      }
    }
    const now = new Date();
    const nextStatus = input.decision === 'approve' ? 'approved' : 'rejected';
    const updated = await ctx.trx
      .updateTable('ludy_kernel.external_mcp_action_proposal')
      .set({
        status: nextStatus,
        decided_by: userId,
        decided_at: now,
        decision_note: input.note ?? null,
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.proposalId)
      .where('status', '=', 'pending')
      .returningAll()
      .executeTakeFirst();
    if (!updated) {
      throw new DomainError('EXTERNAL_MCP_PROPOSAL_ALREADY_DECIDED', 409, 'Đề xuất hành động MCP ngoài đã được xử lý');
    }

    return {
      id: updated.id,
      serverId: updated.server_id,
      serverName: server.name,
      toolName: updated.tool_name,
      arguments: asRecord(updated.arguments),
      summary: updated.summary,
      tainted: true,
      status: updated.status,
      proposedBy: updated.proposed_by,
      decidedBy: updated.decided_by,
      decidedAt: toIsoOrNull(updated.decided_at),
      decisionNote: updated.decision_note,
      executedAt: toIsoOrNull(updated.executed_at),
      resultPreview: updated.result_preview,
      errorMessage: updated.error_message,
      createdAt: toIso(updated.created_at),
    };
  },
});

export const externalMcpActionRecordResult = defineCommand({
  name: 'kernel.external_mcp.action.record_result',
  input: zActionRecordResultCmdInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(EXTERNAL_MCP_TABLES, 'ludy_kernel', 'external_mcp_action_proposal', [
      'status',
      'executed_at',
      'result_preview',
      'error_message',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<ExternalMcpProposalView> => {
    assertHumanUser(ctx, 'Chỉ chủ sở hữu hoặc quản trị viên mới ghi kết quả thực thi MCP ngoài');
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.external_mcp_action_proposal')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.proposalId)
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('EXTERNAL_MCP_PROPOSAL_NOT_FOUND', 404, 'Không tìm thấy đề xuất hành động MCP ngoài');
    }
    if (existing.status !== 'approved') {
      throw new DomainError('EXTERNAL_MCP_PROPOSAL_NOT_APPROVED', 409, 'Đề xuất hành động MCP ngoài chưa được duyệt');
    }
    const server = await ctx.trx
      .selectFrom('ludy_kernel.external_mcp_server')
      .select(['id', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.server_id)
      .executeTakeFirst();
    const now = new Date();
    const updated = await ctx.trx
      .updateTable('ludy_kernel.external_mcp_action_proposal')
      .set({
        status: input.outcome,
        executed_at: now,
        result_preview: input.resultPreview ?? null,
        error_message: input.errorMessage ?? null,
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.proposalId)
      .where('status', '=', 'approved')
      .returningAll()
      .executeTakeFirstOrThrow();

    return {
      id: updated.id,
      serverId: updated.server_id,
      serverName: server?.name ?? '',
      toolName: updated.tool_name,
      arguments: asRecord(updated.arguments),
      summary: updated.summary,
      tainted: true,
      status: updated.status,
      proposedBy: updated.proposed_by,
      decidedBy: updated.decided_by,
      decidedAt: toIsoOrNull(updated.decided_at),
      decisionNote: updated.decision_note,
      executedAt: toIsoOrNull(updated.executed_at),
      resultPreview: updated.result_preview,
      errorMessage: updated.error_message,
      createdAt: toIso(updated.created_at),
    };
  },
});

export const externalMcpActionResolveStale = defineCommand({
  name: 'kernel.external_mcp.action.resolve_stale',
  input: z.object({
    proposalId: zId,
    note: z.string().trim().max(500).optional(),
  }),
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(EXTERNAL_MCP_TABLES, 'ludy_kernel', 'external_mcp_action_proposal', [
      'status',
      'error_message',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<ExternalMcpProposalView> => {
    assertHumanUser(ctx, 'Chỉ chủ sở hữu hoặc quản trị viên mới xử lý được đề xuất bị treo');
    const existing = await ctx.trx
      .selectFrom('ludy_kernel.external_mcp_action_proposal')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.proposalId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('EXTERNAL_MCP_PROPOSAL_NOT_FOUND', 404, 'Không tìm thấy đề xuất hành động MCP ngoài');
    }
    if (existing.status !== 'approved') {
      throw new DomainError('EXTERNAL_MCP_PROPOSAL_NOT_APPROVED', 409, 'Chỉ đề xuất đang ở trạng thái đã duyệt mới cần chốt lại kết quả');
    }
    const decidedMs = existing.decided_at ? new Date(existing.decided_at).getTime() : 0;
    if (Date.now() - decidedMs < 120_000) {
      throw new DomainError(
        'EXTERNAL_MCP_PROPOSAL_IN_FLIGHT',
        409,
        'Đề xuất đang được thực thi, vui lòng chờ ít nhất 2 phút trước khi đánh dấu không rõ kết quả',
      );
    }
    const server = await ctx.trx
      .selectFrom('ludy_kernel.external_mcp_server')
      .select(['id', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.server_id)
      .executeTakeFirst();
    const now = new Date();
    const message = (
      input.note ||
      'Approved execution did not record a final result; marked unknown without retrying. Verify on the remote MCP server.'
    ).slice(0, 500);
    const updated = await ctx.trx
      .updateTable('ludy_kernel.external_mcp_action_proposal')
      .set({
        status: 'unknown',
        error_message: message,
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.proposalId)
      .where('status', '=', 'approved')
      .returningAll()
      .executeTakeFirstOrThrow();

    return {
      id: updated.id,
      serverId: updated.server_id,
      serverName: server?.name ?? '',
      toolName: updated.tool_name,
      arguments: asRecord(updated.arguments),
      summary: updated.summary,
      tainted: true,
      status: updated.status,
      proposedBy: updated.proposed_by,
      decidedBy: updated.decided_by,
      decidedAt: toIsoOrNull(updated.decided_at),
      decisionNote: updated.decision_note,
      executedAt: toIsoOrNull(updated.executed_at),
      resultPreview: updated.result_preview,
      errorMessage: updated.error_message,
      createdAt: toIso(updated.created_at),
    };
  },
});

export const externalMcpServerList = defineQuery({
  name: 'kernel.external_mcp.server.list',
  input: z.object({}),
  access: MEMBERS,
  handler: async (ctx): Promise<ExternalMcpServerView[]> => {
    assertHumanUser(ctx, 'Chỉ thành viên tổ chức mới xem được danh sách máy chủ MCP ngoài');
    const isManager = ctx.role === 'owner' || ctx.role === 'admin';
    let serversQuery = ctx.trx
      .selectFrom('ludy_kernel.external_mcp_server')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(100);
    if (!isManager) {
      serversQuery = serversQuery.where('enabled', '=', true);
    }
    const serverRows = await serversQuery.execute();
    if (serverRows.length === 0) return [];
    const serverIds = serverRows.map((s) => s.id);
    let toolsQuery = ctx.trx
      .selectFrom('ludy_kernel.external_mcp_tool')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('server_id', 'in', serverIds)
      .orderBy('tool_name', 'asc');
    if (!isManager) {
      toolsQuery = toolsQuery.where('enabled', '=', true);
    }
    const toolRows = await toolsQuery.execute();
    const toolsByServer = new Map<string, ExternalMcpToolView[]>();
    for (const t of toolRows) {
      const list = toolsByServer.get(t.server_id) ?? [];
      list.push({
        id: t.id,
        serverId: t.server_id,
        toolName: t.tool_name,
        description: t.description,
        inputSchema: asRecord(t.input_schema),
        annotations: asRecord(t.annotations),
        enabled: t.enabled,
        accessMode: t.access_mode,
        discoveredAt: toIso(t.discovered_at),
      });
      toolsByServer.set(t.server_id, list);
    }
    return serverRows.map((row) => ({
      id: row.id,
      name: row.name,
      // Non-admin members only see the origin host of enabled servers (no path/query leakage).
      serverUrl: isManager ? row.server_url : new URL(row.server_url).origin,
      authMode: row.auth_mode,
      authHeaderName: row.auth_header_name,
      maskedTokenSuffix: isManager ? row.masked_token_suffix : null,
      hasCredential: row.masked_token_suffix !== null,
      enabled: row.enabled,
      status: row.status,
      lastTestedAt: toIsoOrNull(row.last_tested_at),
      lastError: isManager ? row.last_error : null,
      protocolVersion: row.protocol_version,
      serverInfo: asRecord(row.server_info),
      tools: toolsByServer.get(row.id) ?? [],
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    }));
  },
});

export interface ExternalMcpExecutionContext {
  serverId: string;
  serverName: string;
  serverUrl: string;
  authMode: (typeof EXTERNAL_MCP_AUTH_MODES)[number];
  authHeaderName: string;
  enabled: boolean;
  sealedCredential: { keyId: string; envelopeBase64: string } | null;
  tool: {
    id: string;
    toolName: string;
    enabled: boolean;
    accessMode: (typeof EXTERNAL_MCP_TOOL_ACCESS_MODES)[number];
    annotations: Record<string, unknown>;
  } | null;
}

export const externalMcpExecutionContext = defineQuery({
  name: 'kernel.external_mcp.execution_context',
  input: z.object({
    serverId: zId,
    toolName: z.string().trim().min(1).max(200).optional(),
    requireManager: z.boolean().optional(),
  }),
  access: MEMBERS,
  handler: async (ctx, input): Promise<ExternalMcpExecutionContext> => {
    assertHumanUser(ctx, 'Chỉ thành viên tổ chức mới lấy được ngữ cảnh thực thi MCP ngoài');
    const isManager = ctx.role === 'owner' || ctx.role === 'admin';
    if (input.requireManager && !isManager) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới được phép thao tác này');
    }
    const server = await ctx.trx
      .selectFrom('ludy_kernel.external_mcp_server')
      .select(['id', 'name', 'server_url', 'auth_mode', 'auth_header_name', 'enabled'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.serverId)
      .executeTakeFirst();
    if (!server || (!isManager && !server.enabled)) {
      throw new DomainError('EXTERNAL_MCP_SERVER_NOT_FOUND', 404, 'Không tìm thấy máy chủ MCP ngoài');
    }

    let tool: ExternalMcpExecutionContext['tool'] = null;
    if (input.toolName) {
      const toolRow = await ctx.trx
        .selectFrom('ludy_kernel.external_mcp_tool')
        .select(['id', 'tool_name', 'enabled', 'access_mode', 'annotations'])
        .where('org_id', '=', ctx.orgId)
        .where('server_id', '=', input.serverId)
        .where('tool_name', '=', input.toolName)
        .executeTakeFirst();
      if (toolRow) {
        tool = {
          id: toolRow.id,
          toolName: toolRow.tool_name,
          enabled: toolRow.enabled,
          accessMode: toolRow.access_mode,
          annotations: asRecord(toolRow.annotations),
        };
      }
    }

    let sealedCredential: ExternalMcpExecutionContext['sealedCredential'] = null;
    if (server.auth_mode !== 'none') {
      const { rows } = await sql<{ key_id: string; envelope: Buffer }>`
        SELECT key_id, envelope FROM ludy_kernel.external_mcp_secret_get(${input.serverId}::uuid)
      `.execute(ctx.trx);
      const sec = rows[0];
      if (sec) {
        sealedCredential = {
          keyId: sec.key_id,
          envelopeBase64: Buffer.from(sec.envelope).toString('base64'),
        };
      }
    }

    return {
      serverId: server.id,
      serverName: server.name,
      serverUrl: server.server_url,
      authMode: server.auth_mode,
      authHeaderName: server.auth_header_name,
      enabled: server.enabled,
      sealedCredential,
      tool,
    };
  },
});

export const externalMcpProposalList = defineQuery({
  name: 'kernel.external_mcp.proposal.list',
  input: z.object({
    status: z.enum(['all', 'pending', 'decided']).default('all'),
  }),
  access: MEMBERS,
  handler: async (ctx, input): Promise<ExternalMcpProposalView[]> => {
    assertHumanUser(ctx, 'Chỉ thành viên tổ chức mới xem được hàng đợi đề xuất MCP ngoài');
    let query = ctx.trx
      .selectFrom('ludy_kernel.external_mcp_action_proposal as p')
      .innerJoin('ludy_kernel.external_mcp_server as s', (join) =>
        join.onRef('s.org_id', '=', 'p.org_id').onRef('s.id', '=', 'p.server_id'),
      )
      .select([
        'p.id',
        'p.server_id',
        's.name as server_name',
        'p.tool_name',
        'p.arguments',
        'p.summary',
        'p.tainted',
        'p.status',
        'p.proposed_by',
        'p.decided_by',
        'p.decided_at',
        'p.decision_note',
        'p.executed_at',
        'p.result_preview',
        'p.error_message',
        'p.created_at',
      ])
      .where('p.org_id', '=', ctx.orgId)
      .orderBy('p.created_at', 'desc')
      .limit(100);
    if (input.status === 'pending') {
      query = query.where('p.status', '=', 'pending');
    } else if (input.status === 'decided') {
      query = query.where('p.status', '!=', 'pending');
    }
    const rows = await query.execute();
    return rows.map((row) => ({
      id: row.id,
      serverId: row.server_id,
      serverName: row.server_name,
      toolName: row.tool_name,
      arguments: asRecord(row.arguments),
      summary: row.summary,
      tainted: true,
      status: row.status,
      proposedBy: row.proposed_by,
      decidedBy: row.decided_by,
      decidedAt: toIsoOrNull(row.decided_at),
      decisionNote: row.decision_note,
      executedAt: toIsoOrNull(row.executed_at),
      resultPreview: row.result_preview,
      errorMessage: row.error_message,
      createdAt: toIso(row.created_at),
    }));
  },
});

export const externalMcpCommands: CommandDef<any, any>[] = [
  externalMcpServerUpsert,
  externalMcpServerRemove,
  externalMcpServerRecordDiscovery,
  externalMcpToolUpdate,
  externalMcpActionPropose,
  externalMcpActionDecide,
  externalMcpActionRecordResult,
  externalMcpActionResolveStale,
];

export const externalMcpQueries: QueryDef<any, any>[] = [
  externalMcpServerList,
  externalMcpExecutionContext,
  externalMcpProposalList,
];

export { EXTERNAL_MCP_AUTH_MODES, EXTERNAL_MCP_PROPOSAL_STATUSES, EXTERNAL_MCP_SERVER_STATUSES, EXTERNAL_MCP_TOOL_ACCESS_MODES };
