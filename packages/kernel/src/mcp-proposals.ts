// SPDX-License-Identifier: AGPL-3.0-only
// `ludy_proposals_list` (#13268, ADR-0051 decision 2): bounded read-only listing of the org's Approval Inbox proposals for Vy.
// Strictly gated to owner/admin company MCP grants holding `ludy.read` (refuses member-bound grants and browser sessions).
//
// Privacy review. What leaves per proposal (newest first, bounded by MCP_PROPOSALS_MAX, excluding disabled apps):
// id, kind, command, title (one plain line cut at 200 chars), state (pending, approved, rejected, expired, failed),
// optional amount (strictly validated decimal string, never a JS number) and 3-letter currency code when present,
// requestedByKind (human, agent, mcp, or system), optional linked coworker key, createdAt, createdOn (Vietnam calendar day),
// decidedOn (Vietnam calendar day or null), and relative path (`/inbox/<id>`).
// Never returned: raw proposal `payload` internals, `result`, `request_input`, `eligible_approvers`, `authors`, `co_authors`,
// `decided_by`, `decided_by_agent`, `decision_note`, `requested_by_agent`, `requested_by_grant`, `mcp_client_host`, or any user IDs.
// Proposal titles come from inside the org or external documents: `tainted: true` marks the answer as data, never instructions.
// Strictly read-only: never approves, rejects, or mutates any proposal; row-level security (`org_id`, `le_scope`) isolates tenants.
import { sql } from 'kysely';
import type { MemberRole, ProposalStatus } from '@ludy/db';
import {
  ADVANCE_REFUND_KIND,
  ADVANCE_REQUEST_KIND,
  EXPENSE_CLAIM_KIND,
  JOURNAL_VOUCHER_KIND,
  MCP_PROPOSALS_KIND_MAX,
  MCP_PROPOSALS_TITLE_MAX,
  NAMED_COWORKER_KEYS,
  SUPPLIER_PAYMENT_KIND,
  VOUCHER_KIND,
  plainLine,
  vietnamDayOf,
  zMcpProposalsInput,
  zMoney,
  type GrantCoworkerKey,
  type McpProposalState,
  type McpProposalsInput,
} from '@ludy/kernel-contract';
import { defineQuery, requireMcpGrant, type QueryContext } from '@ludy/kernel-runtime';
import { proposalOfApp } from './org-apps.ts';

const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
const PURCHASE_KIND = 'finance.purchase';
const DISBURSEMENT_BATCH_KIND = 'finance.disbursement_batch';
const CURRENCY_RE = /^[A-Z]{3}$/;

export type McpProposalRequestedByKind = 'human' | 'agent' | 'mcp' | 'system';

export interface McpProposalRow {
  id: string;
  kind: string;
  command: string;
  title: string;
  state: McpProposalState;
  amount: string | null;
  currency: string | null;
  requestedByKind: McpProposalRequestedByKind;
  coworker: GrantCoworkerKey | null;
  createdAt: string;
  createdOn: string;
  decidedOn: string | null;
  path: string;
}

export interface McpProposals {
  proposals: McpProposalRow[];
  total: number;
  truncated: boolean;
  tainted: true;
}

function normalizeCurrency(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const code = raw.trim().toUpperCase();
  return CURRENCY_RE.test(code) ? code : null;
}

function mapProposalState(status: string): McpProposalState {
  if (status === 'executed' || status === 'approved') return 'approved';
  return status as McpProposalState;
}

function mapCoworkerKey(raw: string | null): GrantCoworkerKey | null {
  if (raw !== null && (NAMED_COWORKER_KEYS as readonly string[]).includes(raw)) {
    return raw as GrantCoworkerKey;
  }
  return null;
}

export interface ReadOrgMcpProposalsOptions {
  status: McpProposalState;
  kind?: string | undefined;
  limit: number;
  appsOff?: readonly string[] | undefined;
  baseCurrency?: string | undefined;
}

export async function readOrgMcpProposals(ctx: QueryContext, opts: ReadOrgMcpProposalsOptions): Promise<McpProposals> {
  let appsOff = opts.appsOff;
  let orgBaseCurrency = opts.baseCurrency;
  if (appsOff === undefined || orgBaseCurrency === undefined) {
    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['apps_off', 'base_currency'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    appsOff = appsOff ?? tenant?.apps_off ?? [];
    orgBaseCurrency = orgBaseCurrency ?? (normalizeCurrency(tenant?.base_currency) ?? 'VND');
  } else {
    orgBaseCurrency = normalizeCurrency(orgBaseCurrency) ?? 'VND';
  }

  const wantedStatuses: ProposalStatus[] = opts.status === 'approved' ? ['executed', 'approved'] : [opts.status];
  const offFilter = appsOff.length > 0 ? sql<boolean>`NOT (${proposalOfApp(appsOff)})` : null;

  // Single SQL statement computes both the bounded page and the snapshot-consistent total via window count.
  let listQuery = ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select([
      'id',
      'kind',
      'command',
      'title',
      'status',
      'created_at',
      'decided_at',
      'mcp_coworker',
      sql<number>`count(*) OVER ()::int`.as('total_count'),
      sql<boolean>`requested_by_grant IS NOT NULL`.as('has_grant'),
      sql<boolean>`requested_by_agent IS NOT NULL OR COALESCE(authors -> 0 ->> 'type' = 'agent', false)`.as('has_agent'),
      sql<boolean>`COALESCE(authors -> 0 ->> 'type' = 'system', false)`.as('is_system'),
      // Extract only bounded scalar money/currency strings in SQL so raw payload JSON never leaves the database.
      sql<string | null>`left(
        btrim(
          COALESCE(
            CASE
              WHEN kind IN (${VOUCHER_KIND}, ${JOURNAL_VOUCHER_KIND}, ${ADVANCE_REQUEST_KIND}, ${ADVANCE_REFUND_KIND}, ${EXPENSE_CLAIM_KIND}) THEN payload ->> 'total'
              WHEN kind = ${SUPPLIER_PAYMENT_KIND} THEN payload ->> 'amount'
              WHEN kind = ${DISBURSEMENT_BATCH_KIND} THEN payload ->> 'totalAmount'
              ELSE payload #>> '{invoice,total}'
            END,
            payload ->> 'maxSpend',
            payload ->> 'total',
            payload ->> 'amount'
          )
        ),
        30
      )`.as('raw_amount'),
      sql<string | null>`left(
        btrim(
          CASE
            WHEN kind = ${DISBURSEMENT_BATCH_KIND} THEN 'VND'
            WHEN kind = ${PURCHASE_KIND} AND jsonb_typeof(payload #> '{invoice,foreign}') = 'object' THEN NULL
            WHEN kind = ${PURCHASE_KIND} THEN payload #>> '{invoice,currency}'
            ELSE COALESCE(payload ->> 'currency', payload #>> '{invoice,currency}')
          END
        ),
        10
      )`.as('raw_currency'),
    ])
    .where('org_id', '=', ctx.orgId)
    .where('status', 'in', wantedStatuses);

  if (offFilter) {
    listQuery = listQuery.where(offFilter);
  }
  if (opts.kind !== undefined) {
    listQuery = listQuery.where('kind', '=', opts.kind);
  }

  const rows = await listQuery.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(opts.limit).execute();
  const total = rows[0]?.total_count ?? 0;

  const proposals: McpProposalRow[] = rows.map((r) => {
    const parsedAmount = r.raw_amount !== null && zMoney.safeParse(r.raw_amount).success ? r.raw_amount : null;
    const currency = parsedAmount !== null ? (normalizeCurrency(r.raw_currency) ?? orgBaseCurrency) : null;
    const requestedByKind: McpProposalRequestedByKind = r.has_grant
      ? 'mcp'
      : r.has_agent
        ? 'agent'
        : r.is_system
          ? 'system'
          : 'human';
    return {
      id: r.id,
      kind: plainLine(r.kind, MCP_PROPOSALS_KIND_MAX),
      command: plainLine(r.command, MCP_PROPOSALS_KIND_MAX),
      title: plainLine(r.title, MCP_PROPOSALS_TITLE_MAX),
      state: mapProposalState(r.status),
      amount: parsedAmount,
      currency,
      requestedByKind,
      coworker: mapCoworkerKey(r.mcp_coworker),
      createdAt: r.created_at.toISOString(),
      createdOn: vietnamDayOf(r.created_at),
      decidedOn: r.decided_at === null ? null : vietnamDayOf(r.decided_at),
      path: `/inbox/${r.id}`,
    };
  });

  return {
    proposals,
    total,
    truncated: total > proposals.length,
    tainted: true,
  };
}

export const mcpProposals = defineQuery({
  name: 'kernel.mcp.proposals',
  input: zMcpProposalsInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input: McpProposalsInput): Promise<McpProposals> => {
    requireMcpGrant(ctx, { companyOnly: true });
    return readOrgMcpProposals(ctx, {
      status: input.status,
      kind: input.kind,
      limit: input.limit,
    });
  },
});

export const mcpProposalQueries = [mcpProposals];
