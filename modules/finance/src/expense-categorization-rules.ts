// SPDX-License-Identifier: AGPL-3.0-only
// Kernel commands and queries for Ly self-learning expense categorization & costObject rules (Wave 31-2, Refs #13375).
// - All writes go through Runtime.execute() (one write path).
// - Candidate rules detected from repeated human corrections ALWAYS land in status='pending_approval' (never auto-activated).
// - Approving/enabling re-validates expense_account_code against the entity's active accounting regime (TT133, TT99, US GAAP,
//   UK GAAP, IFRS for SMEs) and requires a human user actor (owner/admin).
// - Preview/apply pre-fills unposted draft lines using active approved rules only and never posts to the ledger.
// - Coworker identity rule (DESIGN.md 1.1): Vy (gm) remains the sole conversational interface; zero Ly chat endpoints.
import { sql } from 'kysely';
import {
  EXPENSE_CAT_MIN_OCCURRENCES_DEFAULT,
  EXPENSE_CAT_RULE_PRIORITY_DEFAULT,
  EXPENSE_CAT_SOURCE_REFS_MAX,
  isRevenueAccount,
  vietnamToday,
  zExpenseCatCreateInput,
  zExpenseCatDetectInput,
  zExpenseCatPreviewApplyInput,
  zExpenseCatRuleApproveInput,
  zExpenseCatRuleDeleteInput,
  zExpenseCatRuleRejectInput,
  zExpenseCatRuleSetEnabledInput,
  zExpenseCatRulesListInput,
  zExpenseCatRuleUpdatePriorityInput,
  type AccountingRegime,
  type CostObjectKind,
  type CostObjectTag,
  type ExpenseCatAppliedLineOut,
  type ExpenseCatRuleOut,
  type ExpenseCatRuleSourceKind,
  type ExpenseCatRuleStatus,
  type VatRate,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { assertUsableAccounts } from './accounts.ts';
import { booksOn, regimeOf } from './books.ts';
import {
  EXPENSE_CAT_RULES_LIST_LIMIT,
  EXPENSE_CAT_RULES_MATCH_LIMIT,
  applyExpenseRulesToDraftLines,
  detectCandidateExpenseRules,
  normalizeCostObjectTag,
  normalizeExpenseKeyword,
  normalizePayeeName,
  type MatchableExpenseRule,
} from './domain/expense-categorization-rules.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

const UUID_ZERO = '00000000-0000-0000-0000-000000000000';

interface RuleRow {
  id: string;
  legal_entity_id: string;
  vendor_party_id: string | null;
  normalized_payee: string | null;
  keyword: string | null;
  match_label: string | null;
  regime: AccountingRegime;
  expense_account_code: string;
  vat_rate_code: VatRate | null;
  cost_object_kind: CostObjectKind | null;
  cost_object_code: string | null;
  cost_object_id: string | null;
  status: ExpenseCatRuleStatus;
  priority: number;
  evidence_count: number;
  source_kind: ExpenseCatRuleSourceKind;
  source_refs: string[];
  created_by: string | null;
  approved_by: string | null;
  approved_at: Date | null;
  rejected_by: string | null;
  rejected_at: Date | null;
  disabled_by: string | null;
  disabled_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

function toCostObject(row: Pick<RuleRow, 'cost_object_kind' | 'cost_object_code' | 'cost_object_id'>): CostObjectTag | null {
  if (!row.cost_object_kind || !row.cost_object_code) return null;
  return {
    kind: row.cost_object_kind,
    code: row.cost_object_code,
    ...(row.cost_object_id ? { id: row.cost_object_id } : {}),
  };
}

function toRuleOut(row: RuleRow): ExpenseCatRuleOut {
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    vendorPartyId: row.vendor_party_id,
    normalizedPayee: row.normalized_payee,
    keyword: row.keyword,
    matchLabel: row.match_label,
    regime: row.regime,
    expenseAccountCode: row.expense_account_code,
    vatRateCode: row.vat_rate_code,
    costObject: toCostObject(row),
    status: row.status,
    priority: row.priority,
    evidenceCount: row.evidence_count,
    sourceKind: row.source_kind,
    sourceRefs: Array.isArray(row.source_refs) ? row.source_refs.slice(0, EXPENSE_CAT_SOURCE_REFS_MAX) : [],
    createdBy: row.created_by,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at ? row.approved_at.toISOString() : null,
    rejectedBy: row.rejected_by,
    rejectedAt: row.rejected_at ? row.rejected_at.toISOString() : null,
    disabledBy: row.disabled_by,
    disabledAt: row.disabled_at ? row.disabled_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function requireHumanUser(ctx: CommandContext): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('HUMAN_APPROVAL_REQUIRED', 403, 'Chỉ thành viên có thẩm quyền mới được duyệt hoặc thay đổi trạng thái quy tắc chi phí');
  }
  return ctx.actor.userId;
}

async function resolveOrgParty(ctx: QueryContext, partyId: string | null | undefined): Promise<string | null> {
  if (!partyId) return null;
  const trimmed = partyId.trim().toLowerCase();
  if (!trimmed) return null;
  const row = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select([sql<string>`coalesce(duplicate_of, id)`.as('kept')])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', trimmed)
    .executeTakeFirst();
  if (!row) {
    throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy nhà cung cấp trong tổ chức');
  }
  return row.kept.toLowerCase();
}

/** Validates an expense account code against the legal entity's active accounting regime (TT133/TT99/Global). */
async function assertValidExpenseRuleAccount(
  ctx: QueryContext,
  legalEntityId: string,
  date: string,
  accountCode: string,
): Promise<AccountingRegime> {
  const books = await booksOn(ctx, legalEntityId, date);
  const regime = regimeOf(books);
  if (isRevenueAccount(accountCode, regime)) {
    throw new DomainError(
      'REVENUE_ACCOUNT_ON_EXPENSE_RULE',
      422,
      `Quy tắc chi phí không được chọn tài khoản doanh thu ${accountCode} theo chế độ kế toán ${regime.toUpperCase()}`,
      { account: accountCode, regime },
    );
  }
  await assertUsableAccounts(ctx, [accountCode], { legalEntityId, date });
  return regime;
}

async function loadActiveRules(
  ctx: QueryContext,
  legalEntityId: string,
  regime: AccountingRegime,
): Promise<MatchableExpenseRule[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_finance.expense_categorization_rule')
    .select([
      'id',
      'vendor_party_id',
      'normalized_payee',
      'keyword',
      'regime',
      'expense_account_code',
      'vat_rate_code',
      'cost_object_kind',
      'cost_object_code',
      'cost_object_id',
      'status',
      'priority',
      'evidence_count',
      'approved_at',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('regime', '=', regime)
    .where('status', '=', 'active')
    .orderBy('priority', 'asc')
    .orderBy('id', 'asc')
    .limit(EXPENSE_CAT_RULES_MATCH_LIMIT)
    .execute();

  return rows.map((r) => ({
    id: r.id,
    vendorPartyId: r.vendor_party_id,
    normalizedPayee: r.normalized_payee,
    keyword: r.keyword,
    regime: r.regime as AccountingRegime,
    expenseAccountCode: r.expense_account_code,
    vatRateCode: (r.vat_rate_code ?? null) as VatRate | null,
    costObject: toCostObject({
      cost_object_kind: r.cost_object_kind as CostObjectKind | null,
      cost_object_code: r.cost_object_code,
      cost_object_id: r.cost_object_id,
    }),
    status: r.status as ExpenseCatRuleStatus,
    priority: r.priority,
    evidenceCount: r.evidence_count,
    approvedAt: r.approved_at ? r.approved_at.toISOString() : null,
  }));
}

/** Helper exported for proposal/draft generators: deterministically pre-fills unposted draft lines using active rules only. */
export async function applyActiveExpenseRulesToProposalLines(
  ctx: QueryContext,
  legalEntityId: string,
  date: string,
  lines: Parameters<typeof applyExpenseRulesToDraftLines>[2],
  opts: { overwriteExisting?: boolean } = {},
): Promise<{ regime: AccountingRegime; lines: ExpenseCatAppliedLineOut[] }> {
  const regime = regimeOf(await booksOn(ctx, legalEntityId, date));
  const rules = await loadActiveRules(ctx, legalEntityId, regime);
  return {
    regime,
    lines: applyExpenseRulesToDraftLines(rules, regime, lines, opts),
  };
}

export const expenseCatRulesList = defineQuery({
  name: 'finance.expense_cat_rules.list',
  input: zExpenseCatRulesListInput,
  access: ALL,
  handler: async (ctx, input): Promise<ExpenseCatRuleOut[]> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    let q = ctx.trx
      .selectFrom('ludy_finance.expense_categorization_rule')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId);
    if (input.status) {
      q = q.where('status', '=', input.status);
    }
    const rows = await q
      .orderBy('priority', 'asc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(EXPENSE_CAT_RULES_LIST_LIMIT)
      .execute();
    return rows.map((r) => toRuleOut(r as unknown as RuleRow));
  },
});

export const expenseCatRulesPreviewApply = defineQuery({
  name: 'finance.expense_cat_rules.preview_apply',
  input: zExpenseCatPreviewApplyInput,
  access: ALL,
  handler: async (ctx, input) => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const date = input.date ?? vietnamToday();
    const { regime, lines } = await applyActiveExpenseRulesToProposalLines(
      ctx,
      legalEntityId,
      date,
      input.lines,
      { overwriteExisting: input.overwriteExisting },
    );
    return {
      legalEntityId,
      regime,
      matchedCount: lines.filter((l) => l.matched).length,
      lines,
    };
  },
});

export const detectExpenseCatRuleCandidates = defineCommand({
  name: 'finance.expense_cat_rule.detect_candidates',
  input: zExpenseCatDetectInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input) => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const date = input.date ?? vietnamToday();
    const regime = regimeOf(await booksOn(ctx, legalEntityId, date));
    const minOccurrences = input.minOccurrences ?? EXPENSE_CAT_MIN_OCCURRENCES_DEFAULT;

    // Resolve any vendorPartyIds inside this org; unknown parties are rejected before detection.
    const partyCache = new Map<string, string>();
    const normalizedSamples = [];
    for (const sample of input.samples) {
      let vendorPartyId: string | null = null;
      if (sample.vendorPartyId) {
        const key = sample.vendorPartyId.trim().toLowerCase();
        const cached = partyCache.get(key);
        if (cached) {
          vendorPartyId = cached;
        } else {
          const resolved = await resolveOrgParty(ctx, key);
          if (resolved) {
            partyCache.set(key, resolved);
            vendorPartyId = resolved;
          }
        }
      }
      normalizedSamples.push({ ...sample, vendorPartyId });
    }

    const { candidates, skipped } = detectCandidateExpenseRules(normalizedSamples, { minOccurrences });
    const created: Array<{ id: string; expenseAccountCode: string; evidenceCount: number }> = [];
    const updatedPending: Array<{ id: string; evidenceCount: number }> = [];
    const skippedExisting: Array<{ id: string; status: string }> = [];
    const rejectedInvalidRegime: Array<{ expenseAccountCode: string; reason: string }> = [];

    for (const candidate of candidates) {
      try {
        await assertValidExpenseRuleAccount(ctx, legalEntityId, date, candidate.expenseAccountCode);
      } catch (error: unknown) {
        rejectedInvalidRegime.push({
          expenseAccountCode: candidate.expenseAccountCode,
          reason: error instanceof DomainError ? error.code : 'INVALID_ACCOUNT',
        });
        continue;
      }

      const vendorKey = candidate.vendorPartyId ?? UUID_ZERO;
      const payeeKey = candidate.normalizedPayee ?? '';
      const kwKey = candidate.keyword ?? '';

      const existing = await sql<{ id: string; status: string; evidence_count: number; source_refs: string[] }>`
        SELECT id, status, evidence_count, source_refs
        FROM ludy_finance.expense_categorization_rule
        WHERE org_id = ${ctx.orgId}
          AND legal_entity_id = ${legalEntityId}
          AND regime = ${regime}
          AND COALESCE(vendor_party_id, ${UUID_ZERO}::uuid) = ${vendorKey}::uuid
          AND COALESCE(normalized_payee, '') = ${payeeKey}
          AND COALESCE(keyword, '') = ${kwKey}
          AND status IN ('pending_approval', 'active', 'disabled')
        LIMIT 1`.execute(ctx.trx);

      const found = existing.rows[0];
      if (found) {
        if (found.status === 'pending_approval') {
          const mergedRefs = [...new Set([...(Array.isArray(found.source_refs) ? found.source_refs : []), ...candidate.sourceRefs])].slice(
            0,
            EXPENSE_CAT_SOURCE_REFS_MAX,
          );
          const nextEvidence = Math.max(found.evidence_count, candidate.evidenceCount);
          await ctx.trx
            .updateTable('ludy_finance.expense_categorization_rule')
            .set({
              evidence_count: nextEvidence,
              source_refs: JSON.stringify(mergedRefs),
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', found.id)
            .execute();
          updatedPending.push({ id: found.id, evidenceCount: nextEvidence });
        } else {
          // Never auto-modify or reactivate an already-approved or disabled rule.
          skippedExisting.push({ id: found.id, status: found.status });
        }
        continue;
      }

      const costObject = normalizeCostObjectTag(candidate.costObject);
      const inserted = await ctx.trx
        .insertInto('ludy_finance.expense_categorization_rule')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          vendor_party_id: candidate.vendorPartyId,
          normalized_payee: candidate.normalizedPayee,
          keyword: candidate.keyword,
          match_label: candidate.matchLabel,
          regime,
          expense_account_code: candidate.expenseAccountCode,
          vat_rate_code: candidate.vatRateCode,
          cost_object_kind: costObject?.kind ?? null,
          cost_object_code: costObject?.code ?? null,
          cost_object_id: costObject?.id ?? null,
          status: 'pending_approval',
          priority: EXPENSE_CAT_RULE_PRIORITY_DEFAULT,
          evidence_count: candidate.evidenceCount,
          source_kind: 'correction_detected',
          source_refs: JSON.stringify(candidate.sourceRefs),
          created_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
          approved_by: null,
          approved_at: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      created.push({
        id: inserted.id,
        expenseAccountCode: candidate.expenseAccountCode,
        evidenceCount: candidate.evidenceCount,
      });
    }

    ctx.audit({
      legalEntityId,
      regime,
      minOccurrences,
      sampleCount: input.samples.length,
      createdCount: created.length,
      updatedPendingCount: updatedPending.length,
      skippedConflictCount: skipped.filter((s) => s.reason === 'conflicting_override').length,
      rejectedInvalidRegimeCount: rejectedInvalidRegime.length,
    });

    return {
      legalEntityId,
      regime,
      created,
      updatedPending,
      skippedExisting,
      skipped,
      rejectedInvalidRegime,
    };
  },
});

export const createExpenseCatRule = defineCommand({
  name: 'finance.expense_cat_rule.create',
  input: zExpenseCatCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input) => {
    const userId = requireHumanUser(ctx);
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const date = input.date ?? vietnamToday();
    const vendorPartyId = await resolveOrgParty(ctx, input.vendorPartyId);
    const normalizedPayee = normalizePayeeName(input.payee);
    const keyword = normalizeExpenseKeyword(input.keyword);
    if (!vendorPartyId && !normalizedPayee && !keyword) {
      throw new DomainError('MATCHER_REQUIRED', 422, 'Cần nhập ít nhất nhà cung cấp hoặc từ khóa hợp lệ');
    }
    const regime = await assertValidExpenseRuleAccount(ctx, legalEntityId, date, input.expenseAccountCode);
    const costObject = normalizeCostObjectTag(input.costObject);
    const approveNow = input.approveNow === true;
    const matchLabel = [input.payee?.trim(), input.keyword?.trim()].filter(Boolean).join(' | ').slice(0, 500) || null;

    let inserted: { id: string } | undefined;
    try {
      inserted = await ctx.trx
        .insertInto('ludy_finance.expense_categorization_rule')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          vendor_party_id: vendorPartyId,
          normalized_payee: normalizedPayee,
          keyword,
          match_label: matchLabel,
          regime,
          expense_account_code: input.expenseAccountCode,
          vat_rate_code: input.vatRateCode ?? null,
          cost_object_kind: costObject?.kind ?? null,
          cost_object_code: costObject?.code ?? null,
          cost_object_id: costObject?.id ?? null,
          status: approveNow ? 'active' : 'pending_approval',
          priority: input.priority ?? EXPENSE_CAT_RULE_PRIORITY_DEFAULT,
          evidence_count: 0,
          source_kind: 'manual',
          source_refs: '[]',
          created_by: userId,
          approved_by: approveNow ? userId : null,
          approved_at: approveNow ? ctx.now : null,
        })
        .returning('id')
        .executeTakeFirst();
    } catch (error: unknown) {
      if ((error as { code?: string } | null)?.code === '23505') {
        throw new DomainError('RULE_EXISTS', 409, 'Đã có quy tắc chi phí cho cùng nhà cung cấp/từ khóa trong chế độ kế toán này');
      }
      throw error;
    }
    if (!inserted) {
      throw new DomainError('RULE_CREATE_FAILED', 500, 'Không thể tạo quy tắc chi phí');
    }
    ctx.audit({
      ruleId: inserted.id,
      legalEntityId,
      regime,
      expenseAccountCode: input.expenseAccountCode,
      vatRateCode: input.vatRateCode ?? null,
      status: approveNow ? 'active' : 'pending_approval',
      hasCostObject: costObject !== null,
    });
    return { id: inserted.id, status: approveNow ? ('active' as const) : ('pending_approval' as const) };
  },
});

export const approveExpenseCatRule = defineCommand({
  name: 'finance.expense_cat_rule.approve',
  input: zExpenseCatRuleApproveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'finance.expense_categorization_rule', id: input.id }),
  handler: async (ctx, input) => {
    const userId = requireHumanUser(ctx);
    const rule = await ctx.trx
      .selectFrom('ludy_finance.expense_categorization_rule')
      .select(['id', 'legal_entity_id', 'regime', 'expense_account_code', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .executeTakeFirst();
    if (!rule) throw new DomainError('RULE_NOT_FOUND', 404, 'Không tìm thấy quy tắc chi phí');
    if (rule.status === 'rejected') {
      throw new DomainError('RULE_ALREADY_REJECTED', 409, 'Quy tắc đã bị từ chối; hãy tạo quy tắc mới nếu cần');
    }
    const date = input.date ?? vietnamToday();
    const activeRegime = await assertValidExpenseRuleAccount(ctx, rule.legal_entity_id, date, rule.expense_account_code);
    if (activeRegime !== rule.regime) {
      throw new DomainError(
        'RULE_REGIME_MISMATCH',
        422,
        `Quy tắc được tạo theo chế độ ${rule.regime.toUpperCase()}, không khớp chế độ hiện tại ${activeRegime.toUpperCase()}`,
        { ruleRegime: rule.regime, activeRegime },
      );
    }
    await ctx.trx
      .updateTable('ludy_finance.expense_categorization_rule')
      .set({
        status: 'active',
        approved_by: userId,
        approved_at: ctx.now,
        disabled_by: null,
        disabled_at: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', rule.id)
      .execute();
    ctx.audit({
      ruleId: rule.id,
      legalEntityId: rule.legal_entity_id,
      regime: rule.regime,
      expenseAccountCode: rule.expense_account_code,
      approvedBy: userId,
    });
    return { id: rule.id, status: 'active' as const };
  },
});

export const rejectExpenseCatRule = defineCommand({
  name: 'finance.expense_cat_rule.reject',
  input: zExpenseCatRuleRejectInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'finance.expense_categorization_rule', id: input.id }),
  handler: async (ctx, input) => {
    const userId = requireHumanUser(ctx);
    const updated = await ctx.trx
      .updateTable('ludy_finance.expense_categorization_rule')
      .set({
        status: 'rejected',
        rejected_by: userId,
        rejected_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .where('status', 'in', ['pending_approval', 'disabled'])
      .returning(['id', 'legal_entity_id', 'regime', 'expense_account_code'])
      .executeTakeFirst();
    if (!updated) {
      throw new DomainError('RULE_NOT_FOUND_OR_ACTIVE', 409, 'Chỉ từ chối được quy tắc đang chờ duyệt hoặc đang tắt');
    }
    ctx.audit({
      ruleId: updated.id,
      legalEntityId: updated.legal_entity_id,
      regime: updated.regime,
      expenseAccountCode: updated.expense_account_code,
      rejectedBy: userId,
    });
    return { id: updated.id, status: 'rejected' as const };
  },
});

export const setEnabledExpenseCatRule = defineCommand({
  name: 'finance.expense_cat_rule.set_enabled',
  input: zExpenseCatRuleSetEnabledInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'finance.expense_categorization_rule', id: input.id }),
  handler: async (ctx, input) => {
    const userId = requireHumanUser(ctx);
    const rule = await ctx.trx
      .selectFrom('ludy_finance.expense_categorization_rule')
      .select(['id', 'legal_entity_id', 'regime', 'expense_account_code', 'status', 'approved_by', 'approved_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .executeTakeFirst();
    if (!rule) throw new DomainError('RULE_NOT_FOUND', 404, 'Không tìm thấy quy tắc chi phí');
    if (rule.status === 'rejected') {
      throw new DomainError('RULE_ALREADY_REJECTED', 409, 'Quy tắc đã bị từ chối không thể bật lại');
    }
    if (input.enabled) {
      if (rule.status === 'pending_approval') {
        throw new DomainError('RULE_APPROVAL_REQUIRED', 409, 'Quy tắc đang chờ duyệt; hãy duyệt quy tắc trước khi bật');
      }
      const date = input.date ?? vietnamToday();
      const activeRegime = await assertValidExpenseRuleAccount(ctx, rule.legal_entity_id, date, rule.expense_account_code);
      if (activeRegime !== rule.regime) {
        throw new DomainError(
          'RULE_REGIME_MISMATCH',
          422,
          `Quy tắc thuộc chế độ ${rule.regime.toUpperCase()}, không khớp chế độ hiện tại ${activeRegime.toUpperCase()}`,
          { ruleRegime: rule.regime, activeRegime },
        );
      }
      await ctx.trx
        .updateTable('ludy_finance.expense_categorization_rule')
        .set({
          status: 'active',
          approved_by: rule.approved_by ?? userId,
          approved_at: rule.approved_at ?? ctx.now,
          disabled_by: null,
          disabled_at: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', rule.id)
        .execute();
      ctx.audit({ ruleId: rule.id, legalEntityId: rule.legal_entity_id, status: 'active', actorId: userId });
      return { id: rule.id, status: 'active' as const };
    }
    await ctx.trx
      .updateTable('ludy_finance.expense_categorization_rule')
      .set({
        status: 'disabled',
        disabled_by: userId,
        disabled_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', rule.id)
      .execute();
    ctx.audit({ ruleId: rule.id, legalEntityId: rule.legal_entity_id, status: 'disabled', actorId: userId });
    return { id: rule.id, status: 'disabled' as const };
  },
});

export const updateExpenseCatRulePriority = defineCommand({
  name: 'finance.expense_cat_rule.update_priority',
  input: zExpenseCatRuleUpdatePriorityInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'finance.expense_categorization_rule', id: input.id }),
  handler: async (ctx, input) => {
    const updated = await ctx.trx
      .updateTable('ludy_finance.expense_categorization_rule')
      .set({
        priority: input.priority,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning(['id', 'legal_entity_id', 'priority'])
      .executeTakeFirst();
    if (!updated) throw new DomainError('RULE_NOT_FOUND', 404, 'Không tìm thấy quy tắc chi phí');
    ctx.audit({ ruleId: updated.id, legalEntityId: updated.legal_entity_id, priority: updated.priority });
    return { id: updated.id, priority: updated.priority };
  },
});

export const deleteExpenseCatRule = defineCommand({
  name: 'finance.expense_cat_rule.delete',
  input: zExpenseCatRuleDeleteInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'finance.expense_categorization_rule', id: input.id }),
  handler: async (ctx, input) => {
    const removed = await ctx.trx
      .deleteFrom('ludy_finance.expense_categorization_rule')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning(['id', 'legal_entity_id', 'regime', 'expense_account_code', 'status'])
      .executeTakeFirst();
    if (!removed) throw new DomainError('RULE_NOT_FOUND', 404, 'Không tìm thấy quy tắc chi phí');
    ctx.audit({
      ruleId: removed.id,
      legalEntityId: removed.legal_entity_id,
      regime: removed.regime,
      expenseAccountCode: removed.expense_account_code,
      status: removed.status,
    });
    return { id: removed.id };
  },
});

export const expenseCatRuleCommands = [
  detectExpenseCatRuleCandidates,
  createExpenseCatRule,
  approveExpenseCatRule,
  rejectExpenseCatRule,
  setEnabledExpenseCatRule,
  updateExpenseCatRulePriority,
  deleteExpenseCatRule,
];

export const expenseCatRuleQueries = [
  expenseCatRulesList,
  expenseCatRulesPreviewApply,
];
