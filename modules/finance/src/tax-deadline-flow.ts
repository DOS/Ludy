// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only command for Ludy Flows Wave 41-1 (#14016):
// finance.flow.tax_deadline_candidates reuses buildTaxCalendarHub and buildTaxCalendarBriefFacts
// (modules/finance/src/domain/tax-calendar-hub.ts) to return strictly PII-free upcoming/overdue
// tax deadline candidates (VAT, PIT, CIT, FCT) per legal entity.
// Zero amounts, zero tax codes, zero party names, zero receipt numbers, zero GDT credentials
// (ADR-0036 O3), tax_filing_receipt remains upload-only (#8257), zero auto-filing.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  TAX_OBLIGATIONS,
  taxDues,
  zId,
  type PitFilingPeriod,
  type TaxCalendarObligation,
  type TaxCalendarReadiness,
  type TaxObligation,
  type TaxProfileSettings,
  type VatFilingPeriod,
} from '@ludy/kernel-contract';
import {
  TAX_DEADLINE_MAX_OVERDUE_DAYS,
  taxDeadlineBucket,
  type TaxDeadlineBucketKey,
} from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import {
  buildTaxCalendarBriefFacts,
  buildTaxCalendarHub,
  obligationKey,
  taxCalendarBounds,
  type FctAssessmentCalendarInput,
} from './domain/tax-calendar-hub.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';
import {
  loadActiveFctAssessments,
  loadLatestTaxReceipts,
  loadOpenVatReadinessSupplements,
} from './tax-calendar-hub.ts';

const DATE_ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

const COMPACT_OBLIGATION_CODE: Readonly<Record<TaxCalendarObligation, string>> = {
  vat_return: 'vat',
  pit_withholding: 'pit',
  cit_provisional: 'citp',
  cit_finalization: 'citf',
  pit_finalization: 'pitf',
  financial_statements: 'fs',
  license_fee: 'lic',
  fct_withholding: 'fct',
};

const vietnamDay = (at: Date | string): string =>
  new Date(new Date(at).getTime() + 7 * 3_600_000).toISOString().slice(0, 10);

export interface FlowTaxDeadlineCandidate {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly obligation: TaxCalendarObligation | null;
  readonly period: string | null;
  readonly dueDate: string | null;
  readonly daysLeft: number | null;
  readonly bucket: TaxDeadlineBucketKey | null;
  readonly overdue: boolean;
  readonly readiness: TaxCalendarReadiness | 'no_data';
  readonly blockerCount: number;
  readonly attentionCount: number;
  readonly overdueCount: number;
  readonly dueSoon7dCount: number;
  readonly blockedCount: number;
  readonly fctOpenCount: number;
  readonly runKey: string | null;
}

export function compactTaxDeadlineRunKey(
  legalEntityId: string,
  obligation: TaxCalendarObligation,
  period: string,
  dueDate: string,
  bucket: TaxDeadlineBucketKey,
): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  const shortObligation = COMPACT_OBLIGATION_CODE[obligation];
  const compactDue = dueDate.replace(/-/g, '');
  return `${compactEntity}:${shortObligation}:${period}:${compactDue}:${bucket}`.toLowerCase();
}

async function entityHasFinanceData(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
  fctAssessments: readonly FctAssessmentCalendarInput[],
): Promise<boolean> {
  if (fctAssessments.length > 0) return true;
  const { rows } = await sql<{ has_data: boolean }>`
    SELECT (
      EXISTS (
        SELECT 1 FROM ludy_finance.journal_entry e
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND e.legal_entity_id = ${legalEntityId}::uuid
      )
      OR EXISTS (
        SELECT 1 FROM ludy_finance.bank_line bl
        WHERE bl.org_id = ${ctx.orgId}::uuid
          AND bl.legal_entity_id = ${legalEntityId}::uuid
          AND NOT EXISTS (
            SELECT 1 FROM ludy_finance.bank_feed_account bfa
            WHERE bfa.org_id = bl.org_id
              AND bfa.legal_entity_id = bl.legal_entity_id
              AND bl.id = ANY (bfa.removed_line_ids)
          )
      )
      OR EXISTS (
        SELECT 1 FROM ludy_finance.purchase_document d
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.legal_entity_id = ${legalEntityId}::uuid
      )
      OR EXISTS (
        SELECT 1 FROM ludy_finance.stock_move m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.legal_entity_id = ${legalEntityId}::uuid
      )
      OR EXISTS (
        SELECT 1 FROM ludy_finance.portal_invoice_list pl
        WHERE pl.org_id = ${ctx.orgId}::uuid
          AND pl.legal_entity_id = ${legalEntityId}::uuid
          AND pl.status = 'done'
          AND pl.removed_at IS NULL
      )
    ) AS has_data`.execute(ctx.trx);
  return rows[0]?.has_data === true;
}

const flowTaxDeadlineCandidatesInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  asOfDate: z.string().regex(DATE_ISO_RE).optional(),
  horizonDays: z.number().int().min(1).max(14).default(14),
  limit: z.number().int().min(1).max(50).default(25),
  includeNoData: z.boolean().default(false),
  includeReadiness: z.boolean().default(true),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
  filterObligation: z.string().max(40).nullable().optional(),
  filterPeriod: z.string().max(32).nullable().optional(),
  filterDueDate: z.string().regex(DATE_ISO_RE).nullable().optional(),
});

async function findFlowTaxDeadlineCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowTaxDeadlineCandidatesInput>,
): Promise<FlowTaxDeadlineCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện việc này');
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
      SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
    if (appRows[0]?.enabled !== true) {
      return [];
    }

    const today = input.asOfDate ?? (await databaseToday(ctx.trx));
    const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));

    const [tenantRow, profileRow] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['vat_filing_period'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_kernel.tax_profile')
        .select(['obligations', 'pit_filing_period', 'fiscal_year_end_month', 'created_at'])
        .where('org_id', '=', ctx.orgId)
        .orderBy('created_at')
        .orderBy('id')
        .limit(1)
        .executeTakeFirst(),
    ]);

    const vatFilingPeriod = (tenantRow?.vat_filing_period as VatFilingPeriod | null | undefined) ?? null;
    const pitFilingPeriod = (profileRow?.pit_filing_period as PitFilingPeriod | null | undefined) ?? null;
    const fiscalYearEndMonth = profileRow?.fiscal_year_end_month ?? 12;
    const profileObligations = (profileRow?.obligations ?? []).filter(
      (o): o is TaxObligation => (TAX_OBLIGATIONS as readonly string[]).includes(o) && o !== 'vat_return',
    );
    const profileSince = profileRow ? vietnamDay(profileRow.created_at) : null;
    const profileSettings: TaxProfileSettings & { since: string | null } = {
      obligations: profileObligations,
      vatFilingPeriod,
      pitFilingPeriod,
      fiscalYearEndMonth,
      since: profileSince,
    };

    const entitiesToCheck: Array<{
      id: string;
      kind: string;
      is_default: boolean;
      created_at: Date | string;
    }> = [];

    if (input.legalEntityId) {
      const entityId = await resolveLegalEntity(ctx, input.legalEntityId);
      const row = await ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id', 'kind', 'is_default', 'created_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', entityId)
        .executeTakeFirst();
      if (row) entitiesToCheck.push(row);
    } else if (input.legalEntityIds) {
      if (input.legalEntityIds.length === 0) return [];
      const rows = await ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id', 'kind', 'is_default', 'created_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', [...input.legalEntityIds])
        .orderBy('is_default', 'desc')
        .orderBy('id', 'asc')
        .limit(50)
        .execute();
      entitiesToCheck.push(...rows);
    } else {
      const rows = await ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id', 'kind', 'is_default', 'created_at'])
        .where('org_id', '=', ctx.orgId)
        .orderBy('is_default', 'desc')
        .orderBy('id', 'asc')
        .limit(50)
        .execute();
      entitiesToCheck.push(...rows);
    }

    const bounds = taxCalendarBounds(today, '90d', undefined, profileSince);
    const hasFilter = Boolean(input.filterObligation || input.filterPeriod || input.filterDueDate);
    const results: FlowTaxDeadlineCandidate[] = [];

    for (const ent of entitiesToCheck) {
      if (results.length >= input.limit) break;

      const entityCreatedVnDate = vietnamDay(ent.created_at);
      const [receiptsData, fctData] = await Promise.all([
        loadLatestTaxReceipts(ctx, ent.id),
        loadActiveFctAssessments(ctx, ent.id),
      ]);

      const hasData = await entityHasFinanceData(ctx, ent.id, fctData.assessments);
      if (!hasData) {
        if (input.includeNoData) {
          results.push({
            legalEntityId: ent.id,
            hasData: false,
            status: 'no_data',
            obligation: null,
            period: null,
            dueDate: null,
            daysLeft: null,
            bucket: null,
            overdue: false,
            readiness: 'no_data',
            blockerCount: 0,
            attentionCount: 0,
            overdueCount: 0,
            dueSoon7dCount: 0,
            blockedCount: 0,
            fctOpenCount: 0,
            runKey: null,
          });
        }
        continue;
      }

      const statutoryDues = (
        bounds.recurringFrom <= bounds.to ? taxDues(profileSettings, bounds.recurringFrom, bounds.to) : []
      ).filter((d) => ent.is_default || d.periodEnd >= entityCreatedVnDate);
      const distinctPeriods = [...new Set(statutoryDues.map((d) => d.period))];
      const doneRows =
        distinctPeriods.length > 0
          ? await ctx.trx
              .selectFrom('ludy_kernel.tax_obligation_done')
              .select(['obligation', 'period'])
              .where('org_id', '=', ctx.orgId)
              .where('legal_entity_id', '=', ent.id)
              .where('period', 'in', distinctPeriods)
              .execute()
          : [];
      const doneKeys = new Set<string>();
      for (const row of doneRows) {
        doneKeys.add(obligationKey(row.obligation as TaxCalendarObligation, row.period));
      }

      const vatSupplements = input.includeReadiness
        ? await loadOpenVatReadinessSupplements(ctx, {
            legalEntityId: ent.id,
            entityKind: ent.kind,
            today,
            statutoryDues,
            doneKeys,
            receiptsByKey: receiptsData.byKey,
            includeAmount: false,
            priorityPeriod:
              input.filterObligation === 'vat_return' && input.filterPeriod
                ? input.filterPeriod
                : null,
          })
        : null;

      const hub = buildTaxCalendarHub({
        legalEntityId: ent.id,
        entityKind: ent.kind,
        entityIsDefault: ent.is_default,
        entityCreatedVnDate,
        today,
        horizon: '90d',
        fctCadence: 'per_occurrence',
        profile: profileSettings,
        doneKeys,
        receiptsByKey: receiptsData.byKey,
        canMarkObligation: () => false,
        fctAssessments: fctData.assessments,
        ...(vatSupplements ? { supplements: vatSupplements.supplements } : {}),
        truncated: receiptsData.truncated || fctData.truncated || (vatSupplements?.truncated ?? false),
      });
      const briefFacts = buildTaxCalendarBriefFacts(hub, 'vi');

      for (const item of hub.items) {
        if (results.length >= input.limit) break;
        if (item.filingStatus !== 'not_filed') continue;
        if (hasFilter) {
          if (input.filterObligation && item.obligation !== input.filterObligation) continue;
          if (input.filterPeriod && item.period !== input.filterPeriod) continue;
          if (input.filterDueDate && item.dueDate !== input.filterDueDate) continue;
        }
        if (item.daysLeft > input.horizonDays) continue;
        // Bound scheduled overdue emissions strictly inside automation_flow_run's 90-day retention window.
        if (!hasFilter && item.daysLeft < -TAX_DEADLINE_MAX_OVERDUE_DAYS) continue;
        const bucket = taxDeadlineBucket(item.daysLeft);
        if (!bucket) continue;

        const runKey = compactTaxDeadlineRunKey(
          ent.id,
          item.obligation,
          item.period,
          item.dueDate,
          bucket,
        );
        if (!hasFilter && excludedRunKeys.has(runKey)) continue;

        results.push({
          legalEntityId: ent.id,
          hasData: true,
          status: 'active',
          obligation: item.obligation,
          period: item.period,
          dueDate: item.dueDate,
          daysLeft: item.daysLeft,
          bucket,
          overdue: item.overdue,
          readiness: item.readiness,
          blockerCount: item.blockerCount,
          attentionCount: item.attentionCount,
          overdueCount: briefFacts.counts.overdueCount,
          dueSoon7dCount: briefFacts.counts.dueSoon7dCount,
          blockedCount: briefFacts.counts.blockedCount,
          fctOpenCount: briefFacts.counts.fctOpenCount,
          runKey,
        });
      }
    }

    return results;
}

export const financeFlowTaxDeadlineCandidatesCommand = defineCommand({
  name: 'finance.flow.tax_deadline_candidates',
  input: flowTaxDeadlineCandidatesInput,
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: findFlowTaxDeadlineCandidates,
});

// Read-only system query counterpart to finance.flow.tax_deadline_candidates so scheduled sweeps
// and dispatch hydration never write nested R0 audit_event rows (#14101).
export const financeFlowTaxDeadlineCandidatesQuery = defineQuery({
  name: 'finance.flow.tax_deadline_candidates_eval',
  input: flowTaxDeadlineCandidatesInput,
  access: 'system',
  handler: findFlowTaxDeadlineCandidates,
});

export const taxDeadlineFlowCommands = [financeFlowTaxDeadlineCandidatesCommand];
export const taxDeadlineFlowQueries = [financeFlowTaxDeadlineCandidatesQuery];
