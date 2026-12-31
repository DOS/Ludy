// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only command for Ludy Flows Wave 42-4 (#14047):
// finance.flow.overdue_payable_candidates reuses open-payables.ts, domain/cash-forecast.ts (allocatePayable),
// and domain/aging.ts (agingBucketOf, buildAging) to return strictly aggregate overdue TK 331 buckets per legal entity.
// Zero supplier names, zero bank account numbers, zero supplier_payment creation, zero auto-payout.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  CASH_FORECAST_DOCUMENTS_MAX,
  CASH_FORECAST_PARTIES_MAX,
  isInternationalRegime,
  zId,
} from '@ludy/kernel-contract';
import type { PayableOverdueBucketKey } from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, PAYABLE_ACCOUNT } from '@ludy/l10n-vn';
import { accountFor } from './domain/account-map.ts';
import { agingBucketOf, buildAging, type AgingInvoice } from './domain/aging.ts';
import { allocatePayable } from './domain/cash-forecast.ts';
import { canonical } from './domain/money.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { partylessPayables, payableParties, purchaseDocuments } from './open-payables.ts';
import { bookCurrency } from './payment-reminders.ts';
import { databaseToday } from './period-lock.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const DATE_ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const ENTITY_PAGE_SIZE = 50;
const MAX_ENTITY_SCAN = 1000;

// Emit oldest overdue buckets first so slot-limited orgs prioritize the most urgent 331 payables.
const PRIORITY_BUCKET_ORDER = [
  'overdue_over_90',
  'overdue_61_90',
  'overdue_31_60',
  'overdue_1_30',
] as const satisfies readonly PayableOverdueBucketKey[];

export interface FlowOverduePayableCandidate {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly bucket: PayableOverdueBucketKey | null;
  readonly currency: string;
  readonly bucketAmountDue: string;
  readonly bucketSupplierCount: number;
  readonly bucketDocumentCount: number;
  readonly maxDaysOverdue: number;
  readonly oldestDueDate: string | null;
  readonly totalOverdueAmount: string;
  readonly totalOverdueSupplierCount: number;
  readonly totalOverdueDocumentCount: number;
  readonly estimatedDueDates: boolean;
  readonly truncated: boolean;
  readonly runKey: string | null;
}

export function compactPayableOverdueRunKey(
  legalEntityId: string,
  bucket: PayableOverdueBucketKey,
  periodYm: string,
): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  return `${compactEntity}:${bucket}:${periodYm}`;
}

async function entityHasFinanceData(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
): Promise<boolean> {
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

const flowOverduePayableCandidatesInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  asOfDate: z.string().regex(DATE_ISO_RE).optional(),
  minOverdueDays: z.number().int().min(1).max(365).default(1),
  limit: z.number().int().min(1).max(50).default(25),
  includeNoData: z.boolean().default(false),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
  filterBucket: z.enum(PRIORITY_BUCKET_ORDER).nullable().optional(),
});

async function findFlowOverduePayableCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowOverduePayableCandidatesInput>,
): Promise<FlowOverduePayableCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện việc này');
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
      SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
    if (appRows[0]?.enabled !== true) {
      return [];
    }

    const today = await databaseToday(ctx.trx);
    const asOf = input.asOfDate !== undefined && input.asOfDate < today ? input.asOfDate : today;
    const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));
    const currency = await bookCurrency(ctx);

    const hasFilter = Boolean(input.filterBucket);
    const results: FlowOverduePayableCandidate[] = [];
    let entityScanTruncated = false;

    const processEntities = async (entityIds: readonly string[]): Promise<void> => {
      for (const entity of entityIds) {
        if (results.length >= input.limit) break;

        const hasData = await entityHasFinanceData(ctx, entity);
        if (!hasData) {
          if (input.includeNoData) {
            results.push({
              legalEntityId: entity,
              hasData: false,
              status: 'no_data',
              asOfDate: asOf,
              bucket: null,
              currency,
              bucketAmountDue: '0',
              bucketSupplierCount: 0,
              bucketDocumentCount: 0,
              maxDaysOverdue: 0,
              oldestDueDate: null,
              totalOverdueAmount: '0',
              totalOverdueSupplierCount: 0,
              totalOverdueDocumentCount: 0,
              estimatedDueDates: false,
              truncated: false,
              runKey: null,
            });
          }
          continue;
        }

        const { regime } = await effectiveBooksRegime(ctx, entity, asOf);
        const apPrefix = isInternationalRegime(regime) ? accountFor(regime, 'accounts_payable') : PAYABLE_ACCOUNT;
        let truncated = false;

        const found = await payableParties(ctx, entity, asOf, CASH_FORECAST_PARTIES_MAX + 1, apPrefix);
        if (found.length > CASH_FORECAST_PARTIES_MAX) truncated = true;

        // Mirror aging.ts / open-payables.ts: a debit with no party lowers the largest suppliers first;
        // a credit with no party is undated and never enters an overdue aging bucket.
        const partyless = new Decimal(await partylessPayables(ctx, entity, asOf, apPrefix));
        let unnamedPaid = partyless.isNegative() ? partyless.negated() : new Decimal(0);
        const suppliers = found
          .slice(0, CASH_FORECAST_PARTIES_MAX)
          .map((supplier) => {
            const bal = new Decimal(supplier.balance);
            const take = Decimal.min(unnamedPaid, bal);
            unnamedPaid = unnamedPaid.minus(take);
            return { partyId: supplier.partyId, balance: bal.minus(take).toFixed() };
          })
          .filter((supplier) => new Decimal(supplier.balance).greaterThan(0));

        if (suppliers.length === 0) continue;

        const probed = await purchaseDocuments(
          ctx,
          entity,
          asOf,
          suppliers.map((s) => s.partyId),
          CASH_FORECAST_DOCUMENTS_MAX + 1,
          apPrefix,
        );
        if (probed.length > CASH_FORECAST_DOCUMENTS_MAX) truncated = true;
        const documents = probed.slice(0, CASH_FORECAST_DOCUMENTS_MAX);
        const documentsByParty = new Map<string, typeof documents>();
        for (const doc of documents) {
          const list = documentsByParty.get(doc.partyId);
          if (list) list.push(doc);
          else documentsByParty.set(doc.partyId, [doc]);
        }

        const overdueInvoices: AgingInvoice[] = [];
        const bucketAgg = new Map<
          PayableOverdueBucketKey,
          {
            partyIds: Set<string>;
            docCount: number;
            maxDaysOverdue: number;
            oldestDueDate: string | null;
            estimatedDueDates: boolean;
          }
        >();
        for (const b of PRIORITY_BUCKET_ORDER) {
          bucketAgg.set(b, {
            partyIds: new Set<string>(),
            docCount: 0,
            maxDaysOverdue: 0,
            oldestDueDate: null,
            estimatedDueDates: false,
          });
        }

        for (const supplier of suppliers) {
          const pool = allocatePayable(
            documentsByParty.get(supplier.partyId) ?? [],
            supplier.balance,
            [],
            asOf,
          );
          for (const open of pool.open) {
            if (open.daysOverdue < input.minOverdueDays) continue;
            const amountDue = new Decimal(open.amountDue);
            if (!amountDue.greaterThan(0)) continue;
            const bucket = agingBucketOf(open.daysOverdue);
            if (bucket === 'not_due') continue;
            // Strictly pass partyName: null so supplier names are never queried or exposed.
            overdueInvoices.push({
              partyId: supplier.partyId,
              partyName: null,
              amountDue: canonical(amountDue),
              daysOverdue: open.daysOverdue,
            });
            const agg = bucketAgg.get(bucket);
            if (agg) {
              agg.partyIds.add(supplier.partyId);
              agg.docCount += 1;
              if (open.daysOverdue > agg.maxDaysOverdue) agg.maxDaysOverdue = open.daysOverdue;
              if (!agg.oldestDueDate || open.dueDate < agg.oldestDueDate) agg.oldestDueDate = open.dueDate;
              if (open.dueDateEstimated) agg.estimatedDueDates = true;
            }
          }
        }

        if (overdueInvoices.length === 0) continue;
        const aging = buildAging(overdueInvoices);
        const totalOverdueAmount = aging.overdue.total;
        const totalOverdueSupplierCount = aging.overdue.partyCount;
        const totalOverdueDocumentCount = overdueInvoices.length;

        for (const bucket of PRIORITY_BUCKET_ORDER) {
          if (results.length >= input.limit) break;
          if (hasFilter && input.filterBucket !== bucket) continue;
          const agg = bucketAgg.get(bucket);
          if (!agg || agg.docCount === 0) continue;
          const bucketAmountDue = aging.buckets[bucket];
          if (!new Decimal(bucketAmountDue).greaterThan(0)) continue;
          const runKey = compactPayableOverdueRunKey(entity, bucket, asOf.slice(0, 7));
          // Apply excludeRunKeys strictly BEFORE checking/filling input.limit so already-dispatched
          // buckets never starve freshly overdue buckets on the same or subsequent entities.
          if (!hasFilter && excludedRunKeys.has(runKey)) continue;

          results.push({
            legalEntityId: entity,
            hasData: true,
            status: 'active',
            asOfDate: asOf,
            bucket,
            currency,
            bucketAmountDue,
            bucketSupplierCount: agg.partyIds.size,
            bucketDocumentCount: agg.docCount,
            maxDaysOverdue: agg.maxDaysOverdue,
            oldestDueDate: agg.oldestDueDate,
            totalOverdueAmount,
            totalOverdueSupplierCount,
            totalOverdueDocumentCount,
            estimatedDueDates: agg.estimatedDueDates,
            truncated,
            runKey,
          });
        }
      }
    };

    if (input.legalEntityId) {
      const resolvedId = await resolveLegalEntity(ctx, input.legalEntityId);
      await processEntities([resolvedId]);
      return results;
    }

    if (input.legalEntityIds && input.legalEntityIds.length === 0) {
      return [];
    }

    // Keyset-paginate legal entities on (is_default DESC, id ASC) so orgs with >50 entities
    // never silently skip entities past index 50.
    let cursor: { is_default: boolean; id: string } | null = null;
    let scanned = 0;
    while (results.length < input.limit && scanned < MAX_ENTITY_SCAN) {
      let q = ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id', 'is_default'])
        .where('org_id', '=', ctx.orgId);
      if (input.legalEntityIds) {
        q = q.where('id', 'in', [...input.legalEntityIds]);
      }
      if (cursor !== null) {
        const c = cursor;
        q = q.where((eb) =>
          c.is_default
            ? eb.or([
                eb.and([eb('is_default', '=', true), eb('id', '>', c.id)]),
                eb('is_default', '=', false),
              ])
            : eb.and([eb('is_default', '=', false), eb('id', '>', c.id)]),
        );
      }
      const pageLimit = Math.min(ENTITY_PAGE_SIZE, MAX_ENTITY_SCAN - scanned);
      const rawPage = await q
        .orderBy('is_default', 'desc')
        .orderBy('id', 'asc')
        .limit(pageLimit + 1)
        .execute();
      const hasMore = rawPage.length > pageLimit;
      const page = hasMore ? rawPage.slice(0, pageLimit) : rawPage;
      if (page.length === 0) break;
      scanned += page.length;
      await processEntities(page.map((row) => row.id));
      if (!hasMore) break;
      if (scanned >= MAX_ENTITY_SCAN && results.length < input.limit) {
        entityScanTruncated = true;
        break;
      }
      const last = page[page.length - 1]!;
      cursor = { is_default: last.is_default, id: last.id };
    }

    if (entityScanTruncated) {
      for (let i = 0; i < results.length; i += 1) {
        results[i] = { ...results[i]!, truncated: true };
      }
    }

    return results;
}

export const financeFlowOverduePayableCandidatesCommand = defineCommand({
  name: 'finance.flow.overdue_payable_candidates',
  input: flowOverduePayableCandidatesInput,
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: findFlowOverduePayableCandidates,
});

// Read-only system query counterpart to finance.flow.overdue_payable_candidates so scheduled sweeps
// and dispatch hydration never write nested R0 audit_event rows (#14101).
export const financeFlowOverduePayableCandidatesQuery = defineQuery({
  name: 'finance.flow.overdue_payable_candidates_eval',
  input: flowOverduePayableCandidatesInput,
  access: 'system',
  handler: findFlowOverduePayableCandidates,
});

export const payableOverdueFlowCommands = [financeFlowOverduePayableCandidatesCommand];
export const payableOverdueFlowQueries = [financeFlowOverduePayableCandidatesQuery];
