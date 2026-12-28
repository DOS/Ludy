// SPDX-License-Identifier: AGPL-3.0-only
// Kernel commands and queries for Ly self-learning expense categorization & costObject rules (Wave 31-2, Refs #13375).
// - All writes go through Runtime.execute() (one write path).
// - Candidate rules detected from repeated human corrections ALWAYS land in status='pending_approval' (never auto-activated).
// - Conflicting targets across runs are never merged onto an existing pending_approval rule.
// - Concurrent detect_candidates inserts use ON CONFLICT against the partial unique index literal expression
//   and re-read the winning row to reconcile evidence or report conflict cleanly.
// - Approving/enabling re-validates expense_account_code against the entity's active accounting regime (TT133, TT99, US GAAP,
//   UK GAAP, IFRS for SMEs), requires a human user actor (owner/admin), and locks the row to prevent races.
// - set_enabled strictly toggles disabled <-> active on already-approved rules and never bypasses approve.
// - Preview/apply filters by the request's candidate vendors/payees/keywords BEFORE LIMIT 500, filters out deactivated
//   sub-accounts, resolves merged duplicate_of parties on BOTH rules and draft lines, orders by specificity first,
//   pre-fills unposted draft lines using active approved rules only, and never posts to the ledger.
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
  type ExpenseCatVatRate,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { assertUsableAccounts, chartAccounts } from './accounts.ts';
import { booksOn, isTt133Books, regimeOf, type BooksOn } from './books.ts';
import {
  EXPENSE_CAT_RULES_LIST_LIMIT,
  EXPENSE_CAT_RULES_MATCH_LIMIT,
  applyExpenseRulesToDraftLines,
  countSkippedConflicts,
  detectCandidateExpenseRules,
  normalizeCostObjectTag,
  normalizeExpenseKeyword,
  normalizePayeeName,
  reconcileExpenseRuleEvidence,
  targetFingerprint,
  type DetectedCandidateRule,
  type MatchableExpenseRule,
  type SkippedCandidateGroup,
} from './domain/expense-categorization-rules.ts';
import { foldVietnamese } from './domain/portal-status.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

const UUID_ZERO = '00000000-0000-0000-0000-000000000000';
// Matches supplier-payment-settle.ts so defensive SQL keyword folding needs no extension outside pg_catalog.
const VI_FOLD_FROM =
  'àáạảãâầấậẩẫăằắặẳẵÀÁẠẢÃÂẦẤẬẨẪĂẰẮẶẲẴèéẹẻẽêềếệểễÈÉẸẺẼÊỀẾỆỂỄìíịỉĩÌÍỊỈĨòóọỏõôồốộổỗơờớợởỡÒÓỌỎÕÔỒỐỘỔỖƠỜỚỢỞỠùúụủũưừứựửữÙÚỤỦŨƯỪỨỰỬỮỳýỵỷỹỲÝỴỶỸđĐ';
const VI_FOLD_TO =
  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaeeeeeeeeeeeeeeeeeeeeeeiiiiiiiiiioooooooooooooooooooooooooooooooooouuuuuuuuuuuuuuuuuuuuuuyyyyyyyyyydd';

interface RuleRow {
  id: string;
  legal_entity_id: string;
  vendor_party_id: string | null;
  normalized_payee: string | null;
  keyword: string | null;
  match_label: string | null;
  regime: AccountingRegime;
  expense_account_code: string;
  vat_rate_code: ExpenseCatVatRate | null;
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

interface ExistingMatcherRow {
  id: string;
  status: string;
  expense_account_code: string;
  vat_rate_code: ExpenseCatVatRate | null;
  cost_object_kind: CostObjectKind | null;
  cost_object_code: string | null;
  cost_object_id: string | null;
  evidence_count: number;
  source_refs: string[];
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

async function resolveOrgPartiesBatch(
  ctx: QueryContext,
  partyIds: readonly (string | null | undefined)[],
  opts: { allowMissing?: boolean } = {},
): Promise<Map<string, string>> {
  const unique = [...new Set(partyIds.map((id) => id?.trim().toLowerCase()).filter((id): id is string => Boolean(id)))];
  const map = new Map<string, string>();
  if (unique.length === 0) return map;
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', sql<string>`coalesce(duplicate_of, id)`.as('kept')])
    .where('org_id', '=', ctx.orgId)
    .where('id', 'in', unique)
    .execute();
  for (const row of rows) {
    map.set(row.id.toLowerCase(), row.kept.toLowerCase());
  }
  if (!opts.allowMissing) {
    for (const id of unique) {
      if (!map.has(id)) {
        throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy nhà cung cấp trong tổ chức');
      }
    }
  }
  return map;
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

async function findExistingRuleForMatcher(
  ctx: CommandContext,
  legalEntityId: string,
  regime: AccountingRegime,
  candidate: DetectedCandidateRule,
): Promise<ExistingMatcherRow | undefined> {
  const vendorKey = candidate.vendorPartyId ?? UUID_ZERO;
  const payeeKey = candidate.normalizedPayee ?? '';
  const kwKey = candidate.keyword ?? '';
  const existing = await sql<ExistingMatcherRow>`
    SELECT id, status, expense_account_code, vat_rate_code, cost_object_kind, cost_object_code, cost_object_id, evidence_count, source_refs
    FROM ludy_finance.expense_categorization_rule
    WHERE org_id = ${ctx.orgId}
      AND legal_entity_id = ${legalEntityId}
      AND regime = ${regime}
      AND COALESCE(vendor_party_id, '00000000-0000-0000-0000-000000000000'::uuid) = ${vendorKey}::uuid
      AND COALESCE(normalized_payee, '') = ${payeeKey}
      AND COALESCE(keyword, '') = ${kwKey}
      AND status IN ('pending_approval', 'active', 'disabled')
    LIMIT 1
    FOR UPDATE`.execute(ctx.trx);
  return existing.rows[0];
}

async function reconcileExistingRule(
  ctx: CommandContext,
  found: ExistingMatcherRow,
  candidate: DetectedCandidateRule,
  updatedPending: Array<{ id: string; evidenceCount: number }>,
  skippedExisting: Array<{ id: string; status: string }>,
  skipped: SkippedCandidateGroup[],
): Promise<void> {
  if (found.status !== 'pending_approval') {
    // Never auto-modify or reactivate an already-approved or disabled rule.
    skippedExisting.push({ id: found.id, status: found.status });
    return;
  }
  const existingFp = targetFingerprint({
    expenseAccountCode: found.expense_account_code,
    vatRateCode: found.vat_rate_code,
    costObject: toCostObject({
      cost_object_kind: found.cost_object_kind,
      cost_object_code: found.cost_object_code,
      cost_object_id: found.cost_object_id,
    }),
  });
  const candidateFp = targetFingerprint({
    expenseAccountCode: candidate.expenseAccountCode,
    vatRateCode: candidate.vatRateCode,
    costObject: candidate.costObject,
  });
  if (existingFp !== candidateFp) {
    skipped.push({
      vendorPartyId: candidate.vendorPartyId,
      normalizedPayee: candidate.normalizedPayee,
      keyword: candidate.keyword,
      count: candidate.evidenceCount,
      reason: 'conflicting_override',
    });
    return;
  }
  const { evidenceCount: nextEvidence, sourceRefs: mergedRefs } = reconcileExpenseRuleEvidence(
    {
      evidenceCount: found.evidence_count,
      sourceRefs: Array.isArray(found.source_refs) ? found.source_refs : [],
    },
    {
      evidenceCount: candidate.evidenceCount,
      sourceRefs: candidate.sourceRefs,
    },
  );
  await ctx.trx
    .updateTable('ludy_finance.expense_categorization_rule')
    .set({
      evidence_count: nextEvidence,
      source_refs: JSON.stringify(mergedRefs),
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', found.id)
    .where('status', '=', 'pending_approval')
    .execute();
  updatedPending.push({ id: found.id, evidenceCount: nextEvidence });
}

/**
 * Loads active approved rules matching the candidate draft lines BEFORE applying LIMIT 500:
 * - Resolves merged duplicate_of vendor parties on both rules and draft lines.
 * - Filters strictly to accounts still active in the entity's chart.
 * - Orders by specificity tier first, then priority ASC, evidence_count DESC, approved_at ASC, id ASC.
 */
async function loadActiveRulesForLines(
  ctx: QueryContext,
  legalEntityId: string,
  books: BooksOn,
  regime: AccountingRegime,
  canonicalLines: Parameters<typeof applyExpenseRulesToDraftLines>[2],
): Promise<MatchableExpenseRule[]> {
  if (canonicalLines.length === 0) return [];

  const vendorIds = [
    ...new Set(
      canonicalLines
        .map((l) => l.vendorPartyId?.trim().toLowerCase())
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const payees = [
    ...new Set(
      canonicalLines
        .map((l) => normalizePayeeName(l.payee))
        .filter((p): p is string => p !== null),
    ),
  ];
  const haystacksSet = new Set<string>();
  for (const l of canonicalLines) {
    const folded = foldVietnamese(l.description).replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (folded) haystacksSet.add(` ${folded} `);
    const normKw = normalizeExpenseKeyword(l.description);
    if (normKw) haystacksSet.add(` ${normKw} `);
  }
  const haystacks = [...haystacksSet];

  const chartFilter = !isTt133Books(books)
    ? sql<boolean>`EXISTS (
        SELECT 1 FROM ludy_finance.chart_account ac
        WHERE ac.regime = ${books.regime}
          AND ac.version = ${books.version}
          AND ac.code = r.expense_account_code
      )`
    : sql<boolean>`(
        EXISTS (SELECT 1 FROM ludy_finance.account a WHERE a.code = r.expense_account_code)
        OR EXISTS (
          SELECT 1 FROM ludy_finance.org_account o
          WHERE o.org_id = r.org_id
            AND o.code = r.expense_account_code
            AND o.active = true
        )
      )`;

  const vendorClause =
    vendorIds.length > 0
      ? sql<boolean>`(r.vendor_party_id IS NULL OR COALESCE(vp.duplicate_of, r.vendor_party_id) = ANY(${vendorIds}::uuid[]))`
      : sql<boolean>`r.vendor_party_id IS NULL`;

  const payeeClause =
    payees.length > 0
      ? sql<boolean>`(r.normalized_payee IS NULL OR r.normalized_payee = ANY(${payees}::text[]))`
      : sql<boolean>`r.normalized_payee IS NULL`;

  const keywordClause =
    haystacks.length > 0
      ? sql<boolean>`(r.keyword IS NULL OR (kf.folded_keyword <> '' AND EXISTS (SELECT 1 FROM pg_catalog.unnest(${haystacks}::text[]) AS h(txt) WHERE pg_catalog.strpos(h.txt, ' ' || kf.folded_keyword || ' ') > 0)))`
      : sql<boolean>`r.keyword IS NULL`;

  const { rows } = await sql<{
    id: string;
    canonical_vendor_party_id: string | null;
    normalized_payee: string | null;
    keyword: string | null;
    regime: AccountingRegime;
    expense_account_code: string;
    vat_rate_code: ExpenseCatVatRate | null;
    cost_object_kind: CostObjectKind | null;
    cost_object_code: string | null;
    cost_object_id: string | null;
    status: ExpenseCatRuleStatus;
    priority: number;
    evidence_count: number;
    approved_at: Date | null;
  }>`
    SELECT r.id,
           CASE WHEN r.vendor_party_id IS NULL THEN NULL ELSE COALESCE(vp.duplicate_of, r.vendor_party_id) END AS canonical_vendor_party_id,
           r.normalized_payee, r.keyword, r.regime,
           r.expense_account_code, r.vat_rate_code, r.cost_object_kind, r.cost_object_code, r.cost_object_id,
           r.status, r.priority, r.evidence_count, r.approved_at
    FROM ludy_finance.expense_categorization_rule r
    LEFT JOIN ludy_kernel.party vp
      ON vp.org_id = r.org_id AND vp.id = r.vendor_party_id
    CROSS JOIN LATERAL (
      SELECT CASE
        WHEN r.keyword IS NULL THEN ''
        ELSE pg_catalog.btrim(
          pg_catalog.regexp_replace(
            pg_catalog.lower(pg_catalog.translate(pg_catalog.normalize(r.keyword, 'NFC'), ${VI_FOLD_FROM}, ${VI_FOLD_TO})),
            '[^a-z0-9]+',
            ' ',
            'g'
          )
        )
      END AS folded_keyword
    ) AS kf
    WHERE r.org_id = ${ctx.orgId}
      AND r.legal_entity_id = ${legalEntityId}
      AND r.regime = ${regime}
      AND r.status = 'active'
      AND ${chartFilter}
      AND ${vendorClause}
      AND ${payeeClause}
      AND ${keywordClause}
    ORDER BY
      CASE
        WHEN r.vendor_party_id IS NOT NULL AND r.keyword IS NOT NULL THEN 40
        WHEN r.normalized_payee IS NOT NULL AND r.keyword IS NOT NULL THEN 35
        WHEN r.vendor_party_id IS NOT NULL THEN 30
        WHEN r.normalized_payee IS NOT NULL THEN 25
        ELSE 10
      END DESC,
      r.priority ASC,
      r.evidence_count DESC,
      r.approved_at ASC NULLS LAST,
      r.id ASC
    LIMIT ${EXPENSE_CAT_RULES_MATCH_LIMIT}`.execute(ctx.trx);

  return rows.map((r) => ({
    id: r.id,
    vendorPartyId: r.canonical_vendor_party_id,
    normalizedPayee: r.normalized_payee,
    keyword: r.keyword,
    regime: r.regime,
    expenseAccountCode: r.expense_account_code,
    vatRateCode: r.vat_rate_code ?? null,
    costObject: toCostObject({
      cost_object_kind: r.cost_object_kind,
      cost_object_code: r.cost_object_code,
      cost_object_id: r.cost_object_id,
    }),
    status: r.status,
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
  const books = await booksOn(ctx, legalEntityId, date);
  const regime = regimeOf(books);
  const partyMap = await resolveOrgPartiesBatch(
    ctx,
    lines.map((l) => l.vendorPartyId),
    { allowMissing: true },
  );
  const canonicalLines = lines.map((l) => {
    const raw = l.vendorPartyId?.trim().toLowerCase();
    return raw && partyMap.has(raw) ? { ...l, vendorPartyId: partyMap.get(raw) ?? raw } : l;
  });
  const rules = await loadActiveRulesForLines(ctx, legalEntityId, books, regime, canonicalLines);
  return {
    regime,
    lines: applyExpenseRulesToDraftLines(rules, regime, canonicalLines, opts),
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
      { overwriteExisting: input.overwriteExisting ?? false },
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
    const books = await booksOn(ctx, legalEntityId, date);
    const regime = regimeOf(books);
    const minOccurrences = input.minOccurrences ?? EXPENSE_CAT_MIN_OCCURRENCES_DEFAULT;

    // Batch-resolve all referenced vendorPartyIds in one query (no N+1).
    const partyMap = await resolveOrgPartiesBatch(
      ctx,
      input.samples.map((s) => s.vendorPartyId),
    );
    const normalizedSamples = input.samples.map((sample) => {
      const raw = sample.vendorPartyId?.trim().toLowerCase();
      return { ...sample, vendorPartyId: raw ? (partyMap.get(raw) ?? null) : null };
    });

    const { candidates, skipped: omittedGroups } = detectCandidateExpenseRules(normalizedSamples, { minOccurrences });

    // Batch-load the entity's chart for every candidate account code once.
    const uniqueAccounts = [...new Set(candidates.map((c) => c.expenseAccountCode))];
    const chart = await chartAccounts(ctx, uniqueAccounts, { legalEntityId, date });

    const created: Array<{ id: string; expenseAccountCode: string; evidenceCount: number }> = [];
    const updatedPending: Array<{ id: string; evidenceCount: number }> = [];
    const skippedExisting: Array<{ id: string; status: string }> = [];
    const rejectedInvalidRegime: Array<{ expenseAccountCode: string; reason: string }> = [];

    for (const candidate of candidates) {
      if (isRevenueAccount(candidate.expenseAccountCode, regime)) {
        rejectedInvalidRegime.push({ expenseAccountCode: candidate.expenseAccountCode, reason: 'REVENUE_ACCOUNT_ON_EXPENSE_RULE' });
        continue;
      }
      const acct = chart.get(candidate.expenseAccountCode);
      if (!acct) {
        rejectedInvalidRegime.push({ expenseAccountCode: candidate.expenseAccountCode, reason: 'UNKNOWN_ACCOUNT' });
        continue;
      }
      if (!acct.active) {
        rejectedInvalidRegime.push({ expenseAccountCode: candidate.expenseAccountCode, reason: 'ACCOUNT_INACTIVE' });
        continue;
      }

      const found = await findExistingRuleForMatcher(ctx, legalEntityId, regime, candidate);
      if (found) {
        await reconcileExistingRule(ctx, found, candidate, updatedPending, skippedExisting, omittedGroups);
        continue;
      }

      const costObject = normalizeCostObjectTag(candidate.costObject);
      // Use literal constant matching expense_categorization_rule_match_uq index expression so PG arbiter inference succeeds (never bind $n).
      const insertRes = await sql<{ id: string }>`
        INSERT INTO ludy_finance.expense_categorization_rule (
          org_id, legal_entity_id, vendor_party_id, normalized_payee, keyword, match_label,
          regime, expense_account_code, vat_rate_code,
          cost_object_kind, cost_object_code, cost_object_id,
          status, priority, evidence_count, source_kind, source_refs,
          created_by, approved_by, approved_at, rejected_by, rejected_at, disabled_by, disabled_at
        )
        VALUES (
          ${ctx.orgId}, ${legalEntityId}, ${candidate.vendorPartyId}, ${candidate.normalizedPayee}, ${candidate.keyword}, ${candidate.matchLabel},
          ${regime}, ${candidate.expenseAccountCode}, ${candidate.vatRateCode},
          ${costObject?.kind ?? null}, ${costObject?.code ?? null}, ${costObject?.id ?? null},
          'pending_approval', ${EXPENSE_CAT_RULE_PRIORITY_DEFAULT}, ${candidate.evidenceCount}, 'correction_detected', ${JSON.stringify(candidate.sourceRefs)}::jsonb,
          ${ctx.actor.type === 'user' ? ctx.actor.userId : null}, NULL, NULL, NULL, NULL, NULL, NULL
        )
        ON CONFLICT (
          org_id,
          legal_entity_id,
          regime,
          COALESCE(vendor_party_id, '00000000-0000-0000-0000-000000000000'::uuid),
          COALESCE(normalized_payee, ''),
          COALESCE(keyword, '')
        )
        WHERE status IN ('pending_approval', 'active', 'disabled')
        DO NOTHING
        RETURNING id`.execute(ctx.trx);
      const inserted = insertRes.rows[0];
      if (!inserted) {
        // Concurrent insert won the race: re-read the winning row and reconcile target/evidence cleanly.
        const winner = await findExistingRuleForMatcher(ctx, legalEntityId, regime, candidate);
        if (winner) {
          await reconcileExistingRule(ctx, winner, candidate, updatedPending, skippedExisting, omittedGroups);
        }
        continue;
      }

      created.push({
        id: inserted.id,
        expenseAccountCode: candidate.expenseAccountCode,
        evidenceCount: candidate.evidenceCount,
      });
    }

    const skippedConflictCount = countSkippedConflicts(omittedGroups);

    ctx.audit({
      legalEntityId,
      regime,
      minOccurrences,
      sampleCount: input.samples.length,
      createdCount: created.length,
      updatedPendingCount: updatedPending.length,
      skippedConflictCount,
      rejectedInvalidRegimeCount: rejectedInvalidRegime.length,
    });

    return {
      legalEntityId,
      regime,
      created,
      updatedPending,
      skippedExisting,
      skipped: omittedGroups,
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
    const partyMap = await resolveOrgPartiesBatch(ctx, [input.vendorPartyId]);
    const rawParty = input.vendorPartyId?.trim().toLowerCase();
    const vendorPartyId = rawParty ? (partyMap.get(rawParty) ?? null) : null;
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
          rejected_by: null,
          rejected_at: null,
          disabled_by: null,
          disabled_at: null,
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
      .forUpdate()
      .executeTakeFirst();
    if (!rule) throw new DomainError('RULE_NOT_FOUND', 404, 'Không tìm thấy quy tắc chi phí');
    if (rule.status === 'rejected') {
      throw new DomainError('RULE_ALREADY_REJECTED', 409, 'Quy tắc đã bị từ chối; hãy tạo quy tắc mới nếu cần');
    }
    if (rule.status === 'active') {
      throw new DomainError('RULE_ALREADY_ACTIVE', 409, 'Quy tắc đã được duyệt và đang hoạt động');
    }
    if (rule.status !== 'pending_approval') {
      throw new DomainError('RULE_NOT_PENDING', 409, 'Chỉ duyệt được quy tắc đang chờ duyệt');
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
    const updated = await ctx.trx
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
      .where('status', '=', 'pending_approval')
      .returning('id')
      .executeTakeFirst();
    if (!updated) {
      throw new DomainError('RULE_STATE_CHANGED', 409, 'Trạng thái quy tắc đã thay đổi; vui lòng tải lại');
    }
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
    const rule = await ctx.trx
      .selectFrom('ludy_finance.expense_categorization_rule')
      .select(['id', 'legal_entity_id', 'regime', 'expense_account_code', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!rule) throw new DomainError('RULE_NOT_FOUND', 404, 'Không tìm thấy quy tắc chi phí');
    if (rule.status === 'rejected') {
      throw new DomainError('RULE_ALREADY_REJECTED', 409, 'Quy tắc đã bị từ chối; hãy tạo quy tắc mới nếu cần');
    }
    if (rule.status !== 'pending_approval') {
      throw new DomainError('RULE_NOT_FOUND_OR_ACTIVE', 409, 'Chỉ từ chối được quy tắc đang chờ duyệt');
    }
    const updated = await ctx.trx
      .updateTable('ludy_finance.expense_categorization_rule')
      .set({
        status: 'rejected',
        rejected_by: userId,
        rejected_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', rule.id)
      .where('status', '=', 'pending_approval')
      .returning(['id', 'legal_entity_id', 'regime', 'expense_account_code'])
      .executeTakeFirst();
    if (!updated) {
      throw new DomainError('RULE_STATE_CHANGED', 409, 'Trạng thái quy tắc đã thay đổi; vui lòng tải lại');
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
      .forUpdate()
      .executeTakeFirst();
    if (!rule) throw new DomainError('RULE_NOT_FOUND', 404, 'Không tìm thấy quy tắc chi phí');
    if (rule.status === 'rejected') {
      throw new DomainError('RULE_ALREADY_REJECTED', 409, 'Quy tắc đã bị từ chối không thể bật hoặc tắt');
    }
    if (input.enabled) {
      if (rule.status === 'pending_approval' || !rule.approved_by || !rule.approved_at) {
        throw new DomainError('RULE_APPROVAL_REQUIRED', 409, 'Quy tắc chưa được phê duyệt; hãy duyệt quy tắc trước khi bật');
      }
      if (rule.status === 'active') {
        return { id: rule.id, status: 'active' as const };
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
      const updated = await ctx.trx
        .updateTable('ludy_finance.expense_categorization_rule')
        .set({
          status: 'active',
          disabled_by: null,
          disabled_at: null,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', rule.id)
        .where('status', '=', 'disabled')
        .returning('id')
        .executeTakeFirst();
      if (!updated) {
        throw new DomainError('RULE_STATE_CHANGED', 409, 'Trạng thái quy tắc đã thay đổi; vui lòng tải lại');
      }
      ctx.audit({ ruleId: rule.id, legalEntityId: rule.legal_entity_id, status: 'active', actorId: userId });
      return { id: rule.id, status: 'active' as const };
    }
    if (rule.status === 'pending_approval') {
      throw new DomainError('RULE_APPROVAL_REQUIRED', 409, 'Quy tắc đang chờ duyệt; hãy dùng thao tác từ chối thay vì tắt');
    }
    if (rule.status === 'disabled') {
      return { id: rule.id, status: 'disabled' as const };
    }
    const updated = await ctx.trx
      .updateTable('ludy_finance.expense_categorization_rule')
      .set({
        status: 'disabled',
        disabled_by: userId,
        disabled_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', rule.id)
      .where('status', '=', 'active')
      .returning('id')
      .executeTakeFirst();
    if (!updated) {
      throw new DomainError('RULE_STATE_CHANGED', 409, 'Trạng thái quy tắc đã thay đổi; vui lòng tải lại');
    }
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
    requireHumanUser(ctx);
    const rule = await ctx.trx
      .selectFrom('ludy_finance.expense_categorization_rule')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();
    if (!rule) throw new DomainError('RULE_NOT_FOUND', 404, 'Không tìm thấy quy tắc chi phí');
    if (rule.status === 'rejected') {
      throw new DomainError('RULE_ALREADY_REJECTED', 409, 'Quy tắc đã bị từ chối không thể thay đổi thứ tự ưu tiên');
    }
    const updated = await ctx.trx
      .updateTable('ludy_finance.expense_categorization_rule')
      .set({
        priority: input.priority,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', rule.id)
      .where('status', '!=', 'rejected')
      .returning(['id', 'legal_entity_id', 'priority'])
      .executeTakeFirst();
    if (!updated) {
      throw new DomainError('RULE_STATE_CHANGED', 409, 'Trạng thái quy tắc đã thay đổi; vui lòng tải lại');
    }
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
    requireHumanUser(ctx);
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
