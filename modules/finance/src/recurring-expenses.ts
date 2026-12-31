// SPDX-License-Identifier: AGPL-3.0-only
// Recurring fixed-expense voucher templates and idempotent monthly draft generator (Wave 65b; Refs #7892,
// plan docs/plan/expense-budgets-and-recurring-vouchers.md):
// - finance.recurring_expense_templates.list (read-only query, all roles): lists an entity's recurring templates plus
//   their generation status for the requested YYYY-MM month.
// - finance.recurring_expense_template.set (R1 internal command, owner/admin, user actors only): creates or updates a
//   template under a per-entity advisory lock. Audits structural fields only (NEVER label, #5333) and returns { id, legalEntityId }.
// - finance.recurring_expense_template.remove (R1 internal command, owner/admin, user actors only): deletes a template
//   (existing generation history stays intact with template_id set to NULL via ON DELETE SET NULL). Audits structural fields only.
// - finance.recurring_expense.generate_drafts (R1 internal command, owner/admin/member, user actors only): creates unposted
//   finance.voucher.record proposals via kernel.proposal.request (which runs buildVoucherProposal) per
//   (org_id, template_id, period_ym), blocking duplicates while pending/approved/executed and allowing regeneration
//   after rejected/failed/expired proposals. NEVER posts journal_entry or cash_voucher directly; human approval is always required.
import { sql } from 'kysely';
import { z } from 'zod';
import { booksOn, regimeOf } from './books.ts';
import type { ExpenseBudgetCategory, MemberRole, RecurringExpenseVoucherType } from '@ludy/db';
import {
  RECURRING_EXPENSE_TEMPLATES_MAX,
  VOUCHER_COMMAND,
  zExpenseBudgetMonth,
  zFinanceRecurringExpenseGenerateDraftsInput,
  zFinanceRecurringExpenseGenerateDraftsResult,
  zFinanceRecurringExpenseTemplateRemoveInput,
  zFinanceRecurringExpenseTemplateRemoved,
  zFinanceRecurringExpenseTemplateSaved,
  zFinanceRecurringExpenseTemplateSetInput,
  zFinanceRecurringExpenseTemplatesList,
  zFinanceRecurringExpenseTemplatesListInput,
  zId,
  type FinanceRecurringExpenseGenerateDraftsInput,
  type FinanceRecurringExpenseGenerateDraftsResult,
  type FinanceRecurringExpenseTemplateRemoveInput,
  type FinanceRecurringExpenseTemplateRemoved,
  type FinanceRecurringExpenseTemplateSaved,
  type FinanceRecurringExpenseTemplateSetInput,
  type FinanceRecurringExpenseTemplatesList,
  type FinanceRecurringExpenseTemplatesListInput,
  type CostObjectKind,
  type RecurringExpenseFailedItem,
  type RecurringExpenseGeneratedItem,
  type RecurringExpenseSkippedItem,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { assertUsableAccounts } from './accounts.ts';
import { orgBookCurrency } from './book-currency.ts';
import { VOUCHER_LABELS, voucherProblems, type VoucherProblem } from './domain/cash-voucher.ts';
import { expenseVarianceClosingAccount, monthBounds } from './domain/expense-variance.ts';
import {
  RECURRING_EXPENSE_BLOCKING_PROPOSAL_STATUSES,
  buildRecurringVoucherDescription,
  clampDayToMonth,
  evaluateRecurringExpenseVariance,
  mapProposalStatusToGenerationStatus,
  type RecurringExpensePostedLine,
} from './domain/recurring-expenses.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const REQUESTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

const usersOnly = () => new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thao tác được với mẫu chi phí định kỳ');
const templateNotFound = () => new DomainError('NOT_FOUND', 404, 'Không tìm thấy mẫu chi phí định kỳ trong pháp nhân này');
const templateLimit = () =>
  new DomainError(
    'RECURRING_EXPENSE_TEMPLATE_LIMIT',
    422,
    `Mỗi pháp nhân chỉ lưu được tối đa ${RECURRING_EXPENSE_TEMPLATES_MAX} mẫu chi phí định kỳ; hãy xóa bớt một mẫu trước khi thêm mới`,
  );

const PROBLEM_MESSAGES: Record<VoucherProblem, (type: RecurringExpenseVoucherType) => string> = {
  CASH_ACCOUNT_TYPE: (type) =>
    type === 'cash_payment'
      ? `${VOUCHER_LABELS[type]} chi qua quỹ tiền mặt: hãy chọn tài khoản 111 hoặc tài khoản con của 111`
      : `${VOUCHER_LABELS[type]} chi qua ngân hàng: hãy chọn tài khoản 112 hoặc tài khoản con của 112`,
  LINE_IS_CASH_ACCOUNT: () => 'Tài khoản chi phí không được trùng tài khoản tiền của chứng từ',
  PARTY_REQUIRED: () => 'Dòng hạch toán vào 131 hoặc 331 cần chọn đối tượng (khách hàng hoặc nhà cung cấp)',
  FX_SETTLEMENT_ACCOUNT: () => 'Dòng thanh toán hóa đơn ngoại tệ phải hạch toán vào 131 hoặc 331',
  TOTAL_TOO_LARGE: () => 'Số tiền vượt quá giới hạn cho phép',
};

const COLUMNS = [
  'id',
  'legal_entity_id',
  'label',
  'category',
  'voucher_type',
  'amount',
  'party_id',
  'expense_account',
  'cash_account',
  'day_of_month',
  'active',
  'cost_object_kind',
  'cost_object_code',
] as const;

interface TemplateRow {
  id: string;
  legal_entity_id: string;
  label: string;
  category: ExpenseBudgetCategory;
  voucher_type: RecurringExpenseVoucherType;
  amount: string;
  party_id: string | null;
  expense_account: string;
  cash_account: string;
  day_of_month: number;
  active: boolean;
  cost_object_kind: CostObjectKind | null;
  cost_object_code: string | null;
}

const canonicalMoney = (value: string): string => new Decimal(value).toFixed();

const costObjectOf = (row: Pick<TemplateRow, 'cost_object_kind' | 'cost_object_code'>) =>
  row.cost_object_kind && row.cost_object_code
    ? { kind: row.cost_object_kind, code: row.cost_object_code }
    : undefined;

// Structural audit payload only: NEVER includes `label` (PII, #5333).
const auditOf = (row: TemplateRow, prefix = ''): Record<string, unknown> => ({
  [`${prefix}category`]: row.category,
  [`${prefix}voucher_type`]: row.voucher_type,
  [`${prefix}amount`]: canonicalMoney(row.amount),
  [`${prefix}party_id`]: row.party_id,
  [`${prefix}expense_account`]: row.expense_account,
  [`${prefix}cash_account`]: row.cash_account,
  [`${prefix}day_of_month`]: row.day_of_month,
  [`${prefix}active`]: row.active,
  [`${prefix}cost_object_kind`]: row.cost_object_kind,
  [`${prefix}cost_object_code`]: row.cost_object_code,
});

const lockTemplates = (ctx: CommandContext, entity: string) =>
  sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.recurring_expense_template:${ctx.orgId}:${entity}`}, 0))`.execute(ctx.trx);

const lockGeneration = (ctx: CommandContext, entity: string, periodYm: string) =>
  sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`finance.recurring_expense_generation:${ctx.orgId}:${entity}:${periodYm}`}, 0))`.execute(ctx.trx);

async function templateById(ctx: Pick<QueryContext, 'trx' | 'orgId'>, id: string): Promise<TemplateRow | null> {
  const row = await ctx.trx
    .selectFrom('ludy_finance.recurring_expense_template')
    .select([...COLUMNS])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', id)
    .executeTakeFirst();
  return (row as unknown as TemplateRow | undefined) ?? null;
}

async function assertPartyExists(ctx: QueryContext, partyId: string): Promise<void> {
  const found = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', partyId)
    .executeTakeFirst();
  if (!found) {
    throw new DomainError('PARTY_NOT_FOUND', 422, 'Không tìm thấy đối tượng đã chọn; hãy chọn lại');
  }
}

export const financeRecurringExpenseTemplatesListQuery = defineQuery({
  name: 'finance.recurring_expense_templates.list',
  input: zFinanceRecurringExpenseTemplatesListInput,
  access: ALL,
  handler: async (ctx, input: FinanceRecurringExpenseTemplatesListInput): Promise<FinanceRecurringExpenseTemplatesList> => {
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    const { rows } = await sql<{
      id: string;
      legal_entity_id: string;
      label: string;
      category: ExpenseBudgetCategory;
      voucher_type: RecurringExpenseVoucherType;
      amount: string;
      party_id: string | null;
      party_name: string | null;
      expense_account: string;
      cash_account: string;
      day_of_month: number;
      active: boolean;
      cost_object_kind: CostObjectKind | null;
      cost_object_code: string | null;
      proposal_id: string | null;
      proposal_status: string | null;
    }>`
      SELECT
        t.id,
        t.legal_entity_id,
        t.label,
        t.category,
        t.voucher_type,
        t.amount::text AS amount,
        t.party_id,
        p.name AS party_name,
        t.expense_account,
        t.cash_account,
        t.day_of_month,
        t.active,
        t.cost_object_kind,
        t.cost_object_code,
        latest.proposal_id,
        latest.proposal_status
      FROM ludy_finance.recurring_expense_template t
      LEFT JOIN ludy_kernel.party p
        ON p.org_id = t.org_id AND p.id = t.party_id
      LEFT JOIN LATERAL (
        SELECT
          g.proposal_id,
          pr.status AS proposal_status
        FROM ludy_finance.recurring_expense_generation g
        LEFT JOIN ludy_kernel.proposal pr
          ON pr.org_id = g.org_id AND pr.id = g.proposal_id
        WHERE g.org_id = t.org_id
          AND g.template_id = t.id
          AND g.period_ym = ${input.month}
        ORDER BY g.created_at DESC, g.id DESC
        LIMIT 1
      ) latest ON true
      WHERE t.org_id = ${ctx.orgId}
        AND t.legal_entity_id = ${entity}
      ORDER BY t.active DESC, t.day_of_month ASC, t.id ASC
      LIMIT ${RECURRING_EXPENSE_TEMPLATES_MAX}`.execute(ctx.trx);

    const templates = rows.map((row) => {
      const costObject = costObjectOf(row);
      return {
        id: row.id,
        legalEntityId: row.legal_entity_id,
        label: row.label,
        category: row.category,
        voucherType: row.voucher_type,
        amount: canonicalMoney(row.amount),
        partyId: row.party_id,
        partyName: row.party_name,
        expenseAccount: row.expense_account,
        cashAccount: row.cash_account,
        dayOfMonth: Number(row.day_of_month),
        active: row.active,
        ...(costObject ? { costObject } : {}),
        generationStatus: mapProposalStatusToGenerationStatus(row.proposal_status),
        proposalId: row.proposal_id,
        voucherDate: clampDayToMonth(input.month, Number(row.day_of_month)),
      };
    });

    // Read-only posted-bill comparison scoped strictly by (org_id, legal_entity_id) in ONE bounded query.
    let postedLines: RecurringExpensePostedLine[] = [];
    const activeAccountCodes = [...new Set(templates.filter((t) => t.active).map((t) => t.expenseAccount))];
    if (activeAccountCodes.length > 0) {
      const { from: monthFrom, to: monthTo } = monthBounds(input.month);
      const regime = regimeOf(await booksOn(ctx, entity, monthTo));
      const closingAccount = expenseVarianceClosingAccount(regime);
      const { rows: ledgerRows } = await sql<{
        account_code: string;
        effective_party_id: string | null;
        net_amount: string;
      }>`
        SELECT
          l.account_code,
          COALESCE(
            l.party_id,
            (SELECT pl.party_id
             FROM ludy_finance.journal_line pl
             WHERE pl.org_id = j.org_id
               AND pl.legal_entity_id = j.legal_entity_id
               AND pl.entry_id = j.id
               AND pl.party_id IS NOT NULL
             ORDER BY pl.line_no ASC
             LIMIT 1)
          ) AS effective_party_id,
          pg_catalog.sum(l.debit - l.credit)::text AS net_amount
        FROM ludy_finance.journal_line l
        INNER JOIN ludy_finance.journal_entry j
          ON j.org_id = l.org_id AND j.id = l.entry_id
        WHERE l.org_id = ${ctx.orgId}
          AND l.legal_entity_id = ${entity}
          AND j.entry_date >= ${monthFrom}::date
          AND j.entry_date <= ${monthTo}::date
          AND l.account_code = ANY(${activeAccountCodes}::text[])
          AND NOT EXISTS (
            SELECT 1
            FROM ludy_finance.journal_line c
            WHERE c.org_id = j.org_id
              AND c.legal_entity_id = j.legal_entity_id
              AND c.entry_id = j.id
              AND ${prefixConditionSql(sql.ref('c.account_code'), closingAccount)}
          )
        GROUP BY 1, 2`.execute(ctx.trx);

      postedLines = ledgerRows.map((r) => ({
        accountCode: r.account_code,
        partyId: r.effective_party_id,
        netAmount: canonicalMoney(r.net_amount),
      }));
    }

    const varianceSummary = evaluateRecurringExpenseVariance({
      month: input.month,
      templates,
      postedLines,
    });

    return zFinanceRecurringExpenseTemplatesList.parse({
      legalEntityId: entity,
      month: input.month,
      limit: RECURRING_EXPENSE_TEMPLATES_MAX,
      templates,
      varianceSummary,
    });
  },
});

export const financeRecurringExpenseTemplateSetCommand = defineCommand({
  name: 'finance.recurring_expense_template.set',
  input: zFinanceRecurringExpenseTemplateSetInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input: FinanceRecurringExpenseTemplateSetInput): Promise<FinanceRecurringExpenseTemplateSaved> => {
    if (ctx.actor.type !== 'user') throw usersOnly();

    const canonicalAmount = canonicalMoney(input.amount);
    const partyId = input.partyId ?? null;
    const today = await databaseToday(ctx.trx);
    const existingForRegime = input.id ? await templateById(ctx, input.id) : undefined;
    const entityForRegime = existingForRegime
      ? existingForRegime.legal_entity_id
      : await resolveLegalEntity(ctx, input.legalEntityId);
    const regime = regimeOf(await booksOn(ctx, entityForRegime, today));
    const problems = voucherProblems(
      {
        type: input.voucherType,
        cashAccount: input.cashAccount,
        partyId,
        lines: [{ account: input.expenseAccount, amount: canonicalAmount }],
      },
      regime,
    );
    const firstProblem = problems[0];
    if (firstProblem) {
      throw new DomainError('VOUCHER_INVALID', 422, PROBLEM_MESSAGES[firstProblem](input.voucherType), { problems });
    }
    if (partyId !== null) {
      await assertPartyExists(ctx, partyId);
    }

    if (input.id) {
      const before = await templateById(ctx, input.id);
      if (!before || (input.legalEntityId !== undefined && input.legalEntityId !== before.legal_entity_id)) {
        throw templateNotFound();
      }
      await assertUsableAccounts(ctx, [input.cashAccount, input.expenseAccount], {
        legalEntityId: before.legal_entity_id,
        date: today,
      });
      await lockTemplates(ctx, before.legal_entity_id);
      const current = await templateById(ctx, input.id);
      if (!current) throw templateNotFound();

      const nextCostObjectKind =
        input.costObject !== undefined ? (input.costObject?.kind ?? null) : current.cost_object_kind;
      const nextCostObjectCode =
        input.costObject !== undefined ? (input.costObject?.code ?? null) : current.cost_object_code;

      const updated = (await ctx.trx
        .updateTable('ludy_finance.recurring_expense_template')
        .set({
          label: input.label,
          category: input.category,
          voucher_type: input.voucherType,
          amount: canonicalAmount,
          party_id: partyId,
          expense_account: input.expenseAccount,
          cash_account: input.cashAccount,
          day_of_month: input.dayOfMonth,
          active: input.active ?? current.active,
          cost_object_kind: nextCostObjectKind,
          cost_object_code: nextCostObjectCode,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.id)
        .returning([...COLUMNS])
        .executeTakeFirst()) as unknown as TemplateRow | undefined;

      if (!updated) throw templateNotFound();
      ctx.audit({
        template_id: updated.id,
        legal_entity_id: updated.legal_entity_id,
        created: false,
        ...auditOf(updated),
        ...auditOf(current, 'previous_'),
      });
      return zFinanceRecurringExpenseTemplateSaved.parse({ id: updated.id, legalEntityId: updated.legal_entity_id });
    }

    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    await assertUsableAccounts(ctx, [input.cashAccount, input.expenseAccount], {
      legalEntityId: entity,
      date: today,
    });
    await lockTemplates(ctx, entity);

    const held = await ctx.trx
      .selectFrom('ludy_finance.recurring_expense_template')
      .select(sql<string>`count(*)`.as('n'))
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity)
      .executeTakeFirst();

    if (Number(held?.n ?? 0) >= RECURRING_EXPENSE_TEMPLATES_MAX) {
      throw templateLimit();
    }

    const inserted = (await ctx.trx
      .insertInto('ludy_finance.recurring_expense_template')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: entity,
        label: input.label,
        category: input.category,
        voucher_type: input.voucherType,
        amount: canonicalAmount,
        party_id: partyId,
        expense_account: input.expenseAccount,
        cash_account: input.cashAccount,
        day_of_month: input.dayOfMonth,
        active: input.active ?? true,
        cost_object_kind: input.costObject?.kind ?? null,
        cost_object_code: input.costObject?.code ?? null,
        created_by: ctx.actor.userId,
      })
      .returning([...COLUMNS])
      .executeTakeFirstOrThrow()) as unknown as TemplateRow;

    ctx.audit({
      template_id: inserted.id,
      legal_entity_id: inserted.legal_entity_id,
      created: true,
      ...auditOf(inserted),
    });

    return zFinanceRecurringExpenseTemplateSaved.parse({ id: inserted.id, legalEntityId: inserted.legal_entity_id });
  },
});

export const financeRecurringExpenseTemplateRemoveCommand = defineCommand({
  name: 'finance.recurring_expense_template.remove',
  input: zFinanceRecurringExpenseTemplateRemoveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input: FinanceRecurringExpenseTemplateRemoveInput): Promise<FinanceRecurringExpenseTemplateRemoved> => {
    if (ctx.actor.type !== 'user') throw usersOnly();
    const before = await templateById(ctx, input.id);
    if (!before || (input.legalEntityId !== undefined && input.legalEntityId !== before.legal_entity_id)) {
      throw templateNotFound();
    }
    await lockTemplates(ctx, before.legal_entity_id);
    const current = await templateById(ctx, input.id);
    if (!current) throw templateNotFound();

    const gone = await ctx.trx
      .deleteFrom('ludy_finance.recurring_expense_template')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning(['id'])
      .executeTakeFirst();
    if (!gone) throw templateNotFound();

    ctx.audit({
      template_id: input.id,
      legal_entity_id: current.legal_entity_id,
      ...auditOf(current),
    });
    return zFinanceRecurringExpenseTemplateRemoved.parse({ id: input.id });
  },
});

export const financeRecurringExpenseGenerateDraftsCommand = defineCommand({
  name: 'finance.recurring_expense.generate_drafts',
  input: zFinanceRecurringExpenseGenerateDraftsInput,
  // Creates unposted voucher proposals via kernel.proposal.request (R3 posting still requires human approval).
  risk: 'R1',
  sideEffect: 'internal',
  access: REQUESTERS,
  handler: async (ctx, input: FinanceRecurringExpenseGenerateDraftsInput): Promise<FinanceRecurringExpenseGenerateDraftsResult> => {
    if (ctx.actor.type !== 'user') throw usersOnly();
    const entity = await resolveLegalEntity(ctx, input.legalEntityId);
    await lockGeneration(ctx, entity, input.month);

    let templatesQuery = ctx.trx
      .selectFrom('ludy_finance.recurring_expense_template')
      .select([...COLUMNS])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', entity);

    const requestedIds = input.templateIds ? [...new Set(input.templateIds)] : null;
    if (requestedIds) {
      templatesQuery = templatesQuery.where('id', 'in', requestedIds);
    } else {
      templatesQuery = templatesQuery.where('active', '=', true);
    }

    const templates = (await templatesQuery
      .orderBy('day_of_month', 'asc')
      .orderBy('id', 'asc')
      .limit(RECURRING_EXPENSE_TEMPLATES_MAX)
      .execute()) as unknown as TemplateRow[];

    const templateIds = templates.map((t) => t.id);
    const blockingByTemplate = new Map<string, string>();
    if (templateIds.length > 0) {
      const { rows: blockingRows } = await sql<{
        template_id: string;
        proposal_id: string;
      }>`
        SELECT
          req.template_id,
          blk.proposal_id
        FROM pg_catalog.unnest(${templateIds}::uuid[]) AS req(template_id)
        CROSS JOIN LATERAL (
          SELECT g.proposal_id
          FROM ludy_finance.recurring_expense_generation g
          INNER JOIN ludy_kernel.proposal pr
            ON pr.org_id = g.org_id AND pr.id = g.proposal_id
          WHERE g.org_id = ${ctx.orgId}
            AND g.legal_entity_id = ${entity}
            AND g.template_id = req.template_id
            AND g.period_ym = ${input.month}
            AND pr.status IN (${sql.join(RECURRING_EXPENSE_BLOCKING_PROPOSAL_STATUSES)})
          ORDER BY g.created_at DESC, g.id DESC
          LIMIT 1
        ) blk`.execute(ctx.trx);

      for (const row of blockingRows) {
        blockingByTemplate.set(row.template_id, row.proposal_id);
      }
    }

    const created: RecurringExpenseGeneratedItem[] = [];
    const skipped: RecurringExpenseSkippedItem[] = [];
    const failed: RecurringExpenseFailedItem[] = [];

    for (const template of templates) {
      const existingProposalId = blockingByTemplate.get(template.id);
      if (existingProposalId) {
        skipped.push({ templateId: template.id, reason: 'already_generated', proposalId: existingProposalId });
        continue;
      }
      if (!template.active) {
        skipped.push({ templateId: template.id, reason: 'inactive', proposalId: null });
        continue;
      }

      const voucherDate = clampDayToMonth(input.month, Number(template.day_of_month));
      const amount = canonicalMoney(template.amount);
      const description = buildRecurringVoucherDescription(template.label, input.month);
      const costObject = costObjectOf(template);

      await sql`SAVEPOINT sp_recurring_draft`.execute(ctx.trx);
      try {
        const proposalRes = await ctx.run<{ proposalId: string }>('kernel.proposal.request', {
          command: VOUCHER_COMMAND,
          input: {
            type: template.voucher_type,
            date: voucherDate,
            cashAccount: template.cash_account,
            ...(template.party_id ? { partyId: template.party_id } : {}),
            ...(costObject ? { costObject } : {}),
            description,
            lines: [{ account: template.expense_account, amount, ...(costObject ? { costObject } : {}) }],
            legalEntityId: entity,
          },
        });

        await ctx.trx
          .insertInto('ludy_finance.recurring_expense_generation')
          .values({
            org_id: ctx.orgId,
            legal_entity_id: entity,
            template_id: template.id,
            period_ym: input.month,
            proposal_id: proposalRes.proposalId,
            created_by: ctx.actor.userId,
          })
          .execute();

        await sql`RELEASE SAVEPOINT sp_recurring_draft`.execute(ctx.trx);
        blockingByTemplate.set(template.id, proposalRes.proposalId);
        created.push({ templateId: template.id, proposalId: proposalRes.proposalId, voucherDate });
      } catch (error: unknown) {
        await sql`ROLLBACK TO SAVEPOINT sp_recurring_draft`.execute(ctx.trx);
        await sql`RELEASE SAVEPOINT sp_recurring_draft`.execute(ctx.trx);
        if (error instanceof DomainError) {
          failed.push({ templateId: template.id, code: error.code, message: error.message });
        } else {
          failed.push({
            templateId: template.id,
            code: 'INTERNAL',
            message: 'Không thể tạo chứng từ nháp cho mẫu này',
          });
        }
      }
    }

    ctx.audit({
      legal_entity_id: entity,
      period_ym: input.month,
      created_count: created.length,
      skipped_count: skipped.length,
      failed_count: failed.length,
      proposal_ids: created.map((c) => c.proposalId),
    });

    return zFinanceRecurringExpenseGenerateDraftsResult.parse({
      legalEntityId: entity,
      month: input.month,
      created,
      skipped,
      failed,
    });
  },
});

export interface FlowRecurringExpenseCandidate {
  readonly templateId: string;
  readonly legalEntityId: string;
  readonly month: string;
  readonly category: ExpenseBudgetCategory;
  readonly voucherType: RecurringExpenseVoucherType;
  readonly voucherDate: string;
  readonly dayOfMonth: number;
  readonly amount: string;
  readonly currency: string;
  readonly expenseAccount: string;
  readonly cashAccount: string;
  readonly partyId: string | null;
  readonly hasParty: boolean;
  readonly description: string;
  readonly costObject: { readonly kind: CostObjectKind; readonly code: string } | null;
}

function addDaysIso(isoDate: string, days: number): string {
  const baseMs = Date.parse(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(baseMs)) return isoDate;
  return new Date(baseMs + days * 86_400_000).toISOString().slice(0, 10);
}

function prevMonthYm(periodYm: string): string {
  const year = Number(periodYm.slice(0, 4));
  const month = Number(periodYm.slice(5, 7));
  return new Date(Date.UTC(year, month - 2, 1)).toISOString().slice(0, 7);
}

// Read-only system command invoked by Ludy Flows scheduled sweep to find active recurring fixed-expense
// templates due for the month that do not yet have a pending/approved/executed draft voucher proposal.
// Strictly scoped by org_id and legal_entity_id. Never creates vouchers or posts ledger entries.
const flowRecurringCandidatesInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  month: zExpenseBudgetMonth.optional(),
  asOfDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  enabledSinceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  leadDays: z.number().int().min(0).max(14).default(0),
  limit: z.number().int().min(1).max(50).default(25),
  excludeRunKeys: z.array(z.string().max(180)).max(500).default([]),
});

async function findFlowRecurringCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowRecurringCandidatesInput>,
): Promise<FlowRecurringExpenseCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện việc này');
  }
  const today = input.asOfDate ?? (await databaseToday(ctx.trx));
    const baseMonth = input.month ?? today.slice(0, 7);
    const cutoffDate = addDaysIso(today, input.leadDays);
    const cutoffMonth = cutoffDate.slice(0, 7);
    const graceMinDate = addDaysIso(today, -5);
    const dayOfToday = Number(today.slice(8, 10));
    // Always evaluate the current month first so grace-window catch-ups never starve bills due today.
    // For the previous month (days 1..5), only surface recent bills (voucherDate >= today - 5 days),
    // never before the template existed or before the flow was enabled.
    const monthsToCheck: string[] = [baseMonth];
    if (!input.month && dayOfToday >= 1 && dayOfToday <= 5) {
      monthsToCheck.push(prevMonthYm(baseMonth));
    }
    if (!input.month && cutoffMonth > baseMonth) {
      monthsToCheck.push(cutoffMonth);
    }
    const bookCurrency = await orgBookCurrency(ctx);
    const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));
    const compactUuid = (id: string) => id.replace(/-/g, '').toLowerCase();

    const entityIds: string[] = [];
    if (input.legalEntityId) {
      entityIds.push(await resolveLegalEntity(ctx, input.legalEntityId));
    } else {
      const entities = await ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .orderBy('is_default', 'desc')
        .orderBy('id', 'asc')
        .limit(20)
        .execute();
      for (const e of entities) entityIds.push(e.id);
    }

    const results: FlowRecurringExpenseCandidate[] = [];
    for (const month of monthsToCheck) {
      const isPrevGraceMonth = month < baseMonth;
      for (const entity of entityIds) {
        if (results.length >= input.limit) break;
        const { rows } = await sql<{
          id: string;
          legal_entity_id: string;
          label: string;
          category: ExpenseBudgetCategory;
          voucher_type: RecurringExpenseVoucherType;
          amount: string;
          party_id: string | null;
          expense_account: string;
          cash_account: string;
          day_of_month: number;
          cost_object_kind: CostObjectKind | null;
          cost_object_code: string | null;
          created_vn_date: string;
        }>`
          SELECT
            t.id,
            t.legal_entity_id,
            t.label,
            t.category,
            t.voucher_type,
            t.amount::text AS amount,
            t.party_id,
            t.expense_account,
            t.cash_account,
            t.day_of_month,
            t.cost_object_kind,
            t.cost_object_code,
            pg_catalog.to_char(t.created_at AT TIME ZONE 'Asia/Ho_Chi_Minh', 'YYYY-MM-DD') AS created_vn_date
          FROM ludy_finance.recurring_expense_template t
          WHERE t.org_id = ${ctx.orgId}
            AND t.legal_entity_id = ${entity}
            AND t.active = true
            AND NOT EXISTS (
              SELECT 1
              FROM ludy_finance.recurring_expense_generation g
              INNER JOIN ludy_kernel.proposal pr
                ON pr.org_id = g.org_id AND pr.id = g.proposal_id
              WHERE g.org_id = t.org_id
                AND g.legal_entity_id = t.legal_entity_id
                AND g.template_id = t.id
                AND g.period_ym = ${month}
                AND pr.status IN (${sql.join(RECURRING_EXPENSE_BLOCKING_PROPOSAL_STATUSES)})
            )
          ORDER BY t.day_of_month ASC, t.id ASC
          LIMIT ${RECURRING_EXPENSE_TEMPLATES_MAX}`.execute(ctx.trx);

        for (const row of rows) {
          if (results.length >= input.limit) break;
          const voucherDate = clampDayToMonth(month, Number(row.day_of_month));
          if (voucherDate > cutoffDate) continue;
          if (isPrevGraceMonth) {
            if (voucherDate < graceMinDate) continue;
            if (row.created_vn_date > voucherDate) continue;
            if (input.enabledSinceDate && voucherDate < input.enabledSinceDate) continue;
          }
          const runKey = `${compactUuid(row.id)}:${month}`.toLowerCase();
          if (excludedRunKeys.has(runKey)) continue;
          const costObject = costObjectOf(row) ?? null;
          results.push({
            templateId: row.id,
            legalEntityId: row.legal_entity_id,
            month,
            category: row.category,
            voucherType: row.voucher_type,
            voucherDate,
            dayOfMonth: Number(row.day_of_month),
            amount: canonicalMoney(row.amount),
            currency: bookCurrency,
            expenseAccount: row.expense_account,
            cashAccount: row.cash_account,
            partyId: row.party_id,
            hasParty: row.party_id !== null,
            description: buildRecurringVoucherDescription(`Chi phí định kỳ: ${row.label}`, month),
            costObject,
          });
        }
      }
      if (results.length >= input.limit) break;
    }

    return results;
}

export const financeFlowRecurringCandidatesCommand = defineCommand({
  name: 'finance.flow.recurring_candidates',
  input: flowRecurringCandidatesInput,
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: findFlowRecurringCandidates,
});

// Read-only system query counterpart to finance.flow.recurring_candidates so scheduled sweeps
// never write nested R0 audit_event rows (#14101).
export const financeFlowRecurringCandidatesQuery = defineQuery({
  name: 'finance.flow.recurring_candidates_eval',
  input: flowRecurringCandidatesInput,
  access: 'system',
  handler: findFlowRecurringCandidates,
});

export const recurringExpenseCommands = [
  financeRecurringExpenseTemplateSetCommand,
  financeRecurringExpenseTemplateRemoveCommand,
  financeRecurringExpenseGenerateDraftsCommand,
  financeFlowRecurringCandidatesCommand,
];

export const recurringExpenseQueries = [financeRecurringExpenseTemplatesListQuery, financeFlowRecurringCandidatesQuery];
