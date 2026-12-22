// SPDX-License-Identifier: AGPL-3.0-only
// Shared contracts for Pillar 3 External MCP Connectors (#11758).
import { z } from 'zod';
import { zId } from './schemas.ts';

export const EXTERNAL_MCP_AUTH_MODES = ['none', 'bearer', 'oauth_bearer'] as const;
export type ExternalMcpAuthMode = (typeof EXTERNAL_MCP_AUTH_MODES)[number];
export const zExternalMcpAuthMode = z.enum(EXTERNAL_MCP_AUTH_MODES);

export const EXTERNAL_MCP_SERVER_STATUSES = ['pending', 'connected', 'error', 'disabled'] as const;
export type ExternalMcpServerStatus = (typeof EXTERNAL_MCP_SERVER_STATUSES)[number];
export const zExternalMcpServerStatus = z.enum(EXTERNAL_MCP_SERVER_STATUSES);

export const EXTERNAL_MCP_TOOL_ACCESS_MODES = ['read_only', 'approval_required'] as const;
export type ExternalMcpToolAccessMode = (typeof EXTERNAL_MCP_TOOL_ACCESS_MODES)[number];
export const zExternalMcpToolAccessMode = z.enum(EXTERNAL_MCP_TOOL_ACCESS_MODES);

export const EXTERNAL_MCP_PROPOSAL_STATUSES = ['pending', 'approved', 'rejected', 'executed', 'failed', 'unknown'] as const;
export type ExternalMcpProposalStatus = (typeof EXTERNAL_MCP_PROPOSAL_STATUSES)[number];
export const zExternalMcpProposalStatus = z.enum(EXTERNAL_MCP_PROPOSAL_STATUSES);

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
  .regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/, 'Invalid HTTP header name')
  .refine((name) => {
    const lower = name.toLowerCase();
    return !RESERVED_AUTH_HEADERS.has(lower) && !lower.startsWith('mcp-') && !lower.startsWith('proxy-');
  }, 'Reserved HTTP header name is not allowed');

const zHttpsServerUrl = z
  .string()
  .trim()
  .min(8)
  .max(2048)
  .refine((value) => {
    try {
      const parsed = new URL(value);
      return (
        parsed.protocol === 'https:' &&
        parsed.username === '' &&
        parsed.password === '' &&
        (parsed.port === '' || parsed.port === '443')
      );
    } catch {
      return false;
    }
  }, 'Server URL must be a valid HTTPS URL on default port 443 without embedded credentials');

export const zExternalMcpToolView = z.object({
  id: zId,
  serverId: zId,
  toolName: z.string(),
  description: z.string(),
  inputSchema: z.record(z.string(), z.unknown()),
  annotations: z.record(z.string(), z.unknown()),
  enabled: z.boolean(),
  accessMode: zExternalMcpToolAccessMode,
  discoveredAt: z.iso.datetime({ offset: true }),
});
export type ExternalMcpToolView = z.infer<typeof zExternalMcpToolView>;

export const zExternalMcpServerView = z.object({
  id: zId,
  name: z.string(),
  serverUrl: z.string(),
  authMode: zExternalMcpAuthMode,
  authHeaderName: z.string(),
  maskedTokenSuffix: z.string().nullable(),
  hasCredential: z.boolean(),
  enabled: z.boolean(),
  status: zExternalMcpServerStatus,
  lastTestedAt: z.iso.datetime({ offset: true }).nullable(),
  lastError: z.string().nullable(),
  protocolVersion: z.string().nullable(),
  serverInfo: z.record(z.string(), z.unknown()),
  tools: z.array(zExternalMcpToolView),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type ExternalMcpServerView = z.infer<typeof zExternalMcpServerView>;

export const zExternalMcpServerUpsertInput = z.object({
  serverId: zId.optional(),
  name: z.string().trim().min(1).max(120),
  serverUrl: zHttpsServerUrl,
  authMode: zExternalMcpAuthMode,
  authHeaderName: zHeaderName.optional(),
  token: z.string().trim().min(1).max(4096).optional(),
  clearToken: z.boolean().optional(),
  enabled: z.boolean().optional(),
});
export type ExternalMcpServerUpsertInput = z.infer<typeof zExternalMcpServerUpsertInput>;

export const zExternalMcpServerRemoveInput = z.object({
  serverId: zId,
});
export type ExternalMcpServerRemoveInput = z.infer<typeof zExternalMcpServerRemoveInput>;

export const zExternalMcpServerTestInput = z.object({
  serverId: zId,
});
export type ExternalMcpServerTestInput = z.infer<typeof zExternalMcpServerTestInput>;

export const zExternalMcpServerTestResult = z.object({
  ok: z.boolean(),
  status: zExternalMcpServerStatus,
  protocolVersion: z.string().nullable(),
  serverInfo: z.record(z.string(), z.unknown()),
  discoveredToolsCount: z.number().int().min(0),
  error: z.string().nullable(),
  server: zExternalMcpServerView,
});
export type ExternalMcpServerTestResult = z.infer<typeof zExternalMcpServerTestResult>;

export const zExternalMcpToolUpdateInput = z.object({
  serverId: zId,
  toolId: zId,
  enabled: z.boolean().optional(),
  accessMode: zExternalMcpToolAccessMode.optional(),
});
export type ExternalMcpToolUpdateInput = z.infer<typeof zExternalMcpToolUpdateInput>;

export const zExternalMcpProposalView = z.object({
  id: zId,
  serverId: zId,
  serverName: z.string(),
  toolName: z.string(),
  arguments: z.record(z.string(), z.unknown()),
  summary: z.string(),
  tainted: z.literal(true),
  status: zExternalMcpProposalStatus,
  proposedBy: zId,
  decidedBy: zId.nullable(),
  decidedAt: z.iso.datetime({ offset: true }).nullable(),
  decisionNote: z.string().nullable(),
  executedAt: z.iso.datetime({ offset: true }).nullable(),
  resultPreview: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type ExternalMcpProposalView = z.infer<typeof zExternalMcpProposalView>;

export const zExternalMcpActionProposeInput = z.object({
  serverId: zId,
  toolName: z.string().trim().min(1).max(200),
  arguments: z.record(z.string(), z.unknown()).default({}),
  summary: z.string().trim().min(1).max(1000),
});
export type ExternalMcpActionProposeInput = z.infer<typeof zExternalMcpActionProposeInput>;

export const zExternalMcpActionDecideInput = z.object({
  proposalId: zId,
  decision: z.enum(['approve', 'reject']),
  note: z.string().trim().max(500).optional(),
});
export type ExternalMcpActionDecideInput = z.infer<typeof zExternalMcpActionDecideInput>;

export const zExternalMcpReadInvokeInput = z.object({
  serverId: zId,
  toolName: z.string().trim().min(1).max(200),
  arguments: z.record(z.string(), z.unknown()).default({}),
});
export type ExternalMcpReadInvokeInput = z.infer<typeof zExternalMcpReadInvokeInput>;

export const zExternalMcpTaintedToolResult = z.object({
  tainted: z.literal(true),
  trustBoundary: z.literal('external_mcp_untrusted'),
  serverId: zId,
  toolName: z.string(),
  isError: z.boolean(),
  content: z.string(),
  fencedForPrompt: z.string(),
});
export type ExternalMcpTaintedToolResult = z.infer<typeof zExternalMcpTaintedToolResult>;
