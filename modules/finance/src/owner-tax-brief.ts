// SPDX-License-Identifier: AGPL-3.0-only
// 1-Page Owner Tax Confirmation Brief commands and queries (#8732, BRIEF-1; Refs #8572):
// - finance.tax_brief.period (read-only, ALL roles): deterministic decimal.js payable summary of
//   VAT (loadVatReport + 3331/133), CIT (cit-estimate + 3334; householdExempt for households),
//   PIT (3335), FCT (33382), total positive tax payable, 7-pair tax risk summary & hardBlockers,
//   SHA-256 ledgerFingerprint, and read-time confirmationStatus ('unconfirmed' | 'confirmed' | 'invalidated').
// - finance.tax_brief.confirm (owner-only, user-only, R2 when hardBlockers === 0 / escalates to R3 fresh MFA
//   when hardBlockers > 0): recomputes brief inside tx, refuses 409 TAX_BRIEF_STALE on fingerprint drift,
//   inserts append-only confirmation row, and writes metadata-only audit detail.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import { CIT_RATE_FIRST_YEAR, zId, zMonth } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, hasFreshMfa, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { financeCitEstimate } from './cit-estimate.ts';
import { canonical } from './domain/money.ts';
import { ledgerPeriod } from './domain/ledger-reports.ts';
import { monthBounds } from './domain/month-close.ts';
import {
  computeBriefSha256,
  computeCitTaxableBase,
  computeLedgerEntriesFingerprint,
  computeLedgerFingerprint,
  computeLegacyBriefSha256,
  computeTotalTaxPayable,
  computeVatPayable,
  computeVatTaxableBase,
  positivePayable,
  quarterOfMonth,
  relevantReceiptPeriodsForMonth,
  requiredConfirmationRiskLevel,
  resolveConfirmationStatus,
  type OwnerTaxBriefCitSummary,
  type OwnerTaxBriefConfirmationStatus,
  type OwnerTaxBriefFctSummary,
  type OwnerTaxBriefInvalidatedReason,
  type OwnerTaxBriefPitSummary,
  type OwnerTaxBriefRiskLevel,
  type OwnerTaxBriefRiskSummary,
  type OwnerTaxBriefSnapshot,
  type OwnerTaxBriefVatSummary,
} from './domain/owner-tax-brief.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { buildCfoFlashReport, type CfoFlashReportDraft } from './domain/cfo-flash-report.ts';
import { financeTaxRiskAuditPeriod } from './tax-risk-audit.ts';
import { readTt58ProfileView } from './tt58-profile.ts';
import { loadVatReport } from './vat.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export const zTaxBriefPeriodInput = z.object({
  period: zMonth,
  legalEntityId: zId.optional(),
});
export type TaxBriefPeriodInput = z.infer<typeof zTaxBriefPeriodInput>;

export const zTaxBriefConfirmInput = z.object({
  period: zMonth,
  legalEntityId: zId.optional(),
  ledgerFingerprint: z
    .string()
    .transform((v) => v.trim().toLowerCase())
    .refine((v) => SHA256_HEX_RE.test(v), {
      message: 'Mã vân tay sổ kế toán phải gồm đúng 64 ký tự thập lục phân',
    }),
  briefSha256: z
    .string()
    .transform((v) => v.trim().toLowerCase())
    .refine((v) => SHA256_HEX_RE.test(v), {
      message: 'Mã băm SHA-256 tờ trình thuế phải gồm đúng 64 ký tự thập lục phân',
    }),
});
export type TaxBriefConfirmInput = z.infer<typeof zTaxBriefConfirmInput>;

export interface OwnerTaxConfirmationSummary {
  id: string;
  confirmedBy: string;
  confirmedByName: string | null;
  confirmedAt: string;
  riskLevel: OwnerTaxBriefRiskLevel;
  ledgerFingerprint: string;
  briefSha256: string;
}

export interface OwnerTaxBriefPeriodResult extends OwnerTaxBriefSnapshot {
  briefSha256: string;
  confirmationStatus: OwnerTaxBriefConfirmationStatus;
  invalidatedReason: OwnerTaxBriefInvalidatedReason | null;
  latestConfirmation: OwnerTaxConfirmationSummary | null;
}

export interface OwnerTaxBriefConfirmResult {
  id: string;
  legalEntityId: string;
  period: string;
  ledgerFingerprint: string;
  briefSha256: string;
  riskLevel: OwnerTaxBriefRiskLevel;
  confirmedBy: string;
  confirmedAt: string;
  confirmationStatus: 'confirmed';
}

async function readLedgerTaxBalances(
  ctx: QueryContext,
  legalEntityId: string,
  upToDate: string,
): Promise<{
  net3331: string;
  net133: string;
  net3334: string;
  net3335: string;
  net33382: string;
}> {
  const p3331 = prefixConditionSql(sql.ref('l.account_code'), '3331');
  const p133 = prefixConditionSql(sql.ref('l.account_code'), '133');
  const p3334 = prefixConditionSql(sql.ref('l.account_code'), '3334');
  const p3335 = prefixConditionSql(sql.ref('l.account_code'), '3335');
  const p33382 = prefixConditionSql(sql.ref('l.account_code'), '33382');

  const { rows } = await sql<{
    net_3331: string;
    net_133: string;
    net_3334: string;
    net_3335: string;
    net_33382: string;
  }>`
    SELECT
      COALESCE(pg_catalog.sum(l.credit - l.debit) FILTER (WHERE ${p3331}), 0)::text AS net_3331,
      COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE ${p133}), 0)::text AS net_133,
      COALESCE(pg_catalog.sum(l.credit - l.debit) FILTER (WHERE ${p3334}), 0)::text AS net_3334,
      COALESCE(pg_catalog.sum(l.credit - l.debit) FILTER (WHERE ${p3335}), 0)::text AS net_3335,
      COALESCE(pg_catalog.sum(l.credit - l.debit) FILTER (WHERE ${p33382}), 0)::text AS net_33382
    FROM ludy_finance.journal_line l
    JOIN ludy_finance.journal_entry e
      ON e.org_id = l.org_id AND e.id = l.entry_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.legal_entity_id = ${legalEntityId}::uuid
      AND e.entry_date <= ${upToDate}::date
      AND (${p3331} OR ${p133} OR ${p3334} OR ${p3335} OR ${p33382})`.execute(ctx.trx);

  const row = rows[0];
  return {
    net3331: canonical(money(row?.net_3331 ?? '0')),
    net133: canonical(money(row?.net_133 ?? '0')),
    net3334: canonical(money(row?.net_3334 ?? '0')),
    net3335: canonical(money(row?.net_3335 ?? '0')),
    net33382: canonical(money(row?.net_33382 ?? '0')),
  };
}

async function readLedgerFingerprint(
  ctx: QueryContext,
  legalEntityId: string,
  period: string,
  upToDate: string,
): Promise<{ ledgerFingerprint: string; ledgerEntriesFingerprint: string }> {
  const { rows: entryRows } = await sql<{
    entry_count: string;
    max_entry_id: string | null;
    max_entry_created_at: string | null;
  }>`
    SELECT
      pg_catalog.count(*)::text AS entry_count,
      pg_catalog.max(e.id::text) AS max_entry_id,
      pg_catalog.max(e.created_at)::text AS max_entry_created_at
    FROM ludy_finance.journal_entry e
    WHERE e.org_id = ${ctx.orgId}::uuid
      AND e.legal_entity_id = ${legalEntityId}::uuid
      AND e.entry_date <= ${upToDate}::date`.execute(ctx.trx);

  const { rows: lineRows } = await sql<{
    line_count: string;
    sum_debit: string;
    sum_credit: string;
  }>`
    SELECT
      pg_catalog.count(*)::text AS line_count,
      COALESCE(pg_catalog.sum(l.debit), 0)::text AS sum_debit,
      COALESCE(pg_catalog.sum(l.credit), 0)::text AS sum_credit
    FROM ludy_finance.journal_line l
    JOIN ludy_finance.journal_entry e
      ON e.org_id = l.org_id AND e.id = l.entry_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.legal_entity_id = ${legalEntityId}::uuid
      AND e.entry_date <= ${upToDate}::date`.execute(ctx.trx);

  const relevantPeriods = [...relevantReceiptPeriodsForMonth(period)];
  const { rows: receiptRows } = await sql<{
    receipt_count: string;
    latest_receipt_id: string | null;
    latest_receipt_created_at: string | null;
  }>`
    SELECT
      pg_catalog.count(*)::text AS receipt_count,
      (
        SELECT r2.id::text
        FROM ludy_finance.tax_filing_receipt r2
        WHERE r2.org_id = ${ctx.orgId}::uuid
          AND r2.legal_entity_id = ${legalEntityId}::uuid
          AND r2.period = ANY(${relevantPeriods}::text[])
        ORDER BY r2.created_at DESC, r2.id DESC
        LIMIT 1
      ) AS latest_receipt_id,
      pg_catalog.max(r.created_at)::text AS latest_receipt_created_at
    FROM ludy_finance.tax_filing_receipt r
    WHERE r.org_id = ${ctx.orgId}::uuid
      AND r.legal_entity_id = ${legalEntityId}::uuid
      AND r.period = ANY(${relevantPeriods}::text[])`.execute(ctx.trx);

  const e = entryRows[0];
  const l = lineRows[0];
  const r = receiptRows[0];

  const entriesInput = {
    period,
    legalEntityId,
    entryCount: e?.entry_count ?? '0',
    maxEntryId: e?.max_entry_id ?? null,
    maxEntryCreatedAt: e?.max_entry_created_at ?? null,
    lineCount: l?.line_count ?? '0',
    sumDebit: l?.sum_debit ?? '0',
    sumCredit: l?.sum_credit ?? '0',
  };

  return {
    ledgerEntriesFingerprint: computeLedgerEntriesFingerprint(entriesInput),
    ledgerFingerprint: computeLedgerFingerprint({
      ...entriesInput,
      receiptCount: r?.receipt_count ?? '0',
      latestReceiptId: r?.latest_receipt_id ?? null,
      latestReceiptCreatedAt: r?.latest_receipt_created_at ?? null,
    }),
  };
}

async function computeOwnerTaxBriefSnapshot(
  ctx: QueryContext,
  period: string,
  legalEntityId: string,
): Promise<{ snapshot: OwnerTaxBriefSnapshot; briefSha256: string }> {
  const b = monthBounds(period);
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('kind')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirstOrThrow();
  const entityKind: 'company' | 'household' = entityRow.kind === 'household' ? 'household' : 'company';

  const ledgerBalances = await readLedgerTaxBalances(ctx, legalEntityId, b.last);
  const vatReport = await loadVatReport(ctx, period, legalEntityId);
  const audit = await financeTaxRiskAuditPeriod(ctx, { month: period, legalEntityId });
  const { ledgerFingerprint, ledgerEntriesFingerprint } = await readLedgerFingerprint(ctx, legalEntityId, period, b.last);

  const hasReturnActivity =
    vatReport.output.documents.length > 0 ||
    vatReport.input.documents.length > 0 ||
    money(vatReport.carryForward.amount).greaterThan(0);

  const vat: OwnerTaxBriefVatSummary = {
    taxableBase: computeVatTaxableBase(vatReport.output.totals.byRate, vatReport.output.available),
    outputVat: canonical(money(vatReport.output.totals.vat)),
    inputVat: canonical(money(vatReport.input.totals.vat)),
    carriedIn: canonical(money(vatReport.carryForward.amount)),
    deductible: canonical(money(vatReport.paymentChecks.suggested25)),
    ledger3331Balance: ledgerBalances.net3331,
    ledger133Balance: ledgerBalances.net133,
    payable: computeVatPayable({
      outputVat: vatReport.output.totals.vat,
      inputVat: vatReport.input.totals.vat,
      carriedIn: vatReport.carryForward.amount,
      deductible: vatReport.paymentChecks.suggested25,
      ledger3331Balance: ledgerBalances.net3331,
      ledger133Balance: ledgerBalances.net133,
      hasReturnActivity,
    }),
  };

  let cit: OwnerTaxBriefCitSummary;
  if (entityKind === 'household') {
    cit = {
      householdExempt: true,
      quarter: null,
      ratePercent: null,
      taxableBase: '0',
      estimatedQuarter: '0',
      ledger3334Balance: '0',
      payable: '0',
    };
  } else {
    const quarter = quarterOfMonth(period);
    const year = Number(period.slice(0, 4));
    let tt58PercentageMethod = false;
    if (year >= 2026) {
      const quarterStart = ledgerPeriod(quarter).from;
      const tt58Profile = await readTt58ProfileView(ctx, legalEntityId, { date: quarterStart, today: b.last });
      if (tt58Profile.eligible && tt58Profile.active?.enabled === true && tt58Profile.active.citMethod === 'percentage') {
        tt58PercentageMethod = true;
      }
    }
    let ratePercent: string | null = null;
    let citTaxableBase: string | null = null;
    let estimatedQuarter = '0';
    let citPayable = positivePayable(ledgerBalances.net3334);
    if (!tt58PercentageMethod && year >= CIT_RATE_FIRST_YEAR) {
      try {
        const estimate = await financeCitEstimate(ctx, { quarter, legalEntityId }, b.last);
        ratePercent = estimate.rate.percent;
        citTaxableBase = computeCitTaxableBase(estimate.profitYtd, estimate.profitQuarter);
        estimatedQuarter = canonical(money(estimate.estimateQuarter));
        citPayable = positivePayable(
          money(estimate.estimateQuarter).greaterThan(money(ledgerBalances.net3334))
            ? estimate.estimateQuarter
            : ledgerBalances.net3334,
        );
      } catch (err) {
        if (
          !(err instanceof DomainError) ||
          (err.code !== 'CIT_YEAR_UNSUPPORTED' &&
            err.code !== 'CIT_QUARTER_NOT_STARTED' &&
            err.code !== 'CIT_TT58_PERCENTAGE_METHOD')
        ) {
          throw err;
        }
        if (err.code === 'CIT_TT58_PERCENTAGE_METHOD') {
          tt58PercentageMethod = true;
        }
      }
    }
    cit = {
      householdExempt: false,
      ...(tt58PercentageMethod ? { tt58PercentageMethod: true as const } : {}),
      quarter,
      ratePercent,
      taxableBase: citTaxableBase,
      estimatedQuarter,
      ledger3334Balance: ledgerBalances.net3334,
      payable: citPayable,
    };
  }

  const pit: OwnerTaxBriefPitSummary = {
    ledger3335Balance: ledgerBalances.net3335,
    payable: positivePayable(ledgerBalances.net3335),
  };

  const fct: OwnerTaxBriefFctSummary = {
    ledger33382Balance: ledgerBalances.net33382,
    payable: positivePayable(ledgerBalances.net33382),
  };

  const totalTaxPayable = computeTotalTaxPayable({
    vatPayable: vat.payable,
    citPayable: cit.payable,
    pitPayable: pit.payable,
    fctPayable: fct.payable,
  });

  const risk: OwnerTaxBriefRiskSummary = {
    score: audit.score,
    riskBand: audit.riskBand,
    hardBlockers: audit.counts.hardBlockers,
    highCount: audit.counts.high,
    mediumCount: audit.counts.medium,
    lowCount: audit.counts.low,
    requiredRiskLevel: requiredConfirmationRiskLevel(audit.counts.hardBlockers),
  };

  const snapshot: OwnerTaxBriefSnapshot = {
    period,
    legalEntityId,
    entityKind,
    regime: audit.regime,
    vat,
    cit,
    pit,
    fct,
    totalTaxPayable,
    risk,
    ledgerFingerprint,
    ledgerEntriesFingerprint,
  };
  const briefSha256 = computeBriefSha256(snapshot);
  return { snapshot, briefSha256 };
}

export const taxBriefPeriod = defineQuery({
  name: 'finance.tax_brief.period',
  input: zTaxBriefPeriodInput,
  access: ALL,
  handler: async (ctx, input): Promise<OwnerTaxBriefPeriodResult> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const { snapshot, briefSha256 } = await computeOwnerTaxBriefSnapshot(ctx, input.period, legalEntityId);

    const latest = await ctx.trx
      .selectFrom('ludy_finance.owner_tax_confirmation')
      .select([
        'id',
        'confirmed_by',
        'confirmed_at',
        'risk_level',
        'ledger_fingerprint',
        'brief_sha256',
        sql<string | null>`brief_snapshot ->> 'ledgerEntriesFingerprint'`.as('ledger_entries_fingerprint'),
        sql<boolean>`((brief_snapshot -> 'vat') ? 'taxableBase' OR (brief_snapshot -> 'cit') ? 'taxableBase')`.as('has_taxable_base'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('period', '=', input.period)
      .orderBy('confirmed_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();

    let latestConfirmation: OwnerTaxConfirmationSummary | null = null;
    if (latest) {
      let confirmedByName: string | null = null;
      const { rows: profiles } = await sql<{ email: string; display_name: string | null }>`
        SELECT email, display_name FROM ludy_kernel.member_profiles(${[latest.confirmed_by]}::uuid[])`.execute(ctx.trx);
      if (profiles[0]) {
        confirmedByName = profiles[0].display_name ?? profiles[0].email;
      }
      latestConfirmation = {
        id: latest.id,
        confirmedBy: latest.confirmed_by,
        confirmedByName,
        confirmedAt: latest.confirmed_at.toISOString(),
        riskLevel: latest.risk_level,
        ledgerFingerprint: latest.ledger_fingerprint,
        briefSha256: latest.brief_sha256,
      };
    }

    const liveBriefSha256 = latest && !latest.has_taxable_base ? computeLegacyBriefSha256(snapshot) : briefSha256;
    const { confirmationStatus, invalidatedReason } = resolveConfirmationStatus(
      {
        ledgerFingerprint: snapshot.ledgerFingerprint,
        briefSha256: liveBriefSha256,
        ledgerEntriesFingerprint: snapshot.ledgerEntriesFingerprint ?? null,
      },
      latest
        ? {
            ledgerFingerprint: latest.ledger_fingerprint,
            briefSha256: latest.brief_sha256,
            ledgerEntriesFingerprint: latest.ledger_entries_fingerprint,
          }
        : null,
    );

    return {
      ...snapshot,
      briefSha256,
      confirmationStatus,
      invalidatedReason,
      latestConfirmation,
    };
  },
});

export const taxBriefConfirm = defineCommand({
  name: 'finance.tax_brief.confirm',
  input: zTaxBriefConfirmInput,
  // R2 when hardBlockers === 0; escalates inside the handler to R3 (fresh MFA) when hardBlockers > 0.
  risk: 'R2',
  sideEffect: 'internal',
  access: ['owner'],
  handler: async (ctx, input): Promise<OwnerTaxBriefConfirmResult> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu mới được xác nhận tờ trình thuế');
    }

    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);

    const lockKey = `finance.tax_brief.confirm:${ctx.orgId}:${legalEntityId}:${input.period}`;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${lockKey}, 0))`.execute(ctx.trx);

    const { snapshot, briefSha256 } = await computeOwnerTaxBriefSnapshot(ctx, input.period, legalEntityId);
    if (snapshot.ledgerFingerprint !== input.ledgerFingerprint || briefSha256 !== input.briefSha256) {
      throw new DomainError(
        'TAX_BRIEF_STALE',
        409,
        'Dữ liệu tờ trình thuế đã thay đổi sau khi tải; hãy tải lại tờ trình trước khi xác nhận',
        {
          expectedFingerprint: snapshot.ledgerFingerprint,
          providedFingerprint: input.ledgerFingerprint,
          expectedBriefSha256: briefSha256,
          providedBriefSha256: input.briefSha256,
        },
      );
    }

    const riskLevel = requiredConfirmationRiskLevel(snapshot.risk.hardBlockers);
    if (riskLevel === 'R3') {
      if (!hasFreshMfa(ctx.actor)) {
        throw new DomainError(
          'STEP_UP_REQUIRED',
          403,
          'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để xác nhận tờ trình thuế khi còn cảnh báo nghiêm trọng',
          {
            hardBlockers: snapshot.risk.hardBlockers,
            requiredRiskLevel: 'R3',
          },
        );
      }
      if (ctx.actor.confirmLive) {
        await ctx.actor.confirmLive();
      }
    }

    const inserted = await ctx.trx
      .insertInto('ludy_finance.owner_tax_confirmation')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        period: input.period,
        ledger_fingerprint: snapshot.ledgerFingerprint,
        brief_sha256: briefSha256,
        brief_snapshot: JSON.stringify(snapshot),
        confirmed_by: ctx.actor.userId,
        risk_level: riskLevel,
      })
      .returning(['id', 'confirmed_at'])
      .executeTakeFirstOrThrow();

    // Audit metadata only; matches owner_tax_confirmation_requires_audit deferred constraint trigger.
    ctx.audit({
      confirmationId: inserted.id,
      legal_entity_id: legalEntityId,
      period: input.period,
      ledger_fingerprint: snapshot.ledgerFingerprint,
      brief_sha256: briefSha256,
      risk_level: riskLevel,
      hard_blockers: snapshot.risk.hardBlockers,
      total_tax_payable: snapshot.totalTaxPayable,
    });

    return {
      id: inserted.id,
      legalEntityId,
      period: input.period,
      ledgerFingerprint: snapshot.ledgerFingerprint,
      briefSha256,
      riskLevel,
      confirmedBy: ctx.actor.userId,
      confirmedAt: inserted.confirmed_at.toISOString(),
      confirmationStatus: 'confirmed',
    };
  },
});

async function computeCfoFlashDraft(
  ctx: QueryContext,
  period: string,
  legalEntityId: string,
): Promise<CfoFlashReportDraft> {
  const b = monthBounds(period);
  const p511 = prefixConditionSql(sql.ref('l.account_code'), '511');
  const p512 = prefixConditionSql(sql.ref('l.account_code'), '512');
  const p521 = prefixConditionSql(sql.ref('l.account_code'), '521');
  const p515 = prefixConditionSql(sql.ref('l.account_code'), '515');
  const p711 = prefixConditionSql(sql.ref('l.account_code'), '711');
  const p6 = prefixConditionSql(sql.ref('l.account_code'), '6');
  const p811 = prefixConditionSql(sql.ref('l.account_code'), '811');
  const p111 = prefixConditionSql(sql.ref('l.account_code'), '111');
  const p112 = prefixConditionSql(sql.ref('l.account_code'), '112');
  const p131 = prefixConditionSql(sql.ref('l.account_code'), '131');
  const p331 = prefixConditionSql(sql.ref('l.account_code'), '331');

  const { rows: periodRows } = await sql<{
    entry_count: string;
    revenue: string;
    deductions: string;
    other_income: string;
    expenses: string;
  }>`
    SELECT
      pg_catalog.count(DISTINCT e.id)::text AS entry_count,
      COALESCE(pg_catalog.sum(l.credit - l.debit) FILTER (WHERE ${p511} OR ${p512}), 0)::text AS revenue,
      COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE ${p521}), 0)::text AS deductions,
      COALESCE(pg_catalog.sum(l.credit - l.debit) FILTER (WHERE ${p515} OR ${p711}), 0)::text AS other_income,
      COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE ${p6} OR ${p811}), 0)::text AS expenses
    FROM ludy_finance.journal_entry e
    LEFT JOIN ludy_finance.journal_line l
      ON l.org_id = e.org_id AND l.entry_id = e.id
    WHERE e.org_id = ${ctx.orgId}::uuid
      AND e.legal_entity_id = ${legalEntityId}::uuid
      AND e.entry_date >= ${b.from}::date
      AND e.entry_date <= ${b.last}::date
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.journal_voucher jv
        WHERE jv.org_id = e.org_id
          AND jv.id = e.source_id
          AND e.source_type = 'finance.journal_voucher'
          AND jv.closing_year IS NOT NULL
      )
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_finance.journal_entry orig
        JOIN ludy_finance.journal_voucher jv
          ON jv.org_id = orig.org_id
          AND jv.id = orig.source_id
          AND orig.source_type = 'finance.journal_voucher'
          AND jv.closing_year IS NOT NULL
        WHERE orig.org_id = e.org_id
          AND orig.id = e.reverses_entry_id
      )`.execute(ctx.trx);

  const { rows: balanceRows } = await sql<{
    entry_count: string;
    cash: string;
    receivables: string;
    payables: string;
  }>`
    SELECT
      pg_catalog.count(DISTINCT e.id)::text AS entry_count,
      COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE ${p111} OR ${p112}), 0)::text AS cash,
      COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE ${p131}), 0)::text AS receivables,
      COALESCE(pg_catalog.sum(l.credit - l.debit) FILTER (WHERE ${p331}), 0)::text AS payables
    FROM ludy_finance.journal_entry e
    LEFT JOIN ludy_finance.journal_line l
      ON l.org_id = e.org_id AND l.entry_id = e.id
    WHERE e.org_id = ${ctx.orgId}::uuid
      AND e.legal_entity_id = ${legalEntityId}::uuid
      AND e.entry_date <= ${b.last}::date`.execute(ctx.trx);

  const periodRow = periodRows[0];
  const balanceRow = balanceRows[0];
  const hasPeriodEntries = Number(periodRow?.entry_count ?? '0') > 0;
  const hasAnyEntries = Number(balanceRow?.entry_count ?? '0') > 0;

  const netRevenueDec = money(periodRow?.revenue ?? '0').minus(money(periodRow?.deductions ?? '0'));
  const revenue = hasPeriodEntries ? canonical(netRevenueDec) : null;
  const estimatedProfit = hasPeriodEntries
    ? canonical(
        netRevenueDec
          .plus(money(periodRow?.other_income ?? '0'))
          .minus(money(periodRow?.expenses ?? '0')),
      )
    : null;
  const cashBalance = hasAnyEntries ? canonical(money(balanceRow?.cash ?? '0')) : null;
  const receivables = hasAnyEntries ? canonical(money(balanceRow?.receivables ?? '0')) : null;
  const payables = hasAnyEntries ? canonical(money(balanceRow?.payables ?? '0')) : null;

  const { snapshot } = await computeOwnerTaxBriefSnapshot(ctx, period, legalEntityId);
  return buildCfoFlashReport({
    period,
    legalEntityId,
    revenue,
    estimatedProfit,
    cashBalance,
    receivables,
    payables,
    taxPayable: hasAnyEntries ? snapshot.totalTaxPayable : null,
    crossAuditRiskBand: hasAnyEntries ? snapshot.risk.riskBand : null,
    hardBlockers: hasAnyEntries ? snapshot.risk.hardBlockers : null,
  });
}

export const cfoFlashDraft = defineQuery({
  name: 'finance.cfo_flash.draft',
  input: zTaxBriefPeriodInput,
  access: ALL,
  handler: async (ctx, input): Promise<CfoFlashReportDraft> => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    return computeCfoFlashDraft(ctx, input.period, legalEntityId);
  },
});

export const cfoFlashQueueDraft = defineCommand({
  name: 'finance.cfo_flash.queue_draft',
  input: z.object({
    period: zMonth,
    legalEntityId: zId.optional(),
    payloadSha256: z
      .string()
      .transform((v) => v.trim().toLowerCase())
      .refine((v) => SHA256_HEX_RE.test(v), {
        message: 'Mã băm SHA-256 báo cáo CFO phải gồm đúng 64 ký tự thập lục phân',
      }),
  }),
  risk: 'R2',
  sideEffect: 'internal',
  access: ['owner', 'admin'] as const,
  handler: async (ctx, input): Promise<{ queued: true; status: 'draft'; autoSent: false; payloadSha256: string }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới đưa báo cáo CFO vào hàng chờ duyệt');
    }
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const live = await computeCfoFlashDraft(ctx, input.period, legalEntityId);
    if (live.payloadSha256 !== input.payloadSha256) {
      throw new DomainError('CFO_FLASH_STALE', 409, 'Số liệu đã thay đổi; hãy tải lại bản nháp CFO trước khi đưa vào hàng chờ duyệt');
    }
    // Metadata-only audit detail (zero PII, zero raw VND amounts, never auto-sent).
    ctx.audit({
      legal_entity_id: legalEntityId,
      period: input.period,
      payload_sha256: live.payloadSha256,
      missing_source_count: live.missingSources.length,
      status: 'draft',
      auto_sent: false,
    });
    return {
      queued: true,
      status: 'draft',
      autoSent: false,
      payloadSha256: live.payloadSha256,
    };
  },
});

export const ownerTaxBriefCommands = [taxBriefConfirm, cfoFlashQueueDraft] as const;
export const ownerTaxBriefQueries = [taxBriefPeriod, cfoFlashDraft] as const;
