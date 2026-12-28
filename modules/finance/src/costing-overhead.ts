// SPDX-License-Identifier: AGPL-3.0-only
// Read-only preview and draft PKT proposal commands for Wave 30-3 (Refs #13358):
// - finance.costing.overhead_preview: read-only calculation of unassigned overhead (VN 641/642,
//   Global 6100-6300) allocated across projects/contracts/departments by revenue_share,
//   direct_cost_share, or manual_pct.
// - finance.costing.overhead_propose: creates an unposted R3 finance.journal_voucher proposal
//   through Runtime.execute('kernel.proposal.request', ...) with a transaction-local grant nonce
//   and deterministic [OHA:<YYYY-MM>:<digest>] idempotency tag. Never auto-posts; blocks locked
//   periods; re-validates live unassigned balances at approval time; respects org_id and legal_entity_id.
import { randomBytes } from 'node:crypto';
import { sql, type RawBuilder } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  COSTING_OVERHEAD_TAG_PREFIX,
  JOURNAL_VOUCHER_COMMAND,
  JOURNAL_VOUCHER_KIND,
  JOURNAL_VOUCHER_MAX_LINES,
  costingOverheadPeriodPrefix,
  isInternationalRegime,
  zCostingOverheadPreviewInput,
  type AccountingRegime,
  type CostObjectKind,
  type CostingOverheadPreviewInput,
  type CostingOverheadPreviewOut,
  type CostingOverheadProposalLineOut,
  type CostingOverheadProposeOut,
  type JournalVoucherProposal,
  type JournalVoucherRequest,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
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
import { canonical } from './domain/money.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { dateLabel, periodLockedThrough } from './period-lock.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const REQUESTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const VOUCHER_SOURCE = 'finance.journal_voucher';
const OVERHEAD_GRANT_GUC = 'ludy.overhead_alloc_grant';
const MAX_AUTO_TARGETS = JOURNAL_VOUCHER_MAX_LINES - 1;

type Ctx = Pick<QueryContext, 'trx' | 'orgId'>;

interface OverheadAllocGrantState {
  orgId: string;
  legalEntityId: string;
  description: string;
  date: string;
  consumed: boolean;
}

const overheadAllocGrants = new Map<string, OverheadAllocGrantState>();

async function withOverheadAllocationGrant<T>(
  ctx: QueryContext,
  legalEntityId: string,
  description: string,
  date: string,
  fn: () => Promise<T>,
): Promise<T> {
  const nonce = randomBytes(16).toString('hex');
  overheadAllocGrants.set(nonce, {
    orgId: ctx.orgId,
    legalEntityId,
    description,
    date,
    consumed: false,
  });
  try {
    await sql`SELECT pg_catalog.set_config(${OVERHEAD_GRANT_GUC}, ${nonce}, true)`.execute(ctx.trx);
    return await fn();
  } finally {
    overheadAllocGrants.delete(nonce);
    try {
      await sql`SELECT pg_catalog.set_config(${OVERHEAD_GRANT_GUC}, '', true)`.execute(ctx.trx);
    } catch {
      // Transaction may already be aborted; set_config(..., true) rolls back automatically.
    }
  }
}

export function overheadKeyReserved(): DomainError {
  return new DomainError(
    'OVERHEAD_ALLOCATION_KEY_RESERVED',
    422,
    'Nhãn [OHA:...] được dành riêng cho quy trình phân bổ chi phí chung; hãy dùng tính năng phân bổ thay vì nhập tay',
  );
}

/**
 * Verifies and consumes the one-shot transaction-local grant minted by `finance.costing.overhead_propose`
 * when `finance.journal_voucher.prepare` encounters an `[OHA:` description tag.
 */
export async function consumeOverheadAllocationGrant(
  ctx: QueryContext,
  legalEntityId: string,
  description: string,
  date: string,
): Promise<boolean> {
  if (!description.toUpperCase().includes(COSTING_OVERHEAD_TAG_PREFIX)) return false;
  const { rows } = await sql<{ nonce: string | null }>`
    SELECT NULLIF(pg_catalog.current_setting(${OVERHEAD_GRANT_GUC}, true), '') AS nonce`.execute(
    ctx.trx,
  );
  const nonce = rows[0]?.nonce ?? null;
  if (!nonce) throw overheadKeyReserved();
  const state = overheadAllocGrants.get(nonce);
  if (
    !state ||
    state.consumed ||
    state.orgId !== ctx.orgId ||
    state.legalEntityId !== legalEntityId ||
    state.description !== description ||
    state.date !== date
  ) {
    throw overheadKeyReserved();
  }
  state.consumed = true;
  overheadAllocGrants.delete(nonce);
  await sql`SELECT pg_catalog.set_config(${OVERHEAD_GRANT_GUC}, '', true)`.execute(ctx.trx);
  return true;
}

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
    .where(sql<boolean>`pg_catalog.strpos(pg_catalog.upper(e.description), ${prefix}) > 0`)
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
): Promise<{ id: string; description: string; payload: unknown } | null> {
  const prefix = costingOverheadPeriodPrefix(month);
  let query = ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select(['id', sql<string>`COALESCE(payload->>'description', '')`.as('description'), 'payload'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('kind', '=', JOURNAL_VOUCHER_KIND)
    .where('command', '=', JOURNAL_VOUCHER_COMMAND)
    .where('status', 'in', ['pending', 'approved'])
    .where(sql<boolean>`pg_catalog.strpos(pg_catalog.upper(COALESCE(payload->>'description', '')), ${prefix}) > 0`)
    .orderBy('created_at')
    .orderBy('id');
  if (ownProposalId) query = query.where('id', '<>', ownProposalId);
  const row = await query.executeTakeFirst();
  return row ? { id: row.id, description: row.description, payload: row.payload } : null;
}

function proposalLinesMatchPreview(
  payload: unknown,
  previewLines: readonly CostingOverheadProposalLineOut[],
): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const rawLines = (payload as { lines?: unknown }).lines;
  if (!Array.isArray(rawLines) || rawLines.length !== previewLines.length) return false;
  for (let i = 0; i < previewLines.length; i += 1) {
    const expected = previewLines[i]!;
    const actual = rawLines[i] as {
      account?: string;
      debit?: string;
      credit?: string;
      costObject?: { kind?: string; code?: string; id?: string | null } | null;
    };
    if (!actual || typeof actual !== 'object') return false;
    if (actual.account !== expected.account) return false;
    if (!money(actual.debit ?? '0').equals(money(expected.debit))) return false;
    if (!money(actual.credit ?? '0').equals(money(expected.credit))) return false;
    const expCo = expected.costObject;
    const actCo = actual.costObject ?? null;
    if ((expCo === null) !== (actCo === null)) return false;
    if (expCo && actCo) {
      if (actCo.kind !== expCo.kind || actCo.code !== expCo.code) return false;
      if ((actCo.id ?? null)?.toLowerCase() !== (expCo.id ?? null)?.toLowerCase()) return false;
    }
  }
  return true;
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
  if (!description.toUpperCase().includes(COSTING_OVERHEAD_TAG_PREFIX)) return;
  const parsed = parseOverheadAllocationKey(description);
  if (parsed === null) throw overheadKeyReserved();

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
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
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

/**
 * Re-checks live unassigned overhead pool balances right before posting an approved `[OHA:...]`
 * voucher (`finance.journal_voucher.record`), refusing stale proposals if any source account
 * balance changed since the proposal was requested.
 */
export async function checkOverheadAllocationAtApproval(
  ctx: QueryContext,
  legalEntityId: string,
  payload: JournalVoucherProposal,
): Promise<void> {
  if (!payload.description.toUpperCase().includes(COSTING_OVERHEAD_TAG_PREFIX)) return;
  const parsed = parseOverheadAllocationKey(payload.description);
  if (parsed === null) throw overheadKeyReserved();

  const { from, to } = monthDateBounds(parsed.month);
  if (payload.date !== to) {
    throw new DomainError(
      'OVERHEAD_ALLOCATION_STALE',
      409,
      `Ngày chứng từ phân bổ chi phí chung (${payload.date}) không khớp ngày cuối tháng ${parsed.month}`,
      { month: parsed.month, voucherDate: payload.date, expectedDate: to },
    );
  }

  const books = await effectiveBooksRegime(ctx, legalEntityId, to);
  const livePools = await readUnassignedOverheadPools(ctx, legalEntityId, from, to, books.regime);
  const liveMap = new Map<string, ReturnType<typeof money>>();
  for (const p of livePools) {
    const amt = money(p.amount);
    if (amt.isNegative()) {
      throw new DomainError(
        'OVERHEAD_ALLOCATION_STALE',
        409,
        `Tài khoản chi phí chung ${p.accountCode} tháng ${parsed.month} hiện có số dư âm (${canonical(amt)}); hãy lập lại đề xuất phân bổ`,
        { month: parsed.month, accountCode: p.accountCode, liveBalance: canonical(amt) },
      );
    }
    if (amt.greaterThan(0)) liveMap.set(p.accountCode, amt);
  }

  const proposedCredits = new Map<string, ReturnType<typeof money>>();
  for (const line of payload.lines) {
    const credit = money(line.credit);
    if (credit.greaterThan(0) && !line.costObject) {
      proposedCredits.set(line.account, (proposedCredits.get(line.account) ?? money('0')).plus(credit));
    }
  }

  if (proposedCredits.size === 0 || proposedCredits.size !== liveMap.size) {
    throw new DomainError(
      'OVERHEAD_ALLOCATION_STALE',
      409,
      `Số dư chi phí chung chưa phân bổ tháng ${parsed.month} đã thay đổi sau khi tạo đề xuất; hãy hủy đề xuất cũ và tạo lại`,
      { month: parsed.month },
    );
  }

  for (const [accountCode, proposedCredit] of proposedCredits) {
    const liveBalance = liveMap.get(accountCode);
    if (!liveBalance || !liveBalance.equals(proposedCredit)) {
      throw new DomainError(
        'OVERHEAD_ALLOCATION_STALE',
        409,
        `Số dư tài khoản ${accountCode} tháng ${parsed.month} đã thay đổi sau khi tạo đề xuất; hãy hủy đề xuất cũ và tạo lại`,
        {
          month: parsed.month,
          accountCode,
          proposedCredit: canonical(proposedCredit),
          liveBalance: liveBalance ? canonical(liveBalance) : '0',
        },
      );
    }
  }
}

async function readAssignedBases(
  ctx: QueryContext,
  legalEntityId: string,
  from: string,
  to: string,
  regime: AccountingRegime,
  method: 'revenue_share' | 'direct_cost_share',
  explicitTargets?: ReadonlyArray<{ kind: CostObjectKind; code: string }>,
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

  const hasExplicitTargets = explicitTargets !== undefined && explicitTargets.length > 0;
  const enforceAutoCap = !hasExplicitTargets;
  const explicitFilter = hasExplicitTargets
    ? sql`AND (jl.cost_object_kind, pg_catalog.upper(pg_catalog.btrim(jl.cost_object_code))) IN (${sql.join(
        explicitTargets.map((t) => sql`(${t.kind}::text, ${t.code.trim().toUpperCase()}::text)`),
        sql`, `,
      )})`
    : sql``;
  const rowLimit = hasExplicitTargets ? explicitTargets.length : MAX_AUTO_TARGETS + 1;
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
      ${explicitFilter}
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.journal_line cl
        WHERE cl.org_id = e.org_id
          AND cl.entry_id = e.id
          AND ${closingPred}
      )
    GROUP BY
      jl.cost_object_kind,
      pg_catalog.upper(pg_catalog.btrim(jl.cost_object_code))
    ORDER BY jl.cost_object_kind ASC, cost_object_code ASC
    LIMIT ${rowLimit}`.execute(ctx.trx);

  if (enforceAutoCap && rows.length > MAX_AUTO_TARGETS) {
    throw new DomainError(
      'TOO_MANY_LINES',
      422,
      isInternationalRegime(regime)
        ? `More than ${MAX_AUTO_TARGETS} active cost objects found in ${from.slice(0, 7)}; pass an explicit targets list.`
        : `Có hơn ${MAX_AUTO_TARGETS} đối tượng phát sinh trong tháng ${from.slice(0, 7)}; hãy chọn danh sách đối tượng cần phân bổ.`,
      { maxTargets: MAX_AUTO_TARGETS },
    );
  }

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
        422,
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
    const explicitTargets = input.targets !== undefined && input.targets.length > 0;
    const dbBases = await readAssignedBases(
      ctx,
      legalEntityId,
      from,
      to,
      books.regime,
      input.method,
      explicitTargets ? input.targets : undefined,
    );
    const basisMap = new Map<string, { id: string | null; basisAmount: string }>();
    for (const row of dbBases) {
      basisMap.set(`${row.kind}\0${row.code}`, { id: row.id, basisAmount: row.basisAmount });
    }
    if (explicitTargets && input.targets) {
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
  input: zCostingOverheadPreviewInput,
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

    const [books, lockedThrough, standing] = await Promise.all([
      effectiveBooksRegime(ctx, legalEntityId, to),
      periodLockedThrough(ctx, legalEntityId),
      standingOverheadAllocationEntry(ctx, legalEntityId, input.month),
    ]);

    // Check period lock and existing standing entry BEFORE recomputing preview, because once posted
    // the unassigned overhead balance drops to 0 and would otherwise mask OVERHEAD_ALLOCATION_EXISTS.
    if (lockedThrough !== null && to <= lockedThrough) {
      throw new DomainError(
        'PERIOD_LOCKED',
        409,
        isInternationalRegime(books.regime)
          ? `Books are locked through ${lockedThrough}; cannot propose overhead allocation dated ${to}.`
          : `Sổ đã khóa đến hết ngày ${dateLabel(lockedThrough)}, nên không đề xuất được bút toán phân bổ ngày ${dateLabel(to)}.`,
        { lockedThrough, entryDate: to },
      );
    }

    if (standing) {
      throw new DomainError(
        'OVERHEAD_ALLOCATION_EXISTS',
        409,
        isInternationalRegime(books.regime)
          ? `An active overhead allocation entry already exists for ${input.month}. Reverse it before allocating again.`
          : `Đã có bút toán phân bổ chi phí chung cho tháng ${input.month} đang hiệu lực; hãy đảo bút toán cũ trước khi phân bổ lại.`,
        { entryId: standing.id, month: input.month },
      );
    }

    const preview = await computeOverheadPreviewInternal(ctx, { ...input, legalEntityId });

    const pending = await pendingOverheadAllocationProposal(ctx, legalEntityId, input.month);
    if (pending) {
      const existingParsed = parseOverheadAllocationKey(pending.description);
      if (
        existingParsed?.digest === preview.digest &&
        proposalLinesMatchPreview(pending.payload, preview.journalLines)
      ) {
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

    const { proposalId } = await withOverheadAllocationGrant(
      ctx,
      legalEntityId,
      voucherRequest.description,
      voucherRequest.date,
      () =>
        ctx.run<{ proposalId: string }>('kernel.proposal.request', {
          command: JOURNAL_VOUCHER_COMMAND,
          input: voucherRequest,
        }),
    );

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
