// SPDX-License-Identifier: AGPL-3.0-only
// Wave 32C Slice 1 (#10251): Project Expense & Pass-through Cost to Finance Handoff Engine.
// Strict module boundaries: NEVER imports modules/finance and NEVER queries Finance schema tables directly.
// All cross-module Finance & Kernel proposal calls route through ctx.run / ctx.query gated by module status.
import { sql } from 'kysely';
import {
  JOURNAL_VOUCHER_COMMAND,
  PROJECT_EXPENSE_INVOICE_REF_MAX,
  PROJECT_EXPENSE_LIVE_STATUS_MAX,
  PROJECT_EXPENSE_PASSTHROUGH_BATCH_MAX,
  VOUCHER_COMMAND,
  auditValue,
  tableWrite,
  vietnamToday,
  zProjectExpenseCreatePassthroughInvoiceDraftInput,
  zProjectExpenseLiveFinanceStatusInput,
  zProjectExpensePassthroughHandoffInput,
  zProjectExpenseProposeFinanceVoucherInput,
  zProjectExpenseResetRejectedProposalInput,
  zProjectExpenseUnmarkBilledInput,
  zVoucherCode,
  type ProjectBudgetCurrency,
  type ProjectExpenseCategory,
  type ProjectExpenseCreatePassthroughInvoiceDraftResult,
  type ProjectExpenseLiveFinanceStatusItem,
  type ProjectExpenseLiveFinanceStatusResult,
  type ProjectExpensePassthroughHandoffResult,
  type ProjectExpensePassthroughLine,
  type ProjectExpenseProposeFinanceVoucherResult,
  type ProjectExpenseResetRejectedProposalResult,
  type ProjectExpenseUnmarkBilledResult,
  type ProjectExpenseVoucherHandoffStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, defaultSalesVatRate, money, reducedRateApplies } from '@ludy/l10n-vn';
import {
  fetchExpenseRowById,
  hydrateExpenses,
  loadExpenseProject,
  toDateString,
  toIso,
  type RawExpenseRow,
} from './expenses.ts';
import { projectsManifest } from './manifest.ts';
import {
  READERS,
  WRITERS,
  assertCanManage,
  assertClientPartyExists,
  assertNotArchived,
  formatCostDecimalOutput,
  loadProjectMarginSummary,
  memberProfilesMap,
  userOf,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const PROJECT_EXPENSE = TABLES.ludy_projects.project_expense;
const VOUCHER_MAX_DIGITS = 15;
const EINVOICE_UNIT_PRICE_MAX_INT_DIGITS = 12;
// Intentionally excludes 'expired': kernel.proposal.resubmit allows resubmitting an expired proposal
// from the Inbox without updating project_expense.finance_voucher_proposal_id. Excluding 'expired'
// closes both double-posting orders without modifying shared-core packages/kernel.
const RESETTABLE_PROPOSAL_STATUSES = new Set(['rejected', 'cancelled', 'failed']);

const projectTarget = (input: { projectId: string }) => ({ type: 'projects.project', id: input.projectId });

function canonicalUuid(id: string): string {
  return id.toLowerCase();
}

async function isFinanceActive(ctx: Pick<QueryContext, 'installed' | 'appEnabled'>): Promise<boolean> {
  if (!ctx.installed('finance')) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled('finance'))) return false;
  return true;
}

function trimDecimalDisplay(value: string): string {
  return value.includes('.') ? value.replace(/\.?0+$/, '') : value;
}

function sliceUtf16Safe(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  let out = '';
  for (const cp of text) {
    if (out.length + cp.length > maxLen) break;
    out += cp;
  }
  return out.trimEnd();
}

export function convertExpenseToWholeVnd(
  amount: string,
  currency: ProjectBudgetCurrency,
  exchangeRate: string | null | undefined,
): { vndAmount: string; appliedRate: string | null; originalAmount: string } {
  const amountDec = money(amount);
  const originalAmount = formatCostDecimalOutput(amount) ?? amount;
  if (amountDec.lessThanOrEqualTo(0)) {
    throw new DomainError('PROJECT_EXPENSE_INVALID_VND_AMOUNT', 422, 'Số tiền chi phí phải lớn hơn 0');
  }

  if (currency === 'VND') {
    if (exchangeRate !== undefined && exchangeRate !== null) {
      throw new DomainError(
        'PROJECT_EXPENSE_UNEXPECTED_RATE',
        422,
        'Chi phí bằng VND không sử dụng tỷ giá quy đổi',
      );
    }
    const rounded = amountDec.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
    const vndAmount = rounded.toFixed(0);
    if (rounded.lessThanOrEqualTo(0)) {
      throw new DomainError(
        'PROJECT_EXPENSE_INVALID_VND_AMOUNT',
        422,
        'Số tiền quy đổi sang VND phải lớn hơn 0 đồng',
      );
    }
    if (vndAmount.length > VOUCHER_MAX_DIGITS) {
      throw new DomainError(
        'PROJECT_EXPENSE_INVALID_VND_AMOUNT',
        422,
        'Số tiền VND vượt quá giới hạn chứng từ kế toán',
      );
    }
    return { vndAmount, appliedRate: null, originalAmount };
  }

  if (exchangeRate === undefined || exchangeRate === null) {
    throw new DomainError(
      'PROJECT_EXPENSE_RATE_REQUIRED',
      422,
      'Chi phí ngoại tệ bắt buộc nhập tỷ giá quy đổi sang VND do người dùng xác nhận',
    );
  }
  const rateDec = money(exchangeRate);
  if (rateDec.lessThanOrEqualTo(0)) {
    throw new DomainError(
      'PROJECT_EXPENSE_RATE_REQUIRED',
      422,
      'Tỷ giá quy đổi sang VND phải lớn hơn 0',
    );
  }
  const converted = amountDec.mul(rateDec).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const vndAmount = converted.toFixed(0);
  if (converted.lessThanOrEqualTo(0)) {
    throw new DomainError(
      'PROJECT_EXPENSE_INVALID_VND_AMOUNT',
      422,
      'Số tiền quy đổi sang VND phải lớn hơn 0 đồng',
    );
  }
  if (vndAmount.length > VOUCHER_MAX_DIGITS) {
    throw new DomainError(
      'PROJECT_EXPENSE_INVALID_VND_AMOUNT',
      422,
      'Số tiền VND quy đổi vượt quá giới hạn chứng từ kế toán',
    );
  }
  return { vndAmount, appliedRate: exchangeRate, originalAmount };
}

export function convertExpenseToInvoiceUnitPriceVnd(
  amount: string,
  currency: ProjectBudgetCurrency,
  exchangeRate: string | null | undefined,
): { unitPriceVnd: string; appliedRate: string | null } {
  const amountDec = money(amount);
  if (amountDec.lessThanOrEqualTo(0)) {
    throw new DomainError('PROJECT_EXPENSE_INVALID_VND_AMOUNT', 422, 'Số tiền chi phí phải lớn hơn 0');
  }

  if (currency === 'VND') {
    if (exchangeRate !== undefined && exchangeRate !== null) {
      throw new DomainError(
        'PROJECT_EXPENSE_UNEXPECTED_RATE',
        422,
        'Chi phí bằng VND không sử dụng tỷ giá quy đổi',
      );
    }
    const rounded = amountDec.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
    const unitPriceVnd = rounded.toFixed(0);
    if (rounded.lessThanOrEqualTo(0)) {
      throw new DomainError(
        'PROJECT_EXPENSE_INVALID_VND_AMOUNT',
        422,
        'Đơn giá hóa đơn VND phải lớn hơn hoặc bằng 1 đồng sau khi làm tròn',
      );
    }
    if (unitPriceVnd.length > EINVOICE_UNIT_PRICE_MAX_INT_DIGITS) {
      throw new DomainError(
        'PROJECT_EXPENSE_INVALID_VND_AMOUNT',
        422,
        'Số tiền dòng hóa đơn vượt quá giới hạn hóa đơn điện tử',
      );
    }
    return { unitPriceVnd, appliedRate: null };
  }

  if (exchangeRate === undefined || exchangeRate === null) {
    throw new DomainError(
      'PROJECT_EXPENSE_RATE_REQUIRED',
      422,
      'Hóa đơn nháp Finance tính bằng VND; chi phí ngoại tệ bắt buộc nhập tỷ giá quy đổi do người dùng xác nhận',
    );
  }
  const rateDec = money(exchangeRate);
  if (rateDec.lessThanOrEqualTo(0)) {
    throw new DomainError(
      'PROJECT_EXPENSE_RATE_REQUIRED',
      422,
      'Tỷ giá quy đổi sang VND phải lớn hơn 0',
    );
  }
  const converted = amountDec.mul(rateDec).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const unitPriceVnd = converted.toFixed(0);
  if (converted.lessThanOrEqualTo(0)) {
    throw new DomainError(
      'PROJECT_EXPENSE_INVALID_VND_AMOUNT',
      422,
      'Số tiền quy đổi sang VND phải lớn hơn 0 đồng',
    );
  }
  if (unitPriceVnd.length > EINVOICE_UNIT_PRICE_MAX_INT_DIGITS) {
    throw new DomainError(
      'PROJECT_EXPENSE_INVALID_VND_AMOUNT',
      422,
      'Số tiền dòng hóa đơn quy đổi vượt quá giới hạn hóa đơn điện tử',
    );
  }
  return { unitPriceVnd, appliedRate: exchangeRate };
}

export function buildVoucherDescription(opts: {
  base?: string | undefined;
  projectName: string;
  title: string;
  vendorName: string | null;
  currency: ProjectBudgetCurrency;
  originalAmount: string;
  exchangeRate: string | null;
  maxLen?: number | undefined;
}): string {
  const maxLen = opts.maxLen ?? 300;
  const vendorPart = opts.vendorName ? ` (${opts.vendorName})` : '';
  const rawBase =
    opts.base !== undefined && opts.base.trim().length > 0
      ? opts.base.trim()
      : `Chi phí dự án ${opts.projectName}: ${opts.title}${vendorPart}`;

  if (opts.currency === 'VND' || opts.exchangeRate === null) {
    return sliceUtf16Safe(rawBase, maxLen);
  }

  const fxSuffix = ` [FX ${trimDecimalDisplay(opts.originalAmount)} ${opts.currency} x ${opts.exchangeRate}]`;
  if (fxSuffix.length >= maxLen) {
    return sliceUtf16Safe(fxSuffix.trim(), maxLen);
  }
  const prefix = sliceUtf16Safe(rawBase, maxLen - fxSuffix.length);
  return `${prefix}${fxSuffix}`;
}

export function buildPassthroughLineDescription(opts: {
  title: string;
  vendorName: string | null;
  incurredOn: string;
  projectName: string;
  currency: ProjectBudgetCurrency;
  originalAmount: string;
  exchangeRate: string | null;
}): string {
  const maxLen = 500;
  const vendorPart = opts.vendorName ? ` - ${opts.vendorName}` : '';
  const base = `Chi phí thu hộ (${opts.incurredOn}): ${opts.title}${vendorPart} [${opts.projectName}]`;
  if (opts.currency === 'VND' || opts.exchangeRate === null) {
    return sliceUtf16Safe(base, maxLen);
  }
  const fxSuffix = ` [FX ${trimDecimalDisplay(opts.originalAmount)} ${opts.currency} x ${opts.exchangeRate}]`;
  if (fxSuffix.length >= maxLen) {
    return sliceUtf16Safe(fxSuffix.trim(), maxLen);
  }
  const prefix = sliceUtf16Safe(base, maxLen - fxSuffix.length);
  return `${prefix}${fxSuffix}`;
}

function buildSuggestedPassthroughRef(projectId: string, now: Date): string {
  const dayCompact = vietnamToday(now).replace(/-/g, '');
  return `EXP-${projectId.slice(0, 8).toUpperCase()}-${dayCompact}`.slice(0, PROJECT_EXPENSE_INVOICE_REF_MAX);
}

interface ResolvedProposalRow {
  id: string;
  status: string;
  command: string;
  decidedAt: string | null;
  decisionNote: string | null;
  journalEntryId: string | null;
  voucherId: string | null;
  voucherCode: string | null;
}

interface FinanceDraftLookupResult {
  id: string;
  state: string;
  total: string;
  issuedNumber?: string | null;
}

const MAX_RESUBMIT_CHAIN_DEPTH = 20;

async function loadLatestProposalsByRootId(
  trx: QueryContext['trx'],
  orgId: string,
  rootProposalIds: readonly string[],
): Promise<Map<string, ResolvedProposalRow>> {
  const uniqueIds = [...new Set(rootProposalIds.map(canonicalUuid))];
  const byRoot = new Map<string, ResolvedProposalRow>();
  if (uniqueIds.length === 0) return byRoot;

  // Single batched recursive CTE over ludy_kernel.proposal (RLS enforces both org_id and le_scope).
  // Follows kernel.proposal.resubmit chains (indexed uniquely by org_id, resubmitted_from) to the
  // newest proposal in each chain without N+1 kernel.inbox.get lookups.
  const { rows } = await sql<{
    root_id: string;
    id: string;
    status: string;
    command: string;
    decided_at: Date | string | null;
    decision_note: string | null;
    result: unknown;
  }>`
    WITH RECURSIVE chain AS (
      SELECT
        p.id AS root_id,
        p.id,
        p.status,
        p.command,
        p.decided_at,
        p.decision_note,
        p.result,
        0 AS depth,
        ARRAY[p.id] AS path
      FROM ludy_kernel.proposal p
      WHERE p.org_id = ${orgId}::uuid
        AND p.id = ANY(${uniqueIds}::uuid[])
      UNION ALL
      SELECT
        c.root_id,
        nxt.id,
        nxt.status,
        nxt.command,
        nxt.decided_at,
        nxt.decision_note,
        nxt.result,
        c.depth + 1 AS depth,
        c.path || nxt.id AS path
      FROM chain c
      JOIN ludy_kernel.proposal nxt
        ON nxt.org_id = ${orgId}::uuid
       AND nxt.resubmitted_from = c.id
      WHERE c.depth < ${MAX_RESUBMIT_CHAIN_DEPTH}
        AND NOT (nxt.id = ANY(c.path))
    )
    SELECT DISTINCT ON (root_id)
      root_id,
      id,
      status,
      command,
      decided_at,
      decision_note,
      result
    FROM chain
    ORDER BY root_id, depth DESC`.execute(trx);

  for (const row of rows) {
    const rawResult =
      row.result !== null && typeof row.result === 'object'
        ? (row.result as { journalEntryId?: unknown; voucherId?: unknown; code?: unknown })
        : null;
    const journalEntryId =
      typeof rawResult?.journalEntryId === 'string' ? rawResult.journalEntryId : null;
    const voucherId =
      typeof rawResult?.voucherId === 'string' ? rawResult.voucherId : null;
    const voucherCode =
      voucherId !== null && zVoucherCode.safeParse(rawResult?.code).success
        ? (rawResult?.code as string)
        : null;
    byRoot.set(canonicalUuid(row.root_id), {
      id: row.id,
      status: row.status,
      command: row.command,
      decidedAt: row.decided_at === null ? null : toIso(row.decided_at),
      decisionNote: row.decision_note,
      journalEntryId,
      voucherId,
      voucherCode,
    });
  }

  return byRoot;
}

async function loadVoidedProposalIds(
  ctx: Pick<QueryContext, 'query' | 'installed' | 'appEnabled'>,
  executedProposalIds: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(executedProposalIds.map(canonicalUuid))];
  if (uniqueIds.length === 0 || !(await isFinanceActive(ctx))) {
    return new Set();
  }
  try {
    const lookup = await ctx.query<string[]>('finance.documents.voided_proposals', {
      proposalIds: uniqueIds,
    });
    return new Set(lookup.status === 'ok' ? lookup.value.map(canonicalUuid) : []);
  } catch (err) {
    if (err instanceof DomainError && (err.status === 404 || err.status === 403)) {
      return new Set();
    }
    throw err;
  }
}

function isProposalResettable(status: string, voided: boolean): boolean {
  return RESETTABLE_PROPOSAL_STATUSES.has(status) || (status === 'executed' && voided);
}

// Matches the RESTRICTIVE `le_scope` policy on Finance's `einvoice_draft` table (20261122110000):
// when the caller's session has wildcard `'*'` in `ludy_kernel.ctx_le_scope()`, no legal entity
// in this org is hidden by RLS, so a 404 from `finance.einvoice_draft.get` proves the draft was deleted.
async function callerSeesEveryEntity(trx: QueryContext['trx']): Promise<boolean> {
  const { rows } = await sql<{ sees_all: boolean }>`
    SELECT coalesce('*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]), false) AS sees_all`.execute(
    trx,
  );
  return rows[0]?.sees_all === true;
}

export const projectExpenseProposeFinanceVoucher = defineCommand({
  name: 'projects.expense.propose_finance_voucher',
  input: zProjectExpenseProposeFinanceVoucherInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Intentionally omits `writes`: calls nested `ctx.run('kernel.proposal.request', ...)`, which
  // declares no `writes` of its own. Per packages/kernel-runtime/src/runtime.ts (#1710), a nested
  // command without `writes` counts its table writes (`ludy_kernel.proposal`) against its caller's
  // declared write set, so declaring `writes` here would fail at runtime (mirroring HR business trips).
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectExpenseProposeFinanceVoucherResult> => {
    const userId = userOf(ctx.actor);

    if (!(await isFinanceActive(ctx))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Tài chính chưa được bật cho công ty này', {
        module: 'finance',
      });
    }

    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchExpenseRowById(ctx.trx, ctx.orgId, project.id, input.expenseId, true);
    if (!existing) {
      throw new DomainError('PROJECT_EXPENSE_NOT_FOUND', 404, 'Không tìm thấy khoản chi phí này');
    }
    const linkedWorkOrder = await ctx.trx
      .selectFrom('ludy_projects.project_work_order')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('expense_id', '=', existing.id)
      .executeTakeFirst();
    if (linkedWorkOrder) {
      throw new DomainError(
        'PROJECT_EXPENSE_LINKED_WORK_ORDER',
        409,
        'Khoản chi phí này gắn với lệnh giao việc đã nghiệm thu (bao gồm cấu trúc thuế GTGT công nợ riêng) nên không thể gửi đề xuất chi phí thông thường',
      );
    }
    const linkedAdvanceSettlement = await ctx.trx
      .selectFrom('ludy_projects.project_cash_advance_settlement')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('expense_id', '=', existing.id)
      .executeTakeFirst();
    if (linkedAdvanceSettlement) {
      throw new DomainError(
        'PROJECT_EXPENSE_LINKED_ADVANCE_SETTLEMENT',
        409,
        'Khoản chi phí này gắn với quyết toán tạm ứng TK 141 nên hãy gửi đề xuất quyết toán từ mục Tạm ứng dự án thay vì gửi phiếu chi thường',
      );
    }
    if (existing.voucher_handoff_status !== 'none' || existing.finance_voucher_proposal_id !== null) {
      throw new DomainError(
        'PROJECT_EXPENSE_ALREADY_PROPOSED',
        409,
        'Khoản chi phí này đã gửi đề xuất hoặc đã hạch toán sang Tài chính',
      );
    }

    const tenantLocale = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select('base_currency')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirstOrThrow();
    if (tenantLocale.base_currency !== 'VND') {
      throw new DomainError(
        'PROJECT_EXPENSE_FINANCE_REQUIRES_VND',
        422,
        'Chuyển chi phí dự án sang Tài chính hiện chỉ hỗ trợ tổ chức dùng đồng tiền cơ sở VND',
      );
    }

    const currency = existing.currency as ProjectBudgetCurrency;
    const { vndAmount, appliedRate, originalAmount } = convertExpenseToWholeVnd(
      existing.amount,
      currency,
      input.exchangeRate,
    );

    const voucherDate = input.voucherDate ?? toDateString(existing.incurred_on);
    const description = buildVoucherDescription({
      base: input.description,
      projectName: project.name,
      title: existing.title,
      vendorName: existing.vendor_name,
      currency,
      originalAmount,
      exchangeRate: appliedRate,
      maxLen: 300,
    });

    const mode = input.mode ?? 'cash_voucher';
    let voucherCommand: 'finance.voucher.record' | 'finance.journal_voucher.record';
    let proposalInput: Record<string, unknown>;

    if (mode === 'cash_voucher') {
      const voucherType = input.voucherType ?? 'bank_debit';
      const cashAccount = input.cashAccount ?? (voucherType === 'cash_payment' ? '1111' : '1121');
      const expenseAccount = input.expenseAccount ?? '6422';
      if (cashAccount === expenseAccount) {
        throw new DomainError(
          'PROJECT_EXPENSE_INVALID_ACCOUNTS',
          422,
          'Tài khoản chi phí không được trùng với tài khoản tiền mặt hoặc ngân hàng',
        );
      }
      const resolvedPartyId =
        input.partyId !== undefined ? input.partyId : (input.supplierPartyId ?? null);
      const rawPersonName =
        input.personName !== undefined ? input.personName : existing.vendor_name;
      const personName =
        rawPersonName !== null && rawPersonName !== undefined && rawPersonName.trim().length > 0
          ? sliceUtf16Safe(rawPersonName.trim(), 200)
          : undefined;

      voucherCommand = VOUCHER_COMMAND;
      proposalInput = {
        type: voucherType,
        date: voucherDate,
        cashAccount,
        ...(resolvedPartyId ? { partyId: resolvedPartyId } : {}),
        ...(personName ? { personName } : {}),
        description,
        lines: [{ account: expenseAccount, amount: vndAmount }],
        ...(input.legalEntityId ? { legalEntityId: input.legalEntityId } : {}),
      };
    } else {
      const expenseAccount = input.expenseAccount ?? '6422';
      const resolvedSupplierPartyId =
        input.supplierPartyId !== undefined ? input.supplierPartyId : (input.partyId ?? null);
      const creditAccount = input.creditAccount ?? (resolvedSupplierPartyId ? '331' : '3388');
      if (expenseAccount === creditAccount) {
        throw new DomainError(
          'PROJECT_EXPENSE_INVALID_ACCOUNTS',
          422,
          'Tài khoản Nợ và tài khoản Có không được trùng nhau',
        );
      }
      if (creditAccount.startsWith('331') && !resolvedSupplierPartyId) {
        throw new DomainError(
          'PROJECT_EXPENSE_SUPPLIER_PARTY_REQUIRED',
          422,
          'Hạch toán Có tài khoản 331 bắt buộc chọn đối tác nhà cung cấp (supplierPartyId)',
        );
      }

      voucherCommand = JOURNAL_VOUCHER_COMMAND;
      proposalInput = {
        date: voucherDate,
        description,
        lines: [
          { account: expenseAccount, debit: vndAmount, credit: '0', memo: description },
          {
            account: creditAccount,
            ...(resolvedSupplierPartyId ? { partyId: resolvedSupplierPartyId } : {}),
            debit: '0',
            credit: vndAmount,
            memo: description,
          },
        ],
        ...(input.legalEntityId ? { legalEntityId: input.legalEntityId } : {}),
      };
    }

    const proposalRes = await ctx.run<{ proposalId: string }>('kernel.proposal.request', {
      command: voucherCommand,
      input: proposalInput,
    });

    const stamped = await ctx.trx
      .updateTable('ludy_projects.project_expense')
      .set({
        voucher_handoff_status: 'proposed',
        finance_voucher_proposal_id: proposalRes.proposalId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .where('voucher_handoff_status', '=', 'none')
      .where('finance_voucher_proposal_id', 'is', null)
      .returning('id')
      .executeTakeFirst();

    if (!stamped) {
      throw new DomainError(
        'PROJECT_EXPENSE_ALREADY_PROPOSED',
        409,
        'Khoản chi phí này đã gửi đề xuất sang Tài chính',
      );
    }

    const updatedRow = await fetchExpenseRowById(ctx.trx, ctx.orgId, project.id, existing.id, false);
    const profiles = updatedRow?.created_by
      ? await memberProfilesMap(ctx.trx, [updatedRow.created_by])
      : new Map();
    const expense = hydrateExpenses([updatedRow!], profiles, true)[0]!;
    const marginSummary = await loadProjectMarginSummary(ctx.trx, ctx.orgId, project);

    ctx.audit({
      projectId: project.id,
      expenseId: expense.id,
      proposalId: proposalRes.proposalId,
      mode,
      voucherCommand,
      originalAmount,
      originalCurrency: currency,
      vndAmount,
      ...(appliedRate !== null ? { appliedExchangeRate: appliedRate } : {}),
    });
    await ctx.emit('projects.expense.finance_voucher_proposed', {
      projectId: project.id,
      expenseId: expense.id,
      proposalId: proposalRes.proposalId,
      mode,
      voucherCommand,
      vndAmount,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.expense.finance_voucher_proposed',
      'Gửi đề xuất chứng từ Tài chính cho khoản chi phí dự án',
    );

    return {
      expense,
      proposalId: proposalRes.proposalId,
      mode,
      voucherCommand,
      originalAmount,
      originalCurrency: currency,
      vndAmount,
      exchangeRate: appliedRate,
      marginSummary,
    };
  },
});

export const projectExpenseResetRejectedProposal = defineCommand({
  name: 'projects.expense.reset_rejected_proposal',
  input: zProjectExpenseResetRejectedProposalInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_expense', [
      'voucher_handoff_status',
      'finance_voucher_proposal_id',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectExpenseResetRejectedProposalResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const existing = await fetchExpenseRowById(ctx.trx, ctx.orgId, project.id, input.expenseId, true);
    if (!existing) {
      throw new DomainError('PROJECT_EXPENSE_NOT_FOUND', 404, 'Không tìm thấy khoản chi phí này');
    }
    const linkedWorkOrder = await ctx.trx
      .selectFrom('ludy_projects.project_work_order')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('expense_id', '=', existing.id)
      .executeTakeFirst();
    if (linkedWorkOrder) {
      throw new DomainError(
        'PROJECT_EXPENSE_LINKED_WORK_ORDER',
        409,
        'Khoản chi phí này gắn với lệnh giao việc đã nghiệm thu nên không thể đặt lại đề xuất chi phí thông thường',
      );
    }
    const linkedAdvanceSettlement = await ctx.trx
      .selectFrom('ludy_projects.project_cash_advance_settlement')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('expense_id', '=', existing.id)
      .executeTakeFirst();
    if (linkedAdvanceSettlement) {
      throw new DomainError(
        'PROJECT_EXPENSE_LINKED_ADVANCE_SETTLEMENT',
        409,
        'Khoản chi phí này gắn với quyết toán tạm ứng TK 141 nên không thể đặt lại đề xuất phiếu chi thông thường',
      );
    }
    if (existing.voucher_handoff_status === 'none' || existing.finance_voucher_proposal_id === null) {
      throw new DomainError(
        'PROJECT_EXPENSE_NO_PROPOSAL',
        409,
        'Khoản chi phí này chưa có đề xuất Tài chính nào để đặt lại',
      );
    }
    if (existing.voucher_handoff_status === 'posted') {
      throw new DomainError(
        'PROJECT_EXPENSE_PROPOSAL_NOT_RESETTABLE',
        409,
        'Khoản chi phí đã hạch toán sang Tài chính nên không thể đặt lại đề xuất',
      );
    }

    const storedProposalId = existing.finance_voucher_proposal_id;
    const latestByRoot = await loadLatestProposalsByRootId(ctx.trx, ctx.orgId, [storedProposalId]);
    const latest = latestByRoot.get(canonicalUuid(storedProposalId));
    const voidedIds =
      latest?.status === 'executed' ? await loadVoidedProposalIds(ctx, [latest.id]) : new Set<string>();
    const isVoided = latest !== undefined && voidedIds.has(canonicalUuid(latest.id));

    if (latest === undefined || !isProposalResettable(latest.status, isVoided)) {
      throw new DomainError(
        'PROJECT_EXPENSE_PROPOSAL_NOT_RESETTABLE',
        409,
        'Chỉ có thể đặt lại khi đề xuất Tài chính đã bị từ chối, hủy, lỗi hoặc chứng từ đã bị hủy bỏ (đề xuất hết hạn có thể gửi lại trực tiếp từ Hộp thư duyệt)',
      );
    }

    const previousProposalId = latest.id;
    const previousProposalStatus = isVoided ? 'voided' : latest.status;

    const cleared = await ctx.trx
      .updateTable('ludy_projects.project_expense')
      .set({
        voucher_handoff_status: 'none',
        finance_voucher_proposal_id: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .where('finance_voucher_proposal_id', '=', storedProposalId)
      .returning('id')
      .executeTakeFirst();

    if (!cleared) {
      throw new DomainError(
        'PROJECT_EXPENSE_PROPOSAL_NOT_RESETTABLE',
        409,
        'Trạng thái đề xuất chi phí đã thay đổi, vui lòng thử lại',
      );
    }

    const updatedRow = await fetchExpenseRowById(ctx.trx, ctx.orgId, project.id, existing.id, false);
    const profiles = updatedRow?.created_by
      ? await memberProfilesMap(ctx.trx, [updatedRow.created_by])
      : new Map();
    const expense = hydrateExpenses([updatedRow!], profiles, true)[0]!;
    const marginSummary = await loadProjectMarginSummary(ctx.trx, ctx.orgId, project);

    ctx.audit({
      projectId: project.id,
      expenseId: expense.id,
      storedProposalId,
      previousProposalId,
      previousProposalStatus,
    });
    await ctx.emit('projects.expense.finance_proposal_reset', {
      projectId: project.id,
      expenseId: expense.id,
      previousProposalId,
      previousProposalStatus,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.expense.finance_proposal_reset',
      'Đặt lại liên kết đề xuất Tài chính cho khoản chi phí dự án',
    );

    return {
      expense,
      previousProposalId,
      previousProposalStatus,
      marginSummary,
    };
  },
});

export const projectExpensePassthroughHandoff = defineQuery({
  name: 'projects.expense.passthrough_handoff',
  input: zProjectExpensePassthroughHandoffInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectExpensePassthroughHandoffResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const requestedIds =
      input.expenseIds !== undefined ? [...new Set(input.expenseIds.map(canonicalUuid))].sort() : null;
    const idFilter = requestedIds !== null ? sql`AND pe.id = ANY(${requestedIds}::uuid[])` : sql``;

    const { rows: rawRows } = await sql<RawExpenseRow>`
      SELECT
        pe.id,
        pe.project_id,
        pe.category,
        pe.title,
        pe.vendor_name,
        pe.incurred_on::text AS incurred_on,
        pe.amount::text AS amount,
        pe.currency,
        pe.billable,
        pe.billed_at,
        pe.invoice_ref,
        pe.voucher_handoff_status,
        pe.finance_voucher_proposal_id,
        pe.finance_invoice_draft_id,
        pe.note,
        pe.created_by,
        pe.created_at,
        pe.updated_at
      FROM ludy_projects.project_expense pe
      WHERE pe.org_id = ${ctx.orgId}::uuid
        AND pe.project_id = ${project.id}::uuid
        AND pe.billable IS TRUE
        AND pe.billed_at IS NULL
        AND pe.finance_invoice_draft_id IS NULL
        ${idFilter}
      ORDER BY pe.incurred_on ASC, pe.id ASC
      LIMIT ${PROJECT_EXPENSE_PASSTHROUGH_BATCH_MAX + 1}`.execute(ctx.trx);

    const truncated = rawRows.length > PROJECT_EXPENSE_PASSTHROUGH_BATCH_MAX;
    const rows = truncated ? rawRows.slice(0, PROJECT_EXPENSE_PASSTHROUGH_BATCH_MAX) : rawRows;

    const financeEnabled = await isFinanceActive(ctx);
    let totalDec = money('0');
    const lines: ProjectExpensePassthroughLine[] = [];
    const expenseIds: string[] = [];

    for (const row of rows) {
      const formattedAmount = formatCostDecimalOutput(row.amount) ?? '0.0000';
      const currency = row.currency as ProjectBudgetCurrency;
      const incurredOn = toDateString(row.incurred_on);
      totalDec = totalDec.plus(money(formattedAmount));
      expenseIds.push(row.id);
      lines.push({
        expenseId: row.id,
        category: row.category as ProjectExpenseCategory,
        title: row.title,
        vendorName: row.vendor_name,
        incurredOn,
        amount: formattedAmount,
        currency,
        suggestedDescription: buildPassthroughLineDescription({
          title: row.title,
          vendorName: row.vendor_name,
          incurredOn,
          projectName: project.name,
          currency,
          originalAmount: formattedAmount,
          exchangeRate: null,
        }),
      });
    }

    const totalAmount = totalDec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);
    const requiresExchangeRate = financeEnabled && project.budget_currency !== 'VND';

    return {
      projectId: project.id,
      projectName: project.name,
      clientPartyId: project.client_party_id,
      projectCurrency: project.budget_currency,
      financeEnabled,
      requiresExchangeRate,
      expenseCount: lines.length,
      expenseIds,
      totalAmount,
      lines,
      suggestedRef: buildSuggestedPassthroughRef(project.id, new Date()),
      truncated,
    };
  },
});

export const projectExpenseCreatePassthroughInvoiceDraft = defineCommand({
  name: 'projects.expense.create_passthrough_invoice_draft',
  input: zProjectExpenseCreatePassthroughInvoiceDraftInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  // Intentionally omits `writes`: when Finance is enabled, calls nested `ctx.run('finance.einvoice_draft.save', ...)`,
  // which declares no `writes` of its own. Per packages/kernel-runtime/src/runtime.ts (#1710), a nested
  // command without `writes` counts its Finance table writes against its caller's
  // declared write set, and Projects must not declare Finance manifest tables.
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectExpenseCreatePassthroughInvoiceDraftResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const uniqueIds = [...new Set(input.expenseIds.map(canonicalUuid))].sort();

    // Lock selected expense rows in deterministic `id` order to prevent AB-BA deadlocks under concurrency.
    const { rows: lockedRows } = await sql<RawExpenseRow>`
      SELECT
        pe.id,
        pe.project_id,
        pe.category,
        pe.title,
        pe.vendor_name,
        pe.incurred_on::text AS incurred_on,
        pe.amount::text AS amount,
        pe.currency,
        pe.billable,
        pe.billed_at,
        pe.invoice_ref,
        pe.voucher_handoff_status,
        pe.finance_voucher_proposal_id,
        pe.finance_invoice_draft_id,
        pe.note,
        pe.created_by,
        pe.created_at,
        pe.updated_at
      FROM ludy_projects.project_expense pe
      WHERE pe.org_id = ${ctx.orgId}::uuid
        AND pe.project_id = ${project.id}::uuid
        AND pe.id = ANY(${uniqueIds}::uuid[])
      ORDER BY pe.id ASC
      FOR UPDATE OF pe`.execute(ctx.trx);

    if (lockedRows.length !== uniqueIds.length) {
      throw new DomainError(
        'PROJECT_EXPENSE_NOT_FOUND',
        404,
        'Một hoặc nhiều khoản chi phí không tồn tại trong dự án này',
      );
    }

    const firstCurrency = lockedRows[0]!.currency as ProjectBudgetCurrency;
    for (const row of lockedRows) {
      if (!row.billable) {
        throw new DomainError(
          'PROJECT_EXPENSE_NOT_BILLABLE',
          422,
          'Chỉ có thể lập hóa đơn thu hộ cho các khoản chi phí tính cho khách (billable)',
        );
      }
      if (row.billed_at !== null || row.finance_invoice_draft_id !== null) {
        throw new DomainError(
          'PROJECT_EXPENSE_ALREADY_BILLED',
          409,
          'Một hoặc nhiều khoản chi phí đã được gắn hóa đơn thu hộ trước đó',
        );
      }
      if (row.currency !== firstCurrency) {
        throw new DomainError(
          'PROJECT_EXPENSE_CURRENCY_MISMATCH',
          422,
          'Các khoản chi phí trong cùng một hóa đơn thu hộ phải có cùng loại tiền tệ',
        );
      }
    }

    const resolvedClientPartyId =
      input.clientPartyId !== undefined ? input.clientPartyId : project.client_party_id;
    if (resolvedClientPartyId) {
      await assertClientPartyExists(ctx.trx, ctx.orgId, resolvedClientPartyId);
    }

    const orderedRows = [...lockedRows].sort((a, b) => {
      const dateCmp = toDateString(a.incurred_on).localeCompare(toDateString(b.incurred_on));
      return dateCmp !== 0 ? dateCmp : a.id.localeCompare(b.id);
    });

    let totalNativeDec = money('0');
    for (const row of orderedRows) {
      totalNativeDec = totalNativeDec.plus(money(formatCostDecimalOutput(row.amount) ?? row.amount));
    }
    const totalNativeStr = totalNativeDec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4);

    const requestedInvoiceRef =
      input.invoiceRef !== undefined && input.invoiceRef !== null && input.invoiceRef.trim().length > 0
        ? input.invoiceRef.trim().slice(0, PROJECT_EXPENSE_INVOICE_REF_MAX)
        : null;

    const financeEnabled = await isFinanceActive(ctx);
    let mode: 'finance_draft' | 'manual_ref';
    let financeInvoiceDraftId: string | null = null;
    let financeDraftState: string | null = null;
    let financeDraftTotal: string | null = null;
    let appliedExchangeRate: string | null = null;
    let invoiceRef: string;

    if (financeEnabled) {
      const party = resolvedClientPartyId
        ? await ctx.trx
            .selectFrom('ludy_kernel.party')
            .select(['id', 'kind', 'name', 'tax_code', 'address', 'email'])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', resolvedClientPartyId)
            .executeTakeFirst()
        : undefined;

      const buyerKind: 'business' | 'individual' =
        party?.kind === 'person' ? 'individual' : 'business';
      const buyer = {
        kind: buyerKind,
        partyId: party?.id ?? null,
        taxCode: party?.tax_code?.trim() ? sliceUtf16Safe(party.tax_code.trim(), 20) : null,
        name: party?.name?.trim() ? sliceUtf16Safe(party.name.trim(), 400) : null,
        address: party?.address?.trim() ? sliceUtf16Safe(party.address.trim(), 500) : null,
        email: party?.email?.trim() ? sliceUtf16Safe(party.email.trim(), 254) : null,
        identity: null,
      };

      const draftDate = input.invoiceDate ?? vietnamToday(ctx.now);
      const resolvedVatRate = input.vatRate ?? defaultSalesVatRate(draftDate);
      if (resolvedVatRate === '8%' && !reducedRateApplies(draftDate)) {
        const tenant = await ctx.trx
          .selectFrom('ludy_kernel.tenant')
          .select('localization_pack')
          .where('org_id', '=', ctx.orgId)
          .executeTakeFirst();
        if (tenant?.localization_pack !== 'global') {
          throw new DomainError(
            'PROJECT_EXPENSE_VAT_OUTSIDE_REDUCED_PERIOD',
            422,
            `Thuế suất GTGT 8% không còn hiệu lực vào ngày ${draftDate}. Vui lòng chọn thuế suất phù hợp (ví dụ 10%).`,
          );
        }
      }

      const draftLines = orderedRows.map((row) => {
        const origAmount = formatCostDecimalOutput(row.amount) ?? row.amount;
        const { unitPriceVnd, appliedRate } = convertExpenseToInvoiceUnitPriceVnd(
          origAmount,
          firstCurrency,
          input.exchangeRate,
        );
        appliedExchangeRate = appliedRate;
        return {
          description: buildPassthroughLineDescription({
            title: row.title,
            vendorName: row.vendor_name,
            incurredOn: toDateString(row.incurred_on),
            projectName: project.name,
            currency: firstCurrency,
            originalAmount: origAmount,
            exchangeRate: appliedRate,
          }),
          unit: 'Khoản',
          quantity: '1',
          unitPrice: unitPriceVnd,
          vatRate: resolvedVatRate,
        };
      });

      const savedDraft = await ctx.run<{
        id: string;
        legalEntityId: string;
        state: string;
        total: string;
      }>('finance.einvoice_draft.save', {
        draftId: null,
        legalEntityId: input.legalEntityId ?? null,
        date: draftDate,
        saleDate: null,
        lateReason: null,
        seriesId: null,
        buyer,
        lines: draftLines,
      });

      const draftTotalDec = money(savedDraft.total);
      if (draftTotalDec.lessThanOrEqualTo(0)) {
        throw new DomainError(
          'PROJECT_EXPENSE_INVALID_VND_AMOUNT',
          422,
          'Tổng tiền hóa đơn nháp phải lớn hơn 0 đồng',
        );
      }

      mode = 'finance_draft';
      financeInvoiceDraftId = savedDraft.id;
      financeDraftState = savedDraft.state;
      financeDraftTotal = savedDraft.total;
      invoiceRef =
        requestedInvoiceRef ?? `DRAFT-${savedDraft.id.slice(0, 8).toUpperCase()}`;
    } else {
      mode = 'manual_ref';
      invoiceRef = requestedInvoiceRef ?? buildSuggestedPassthroughRef(project.id, ctx.now);
    }

    const updatedIds = await ctx.trx
      .updateTable('ludy_projects.project_expense')
      .set({
        billed_at: ctx.now,
        invoice_ref: invoiceRef,
        finance_invoice_draft_id: financeInvoiceDraftId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', 'in', uniqueIds)
      .where('billed_at', 'is', null)
      .returning('id')
      .execute();

    if (updatedIds.length !== uniqueIds.length) {
      throw new DomainError(
        'PROJECT_EXPENSE_ALREADY_BILLED',
        409,
        'Một hoặc nhiều khoản chi phí đã được gắn hóa đơn thu hộ trước đó',
      );
    }

    const { rows: refreshedRows } = await sql<RawExpenseRow>`
      SELECT
        pe.id,
        pe.project_id,
        pe.budget_line_id,
        pe.category,
        pe.title,
        pe.vendor_name,
        pe.incurred_on::text AS incurred_on,
        pe.amount::text AS amount,
        pe.currency,
        pe.billable,
        pe.billed_at,
        pe.invoice_ref,
        pe.voucher_handoff_status,
        pe.finance_voucher_proposal_id,
        pe.finance_invoice_draft_id,
        pe.note,
        pe.created_by,
        pe.created_at,
        pe.updated_at
      FROM ludy_projects.project_expense pe
      WHERE pe.org_id = ${ctx.orgId}::uuid
        AND pe.project_id = ${project.id}::uuid
        AND pe.id = ANY(${uniqueIds}::uuid[])
      ORDER BY pe.incurred_on ASC, pe.id ASC`.execute(ctx.trx);

    const creatorIds = refreshedRows
      .map((r) => r.created_by)
      .filter((id): id is string => id !== null);
    const profiles = await memberProfilesMap(ctx.trx, creatorIds);
    const expenses = hydrateExpenses(refreshedRows, profiles, true);
    const marginSummary = await loadProjectMarginSummary(ctx.trx, ctx.orgId, project);
    const billedAtIso = ctx.now.toISOString();

    ctx.audit({
      projectId: project.id,
      mode,
      financeEnabled,
      expenseCount: expenses.length,
      currency: firstCurrency,
      totalAmount: totalNativeStr,
      ...(financeInvoiceDraftId ? { financeInvoiceDraftId } : {}),
      ...(appliedExchangeRate !== null ? { appliedExchangeRate } : {}),
      invoiceRef: auditValue(PROJECT_EXPENSE, 'invoice_ref', invoiceRef),
    });
    await ctx.emit('projects.expense.passthrough_billed', {
      projectId: project.id,
      mode,
      expenseCount: expenses.length,
      financeInvoiceDraftId,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.expense.passthrough_billed',
      mode === 'finance_draft'
        ? 'Tạo bản nháp hóa đơn thu hộ cho chi phí dự án'
        : 'Đánh dấu đã lập hóa đơn thu hộ cho chi phí dự án',
    );

    return {
      projectId: project.id,
      mode,
      financeEnabled,
      financeInvoiceDraftId,
      financeDraftState,
      financeDraftTotal,
      invoiceRef,
      billedAt: billedAtIso,
      expenseCount: expenses.length,
      expenseIds: expenses.map((e) => e.id),
      currency: firstCurrency,
      totalAmount: totalNativeStr,
      appliedExchangeRate,
      expenses,
      marginSummary,
    };
  },
});

export const projectExpenseUnmarkBilled = defineCommand({
  name: 'projects.expense.unmark_billed',
  input: zProjectExpenseUnmarkBilledInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_expense', [
      'billed_at',
      'invoice_ref',
      'finance_invoice_draft_id',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectExpenseUnmarkBilledResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    const uniqueIds = [...new Set(input.expenseIds.map(canonicalUuid))].sort();

    // Lock selected rows in deterministic `id` order to prevent AB-BA deadlocks under concurrency.
    const { rows: lockedRows } = await sql<RawExpenseRow>`
      SELECT
        pe.id,
        pe.project_id,
        pe.category,
        pe.title,
        pe.vendor_name,
        pe.incurred_on::text AS incurred_on,
        pe.amount::text AS amount,
        pe.currency,
        pe.billable,
        pe.billed_at,
        pe.invoice_ref,
        pe.voucher_handoff_status,
        pe.finance_voucher_proposal_id,
        pe.finance_invoice_draft_id,
        pe.note,
        pe.created_by,
        pe.created_at,
        pe.updated_at
      FROM ludy_projects.project_expense pe
      WHERE pe.org_id = ${ctx.orgId}::uuid
        AND pe.project_id = ${project.id}::uuid
        AND pe.id = ANY(${uniqueIds}::uuid[])
      ORDER BY pe.id ASC
      FOR UPDATE`.execute(ctx.trx);

    if (lockedRows.length !== uniqueIds.length) {
      throw new DomainError(
        'PROJECT_EXPENSE_NOT_FOUND',
        404,
        'Không tìm thấy một hoặc nhiều khoản chi phí trong dự án này',
      );
    }

    const linkedDraftIds = [
      ...new Set(
        lockedRows
          .map((row) => row.finance_invoice_draft_id)
          .filter((id): id is string => typeof id === 'string'),
      ),
    ];

    if (linkedDraftIds.length > 0) {
      const financeEnabled = await isFinanceActive(ctx);
      if (!financeEnabled) {
        throw new DomainError(
          'PROJECT_EXPENSE_INVOICE_UNVERIFIED',
          409,
          'Ứng dụng Tài chính đang tắt nên không thể xác minh trạng thái hóa đơn điện tử trước khi gỡ đánh dấu',
        );
      }

      // Finance's `einvoice_draft` table enforces RESTRICTIVE `le_scope` RLS, which turns out-of-scope
      // drafts into 404 in `finance.einvoice_draft.get`. Require wildcard `le_scope` (`*`) before
      // treating 404 as deleted so a restricted project manager can never unmark an out-of-scope invoice.
      const seesEveryEntity = await callerSeesEveryEntity(ctx.trx);
      if (!seesEveryEntity) {
        throw new DomainError(
          'PROJECT_EXPENSE_INVOICE_UNVERIFIED',
          409,
          'Chỉ người dùng có quyền xem toàn bộ pháp nhân mới có thể xác minh hóa đơn điện tử đã xóa trước khi gỡ đánh dấu',
        );
      }

      for (const draftId of linkedDraftIds) {
        try {
          const lookup = await ctx.query<FinanceDraftLookupResult>('finance.einvoice_draft.get', {
            draftId,
          });
          if (lookup.status !== 'ok') {
            throw new DomainError(
              'PROJECT_EXPENSE_INVOICE_UNVERIFIED',
              409,
              'Không thể xác minh trạng thái bản nháp hóa đơn điện tử trước khi gỡ đánh dấu',
            );
          }
          if (lookup.value.state === 'draft') {
            throw new DomainError(
              'PROJECT_EXPENSE_INVOICE_DRAFT_ACTIVE',
              409,
              'Bản nháp hóa đơn điện tử liên kết vẫn đang tồn tại trong Tài chính; hãy xóa bản nháp đó trong Tài chính trước khi gỡ đánh dấu',
            );
          }
          throw new DomainError(
            'PROJECT_EXPENSE_INVOICE_ISSUED',
            409,
            'Không thể gỡ đánh dấu hóa đơn cho chi phí thuộc hóa đơn điện tử đã phát hành hoặc đang xử lý',
          );
        } catch (err) {
          if (err instanceof DomainError && err.status === 404) {
            // Verified with wildcard `le_scope`: draft is confirmed deleted in Finance.
            continue;
          }
          if (err instanceof DomainError && err.status === 403) {
            throw new DomainError(
              'PROJECT_EXPENSE_INVOICE_UNVERIFIED',
              409,
              'Bạn không có quyền xem hóa đơn điện tử liên kết để xác minh trạng thái trước khi gỡ đánh dấu',
            );
          }
          throw err;
        }
      }
    }

    const billedIds = lockedRows
      .filter(
        (row) =>
          row.billed_at !== null ||
          row.invoice_ref !== null ||
          row.finance_invoice_draft_id !== null,
      )
      .map((row) => row.id);

    if (billedIds.length > 0) {
      await ctx.trx
        .updateTable('ludy_projects.project_expense')
        .set({
          billed_at: null,
          invoice_ref: null,
          finance_invoice_draft_id: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', 'in', billedIds)
        .execute();

      ctx.audit({
        projectId: project.id,
        unmarkedCount: billedIds.length,
        expenseIds: billedIds,
        unlinkedDraftIds: linkedDraftIds,
      });
      await ctx.emit('projects.expense.unmarked_billed', {
        projectId: project.id,
        unmarkedCount: billedIds.length,
        expenseIds: billedIds,
      });
      await ctx.activity(
        'projects.project',
        project.id,
        'projects.expense.unmarked_billed',
        'Gỡ đánh dấu hóa đơn thu hộ cho chi phí dự án',
      );
    }

    const { rows: updatedRows } = await sql<RawExpenseRow>`
      SELECT
        pe.id,
        pe.project_id,
        pe.budget_line_id,
        pe.category,
        pe.title,
        pe.vendor_name,
        pe.incurred_on::text AS incurred_on,
        pe.amount::text AS amount,
        pe.currency,
        pe.billable,
        pe.billed_at,
        pe.invoice_ref,
        pe.voucher_handoff_status,
        pe.finance_voucher_proposal_id,
        pe.finance_invoice_draft_id,
        pe.note,
        pe.created_by,
        pe.created_at,
        pe.updated_at
      FROM ludy_projects.project_expense pe
      WHERE pe.org_id = ${ctx.orgId}::uuid
        AND pe.project_id = ${project.id}::uuid
        AND pe.id = ANY(${uniqueIds}::uuid[])
      ORDER BY pe.incurred_on ASC, pe.id ASC`.execute(ctx.trx);

    const creatorIds = updatedRows
      .map((r) => r.created_by)
      .filter((id): id is string => typeof id === 'string');
    const profiles = await memberProfilesMap(ctx.trx, creatorIds);
    const expenses = hydrateExpenses(updatedRows, profiles, true);
    const marginSummary = await loadProjectMarginSummary(ctx.trx, ctx.orgId, project);

    return {
      projectId: project.id,
      unmarkedCount: billedIds.length,
      expenseIds: billedIds,
      expenses,
      marginSummary,
    };
  },
});

export const projectExpenseLiveFinanceStatus = defineQuery({
  name: 'projects.expense.live_finance_status',
  input: zProjectExpenseLiveFinanceStatusInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectExpenseLiveFinanceStatusResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadExpenseProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const requestedIds =
      input.expenseIds !== undefined ? [...new Set(input.expenseIds.map(canonicalUuid))].sort() : null;
    const idFilter = requestedIds !== null ? sql`AND pe.id = ANY(${requestedIds}::uuid[])` : sql``;

    const { rows: expenses } = await sql<{
      id: string;
      voucher_handoff_status: string;
      finance_voucher_proposal_id: string | null;
      finance_invoice_draft_id: string | null;
      invoice_ref: string | null;
      billed_at: Date | string | null;
    }>`
      SELECT
        pe.id,
        pe.voucher_handoff_status,
        pe.finance_voucher_proposal_id,
        pe.finance_invoice_draft_id,
        pe.invoice_ref,
        pe.billed_at
      FROM ludy_projects.project_expense pe
      WHERE pe.org_id = ${ctx.orgId}::uuid
        AND pe.project_id = ${project.id}::uuid
        ${idFilter}
      ORDER BY pe.incurred_on DESC, pe.id DESC
      LIMIT ${PROJECT_EXPENSE_LIVE_STATUS_MAX}`.execute(ctx.trx);

    const financeEnabled = await isFinanceActive(ctx);

    const proposalIds = [
      ...new Set(
        expenses
          .map((e) => e.finance_voucher_proposal_id)
          .filter((id): id is string => typeof id === 'string'),
      ),
    ];
    const proposalByRootId = await loadLatestProposalsByRootId(ctx.trx, ctx.orgId, proposalIds);
    const executedProposalIds = [...proposalByRootId.values()]
      .filter((p) => p.status === 'executed')
      .map((p) => p.id);
    const voidedProposalIds = financeEnabled
      ? await loadVoidedProposalIds(ctx, executedProposalIds)
      : new Set<string>();

    const draftById = new Map<
      string,
      { state: string; total: string | null; invoiceNumber: string | null }
    >();
    if (financeEnabled) {
      const draftIds = [
        ...new Set(
          expenses
            .map((e) => e.finance_invoice_draft_id)
            .filter((id): id is string => typeof id === 'string')
            .map(canonicalUuid),
        ),
      ];
      if (draftIds.length > 0) {
        const seesEveryEntity = await callerSeesEveryEntity(ctx.trx);
        for (const draftId of draftIds) {
          try {
            const lookup = await ctx.query<FinanceDraftLookupResult>('finance.einvoice_draft.get', {
              draftId,
            });
            if (lookup.status === 'ok') {
              draftById.set(draftId, {
                state: lookup.value.state,
                total: lookup.value.total,
                invoiceNumber: lookup.value.issuedNumber ?? null,
              });
            }
          } catch (err) {
            if (err instanceof DomainError && err.status === 404) {
              draftById.set(draftId, {
                state: seesEveryEntity ? 'deleted' : 'unverified',
                total: null,
                invoiceNumber: null,
              });
            } else if (err instanceof DomainError && err.status === 403) {
              draftById.set(draftId, {
                state: 'unverified',
                total: null,
                invoiceNumber: null,
              });
            } else {
              throw err;
            }
          }
        }
      }
    }

    const items: ProjectExpenseLiveFinanceStatusItem[] = expenses.map((e) => {
      const storedStatus = e.voucher_handoff_status as ProjectExpenseVoucherHandoffStatus;
      const proposal = e.finance_voucher_proposal_id
        ? proposalByRootId.get(canonicalUuid(e.finance_voucher_proposal_id))
        : undefined;
      const draft = e.finance_invoice_draft_id
        ? draftById.get(canonicalUuid(e.finance_invoice_draft_id))
        : undefined;
      const voucherVoided =
        proposal !== undefined &&
        proposal.status === 'executed' &&
        voidedProposalIds.has(canonicalUuid(proposal.id));

      let effectiveVoucherStatus: ProjectExpenseLiveFinanceStatusItem['effectiveVoucherStatus'] = 'none';
      if (e.finance_voucher_proposal_id === null && storedStatus === 'none') {
        effectiveVoucherStatus = 'none';
      } else if (proposal) {
        switch (proposal.status) {
          case 'executed':
            effectiveVoucherStatus = 'posted';
            break;
          case 'pending':
            effectiveVoucherStatus = 'pending';
            break;
          case 'approved':
            effectiveVoucherStatus = 'approved';
            break;
          case 'rejected':
            effectiveVoucherStatus = 'rejected';
            break;
          case 'expired':
            effectiveVoucherStatus = 'expired';
            break;
          case 'failed':
            effectiveVoucherStatus = 'failed';
            break;
          default:
            effectiveVoucherStatus = 'unknown';
            break;
        }
      } else if (storedStatus === 'posted') {
        effectiveVoucherStatus = 'posted';
      } else {
        effectiveVoucherStatus = 'unknown';
      }

      const canResetProposal =
        storedStatus !== 'posted' &&
        e.finance_voucher_proposal_id !== null &&
        proposal !== undefined &&
        isProposalResettable(proposal.status, voucherVoided);

      return {
        expenseId: e.id,
        voucherHandoffStatus: storedStatus,
        effectiveVoucherStatus,
        financeVoucherProposalId: proposal?.id ?? e.finance_voucher_proposal_id,
        proposalStatus: proposal?.status ?? null,
        proposalCommand: proposal?.command ?? null,
        proposalDecidedAt: proposal?.decidedAt ?? null,
        proposalDecisionNote: proposal?.decisionNote ?? null,
        voucherId: proposal?.voucherId ?? null,
        voucherCode: proposal?.voucherCode ?? null,
        journalEntryId: proposal?.journalEntryId ?? null,
        voucherVoided,
        canResetProposal,
        financeInvoiceDraftId: e.finance_invoice_draft_id,
        invoiceRef: e.invoice_ref,
        billedAt: e.billed_at === null ? null : toIso(e.billed_at),
        financeDraftState: draft?.state ?? null,
        financeDraftTotal: draft?.total ?? null,
        financeDraftInvoiceNumber: draft?.invoiceNumber ?? null,
      };
    });

    return {
      projectId: project.id,
      financeEnabled,
      items,
    };
  },
});

export const projectExpenseFinanceHandoffCommands = [
  projectExpenseProposeFinanceVoucher,
  projectExpenseResetRejectedProposal,
  projectExpenseCreatePassthroughInvoiceDraft,
  projectExpenseUnmarkBilled,
] as const;

export const projectExpenseFinanceHandoffQueries = [
  projectExpensePassthroughHandoff,
  projectExpenseLiveFinanceStatus,
] as const;
