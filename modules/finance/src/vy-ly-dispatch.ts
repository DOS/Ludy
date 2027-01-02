// SPDX-License-Identifier: AGPL-3.0-only
// Wave 31-3 Vy -> Ly autonomous action-proposal dispatch (#13376):
// - finance.vy_ly.readiness (R0 query): checks org_coworker_entitlement ('finance'), finance app state,
//   and 4-level finance AI kill switch; returns actionable status + read-only LY_FINANCE_TOOL_NAMES catalog.
// - finance.vy_ly.dispatch (R1 command, owner/admin or legal-entity finance.vat.file for month-end close only):
//   strictly verifies Ly is hired/enabled for the org (fail-closed LY_NOT_HIRED / LY_DISABLED), validates
//   legal entity scope, locked period / closed fiscal year, tainted AI-supplied IDs and decimal.js amounts,
//   enforces idempotent dispatch keys, and produces UNPOSTED/UNSENT drafts ONLY:
//     1. month_end_close_pack -> delegates to Wave 31-1 finance.close.autopilot_prepare
//     2. ar_reminder_drafts -> tainted ludy_kernel.proposal draft (zero Email/Zalo/SMS send)
//     3. ap_payout_batch_draft -> tainted ludy_kernel.proposal draft (zero bank transfer/ledger post)
//     4. tax_risk_audit_brief -> delegates to finance.tax_risk_audit (zero ledger post/send)
//     5. recurring_expense_draft_pack -> delegates to finance.recurring_expense variance (zero ledger post/transfer)
//     6. vat_tie_audit_brief -> reads finance.vat.period + finance.vat.ledger_tie (zero ledger post/send)
//     7. bank_unmatched_triage_pack -> unmatched open bank lines + TT133/TT99 suggestions (zero ledger post/transfer)
//     8. books_health_and_unusual_entries_pack -> reads finance.books_health.summary + finance.unusual_entries.list (zero post/send/auto-review-mark)
//     9. bad_debt_and_cash_forecast_pack -> reads finance.bad_debt.provision (reuses provisionBalance) + finance.cash_forecast (zero post/send/transfer)
//    10. cit_evidence_and_expense_variance_pack -> reads evaluateCitExpenseEvidencePeriod + financeExpenseVariance (zero post/send/transfer)
//    11. working_capital_and_inventory_health_pack -> reads financeWorkingCapitalWorkbench + financeInventoryHealthWorkbench (zero post/send/transfer)
//    12. tax_filing_and_purchase_reconcile_pack -> reads collectMissing/reconcilePeriod + financeCitEstimate + loadFctPeriodExposure + tax_filing_receipt (zero post/send/file)
//    13. close_intelligence_and_cap_guard_pack -> reads computeVarianceMemo + computeCashflowTaxTrends + computeCloseSummaryDraft + financeCapitalizationGuard + evaluateTbSupportingRollForwardPeriod + stockCloseCheck (zero post/send/file)
//    14. reconciliation_requests_and_sync_health_pack -> read-only aggregate SQL over balance_confirmation_request, document_request/item, einvoice_notice (VN-only), and misa_amis_push (zero PII/free-text, zero post/send/file/push)
// - finance.vy_ly.draft_acknowledge (R3 proposal command, owner/admin, four-eyes, fresh step-up):
//   records human review/acknowledgment only. ZERO ledger posting, ZERO outbound send, ZERO bank transfer.
// - executeVyLyReadTool: strictly read-only LY_FINANCE_TOOLS wrapper gated on Ly hired/enabled readiness
//   (never revives any Ly chat endpoint; Vy remains the sole conversational interface per DESIGN.md 1.1).
import { createHash, timingSafeEqual } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import { createPiiShield, deterministicTaxRiskExplanationFallback, type PiiShield } from '@ludy/agent';
import type { MemberRole } from '@ludy/db';
import { eligibleApprovers } from '@ludy/kernel';
import {
  ACCOUNTING_STANDARD_META,
  CIT_EVIDENCE_CATEGORY_VALUES,
  CLOSE_AUTOPILOT_PACK_VERSION,
  RECEIVABLE_REVIEW_BANDS,
  TAX_FILING_RETURN_KIND_VALUES,
  VY_LY_BOOKS_HEALTH_CHECKS_MAX,
  VY_LY_CASH_SHORTFALL_WEEKS_MAX,
  VY_LY_DISPATCH_COMMAND,
  VY_LY_DRAFT_ACK_COMMAND,
  VY_LY_DRAFT_PROPOSAL_KIND,
  VY_LY_EXPENSE_VARIANCE_ITEMS_MAX,
  VY_LY_NOTE_MAX_CHARS,
  VY_LY_READINESS_QUERY,
  VY_LY_TB_ATTENTION_MAX,
  VY_LY_TAX_RISK_ITEMS_MAX,
  VY_LY_UNUSUAL_ENTRIES_ITEMS_MAX,
  VY_LY_VARIANCE_FLAGGED_MAX,
  VY_LY_VAT_FLAGGED_ITEMS_MAX,
  fiscalYearOfDate,
  zApprovedCall,
  zVyLyDispatchInput,
  zVyLyDispatchKey,
  zVyLyDispatchResult,
  zVyLyDraftAckPayload,
  zVyLyReadinessResult,
  type BankAccountSuggestRead,
  type FinanceCloseAutopilotPrepareResult,
  type VyLyApPayoutDraftItem,
  type VyLyArReminderDraftItem,
  type VyLyBadDebtBucketItem,
  type VyLyBankUnmatchedTriageItem,
  type VyLyBooksHealthCheckItem,
  type VyLyCashShortfallWeekItem,
  type VyLyCitEvidenceCategoryCountItem,
  type VyLyDispatchInput,
  type VyLyDispatchResult,
  type VyLyDraftAckPayload,
  type VyLyExpenseVarianceBriefItem,
  type VyLyReadinessResult,
  type VyLyReadinessStatus,
  type VyLyRecurringExpenseDraftItem,
  type VyLyTaxFilingReceiptStatusItem,
  type VyLyTaxRiskFindingBriefItem,
  type VyLyTbAttentionAccountItem,
  type VyLyUnusualEntryBriefItem,
  type VyLyVarianceMemoFlaggedItem,
  type VyLyVatFlaggedInvoiceItem,
  zId,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  hasFreshMfa,
  type CommandContext,
  type QueryContext,
  type UserActor,
} from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { badDebtProvision } from './bad-debt-provision.ts';
import { suggestBankLineAccountFromMatch, type BankAccountSuggestCache } from './bank-account-suggest.ts';
import { BANK_LINE_PENDING_COMMANDS, findBankLines, lineMatchesFor, readParties } from './bank-match.ts';
import { openBankLine } from './bank-open-line.ts';
import { loadBankReconciliationSummary, reconciliationBrief } from './bank-reconciliation.ts';
import { orgLocale } from './book-currency.ts';
import { financeBooksHealthSummary } from './books-health.ts';
import { financeCapitalizationGuard } from './capitalization-guard-query.ts';
import { financeCashForecast } from './cash-forecast.ts';
import { financeCitEstimate } from './cit-estimate.ts';
import { evaluateCitExpenseEvidencePeriod } from './cit-expense-evidence.ts';
import {
  computeCashflowTaxTrends,
  computeCloseSummaryDraft,
  computeVarianceMemo,
} from './close-intelligence.ts';
import { readCollectionSetting } from './collection-settings.ts';
import { dailyDisbursementSpent, getOrgDisbursementPolicy, vietnamToday } from './disbursement.ts';
import { badDebtAccountsFor } from './domain/bad-debt-provision.ts';
import {
  suggestDisbursementBatch,
  type DisbursementCandidate,
} from './domain/disbursement-advisor.ts';
import { ledgerPeriod } from './domain/ledger-reports.ts';
import { canonical } from './domain/money.ts';
import { lockCovers, monthBounds } from './domain/month-close.ts';
import { invoicesForStage, noticeLevel, totalOf, type NoticeLevel } from './domain/payment-reminder.ts';
import { REFERENCE_PERCENT } from './domain/receivable-review.ts';
import {
  TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES,
  TAX_FILING_RECEIPT_MAX_BYTES,
  resolveTaxFilingLifecycle,
} from './domain/tax-filing-receipt.ts';
import { vatPeriod, vatPeriodOf } from './domain/vat-return.ts';
import { financeExpenseVariance } from './expense-variance.ts';
import { loadFctPeriodExposure } from './fct.ts';
import { fiscalYearEndMonthForPeriod, readFiscalYearEndMonth } from './fiscal-year.ts';
import { financeInventoryHealthWorkbench } from './inventory-health.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { collectMissing } from './missing-invoices.ts';
import {
  LY_FINANCE_TOOL_NAMES,
  executeLyFinanceTool,
  isFinanceAiKillSwitchStopped,
  type LyFinanceQueryRunner,
  type LyFinanceToolExecutionResult,
  type LyFinanceToolName,
} from './ly-ops-tools.ts';
import { invoiceKey, loadCustomers, receivableAccountPrefix } from './payment-reminders.ts';
import { databaseToday, monthOf, periodLockedThrough } from './period-lock.ts';
import { reconcilePeriod } from './portal-list.ts';
import { financeRecurringExpenseTemplatesListQuery } from './recurring-expenses.ts';
import { effectiveBooksRegime } from './statements-regime.ts';
import { stockCloseCheck } from './stock-close-check.ts';
import { evaluateTbSupportingRollForwardPeriod } from './tax-audit-dossier.ts';
import { financeTaxRiskAuditPeriod } from './tax-risk-audit.ts';
import { financeUnusualEntriesQuery } from './unusual-entries.ts';
import { vatLedgerTieQuery, vatPeriodQuery } from './vat.ts';
import { financeWorkingCapitalWorkbench } from './working-capital.ts';
import { isClosed } from './year-closed.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const PREPARERS: readonly MemberRole[] = ['owner', 'admin'];
const SUPPLIER_PAYMENT_COMMAND = 'finance.supplier_payment.record' as const;

const LY_ACTION_HINT_UNHIRED_VI =
  'Ly (đồng nghiệp Kế toán) chưa được thuê cho tổ chức này. Quản trị viên có thể thuê Ly trong Cài đặt -> Đồng nghiệp AI trước khi Vy giao việc.';
const LY_ACTION_HINT_UNHIRED_EN =
  'Ly (finance coworker) is not hired for this organization. An admin can hire Ly in Settings -> AI Coworkers before Vy dispatches finance tasks.';
const LY_ACTION_HINT_DISABLED_VI =
  'Ly hoặc ứng dụng Kế toán đang tạm tắt cho tổ chức này. Quản trị viên có thể bật lại trong Cài đặt -> Đồng nghiệp AI và Cài đặt -> Ứng dụng.';
const LY_ACTION_HINT_DISABLED_EN =
  'Ly or the Accounting app is currently disabled for this organization. An admin can re-enable it in Settings -> AI Coworkers and Settings -> Apps.';
const LY_ACTION_HINT_ACTIVE_VI =
  'Ly đang sẵn sàng nhận tác vụ nháp do Vy điều phối; mọi bản nháp đều cần người phụ trách duyệt.';
const LY_ACTION_HINT_ACTIVE_EN =
  'Ly is ready to receive draft-only tasks dispatched by Vy; every draft requires human approval.';

interface LyReadinessSnapshot {
  readonly readiness: VyLyReadinessStatus;
  readonly appEnabled: boolean;
  readonly billingEntitled: boolean;
  readonly killSwitched: boolean;
}

export async function checkLyHiredReadiness(
  ctx: Pick<QueryContext | CommandContext, 'orgId' | 'trx' | 'installed' | 'appEnabled'>,
  userId: string,
): Promise<LyReadinessSnapshot> {
  const [entRow, killSwitched] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_kernel.org_coworker_entitlement')
      .select(['status', 'billing_entitled', 'billing_disabled', 'removal_pending'])
      .where('org_id', '=', ctx.orgId)
      .where('coworker_key', '=', 'finance')
      .executeTakeFirst(),
    isFinanceAiKillSwitchStopped(ctx, userId),
  ]);

  let appEnabled: boolean;
  if (ctx.appEnabled) {
    appEnabled = await ctx.appEnabled('finance');
  } else {
    const tenantRow = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['apps_off'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const appsOff = new Set<string>(tenantRow?.apps_off ?? []);
    appEnabled = ctx.installed('finance') && !appsOff.has('finance');
  }

  const billingEntitled = entRow?.billing_entitled === true;
  let readiness: VyLyReadinessStatus;
  if (!entRow) {
    readiness = 'unhired';
  } else if (
    entRow.status !== 'active' ||
    entRow.billing_disabled === true ||
    entRow.removal_pending === true
  ) {
    readiness = 'disabled';
  } else if (!entRow.billing_entitled) {
    readiness = 'unhired';
  } else if (!appEnabled) {
    readiness = 'disabled';
  } else {
    readiness = 'active';
  }

  return {
    readiness,
    appEnabled,
    billingEntitled,
    killSwitched,
  };
}

export async function assertLyHiredForDispatch(
  ctx: Pick<QueryContext | CommandContext, 'orgId' | 'trx' | 'installed' | 'appEnabled'>,
  userId: string,
): Promise<LyReadinessSnapshot> {
  const state = await checkLyHiredReadiness(ctx, userId);
  if (state.readiness === 'unhired') {
    throw new DomainError('LY_NOT_HIRED', 403, LY_ACTION_HINT_UNHIRED_VI);
  }
  if (state.readiness === 'disabled') {
    throw new DomainError('LY_DISABLED', 403, LY_ACTION_HINT_DISABLED_VI);
  }
  return state;
}

export function sanitizeDraftNote(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const stripped = raw
    .replace(/\p{Cf}+/gu, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/\u2014/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped.length > 0 ? stripped.slice(0, VY_LY_NOTE_MAX_CHARS) : null;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function computeVyLyDispatchRequestHash(
  legalEntityId: string,
  input: VyLyDispatchInput,
): string {
  const normalized =
    input.kind === 'month_end_close_pack'
      ? {
          kind: input.kind,
          legalEntityId: legalEntityId.toLowerCase(),
          month: input.month,
          packVersion: input.packVersion ?? CLOSE_AUTOPILOT_PACK_VERSION,
          includeSteps: input.includeSteps ? [...input.includeSteps].sort() : null,
        }
      : input.kind === 'tax_risk_audit_brief'
        ? {
            kind: input.kind,
            legalEntityId: legalEntityId.toLowerCase(),
            month: input.month,
            lang: input.lang ?? 'vi',
          }
        : input.kind === 'recurring_expense_draft_pack'
          ? {
              kind: input.kind,
              legalEntityId: legalEntityId.toLowerCase(),
              month: input.month,
              maxTemplates: input.maxTemplates,
            }
          : input.kind === 'vat_tie_audit_brief'
            ? {
                kind: input.kind,
                legalEntityId: legalEntityId.toLowerCase(),
                period: input.period,
                lang: input.lang ?? 'vi',
              }
            : input.kind === 'bank_unmatched_triage_pack'
              ? {
                  kind: input.kind,
                  legalEntityId: legalEntityId.toLowerCase(),
                  bankAccount: input.bankAccount ?? null,
                  asOfDate: input.asOfDate ?? null,
                  maxLines: input.maxLines,
                }
              : input.kind === 'books_health_and_unusual_entries_pack'
                ? {
                    kind: input.kind,
                    legalEntityId: legalEntityId.toLowerCase(),
                    month: input.month,
                    lang: input.lang ?? 'vi',
                  }
                : input.kind === 'bad_debt_and_cash_forecast_pack'
                  ? {
                      kind: input.kind,
                      legalEntityId: legalEntityId.toLowerCase(),
                      asOfDate: input.asOfDate ?? null,
                      includeTaxEstimates: input.includeTaxEstimates ?? true,
                      lang: input.lang ?? 'vi',
                    }
                  : input.kind === 'cit_evidence_and_expense_variance_pack'
                    ? {
                        kind: input.kind,
                        legalEntityId: legalEntityId.toLowerCase(),
                        period: input.period,
                        lang: input.lang ?? 'vi',
                      }
                    : input.kind === 'working_capital_and_inventory_health_pack'
                      ? {
                          kind: input.kind,
                          legalEntityId: legalEntityId.toLowerCase(),
                          period: input.period ?? null,
                          asOfDate: input.asOfDate ?? null,
                          lang: input.lang ?? 'vi',
                        }
                      : input.kind === 'tax_filing_and_purchase_reconcile_pack'
                        ? {
                            kind: input.kind,
                            legalEntityId: legalEntityId.toLowerCase(),
                            period: input.period,
                            lang: input.lang ?? 'vi',
                          }
                      : input.kind === 'close_intelligence_and_cap_guard_pack'
                        ? {
                            kind: input.kind,
                            legalEntityId: legalEntityId.toLowerCase(),
                            month: input.month,
                            lookbackMonths: input.lookbackMonths ?? 6,
                            lang: input.lang ?? 'vi',
                          }
                      : input.kind === 'reconciliation_requests_and_sync_health_pack'
                        ? {
                            kind: input.kind,
                            legalEntityId: legalEntityId.toLowerCase(),
                            lang: input.lang ?? 'vi',
                          }
                    : input.kind === 'ar_reminder_drafts'
            ? {
                kind: input.kind,
                legalEntityId: legalEntityId.toLowerCase(),
                stage: input.stage,
                asOfDate: input.asOfDate ?? null,
                maxCustomers: input.maxCustomers,
                candidates: input.candidates
                  ? [...input.candidates]
                      .map((c) => ({
                        partyId: c.partyId.toLowerCase(),
                        expectedTotal: c.expectedTotal ?? null,
                        note: sanitizeDraftNote(c.note),
                      }))
                      .sort((a, b) => a.partyId.localeCompare(b.partyId))
                  : null,
              }
            : {
                kind: input.kind,
                legalEntityId: legalEntityId.toLowerCase(),
                asOfDate: input.asOfDate ?? null,
                maxItems: input.maxItems,
                candidates: input.candidates
                  ? [...input.candidates]
                      .map((c) => ({
                        supplierPaymentId: c.supplierPaymentId?.toLowerCase() ?? null,
                        purchaseDocumentId: c.purchaseDocumentId?.toLowerCase() ?? null,
                        expectedAmount: c.expectedAmount ?? null,
                      }))
                      .sort((a, b) =>
                        `${a.supplierPaymentId ?? ''}:${a.purchaseDocumentId ?? ''}`.localeCompare(
                          `${b.supplierPaymentId ?? ''}:${b.purchaseDocumentId ?? ''}`,
                        ),
                      )
                  : null,
              };
  return createHash('sha256').update(canonicalJson(normalized), 'utf8').digest('hex');
}

function sumDecimalStrings(amounts: readonly string[]): string {
  let acc = money('0');
  for (const amount of amounts) {
    acc = acc.plus(money(amount));
  }
  return acc.toFixed();
}

async function assertPeriodOpenForDraft(
  ctx: CommandContext,
  legalEntityId: string,
  effectiveDate: string,
): Promise<void> {
  const lockedThrough = await periodLockedThrough(ctx, legalEntityId);
  if (lockCovers(lockedThrough, monthBounds(monthOf(effectiveDate)))) {
    throw new DomainError(
      'PERIOD_LOCKED',
      409,
      'Kỳ kế toán này đã khóa sổ; không thể tạo đề xuất nháp trong kỳ đã khóa',
    );
  }
  const fyEndMonth = await readFiscalYearEndMonth(ctx, legalEntityId);
  const fiscalYear = fiscalYearOfDate(effectiveDate, fyEndMonth);
  if (await isClosed(ctx, fiscalYear, legalEntityId, fyEndMonth)) {
    throw new DomainError(
      'PERIOD_CLOSED',
      409,
      'Năm tài chính này đã đóng sổ; không thể tạo đề xuất nháp',
    );
  }
}

async function lockDispatchSlot(
  ctx: CommandContext,
  legalEntityId: string,
  kind: VyLyDispatchInput['kind'],
  idempotencyKey: string,
): Promise<void> {
  const key = `finance.vy_ly_dispatch:${ctx.orgId}:${legalEntityId}:${kind}:${idempotencyKey}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(
    ctx.trx,
  );
}

interface ExistingDraftProposalRow {
  id: string;
  payload: unknown;
}

type VyLyDraftProposalType =
  | 'ar_reminder_drafts'
  | 'ap_payout_batch_draft'
  | 'tax_risk_audit_brief'
  | 'recurring_expense_draft_pack'
  | 'vat_tie_audit_brief'
  | 'bank_unmatched_triage_pack'
  | 'books_health_and_unusual_entries_pack'
  | 'bad_debt_and_cash_forecast_pack'
  | 'cit_evidence_and_expense_variance_pack'
  | 'working_capital_and_inventory_health_pack'
  | 'tax_filing_and_purchase_reconcile_pack'
  | 'close_intelligence_and_cap_guard_pack'
  | 'reconciliation_requests_and_sync_health_pack';

async function findExistingDraftProposal(
  ctx: CommandContext,
  legalEntityId: string,
  draftType: VyLyDraftProposalType,
  dispatchKey: string,
): Promise<ExistingDraftProposalRow | undefined> {
  return ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select(['id', 'payload'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('kind', '=', VY_LY_DRAFT_PROPOSAL_KIND)
    .where('command', '=', VY_LY_DRAFT_ACK_COMMAND)
    .where('status', 'in', ['pending', 'approved', 'executed'])
    .where(sql<string>`payload ->> 'draftType'`, '=', draftType)
    .where(sql<string>`payload ->> 'dispatchKey'`, '=', dispatchKey)
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst();
}

function reuseResultFromProposal(
  kind: VyLyDraftProposalType,
  legalEntityId: string,
  idempotencyKey: string,
  requestHash: string,
  existing: ExistingDraftProposalRow,
): VyLyDispatchResult {
  const parsed = zVyLyDraftAckPayload.safeParse(existing.payload);
  if (!parsed.success || parsed.data.dispatchRequestHash !== requestHash) {
    throw new DomainError(
      'IDEMPOTENCY_CONFLICT',
      409,
      'Khóa idempotency này đã được dùng cho một yêu cầu điều phối khác',
    );
  }
  return zVyLyDispatchResult.parse({
    kind,
    status: 'reused',
    legalEntityId,
    idempotencyKey,
    packKey: null,
    currency: parsed.data.currency,
    itemCount: parsed.data.itemCount,
    totalAmount: parsed.data.totalAmount,
    createdProposalIds: [],
    reusedProposalIds: [existing.id],
    skippedCount: 0,
    failedCount: 0,
    postedEntriesCreated: 0,
    outboundSendsCreated: 0,
    bankTransfersCreated: 0,
    requiresHumanApproval: true,
    tainted: true,
  });
}

async function handleMonthEndCloseDispatch(
  ctx: CommandContext,
  legalEntityId: string,
  input: Extract<VyLyDispatchInput, { kind: 'month_end_close_pack' }>,
): Promise<VyLyDispatchResult> {
  const packVersion = input.packVersion ?? CLOSE_AUTOPILOT_PACK_VERSION;
  const res = await ctx.run<FinanceCloseAutopilotPrepareResult>('finance.close.autopilot_prepare', {
    month: input.month,
    legalEntityId,
    packVersion,
    ...(input.includeSteps ? { includeSteps: input.includeSteps } : {}),
  });

  const createdIds = res.created.map((item) => item.proposalId);
  const reusedIds = res.reused.map((item) => item.proposalId);
  const totalAmount = sumDecimalStrings([
    ...res.created.map((item) => item.amount),
    ...res.reused.map((item) => item.amount),
  ]);
  const status = createdIds.length > 0 ? 'prepared' : reusedIds.length > 0 ? 'reused' : 'empty';

  ctx.audit({
    dispatch_kind: 'month_end_close_pack',
    legal_entity_id: legalEntityId,
    dispatch_key: input.idempotencyKey,
    month: input.month,
    pack_key: res.packKey,
    status,
    created_count: createdIds.length,
    reused_count: reusedIds.length,
    posted_entries_created: 0,
    outbound_sends_created: 0,
    bank_transfers_created: 0,
    tainted: Boolean(input.taintedAiInput),
  });

  return zVyLyDispatchResult.parse({
    kind: 'month_end_close_pack',
    status,
    legalEntityId,
    idempotencyKey: input.idempotencyKey,
    packKey: res.packKey,
    currency: res.currency,
    itemCount: createdIds.length + reusedIds.length,
    totalAmount,
    createdProposalIds: createdIds,
    reusedProposalIds: reusedIds,
    skippedCount: res.skipped.length,
    failedCount: res.failed.length,
    postedEntriesCreated: 0,
    outboundSendsCreated: 0,
    bankTransfersCreated: 0,
    requiresHumanApproval: true,
    tainted: Boolean(input.taintedAiInput),
  });
}

async function handleArReminderDraftsDispatch(
  ctx: CommandContext,
  legalEntityId: string,
  input: Extract<VyLyDispatchInput, { kind: 'ar_reminder_drafts' }>,
  requestHash: string,
): Promise<VyLyDispatchResult> {
  if (ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới điều phối được bản nháp nhắc thu nợ',
    );
  }
  const effectiveDate = input.asOfDate ?? (await databaseToday(ctx.trx));
  await assertPeriodOpenForDraft(ctx, legalEntityId, effectiveDate);

  const existing = await findExistingDraftProposal(
    ctx,
    legalEntityId,
    'ar_reminder_drafts',
    input.idempotencyKey,
  );
  if (existing) {
    return reuseResultFromProposal(
      'ar_reminder_drafts',
      legalEntityId,
      input.idempotencyKey,
      requestHash,
      existing,
    );
  }

  const locale = await orgLocale(ctx);
  const currency = locale.baseCurrency.trim().toUpperCase();
  const orgSetting = await readCollectionSetting(ctx);
  const accountPrefix = await receivableAccountPrefix(ctx, legalEntityId, effectiveDate);
  const items: VyLyArReminderDraftItem[] = [];

  if (input.candidates && input.candidates.length > 0) {
    const seenIds = new Set<string>();
    const requestedIds: string[] = [];
    for (const candidate of input.candidates) {
      const id = candidate.partyId.toLowerCase();
      if (seenIds.has(id)) {
        throw new DomainError('DUPLICATE_CANDIDATE', 400, 'Danh sách khách hàng nhắc nợ bị trùng lặp');
      }
      seenIds.add(id);
      requestedIds.push(id);
    }

    const partyRows = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'duplicate_of'])
      .where('org_id', '=', ctx.orgId)
      .where(sql<boolean>`id = ANY(${sql.val(requestedIds)}::uuid[])`)
      .execute();
    const keptByRequested = new Map<string, string>();
    for (const row of partyRows) {
      keptByRequested.set(row.id.toLowerCase(), (row.duplicate_of ?? row.id).toLowerCase());
    }

    const AR_INVOICES_LIMIT = 2000;
    const arSeen = { documents: 0 };
    const customers = await loadCustomers(ctx, legalEntityId, effectiveDate, requestedIds, {
      accountPrefix,
      entriesTo: effectiveDate,
      documents: AR_INVOICES_LIMIT,
      seen: arSeen,
    });
    if (arSeen.documents > AR_INVOICES_LIMIT) {
      throw new DomainError(
        'AR_INVOICE_LIMIT_EXCEEDED',
        422,
        'Số hóa đơn của các khách hàng được chọn vượt giới hạn 2.000 hóa đơn; vui lòng thu hẹp danh sách khách hàng trước khi tạo nháp nhắc nợ',
      );
    }
    const byParty = new Map(customers.map((c) => [c.partyId.toLowerCase(), c]));
    const matchedGroups = new Set<string>();

    for (const candidate of input.candidates) {
      const requestedId = candidate.partyId.toLowerCase();
      const keptId = keptByRequested.get(requestedId);
      if (!keptId) {
        throw new DomainError(
          'INVALID_AI_CANDIDATE',
          422,
          'Đề xuất chứa khách hàng không hợp lệ hoặc không thuộc tổ chức/pháp nhân này',
        );
      }
      if (matchedGroups.has(keptId)) {
        throw new DomainError('DUPLICATE_CANDIDATE', 400, 'Danh sách khách hàng nhắc nợ bị trùng lặp sau khi gộp đối tác');
      }
      matchedGroups.add(keptId);

      const customer = byParty.get(keptId);
      if (!customer || customer.paused || customer.stage !== input.stage) {
        throw new DomainError(
          'INVALID_AI_CANDIDATE',
          422,
          'Khách hàng được đề xuất không có công nợ đủ điều kiện nhắc, không khớp giai đoạn nhắc đang bật, hoặc đang tạm dừng',
        );
      }
      const stageInvoices = invoicesForStage(customer.receivable, input.stage, orgSetting.preDueDays);
      if (stageInvoices.length === 0) {
        throw new DomainError(
          'INVALID_AI_CANDIDATE',
          422,
          'Khách hàng được đề xuất không có hóa đơn phù hợp với mức nhắc đã chọn',
        );
      }
      const total = money(totalOf(stageInvoices)).toFixed();
      if (candidate.expectedTotal !== undefined && !money(candidate.expectedTotal).equals(money(total))) {
        throw new DomainError(
          'AI_AMOUNT_MISMATCH',
          422,
          'Số tiền đề xuất không khớp với sổ công nợ hiện tại',
        );
      }
      const level = ((input.stage === 'overdue' ? noticeLevel(stageInvoices) : 1) || 1) as NoticeLevel;
      items.push({
        partyId: customer.partyId,
        stage: input.stage,
        level,
        invoiceCount: stageInvoices.length,
        invoiceKey: invoiceKey(stageInvoices),
        total,
        currency,
        note: sanitizeDraftNote(candidate.note),
      });
    }
  } else {
    const AR_INVOICES_LIMIT = 2000;
    const AR_AUTO_SELECT_TOTAL_INVOICES_LIMIT = 4000;
    const AR_AUTO_SELECT_MAX_PAGES = 10;
    const pageSize = Math.min(200, Math.max(input.maxCustomers * 4, 50));

    type UnpausedCustomerRow = { party_id: string; balance: string };
    type EligibleEntry = {
      customer: Awaited<ReturnType<typeof loadCustomers>>[number];
      stageInvoices: ReturnType<typeof invoicesForStage>;
      maxOverdue: number;
    };

    const collected: EligibleEntry[] = [];
    let cursorBalance: string | null = null;
    let cursorPartyId: string | null = null;
    let totalInvoiceRowsSeen = 0;
    let scanTruncated = false;

    for (let page = 0; page < AR_AUTO_SELECT_MAX_PAGES; page++) {
      // Exclude paused customers (including duplicate-merged parties) in SQL BEFORE applying the batch LIMIT,
      // and paginate by NUMERIC balance descending + party_id ascending using decimal-string keyset cursors.
      const pageResult: { rows: UnpausedCustomerRow[] } = await sql<UnpausedCustomerRow>`
        WITH paused_kept AS (
          SELECT DISTINCT coalesce(p.duplicate_of, p.id) AS party_id
          FROM ludy_finance.customer_collection AS c
          INNER JOIN ludy_kernel.party AS p
            ON p.org_id = c.org_id AND p.id = c.party_id
          WHERE c.org_id = ${ctx.orgId}::uuid
            AND c.paused_until >= ${effectiveDate}::date
        ),
        kept AS (
          SELECT coalesce(x.duplicate_of, x.id) AS party_id,
                 sum(l.debit - l.credit) AS balance
          FROM ludy_finance.journal_line AS l
          INNER JOIN ludy_kernel.party AS x
            ON x.org_id = l.org_id AND x.id = l.party_id
          INNER JOIN ludy_finance.journal_entry AS je
            ON je.org_id = l.org_id AND je.id = l.entry_id
          WHERE l.org_id = ${ctx.orgId}::uuid
            AND l.legal_entity_id = ${legalEntityId}::uuid
            AND je.entry_date <= ${effectiveDate}::date
            AND ${prefixConditionSql(sql.ref('l.account_code'), accountPrefix)}
          GROUP BY coalesce(x.duplicate_of, x.id)
          HAVING sum(l.debit - l.credit) > 0
        )
        SELECT kept.party_id, kept.balance::text AS balance
        FROM kept
        WHERE NOT EXISTS (
          SELECT 1 FROM paused_kept pk WHERE pk.party_id = kept.party_id
        )
        ${
          cursorBalance !== null && cursorPartyId !== null
            ? sql`AND (kept.balance < ${cursorBalance}::numeric OR (kept.balance = ${cursorBalance}::numeric AND kept.party_id > ${cursorPartyId}::uuid))`
            : sql``
        }
        ORDER BY kept.balance DESC, kept.party_id ASC
        LIMIT ${pageSize}
      `.execute(ctx.trx);
      const pageRows = pageResult.rows;

      if (pageRows.length === 0) break;

      const pageIds = pageRows.map((r) => r.party_id);
      const arSeen = { documents: 0 };
      const batch = await loadCustomers(ctx, legalEntityId, effectiveDate, pageIds, {
        accountPrefix,
        entriesTo: effectiveDate,
        documents: AR_INVOICES_LIMIT,
        seen: arSeen,
      });
      if (arSeen.documents > AR_INVOICES_LIMIT) {
        throw new DomainError(
          'AR_INVOICE_LIMIT_EXCEEDED',
          422,
          'Tổng số hóa đơn vượt giới hạn 2.000 hóa đơn; vui lòng chọn danh sách khách hàng cụ thể trước khi tạo nháp nhắc nợ',
        );
      }
      totalInvoiceRowsSeen += arSeen.documents;
      if (totalInvoiceRowsSeen > AR_AUTO_SELECT_TOTAL_INVOICES_LIMIT) {
        throw new DomainError(
          'AR_INVOICE_LIMIT_EXCEEDED',
          422,
          'Tổng số hóa đơn cần quét vượt giới hạn an toàn; vui lòng chọn danh sách khách hàng cụ thể trước khi tạo nháp nhắc nợ',
        );
      }

      for (const customer of batch) {
        if (customer.paused || customer.stage !== input.stage) continue;
        const stageInvoices = invoicesForStage(customer.receivable, input.stage, orgSetting.preDueDays);
        if (stageInvoices.length === 0) continue;
        const maxOverdue = Math.max(...stageInvoices.map((i) => i.daysOverdue));
        collected.push({ customer, stageInvoices, maxOverdue });
      }

      if (collected.length >= input.maxCustomers) break;
      if (pageRows.length < pageSize) break;
      if (page === AR_AUTO_SELECT_MAX_PAGES - 1) {
        scanTruncated = true;
        break;
      }
      const last: UnpausedCustomerRow = pageRows[pageRows.length - 1]!;
      cursorBalance = last.balance;
      cursorPartyId = last.party_id;
    }

    if (collected.length === 0 && scanTruncated) {
      throw new DomainError(
        'AR_INVOICE_LIMIT_EXCEEDED',
        422,
        'Danh sách khách hàng còn công nợ vượt giới hạn tự chọn; vui lòng chỉ định khách hàng cụ thể trước khi tạo nháp nhắc nợ',
      );
    }

    const eligible = collected
      .sort(
        (a, b) =>
          b.maxOverdue - a.maxOverdue || a.customer.partyId.localeCompare(b.customer.partyId),
      )
      .slice(0, input.maxCustomers);

    for (const { customer, stageInvoices } of eligible) {
      const total = money(totalOf(stageInvoices)).toFixed();
      const level = ((input.stage === 'overdue' ? noticeLevel(stageInvoices) : 1) || 1) as NoticeLevel;
      items.push({
        partyId: customer.partyId,
        stage: input.stage,
        level,
        invoiceCount: stageInvoices.length,
        invoiceKey: invoiceKey(stageInvoices),
        total,
        currency,
        note: null,
      });
    }
  }

  if (items.length === 0) {
    ctx.audit({
      dispatch_kind: 'ar_reminder_drafts',
      legal_entity_id: legalEntityId,
      dispatch_key: input.idempotencyKey,
      status: 'empty',
      item_count: 0,
      posted_entries_created: 0,
      outbound_sends_created: 0,
      bank_transfers_created: 0,
    });
    return zVyLyDispatchResult.parse({
      kind: 'ar_reminder_drafts',
      status: 'empty',
      legalEntityId,
      idempotencyKey: input.idempotencyKey,
      packKey: null,
      currency,
      itemCount: 0,
      totalAmount: '0',
      createdProposalIds: [],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    });
  }

  const totalAmount = sumDecimalStrings(items.map((item) => item.total));
  const payload: VyLyDraftAckPayload = zVyLyDraftAckPayload.parse({
    source: 'vy_to_ly',
    draftType: 'ar_reminder_drafts',
    legalEntityId,
    dispatchKey: input.idempotencyKey,
    dispatchRequestHash: requestHash,
    stage: input.stage,
    asOfDate: effectiveDate,
    currency,
    totalAmount,
    itemCount: items.length,
    items,
    taintedAiInput: Boolean(input.taintedAiInput || input.candidates),
    requiresHumanApproval: true,
    outboundSendAllowed: false,
    ledgerPostAllowed: false,
  });

  const title = `Vy -> Ly: Nháp nhắc nợ ${items.length} KH (${totalAmount} ${currency}) - Chỉ ghi nhận rà soát, chưa gửi`.slice(0, 300);
  const approvers = await eligibleApprovers(ctx.trx, ctx.orgId, VY_LY_DRAFT_ACK_COMMAND);
  const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  if (!actorUserId) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới điều phối được tác vụ Vy -> Ly');
  }

  const inserted = await ctx.trx
    .insertInto('ludy_kernel.proposal')
    .values({
      org_id: ctx.orgId,
      kind: VY_LY_DRAFT_PROPOSAL_KIND,
      command: VY_LY_DRAFT_ACK_COMMAND,
      title,
      payload: JSON.stringify(payload),
      eligible_approvers: approvers,
      authors: JSON.stringify([{ type: 'user', id: actorUserId }]),
      tainted: true,
      legal_entity_id: legalEntityId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  ctx.audit({
    dispatch_kind: 'ar_reminder_drafts',
    legal_entity_id: legalEntityId,
    dispatch_key: input.idempotencyKey,
    proposal_id: inserted.id,
    item_count: items.length,
    total_amount: totalAmount,
    currency,
    posted_entries_created: 0,
    outbound_sends_created: 0,
    bank_transfers_created: 0,
    tainted: true,
  });
  await ctx.activity('kernel.proposal', inserted.id, 'proposal.created', 'Vy giao Ly tạo nháp nhắc thu nợ chờ duyệt (chưa gửi)');
  await ctx.emit('finance.vy_ly.draft_created', { proposalId: inserted.id, kind: VY_LY_DRAFT_PROPOSAL_KIND, draftType: 'ar_reminder_drafts' });

  return zVyLyDispatchResult.parse({
    kind: 'ar_reminder_drafts',
    status: 'prepared',
    legalEntityId,
    idempotencyKey: input.idempotencyKey,
    packKey: null,
    currency,
    itemCount: items.length,
    totalAmount,
    createdProposalIds: [inserted.id],
    reusedProposalIds: [],
    skippedCount: 0,
    failedCount: 0,
    postedEntriesCreated: 0,
    outboundSendsCreated: 0,
    bankTransfersCreated: 0,
    requiresHumanApproval: true,
    tainted: true,
  });
}

async function handleApPayoutBatchDraftDispatch(
  ctx: CommandContext,
  legalEntityId: string,
  input: Extract<VyLyDispatchInput, { kind: 'ap_payout_batch_draft' }>,
  requestHash: string,
): Promise<VyLyDispatchResult> {
  if (ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới điều phối được bản nháp lô chi nhà cung cấp',
    );
  }
  const effectiveDate = input.asOfDate ?? (await databaseToday(ctx.trx));
  await assertPeriodOpenForDraft(ctx, legalEntityId, effectiveDate);

  const existing = await findExistingDraftProposal(
    ctx,
    legalEntityId,
    'ap_payout_batch_draft',
    input.idempotencyKey,
  );
  if (existing) {
    return reuseResultFromProposal(
      'ap_payout_batch_draft',
      legalEntityId,
      input.idempotencyKey,
      requestHash,
      existing,
    );
  }

  const locale = await orgLocale(ctx);
  const bookCurrency = locale.baseCurrency.trim().toUpperCase();
  const policy = await getOrgDisbursementPolicy(ctx.trx, ctx.orgId);
  const todayYmd = await vietnamToday(ctx.trx);
  const dailySpentVnd = await dailyDisbursementSpent(ctx.trx, ctx.orgId, todayYmd);
  const { rows: clockRows } = await sql<{ now_iso: string }>`
    SELECT pg_catalog.now()::text AS now_iso
  `.execute(ctx.trx);
  const nowIso = clockRows[0]?.now_iso ? new Date(clockRows[0].now_iso).toISOString() : new Date().toISOString();

  const explicitPaymentIds =
    input.candidates
      ?.map((c) => c.supplierPaymentId?.toLowerCase())
      .filter((id): id is string => id !== undefined) ?? [];
  const explicitDocIds =
    input.candidates
      ?.map((c) => c.purchaseDocumentId?.toLowerCase())
      .filter((id): id is string => id !== undefined) ?? [];
  const hasExplicitCandidates = Boolean(input.candidates && input.candidates.length > 0);

  type PayableRow = {
    payment_id: string;
    legal_entity_id: string;
    party_id: string;
    supplier_name: string;
    purchase_document_id: string;
    invoice_number: string;
    invoice_date: string;
    due_date: string | null;
    amount: string;
    currency: string;
    approved_at: Date | string;
    export_count: number;
    payable_after: Date | string | null;
    payable_ready: boolean;
    account_ok: boolean;
    bank_name: string | null;
    last4: string | null;
    voided: boolean;
    frozen_amount: string | null;
    in_disbursement: boolean;
    doc_in_disbursement: boolean;
  };

  const mapPayableRow = (r: PayableRow): DisbursementCandidate => ({
    paymentId: r.payment_id,
    legalEntityId: r.legal_entity_id,
    partyId: r.party_id,
    supplierName: r.supplier_name,
    purchaseDocumentId: r.purchase_document_id,
    invoiceNumber: r.invoice_number,
    invoiceDate: r.invoice_date,
    dueDate: r.due_date,
    amount: money(r.amount).toFixed(4),
    currency: r.currency.trim().toUpperCase(),
    approvedAt: new Date(r.approved_at).toISOString(),
    exportCount: Number(r.export_count),
    payableAfter: r.payable_after ? new Date(r.payable_after).toISOString() : null,
    payableReady: r.payable_ready,
    accountOk: r.account_ok,
    bankName: r.bank_name,
    last4: r.last4,
    voided: r.voided,
    amountMatchesProposal: r.frozen_amount === null || money(r.frozen_amount).eq(money(r.amount)),
    inLiveDisbursement: r.in_disbursement,
    docInLiveDisbursement: r.doc_in_disbursement,
  });

  const basePayablesSelect = sql`
    SELECT p.id AS payment_id,
           p.legal_entity_id,
           p.party_id,
           pa.name AS supplier_name,
           p.purchase_document_id,
           d.invoice_number,
           d.invoice_date::text AS invoice_date,
           d.due_date::text AS due_date,
           p.amount::text AS amount,
           p.currency,
           p.approved_at,
           p.export_count,
           p.payable_after,
           (p.payable_after IS NULL OR p.payable_after <= pg_catalog.now()) AS payable_ready,
           (a.id IS NOT NULL AND a.status = 'active' AND a.number_hash = p.number_hash
            AND a.hash_key_id = p.hash_key_id AND a.party_id = p.party_id) AS account_ok,
           a.bank_name,
           a.last4,
           (v.document_id IS NOT NULL) AS voided,
           (q.payload ->> 'amount') AS frozen_amount,
           EXISTS (
             SELECT 1 FROM ludy_finance.disbursement_batch_item i
             WHERE i.org_id = p.org_id AND i.supplier_payment_id = p.id
               AND (
                 i.status IN ('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')
                 OR i.provider_code IN ('LATE_SUCCESS_DUPLICATE', 'LATE_MISMATCH_DUPLICATE', 'LATE_IN_FLIGHT_DUPLICATE')
               )
           ) AS in_disbursement,
           EXISTS (
             SELECT 1 FROM ludy_finance.disbursement_batch_item i
             WHERE i.org_id = p.org_id AND i.purchase_document_id = p.purchase_document_id
               AND (
                 i.status IN ('queued', 'submitting', 'submitted', 'succeeded', 'ambiguous')
                 OR i.provider_code IN ('LATE_SUCCESS_DUPLICATE', 'LATE_MISMATCH_DUPLICATE', 'LATE_IN_FLIGHT_DUPLICATE')
               )
           ) AS doc_in_disbursement
    FROM ludy_finance.supplier_payment p
    JOIN ludy_finance.purchase_document d
      ON d.org_id = p.org_id AND d.id = p.purchase_document_id
    JOIN ludy_kernel.party pa
      ON pa.org_id = p.org_id AND pa.id = p.party_id
    LEFT JOIN ludy_finance.supplier_bank_account a
      ON a.org_id = p.org_id AND a.id = p.bank_account_id
    LEFT JOIN ludy_finance.purchase_document_void v
      ON v.org_id = p.org_id AND v.document_id = p.purchase_document_id
    LEFT JOIN ludy_kernel.proposal q
      ON q.org_id = p.org_id AND q.id = p.proposal_id AND q.command = ${SUPPLIER_PAYMENT_COMMAND}
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.legal_entity_id = ${legalEntityId}::uuid
      AND p.status = 'approved'
      AND coalesce(
        '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
          OR p.legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[]),
        false
      )
  `;

  const { rows } = await sql<PayableRow>`
    ${basePayablesSelect}
      AND (
        ${!hasExplicitCandidates}
        OR p.id = ANY(${sql.val(explicitPaymentIds)}::uuid[])
        OR p.purchase_document_id = ANY(${sql.val(explicitDocIds)}::uuid[])
      )
    ORDER BY d.due_date ASC NULLS LAST, d.invoice_date ASC, p.approved_at ASC, p.id ASC
    LIMIT 500
  `.execute(ctx.trx);

  // In explicit candidate mode, load sibling approved payables across the same legal entity that could collide on
  // purchase_document_id, (party_id, normalized invoice_number), or (party_id, amount) so duplicate-risk checks
  // match auto-selection mode.
  let advisorRows: PayableRow[] = rows;
  if (hasExplicitCandidates && rows.length > 0) {
    const loadedPaymentIds = rows.map((r) => r.payment_id);
    const loadedDocIds = [...new Set(rows.map((r) => r.purchase_document_id))];
    const loadedPartyIds = [...new Set(rows.map((r) => r.party_id))];
    const loadedNormInvoices = [
      ...new Set(
        rows
          .map((r) => r.invoice_number.trim().toUpperCase().replace(/\s+/g, ''))
          .filter((inv) => inv.length > 0),
      ),
    ];
    const loadedAmounts = [...new Set(rows.map((r) => money(r.amount).toFixed(4)))];
    const sortedInvoiceDates = rows.map((r) => r.invoice_date).sort();
    const minInvoiceDate = sortedInvoiceDates[0]!;
    const maxInvoiceDate = sortedInvoiceDates[sortedInvoiceDates.length - 1]!;

    const { rows: siblingRows } = await sql<PayableRow>`
      ${basePayablesSelect}
        AND NOT (p.id = ANY(${sql.val(loadedPaymentIds)}::uuid[]))
        AND (
          p.purchase_document_id = ANY(${sql.val(loadedDocIds)}::uuid[])
          OR (
            p.party_id = ANY(${sql.val(loadedPartyIds)}::uuid[])
            AND (
              (${loadedNormInvoices.length > 0}
                AND pg_catalog.upper(pg_catalog.regexp_replace(pg_catalog.btrim(d.invoice_number), '\\s+', '', 'g')) = ANY(${sql.val(loadedNormInvoices)}::text[]))
              OR (
                p.amount = ANY(${sql.val(loadedAmounts)}::numeric[])
                AND d.invoice_date >= (${minInvoiceDate}::date - 7)
                AND d.invoice_date <= (${maxInvoiceDate}::date + 7)
              )
            )
          )
        )
      ORDER BY d.invoice_date DESC, p.approved_at DESC, p.id ASC
      LIMIT 500
    `.execute(ctx.trx);

    if (siblingRows.length > 0) {
      const seenPayIds = new Set(loadedPaymentIds.map((id) => id.toLowerCase()));
      advisorRows = [...rows];
      for (const sibling of siblingRows) {
        if (!seenPayIds.has(sibling.payment_id.toLowerCase())) {
          seenPayIds.add(sibling.payment_id.toLowerCase());
          advisorRows.push(sibling);
        }
      }
    }
  }

  const candidates: DisbursementCandidate[] = advisorRows.map(mapPayableRow);

  const suggestion = suggestDisbursementBatch({
    candidates,
    legalEntityId,
    maxBatchAmountVnd: policy.maxBatchAmountVnd,
    maxDailyAmountVnd: policy.maxDailyAmountVnd,
    dailySpentVnd,
    todayYmd,
    nowIso,
    maxItemsPerBatch: input.maxItems,
  });

  // Share the exact same fail-closed eligibility rules between auto selection and explicit candidates.
  const flaggedReasonByPayment = new Map(
    suggestion.flagged.map((f) => [f.paymentId.toLowerCase(), f.reasons]),
  );
  const HARD_BLOCK_REASONS = new Set([
    'HOLD_24H',
    'BANK_ACCOUNT_INACTIVE',
    'VOIDED_DOCUMENT',
    'AMOUNT_MISMATCH',
    'ALREADY_IN_DISBURSEMENT',
    'ALREADY_EXPORTED',
    'NON_VND_CURRENCY',
    'DUPLICATE_INVOICE_RISK',
    'DUPLICATE_AMOUNT_RISK',
  ]);
  const isCandidateEligible = (c: DisbursementCandidate): boolean => {
    if (!c.payableReady || !c.accountOk || c.voided || !c.amountMatchesProposal) return false;
    if (c.inLiveDisbursement || c.docInLiveDisbursement) return false;
    if (c.exportCount > 0) return false;
    if (c.currency !== 'VND') return false;
    const reasons = flaggedReasonByPayment.get(c.paymentId.toLowerCase()) ?? [];
    return !reasons.some((r) => HARD_BLOCK_REASONS.has(r));
  };
  const candidateByPayment = new Map(candidates.map((c) => [c.paymentId.toLowerCase(), c]));
  const candidateByDoc = new Map(candidates.map((c) => [c.purchaseDocumentId.toLowerCase(), c]));

  const items: VyLyApPayoutDraftItem[] = [];
  let currency = bookCurrency;

  if (input.candidates && input.candidates.length > 0) {
    const seenPayments = new Set<string>();
    const seenDocs = new Set<string>();

    for (const req of input.candidates) {
      const byPay = req.supplierPaymentId ? candidateByPayment.get(req.supplierPaymentId.toLowerCase()) : undefined;
      const byDoc = req.purchaseDocumentId ? candidateByDoc.get(req.purchaseDocumentId.toLowerCase()) : undefined;

      if (req.supplierPaymentId && !byPay) {
        throw new DomainError(
          'INVALID_AI_CANDIDATE',
          422,
          'Khoản chi được đề xuất không hợp lệ, đã bị hủy, chưa đủ điều kiện chi, hoặc không thuộc tổ chức/pháp nhân này',
        );
      }
      if (req.purchaseDocumentId && !byDoc) {
        throw new DomainError(
          'INVALID_AI_CANDIDATE',
          422,
          'Hóa đơn mua được đề xuất không hợp lệ, đã bị hủy, chưa đủ điều kiện chi, hoặc không thuộc tổ chức/pháp nhân này',
        );
      }
      if (byPay && byDoc && byPay.paymentId.toLowerCase() !== byDoc.paymentId.toLowerCase()) {
        throw new DomainError(
          'INVALID_AI_CANDIDATE',
          422,
          'Mã khoản chi và mã hóa đơn trong đề xuất không khớp nhau',
        );
      }
      const matched = (byPay ?? byDoc)!;
      if (matched.currency !== 'VND') {
        throw new DomainError(
          'NON_VND_CURRENCY',
          422,
          'Nháp lô chi tự động chỉ hỗ trợ khoản chi bằng VND để đảm bảo kiểm tra hạn mức an toàn',
        );
      }
      if (!isCandidateEligible(matched)) {
        throw new DomainError(
          'INVALID_AI_CANDIDATE',
          422,
          'Khoản chi được đề xuất chưa đủ điều kiện (đang giữ 24h, đã xuất file, rủi ro trùng hoặc lỗi tài khoản)',
        );
      }
      const payKey = matched.paymentId.toLowerCase();
      const docKey = matched.purchaseDocumentId.toLowerCase();
      if (seenPayments.has(payKey) || seenDocs.has(docKey)) {
        throw new DomainError('DUPLICATE_CANDIDATE', 400, 'Danh sách khoản chi trong đề xuất bị trùng lặp');
      }
      seenPayments.add(payKey);
      seenDocs.add(docKey);

      const amount = money(matched.amount).toFixed();
      if (req.expectedAmount !== undefined && !money(req.expectedAmount).equals(money(amount))) {
        throw new DomainError(
          'AI_AMOUNT_MISMATCH',
          422,
          'Số tiền khoản chi đề xuất không khớp với số tiền đã duyệt',
        );
      }
      currency = 'VND';

      items.push({
        supplierPaymentId: matched.paymentId,
        purchaseDocumentId: matched.purchaseDocumentId,
        partyId: matched.partyId,
        invoiceNumber: matched.invoiceNumber.slice(0, 120),
        dueDate: matched.dueDate,
        amount,
        currency: matched.currency,
      });
    }

    const totalDec = money(sumDecimalStrings(items.map((item) => item.amount)));
    if (totalDec.gt(money(suggestion.effectiveBatchCapVnd))) {
      throw new DomainError(
        'CAP_EXCEEDED',
        422,
        'Tổng giá trị lô chi đề xuất vượt hạn mức chi hộ mỗi lô hoặc trong ngày',
      );
    }
  } else {
    const picked = suggestion.suggested.slice(0, input.maxItems);
    for (const row of picked) {
      const candidate = candidateByPayment.get(row.paymentId.toLowerCase());
      if (!candidate || !isCandidateEligible(candidate)) continue;
      if (items.length === 0) currency = row.currency.trim().toUpperCase();
      items.push({
        supplierPaymentId: row.paymentId,
        purchaseDocumentId: row.purchaseDocumentId,
        partyId: row.partyId,
        invoiceNumber: row.invoiceNumber.slice(0, 120),
        dueDate: row.dueDate,
        amount: money(row.amount).toFixed(),
        currency: row.currency.trim().toUpperCase(),
      });
    }
  }

  if (items.length === 0) {
    ctx.audit({
      dispatch_kind: 'ap_payout_batch_draft',
      legal_entity_id: legalEntityId,
      dispatch_key: input.idempotencyKey,
      status: 'empty',
      item_count: 0,
      posted_entries_created: 0,
      outbound_sends_created: 0,
      bank_transfers_created: 0,
    });
    return zVyLyDispatchResult.parse({
      kind: 'ap_payout_batch_draft',
      status: 'empty',
      legalEntityId,
      idempotencyKey: input.idempotencyKey,
      packKey: null,
      currency,
      itemCount: 0,
      totalAmount: '0',
      createdProposalIds: [],
      reusedProposalIds: [],
      skippedCount: suggestion.flagged.length,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    });
  }

  const totalAmount = sumDecimalStrings(items.map((item) => item.amount));
  const payload: VyLyDraftAckPayload = zVyLyDraftAckPayload.parse({
    source: 'vy_to_ly',
    draftType: 'ap_payout_batch_draft',
    legalEntityId,
    dispatchKey: input.idempotencyKey,
    dispatchRequestHash: requestHash,
    asOfDate: effectiveDate,
    currency,
    totalAmount,
    itemCount: items.length,
    items,
    taintedAiInput: Boolean(input.taintedAiInput || input.candidates),
    requiresHumanApproval: true,
    bankTransferAllowed: false,
    ledgerPostAllowed: false,
  });

  const title = `Vy -> Ly: Nháp lô chi ${items.length} khoản (${totalAmount} ${currency}) - Chỉ ghi nhận rà soát, chưa chuyển khoản`.slice(0, 300);
  const approvers = await eligibleApprovers(ctx.trx, ctx.orgId, VY_LY_DRAFT_ACK_COMMAND);
  const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  if (!actorUserId) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới điều phối được tác vụ Vy -> Ly');
  }

  const inserted = await ctx.trx
    .insertInto('ludy_kernel.proposal')
    .values({
      org_id: ctx.orgId,
      kind: VY_LY_DRAFT_PROPOSAL_KIND,
      command: VY_LY_DRAFT_ACK_COMMAND,
      title,
      payload: JSON.stringify(payload),
      eligible_approvers: approvers,
      authors: JSON.stringify([{ type: 'user', id: actorUserId }]),
      tainted: true,
      legal_entity_id: legalEntityId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  ctx.audit({
    dispatch_kind: 'ap_payout_batch_draft',
    legal_entity_id: legalEntityId,
    dispatch_key: input.idempotencyKey,
    proposal_id: inserted.id,
    item_count: items.length,
    total_amount: totalAmount,
    currency,
    posted_entries_created: 0,
    outbound_sends_created: 0,
    bank_transfers_created: 0,
    tainted: true,
  });
  await ctx.activity('kernel.proposal', inserted.id, 'proposal.created', 'Vy giao Ly tạo nháp lô chi nhà cung cấp chờ duyệt (chưa chuyển khoản)');
  await ctx.emit('finance.vy_ly.draft_created', { proposalId: inserted.id, kind: VY_LY_DRAFT_PROPOSAL_KIND, draftType: 'ap_payout_batch_draft' });

  return zVyLyDispatchResult.parse({
    kind: 'ap_payout_batch_draft',
    status: 'prepared',
    legalEntityId,
    idempotencyKey: input.idempotencyKey,
    packKey: null,
    currency,
    itemCount: items.length,
    totalAmount,
    createdProposalIds: [inserted.id],
    reusedProposalIds: [],
    skippedCount: suggestion.flagged.length,
    failedCount: 0,
    postedEntriesCreated: 0,
    outboundSendsCreated: 0,
    bankTransfersCreated: 0,
    requiresHumanApproval: true,
    tainted: true,
  });
}

async function handleTaxRiskAuditBriefDispatch(
  ctx: CommandContext,
  legalEntityId: string,
  input: Extract<VyLyDispatchInput, { kind: 'tax_risk_audit_brief' }>,
  requestHash: string,
): Promise<VyLyDispatchResult> {
  if (ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới điều phối được bản tóm tắt rủi ro thuế',
    );
  }
  const existing = await findExistingDraftProposal(
    ctx,
    legalEntityId,
    'tax_risk_audit_brief',
    input.idempotencyKey,
  );
  if (existing) {
    return reuseResultFromProposal(
      'tax_risk_audit_brief',
      legalEntityId,
      input.idempotencyKey,
      requestHash,
      existing,
    );
  }

  const locale = await orgLocale(ctx);
  const currency = locale.baseCurrency.trim().toUpperCase();
  const effectiveDate = await databaseToday(ctx.trx);
  const report = await financeTaxRiskAuditPeriod(ctx as unknown as QueryContext, {
    month: input.month,
    legalEntityId,
  });

  // Respect the #13707 no_data band: do not create a fake 100/100 or empty-org draft proposal.
  if (report.hasData === false || report.riskBand === 'no_data') {
    ctx.audit({
      dispatch_kind: 'tax_risk_audit_brief',
      legal_entity_id: legalEntityId,
      dispatch_key: input.idempotencyKey,
      month: input.month,
      status: 'empty',
      risk_band: 'no_data',
      item_count: 0,
      posted_entries_created: 0,
      outbound_sends_created: 0,
      bank_transfers_created: 0,
    });
    return zVyLyDispatchResult.parse({
      kind: 'tax_risk_audit_brief',
      status: 'empty',
      legalEntityId,
      idempotencyKey: input.idempotencyKey,
      packKey: null,
      currency,
      itemCount: 0,
      totalAmount: '0',
      createdProposalIds: [],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    });
  }

  const severityOrder: Record<'high' | 'medium' | 'low', number> = { high: 0, medium: 1, low: 2 };
  const sortedFindings = [...report.findings]
    .sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity] || a.code.localeCompare(b.code))
    .slice(0, VY_LY_TAX_RISK_ITEMS_MAX);

  const lang = input.lang ?? 'vi';
  const draftRegime: 'tt133' | 'tt99' = report.regime === 'tt99' ? 'tt99' : 'tt133';
  const items: VyLyTaxRiskFindingBriefItem[] = sortedFindings.map((finding) => {
    const safeCode = /^[a-z0-9_]{1,80}$/.test(finding.code) ? finding.code : 'tax_risk_finding';
    const fallback = deterministicTaxRiskExplanationFallback({
      findingCode: safeCode,
      pair: finding.pair,
      regime: draftRegime,
      severity: finding.severity,
      reopened: false,
      directionOfChange: 'initial',
      language: lang,
    });
    const absAmount = finding.amount !== null ? money(finding.amount).abs().toFixed() : null;
    return {
      pair: finding.pair,
      code: safeCode,
      severity: finding.severity,
      hardBlocker: finding.hardBlocker,
      count: Math.max(0, Math.trunc(finding.count)),
      amount: absAmount,
      explanationDraft: fallback.draft.slice(0, 1200),
      checklist: fallback.checklist.slice(0, 4).map((line) => line.slice(0, 220)),
    };
  });

  const totalAmount = sumDecimalStrings(
    items.map((item) => item.amount).filter((amt): amt is string => amt !== null),
  );
  const payload: VyLyDraftAckPayload = zVyLyDraftAckPayload.parse({
    source: 'vy_to_ly',
    draftType: 'tax_risk_audit_brief',
    legalEntityId,
    dispatchKey: input.idempotencyKey,
    dispatchRequestHash: requestHash,
    month: input.month,
    asOfDate: effectiveDate,
    currency,
    hasData: true,
    score: report.score,
    riskBand: report.riskBand,
    highCount: report.counts.high,
    mediumCount: report.counts.medium,
    lowCount: report.counts.low,
    hardBlockers: report.counts.hardBlockers,
    totalAmount,
    itemCount: items.length,
    items,
    taintedAiInput: Boolean(input.taintedAiInput),
    requiresHumanApproval: true,
    outboundSendAllowed: false,
    ledgerPostAllowed: false,
  });

  const title = `Vy -> Ly: Tóm tắt rủi ro thuế ${input.month} (${report.score}/100, ${items.length} phát hiện) - Chỉ rà soát, chưa ghi sổ`.slice(0, 300);
  const approvers = await eligibleApprovers(ctx.trx, ctx.orgId, VY_LY_DRAFT_ACK_COMMAND);
  const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  if (!actorUserId) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới điều phối được tác vụ Vy -> Ly');
  }

  const inserted = await ctx.trx
    .insertInto('ludy_kernel.proposal')
    .values({
      org_id: ctx.orgId,
      kind: VY_LY_DRAFT_PROPOSAL_KIND,
      command: VY_LY_DRAFT_ACK_COMMAND,
      title,
      payload: JSON.stringify(payload),
      eligible_approvers: approvers,
      authors: JSON.stringify([{ type: 'user', id: actorUserId }]),
      tainted: true,
      legal_entity_id: legalEntityId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  ctx.audit({
    dispatch_kind: 'tax_risk_audit_brief',
    legal_entity_id: legalEntityId,
    dispatch_key: input.idempotencyKey,
    month: input.month,
    proposal_id: inserted.id,
    risk_band: report.riskBand,
    score: report.score,
    item_count: items.length,
    total_amount: totalAmount,
    currency,
    posted_entries_created: 0,
    outbound_sends_created: 0,
    bank_transfers_created: 0,
    tainted: true,
  });
  await ctx.activity('kernel.proposal', inserted.id, 'proposal.created', 'Vy giao Ly lập tóm tắt rủi ro thuế chờ duyệt (chỉ rà soát, chưa ghi sổ)');
  await ctx.emit('finance.vy_ly.draft_created', { proposalId: inserted.id, kind: VY_LY_DRAFT_PROPOSAL_KIND, draftType: 'tax_risk_audit_brief' });

  return zVyLyDispatchResult.parse({
    kind: 'tax_risk_audit_brief',
    status: 'prepared',
    legalEntityId,
    idempotencyKey: input.idempotencyKey,
    packKey: null,
    currency,
    itemCount: items.length,
    totalAmount,
    createdProposalIds: [inserted.id],
    reusedProposalIds: [],
    skippedCount: Math.max(0, report.findings.length - items.length),
    failedCount: 0,
    postedEntriesCreated: 0,
    outboundSendsCreated: 0,
    bankTransfersCreated: 0,
    requiresHumanApproval: true,
    tainted: true,
  });
}

async function handleRecurringExpenseDraftPackDispatch(
  ctx: CommandContext,
  legalEntityId: string,
  input: Extract<VyLyDispatchInput, { kind: 'recurring_expense_draft_pack' }>,
  requestHash: string,
): Promise<VyLyDispatchResult> {
  if (ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới điều phối được gói nháp chi phí định kỳ',
    );
  }
  const existing = await findExistingDraftProposal(
    ctx,
    legalEntityId,
    'recurring_expense_draft_pack',
    input.idempotencyKey,
  );
  if (existing) {
    return reuseResultFromProposal(
      'recurring_expense_draft_pack',
      legalEntityId,
      input.idempotencyKey,
      requestHash,
      existing,
    );
  }
  await assertPeriodOpenForDraft(ctx, legalEntityId, `${input.month}-01`);

  const locale = await orgLocale(ctx);
  const currency = locale.baseCurrency.trim().toUpperCase();
  const effectiveDate = await databaseToday(ctx.trx);
  const listResult = await financeRecurringExpenseTemplatesListQuery.handler(ctx as unknown as QueryContext, {
    month: input.month,
    legalEntityId,
  });
  const varianceItems = listResult.varianceSummary?.items ?? [];
  const actionable = varianceItems.filter(
    (item) =>
      (item.status === 'missing_bill' && item.generationStatus !== 'approved') ||
      item.status === 'price_spike',
  );
  const selected = actionable.slice(0, input.maxTemplates);

  if (selected.length === 0) {
    ctx.audit({
      dispatch_kind: 'recurring_expense_draft_pack',
      legal_entity_id: legalEntityId,
      dispatch_key: input.idempotencyKey,
      month: input.month,
      status: 'empty',
      item_count: 0,
      posted_entries_created: 0,
      outbound_sends_created: 0,
      bank_transfers_created: 0,
    });
    return zVyLyDispatchResult.parse({
      kind: 'recurring_expense_draft_pack',
      status: 'empty',
      legalEntityId,
      idempotencyKey: input.idempotencyKey,
      packKey: null,
      currency,
      itemCount: 0,
      totalAmount: '0',
      createdProposalIds: [],
      reusedProposalIds: [],
      skippedCount: varianceItems.length,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    });
  }

  // Strictly zero-PII structural projection: no template free-text label or supplier name enters the draft payload.
  const items: VyLyRecurringExpenseDraftItem[] = selected.map((item) => ({
    templateId: item.templateId,
    expenseAccount: item.expenseAccount,
    cashAccount: item.cashAccount,
    voucherType: item.voucherType,
    voucherDate: item.voucherDate,
    expectedAmount: money(item.expectedAmount).toFixed(),
    postedAmount: money(item.postedAmount).toFixed(),
    varianceAmount: money(item.varianceAmount).toFixed(),
    varianceStatus: item.status,
    generationStatus: item.generationStatus,
    currency,
  }));

  const missingBillCount = items.filter((item) => item.varianceStatus === 'missing_bill').length;
  const priceSpikeCount = items.filter((item) => item.varianceStatus === 'price_spike').length;
  const totalAmount = sumDecimalStrings(items.map((item) => item.expectedAmount));

  const payload: VyLyDraftAckPayload = zVyLyDraftAckPayload.parse({
    source: 'vy_to_ly',
    draftType: 'recurring_expense_draft_pack',
    legalEntityId,
    dispatchKey: input.idempotencyKey,
    dispatchRequestHash: requestHash,
    month: input.month,
    asOfDate: effectiveDate,
    currency,
    totalAmount,
    itemCount: items.length,
    missingBillCount,
    priceSpikeCount,
    items,
    taintedAiInput: Boolean(input.taintedAiInput),
    requiresHumanApproval: true,
    bankTransferAllowed: false,
    ledgerPostAllowed: false,
  });

  const title = `Vy -> Ly: Nháp chi phí định kỳ ${input.month} (${items.length} khoản, ${totalAmount} ${currency}) - Chỉ rà soát, chưa ghi sổ`.slice(0, 300);
  const approvers = await eligibleApprovers(ctx.trx, ctx.orgId, VY_LY_DRAFT_ACK_COMMAND);
  const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  if (!actorUserId) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới điều phối được tác vụ Vy -> Ly');
  }

  const inserted = await ctx.trx
    .insertInto('ludy_kernel.proposal')
    .values({
      org_id: ctx.orgId,
      kind: VY_LY_DRAFT_PROPOSAL_KIND,
      command: VY_LY_DRAFT_ACK_COMMAND,
      title,
      payload: JSON.stringify(payload),
      eligible_approvers: approvers,
      authors: JSON.stringify([{ type: 'user', id: actorUserId }]),
      tainted: true,
      legal_entity_id: legalEntityId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  ctx.audit({
    dispatch_kind: 'recurring_expense_draft_pack',
    legal_entity_id: legalEntityId,
    dispatch_key: input.idempotencyKey,
    month: input.month,
    proposal_id: inserted.id,
    item_count: items.length,
    missing_bill_count: missingBillCount,
    price_spike_count: priceSpikeCount,
    total_amount: totalAmount,
    currency,
    posted_entries_created: 0,
    outbound_sends_created: 0,
    bank_transfers_created: 0,
    tainted: true,
  });
  await ctx.activity('kernel.proposal', inserted.id, 'proposal.created', 'Vy giao Ly lập gói nháp chi phí định kỳ chờ duyệt (chưa ghi sổ)');
  await ctx.emit('finance.vy_ly.draft_created', { proposalId: inserted.id, kind: VY_LY_DRAFT_PROPOSAL_KIND, draftType: 'recurring_expense_draft_pack' });

  return zVyLyDispatchResult.parse({
    kind: 'recurring_expense_draft_pack',
    status: 'prepared',
    legalEntityId,
    idempotencyKey: input.idempotencyKey,
    packKey: null,
    currency,
    itemCount: items.length,
    totalAmount,
    createdProposalIds: [inserted.id],
    reusedProposalIds: [],
    skippedCount: Math.max(0, varianceItems.length - items.length),
    failedCount: 0,
    postedEntriesCreated: 0,
    outboundSendsCreated: 0,
    bankTransfersCreated: 0,
    requiresHumanApproval: true,
    tainted: true,
  });
}

async function handleVatTieAuditBriefDispatch(
  ctx: CommandContext,
  legalEntityId: string,
  input: Extract<VyLyDispatchInput, { kind: 'vat_tie_audit_brief' }>,
  requestHash: string,
): Promise<VyLyDispatchResult> {
  if (ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới điều phối được bản đối chiếu thuế GTGT',
    );
  }
  const existing = await findExistingDraftProposal(
    ctx,
    legalEntityId,
    'vat_tie_audit_brief',
    input.idempotencyKey,
  );
  if (existing) {
    return reuseResultFromProposal(
      'vat_tie_audit_brief',
      legalEntityId,
      input.idempotencyKey,
      requestHash,
      existing,
    );
  }

  const locale = await orgLocale(ctx);
  const currency = locale.baseCurrency.trim().toUpperCase();
  const effectiveDate = await databaseToday(ctx.trx);
  const queryCtx = ctx as unknown as QueryContext;
  const report = await vatPeriodQuery.handler(queryCtx, { period: input.period, legalEntityId });
  const tie = await vatLedgerTieQuery.handler(queryCtx, { period: input.period, legalEntityId });

  const inputDiff = money(tie.input.difference);
  const outputDiff = money(tie.output.difference);
  const indicator22 = money(report.carryForward.amount).toFixed();
  const indicator24 = money(report.indicators.find((i) => i.code === '24')?.amount ?? '0').toFixed();
  const indicator35 = money(report.indicators.find((i) => i.code === '35')?.amount ?? '0').toFixed();

  // Respect #13707 empty-org no_data semantics: do not stage a fake clean VAT tie-out brief for an org with no VAT activity.
  const hasData =
    report.input.documents.length > 0 ||
    report.output.documents.length > 0 ||
    report.supplementary.documents.length > 0 ||
    report.lateSales.length > 0 ||
    !money(tie.input.ledger).isZero() ||
    !money(tie.output.ledger).isZero() ||
    !money(indicator22).isZero() ||
    report.filed !== null;

  if (!hasData) {
    ctx.audit({
      dispatch_kind: 'vat_tie_audit_brief',
      legal_entity_id: legalEntityId,
      dispatch_key: input.idempotencyKey,
      period: input.period,
      status: 'empty',
      no_data: true,
      item_count: 0,
      posted_entries_created: 0,
      outbound_sends_created: 0,
      bank_transfers_created: 0,
    });
    return zVyLyDispatchResult.parse({
      kind: 'vat_tie_audit_brief',
      status: 'empty',
      legalEntityId,
      idempotencyKey: input.idempotencyKey,
      packKey: null,
      currency,
      itemCount: 0,
      totalAmount: '0',
      createdProposalIds: [],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    });
  }

  // Strictly zero-PII structural projection: omit partyName and partyTaxCode from the draft payload.
  const seenFlaggedIds = new Set<string>();
  const toFlaggedItem = (
    doc: { id: string; series: string; number: string; issueDate: string; vatAmount: string; warnings: VyLyVatFlaggedInvoiceItem['warnings'] },
    direction: 'purchase' | 'sale',
  ): VyLyVatFlaggedInvoiceItem | null => {
    if (doc.warnings.length === 0 || seenFlaggedIds.has(doc.id)) return null;
    seenFlaggedIds.add(doc.id);
    return {
      documentId: doc.id,
      direction,
      series: doc.series.slice(0, 40),
      number: doc.number.slice(0, 60),
      issueDate: doc.issueDate,
      vatAmount: money(doc.vatAmount).toFixed(),
      warnings: doc.warnings.slice(0, 10),
    };
  };
  const allFlagged: VyLyVatFlaggedInvoiceItem[] = [
    ...report.input.documents.map((doc) => toFlaggedItem(doc, 'purchase')),
    ...report.output.documents.map((doc) => toFlaggedItem(doc, 'sale')),
    ...report.supplementary.documents.map((doc) => toFlaggedItem(doc, 'sale')),
  ]
    .filter((item): item is VyLyVatFlaggedInvoiceItem => item !== null)
    .sort(
      (a, b) =>
        a.direction.localeCompare(b.direction) ||
        a.issueDate.localeCompare(b.issueDate) ||
        a.series.localeCompare(b.series) ||
        a.number.localeCompare(b.number) ||
        a.documentId.localeCompare(b.documentId),
    );

  const items = allFlagged.slice(0, VY_LY_VAT_FLAGGED_ITEMS_MAX);
  const hasMismatch = !inputDiff.isZero() || !outputDiff.isZero();
  const totalAmount = inputDiff.abs().plus(outputDiff.abs()).toFixed();

  const payload: VyLyDraftAckPayload = zVyLyDraftAckPayload.parse({
    source: 'vy_to_ly',
    draftType: 'vat_tie_audit_brief',
    legalEntityId,
    dispatchKey: input.idempotencyKey,
    dispatchRequestHash: requestHash,
    period: input.period,
    asOfDate: effectiveDate,
    currency,
    hasData: true,
    indicator22,
    indicator24,
    indicator35,
    inputTie: {
      working: money(tie.input.working).toFixed(),
      ledger: money(tie.input.ledger).toFixed(),
      difference: inputDiff.toFixed(),
    },
    outputTie: {
      working: money(tie.output.working).toFixed(),
      ledger: money(tie.output.ledger).toFixed(),
      difference: outputDiff.toFixed(),
    },
    hasMismatch,
    inputInvoiceCount: report.input.documents.length,
    outputInvoiceCount: report.output.documents.length,
    flaggedCount: allFlagged.length,
    lateSalesCount: report.lateSales.length,
    totalAmount,
    itemCount: items.length,
    items,
    taintedAiInput: Boolean(input.taintedAiInput),
    requiresHumanApproval: true,
    outboundSendAllowed: false,
    ledgerPostAllowed: false,
  });

  const title = `Vy -> Ly: Đối chiếu GTGT ${input.period} (lệch ${totalAmount} ${currency}, ${allFlagged.length} HĐ cảnh báo) - Chỉ rà soát, chưa ghi sổ`.slice(0, 300);
  const approvers = await eligibleApprovers(ctx.trx, ctx.orgId, VY_LY_DRAFT_ACK_COMMAND);
  const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  if (!actorUserId) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới điều phối được tác vụ Vy -> Ly');
  }

  const inserted = await ctx.trx
    .insertInto('ludy_kernel.proposal')
    .values({
      org_id: ctx.orgId,
      kind: VY_LY_DRAFT_PROPOSAL_KIND,
      command: VY_LY_DRAFT_ACK_COMMAND,
      title,
      payload: JSON.stringify(payload),
      eligible_approvers: approvers,
      authors: JSON.stringify([{ type: 'user', id: actorUserId }]),
      tainted: true,
      legal_entity_id: legalEntityId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  ctx.audit({
    dispatch_kind: 'vat_tie_audit_brief',
    legal_entity_id: legalEntityId,
    dispatch_key: input.idempotencyKey,
    period: input.period,
    proposal_id: inserted.id,
    has_mismatch: hasMismatch,
    flagged_count: allFlagged.length,
    total_amount: totalAmount,
    currency,
    posted_entries_created: 0,
    outbound_sends_created: 0,
    bank_transfers_created: 0,
    tainted: true,
  });
  await ctx.activity('kernel.proposal', inserted.id, 'proposal.created', 'Vy giao Ly lập tóm tắt đối chiếu thuế GTGT chờ duyệt (chỉ rà soát, chưa ghi sổ)');
  await ctx.emit('finance.vy_ly.draft_created', { proposalId: inserted.id, kind: VY_LY_DRAFT_PROPOSAL_KIND, draftType: 'vat_tie_audit_brief' });

  return zVyLyDispatchResult.parse({
    kind: 'vat_tie_audit_brief',
    status: 'prepared',
    legalEntityId,
    idempotencyKey: input.idempotencyKey,
    packKey: null,
    currency,
    itemCount: items.length,
    totalAmount,
    createdProposalIds: [inserted.id],
    reusedProposalIds: [],
    skippedCount: Math.max(0, allFlagged.length - items.length),
    failedCount: 0,
    postedEntriesCreated: 0,
    outboundSendsCreated: 0,
    bankTransfersCreated: 0,
    requiresHumanApproval: true,
    tainted: true,
  });
}

async function handleBankUnmatchedTriagePackDispatch(
  ctx: CommandContext,
  legalEntityId: string,
  input: Extract<VyLyDispatchInput, { kind: 'bank_unmatched_triage_pack' }>,
  requestHash: string,
): Promise<VyLyDispatchResult> {
  if (ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới điều phối được gói phân loại sao kê chưa khớp',
    );
  }
  const existing = await findExistingDraftProposal(
    ctx,
    legalEntityId,
    'bank_unmatched_triage_pack',
    input.idempotencyKey,
  );
  if (existing) {
    return reuseResultFromProposal(
      'bank_unmatched_triage_pack',
      legalEntityId,
      input.idempotencyKey,
      requestHash,
      existing,
    );
  }

  const queryCtx = ctx as unknown as QueryContext;
  const effectiveDate = input.asOfDate ?? (await databaseToday(ctx.trx));
  const locale = await orgLocale(ctx);
  const currency = locale.baseCurrency.trim().toUpperCase();

  let countQuery = ctx.trx
    .selectFrom('ludy_finance.bank_line as l')
    .select(sql<string>`pg_catalog.count(*)::text`.as('cnt'))
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', legalEntityId)
    .where('l.value_date', '<=', effectiveDate)
    .where(sql<boolean>`l.amount <> 0`)
    .where(openBankLine('l', BANK_LINE_PENDING_COMMANDS));
  if (input.bankAccount) {
    countQuery = countQuery.where('l.bank_account', '=', input.bankAccount);
  }
  const countRow = await countQuery.executeTakeFirst();
  const totalOpenCount = Number(countRow?.cnt ?? '0');

  let openQuery = ctx.trx
    .selectFrom('ludy_finance.bank_line as l')
    .select('l.id')
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', legalEntityId)
    .where('l.value_date', '<=', effectiveDate)
    .where(sql<boolean>`l.amount <> 0`)
    .where(openBankLine('l', BANK_LINE_PENDING_COMMANDS));
  if (input.bankAccount) {
    openQuery = openQuery.where('l.bank_account', '=', input.bankAccount);
  }
  const foundIds = await openQuery
    .orderBy('l.value_date', 'asc')
    .orderBy('l.import_id', 'asc')
    .orderBy('l.position', 'asc')
    .limit(input.maxLines)
    .execute();

  const selectedIds = foundIds.map((r) => r.id);
  const overflowCount = Math.max(0, totalOpenCount - selectedIds.length);

  if (selectedIds.length === 0) {
    ctx.audit({
      dispatch_kind: 'bank_unmatched_triage_pack',
      legal_entity_id: legalEntityId,
      dispatch_key: input.idempotencyKey,
      status: 'empty',
      no_data: true,
      item_count: 0,
      posted_entries_created: 0,
      outbound_sends_created: 0,
      bank_transfers_created: 0,
    });
    return zVyLyDispatchResult.parse({
      kind: 'bank_unmatched_triage_pack',
      status: 'empty',
      legalEntityId,
      idempotencyKey: input.idempotencyKey,
      packKey: null,
      currency,
      itemCount: 0,
      totalAmount: '0',
      createdProposalIds: [],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    });
  }

  const loadedLines = await findBankLines(queryCtx, selectedIds);
  const byId = new Map(loadedLines.map((line) => [line.id, line]));
  const orderedLines = selectedIds.flatMap((id) => {
    const line = byId.get(id);
    return line ? [line] : [];
  });
  const parties = await readParties(queryCtx);
  const matchedByLine = await lineMatchesFor(queryCtx, orderedLines, parties, currency);
  const suggestCache: BankAccountSuggestCache = {
    booksByKey: new Map(),
    optionsByKey: new Map(),
  };

  // Strictly zero-PII structural projection: never copy raw bank descriptions, references, or counterparty accounts.
  const items: VyLyBankUnmatchedTriageItem[] = [];
  const itemAmounts: string[] = [];
  let itemCount = 0;
  let suggestedCount = 0;
  let ambiguousCount = 0;
  let zeroSkipped = 0;
  for (const line of orderedLines) {
    const amountDec = money(line.amount);
    if (amountDec.isZero()) {
      zeroSkipped += 1;
      continue;
    }
    const direction: 'in' | 'out' = amountDec.isNegative() ? 'out' : 'in';
    const match = matchedByLine.get(line.id);
    const emptyRead: BankAccountSuggestRead = {
      eligible: false,
      direction,
      description: '',
      options: [],
      learned: null,
      keyword: null,
    };
    const suggestion = match
      ? await suggestBankLineAccountFromMatch(queryCtx, line, currency, match.made, suggestCache)
      : { regime: null, read: emptyRead };
    const hasPartyMatch = Boolean(match && (match.made.suggested !== null || match.made.candidates.length > 0));
    const picked = suggestion.read.eligible
      ? suggestion.read.learned
        ? { source: 'learned' as const, account: suggestion.read.learned }
        : suggestion.read.keyword
          ? { source: 'keyword' as const, account: suggestion.read.keyword }
          : { source: 'none' as const, account: null }
      : hasPartyMatch
        ? { source: 'party_match' as const, account: null }
        : { source: 'none' as const, account: null };
    const absAmount = amountDec.abs().toFixed();
    itemAmounts.push(absAmount);
    itemCount += 1;
    if (picked.account !== null) suggestedCount += 1;
    if (line.ambiguous) ambiguousCount += 1;
    items.push({
      bankLineId: line.id,
      bankAccount: line.bankAccount,
      date: line.date,
      direction,
      amount: absAmount,
      currency,
      ambiguous: line.ambiguous,
      regime: suggestion.regime,
      suggestionSource: picked.source,
      suggestedAccountCode: picked.account?.code ?? null,
      suggestedAccountName: picked.account ? picked.account.name.slice(0, 160) : null,
      confidenceTier: picked.account && suggestion.read.confidenceTier ? suggestion.read.confidenceTier : null,
      confidenceScore: picked.account && suggestion.read.confidenceScore ? suggestion.read.confidenceScore : null,
    });
  }

  if (items.length === 0) {
    ctx.audit({
      dispatch_kind: 'bank_unmatched_triage_pack',
      legal_entity_id: legalEntityId,
      dispatch_key: input.idempotencyKey,
      status: 'empty',
      item_count: 0,
      skipped_count: zeroSkipped,
      posted_entries_created: 0,
      outbound_sends_created: 0,
      bank_transfers_created: 0,
    });
    return zVyLyDispatchResult.parse({
      kind: 'bank_unmatched_triage_pack',
      status: 'empty',
      legalEntityId,
      idempotencyKey: input.idempotencyKey,
      packKey: null,
      currency,
      itemCount: 0,
      totalAmount: '0',
      createdProposalIds: [],
      reusedProposalIds: [],
      skippedCount: zeroSkipped,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    });
  }

  const totalAmount = sumDecimalStrings(itemAmounts);

  const payload: VyLyDraftAckPayload = zVyLyDraftAckPayload.parse({
    source: 'vy_to_ly',
    draftType: 'bank_unmatched_triage_pack',
    legalEntityId,
    dispatchKey: input.idempotencyKey,
    dispatchRequestHash: requestHash,
    bankAccount: input.bankAccount ?? null,
    asOfDate: effectiveDate,
    currency,
    totalAmount,
    itemCount: items.length,
    totalOpenCount,
    suggestedCount,
    ambiguousCount,
    items,
    reconciliation: reconciliationBrief(await loadBankReconciliationSummary(queryCtx, legalEntityId, 30)),
    taintedAiInput: Boolean(input.taintedAiInput),
    requiresHumanApproval: true,
    bankTransferAllowed: false,
    ledgerPostAllowed: false,
  });

  const countLabel =
    totalOpenCount > items.length ? `${items.length}/${totalOpenCount}` : `${items.length}`;
  const title = `Vy -> Ly: Phân loại ${countLabel} dòng sao kê chưa khớp (${suggestedCount} có gợi ý TK, ${totalAmount} ${currency}) - Chỉ rà soát, chưa ghi sổ`.slice(0, 300);
  const approvers = await eligibleApprovers(ctx.trx, ctx.orgId, VY_LY_DRAFT_ACK_COMMAND);
  const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  if (!actorUserId) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới điều phối được tác vụ Vy -> Ly');
  }

  const inserted = await ctx.trx
    .insertInto('ludy_kernel.proposal')
    .values({
      org_id: ctx.orgId,
      kind: VY_LY_DRAFT_PROPOSAL_KIND,
      command: VY_LY_DRAFT_ACK_COMMAND,
      title,
      payload: JSON.stringify(payload),
      eligible_approvers: approvers,
      authors: JSON.stringify([{ type: 'user', id: actorUserId }]),
      tainted: true,
      legal_entity_id: legalEntityId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  ctx.audit({
    dispatch_kind: 'bank_unmatched_triage_pack',
    legal_entity_id: legalEntityId,
    dispatch_key: input.idempotencyKey,
    proposal_id: inserted.id,
    item_count: itemCount,
    suggested_count: suggestedCount,
    ambiguous_count: ambiguousCount,
    total_amount: totalAmount,
    currency,
    posted_entries_created: 0,
    outbound_sends_created: 0,
    bank_transfers_created: 0,
    tainted: true,
  });
  await ctx.activity('kernel.proposal', inserted.id, 'proposal.created', 'Vy giao Ly phân loại dòng sao kê chưa khớp chờ duyệt (chưa ghi sổ)');
  await ctx.emit('finance.vy_ly.draft_created', { proposalId: inserted.id, kind: VY_LY_DRAFT_PROPOSAL_KIND, draftType: 'bank_unmatched_triage_pack' });

  return zVyLyDispatchResult.parse({
    kind: 'bank_unmatched_triage_pack',
    status: 'prepared',
    legalEntityId,
    idempotencyKey: input.idempotencyKey,
    packKey: null,
    currency,
    itemCount: items.length,
    totalAmount,
    createdProposalIds: [inserted.id],
    reusedProposalIds: [],
    skippedCount: overflowCount + zeroSkipped,
    failedCount: 0,
    postedEntriesCreated: 0,
    outboundSendsCreated: 0,
    bankTransfersCreated: 0,
    requiresHumanApproval: true,
    tainted: true,
  });
}

async function handleBooksHealthAndUnusualEntriesPackDispatch(
  ctx: CommandContext,
  legalEntityId: string,
  input: Extract<VyLyDispatchInput, { kind: 'books_health_and_unusual_entries_pack' }>,
  requestHash: string,
): Promise<VyLyDispatchResult> {
  if (ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới điều phối được báo cáo sức khỏe sổ sách và bút toán bất thường',
    );
  }
  const existing = await findExistingDraftProposal(
    ctx,
    legalEntityId,
    'books_health_and_unusual_entries_pack',
    input.idempotencyKey,
  );
  if (existing) {
    return reuseResultFromProposal(
      'books_health_and_unusual_entries_pack',
      legalEntityId,
      input.idempotencyKey,
      requestHash,
      existing,
    );
  }

  const queryCtx = ctx as unknown as QueryContext;
  const lang = input.lang ?? 'vi';
  // Enforce ended-month-only rule fail-closed before running Books Health queries.
  const unusual = await financeUnusualEntriesQuery.handler(queryCtx, {
    month: input.month,
    legalEntityId,
  });
  const health = await financeBooksHealthSummary.handler(queryCtx, {
    month: input.month,
    legalEntityId,
    locale: lang,
  });
  const locale = await orgLocale(ctx);
  const effectiveDate = await databaseToday(ctx.trx);
  const currency = (health.bookCurrency ?? locale.baseCurrency).trim().toUpperCase();
  const localizationPack = health.localizationPack === 'global' ? 'global' : 'vn';

  // Respect empty-org no_data semantics: do not stage a fake clean brief when there is no activity.
  const hasData =
    health.hasData !== false ||
    !unusual.empty ||
    unusual.hits.length > 0 ||
    unusual.reviewed > 0;
  if (!hasData) {
    ctx.audit({
      dispatch_kind: 'books_health_and_unusual_entries_pack',
      legal_entity_id: legalEntityId,
      dispatch_key: input.idempotencyKey,
      month: input.month,
      status: 'empty',
      no_data: true,
      item_count: 0,
      posted_entries_created: 0,
      outbound_sends_created: 0,
      bank_transfers_created: 0,
    });
    return zVyLyDispatchResult.parse({
      kind: 'books_health_and_unusual_entries_pack',
      status: 'empty',
      legalEntityId,
      idempotencyKey: input.idempotencyKey,
      packKey: null,
      currency,
      itemCount: 0,
      totalAmount: '0',
      createdProposalIds: [],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    });
  }

  const checks: VyLyBooksHealthCheckItem[] = health.items
    .slice(0, VY_LY_BOOKS_HEALTH_CHECKS_MAX)
    .map((item) => {
      const deducted = Math.max(0, Math.min(100, Math.round(item.weightDeducted)));
      return {
        key: item.key,
        count: Math.max(0, Math.trunc(item.count)),
        severity: item.severity,
        weightDeducted: deducted,
        maxWeight: Math.max(0, Math.min(100, Math.round(item.maxWeight ?? deducted))),
        recoverablePoints: Math.max(0, Math.min(100, Math.round(item.recoverablePoints ?? deducted))),
      };
    });

  // Strictly zero-PII structural projection: omit raw descriptions, party IDs/names, and invoice numbers.
  const items: VyLyUnusualEntryBriefItem[] = unusual.hits
    .slice(0, VY_LY_UNUSUAL_ENTRIES_ITEMS_MAX)
    .map((hit) => ({
      rule: hit.rule,
      entryId: hit.entryId,
      entryDate: hit.entryDate,
      sourceKind: hit.sourceKind,
      amount: money(hit.amount).abs().toFixed(),
      accountCode: hit.accountCode ? hit.accountCode.slice(0, 20) : null,
      accountName: hit.accountName ? hit.accountName.slice(0, 160) : null,
      groupAmount: hit.groupAmount !== null ? money(hit.groupAmount).abs().toFixed() : null,
      usual: hit.usual !== null ? money(hit.usual).abs().toFixed() : null,
      historyCount: hit.historyCount !== null ? Math.max(0, Math.trunc(hit.historyCount)) : null,
      ratio: hit.ratio ? hit.ratio.slice(0, 24) : null,
      direction: hit.direction,
      basis: hit.basis,
      day: hit.day,
      control: hit.control,
      otherEntryId: hit.otherEntryId,
      otherEntryDate: hit.otherEntryDate,
    }));

  const score = Math.max(0, Math.min(100, Math.round(health.score)));
  // Sum over distinct entryId values so an entry matching multiple rules is not double-counted.
  const amountByEntryId = new Map<string, string>();
  for (const item of items) {
    const key = item.entryId.toLowerCase();
    if (!amountByEntryId.has(key)) amountByEntryId.set(key, item.amount);
  }
  const totalAmount = sumDecimalStrings([...amountByEntryId.values()]);
  const payload: VyLyDraftAckPayload = zVyLyDraftAckPayload.parse({
    source: 'vy_to_ly',
    draftType: 'books_health_and_unusual_entries_pack',
    legalEntityId,
    dispatchKey: input.idempotencyKey,
    dispatchRequestHash: requestHash,
    month: input.month,
    asOfDate: effectiveDate,
    currency,
    localizationPack,
    hasData: health.hasData !== false,
    score,
    band: health.band,
    priorityHintCode: health.priorityHint.hintCode ?? (health.hasData === false ? 'no_data' : 'healthy'),
    priorityHintText: health.priorityHint.text.slice(0, 300),
    receivedPendingReview: Math.max(0, Math.trunc(health.receivedPendingReview)),
    overdueCount: Math.max(0, Math.trunc(health.overdueCount)),
    checks,
    unusualMoreHits: Math.max(0, Math.trunc(unusual.moreHits)),
    unusualReviewedCount: Math.max(0, Math.trunc(unusual.reviewed)),
    totalAmount,
    itemCount: items.length,
    items,
    taintedAiInput: Boolean(input.taintedAiInput),
    requiresHumanApproval: true,
    outboundSendAllowed: false,
    ledgerPostAllowed: false,
    autoReviewMarkAllowed: false,
  });

  const scoreLabel = health.hasData === false ? '-' : String(score);
  const title = `Vy -> Ly: Sức khỏe sổ sách ${input.month} (${scoreLabel}/100, ${items.length} bút toán bất thường) - Chỉ rà soát, chưa ghi sổ`.slice(0, 300);
  const approvers = await eligibleApprovers(ctx.trx, ctx.orgId, VY_LY_DRAFT_ACK_COMMAND);
  const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  if (!actorUserId) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới điều phối được tác vụ Vy -> Ly');
  }

  const inserted = await ctx.trx
    .insertInto('ludy_kernel.proposal')
    .values({
      org_id: ctx.orgId,
      kind: VY_LY_DRAFT_PROPOSAL_KIND,
      command: VY_LY_DRAFT_ACK_COMMAND,
      title,
      payload: JSON.stringify(payload),
      eligible_approvers: approvers,
      authors: JSON.stringify([{ type: 'user', id: actorUserId }]),
      tainted: true,
      legal_entity_id: legalEntityId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  ctx.audit({
    dispatch_kind: 'books_health_and_unusual_entries_pack',
    legal_entity_id: legalEntityId,
    dispatch_key: input.idempotencyKey,
    month: input.month,
    proposal_id: inserted.id,
    score,
    band: health.band,
    item_count: items.length,
    unusual_more_hits: unusual.moreHits,
    total_amount: totalAmount,
    currency,
    posted_entries_created: 0,
    outbound_sends_created: 0,
    bank_transfers_created: 0,
    tainted: true,
  });
  await ctx.activity('kernel.proposal', inserted.id, 'proposal.created', 'Vy giao Ly lập báo cáo sức khỏe sổ sách và bút toán bất thường chờ rà soát (chưa ghi sổ)');
  await ctx.emit('finance.vy_ly.draft_created', { proposalId: inserted.id, kind: VY_LY_DRAFT_PROPOSAL_KIND, draftType: 'books_health_and_unusual_entries_pack' });

  return zVyLyDispatchResult.parse({
    kind: 'books_health_and_unusual_entries_pack',
    status: 'prepared',
    legalEntityId,
    idempotencyKey: input.idempotencyKey,
    packKey: null,
    currency,
    itemCount: items.length,
    totalAmount,
    createdProposalIds: [inserted.id],
    reusedProposalIds: [],
    skippedCount: Math.max(0, Math.trunc(unusual.moreHits)),
    failedCount: 0,
    postedEntriesCreated: 0,
    outboundSendsCreated: 0,
    bankTransfersCreated: 0,
    requiresHumanApproval: true,
    tainted: true,
  });
}

function buildShortfallWeeks(
  series: readonly { readonly date: string; readonly balance: string }[],
): VyLyCashShortfallWeekItem[] {
  const weeks: VyLyCashShortfallWeekItem[] = [];
  for (let w = 0; w < VY_LY_CASH_SHORTFALL_WEEKS_MAX; w += 1) {
    const slice = series.slice(w * 7, w * 7 + 7);
    if (slice.length === 0) break;
    let minDay = slice[0]!;
    let minBal = money(minDay.balance);
    for (let i = 1; i < slice.length; i += 1) {
      const candidate = slice[i]!;
      const bal = money(candidate.balance);
      if (bal.lessThan(minBal)) {
        minBal = bal;
        minDay = candidate;
      }
    }
    if (minBal.isNegative()) {
      weeks.push({
        week: w + 1,
        startDate: slice[0]!.date,
        endDate: slice[slice.length - 1]!.date,
        minBalance: canonical(minBal),
        minDate: minDay.date,
        shortfall: canonical(minBal.abs()),
      });
    }
  }
  return weeks;
}

function buildBadDebtBuckets(
  rows: readonly {
    readonly band: (typeof RECEIVABLE_REVIEW_BANDS)[number];
    readonly amountDue: string;
    readonly provision: string;
  }[],
): { buckets: VyLyBadDebtBucketItem[]; overdueTotal: string } {
  const acc = new Map<
    (typeof RECEIVABLE_REVIEW_BANDS)[number],
    { count: number; amountDue: ReturnType<typeof money>; provision: ReturnType<typeof money> }
  >();
  let overdue = money('0');
  for (const row of rows) {
    const due = money(row.amountDue);
    const prov = money(row.provision);
    overdue = overdue.plus(due);
    const existing = acc.get(row.band);
    if (existing) {
      existing.count += 1;
      existing.amountDue = existing.amountDue.plus(due);
      existing.provision = existing.provision.plus(prov);
    } else {
      acc.set(row.band, { count: 1, amountDue: due, provision: prov });
    }
  }
  const buckets: VyLyBadDebtBucketItem[] = [];
  for (const band of RECEIVABLE_REVIEW_BANDS) {
    const entry = acc.get(band);
    if (!entry || entry.count === 0) continue;
    buckets.push({
      band,
      invoiceCount: entry.count,
      amountDue: canonical(entry.amountDue),
      referencePercent: REFERENCE_PERCENT[band],
      requiredProvision: canonical(entry.provision),
    });
  }
  return { buckets, overdueTotal: canonical(overdue) };
}

async function handleBadDebtAndCashForecastPackDispatch(
  ctx: CommandContext,
  legalEntityId: string,
  input: Extract<VyLyDispatchInput, { kind: 'bad_debt_and_cash_forecast_pack' }>,
  requestHash: string,
): Promise<VyLyDispatchResult> {
  if (ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới điều phối được báo cáo dự phòng nợ xấu và dự báo dòng tiền',
    );
  }
  const existing = await findExistingDraftProposal(
    ctx,
    legalEntityId,
    'bad_debt_and_cash_forecast_pack',
    input.idempotencyKey,
  );
  if (existing) {
    return reuseResultFromProposal(
      'bad_debt_and_cash_forecast_pack',
      legalEntityId,
      input.idempotencyKey,
      requestHash,
      existing,
    );
  }

  const queryCtx = ctx as unknown as QueryContext;
  const dbToday = await databaseToday(ctx.trx);
  // Clamp future dates once so badDebtProvision and financeCashForecast share one reporting date.
  const effectiveAsOf = input.asOfDate !== undefined && input.asOfDate < dbToday ? input.asOfDate : dbToday;
  const includeTaxEstimates = input.includeTaxEstimates ?? true;
  const lang = input.lang ?? 'vi';

  // badDebtProvision internally calls provisionBalance(ctx, legalEntityId, asOf, accounts.provision),
  // reusing both without issuing a duplicate aggregate scan on ludy_finance.journal_line.
  const [provision, forecast, locale] = await Promise.all([
    badDebtProvision(queryCtx, { asOf: effectiveAsOf, legalEntityId, overrides: [] }),
    financeCashForecast(queryCtx, {
      asOf: effectiveAsOf,
      legalEntityId,
      includeTaxEstimates,
    }),
    orgLocale(ctx),
  ]);

  const currency = (provision.bookCurrency ?? locale.baseCurrency).trim().toUpperCase();
  const hasForecastMovement =
    forecast.topItems.length > 0 ||
    forecast.checkpoints.some((c) => !money(c.receipts).isZero() || !money(c.payments).isZero());
  const hasData =
    !forecast.empty ||
    hasForecastMovement ||
    provision.rows.length > 0 ||
    !money(provision.existing).isZero() ||
    !money(provision.undated).isZero();

  if (!hasData) {
    ctx.audit({
      dispatch_kind: 'bad_debt_and_cash_forecast_pack',
      legal_entity_id: legalEntityId,
      dispatch_key: input.idempotencyKey,
      as_of_date: effectiveAsOf,
      status: 'empty',
      no_data: true,
      item_count: 0,
      posted_entries_created: 0,
      outbound_sends_created: 0,
      bank_transfers_created: 0,
    });
    return zVyLyDispatchResult.parse({
      kind: 'bad_debt_and_cash_forecast_pack',
      status: 'empty',
      legalEntityId,
      idempotencyKey: input.idempotencyKey,
      packKey: null,
      currency,
      itemCount: 0,
      totalAmount: '0',
      createdProposalIds: [],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    });
  }

  const regime =
    provision.regime ?? (await effectiveBooksRegime(queryCtx, legalEntityId, effectiveAsOf)).regime;
  const accounts = provision.accounts ?? badDebtAccountsFor(regime);

  // Strictly zero-PII aggregate aging/provision buckets (zero party names, party IDs, or invoice numbers).
  const { buckets, overdueTotal } = buildBadDebtBuckets(provision.rows);
  const shortfallWeeks = buildShortfallWeeks(forecast.series);

  const requiredDec = money(provision.required);
  const bookedDec = money(provision.existing);
  const diffDec = money(provision.difference);
  const lowDec = money(forecast.low.balance);
  const shortfallDec = lowDec.isNegative() ? lowDec.abs() : money('0');
  const totalExposureDec = diffDec.abs().plus(shortfallDec);

  const checkpointOf = (days: 30 | 60 | 90): string =>
    forecast.checkpoints.find((c) => c.days === days)?.balance ??
    forecast.series[days]?.balance ??
    forecast.low.balance;

  const day30Balance = canonical(money(checkpointOf(30)));
  const day60Balance = canonical(money(checkpointOf(60)));
  const day90Balance = canonical(money(checkpointOf(90)));
  const requiredProvision = canonical(requiredDec);
  const bookedProvision = canonical(bookedDec);
  const provisionDifference = canonical(diffDec);
  const shortfallAmount = canonical(shortfallDec);
  const totalAmount = canonical(totalExposureDec);
  const itemCount = buckets.length + shortfallWeeks.length;

  const regimeLabel = ACCOUNTING_STANDARD_META[regime].shortLabel;
  const reviewBriefRaw =
    lang === 'en'
      ? `${regimeLabel} (${accounts.provision}/${accounts.expense}): required allowance ${requiredProvision} vs booked ${bookedProvision} ${currency} (${provision.kind}: ${provisionDifference}). 13-week low ${canonical(lowDec)} ${currency} on ${forecast.low.date} (${shortfallWeeks.length} shortfall weeks). Review only; nothing posted, sent, or transferred.`
      : `${regimeLabel} (TK ${accounts.provision}/TK ${accounts.expense}): dự phòng cần trích ${requiredProvision} so với đã trích ${bookedProvision} ${currency} (${provision.kind === 'top_up' ? 'trích thêm' : provision.kind === 'release' ? 'hoàn nhập' : 'không đổi'}: ${provisionDifference}). Điểm thấp 13 tuần ${canonical(lowDec)} ${currency} ngày ${forecast.low.date} (${shortfallWeeks.length} tuần thiếu hụt). Chỉ rà soát; chưa ghi sổ, gửi hay chuyển khoản.`;
  const reviewBrief = reviewBriefRaw.slice(0, 600);

  const payload: VyLyDraftAckPayload = zVyLyDraftAckPayload.parse({
    source: 'vy_to_ly',
    draftType: 'bad_debt_and_cash_forecast_pack',
    legalEntityId,
    dispatchKey: input.idempotencyKey,
    dispatchRequestHash: requestHash,
    asOfDate: effectiveAsOf,
    currency,
    regime,
    badDebt: {
      expenseAccount: accounts.expense,
      provisionAccount: accounts.provision,
      ruleSource: provision.rule.source.slice(0, 120),
      ruleExpired: provision.rule.expired,
      overdueTotal,
      undatedReceivables: canonical(money(provision.undated)),
      requiredProvision,
      bookedProvision,
      provisionDifference,
      provisionKind: provision.kind,
      truncated: provision.truncated,
      buckets,
    },
    cashForecast: {
      openingCash: canonical(money(forecast.openingCash)),
      day30Balance,
      day60Balance,
      day90Balance,
      lowDate: forecast.low.date,
      lowBalance: canonical(lowDec),
      shortfallAmount,
      overdueReceiptsNotCounted: canonical(money(forecast.overdueReceiptsNotCounted)),
      unlinkedReceivablesNotCounted: canonical(money(forecast.unlinkedReceivablesNotCounted)),
      includeTaxEstimates,
      hasDipAlert: Boolean(forecast.cashDipAlert),
      truncated: forecast.truncated,
      shortfallWeeks,
    },
    reviewBrief,
    totalAmount,
    itemCount,
    taintedAiInput: Boolean(input.taintedAiInput),
    requiresHumanApproval: true,
    outboundSendAllowed: false,
    ledgerPostAllowed: false,
    bankTransferAllowed: false,
  });

  const title = `Vy -> Ly: Dự phòng nợ xấu (TK ${accounts.provision}: ${provisionDifference} ${currency}) & dự báo tiền 13 tuần (${shortfallWeeks.length} tuần thiếu hụt) - Chỉ rà soát, chưa ghi sổ`.slice(0, 300);
  const approvers = await eligibleApprovers(ctx.trx, ctx.orgId, VY_LY_DRAFT_ACK_COMMAND);
  const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  if (!actorUserId) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới điều phối được tác vụ Vy -> Ly');
  }

  const inserted = await ctx.trx
    .insertInto('ludy_kernel.proposal')
    .values({
      org_id: ctx.orgId,
      kind: VY_LY_DRAFT_PROPOSAL_KIND,
      command: VY_LY_DRAFT_ACK_COMMAND,
      title,
      payload: JSON.stringify(payload),
      eligible_approvers: approvers,
      authors: JSON.stringify([{ type: 'user', id: actorUserId }]),
      tainted: true,
      legal_entity_id: legalEntityId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  ctx.audit({
    dispatch_kind: 'bad_debt_and_cash_forecast_pack',
    legal_entity_id: legalEntityId,
    dispatch_key: input.idempotencyKey,
    as_of_date: effectiveAsOf,
    proposal_id: inserted.id,
    provision_account: accounts.provision,
    expense_account: accounts.expense,
    provision_kind: provision.kind,
    shortfall_weeks: shortfallWeeks.length,
    item_count: itemCount,
    total_amount: totalAmount,
    currency,
    posted_entries_created: 0,
    outbound_sends_created: 0,
    bank_transfers_created: 0,
    tainted: true,
  });
  await ctx.activity('kernel.proposal', inserted.id, 'proposal.created', 'Vy giao Ly lập báo cáo dự phòng nợ xấu và dự báo tiền 13 tuần chờ rà soát (chưa ghi sổ)');
  await ctx.emit('finance.vy_ly.draft_created', { proposalId: inserted.id, kind: VY_LY_DRAFT_PROPOSAL_KIND, draftType: 'bad_debt_and_cash_forecast_pack' });

  return zVyLyDispatchResult.parse({
    kind: 'bad_debt_and_cash_forecast_pack',
    status: 'prepared',
    legalEntityId,
    idempotencyKey: input.idempotencyKey,
    packKey: null,
    currency,
    itemCount,
    totalAmount,
    createdProposalIds: [inserted.id],
    reusedProposalIds: [],
    skippedCount: 0,
    failedCount: 0,
    postedEntriesCreated: 0,
    outboundSendsCreated: 0,
    bankTransfersCreated: 0,
    requiresHumanApproval: true,
    tainted: true,
  });
}

export function formatCitExpenseProposalTitle(params: {
  readonly period: string;
  readonly varianceMonth: string;
  readonly flaggedInvoiceCount: number;
  readonly totalCitExposure: string;
  readonly currency: string;
  readonly varianceLineCount: number;
}): string {
  if (params.varianceMonth !== params.period) {
    return `Vy -> Ly: Chứng từ TNDN kỳ ${params.period} (${params.flaggedInvoiceCount} HĐ, ${params.totalCitExposure} ${params.currency}) & biến động chi phí tháng ${params.varianceMonth} (${params.varianceLineCount} TK) - Chỉ rà soát, chưa ghi sổ`.slice(
      0,
      300,
    );
  }
  return `Vy -> Ly: Chứng từ TNDN (${params.flaggedInvoiceCount} HĐ, ${params.totalCitExposure} ${params.currency}) & biến động chi phí kỳ ${params.period} (${params.varianceLineCount} TK) - Chỉ rà soát, chưa ghi sổ`.slice(
    0,
    300,
  );
}

export function formatCitExpenseActivityMessage(period: string, varianceMonth: string): string {
  if (varianceMonth !== period) {
    return `Vy giao Ly lập báo cáo chứng từ TNDN kỳ ${period} và biến động chi phí tháng ${varianceMonth} chờ rà soát (chưa ghi sổ)`;
  }
  return `Vy giao Ly lập báo cáo chứng từ TNDN và biến động chi phí kỳ ${period} chờ rà soát (chưa ghi sổ)`;
}

function expandCitExpensePeriodMonths(period: string): { months: string[]; varianceMonth: string } {
  const qMatch = period.match(/^(\d{4})-Q([1-4])$/);
  if (!qMatch) {
    return { months: [period], varianceMonth: period };
  }
  const year = qMatch[1]!;
  const q = Number(qMatch[2]);
  const start = (q - 1) * 3 + 1;
  const months = [
    `${year}-${String(start).padStart(2, '0')}`,
    `${year}-${String(start + 1).padStart(2, '0')}`,
    `${year}-${String(start + 2).padStart(2, '0')}`,
  ];
  return { months, varianceMonth: months[2]! };
}

async function handleCitEvidenceAndExpenseVariancePackDispatch(
  ctx: CommandContext,
  legalEntityId: string,
  input: Extract<VyLyDispatchInput, { kind: 'cit_evidence_and_expense_variance_pack' }>,
  requestHash: string,
): Promise<VyLyDispatchResult> {
  if (ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới điều phối được báo cáo chứng từ TNDN và biến động chi phí',
    );
  }
  const existing = await findExistingDraftProposal(
    ctx,
    legalEntityId,
    'cit_evidence_and_expense_variance_pack',
    input.idempotencyKey,
  );
  if (existing) {
    return reuseResultFromProposal(
      'cit_evidence_and_expense_variance_pack',
      legalEntityId,
      input.idempotencyKey,
      requestHash,
      existing,
    );
  }

  const queryCtx = ctx as unknown as QueryContext;
  const lang = input.lang ?? 'vi';
  const { months, varianceMonth } = expandCitExpensePeriodMonths(input.period);

  // Run financeExpenseVariance first so unended periods fail fast with MONTH_NOT_ENDED (422)
  // before running up to 3 CIT evidence scans. Keep all awaits sequential on ctx.trx (single pg.Client).
  const variance = await financeExpenseVariance(queryCtx, {
    month: varianceMonth,
    legalEntityId,
  });
  const locale = await orgLocale(ctx);
  const dbToday = await databaseToday(ctx.trx);
  const currency = locale.baseCurrency.trim().toUpperCase();
  const isVndBook = currency === 'VND';

  // Vietnamese CIT deductibility rules (roundVnd / Decree 320) apply strictly to VND books;
  // for non-VND Global entities, skip the Vietnamese CIT scan so currencies are never mixed.
  let scannedDocumentCount = 0;
  let flaggedInvoiceCount = 0;
  let completeInvoiceCount = 0;
  let pendingReviewInvoiceCount = 0;
  let waitingClientInvoiceCount = 0;
  let incompleteInvoiceCount = 0;
  let totalRequiredItems = 0;
  let uploadedItemCount = 0;
  let receivedPendingReviewItemCount = 0;
  let waitingClientItemCount = 0;
  let missingItemCount = 0;
  let totalCitExposureDec = money('0');
  let citRate = '0';
  let sourceTruncated = false;
  const categoryCounts = new Map<VyLyCitEvidenceCategoryCountItem['category'], number>();

  if (isVndBook && months.length === 1) {
    const cit = await evaluateCitExpenseEvidencePeriod(queryCtx, {
      month: months[0]!,
      legalEntityId,
    });
    const s = cit.summary;
    scannedDocumentCount = s.scannedDocumentCount;
    flaggedInvoiceCount = s.flaggedInvoiceCount;
    completeInvoiceCount = s.completeInvoiceCount;
    pendingReviewInvoiceCount = s.pendingReviewInvoiceCount;
    waitingClientInvoiceCount = s.waitingClientInvoiceCount;
    incompleteInvoiceCount = s.incompleteInvoiceCount;
    totalRequiredItems = s.totalRequiredItems;
    uploadedItemCount = s.uploadedItemCount;
    receivedPendingReviewItemCount = s.receivedPendingReviewItemCount;
    waitingClientItemCount = s.waitingClientItemCount;
    missingItemCount = s.missingItemCount;
    totalCitExposureDec = money(s.totalCitExposureVnd);
    citRate = s.citRate;
    sourceTruncated = cit.sourceTruncated || s.sourceTruncated;
    for (const cat of CIT_EVIDENCE_CATEGORY_VALUES) {
      const count = s.byCategory[cat];
      if (count > 0) categoryCounts.set(cat, count);
    }
  } else if (isVndBook && months.length > 1) {
    // Quarterly scan: deduplicate flagged invoices by documentId so an invoice dated in month 1
    // and posted in month 2 of the same quarter is counted exactly once.
    const uniqueInvoices = new Map<
      string,
      Awaited<ReturnType<typeof evaluateCitExpenseEvidencePeriod>>['invoices'][number]
    >();
    let perMonthScannedSum = 0;
    for (const month of months) {
      const cit = await evaluateCitExpenseEvidencePeriod(queryCtx, {
        month,
        legalEntityId,
      });
      citRate = cit.summary.citRate;
      perMonthScannedSum += cit.summary.scannedDocumentCount;
      sourceTruncated = sourceTruncated || cit.sourceTruncated || cit.summary.sourceTruncated;
      for (const inv of cit.invoices) {
        // An invoice dated in another month of the same quarter belongs to its own invoice month
        // and must not be counted (or spuriously flagged as cross_period_accrual) from a later month.
        const invMonth = inv.invoiceDate.slice(0, 7);
        if (months.includes(invMonth) && invMonth !== month) continue;
        if (!uniqueInvoices.has(inv.documentId)) {
          uniqueInvoices.set(inv.documentId, inv);
        }
      }
    }
    const qFrom = monthBounds(months[0]!).from;
    const qLast = monthBounds(months[months.length - 1]!).last;
    const qScanRes = await sql<{ n: string }>`
      WITH in_period_ids AS (
        SELECT d.id
        FROM ludy_finance.purchase_document d
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.direction = 'purchase'
          AND d.invoice_date >= ${qFrom}::date
          AND d.invoice_date <= ${qLast}::date
          AND d.legal_entity_id = ${legalEntityId}::uuid
      ),
      cross_period_candidates AS MATERIALIZED (
        SELECT d.id, e.id AS entry_id, e.source_id, e.source_revision
        FROM ludy_finance.journal_entry e
        JOIN ludy_finance.purchase_document d
          ON d.org_id = e.org_id
         AND d.id = e.source_id
         AND d.legal_entity_id = e.legal_entity_id
         AND d.direction = 'purchase'
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND e.legal_entity_id = ${legalEntityId}::uuid
          AND e.source_type = 'finance.purchase_document'
          AND e.entry_date >= ${qFrom}::date
          AND e.entry_date <= ${qLast}::date
          AND e.reverses_entry_id IS NULL
          AND (d.invoice_date < ${qFrom}::date OR d.invoice_date > ${qLast}::date)
      ),
      cross_period_ids AS (
        SELECT c.id
        FROM cross_period_candidates c
        WHERE NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry later
          WHERE later.org_id = ${ctx.orgId}::uuid
            AND later.source_type = 'finance.purchase_document'
            AND later.source_id = c.source_id
            AND later.source_revision > c.source_revision
        )
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry r
          WHERE r.org_id = ${ctx.orgId}::uuid
            AND r.reverses_entry_id = c.entry_id
        )
      ),
      scoped AS (
        SELECT id FROM in_period_ids
        UNION
        SELECT id FROM cross_period_ids
      )
      SELECT pg_catalog.count(*)::text AS n
      FROM scoped s
      JOIN ludy_finance.purchase_document d
        ON d.org_id = ${ctx.orgId}::uuid
       AND d.id = s.id
       AND d.legal_entity_id = ${legalEntityId}::uuid
      WHERE d.total > 0
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.purchase_document_void v
          WHERE v.org_id = d.org_id AND v.document_id = d.id
        )`.execute(ctx.trx);
    const rawQuarterScanned = Number(qScanRes.rows[0]?.n ?? 0);
    // When truncated, bound by the sum of each monthly scan's own evaluated count (each capped at
    // CIT_EVIDENCE_SCAN_DOC_LIMIT) so skewed quarters never overstate evaluated documents.
    scannedDocumentCount = sourceTruncated
      ? Math.min(rawQuarterScanned, perMonthScannedSum)
      : rawQuarterScanned;
    flaggedInvoiceCount = uniqueInvoices.size;
    for (const row of uniqueInvoices.values()) {
      if (row.status === 'complete') completeInvoiceCount += 1;
      else if (row.status === 'pending_review') pendingReviewInvoiceCount += 1;
      else if (row.status === 'waiting_client') waitingClientInvoiceCount += 1;
      else incompleteInvoiceCount += 1;
      totalRequiredItems += row.requiredCount;
      uploadedItemCount += row.uploadedCount;
      receivedPendingReviewItemCount += row.pendingReviewCount;
      waitingClientItemCount += row.waitingClientCount;
      missingItemCount += row.missingCount;
      totalCitExposureDec = totalCitExposureDec.plus(money(row.citExposure));
      for (const cat of row.categories) {
        categoryCounts.set(cat, (categoryCounts.get(cat) ?? 0) + 1);
      }
    }
  }

  const hasData = scannedDocumentCount > 0 || !variance.empty || variance.lines.length > 0;
  if (!hasData) {
    ctx.audit({
      dispatch_kind: 'cit_evidence_and_expense_variance_pack',
      legal_entity_id: legalEntityId,
      dispatch_key: input.idempotencyKey,
      period: input.period,
      status: 'empty',
      no_data: true,
      item_count: 0,
      posted_entries_created: 0,
      outbound_sends_created: 0,
      bank_transfers_created: 0,
    });
    return zVyLyDispatchResult.parse({
      kind: 'cit_evidence_and_expense_variance_pack',
      status: 'empty',
      legalEntityId,
      idempotencyKey: input.idempotencyKey,
      packKey: null,
      currency,
      itemCount: 0,
      totalAmount: '0',
      createdProposalIds: [],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    });
  }

  const categories: VyLyCitEvidenceCategoryCountItem[] = [];
  for (const cat of CIT_EVIDENCE_CATEGORY_VALUES) {
    const count = categoryCounts.get(cat) ?? 0;
    if (count > 0) {
      categories.push({ category: cat, invoiceCount: count });
    }
  }

  // Strictly zero-PII aggregate projection: drop variance contributor rows (party names/IDs/entry memos)
  // and omit CIT invoice/reminder rows (seller names, MST, invoice numbers).
  const varianceLines: VyLyExpenseVarianceBriefItem[] = variance.lines
    .slice(0, VY_LY_EXPENSE_VARIANCE_ITEMS_MAX)
    .map((line) => {
      const chosen = line.against === 'average' ? line.average : line.previous;
      return {
        accountCode: line.code.slice(0, 20),
        accountName: line.name ? line.name.slice(0, 160) : null,
        amount: canonical(money(line.amount)),
        basisAmount: chosen.basis !== null ? canonical(money(chosen.basis)) : null,
        changeAmount: chosen.change !== null ? canonical(money(chosen.change)) : null,
        percent: chosen.percent,
        direction: line.direction,
        against: line.against,
        isNew: line.isNew,
        vouchers: Math.max(0, Math.trunc(line.vouchers)),
      };
    });

  let varianceAbsSum = money('0');
  for (const line of varianceLines) {
    if (line.changeAmount !== null) {
      varianceAbsSum = varianceAbsSum.plus(money(line.changeAmount).abs());
    }
  }
  const totalCitExposure = canonical(totalCitExposureDec);
  const totalAmount = canonical(totalCitExposureDec.plus(varianceAbsSum));
  const itemCount = flaggedInvoiceCount + varianceLines.length;
  const regime = variance.regime;
  const regimeLabel = ACCOUNTING_STANDARD_META[regime].shortLabel;
  const topCodes = varianceLines.slice(0, 3).map((l) => l.accountCode).join(', ');

  const bothBasisMissing = variance.missing.previous && variance.missing.average;
  const partialBasisMissing = !bothBasisMissing && (variance.missing.previous || variance.missing.average);
  const varianceBriefEn = bothBasisMissing
    ? `Expense variance for ${varianceMonth}: not enough prior-period data to compare.`
    : `Expense variance for ${varianceMonth}: ${varianceLines.length} flagged accounts${topCodes ? ` (${topCodes})` : ''}${partialBasisMissing ? ' (partial comparison basis)' : ''}.`;
  const varianceBriefVi = bothBasisMissing
    ? `Biến động chi phí tháng ${varianceMonth}: chưa đủ dữ liệu kỳ trước để so sánh.`
    : `Biến động chi phí tháng ${varianceMonth}: ${varianceLines.length} tài khoản${topCodes ? ` (${topCodes})` : ''}${partialBasisMissing ? ' (thiếu một phần kỳ so sánh)' : ''}.`;

  const reviewBriefRaw =
    lang === 'en'
      ? isVndBook
        ? `${regimeLabel} (${input.period}): ${flaggedInvoiceCount} invoices flagged (${incompleteInvoiceCount} incomplete, ${missingItemCount} missing items, CIT exposure ${totalCitExposure} ${currency}). ${varianceBriefEn} Review only; nothing posted, sent, or transferred.`
        : `${regimeLabel} (${input.period}): VN CIT evidence checks apply to VND books only (skipped for ${currency}). ${varianceBriefEn} Review only; nothing posted, sent, or transferred.`
      : isVndBook
        ? `${regimeLabel} (${input.period}): ${flaggedInvoiceCount} hóa đơn cần kiểm tra chứng từ TNDN (${incompleteInvoiceCount} chưa đủ, ${missingItemCount} mục thiếu, rủi ro loại trừ ${totalCitExposure} ${currency}). ${varianceBriefVi} Chỉ rà soát; chưa ghi sổ, gửi hay chuyển khoản.`
        : `${regimeLabel} (${input.period}): Kiểm tra chứng từ TNDN Việt Nam chỉ áp dụng cho sổ VND (bỏ qua với ${currency}). ${varianceBriefVi} Chỉ rà soát; chưa ghi sổ, gửi hay chuyển khoản.`;
  const reviewBrief = reviewBriefRaw.slice(0, 600);

  const payload: VyLyDraftAckPayload = zVyLyDraftAckPayload.parse({
    source: 'vy_to_ly',
    draftType: 'cit_evidence_and_expense_variance_pack',
    legalEntityId,
    dispatchKey: input.idempotencyKey,
    dispatchRequestHash: requestHash,
    period: input.period,
    asOfDate: dbToday,
    currency,
    regime,
    citEvidence: {
      monthsCovered: months,
      scannedDocumentCount,
      flaggedInvoiceCount,
      completeInvoiceCount,
      pendingReviewInvoiceCount,
      waitingClientInvoiceCount,
      incompleteInvoiceCount,
      totalRequiredItems,
      uploadedItemCount,
      receivedPendingReviewItemCount,
      waitingClientItemCount,
      missingItemCount,
      totalCitExposure,
      citRate,
      sourceTruncated,
      categories,
    },
    expenseVariance: {
      month: variance.month,
      previousMonth: variance.previousMonth,
      thresholdAmount: canonical(money(variance.thresholds.amount)),
      thresholdPercent: variance.thresholds.percent,
      missingPrevious: variance.missing.previous,
      missingAverage: variance.missing.average,
      moreFlagged: Math.max(0, Math.trunc(variance.moreFlagged)),
      lines: varianceLines,
    },
    reviewBrief,
    totalAmount,
    itemCount,
    taintedAiInput: Boolean(input.taintedAiInput),
    requiresHumanApproval: true,
    outboundSendAllowed: false,
    ledgerPostAllowed: false,
    bankTransferAllowed: false,
  });

  const title = formatCitExpenseProposalTitle({
    period: input.period,
    varianceMonth,
    flaggedInvoiceCount,
    totalCitExposure,
    currency,
    varianceLineCount: varianceLines.length,
  });
  const approvers = await eligibleApprovers(ctx.trx, ctx.orgId, VY_LY_DRAFT_ACK_COMMAND);
  const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  if (!actorUserId) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới điều phối được tác vụ Vy -> Ly');
  }

  const inserted = await ctx.trx
    .insertInto('ludy_kernel.proposal')
    .values({
      org_id: ctx.orgId,
      kind: VY_LY_DRAFT_PROPOSAL_KIND,
      command: VY_LY_DRAFT_ACK_COMMAND,
      title,
      payload: JSON.stringify(payload),
      eligible_approvers: approvers,
      authors: JSON.stringify([{ type: 'user', id: actorUserId }]),
      tainted: true,
      legal_entity_id: legalEntityId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  ctx.audit({
    dispatch_kind: 'cit_evidence_and_expense_variance_pack',
    legal_entity_id: legalEntityId,
    dispatch_key: input.idempotencyKey,
    period: input.period,
    variance_month: varianceMonth,
    proposal_id: inserted.id,
    flagged_invoices: flaggedInvoiceCount,
    missing_items: missingItemCount,
    cit_exposure: totalCitExposure,
    variance_lines: varianceLines.length,
    item_count: itemCount,
    total_amount: totalAmount,
    currency,
    posted_entries_created: 0,
    outbound_sends_created: 0,
    bank_transfers_created: 0,
    tainted: true,
  });
  await ctx.activity('kernel.proposal', inserted.id, 'proposal.created', formatCitExpenseActivityMessage(input.period, varianceMonth));
  await ctx.emit('finance.vy_ly.draft_created', { proposalId: inserted.id, kind: VY_LY_DRAFT_PROPOSAL_KIND, draftType: 'cit_evidence_and_expense_variance_pack' });

  return zVyLyDispatchResult.parse({
    kind: 'cit_evidence_and_expense_variance_pack',
    status: 'prepared',
    legalEntityId,
    idempotencyKey: input.idempotencyKey,
    packKey: null,
    currency,
    itemCount,
    totalAmount,
    createdProposalIds: [inserted.id],
    reusedProposalIds: [],
    skippedCount: Math.max(0, Math.trunc(variance.moreFlagged)),
    failedCount: 0,
    postedEntriesCreated: 0,
    outboundSendsCreated: 0,
    bankTransfersCreated: 0,
    requiresHumanApproval: true,
    tainted: true,
  });
}

function roundMoney4(value: string): string {
  return canonical(money(value).toDecimalPlaces(4, Decimal.ROUND_HALF_UP));
}

function nonNegativeMoney4(value: string): string {
  return canonical(Decimal.max(money(value).toDecimalPlaces(4, Decimal.ROUND_HALF_UP), money('0')));
}

function roundMoney4OrNull(value: string | null | undefined): string | null {
  return value === null || value === undefined ? null : roundMoney4(value);
}

function nonNegativeMoney4OrNull(value: string | null | undefined): string | null {
  return value === null || value === undefined ? null : nonNegativeMoney4(value);
}

async function handleWorkingCapitalAndInventoryHealthPackDispatch(
  ctx: CommandContext,
  legalEntityId: string,
  input: Extract<VyLyDispatchInput, { kind: 'working_capital_and_inventory_health_pack' }>,
  requestHash: string,
): Promise<VyLyDispatchResult> {
  if (ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới điều phối được báo cáo vốn lưu động và sức khỏe tồn kho',
    );
  }
  const existing = await findExistingDraftProposal(
    ctx,
    legalEntityId,
    'working_capital_and_inventory_health_pack',
    input.idempotencyKey,
  );
  if (existing) {
    return reuseResultFromProposal(
      'working_capital_and_inventory_health_pack',
      legalEntityId,
      input.idempotencyKey,
      requestHash,
      existing,
    );
  }

  const queryCtx = ctx as unknown as QueryContext;
  const dbToday = await databaseToday(ctx.trx);
  const clampedAsOf =
    input.asOfDate !== undefined
      ? input.asOfDate < dbToday
        ? input.asOfDate
        : dbToday
      : undefined;
  const periodInput =
    input.period ?? (clampedAsOf !== undefined ? clampedAsOf.slice(0, 7) : dbToday.slice(0, 7));
  const fyEndMonth = await fiscalYearEndMonthForPeriod(queryCtx, periodInput, legalEntityId);
  const { from: periodFrom } = ledgerPeriod(periodInput, fyEndMonth);
  if (periodFrom > dbToday) {
    throw new DomainError(
      'INVALID_PERIOD',
      422,
      'Kỳ báo cáo chưa bắt đầu; vui lòng chọn kỳ hiện tại hoặc kỳ trước đó',
    );
  }
  const lang = input.lang ?? 'vi';

  // Run sequentially on ctx.trx (single pg.Client inside command transaction).
  const locale = await orgLocale(ctx);
  const wc = await financeWorkingCapitalWorkbench(queryCtx, {
    period: periodInput,
    ...(clampedAsOf !== undefined ? { asOf: clampedAsOf } : {}),
    legalEntityId,
  });
  const inv = await financeInventoryHealthWorkbench(queryCtx, {
    period: periodInput,
    ...(clampedAsOf !== undefined ? { asOf: clampedAsOf } : {}),
    legalEntityId,
  });

  const currency = locale.baseCurrency.trim().toUpperCase();
  const hasWorkingCapitalData =
    !money(wc.ratios.closingAr).isZero() ||
    !money(wc.ratios.closingAp).isZero() ||
    !money(wc.ratios.closingInventory).isZero() ||
    !money(wc.ratios.periodRevenue).isZero() ||
    !money(wc.ratios.periodCogs).isZero() ||
    !money(wc.ratios.periodPurchases).isZero() ||
    wc.arAging.openPartyCount > 0 ||
    wc.apAging.openPartyCount > 0 ||
    wc.watchlistSummary.totalCount > 0;
  const hasInventoryData =
    inv.itemsScanned > 0 ||
    !money(inv.gl.glInventoryGross).isZero() ||
    !money(inv.gl.existingProvision2294).isZero() ||
    !money(inv.gl.waitingShortage1381).isZero() ||
    !money(inv.gl.periodCogs).isZero();

  if (!hasWorkingCapitalData && !hasInventoryData) {
    ctx.audit({
      dispatch_kind: 'working_capital_and_inventory_health_pack',
      legal_entity_id: legalEntityId,
      dispatch_key: input.idempotencyKey,
      period: periodInput,
      as_of_date: wc.asOf,
      status: 'empty',
      no_data: true,
      item_count: 0,
      posted_entries_created: 0,
      outbound_sends_created: 0,
      bank_transfers_created: 0,
    });
    return zVyLyDispatchResult.parse({
      kind: 'working_capital_and_inventory_health_pack',
      status: 'empty',
      legalEntityId,
      idempotencyKey: input.idempotencyKey,
      packKey: null,
      currency,
      itemCount: 0,
      totalAmount: '0',
      createdProposalIds: [],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    });
  }

  const regime = inv.regime; // Governs TK 2294/1290 provision accounts and citation when mid-period regime switch occurs.
  const isVnVnd = (regime === 'tt133' || regime === 'tt99') && currency === 'VND';
  const arOverdueDec = Decimal.max(money(wc.arAging.overdueTotal).toDecimalPlaces(4, Decimal.ROUND_HALF_UP), money('0'));
  const slowDeadDec = Decimal.max(money(inv.aging.slowDeadTotalValue).toDecimalPlaces(4, Decimal.ROUND_HALF_UP), money('0'));
  const totalAmount = canonical(arOverdueDec.plus(slowDeadDec));
  const itemCount =
    wc.watchlistSummary.totalCount +
    inv.aging.slowDeadTotalCount +
    inv.cogsHealth.negativeStockCount +
    inv.cogsHealth.unpricedCount;

  const regimeLabel = ACCOUNTING_STANDARD_META[regime].shortLabel;
  const dsoLabel = wc.ratios.dsoDays ?? '-';
  const dpoLabel = wc.ratios.dpoDays ?? '-';
  // Match CCC basis (151-157 in VN) rather than inventory-health DIO (152/153/155/156).
  const dioLabel = wc.ratios.dioDays ?? '-';
  const reviewBriefRaw =
    lang === 'en'
      ? `${regimeLabel} (${wc.period}, as of ${wc.asOf}): DSO ${dsoLabel}d, DPO ${dpoLabel}d, DIO ${dioLabel}d. Top-3 AR ${wc.concentration.customerAr.top3SharePct}%, AP ${wc.concentration.supplierAp.top3SharePct}%, watchlist ${wc.watchlistSummary.totalCount} (${wc.watchlistSummary.criticalCount} critical). Slow/dead stock ${inv.aging.slowDeadTotalCount} SKUs (${canonical(slowDeadDec)} ${currency}); provision ${inv.provisionHint.proposalTag} (${inv.provisionHint.accounts.provision}: ${roundMoney4(inv.provisionHint.existing2294Balance)} ${currency}). Review only.`
      : `${regimeLabel} (kỳ ${wc.period}, ngày ${wc.asOf}): DSO ${dsoLabel} ngày, DPO ${dpoLabel} ngày, DIO ${dioLabel} ngày. Tập trung top 3 phải thu ${wc.concentration.customerAr.top3SharePct}%, phải trả ${wc.concentration.supplierAp.top3SharePct}%, danh sách theo dõi ${wc.watchlistSummary.totalCount} (${wc.watchlistSummary.criticalCount} nghiêm trọng). Hàng chậm/tồn chết ${inv.aging.slowDeadTotalCount} mã (${canonical(slowDeadDec)} ${currency}); dự phòng ${inv.provisionHint.proposalTag} (TK ${inv.provisionHint.accounts.provision}: ${roundMoney4(inv.provisionHint.existing2294Balance)} ${currency}). Chỉ rà soát.`;
  const reviewBrief = reviewBriefRaw.slice(0, 600);

  // Strictly zero-PII aggregate projection: drop partyId, partyName, itemId, code, name,
  // pendingProposalId, and any free text from both workbenches.
  const payload: VyLyDraftAckPayload = zVyLyDraftAckPayload.parse({
    source: 'vy_to_ly',
    draftType: 'working_capital_and_inventory_health_pack',
    legalEntityId,
    dispatchKey: input.idempotencyKey,
    dispatchRequestHash: requestHash,
    period: wc.period,
    asOfDate: wc.asOf,
    currency,
    regime,
    workingCapital: {
      periodDays: wc.ratios.periodDays,
      dsoDays: wc.ratios.dsoDays,
      dpoDays: wc.ratios.dpoDays,
      dioDays: wc.ratios.dioDays,
      netWorkingCapitalGapDays: wc.ratios.netWorkingCapitalGapDays,
      cashConversionCycleDays: wc.ratios.cashConversionCycleDays,
      cccIncludesInventory: wc.ratios.cccIncludesInventory,
      dpoDenominatorSource: wc.ratios.dpoDenominatorSource,
      closingAr: roundMoney4(wc.ratios.closingAr),
      closingAp: roundMoney4(wc.ratios.closingAp),
      arOverdueTotal: canonical(arOverdueDec),
      arOverdueSharePct: wc.arAging.overdueSharePct,
      apOverdueTotal: nonNegativeMoney4(wc.apAging.overdueTotal),
      apOverdueSharePct: wc.apAging.overdueSharePct,
      concentration: {
        customerArTop1SharePct: wc.concentration.customerAr.top1SharePct,
        customerArTop3SharePct: wc.concentration.customerAr.top3SharePct,
        customerArFlagReason: wc.concentration.customerAr.flagReason,
        customerArPartyCount: wc.concentration.customerAr.partyCount,
        customerRevenueTop1SharePct: wc.concentration.customerRevenue.top1SharePct,
        customerRevenueTop3SharePct: wc.concentration.customerRevenue.top3SharePct,
        customerRevenueFlagReason: wc.concentration.customerRevenue.flagReason,
        customerRevenuePartyCount: wc.concentration.customerRevenue.partyCount,
        supplierApTop1SharePct: wc.concentration.supplierAp.top1SharePct,
        supplierApTop3SharePct: wc.concentration.supplierAp.top3SharePct,
        supplierApFlagReason: wc.concentration.supplierAp.flagReason,
        supplierApPartyCount: wc.concentration.supplierAp.partyCount,
        anyHighConcentration: wc.concentration.anyHighConcentration,
      },
      watchlist: {
        totalCount: wc.watchlistSummary.totalCount,
        criticalCount: wc.watchlistSummary.criticalCount,
        marginPressureCount: wc.watchlistSummary.marginPressureCount,
        totalOverdue: nonNegativeMoney4(wc.watchlistSummary.totalOverdueVnd),
        truncated: wc.watchlistSummary.truncated,
      },
      truncated: wc.truncated,
    },
    inventoryHealth: {
      costingMethod: inv.costingMethod,
      glInventoryGross: roundMoney4(inv.gl.glInventoryGross),
      glInventoryNet: roundMoney4(inv.gl.glInventoryNet),
      existingProvision: roundMoney4(inv.gl.existingProvision2294),
      negative2294Anomaly: inv.gl.negative2294Anomaly,
      glSubledgerMismatch: inv.gl.glSubledgerMismatch,
      reconciliationGap156: roundMoney4(inv.gl.reconciliationGap156),
      waitingShortage1381: roundMoney4(inv.gl.waitingShortage1381),
      dioDays: inv.gl.dioDays,
      positiveSkuCount: inv.aging.positiveSkuCount,
      positiveStockValue: nonNegativeMoney4(inv.aging.positiveStockValue),
      slowDeadTotalCount: inv.aging.slowDeadTotalCount,
      slowDeadTotalValue: canonical(slowDeadDec),
      stagnantAndDeadValue: nonNegativeMoney4(inv.aging.stagnantAndDeadValue),
      dead180PlusValue: nonNegativeMoney4(inv.aging.dead180PlusValue),
      neverSoldCount: inv.aging.neverSoldCount,
      neverSoldValue: nonNegativeMoney4(inv.aging.neverSoldValue),
      slow6089Count: inv.aging.buckets.slow_60_89.skuCount,
      slow6089Value: nonNegativeMoney4(inv.aging.buckets.slow_60_89.closingValue),
      stagnant90179Count: inv.aging.buckets.stagnant_90_179.skuCount,
      stagnant90179Value: nonNegativeMoney4(inv.aging.buckets.stagnant_90_179.closingValue),
      dead180PlusCount: inv.aging.buckets.dead_180_plus.skuCount,
      cogsHealthStatus: inv.cogsHealth.status,
      negativeStockCount: inv.cogsHealth.negativeStockCount,
      unpricedCount: inv.cogsHealth.unpricedCount,
      estimatedUnderstatedCogs: nonNegativeMoney4(inv.cogsHealth.totalEstimatedUnderstatedCogsVnd),
      unpostedProvisionalCogs: roundMoney4(inv.cogsHealth.unpostedProvisionalCogsVnd),
      unclosedMonthCount: inv.cogsHealth.unclosedMonths.length,
      provision: {
        legalCitationId: isVnVnd ? inv.provisionHint.legalCitationId : null,
        proposalTag: inv.provisionHint.proposalTag,
        hasPendingProposal: inv.provisionHint.pendingProposalId !== null,
        expenseAccount: inv.provisionHint.accounts.expense,
        provisionAccount: inv.provisionHint.accounts.provision,
        existingBalance: roundMoney4(inv.provisionHint.existing2294Balance),
        stagnantAndDeadValue: nonNegativeMoney4(inv.provisionHint.stagnantAndDeadValue),
        dead180PlusValue: nonNegativeMoney4(inv.provisionHint.dead180PlusValue),
        readyForProposal: inv.provisionHint.prerequisites.readyForProposal,
        periodLockedForAsOf: inv.provisionHint.prerequisites.periodLockedForAsOf,
        hasNegativeStock: inv.provisionHint.prerequisites.hasNegativeStock,
        hasUnpricedMoves: inv.provisionHint.prerequisites.hasUnpricedMoves,
        hasUnclosedPriorPeriods: inv.provisionHint.prerequisites.hasUnclosedPriorPeriods,
        hasWaitingShortage1381: inv.provisionHint.prerequisites.hasWaitingShortage1381,
        negative2294Anomaly: inv.provisionHint.prerequisites.negative2294Anomaly,
      },
      itemsScanned: inv.itemsScanned,
      itemsTruncated: inv.itemsTruncated,
    },
    reviewBrief,
    totalAmount,
    itemCount,
    taintedAiInput: Boolean(input.taintedAiInput),
    requiresHumanApproval: true,
    outboundSendAllowed: false,
    ledgerPostAllowed: false,
    bankTransferAllowed: false,
  });

  const title = `Vy -> Ly: Vốn lưu động (DSO ${dsoLabel}d / DPO ${dpoLabel}d) & tồn kho (${inv.aging.slowDeadTotalCount} mã chậm/chết, ${inv.provisionHint.proposalTag}) - Chỉ rà soát, chưa ghi sổ`.slice(0, 300);
  const approvers = await eligibleApprovers(ctx.trx, ctx.orgId, VY_LY_DRAFT_ACK_COMMAND);
  const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  if (!actorUserId) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới điều phối được tác vụ Vy -> Ly');
  }

  const inserted = await ctx.trx
    .insertInto('ludy_kernel.proposal')
    .values({
      org_id: ctx.orgId,
      kind: VY_LY_DRAFT_PROPOSAL_KIND,
      command: VY_LY_DRAFT_ACK_COMMAND,
      title,
      payload: JSON.stringify(payload),
      eligible_approvers: approvers,
      authors: JSON.stringify([{ type: 'user', id: actorUserId }]),
      tainted: true,
      legal_entity_id: legalEntityId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  ctx.audit({
    dispatch_kind: 'working_capital_and_inventory_health_pack',
    legal_entity_id: legalEntityId,
    dispatch_key: input.idempotencyKey,
    period: wc.period,
    as_of_date: wc.asOf,
    proposal_id: inserted.id,
    dso_days: wc.ratios.dsoDays,
    dpo_days: wc.ratios.dpoDays,
    dio_days: wc.ratios.dioDays,
    inv_dio_days: inv.gl.dioDays,
    watchlist_count: wc.watchlistSummary.totalCount,
    slow_dead_count: inv.aging.slowDeadTotalCount,
    negative_stock_count: inv.cogsHealth.negativeStockCount,
    provision_tag: inv.provisionHint.proposalTag,
    item_count: itemCount,
    total_amount: totalAmount,
    currency,
    posted_entries_created: 0,
    outbound_sends_created: 0,
    bank_transfers_created: 0,
    tainted: true,
  });
  await ctx.activity('kernel.proposal', inserted.id, 'proposal.created', `Vy giao Ly lập báo cáo vốn lưu động và sức khỏe tồn kho kỳ ${wc.period} chờ rà soát (chưa ghi sổ)`);
  await ctx.emit('finance.vy_ly.draft_created', { proposalId: inserted.id, kind: VY_LY_DRAFT_PROPOSAL_KIND, draftType: 'working_capital_and_inventory_health_pack' });

  return zVyLyDispatchResult.parse({
    kind: 'working_capital_and_inventory_health_pack',
    status: 'prepared',
    legalEntityId,
    idempotencyKey: input.idempotencyKey,
    packKey: null,
    currency,
    itemCount,
    totalAmount,
    createdProposalIds: [inserted.id],
    reusedProposalIds: [],
    skippedCount: 0,
    failedCount: 0,
    postedEntriesCreated: 0,
    outboundSendsCreated: 0,
    bankTransfersCreated: 0,
    requiresHumanApproval: true,
    tainted: true,
  });
}

function expandTaxFilingMissingPeriods(periodKey: string, dbToday: string): string[] {
  const period = vatPeriod(periodKey);
  if (period.kind === 'month') {
    if (period.from > dbToday) return [];
    return [period.period, vatPeriodOf(period.from, 'quarter')];
  }
  const year = period.period.slice(0, 4);
  const q = Number(period.period.slice(6));
  const startMonth = (q - 1) * 3 + 1;
  const candidates = [
    period.period,
    `${year}-${String(startMonth).padStart(2, '0')}`,
    `${year}-${String(startMonth + 1).padStart(2, '0')}`,
    `${year}-${String(startMonth + 2).padStart(2, '0')}`,
  ];
  return candidates.filter((p) => vatPeriod(p).from <= dbToday);
}

function toIsoDateOnly(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10);
}

async function handleTaxFilingAndPurchaseReconcilePackDispatch(
  ctx: CommandContext,
  legalEntityId: string,
  input: Extract<VyLyDispatchInput, { kind: 'tax_filing_and_purchase_reconcile_pack' }>,
  requestHash: string,
): Promise<VyLyDispatchResult> {
  if (ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới điều phối được gói rà soát khai thuế và đối chiếu mua vào',
    );
  }
  const existing = await findExistingDraftProposal(
    ctx,
    legalEntityId,
    'tax_filing_and_purchase_reconcile_pack',
    input.idempotencyKey,
  );
  if (existing) {
    return reuseResultFromProposal(
      'tax_filing_and_purchase_reconcile_pack',
      legalEntityId,
      input.idempotencyKey,
      requestHash,
      existing,
    );
  }

  const queryCtx = ctx as unknown as QueryContext;
  const dbToday = await databaseToday(ctx.trx);
  const period = vatPeriod(input.period);
  if (period.from > dbToday) {
    throw new DomainError(
      'INVALID_PERIOD',
      422,
      'Kỳ khai thuế chưa bắt đầu; vui lòng chọn kỳ hiện tại hoặc kỳ trước đó',
    );
  }
  const effectiveAsOf = period.to < dbToday ? period.to : dbToday;
  const citQuarter = period.kind === 'quarter' ? period.period : vatPeriodOf(period.from, 'quarter');
  const lang = input.lang ?? 'vi';

  // Run sequentially on ctx.trx (single pg.Client inside command transaction).
  const locale = await orgLocale(ctx);
  const currency = locale.baseCurrency.trim().toUpperCase();
  const regime = (await effectiveBooksRegime(queryCtx, legalEntityId, effectiveAsOf)).regime;
  const isVnVnd =
    locale.localizationPack === 'vn' &&
    currency === 'VND' &&
    (regime === 'tt133' || regime === 'tt99');

  if (!isVnVnd) {
    ctx.audit({
      dispatch_kind: 'tax_filing_and_purchase_reconcile_pack',
      legal_entity_id: legalEntityId,
      dispatch_key: input.idempotencyKey,
      period: period.period,
      cit_quarter: citQuarter,
      as_of_date: effectiveAsOf,
      status: 'empty',
      vn_tax_scan_skipped: true,
      no_data: true,
      item_count: 0,
      posted_entries_created: 0,
      outbound_sends_created: 0,
      bank_transfers_created: 0,
    });
    return zVyLyDispatchResult.parse({
      kind: 'tax_filing_and_purchase_reconcile_pack',
      status: 'empty',
      legalEntityId,
      idempotencyKey: input.idempotencyKey,
      packKey: null,
      currency,
      itemCount: 0,
      totalAmount: '0',
      createdProposalIds: [],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    });
  }

  // 1. Missing portal purchase invoices (deduplicated across quarter + month portal lists via collectMissing).
  const scanPeriods = expandTaxFilingMissingPeriods(period.period, dbToday);
  let listDoneCount = 0;
  const { missing: missingByPeriod, skipped: skippedTooLarge } = await collectMissing(
    scanPeriods,
    async (scanPeriod) => {
      const { lists, reconciliation } = await reconcilePeriod(
        queryCtx,
        scanPeriod,
        legalEntityId,
        'purchase',
      );
      listDoneCount += lists.filter((l) => l.status === 'done').length;
      const filterToMonth = period.kind === 'month' && scanPeriod !== period.period;
      return reconciliation.items.flatMap((item) => {
        if (item.outcome !== 'missing' || !item.portal) return [];
        if (
          filterToMonth &&
          (item.portal.issueDate < period.from || item.portal.issueDate > period.to)
        ) {
          return [];
        }
        return [
          {
            sellerName: item.portal.sellerName,
            sellerTaxCode: item.portal.sellerTaxCode,
            template: item.portal.template,
            series: item.portal.series,
            number: item.portal.number,
            issueDate: item.portal.issueDate,
            total: item.portal.total,
            currency: item.portal.currency,
          },
        ];
      });
    },
  );
  let missingCount = 0;
  let missingTotalDec = money('0');
  let missingTotalUnknownCount = 0;
  for (const group of missingByPeriod) {
    for (const item of group.items) {
      missingCount += 1;
      if (item.total !== null && item.currency.trim().toUpperCase() === 'VND') {
        const parsedTotal = money(item.total).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
        missingTotalDec = missingTotalDec.plus(Decimal.max(parsedTotal, money('0')));
      } else {
        missingTotalUnknownCount += 1;
      }
    }
  }
  const missingTotal = canonical(missingTotalDec);

  // 2. Quarterly CIT estimate vs booked TK 3334 (gracefully skip household, TT58 percent method, unsupported year, unstarted quarter).
  let citSkippedReason:
    | 'household'
    | 'tt58_percentage_method'
    | 'non_calendar_fiscal_year'
    | 'year_unsupported'
    | 'quarter_not_started'
    | null = null;
  let citQuarterEnded: boolean | null = null;
  let citProfitYtd: string | null = null;
  let citProfitQuarter: string | null = null;
  let citRatePercent: string | null = null;
  let citEstimateYtd: string | null = null;
  let citEstimateQuarter: string | null = null;
  let citBookedYearCredit: string | null = null;
  let citBookedBalance: string | null = null;
  let citPriorYearTrueUps: string | null = null;
  let citToBook: string | null = null;
  let citHasData = false;
  try {
    const cit = await financeCitEstimate(queryCtx, { quarter: citQuarter, legalEntityId }, dbToday);
    if (!cit.calendarYear) {
      citSkippedReason = 'non_calendar_fiscal_year';
    } else {
      citQuarterEnded = cit.quarterEnded;
      citProfitYtd = roundMoney4(cit.profitYtd);
      citProfitQuarter = roundMoney4(cit.profitQuarter);
      citRatePercent = cit.rate.percent.slice(0, 16);
      citEstimateYtd = nonNegativeMoney4(cit.estimateYtd);
      citEstimateQuarter = roundMoney4(cit.estimateQuarter);
      citBookedYearCredit = roundMoney4(cit.booked.credit);
      citBookedBalance = roundMoney4(cit.booked.balance);
      citPriorYearTrueUps = roundMoney4(cit.booked.priorYearTrueUps);
      citToBook = roundMoney4(cit.toBook);
      citHasData =
        !cit.empty ||
        !money(cit.booked.credit).isZero() ||
        !money(cit.booked.balance).isZero() ||
        !money(cit.booked.priorYearTrueUps).isZero();
    }
  } catch (err) {
    if (err instanceof DomainError) {
      if (err.code === 'CIT_NOT_FOR_COMPANY') citSkippedReason = 'household';
      else if (err.code === 'CIT_TT58_PERCENTAGE_METHOD') citSkippedReason = 'tt58_percentage_method';
      else if (err.code === 'CIT_YEAR_UNSUPPORTED') citSkippedReason = 'year_unsupported';
      else if (err.code === 'CIT_QUARTER_NOT_STARTED') citSkippedReason = 'quarter_not_started';
      else throw err;
    } else {
      throw err;
    }
  }

  // 3. FCT Form 01/NTNN exposure & unassessed foreign purchase candidates (uncapped SQL aggregates, zero PII; includes monthly assessments inside a quarterly pack).
  const fct = await loadFctPeriodExposure(queryCtx, period.period, legalEntityId);
  const unassessedCandidateTotalDec = Decimal.max(
    money(fct.unassessedCandidateTotalVnd).toDecimalPlaces(4, Decimal.ROUND_HALF_UP),
    money('0'),
  );
  const fctAssessedTaxDec = Decimal.max(
    money(fct.assessedTaxTotalVnd).toDecimalPlaces(4, Decimal.ROUND_HALF_UP),
    money('0'),
  );
  const fctHasData =
    fct.draftCount > 0 ||
    fct.postedCount > 0 ||
    fct.voidedCount > 0 ||
    fct.unassessedCandidateCount > 0;

  // 4. Archived filing receipt status across all 7 return_kind values (same file-integrity gates as taxFilingReceiptList).
  // - Annual kinds follow Vietnamese tax law: pit_05_qtt = calendar year; cit_03_tndn & fs_annual = entity fiscal year (readFiscalYearEndMonth).
  // - Sub-annual kinds accept the other filing frequency: a month accepts its containing quarter; a quarter accepts either the quarter key or all 3 monthly keys covered.
  const calendarYear = period.period.slice(0, 4);
  const fyEndMonth = await readFiscalYearEndMonth(queryCtx, legalEntityId);
  const fiscalYear = String(fiscalYearOfDate(period.to, fyEndMonth));
  const subAnnualKeys = (() => {
    if (period.kind === 'month') {
      return [period.period, vatPeriodOf(period.from, 'quarter')];
    }
    const year = period.period.slice(0, 4);
    const q = Number(period.period.slice(6));
    const startMonth = (q - 1) * 3 + 1;
    return [
      period.period,
      `${year}-${String(startMonth).padStart(2, '0')}`,
      `${year}-${String(startMonth + 1).padStart(2, '0')}`,
      `${year}-${String(startMonth + 2).padStart(2, '0')}`,
    ];
  })();
  const quarterMonthKeys = period.kind === 'quarter' ? subAnnualKeys.slice(1) : [];

  const receiptAggRows = await ctx.trx
    .selectFrom('ludy_finance.tax_filing_receipt as r')
    .innerJoin('ludy_kernel.file as f', (join) =>
      join.onRef('f.org_id', '=', 'r.org_id').onRef('f.id', '=', 'r.file_id'),
    )
    .select([
      'r.return_kind',
      'r.period',
      sql<string>`count(*)::text`.as('receipt_count'),
      sql<string | null>`max(r.submitted_on)::text`.as('latest_submitted_on'),
    ])
    .where('r.org_id', '=', ctx.orgId)
    .where('r.legal_entity_id', '=', legalEntityId)
    .where('f.source', 'in', [...TAX_FILING_RECEIPT_ALLOWED_FILE_SOURCES])
    .where('f.created_by', 'is not', null)
    .where((eb) => eb('f.created_by', '=', eb.ref('r.recorded_by')))
    .where('f.original_deleted_at', 'is', null)
    .where(sql<boolean>`lower(f.sha256) = lower(r.file_sha256)`)
    .where(sql<boolean>`f.size_bytes > 0 AND f.size_bytes <= ${TAX_FILING_RECEIPT_MAX_BYTES}`)
    .where((eb) =>
      eb.or([
        eb.and([
          eb('r.content_type', '=', 'application/pdf'),
          eb('f.content_type', '=', 'application/pdf'),
        ]),
        eb.and([
          eb('r.content_type', 'in', ['application/xml', 'text/xml']),
          eb('f.content_type', 'in', ['application/xml', 'text/xml']),
        ]),
      ]),
    )
    .where((eb) =>
      eb.or([
        eb('f.upload_entity_id', 'is', null),
        eb('f.upload_entity_id', '=', eb.ref('r.legal_entity_id')),
      ]),
    )
    .where((eb) =>
      eb.or([
        eb.and([eb('r.return_kind', '=', 'pit_05_qtt'), eb('r.period', '=', calendarYear)]),
        eb.and([
          eb('r.return_kind', 'in', ['cit_03_tndn', 'fs_annual']),
          eb('r.period', '=', fiscalYear),
        ]),
        eb.and([
          eb('r.return_kind', 'not in', ['pit_05_qtt', 'cit_03_tndn', 'fs_annual']),
          eb('r.period', 'in', subAnnualKeys),
        ]),
      ]),
    )
    .groupBy(['r.return_kind', 'r.period'])
    .execute();

  const receiptByKindAndPeriod = new Map<
    string,
    Map<string, { count: number; latestSubmittedOn: string | null }>
  >();
  for (const row of receiptAggRows) {
    let byPeriod = receiptByKindAndPeriod.get(row.return_kind);
    if (!byPeriod) {
      byPeriod = new Map();
      receiptByKindAndPeriod.set(row.return_kind, byPeriod);
    }
    byPeriod.set(row.period, {
      count: Number(row.receipt_count),
      latestSubmittedOn: toIsoDateOnly(row.latest_submitted_on),
    });
  }

  const vatMarksRes = await sql<{ period: string; status: string }>`
    SELECT DISTINCT ON (v.period) v.period, v.status
    FROM ludy_finance.vat_return_filed v
    WHERE v.org_id = ${ctx.orgId}::uuid
      AND v.legal_entity_id = ${legalEntityId}::uuid
      AND v.period = ANY(${subAnnualKeys}::text[])
    ORDER BY v.period, v.created_at DESC, v.id DESC
  `.execute(ctx.trx);
  const vatMarkByPeriod = new Map(vatMarksRes.rows.map((r) => [r.period, r.status === 'filed']));
  const vatHasFiledMark =
    period.kind === 'month'
      ? subAnnualKeys.some((k) => vatMarkByPeriod.get(k) === true)
      : vatMarkByPeriod.get(period.period) === true ||
        (quarterMonthKeys.length === 3 &&
          quarterMonthKeys.every((m) => vatMarkByPeriod.get(m) === true));

  const maxDate = (a: string | null, b: string | null): string | null =>
    a && b ? (a >= b ? a : b) : (a ?? b);

  const receiptStatuses: VyLyTaxFilingReceiptStatusItem[] = TAX_FILING_RETURN_KIND_VALUES.map(
    (returnKind) => {
      const byPeriod = receiptByKindAndPeriod.get(returnKind);
      if (returnKind === 'pit_05_qtt') {
        const agg = byPeriod?.get(calendarYear);
        const count = agg?.count ?? 0;
        return {
          returnKind,
          basisPeriod: calendarYear,
          status: resolveTaxFilingLifecycle({ hasFiledMark: false, hasReceipt: count > 0 }),
          receiptCount: count,
          latestSubmittedOn: agg?.latestSubmittedOn ?? null,
        };
      }
      if (returnKind === 'cit_03_tndn' || returnKind === 'fs_annual') {
        const agg = byPeriod?.get(fiscalYear);
        const count = agg?.count ?? 0;
        return {
          returnKind,
          basisPeriod: fiscalYear,
          status: resolveTaxFilingLifecycle({ hasFiledMark: false, hasReceipt: count > 0 }),
          receiptCount: count,
          latestSubmittedOn: agg?.latestSubmittedOn ?? null,
        };
      }
      // Sub-annual kinds (vat_01_gtgt, vat_01_cnkd, pit_05_kk, fct_01_ntnn).
      if (period.kind === 'month') {
        const exactAgg = byPeriod?.get(period.period);
        const quarterKey = subAnnualKeys[1]!;
        const qAgg = byPeriod?.get(quarterKey);
        const matchedKey =
          exactAgg && exactAgg.count > 0
            ? period.period
            : qAgg && qAgg.count > 0
              ? quarterKey
              : period.period;
        const agg =
          exactAgg && exactAgg.count > 0
            ? exactAgg
            : qAgg && qAgg.count > 0
              ? qAgg
              : undefined;
        const count = agg?.count ?? 0;
        const vatMatchedMark =
          returnKind === 'vat_01_gtgt'
            ? vatMarkByPeriod.get(period.period) === true
              ? period.period
              : vatMarkByPeriod.get(quarterKey) === true
                ? quarterKey
                : null
            : null;
        return {
          returnKind,
          basisPeriod: count > 0 ? matchedKey : (vatMatchedMark ?? period.period),
          status: resolveTaxFilingLifecycle({
            hasFiledMark: returnKind === 'vat_01_gtgt' ? vatHasFiledMark : false,
            hasReceipt: count > 0,
          }),
          receiptCount: count,
          latestSubmittedOn: agg?.latestSubmittedOn ?? null,
        };
      }
      // Quarterly period: accept quarter key, or all 3 monthly keys covered.
      const exactQ = byPeriod?.get(period.period);
      if (exactQ && exactQ.count > 0) {
        return {
          returnKind,
          basisPeriod: period.period,
          status: 'receipt_stored',
          receiptCount: exactQ.count,
          latestSubmittedOn: exactQ.latestSubmittedOn,
        };
      }
      let monthCount = 0;
      let latestMonthDate: string | null = null;
      let coveredMonths = 0;
      for (const mKey of quarterMonthKeys) {
        const mAgg = byPeriod?.get(mKey);
        if (mAgg && mAgg.count > 0) {
          coveredMonths += 1;
          monthCount += mAgg.count;
          latestMonthDate = maxDate(latestMonthDate, mAgg.latestSubmittedOn);
        }
      }
      const allMonthsStored = quarterMonthKeys.length === 3 && coveredMonths === 3;
      return {
        returnKind,
        basisPeriod: period.period,
        status: resolveTaxFilingLifecycle({
          hasFiledMark: returnKind === 'vat_01_gtgt' ? vatHasFiledMark : false,
          hasReceipt: allMonthsStored,
        }),
        receiptCount: monthCount,
        latestSubmittedOn: latestMonthDate,
      };
    },
  );
  const storedKindCount = receiptStatuses.filter((s) => s.status === 'receipt_stored').length;
  const fctFilingStatus =
    receiptStatuses.find((s) => s.returnKind === 'fct_01_ntnn')?.status ?? 'not_filed';

  const hasAnyReceiptRow = receiptStatuses.some((s) => s.receiptCount > 0);
  const hasAnyVatFiledMark = [...vatMarkByPeriod.values()].some(Boolean);
  const hasAnyData =
    listDoneCount > 0 ||
    missingCount > 0 ||
    skippedTooLarge.length > 0 ||
    citHasData ||
    fctHasData ||
    hasAnyReceiptRow ||
    hasAnyVatFiledMark;

  if (!hasAnyData) {
    ctx.audit({
      dispatch_kind: 'tax_filing_and_purchase_reconcile_pack',
      legal_entity_id: legalEntityId,
      dispatch_key: input.idempotencyKey,
      period: period.period,
      cit_quarter: citQuarter,
      as_of_date: effectiveAsOf,
      status: 'empty',
      no_data: true,
      item_count: 0,
      posted_entries_created: 0,
      outbound_sends_created: 0,
      bank_transfers_created: 0,
    });
    return zVyLyDispatchResult.parse({
      kind: 'tax_filing_and_purchase_reconcile_pack',
      status: 'empty',
      legalEntityId,
      idempotencyKey: input.idempotencyKey,
      packKey: null,
      currency,
      itemCount: 0,
      totalAmount: '0',
      createdProposalIds: [],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    });
  }

  const citToBookPositiveDec = Decimal.max(money(citToBook ?? '0'), money('0'));
  const totalAmount = canonical(
    missingTotalDec.plus(citToBookPositiveDec).plus(fctAssessedTaxDec).plus(unassessedCandidateTotalDec),
  );
  const citNeedsAction = citToBook !== null && !money(citToBook).isZero();
  const itemCount =
    missingCount + fct.unassessedCandidateCount + fct.draftCount + (citNeedsAction ? 1 : 0);

  const missingSummaryEn =
    listDoneCount === 0
      ? 'no portal list reconciled'
      : `${missingCount} missing portal invoices (${missingTotal} ${currency})`;
  const missingSummaryVi =
    listDoneCount === 0
      ? 'chưa có bảng kê cổng thuế đối chiếu'
      : `thiếu ${missingCount} hóa đơn cổng thuế (${missingTotal} ${currency})`;
  const citSummaryEn = citSkippedReason
    ? `CIT ${citQuarter}: skipped (${citSkippedReason})`
    : `CIT ${citQuarter}: est ${citEstimateYtd} / 3334 ${citBookedYearCredit} (to book ${citToBook})`;
  const citSummaryVi = citSkippedReason
    ? `TNDN ${citQuarter}: bỏ qua (${citSkippedReason})`
    : `TNDN ${citQuarter}: tạm tính ${citEstimateYtd} / TK 3334 ${citBookedYearCredit} (cần ghi ${citToBook})`;
  const reviewBriefRaw =
    lang === 'en'
      ? `Period ${period.period}: ${missingSummaryEn}. ${citSummaryEn}. FCT 01/NTNN: ${fct.unassessedCandidateCount} unassessed (${canonical(unassessedCandidateTotalDec)} ${currency}), assessed ${canonical(fctAssessedTaxDec)} ${currency}. Receipts stored: ${storedKindCount}/7. Review only.`
      : `Kỳ ${period.period}: ${missingSummaryVi}. ${citSummaryVi}. FCT 01/NTNN: ${fct.unassessedCandidateCount} chứng từ chưa tính (${canonical(unassessedCandidateTotalDec)} ${currency}), đã tính ${canonical(fctAssessedTaxDec)} ${currency}. Biên nhận lưu: ${storedKindCount}/7. Chỉ rà soát.`;
  const reviewBrief = reviewBriefRaw.slice(0, 600);

  // Strictly zero-PII aggregate projection: zero seller/vendor/contractor names, tax codes,
  // invoice numbers, receipt numbers, filenames, UUIDs, or free text.
  const payload: VyLyDraftAckPayload = zVyLyDraftAckPayload.parse({
    source: 'vy_to_ly',
    draftType: 'tax_filing_and_purchase_reconcile_pack',
    legalEntityId,
    dispatchKey: input.idempotencyKey,
    dispatchRequestHash: requestHash,
    period: period.period,
    citQuarter,
    asOfDate: effectiveAsOf,
    currency,
    localizationPack: locale.localizationPack,
    regime,
    vnTaxScanSkipped: false,
    missingInvoices: {
      skippedReason: null,
      periodsScanned: scanPeriods.length,
      periodsSkippedTooLarge: skippedTooLarge.length,
      listDoneCount,
      missingCount,
      missingTotal,
      missingTotalUnknownCount,
    },
    citEstimate: {
      skippedReason: citSkippedReason,
      quarterEnded: citQuarterEnded,
      profitYtd: citProfitYtd,
      profitQuarter: citProfitQuarter,
      ratePercent: citRatePercent,
      estimateYtd: citEstimateYtd,
      estimateQuarter: citEstimateQuarter,
      booked3334YearCredit: citBookedYearCredit,
      booked3334Balance: citBookedBalance,
      priorYearTrueUps: citPriorYearTrueUps,
      toBook: citToBook,
    },
    fct: {
      skippedReason: null,
      draftCount: fct.draftCount,
      postedCount: fct.postedCount,
      voidedCount: fct.voidedCount,
      assessedTaxTotal: canonical(fctAssessedTaxDec),
      assessedCitTotal: nonNegativeMoney4(fct.assessedCitTotalVnd),
      assessedVatTotal: nonNegativeMoney4(fct.assessedVatTotalVnd),
      unassessedCandidateCount: fct.unassessedCandidateCount,
      unassessedCandidateTotal: canonical(unassessedCandidateTotalDec),
      filingStatus: fctFilingStatus,
    },
    receipts: {
      storedKindCount,
      totalKindCount: 7,
      statuses: receiptStatuses,
    },
    reviewBrief,
    totalAmount,
    itemCount,
    taintedAiInput: Boolean(input.taintedAiInput),
    requiresHumanApproval: true,
    outboundSendAllowed: false,
    ledgerPostAllowed: false,
    bankTransferAllowed: false,
    autoFilingAllowed: false,
  });

  const title = `Vy -> Ly: Khai thuế & đối chiếu mua vào kỳ ${period.period} (${missingCount} HĐ thiếu, ${fct.unassessedCandidateCount} FCT chưa tính, biên nhận ${storedKindCount}/7) - Chỉ rà soát, chưa ghi sổ`.slice(0, 300);
  const approvers = await eligibleApprovers(ctx.trx, ctx.orgId, VY_LY_DRAFT_ACK_COMMAND);
  const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  if (!actorUserId) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới điều phối được tác vụ Vy -> Ly');
  }

  const inserted = await ctx.trx
    .insertInto('ludy_kernel.proposal')
    .values({
      org_id: ctx.orgId,
      kind: VY_LY_DRAFT_PROPOSAL_KIND,
      command: VY_LY_DRAFT_ACK_COMMAND,
      title,
      payload: JSON.stringify(payload),
      eligible_approvers: approvers,
      authors: JSON.stringify([{ type: 'user', id: actorUserId }]),
      tainted: true,
      legal_entity_id: legalEntityId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  ctx.audit({
    dispatch_kind: 'tax_filing_and_purchase_reconcile_pack',
    legal_entity_id: legalEntityId,
    dispatch_key: input.idempotencyKey,
    period: period.period,
    cit_quarter: citQuarter,
    as_of_date: effectiveAsOf,
    proposal_id: inserted.id,
    missing_count: missingCount,
    missing_total: missingTotal,
    periods_skipped_too_large: skippedTooLarge.length,
    cit_skipped_reason: citSkippedReason,
    cit_to_book: citToBook,
    fct_unassessed_count: fct.unassessedCandidateCount,
    fct_assessed_tax: canonical(fctAssessedTaxDec),
    stored_receipt_kinds: storedKindCount,
    item_count: itemCount,
    total_amount: totalAmount,
    currency,
    posted_entries_created: 0,
    outbound_sends_created: 0,
    bank_transfers_created: 0,
    tainted: true,
  });
  await ctx.activity('kernel.proposal', inserted.id, 'proposal.created', `Vy giao Ly lập báo cáo khai thuế và đối chiếu mua vào kỳ ${period.period} chờ rà soát (chưa ghi sổ)`);
  await ctx.emit('finance.vy_ly.draft_created', { proposalId: inserted.id, kind: VY_LY_DRAFT_PROPOSAL_KIND, draftType: 'tax_filing_and_purchase_reconcile_pack' });

  return zVyLyDispatchResult.parse({
    kind: 'tax_filing_and_purchase_reconcile_pack',
    status: 'prepared',
    legalEntityId,
    idempotencyKey: input.idempotencyKey,
    packKey: null,
    currency,
    itemCount,
    totalAmount,
    createdProposalIds: [inserted.id],
    reusedProposalIds: [],
    skippedCount: skippedTooLarge.length,
    failedCount: 0,
    postedEntriesCreated: 0,
    outboundSendsCreated: 0,
    bankTransfersCreated: 0,
    requiresHumanApproval: true,
    tainted: true,
  });
}

async function handleCloseIntelligenceAndCapGuardPackDispatch(
  ctx: CommandContext,
  legalEntityId: string,
  input: Extract<VyLyDispatchInput, { kind: 'close_intelligence_and_cap_guard_pack' }>,
  requestHash: string,
): Promise<VyLyDispatchResult> {
  if (ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới điều phối được gói giải trình đóng sổ và kiểm tra vốn hóa',
    );
  }
  const existing = await findExistingDraftProposal(
    ctx,
    legalEntityId,
    'close_intelligence_and_cap_guard_pack',
    input.idempotencyKey,
  );
  if (existing) {
    return reuseResultFromProposal(
      'close_intelligence_and_cap_guard_pack',
      legalEntityId,
      input.idempotencyKey,
      requestHash,
      existing,
    );
  }

  const queryCtx = ctx as unknown as QueryContext;
  const dbToday = await databaseToday(ctx.trx);
  const bounds = monthBounds(input.month);
  if (bounds.from > dbToday) {
    throw new DomainError(
      'INVALID_PERIOD',
      422,
      'Kỳ kế toán chưa bắt đầu; vui lòng chọn tháng hiện tại hoặc tháng trước đó',
    );
  }
  const effectiveAsOf = bounds.last < dbToday ? bounds.last : dbToday;
  const lookbackMonths = input.lookbackMonths ?? 6;
  const lang = input.lang ?? 'vi';

  // Run sequentially on ctx.trx (single pg.Client inside command transaction).
  // Resolve regime on bounds.last to match computeVarianceMemo, computeCashflowTaxTrends,
  // computeCloseSummaryDraft, evaluateTbSupportingRollForwardPeriod, and stockCloseCheck.
  const locale = await orgLocale(ctx);
  const currency = locale.baseCurrency.trim().toUpperCase();
  const effBooks = await effectiveBooksRegime(queryCtx, legalEntityId, bounds.last);
  const regime = effBooks.regime;

  let varianceMemoSkippedReason: 'period_too_large' | null = null;
  let varianceMemo: Awaited<ReturnType<typeof computeVarianceMemo>> | null = null;
  try {
    varianceMemo = await computeVarianceMemo(queryCtx, {
      period: input.month,
      legalEntityId,
    });
  } catch (err) {
    if (err instanceof DomainError && err.code === 'PERIOD_TOO_LARGE') {
      varianceMemoSkippedReason = 'period_too_large';
    } else {
      throw err;
    }
  }
  const trends = await computeCashflowTaxTrends(queryCtx, {
    period: input.month,
    lookbackMonths,
    legalEntityId,
  });
  let closeSummarySkippedReason: 'period_too_large' | null = null;
  let closeSummary: Awaited<ReturnType<typeof computeCloseSummaryDraft>> | null = null;
  try {
    closeSummary = await computeCloseSummaryDraft(queryCtx, {
      period: input.month,
      legalEntityId,
    });
  } catch (err) {
    if (err instanceof DomainError && err.code === 'PERIOD_TOO_LARGE') {
      closeSummarySkippedReason = 'period_too_large';
    } else {
      throw err;
    }
  }
  const capGuard = await financeCapitalizationGuard(queryCtx, {
    period: input.month,
    legalEntityId,
    includeAi: false,
    language: lang,
  });
  const tbRollForward = await evaluateTbSupportingRollForwardPeriod(
    queryCtx,
    { month: input.month, legalEntityId },
    { bookCurrency: currency },
  );
  const stockClose = await stockCloseCheck.handler(queryCtx, {
    month: input.month,
    legalEntityId,
  });

  const stock1381Dec = money(stockClose.balance1381);
  const hasAnyData =
    varianceMemoSkippedReason !== null ||
    closeSummarySkippedReason !== null ||
    (varianceMemo?.hasData ?? false) ||
    trends.hasData ||
    (closeSummary !== null && closeSummary.dataCompleteness !== 'no_data') ||
    capGuard.summary.totalCandidates > 0 ||
    tbRollForward.summary.noBalanceCount < tbRollForward.summary.trackedAccountCount ||
    tbRollForward.summary.totalEvidenceCount > 0 ||
    stockClose.applies ||
    !stock1381Dec.isZero();

  if (!hasAnyData) {
    ctx.audit({
      dispatch_kind: 'close_intelligence_and_cap_guard_pack',
      legal_entity_id: legalEntityId,
      dispatch_key: input.idempotencyKey,
      month: input.month,
      lookback_months: lookbackMonths,
      as_of_date: effectiveAsOf,
      status: 'empty',
      no_data: true,
      item_count: 0,
      posted_entries_created: 0,
      outbound_sends_created: 0,
      bank_transfers_created: 0,
    });
    return zVyLyDispatchResult.parse({
      kind: 'close_intelligence_and_cap_guard_pack',
      status: 'empty',
      legalEntityId,
      idempotencyKey: input.idempotencyKey,
      packKey: null,
      currency,
      itemCount: 0,
      totalAmount: '0',
      createdProposalIds: [],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    });
  }

  const materialityRank = (m: VyLyVarianceMemoFlaggedItem['materiality']): number => {
    switch (m) {
      case 'material':
        return 0;
      case 'zero_baseline':
        return 1;
      case 'moderate':
        return 2;
      case 'missing_source':
        return 3;
      case 'aligned':
        return 4;
    }
  };

  let maxAbsDeltaDec = money('0');
  for (const item of varianceMemo?.items ?? []) {
    if (item.deltaAmount === null) continue;
    const absDec = money(item.deltaAmount).abs();
    if (absDec.greaterThan(maxAbsDeltaDec)) {
      maxAbsDeltaDec = absDec;
    }
  }

  let varianceTaxGlDeltaSumDec = money('0');
  for (const item of varianceMemo?.taxGlItems ?? []) {
    if (item.deltaAmount === null) continue;
    if (item.materiality === 'material' || item.materiality === 'zero_baseline') {
      varianceTaxGlDeltaSumDec = varianceTaxGlDeltaSumDec.plus(money(item.deltaAmount).abs());
    }
  }

  const mapVarianceLineKey = (
    id: string,
    category: VyLyVarianceMemoFlaggedItem['category'],
  ): VyLyVarianceMemoFlaggedItem['lineKey'] => {
    if (id.includes('mom_revenue')) return 'mom_revenue';
    if (id.includes('mom_expense')) return 'mom_expense';
    if (id.includes('yoy_revenue')) return 'yoy_revenue';
    if (id.includes('yoy_expense')) return 'yoy_expense';
    if (category === 'vat_input' || category === 'vat_output' || category === 'revenue' || category === 'pit' || category === 'cit' || category === 'bank_cash') {
      return category;
    }
    return id.includes('expense') ? (category === 'flux_yoy' ? 'yoy_expense' : 'mom_expense') : (category === 'flux_yoy' ? 'yoy_revenue' : 'mom_revenue');
  };

  const flaggedItems: VyLyVarianceMemoFlaggedItem[] = (varianceMemo?.items ?? [])
    .filter(
      (i) =>
        i.materiality === 'material' ||
        i.materiality === 'zero_baseline' ||
        i.materiality === 'moderate',
    )
    .sort((a, b) => {
      const rankDiff = materialityRank(a.materiality) - materialityRank(b.materiality);
      if (rankDiff !== 0) return rankDiff;
      const absA = a.deltaAmount !== null ? money(a.deltaAmount).abs() : money('-1');
      const absB = b.deltaAmount !== null ? money(b.deltaAmount).abs() : money('-1');
      return absB.comparedTo(absA);
    })
    .slice(0, VY_LY_VARIANCE_FLAGGED_MAX)
    .map((i) => ({
      lineKey: mapVarianceLineKey(i.id, i.category),
      category: i.category,
      materiality: i.materiality,
      sourceStatus: i.sourceStatus,
      taxOrBaselineAmount: roundMoney4OrNull(i.taxOrBaselineAmount),
      glOrCurrentAmount: roundMoney4OrNull(i.glOrCurrentAmount),
      deltaAmount: roundMoney4OrNull(i.deltaAmount),
      deltaPct: i.deltaPct !== null ? i.deltaPct.slice(0, 24) : null,
    }));

  const alertCodeSet = new Set(trends.alerts.map((a) => a.code));
  const alertCodes = [...alertCodeSet].slice(0, 10);

  const attentionAccounts: VyLyTbAttentionAccountItem[] = tbRollForward.accounts
    .filter(
      (a) =>
        a.folderStatus === 'needs_evidence' ||
        a.folderStatus === 'needs_new_evidence' ||
        a.folderStatus === 'partial_settlement_check',
    )
    .slice(0, VY_LY_TB_ATTENTION_MAX)
    .map((a) => ({
      accountCode: a.accountCode,
      displayAccountCode: (a.displayAccountCode ?? a.accountCode).slice(0, 32),
      folderStatus: a.folderStatus,
      balanceChange: a.balanceChange,
      currentClosingNet: roundMoney4(a.currentClosingNet),
      deltaNet: roundMoney4(a.deltaNet),
    }));

  const tbAnyTruncated = tbRollForward.accounts.some((a) => a.evidenceTruncated);
  const capAtRiskDec = Decimal.max(
    money(capGuard.summary.totalAtRiskVnd).toDecimalPlaces(4, Decimal.ROUND_HALF_UP),
    money('0'),
  );
  const stockExposureDec = stockClose.applies
    ? Decimal.max(stock1381Dec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP), money('0'))
    : money('0');
  const totalAmount = canonical(
    capAtRiskDec
      .plus(stockExposureDec)
      .plus(varianceTaxGlDeltaSumDec.toDecimalPlaces(4, Decimal.ROUND_HALF_UP)),
  );
  const varMaterialCount = varianceMemo?.counts.material ?? 0;
  const varModerateCount = varianceMemo?.counts.moderate ?? 0;
  const varZeroBaselineCount = varianceMemo?.counts.zeroBaseline ?? 0;
  const csCompleteness = closeSummary?.dataCompleteness ?? 'no_data';
  const csRiskBand = closeSummary?.review.riskBand ?? 'no_data';

  const { totalCandidates: capGuardTotalCandidates } = capGuard.summary;
  const { attentionRequiredCount: tbAttentionRequiredCount } = tbRollForward.summary;
  const itemCount =
    varMaterialCount +
    varZeroBaselineCount +
    trends.counts.high +
    capGuardTotalCandidates +
    tbAttentionRequiredCount +
    (stockClose.applies ? 1 : 0);

  const stockWarningLabelEn = stockClose.applies
    ? `${roundMoney4(stockClose.balance1381)} ${currency}`
    : 'none';
  const stockWarningLabelVi = stockClose.applies
    ? `${roundMoney4(stockClose.balance1381)} ${currency}`
    : 'không';
  const varBriefEn = varianceMemoSkippedReason
    ? `variance skipped (${varianceMemoSkippedReason})`
    : `variance ${varMaterialCount} material / ${varModerateCount} moderate`;
  const varBriefVi = varianceMemoSkippedReason
    ? `giải trình bỏ qua (${varianceMemoSkippedReason})`
    : `giải trình ${varMaterialCount} trọng yếu / ${varModerateCount} trung bình`;
  const csBriefEn = closeSummarySkippedReason
    ? `close summary skipped (${closeSummarySkippedReason})`
    : `close summary ${csCompleteness} (${csRiskBand})`;
  const csBriefVi = closeSummarySkippedReason
    ? `tóm tắt bỏ qua (${closeSummarySkippedReason})`
    : `tóm tắt ${csCompleteness} (${csRiskBand})`;
  const reviewBrief = (
    lang === 'en'
      ? `Period ${input.month}: ${varBriefEn}, trends ${trends.counts.high} high / ${trends.counts.medium} medium, ${csBriefEn}, cap guard ${capGuard.summary.totalCandidates} (${canonical(capAtRiskDec)} ${currency}), TB roll-forward ${tbRollForward.summary.attentionRequiredCount} attention, 1381 warning ${stockWarningLabelEn}. Review only.`
      : `Kỳ ${input.month}: ${varBriefVi}, xu hướng ${trends.counts.high} cao / ${trends.counts.medium} trung bình, ${csBriefVi}, vốn hóa ${capGuard.summary.totalCandidates} (${canonical(capAtRiskDec)} ${currency}), chứng từ CDKT ${tbRollForward.summary.attentionRequiredCount} cần bổ sung, cảnh báo 1381 ${stockWarningLabelVi}. Chỉ rà soát.`
  ).slice(0, 600);

  // Strictly zero-PII aggregate projection: zero company name, tax code, vendor/party names,
  // invoice numbers, candidate descriptions, filenames, bank account tags, or email/Zalo prose.
  const payload: VyLyDraftAckPayload = zVyLyDraftAckPayload.parse({
    source: 'vy_to_ly',
    draftType: 'close_intelligence_and_cap_guard_pack',
    legalEntityId,
    dispatchKey: input.idempotencyKey,
    dispatchRequestHash: requestHash,
    month: input.month,
    asOfDate: effectiveAsOf,
    currency,
    localizationPack: locale.localizationPack,
    regime,
    varianceMemo: {
      status: varianceMemo?.status ?? 'no_data',
      hasData: varianceMemo?.hasData ?? false,
      skippedReason: varianceMemoSkippedReason,
      materialCount: varMaterialCount,
      moderateCount: varModerateCount,
      alignedCount: varianceMemo?.counts.aligned ?? 0,
      zeroBaselineCount: varZeroBaselineCount,
      missingSourceCount: varianceMemo?.counts.missingSource ?? 0,
      totalCount: varianceMemo?.counts.total ?? 0,
      maxAbsDeltaAmount: nonNegativeMoney4(canonical(maxAbsDeltaDec)),
      flaggedItems,
    },
    cashflowTaxTrends: {
      status: trends.status,
      hasData: trends.hasData,
      lookbackMonths: trends.lookbackMonths,
      windowStartPeriod: trends.windowStartPeriod,
      windowEndPeriod: trends.windowEndPeriod,
      periodsInWindow: trends.summary.periodsInWindow,
      periodsWithData: trends.summary.periodsWithData,
      highCount: trends.counts.high,
      mediumCount: trends.counts.medium,
      lowCount: trends.counts.low,
      totalAlertCount: trends.counts.total,
      maxNegativeNetStreak: trends.summary.maxNegativeNetStreak,
      currentNegativeNetStreak: trends.summary.currentNegativeNetStreak,
      latestEndingCash: roundMoney4OrNull(trends.summary.latestEndingCash),
      totalNetCashflow: roundMoney4OrNull(trends.summary.totalNetCashflow),
      totalVatPayable: nonNegativeMoney4OrNull(trends.summary.totalVatPayable),
      latestDsoDays: trends.summary.latestDsoDays !== null ? trends.summary.latestDsoDays.slice(0, 32) : null,
      latestDpoDays: trends.summary.latestDpoDays !== null ? trends.summary.latestDpoDays.slice(0, 32) : null,
      alertCodes,
    },
    closeSummary: {
      dataCompleteness: csCompleteness,
      skippedReason: closeSummarySkippedReason,
      revenueTotal: roundMoney4OrNull(closeSummary?.financials.revenueTotal),
      otherIncomeTotal: roundMoney4OrNull(closeSummary?.financials.otherIncomeTotal),
      cogsOrExpenseTotal: roundMoney4OrNull(closeSummary?.financials.cogsOrExpenseTotal),
      interimProfitLoss: roundMoney4OrNull(closeSummary?.financials.interimProfitLoss),
      vatPayable: nonNegativeMoney4OrNull(closeSummary?.financials.vatPayable),
      vatCreditCarriedForward: nonNegativeMoney4OrNull(closeSummary?.financials.vatCreditCarriedForward),
      pitPayable: nonNegativeMoney4OrNull(closeSummary?.financials.pitPayable),
      citPayable: nonNegativeMoney4OrNull(closeSummary?.financials.citPayable),
      fctPayable: nonNegativeMoney4OrNull(closeSummary?.financials.fctPayable),
      totalTaxPayable: nonNegativeMoney4OrNull(closeSummary?.financials.totalTaxPayable),
      periodLocked: closeSummary?.review.periodLocked ?? false,
      riskBand: csRiskBand,
      hardBlockers: closeSummary?.review.hardBlockers ?? 0,
      highCount: closeSummary?.review.highCount ?? 0,
      mediumCount: closeSummary?.review.mediumCount ?? 0,
      filingStatus: closeSummary?.review.filingStatus ?? 'not_filed',
      missingSourceCount: closeSummary?.missingSources.length ?? 0,
      internalWarningCount: closeSummary?.internalWarningsVi.length ?? 0,
      draftSha256: closeSummary?.draftSha256 ?? null,
    },
    capitalizationGuard: {
      totalCandidates: capGuard.summary.totalCandidates,
      tscdCount: capGuard.summary.tscdCount,
      prepaidCount: capGuard.summary.prepaidCount,
      totalAtRisk: nonNegativeMoney4(capGuard.summary.totalAtRiskVnd),
      tscdExposure: nonNegativeMoney4(capGuard.summary.tscdExposureVnd),
      prepaidExposure: nonNegativeMoney4(capGuard.summary.prepaidExposureVnd),
      tscdThreshold: nonNegativeMoney4(capGuard.thresholds.tscdMinVnd),
      prepaidMinThreshold: nonNegativeMoney4(capGuard.thresholds.prepaidMinVnd),
      truncated: capGuard.summary.truncated,
    },
    tbRollForward: {
      trackedAccountCount: tbRollForward.summary.trackedAccountCount,
      completeCount: tbRollForward.summary.completeCount,
      carriedForwardCount: tbRollForward.summary.carriedForwardCount,
      needsEvidenceCount: tbRollForward.summary.needsEvidenceCount,
      needsNewEvidenceCount: tbRollForward.summary.needsNewEvidenceCount,
      partialSettlementCheckCount: tbRollForward.summary.partialSettlementCheckCount,
      settledCount: tbRollForward.summary.settledCount,
      noBalanceCount: tbRollForward.summary.noBalanceCount,
      attentionRequiredCount: tbRollForward.summary.attentionRequiredCount,
      totalEvidenceCount: tbRollForward.summary.totalEvidenceCount,
      anyTruncated: tbAnyTruncated,
      attentionAccounts,
    },
    stockClose1381: {
      balance1381: roundMoney4(stockClose.balance1381),
      applies: stockClose.applies,
    },
    reviewBrief,
    totalAmount,
    itemCount,
    taintedAiInput: Boolean(input.taintedAiInput),
    requiresHumanApproval: true,
    outboundSendAllowed: false,
    ledgerPostAllowed: false,
    bankTransferAllowed: false,
    autoFilingAllowed: false,
  });

  const title = `Vy -> Ly: Giải trình đóng sổ & kiểm tra vốn hóa kỳ ${input.month} (${varMaterialCount} lệch trọng yếu, ${capGuard.summary.totalCandidates} vốn hóa, ${tbRollForward.summary.attentionRequiredCount} CDKT thiếu) - Chỉ rà soát, chưa ghi sổ`.slice(0, 300);
  const approvers = await eligibleApprovers(ctx.trx, ctx.orgId, VY_LY_DRAFT_ACK_COMMAND);
  const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  if (!actorUserId) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới điều phối được tác vụ Vy -> Ly');
  }

  const inserted = await ctx.trx
    .insertInto('ludy_kernel.proposal')
    .values({
      org_id: ctx.orgId,
      kind: VY_LY_DRAFT_PROPOSAL_KIND,
      command: VY_LY_DRAFT_ACK_COMMAND,
      title,
      payload: JSON.stringify(payload),
      eligible_approvers: approvers,
      authors: JSON.stringify([{ type: 'user', id: actorUserId }]),
      tainted: true,
      legal_entity_id: legalEntityId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  ctx.audit({
    dispatch_kind: 'close_intelligence_and_cap_guard_pack',
    legal_entity_id: legalEntityId,
    dispatch_key: input.idempotencyKey,
    month: input.month,
    lookback_months: lookbackMonths,
    as_of_date: effectiveAsOf,
    proposal_id: inserted.id,
    variance_material_count: varMaterialCount,
    variance_skipped_reason: varianceMemoSkippedReason,
    trends_high_count: trends.counts.high,
    close_summary_completeness: csCompleteness,
    close_summary_skipped_reason: closeSummarySkippedReason,
    cap_guard_candidates: capGuardTotalCandidates,
    cap_guard_at_risk: canonical(capAtRiskDec),
    tb_attention_count: tbAttentionRequiredCount,
    stock_1381_applies: stockClose.applies,
    item_count: itemCount,
    total_amount: totalAmount,
    currency,
    posted_entries_created: 0,
    outbound_sends_created: 0,
    bank_transfers_created: 0,
    tainted: true,
  });
  await ctx.activity('kernel.proposal', inserted.id, 'proposal.created', `Vy giao Ly lập báo cáo giải trình đóng sổ và kiểm tra vốn hóa kỳ ${input.month} chờ rà soát (chưa ghi sổ)`);
  await ctx.emit('finance.vy_ly.draft_created', { proposalId: inserted.id, kind: VY_LY_DRAFT_PROPOSAL_KIND, draftType: 'close_intelligence_and_cap_guard_pack' });

  return zVyLyDispatchResult.parse({
    kind: 'close_intelligence_and_cap_guard_pack',
    status: 'prepared',
    legalEntityId,
    idempotencyKey: input.idempotencyKey,
    packKey: null,
    currency,
    itemCount,
    totalAmount,
    createdProposalIds: [inserted.id],
    reusedProposalIds: [],
    skippedCount: 0,
    failedCount: 0,
    postedEntriesCreated: 0,
    outboundSendsCreated: 0,
    bankTransfersCreated: 0,
    requiresHumanApproval: true,
    tainted: true,
  });
}

async function handleReconciliationRequestsAndSyncHealthPackDispatch(
  ctx: CommandContext,
  legalEntityId: string,
  input: Extract<VyLyDispatchInput, { kind: 'reconciliation_requests_and_sync_health_pack' }>,
  requestHash: string,
): Promise<VyLyDispatchResult> {
  if (ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ chủ sở hữu hoặc quản trị viên mới điều phối được gói đối soát yêu cầu và sức khỏe đồng bộ',
    );
  }
  const existing = await findExistingDraftProposal(
    ctx,
    legalEntityId,
    'reconciliation_requests_and_sync_health_pack',
    input.idempotencyKey,
  );
  if (existing) {
    return reuseResultFromProposal(
      'reconciliation_requests_and_sync_health_pack',
      legalEntityId,
      input.idempotencyKey,
      requestHash,
      existing,
    );
  }

  const queryCtx = ctx as unknown as QueryContext;
  const dbToday = await databaseToday(ctx.trx);
  // Live snapshot pack: current statuses and now()-relative aging cannot be reconstructed for past dates.
  const effectiveAsOf = dbToday;
  const lang = input.lang ?? 'vi';

  const locale = await orgLocale(ctx);
  const currency = locale.baseCurrency.trim().toUpperCase();
  const isGlobal = locale.localizationPack === 'global';
  const effBooks = await effectiveBooksRegime(queryCtx, legalEntityId, effectiveAsOf);
  const regime = effBooks.regime;

  // Run read-only aggregate SQL sequentially on ctx.trx (single pg.Client).
  // Strictly zero PII, free-text, token hashes, correct_text, reason, org_refno, params, or row UUIDs.
  const bcRes = await sql<{
    total_count: number;
    draft_count: number;
    sent_count: number;
    viewed_count: number;
    confirmed_count: number;
    disputed_count: number;
    cancelled_count: number;
    triage_none_count: number;
    triage_pending_count: number;
    triage_completed_count: number;
    triage_failed_count: number;
    aged_over_7d_count: number;
  }>`
    SELECT
      COUNT(*)::int AS total_count,
      COUNT(*) FILTER (WHERE status = 'draft')::int AS draft_count,
      COUNT(*) FILTER (WHERE status = 'sent')::int AS sent_count,
      COUNT(*) FILTER (WHERE status = 'viewed')::int AS viewed_count,
      COUNT(*) FILTER (WHERE status = 'confirmed')::int AS confirmed_count,
      COUNT(*) FILTER (WHERE status = 'disputed')::int AS disputed_count,
      COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled_count,
      COUNT(*) FILTER (WHERE triage_status = 'none')::int AS triage_none_count,
      COUNT(*) FILTER (WHERE triage_status = 'pending')::int AS triage_pending_count,
      COUNT(*) FILTER (WHERE triage_status = 'completed')::int AS triage_completed_count,
      COUNT(*) FILTER (WHERE triage_status = 'failed')::int AS triage_failed_count,
      COUNT(*) FILTER (
        WHERE status IN ('sent', 'viewed')
          AND created_at < pg_catalog.now() - interval '7 days'
      )::int AS aged_over_7d_count
    FROM ludy_finance.balance_confirmation_request
    WHERE org_id = ${ctx.orgId}
      AND legal_entity_id = ${legalEntityId}
  `.execute(ctx.trx);
  const bcRow = bcRes.rows[0];
  const balanceConfirmations = {
    totalCount: Number(bcRow?.total_count ?? 0),
    draftCount: Number(bcRow?.draft_count ?? 0),
    sentCount: Number(bcRow?.sent_count ?? 0),
    viewedCount: Number(bcRow?.viewed_count ?? 0),
    confirmedCount: Number(bcRow?.confirmed_count ?? 0),
    disputedCount: Number(bcRow?.disputed_count ?? 0),
    cancelledCount: Number(bcRow?.cancelled_count ?? 0),
    triageNoneCount: Number(bcRow?.triage_none_count ?? 0),
    triagePendingCount: Number(bcRow?.triage_pending_count ?? 0),
    triageCompletedCount: Number(bcRow?.triage_completed_count ?? 0),
    triageFailedCount: Number(bcRow?.triage_failed_count ?? 0),
    agedOver7dCount: Number(bcRow?.aged_over_7d_count ?? 0),
  };

  const docReqRes = await sql<{
    total_count: number;
    open_count: number;
    overdue_count: number;
    reminder_due_count: number;
    completed_count: number;
    cancelled_count: number;
  }>`
    SELECT
      COUNT(*)::int AS total_count,
      COUNT(*) FILTER (WHERE r.status IN ('draft', 'sent', 'partially_received'))::int AS open_count,
      COUNT(*) FILTER (
        WHERE r.status IN ('draft', 'sent', 'partially_received')
          AND r.due_date < ${effectiveAsOf}::date
      )::int AS overdue_count,
      COUNT(*) FILTER (
        WHERE r.status IN ('draft', 'sent', 'partially_received')
          AND r.next_remind_at IS NOT NULL
          AND r.next_remind_at <= pg_catalog.now()
          AND EXISTS (
            SELECT 1
            FROM ludy_finance.document_request_item i
            WHERE i.org_id = r.org_id
              AND i.request_id = r.id
              AND i.legal_entity_id = r.legal_entity_id
              AND i.status IN ('pending', 'received')
          )
      )::int AS reminder_due_count,
      COUNT(*) FILTER (WHERE r.status = 'completed')::int AS completed_count,
      COUNT(*) FILTER (WHERE r.status = 'cancelled')::int AS cancelled_count
    FROM ludy_finance.document_request r
    WHERE r.org_id = ${ctx.orgId}
      AND r.legal_entity_id = ${legalEntityId}
  `.execute(ctx.trx);
  const docReqRow = docReqRes.rows[0];

  const docItemRes = await sql<{
    total_item_count: number;
    pending_item_count: number;
    received_pending_review_count: number;
    matched_item_count: number;
    waived_item_count: number;
  }>`
    SELECT
      COUNT(*)::int AS total_item_count,
      COUNT(*) FILTER (
        WHERE i.status = 'pending'
          AND r.status IN ('draft', 'sent', 'partially_received')
      )::int AS pending_item_count,
      COUNT(*) FILTER (
        WHERE i.status = 'received'
          AND r.status IN ('draft', 'sent', 'partially_received')
      )::int AS received_pending_review_count,
      COUNT(*) FILTER (WHERE i.status = 'matched')::int AS matched_item_count,
      COUNT(*) FILTER (WHERE i.status = 'waived')::int AS waived_item_count
    FROM ludy_finance.document_request r
    JOIN ludy_finance.document_request_item i
      ON i.org_id = r.org_id
      AND i.request_id = r.id
      AND i.legal_entity_id = r.legal_entity_id
    WHERE r.org_id = ${ctx.orgId}
      AND r.legal_entity_id = ${legalEntityId}
  `.execute(ctx.trx);
  const docItemRow = docItemRes.rows[0];

  const documentRequests = {
    totalCount: Number(docReqRow?.total_count ?? 0),
    openCount: Number(docReqRow?.open_count ?? 0),
    overdueCount: Number(docReqRow?.overdue_count ?? 0),
    reminderDueCount: Number(docReqRow?.reminder_due_count ?? 0),
    completedCount: Number(docReqRow?.completed_count ?? 0),
    cancelledCount: Number(docReqRow?.cancelled_count ?? 0),
    totalItemCount: Number(docItemRow?.total_item_count ?? 0),
    pendingItemCount: Number(docItemRow?.pending_item_count ?? 0),
    receivedPendingReviewCount: Number(docItemRow?.received_pending_review_count ?? 0),
    matchedItemCount: Number(docItemRow?.matched_item_count ?? 0),
    waivedItemCount: Number(docItemRow?.waived_item_count ?? 0),
  };

  let einvoiceNotices = {
    applies: !isGlobal,
    totalCount: 0,
    pendingAnyCount: 0,
    buyerNoticeTodoCount: 0,
    formTodoCount: 0,
    completedCount: 0,
  };
  if (!isGlobal) {
    const noticeRes = await sql<{
      total_count: number;
      pending_any_count: number;
      buyer_notice_todo_count: number;
      form_todo_count: number;
      completed_count: number;
    }>`
      SELECT
        COUNT(*)::int AS total_count,
        COUNT(*) FILTER (
          WHERE buyer_notice_state = 'todo' OR form_state = 'todo'
        )::int AS pending_any_count,
        COUNT(*) FILTER (WHERE buyer_notice_state = 'todo')::int AS buyer_notice_todo_count,
        COUNT(*) FILTER (WHERE form_state = 'todo')::int AS form_todo_count,
        COUNT(*) FILTER (
          WHERE buyer_notice_state = 'sent' AND form_state = 'filed'
        )::int AS completed_count
      FROM ludy_finance.einvoice_notice
      WHERE org_id = ${ctx.orgId}
        AND legal_entity_id = ${legalEntityId}
    `.execute(ctx.trx);
    const noticeRow = noticeRes.rows[0];
    einvoiceNotices = {
      applies: true,
      totalCount: Number(noticeRow?.total_count ?? 0),
      pendingAnyCount: Number(noticeRow?.pending_any_count ?? 0),
      buyerNoticeTodoCount: Number(noticeRow?.buyer_notice_todo_count ?? 0),
      formTodoCount: Number(noticeRow?.form_todo_count ?? 0),
      completedCount: Number(noticeRow?.completed_count ?? 0),
    };
  }

  const misaRes = await sql<{
    total_count: number;
    queued_count: number;
    sending_count: number;
    sent_count: number;
    accepted_count: number;
    refused_count: number;
    ambiguous_count: number;
    failed_count: number;
    aged_ambiguous_over_3d_count: number;
  }>`
    SELECT
      COUNT(*)::int AS total_count,
      COUNT(*) FILTER (WHERE state = 'queued')::int AS queued_count,
      COUNT(*) FILTER (WHERE state = 'sending')::int AS sending_count,
      COUNT(*) FILTER (WHERE state = 'sent')::int AS sent_count,
      COUNT(*) FILTER (WHERE state = 'accepted')::int AS accepted_count,
      COUNT(*) FILTER (WHERE state = 'refused')::int AS refused_count,
      COUNT(*) FILTER (WHERE state = 'ambiguous')::int AS ambiguous_count,
      COUNT(*) FILTER (WHERE state = 'failed')::int AS failed_count,
      COUNT(*) FILTER (
        WHERE state = 'ambiguous'
          AND updated_at < pg_catalog.now() - interval '3 days'
      )::int AS aged_ambiguous_over_3d_count
    FROM ludy_finance.misa_amis_push
    WHERE org_id = ${ctx.orgId}
      AND legal_entity_id = ${legalEntityId}
  `.execute(ctx.trx);
  const misaRow = misaRes.rows[0];
  const misaAmisSync = {
    totalCount: Number(misaRow?.total_count ?? 0),
    queuedCount: Number(misaRow?.queued_count ?? 0),
    sendingCount: Number(misaRow?.sending_count ?? 0),
    sentCount: Number(misaRow?.sent_count ?? 0),
    acceptedCount: Number(misaRow?.accepted_count ?? 0),
    refusedCount: Number(misaRow?.refused_count ?? 0),
    ambiguousCount: Number(misaRow?.ambiguous_count ?? 0),
    failedCount: Number(misaRow?.failed_count ?? 0),
    agedAmbiguousOver3dCount: Number(misaRow?.aged_ambiguous_over_3d_count ?? 0),
  };

  const hasAnyData =
    balanceConfirmations.totalCount > 0 ||
    documentRequests.totalCount > 0 ||
    documentRequests.totalItemCount > 0 ||
    (einvoiceNotices.applies && einvoiceNotices.totalCount > 0) ||
    misaAmisSync.totalCount > 0;

  if (!hasAnyData) {
    ctx.audit({
      dispatch_kind: 'reconciliation_requests_and_sync_health_pack',
      legal_entity_id: legalEntityId,
      dispatch_key: input.idempotencyKey,
      as_of_date: effectiveAsOf,
      localization_pack: locale.localizationPack,
      status: 'empty',
      no_data: true,
      item_count: 0,
      posted_entries_created: 0,
      outbound_sends_created: 0,
      bank_transfers_created: 0,
    });
    return zVyLyDispatchResult.parse({
      kind: 'reconciliation_requests_and_sync_health_pack',
      status: 'empty',
      legalEntityId,
      idempotencyKey: input.idempotencyKey,
      packKey: null,
      currency,
      itemCount: 0,
      totalAmount: '0',
      createdProposalIds: [],
      reusedProposalIds: [],
      skippedCount: 0,
      failedCount: 0,
      postedEntriesCreated: 0,
      outboundSendsCreated: 0,
      bankTransfersCreated: 0,
      requiresHumanApproval: true,
      tainted: true,
    });
  }

  const bcAttentionCount =
    balanceConfirmations.agedOver7dCount + balanceConfirmations.disputedCount;
  const docAttentionCount =
    documentRequests.overdueCount + documentRequests.receivedPendingReviewCount;
  const einvoiceAttentionCount = einvoiceNotices.applies ? einvoiceNotices.pendingAnyCount : 0;
  const misaAttentionCount =
    misaAmisSync.refusedCount + misaAmisSync.ambiguousCount + misaAmisSync.failedCount;
  const itemCount =
    bcAttentionCount + docAttentionCount + einvoiceAttentionCount + misaAttentionCount;

  const einvoiceBriefEn = einvoiceNotices.applies
    ? `04/SS pending ${einvoiceNotices.pendingAnyCount}`
    : '04/SS skipped (global)';
  const einvoiceBriefVi = einvoiceNotices.applies
    ? `04/SS chờ ${einvoiceNotices.pendingAnyCount}`
    : '04/SS bỏ qua (global)';
  const reviewBrief = (
    lang === 'en'
      ? `As of ${effectiveAsOf}: balance confirmations ${balanceConfirmations.agedOver7dCount} sent/viewed (created >7d) / ${balanceConfirmations.disputedCount} disputed (${balanceConfirmations.triagePendingCount} triage pending), doc requests ${documentRequests.overdueCount} overdue / ${documentRequests.receivedPendingReviewCount} received review / ${documentRequests.reminderDueCount} remind due, ${einvoiceBriefEn}, MISA sync ${misaAmisSync.refusedCount} refused / ${misaAmisSync.ambiguousCount} ambiguous (${misaAmisSync.agedAmbiguousOver3dCount} >3d) / ${misaAmisSync.failedCount} failed. Review only.`
      : `Đến ${effectiveAsOf}: xác nhận công nợ ${balanceConfirmations.agedOver7dCount} đã gửi/xem (tạo >7 ngày) / ${balanceConfirmations.disputedCount} tranh chấp (${balanceConfirmations.triagePendingCount} chờ phân loại), yêu cầu chứng từ ${documentRequests.overdueCount} quá hạn / ${documentRequests.receivedPendingReviewCount} chờ duyệt / ${documentRequests.reminderDueCount} đến hạn nhắc, ${einvoiceBriefVi}, MISA ${misaAmisSync.refusedCount} từ chối / ${misaAmisSync.ambiguousCount} treo (${misaAmisSync.agedAmbiguousOver3dCount} >3 ngày) / ${misaAmisSync.failedCount} lỗi. Chỉ rà soát.`
  ).slice(0, 600);

  const payload: VyLyDraftAckPayload = zVyLyDraftAckPayload.parse({
    source: 'vy_to_ly',
    draftType: 'reconciliation_requests_and_sync_health_pack',
    legalEntityId,
    dispatchKey: input.idempotencyKey,
    dispatchRequestHash: requestHash,
    asOfDate: effectiveAsOf,
    currency,
    localizationPack: locale.localizationPack,
    regime,
    balanceConfirmations,
    documentRequests,
    einvoiceNotices,
    misaAmisSync,
    reviewBrief,
    totalAmount: '0',
    itemCount,
    taintedAiInput: Boolean(input.taintedAiInput),
    requiresHumanApproval: true,
    outboundSendAllowed: false,
    ledgerPostAllowed: false,
    bankTransferAllowed: false,
    autoFilingAllowed: false,
  });

  const titleEinvoiceSuffix = einvoiceNotices.applies
    ? `, ${einvoiceNotices.pendingAnyCount} 04/SS`
    : '';
  const title = `Vy -> Ly: Đối soát yêu cầu & sức khỏe đồng bộ đến ${effectiveAsOf} (${balanceConfirmations.agedOver7dCount} XNCN tạo >7 ngày, ${documentRequests.overdueCount} YC quá hạn${titleEinvoiceSuffix}, ${misaAttentionCount} MISA cần xử lý) - Chỉ rà soát`.slice(0, 300);
  const approvers = await eligibleApprovers(ctx.trx, ctx.orgId, VY_LY_DRAFT_ACK_COMMAND);
  const actorUserId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  if (!actorUserId) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới điều phối được tác vụ Vy -> Ly');
  }

  const inserted = await ctx.trx
    .insertInto('ludy_kernel.proposal')
    .values({
      org_id: ctx.orgId,
      kind: VY_LY_DRAFT_PROPOSAL_KIND,
      command: VY_LY_DRAFT_ACK_COMMAND,
      title,
      payload: JSON.stringify(payload),
      eligible_approvers: approvers,
      authors: JSON.stringify([{ type: 'user', id: actorUserId }]),
      tainted: true,
      legal_entity_id: legalEntityId,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  ctx.audit({
    dispatch_kind: 'reconciliation_requests_and_sync_health_pack',
    legal_entity_id: legalEntityId,
    dispatch_key: input.idempotencyKey,
    as_of_date: effectiveAsOf,
    localization_pack: locale.localizationPack,
    proposal_id: inserted.id,
    bc_aged_over_7d: balanceConfirmations.agedOver7dCount,
    bc_disputed: balanceConfirmations.disputedCount,
    bc_triage_pending: balanceConfirmations.triagePendingCount,
    doc_overdue: documentRequests.overdueCount,
    doc_received_pending_review: documentRequests.receivedPendingReviewCount,
    doc_reminder_due: documentRequests.reminderDueCount,
    einvoice_applies: einvoiceNotices.applies,
    einvoice_pending_any: einvoiceNotices.pendingAnyCount,
    misa_refused: misaAmisSync.refusedCount,
    misa_ambiguous: misaAmisSync.ambiguousCount,
    misa_aged_ambiguous_over_3d: misaAmisSync.agedAmbiguousOver3dCount,
    misa_failed: misaAmisSync.failedCount,
    item_count: itemCount,
    total_amount: '0',
    currency,
    posted_entries_created: 0,
    outbound_sends_created: 0,
    bank_transfers_created: 0,
    tainted: true,
  });
  await ctx.activity('kernel.proposal', inserted.id, 'proposal.created', `Vy giao Ly tổng hợp đối soát yêu cầu và sức khỏe đồng bộ đến ${effectiveAsOf} chờ rà soát (chưa gửi hay ghi sổ)`);
  await ctx.emit('finance.vy_ly.draft_created', { proposalId: inserted.id, kind: VY_LY_DRAFT_PROPOSAL_KIND, draftType: 'reconciliation_requests_and_sync_health_pack' });

  return zVyLyDispatchResult.parse({
    kind: 'reconciliation_requests_and_sync_health_pack',
    status: 'prepared',
    legalEntityId,
    idempotencyKey: input.idempotencyKey,
    packKey: null,
    currency,
    itemCount,
    totalAmount: '0',
    createdProposalIds: [inserted.id],
    reusedProposalIds: [],
    skippedCount: 0,
    failedCount: 0,
    postedEntriesCreated: 0,
    outboundSendsCreated: 0,
    bankTransfersCreated: 0,
    requiresHumanApproval: true,
    tainted: true,
  });
}

export const vyLyReadinessQuery = defineQuery({
  name: 'finance.vy_ly.readiness',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<VyLyReadinessResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Kiểm tra trạng thái Ly yêu cầu người dùng đăng nhập');
    }
    const state = await checkLyHiredReadiness(ctx, ctx.actor.userId);
    const actionHintVi =
      state.readiness === 'active'
        ? LY_ACTION_HINT_ACTIVE_VI
        : state.readiness === 'disabled'
          ? LY_ACTION_HINT_DISABLED_VI
          : LY_ACTION_HINT_UNHIRED_VI;
    const actionHintEn =
      state.readiness === 'active'
        ? LY_ACTION_HINT_ACTIVE_EN
        : state.readiness === 'disabled'
          ? LY_ACTION_HINT_DISABLED_EN
          : LY_ACTION_HINT_UNHIRED_EN;

    return zVyLyReadinessResult.parse({
      coworkerKey: 'finance',
      readiness: state.readiness,
      appEnabled: state.appEnabled,
      billingEntitled: state.billingEntitled,
      killSwitched: state.killSwitched,
      actionHintVi,
      actionHintEn,
      readTools: state.readiness === 'active' ? [...LY_FINANCE_TOOL_NAMES] : [],
    });
  },
});

export const vyLyDispatchCommand = defineCommand({
  name: 'finance.vy_ly.dispatch',
  input: zVyLyDispatchInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: PREPARERS,
  permission: 'finance.vat.file',
  permissionScope: 'legal_entity',
  handler: async (ctx, input): Promise<VyLyDispatchResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới điều phối được tác vụ Vy -> Ly');
    }
    await assertLyHiredForDispatch(ctx, ctx.actor.userId);
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    ctx.permissionEntity(legalEntityId);
    await lockDispatchSlot(ctx, legalEntityId, input.kind, input.idempotencyKey);
    const requestHash = computeVyLyDispatchRequestHash(legalEntityId, input);

    // Note: month_end_close_pack relies on Runtime.execute() idempotency for payload conflicts and
    // finance.close.autopilot_prepare for deterministic pack idempotency per (org, entity, month, version).
    // ar_reminder_drafts, ap_payout_batch_draft, tax_risk_audit_brief, and recurring_expense_draft_pack
    // enforce payload-level dispatchKey + requestHash conflict checks.
    if (input.kind === 'month_end_close_pack') {
      return handleMonthEndCloseDispatch(ctx, legalEntityId, input);
    }
    if (input.kind === 'ar_reminder_drafts') {
      return handleArReminderDraftsDispatch(ctx, legalEntityId, input, requestHash);
    }
    if (input.kind === 'tax_risk_audit_brief') {
      return handleTaxRiskAuditBriefDispatch(ctx, legalEntityId, input, requestHash);
    }
    if (input.kind === 'recurring_expense_draft_pack') {
      return handleRecurringExpenseDraftPackDispatch(ctx, legalEntityId, input, requestHash);
    }
    if (input.kind === 'vat_tie_audit_brief') {
      return handleVatTieAuditBriefDispatch(ctx, legalEntityId, input, requestHash);
    }
    if (input.kind === 'bank_unmatched_triage_pack') {
      return handleBankUnmatchedTriagePackDispatch(ctx, legalEntityId, input, requestHash);
    }
    if (input.kind === 'books_health_and_unusual_entries_pack') {
      return handleBooksHealthAndUnusualEntriesPackDispatch(ctx, legalEntityId, input, requestHash);
    }
    if (input.kind === 'bad_debt_and_cash_forecast_pack') {
      return handleBadDebtAndCashForecastPackDispatch(ctx, legalEntityId, input, requestHash);
    }
    if (input.kind === 'cit_evidence_and_expense_variance_pack') {
      return handleCitEvidenceAndExpenseVariancePackDispatch(ctx, legalEntityId, input, requestHash);
    }
    if (input.kind === 'working_capital_and_inventory_health_pack') {
      return handleWorkingCapitalAndInventoryHealthPackDispatch(ctx, legalEntityId, input, requestHash);
    }
    if (input.kind === 'tax_filing_and_purchase_reconcile_pack') {
      return handleTaxFilingAndPurchaseReconcilePackDispatch(ctx, legalEntityId, input, requestHash);
    }
    if (input.kind === 'close_intelligence_and_cap_guard_pack') {
      return handleCloseIntelligenceAndCapGuardPackDispatch(ctx, legalEntityId, input, requestHash);
    }
    if (input.kind === 'reconciliation_requests_and_sync_health_pack') {
      return handleReconciliationRequestsAndSyncHealthPackDispatch(ctx, legalEntityId, input, requestHash);
    }
    return handleApPayoutBatchDraftDispatch(ctx, legalEntityId, input, requestHash);
  },
});

/**
 * Approval handler for Vy -> Ly draft proposals (`finance.vy_ly.draft_acknowledge`).
 * Records human review/acknowledgment ONLY: ZERO ledger postings, ZERO outbound Email/Zalo/SMS sends,
 * ZERO bank transfers. To execute a real payment or send a reminder, the reviewer uses the domain screen
 * and its dedicated R2/R3 command.
 */
export const vyLyDraftAcknowledgeCommand = defineCommand({
  name: 'finance.vy_ly.draft_acknowledge',
  input: zApprovedCall(zVyLyDraftAckPayload),
  risk: 'R3',
  sideEffect: 'internal',
  access: 'proposal',
  proposalKind: VY_LY_DRAFT_PROPOSAL_KIND,
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp || !ctx.proposalId) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chạy được qua đề xuất đã được người có thẩm quyền duyệt');
    }
    if (!hasFreshMfa(ctx.actor)) {
      throw new DomainError('STEP_UP_REQUIRED', 401, 'Cần xác thực hai lớp (MFA) gần đây để ghi nhận duyệt bản nháp');
    }
    const { payload } = input;
    ctx.audit({
      approved_command: VY_LY_DRAFT_ACK_COMMAND,
      draft_type: payload.draftType,
      dispatch_key: payload.dispatchKey,
      legal_entity_id: payload.legalEntityId,
      item_count: payload.itemCount,
      posted_entries_created: 0,
      outbound_sends_created: 0,
      bank_transfers_created: 0,
    });
    return {
      acknowledged: true as const,
      draftType: payload.draftType,
      dispatchKey: payload.dispatchKey,
      legalEntityId: payload.legalEntityId,
      itemCount: payload.itemCount,
      totalAmount: payload.totalAmount,
      currency: payload.currency,
      postedEntriesCreated: 0 as const,
      outboundSendsCreated: 0 as const,
      bankTransfersCreated: 0 as const,
      nextActionPath:
        payload.draftType === 'ar_reminder_drafts'
          ? '/payment-reminders'
          : payload.draftType === 'tax_risk_audit_brief'
            ? '/accounting/risk-control'
            : payload.draftType === 'recurring_expense_draft_pack'
              ? '/budgets'
              : payload.draftType === 'vat_tie_audit_brief'
                ? '/vat'
                : payload.draftType === 'bank_unmatched_triage_pack'
                  ? '/bank'
                  : payload.draftType === 'tax_filing_and_purchase_reconcile_pack'
                    ? '/accounting/tax-calendar'
                    : payload.draftType === 'close_intelligence_and_cap_guard_pack'
                      ? '/accounting/month-end'
                    : payload.draftType === 'reconciliation_requests_and_sync_health_pack'
                      ? '/bank'
                    : payload.draftType === 'books_health_and_unusual_entries_pack' ||
                        payload.draftType === 'bad_debt_and_cash_forecast_pack' ||
                        payload.draftType === 'cit_evidence_and_expense_variance_pack' ||
                        payload.draftType === 'working_capital_and_inventory_health_pack'
                      ? '/accounting'
                      : '/vendors',
    };
  },
});

export interface VyLyReadToolActorContext {
  readonly actor: UserActor;
  readonly orgId: string;
  readonly legalEntityId?: string | undefined;
  readonly currency?: string | undefined;
  readonly shield?: PiiShield | undefined;
  readonly step?: number | undefined;
}

/**
 * Strictly read-only LY_FINANCE_TOOLS gateway for Vy -> Ly dispatch.
 * Fails closed if Ly is unhired/disabled for the org; never exposes Runtime.execute()
 * and never revives any standalone Ly chat endpoint.
 */
export async function executeVyLyReadTool(
  runner: LyFinanceQueryRunner,
  toolName: LyFinanceToolName | string,
  rawInput: unknown,
  actorCtx: VyLyReadToolActorContext,
): Promise<LyFinanceToolExecutionResult> {
  const readiness = await runner.query<VyLyReadinessResult>(
    VY_LY_READINESS_QUERY,
    {},
    { actor: actorCtx.actor, orgId: actorCtx.orgId },
  );
  if (readiness.readiness === 'unhired') {
    throw new DomainError('LY_NOT_HIRED', 403, readiness.actionHintVi);
  }
  if (readiness.readiness === 'disabled') {
    throw new DomainError('LY_DISABLED', 403, readiness.actionHintVi);
  }
  const shield = actorCtx.shield ?? createPiiShield();
  return executeLyFinanceTool(runner, toolName, rawInput, {
    ...actorCtx,
    shield,
  });
}

export const vyLyDispatchCommands = [
  vyLyDispatchCommand,
  vyLyDraftAcknowledgeCommand,
];

export const vyLyDispatchLookupQuery = defineQuery({
  name: 'finance.vy_ly.dispatch_lookup',
  input: z.strictObject({
    idempotencyKey: zVyLyDispatchKey,
    legalEntityId: zId.optional(),
    expectedRequest: zVyLyDispatchInput.optional(),
  }),
  access: PREPARERS,
  handler: async (ctx, input): Promise<VyLyDispatchResult | null> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng đăng nhập mới tra cứu được trạng thái điều phối');
    }
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    if (input.expectedRequest) {
      if (input.expectedRequest.idempotencyKey !== input.idempotencyKey) {
        return null;
      }
      const expectedEntityId = await resolveLegalEntity(ctx, input.expectedRequest.legalEntityId);
      if (expectedEntityId.toLowerCase() !== legalEntityId.toLowerCase()) {
        return null;
      }
    }
    const actorKey = `user:${ctx.actor.userId}`;
    const row = await ctx.trx
      .selectFrom('ludy_kernel.idempotency_key')
      .select(['response', 'request_sha256'])
      .where('org_id', '=', ctx.orgId)
      .where('actor_key', '=', actorKey)
      .where('key', '=', input.idempotencyKey)
      .where('command', '=', VY_LY_DISPATCH_COMMAND)
      .executeTakeFirst();
    const stored = row?.response as { value?: unknown } | null | undefined;
    if (!row || !stored || typeof stored !== 'object' || !('value' in stored)) {
      return null;
    }
    const parsed = zVyLyDispatchResult.safeParse(stored.value);
    if (!parsed.success) return null;
    if (parsed.data.legalEntityId.toLowerCase() !== legalEntityId.toLowerCase()) {
      return null;
    }
    if (input.expectedRequest) {
      if (parsed.data.kind !== input.expectedRequest.kind) {
        return null;
      }
      if (!row.request_sha256 || !row.request_sha256.startsWith('k1:')) {
        return null;
      }
      const canonical = canonicalJson(input.expectedRequest);
      const { rows: hashRows } = await sql<{ h: string }>`
        SELECT ludy_kernel.command_input_hash(${actorKey}, ${VY_LY_DISPATCH_COMMAND}, ${canonical}) AS h
      `.execute(ctx.trx);
      const expectedHash = hashRows[0]?.h;
      if (!expectedHash) return null;
      const storedBuf = Buffer.from(row.request_sha256, 'utf8');
      const expectedBuf = Buffer.from(expectedHash, 'utf8');
      if (storedBuf.length !== expectedBuf.length || !timingSafeEqual(storedBuf, expectedBuf)) {
        return null;
      }
    }
    return parsed.data;
  },
});

export const vyLyDispatchQueries = [
  vyLyReadinessQuery,
  vyLyDispatchLookupQuery,
];
