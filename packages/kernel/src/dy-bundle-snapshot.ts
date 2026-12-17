// SPDX-License-Identifier: AGPL-3.0-only
// Shared canonical inbound-message snapshot & opaque MCP snapshot token helpers for Dy Action Bundles (#9313).
// Reused identically across kernel.mcp.conversation_context, modules/crm, and modules/meetings so MCP staging
// verifies the exact snapshot a client read before generating bundle proposals.
import { createHash, timingSafeEqual } from 'node:crypto';
import { sql, type RawBuilder } from 'kysely';
import { serializeMeetingMinutesVersionPayload, type DyBundleSourceKind } from '@ludy/kernel-contract';
import type { QueryContext } from '@ludy/kernel-runtime';

export function parseMeetingActionPairs(raw: unknown): Array<{ id: string; title: string }> {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((entry): entry is [string, string] => Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string')
    .map(([id, itemTitle]) => ({ id, title: itemTitle }));
}

/** Canonical digest of a meeting's header + published result + unflagged action item titles (invariant across action accept/dismiss). */
export function computeMeetingMinutesVersion(params: {
  meetingId: string;
  meetingTitle: string;
  meetingUpdatedAt: string;
  resultId: string;
  resultUpdatedAt: string;
  publishedActionItems: ReadonlyArray<{ id: string; title: string }>;
}): string {
  return createHash('sha256').update(serializeMeetingMinutesVersionPayload(params)).digest('hex');
}

const MCP_SNAPSHOT_TOKEN_PREFIX = 'dy_snap_v1:';
export const DY_BUNDLE_MCP_CONTEXT_LIMIT = 20;

export function qualifyingInboundCustomerWhere(opts?: {
  historyCutoffSql?: RawBuilder<unknown>;
  allowHistorySync?: boolean;
}): RawBuilder<unknown> {
  const historyClause = opts?.allowHistorySync
    ? sql`TRUE`
    : opts?.historyCutoffSql
      ? sql`(NOT m.is_history_sync OR m.sent_at > ${opts.historyCutoffSql})`
      : sql`NOT m.is_history_sync`;
  return sql`
    m.direction = 'in'
    AND m.platform_removed_at IS NULL
    AND m.hidden_at IS NULL
    AND NOT m.from_bot
    AND ${historyClause}
    AND (
      (m.kind = 'email' AND m.sender_verified IS TRUE)
      OR (m.kind = 'direct' AND m.sender_verified IS NOT FALSE)
    )
  `;
}

export function mcpInboundSnapshotWhere(): RawBuilder<unknown> {
  return sql`
    m.direction = 'in'
    AND m.platform_removed_at IS NULL
    AND m.hidden_at IS NULL
    AND NOT m.from_bot
    AND (m.kind <> 'email' OR m.sender_verified IS TRUE)
    AND (m.kind <> 'direct' OR m.sender_verified IS NOT FALSE)
  `;
}

export function computeInboundSourceVersion(messages: ReadonlyArray<{ id: string; body: string }>): string {
  const canonical = [...messages]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((m) => [m.id, m.body] as const);
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export function computeMcpSourceSnapshotToken(params: {
  orgId: string;
  sourceKind: DyBundleSourceKind;
  scopeId: string;
  canonicalVersion: string;
}): string {
  const digest = createHash('sha256')
    .update(
      JSON.stringify({
        v: 1,
        orgId: params.orgId.toLowerCase(),
        sourceKind: params.sourceKind,
        scopeId: params.scopeId.toLowerCase(),
        canonicalVersion: params.canonicalVersion,
      }),
    )
    .digest('hex');
  return `${MCP_SNAPSHOT_TOKEN_PREFIX}${digest}`;
}

export function snapshotTokensEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function loadMcpInboundSnapshot(
  trx: QueryContext['trx'],
  orgId: string,
  conversationId: string,
): Promise<{
  messages: Array<{ id: string; body: string }>;
  sourceVersion: string;
  snapshotToken: string;
}> {
  const { rows } = await sql<{ id: string; body: string }>`
    SELECT m.id, m.body
    FROM ludy_kernel.conversation_message m
    WHERE m.org_id = ${orgId}::uuid
      AND m.conversation_id = ${conversationId}::uuid
      AND ${mcpInboundSnapshotWhere()}
    ORDER BY m.seq DESC
    LIMIT ${DY_BUNDLE_MCP_CONTEXT_LIMIT}`.execute(trx);
  const sourceVersion = computeInboundSourceVersion(rows);
  const snapshotToken = computeMcpSourceSnapshotToken({
    orgId,
    sourceKind: 'deal_inbound',
    scopeId: conversationId,
    canonicalVersion: sourceVersion,
  });
  return { messages: rows, sourceVersion, snapshotToken };
}
