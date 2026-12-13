// SPDX-License-Identifier: AGPL-3.0-only
// Shared MCP grant assertion for kernel and module MCP query handlers (#8209).
import { DomainError } from './errors.ts';
import type { McpGrant, QueryContext } from './runtime.ts';

export interface RequireMcpGrantOptions {
  // Reject member-bound grants and require a company MCP grant.
  companyOnly?: boolean;
  // Require the grant to hold this scope (for example 'ludy.engage.write').
  scope?: string;
  // Optional Vietnamese error message when the required scope is missing.
  scopeMessage?: string;
}

// Ensures the caller is an MCP client (optionally company-scoped and holding a required scope)
// and returns the verified MCP grant metadata.
export function requireMcpGrant(ctx: Pick<QueryContext, 'actor'>, options?: RequireMcpGrantOptions): McpGrant {
  const companyOnly = options?.companyOnly ?? false;
  if (ctx.actor.type !== 'user' || !ctx.actor.mcp || (companyOnly && ctx.actor.mcp.kind === 'member')) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      companyOnly ? 'Chỉ khách MCP của công ty mới dùng được truy vấn này' : 'Chỉ khách MCP mới dùng được truy vấn này',
    );
  }
  if (options?.scope && !ctx.actor.mcp.scopes.includes(options.scope)) {
    throw new DomainError(
      'FORBIDDEN',
      403,
      options.scopeMessage ??
        (options.scope === 'ludy.engage.write'
          ? 'Quyền kết nối MCP này không có quyền gửi yêu cầu Engage'
          : `Quyền kết nối MCP này không có phạm vi ${options.scope}`),
    );
  }
  return ctx.actor.mcp;
}
