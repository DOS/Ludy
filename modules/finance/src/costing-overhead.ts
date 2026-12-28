// SPDX-License-Identifier: AGPL-3.0-only
// Read-only preview and draft PKT proposal commands for Wave 30-3 (Refs #13358):
// - finance.costing.overhead_preview: read-only calculation of unassigned overhead (VN 641/642,
//   Global 6100-6300) allocated across projects/contracts/departments by revenue_share,
//   direct_cost_share, or manual_pct.
// - finance.costing.overhead_propose: creates an unposted R3 finance.journal_voucher proposal
//   through Runtime.execute('kernel.proposal.request', ...) with a deterministic [OHA:<YYYY-MM>:<digest>]
//   idempotency tag. Never auto-posts; blocks locked periods; respects org_id and legal_entity_id.
import { sql, type RawBuilder } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  JOURNAL_VOUCHER_COMMAND,
  JOURNAL_VOUCHER_KIND,
  costingOverheadPeriodPrefix,
  isInternationalRegime,
  zCostingOverheadPreviewInput,
  zCostingOverheadProposeInput,
  type AccountingRegime,
  type CostObjectKind,
  type CostingOverheadPreviewInput,
  type CostingOverheadPreviewOut,
  type CostingOverheadProposeOut,
  type JournalVoucherRequest,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { orgBookCurrency } from './book-currency.ts';
import {
  CostingOverheadError,
  buildOverheadAllocationPreview,
  monthDateBounds,
  overheadPrefixesFor,
  parseOverheadAllocationKey,
  type OverheadPoolInput,
  type OverheadTargetInput,
} from './domain/costing-overhead.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { dateLabel, periodLockedThrough } from './period-lock.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const REQUESTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const VOUCHER_SOURCE = 'finance.journal_voucher';

type Ctx = Pick<QueryContext, 'trx' | 'orgId'>;

function orPrefixes(column: RawBuilder<unknown>, prefixes: readonly string[]): RawBuilder<boolean> {
  if (prefixes.length === 0) return sql<boolean>`false`;
  return sql<boolean>`(${sql.join(
    prefixes.map((p) => prefixConditionSql(column, p)),
    sql` OR `,
  )})`;
}

function mapOverheadDomainError(err: unknown): never {
  if (err instanceof CostingOverheadError) {
    throw new DomainError(err.code, 422, err.message, err.details);
  }
  throw err;
}

export async function standingOverheadAllocationEntry(
  ctx: Ctx,
  legalEntityId: string,
  month: string,
): Promise<{ id: string; description: string } | null> {
  const prefix = costingOverheadPeriodPrefix(month);
  const row = await ctx.trx
    .selectFrom('ludy_finance.journal_entry as e')
    .select(['e.id', 'e.description'])
    .where('e.org_id', '=', ctx.orgId)
    .where('e.legal_entity_id', '=', legalEntityId)
    .where('e.source_type', '=', VOUCHER_SOURCE)
    .where('e.reverses_entry_id', 'is', null)
    .where(sql<boolean>`pg_catalog.strpos(e.description, ${prefix}) > 0`)
    .where(
      sql<boolean>`NOT EXISTS (SELECT 1 FROM ludy_finance.journal_entry r WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id)`,
    )
    .orderBy('e.entry_date')
    .orderBy('e.id')
    .executeTakeFirst();
  return row ? { id: row.id, description: row.description } : null;
}

export async function pendingOverheadAllocationProposal(
  ctx: Ctx,
  legalEntityId: string,
  month: string,
  ownProposalId?: string,
): Promise<{ id: string; description: string } | null> {
  const prefix = costingOverheadPeriodPrefix(month);
  let query = ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select(['id', sql<string>`COALESCE(payload->>'description', '')`.as('description')])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('kind', '=', JOURNAL_VOUCHER_KIND)
    .where('command', '=', JOURNAL_VOUCHER_COMMAND)
    .where('status', 'in', ['pending', 'approved'])
    .where(sql<boolean>`pg_catalog.strpos(COALESCE(payload->>'description', ''), ${prefix}) > 0`)
    .orderBy('created_at')
    .orderBy('id');
  if (ownProposalId) query = query.where('id', '<>', ownProposalId);
  const row = await query.executeTakeFirst();
  return row ? { id: row.id, description: row.description } : null;
}

/**
 * Guards against duplicate overhead allocation vouchers for the same `(orgId, legalEntityId, month)`
 * both when preparing (`finance.journal_voucher.prepare`) and when approving (`finance.journal_voucher.record`).
 */
export async function refuseSecondOverheadAllocation(
  ctx: Ctx,
  legalEntityId: string,
  description: string,
  ownProposalId?: string,
): Promise<void> {
  const parsed = parseOverheadAllocationKey(description);
  if (parsed === null) return;

  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_oha:${ctx.orgId}:${legalEntityId}:${parsed.month}`}, 0))`.execute(
    ctx.trx,
  );

  const standing = await standingOverheadAllocationEntry(ctx, legalEntityId, parsed.month);
  if (standing) {
    throw new DomainError(
      'OVERHEAD_ALLOCATION_EXISTS',
      409,
      `Đã có bút toán phân bổ chi phí chung cho tháng ${parsed.month} đang hiệu lực; hãy đảo bút toán cũ trước khi phân bổ lại`,
      { entryId: standing.id, month: parsed.month },
    );
  }

  const pending = await pendingOverheadAllocationProposal(ctx, legalEntityId, parsed.month, ownProposalId);
  if (pending) {
    throw new DomainError(
      'OVERHEAD_ALLOCATION_PENDING',
      409,
      `Đã có đề xuất phân bổ chi phí chung cho tháng ${parsed.month} đang chờ duyệt; hãy duyệt hoặc từ chối đề xuất đó trước`,
      { proposalId: pending.id, month: parsed.month },
    );
  }
}

async function readUnassignedOverheadPools(
  ctx: QueryContext,
  legalEntityId: string,
  from: string,
  to: string,
  regime: AccountingRegime,
): Promise<OverheadPoolInput[]> {
  const prefixes = overheadPrefixesFor(regime);
  const opexPred = orPrefixes(sql.ref('jl.account_code'), prefixes.opex);
  const closingPred = prefixConditionSql(sql.ref('cl.account_code'), prefixes.closing);

  const { rows } = await sql<{ account_code: string; net_amount: string }>`
    SELECT
      jl.account_code,
      COALESCE(pg_catalog.sum(jl.debit - jl.credit), 0)::text AS net_amount
    FROM ludy_finance.journal_entry e
    JOIN ludy_finance.journal_line jl
      ON jl.org_id = e.org_id AND jl.entry_id = e.id
    WHERE e.org_id = ${ctx.orgId}::uuid
      AND e.legal_entity_id = ${legalEntityId}::uuid
      AND e.entry_date >= ${from}::date
      AND e.entry_date <= ${to}::date
      AND jl.legal_entity_id = ${legalEntityId}::uuid
      AND (jl.cost_object_code IS NULL OR pg_catalog.btrim(jl.cost_object_code) = '')
      AND ${opexPred}
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.journal_line cl
        WHERE cl.org_id = e.org_id
          AND cl.entry_id = e.id
          AND ${closingPred}
      )
    GROUP BY jl.account_code
    ORDER BY jl.account_code ASC`.execute(ctx.trx);

  return rows.map((r) => ({ accountCode: r.account_code, amount: r.net_amount }));
}

async function readAssignedBases(
  ctx: QueryContext,
  legalEntityId: string,
  from: string,
  to: string,
  regime: AccountingRegime,
  method: 'revenue_share' | 'direct_cost_share',
): Promise<Array<{ kind: CostObjectKind; code: string; id: string | null; basisAmount: string }>> {
  const prefixes = overheadPrefixesFor(regime);
  const jlAcct = sql.ref('jl.account_code');
  const revPred = orPrefixes(jlAcct, [...prefixes.revenue, ...prefixes.salesDeductions]);
  const directPred = orPrefixes(jlAcct, [...prefixes.cogs, ...prefixes.wip]);
  const closingPred = prefixConditionSql(sql.ref('cl.account_code'), prefixes.closing);
  const filterPred = method === 'revenue_share' ? revPred : directPred;
  const sumExpr =
    method === 'revenue_share'
      ? sql`COALESCE(pg_catalog.sum(jl.credit - jl.debit), 0)::text`
      : sql`COALESCE(pg_catalog.sum(jl.debit - jl.credit), 0)::text`;

  const { rows } = await sql<{
    cost_object_kind: CostObjectKind;
    cost_object_code: string;
    cost_object_id: string | null;
    basis_amount: string;
  }>`
    SELECT
      jl.cost_object_kind,
      pg_catalog.upper(pg_catalog.btrim(jl.cost_object_code)) AS cost_object_code,
      pg_catalog.min(jl.cost_object_id::text)::uuid AS cost_object_id,
      ${sumExpr} AS basis_amount
    FROM ludy_finance.journal_entry e
    JOIN ludy_finance.journal_line jl
      ON jl.org_id = e.org_id AND jl.entry_id = e.id
    WHERE e.org_id = ${ctx.orgId}::uuid
      AND e.legal_entity_id = ${legalEntityId}::uuid
      AND e.entry_date >= ${from}::date
      AND e.entry_date <= ${to}::date
      AND jl.legal_entity_id = ${legalEntityId}::uuid
      AND jl.cost_object_kind IS NOT NULL
      AND jl.cost_object_code IS NOT NULL
      AND pg_catalog.btrim(jl.cost_object_code) <> ''
      AND ${filterPred}
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.journal_line cl
        WHERE cl.org_id = e.org_id
          AND cl.entry_id = e.id
          AND ${closingPred}
      )
    GROUP BY
      jl.cost_object_kind,
      pg_catalog.upper(pg_catalog.btrim(jl.cost_object_code))
    ORDER BY jl.cost_object_kind ASC, cost_object_code ASC`.execute(ctx.trx);

  return rows.map((r) => ({
    kind: r.cost_object_kind,
    code: r.cost_object_code,
    id: r.cost_object_id,
    basisAmount: r.basis_amount,
  }));
}

async function computeOverheadPreviewInternal(
  ctx: QueryContext,
  input: CostingOverheadPreviewInput,
): Promise<CostingOverheadPreviewOut> {
  const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
  const { from, to } = monthDateBounds(input.month);
  const [bookCurrency, books, lockedThrough, existingEntry, existingProposal] = await Promise.all([
    orgBookCurrency(ctx),
    effectiveBooksRegime(ctx, legalEntityId, to),
    periodLockedThrough(ctx, legalEntityId),
    standingOverheadAllocationEntry(ctx, legalEntityId, input.month),
    pendingOverheadAllocationProposal(ctx, legalEntityId, input.month),
  ]);

  const sourceAccounts = await readUnassignedOverheadPools(ctx, legalEntityId, from, to, books.regime);

  let targets: OverheadTargetInput[];
  if (input.method === 'manual_pct') {
    if (!input.targets || input.targets.length === 0) {
      throw new DomainError(
        'EMPTY_TARGETS',
        isInternationalRegime(books.regime)
          ? 'Manual percentage allocation requires at least one target cost object.'
          : 'Phân bổ theo tỷ lệ thủ công cần ít nhất một dự án, hợp đồng hoặc phòng ban.',
      );
    }
    targets = input.targets.map((t) => ({
      kind: t.kind,
      code: t.code,
      id: t.id ?? null,
      manualPct: t.manualPct,
    }));
  } else {
    const dbBases = await readAssignedBases(ctx, legalEntityId, from, to, books.regime, input.method);
    const basisMap = new Map<string, { id: string | null; basisAmount: string }>();
    for (const row of dbBases) {
      basisMap.set(`${row.kind}\0${row.code}`, { id: row.id, basisAmount: row.basisAmount });
    }
    if (input.targets && input.targets.length > 0) {
      targets = input.targets.map((t) => {
        const normalizedCode = t.code.trim().toUpperCase();
        const found = basisMap.get(`${t.kind}\0${normalizedCode}`);
        return {
          kind: t.kind,
          code: normalizedCode,
          id: t.id ?? found?.id ?? null,
          basisAmount: found?.basisAmount ?? '0',
        };
      });
    } else {
      targets = dbBases.map((row) => ({
        kind: row.kind,
        code: row.code,
        id: row.id,
        basisAmount: row.basisAmount,
      }));
    }
  }

  const periodLocked = lockedThrough !== null && to <= lockedThrough;

  try {
    return buildOverheadAllocationPreview({
      month: input.month,
      from,
      to,
      legalEntityId,
      regime: books.regime,
      currency: bookCurrency,
      method: input.method,
      sourceAccounts,
      targets,
      note: input.note,
      periodLocked,
      lockedThrough,
      existingProposalId: existingProposal?.id ?? null,
      existingEntryId: existingEntry?.id ?? null,
    });
  } catch (err) {
    mapOverheadDomainError(err);
  }
}

export async function financeCostingOverheadPreview(
  ctx: QueryContext,
  input: CostingOverheadPreviewInput,
): Promise<CostingOverheadPreviewOut> {
  return computeOverheadPreviewInternal(ctx, input);
}

export const financeCostingOverheadPreviewQuery = defineQuery({
  name: 'finance.costing.overhead_preview',
  input: zCostingOverheadPreviewInput,
  access: ALL,
  handler: (ctx, input): Promise<CostingOverheadPreviewOut> => financeCostingOverheadPreview(ctx, input),
});

export const financeCostingOverheadProposeCommand = defineCommand({
  name: 'finance.costing.overhead_propose',
  input: zCostingOverheadProposeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: REQUESTERS,
  handler: async (ctx, input): Promise<CostingOverheadProposeOut> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const { to } = monthDateBounds(input.month);

    // Serialize concurrent proposals for the same (org, legal_entity, month).
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_oha:${ctx.orgId}:${legalEntityId}:${input.month}`}, 0))`.execute(
      ctx.trx,
    );

    const preview = await computeOverheadPreviewInternal(ctx, { ...input, legalEntityId });

    if (preview.periodLocked && preview.lockedThrough) {
      throw new DomainError(
        'PERIOD_LOCKED',
        409,
        isInternationalRegime(preview.regime)
          ? `Books are locked through ${preview.lockedThrough}; cannot propose overhead allocation dated ${to}.`
          : `Sổ đã khóa đến hết ngày ${dateLabel(preview.lockedThrough)}, nên không đề xuất được bút toán phân bổ ngày ${dateLabel(to)}.`,
        { lockedThrough: preview.lockedThrough, entryDate: to },
      );
    }

    const standing = await standingOverheadAllocationEntry(ctx, legalEntityId, input.month);
    if (standing) {
      throw new DomainError(
        'OVERHEAD_ALLOCATION_EXISTS',
        409,
        isInternationalRegime(preview.regime)
          ? `An active overhead allocation entry already exists for ${input.month}. Reverse it before allocating again.`
          : `Đã có bút toán phân bổ chi phí chung cho tháng ${input.month} đang hiệu lực; hãy đảo bút toán cũ trước khi phân bổ lại.`,
        { entryId: standing.id, month: input.month },
      );
    }

    const pending = await pendingOverheadAllocationProposal(ctx, legalEntityId, input.month);
    if (pending) {
      const existingParsed = parseOverheadAllocationKey(pending.description);
      if (existingParsed?.digest === preview.digest) {
        return {
          proposalId: pending.id,
          replayed: true,
          idempotencyTag: preview.idempotencyTag,
          preview: {
            ...preview,
            existingProposalId: pending.id,
          },
        };
      }
      throw new DomainError(
        'OVERHEAD_ALLOCATION_PENDING',
        409,
        isInternationalRegime(preview.regime)
          ? `A different overhead allocation proposal is already pending for ${input.month}. Approve or reject it first.`
          : `Đã có đề xuất phân bổ chi phí chung khác cho tháng ${input.month} đang chờ duyệt; hãy duyệt hoặc từ chối đề xuất đó trước.`,
        { proposalId: pending.id, month: input.month },
      );
    }

    const voucherRequest: JournalVoucherRequest = {
      date: preview.postingDate,
      description: preview.voucherDescription,
      legalEntityId,
      lines: preview.journalLines.map((l) => ({
        account: l.account,
        partyId: null,
        debit: l.debit,
        credit: l.credit,
        memo: l.memo,
        ...(l.costObject ? { costObject: l.costObject } : {}),
      })),
    };

    const { proposalId } = await ctx.run<{ proposalId: string }>('kernel.proposal.request', {
      command: JOURNAL_VOUCHER_COMMAND,
      input: voucherRequest,
    });

    ctx.audit({
      proposal_id: proposalId,
      month: input.month,
      method: input.method,
      digest: preview.digest,
      total_overhead: preview.totalOverhead,
      line_count: preview.lineCount,
      legal_entity_id: legalEntityId,
    });

    return {
      proposalId,
      replayed: false,
      idempotencyTag: preview.idempotencyTag,
      preview: {
        ...preview,
        existingProposalId: proposalId,
      },
    };
  },
});

export const costingOverheadQueries = [financeCostingOverheadPreviewQuery] as const;
export const costingOverheadCommands = [financeCostingOverheadProposeCommand] as const;
