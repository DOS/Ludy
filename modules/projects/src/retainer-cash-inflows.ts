// SPDX-License-Identifier: AGPL-3.0-only
// Wave 35D Slice 2 (#10863): Read-only Milestone & Retainer Cash Inflow Bridge contract query.
// Exposes upcoming unbilled milestones and projected future retainer cycles in [asOf, asOf + horizonDays]
// under strict caller RLS, manager-only financial visibility, strict AR 131 double-count exclusion,
// pure decimal.js arithmetic, and PII-free summaryOnly mode for Finance Cash Forecast consumption.
import { sql } from 'kysely';
import {
  PROJECT_CASH_INFLOW_ITEMS_MAX,
  zProjectCashForecastUpcomingInflowsInput,
  type ProjectBudgetCurrency,
  type ProjectCashForecastCurrencyBuckets,
  type ProjectCashForecastExcludedCurrencyTotal,
  type ProjectCashForecastHorizonDays,
  type ProjectCashForecastInflowItem,
  type ProjectCashForecastUpcomingInflowsResult,
  type ProjectRetainerCadence,
} from '@ludy/kernel-contract';
import {
  Decimal,
  addProjectCalendarDaysIso,
  aggregateProjectCashInflowBuckets,
  canonicalProjectCashAmount,
  classifyMilestoneCashInflowConfidence,
  isMilestoneExcludedAsAlreadyInvoiced,
  money,
  projectUpcomingRetainerCycles,
  type ExistingRetainerCycleRef,
  type ProjectCashInflowConfidence,
  type ProjectCashInflowSourceKind,
} from '@ludy/l10n-vn';
import { defineQuery } from '@ludy/kernel-runtime';
import { queryVnToday } from './retainer.ts';
import { READERS, canManageProject, userOf } from './shared.ts';

const PROJECTS_CAP = 500;
const MILESTONES_CAP = 2000;
const ZERO = new Decimal(0);
const CURRENCY_ORDER: Record<string, number> = { VND: 0, USD: 1, EUR: 2 };

interface InflowProjectRow {
  id: string;
  name: string;
  owner_user_id: string | null;
  status: string;
  billing_mode: string | null;
  retainer_cadence: string | null;
  retainer_fee_amount: string | null;
  retainer_fee_currency: string;
  retainer_renewal_on: string | null;
  client_name: string | null;
}

interface InflowMilestoneRow {
  id: string;
  project_id: string;
  name: string;
  status: string;
  target_on: string | null;
  billing_due_on: string | null;
  billable_amount: string | null;
  billing_currency: string;
  billing_status: string;
  finance_draft_id: string | null;
  billed_amount: string | null;
  retainer_period_key: string | null;
  retainer_period_start_on: string | null;
  retainer_period_end_on: string | null;
  has_pending_invoice_proposal: boolean;
}

interface InternalInflowCandidate {
  kind: 'milestone' | 'projected';
  sortId: string;
  expectedDate: string;
  amount: string;
  currency: ProjectBudgetCurrency;
  confidence: ProjectCashInflowConfidence;
  sourceKind: ProjectCashInflowSourceKind;
  periodKey: string | null;
  projectId: string;
  milestoneId: string | null;
  projectName: string;
  milestoneName: string | null;
  clientName: string | null;
}

function asProjectCurrency(raw: string | null | undefined): ProjectBudgetCurrency {
  if (raw === 'USD' || raw === 'EUR') return raw;
  return 'VND';
}

function asRetainerCadence(raw: string | null | undefined): ProjectRetainerCadence {
  return raw === 'quarterly' ? 'quarterly' : 'monthly';
}

// Not sensitive: true so modules/finance can invoke this read-only contract via ctx.query(...).
export const projectsCashForecastUpcomingInflows = defineQuery({
  name: 'projects.cash_forecast.upcoming_inflows',
  access: READERS,
  input: zProjectCashForecastUpcomingInflowsInput,
  handler: async (ctx, input): Promise<ProjectCashForecastUpcomingInflowsResult> => {
    const asOf = input.asOf ?? (await queryVnToday(ctx.trx));
    const horizonDays: ProjectCashForecastHorizonDays = input.horizonDays ?? 90;
    const horizonEnd = addProjectCalendarDaysIso(asOf, horizonDays);
    const currencyFilter: ProjectBudgetCurrency | null = input.currency ?? null;
    const summaryOnly = input.summaryOnly === true;
    const limit = input.limit ?? PROJECT_CASH_INFLOW_ITEMS_MAX;
    const callerUserId = userOf(ctx.actor);

    // 1. Bounded caller-RLS load of active and on-hold non-template projects.
    // When summaryOnly is true, omit party join so zero client PII is even queried.
    const { rows: rawProjects } = summaryOnly
      ? await sql<InflowProjectRow>`
          SELECT
            p.id,
            p.name,
            p.owner_user_id,
            p.status,
            p.billing_mode,
            p.retainer_cadence,
            p.retainer_fee_amount::text AS retainer_fee_amount,
            p.retainer_fee_currency,
            p.retainer_renewal_on::text AS retainer_renewal_on,
            NULL::text AS client_name
          FROM ludy_projects.project p
          WHERE p.org_id = ${ctx.orgId}::uuid
            AND NOT p.is_template
            AND p.status IN ('active', 'on_hold')
          ORDER BY p.name ASC, p.id ASC
          LIMIT ${PROJECTS_CAP + 1}`.execute(ctx.trx)
      : await sql<InflowProjectRow>`
          SELECT
            p.id,
            p.name,
            p.owner_user_id,
            p.status,
            p.billing_mode,
            p.retainer_cadence,
            p.retainer_fee_amount::text AS retainer_fee_amount,
            p.retainer_fee_currency,
            p.retainer_renewal_on::text AS retainer_renewal_on,
            party.name AS client_name
          FROM ludy_projects.project p
          LEFT JOIN ludy_kernel.party party
            ON party.org_id = p.org_id
           AND party.id = p.client_party_id
           AND party.erased_at IS NULL
          WHERE p.org_id = ${ctx.orgId}::uuid
            AND NOT p.is_template
            AND p.status IN ('active', 'on_hold')
          ORDER BY p.name ASC, p.id ASC
          LIMIT ${PROJECTS_CAP + 1}`.execute(ctx.trx);

    let truncated = rawProjects.length > PROJECTS_CAP;
    const visibleProjects = rawProjects.slice(0, PROJECTS_CAP);

    // Strict manager-only financial visibility: non-manager projects are excluded completely.
    const manageableProjects = visibleProjects.filter((p) =>
      canManageProject(ctx.role, callerUserId, p.owner_user_id),
    );

    if (manageableProjects.length === 0) {
      return {
        asOf,
        horizonDays,
        currency: currencyFilter,
        canManageAny: false,
        buckets: [],
        items: [],
        excludedAlreadyInvoicedCount: 0,
        excludedAlreadyInvoicedAmount: '0',
        excludedAlreadyInvoicedByCurrency: [],
        otherCurrenciesCount: 0,
        truncated: false,
      };
    }

    const projectById = new Map<string, InflowProjectRow>();
    const manageableProjectIds: string[] = [];
    for (const p of manageableProjects) {
      projectById.set(p.id, p);
      manageableProjectIds.push(p.id);
    }

    // 2. Bounded single query for milestones in the forecast horizon plus retainer cycles for dedup.
    const dedupMinEnd = addProjectCalendarDaysIso(asOf, -95);
    const { rows: rawMilestones } = await sql<InflowMilestoneRow>`
      SELECT
        m.id,
        m.project_id,
        m.name,
        m.status,
        m.target_on::text AS target_on,
        m.billing_due_on::text AS billing_due_on,
        m.billable_amount::text AS billable_amount,
        m.billing_currency,
        m.billing_status,
        m.finance_draft_id,
        m.billed_amount::text AS billed_amount,
        m.retainer_period_key,
        m.retainer_period_start_on::text AS retainer_period_start_on,
        m.retainer_period_end_on::text AS retainer_period_end_on,
        EXISTS (
          SELECT 1
          FROM ludy_projects.project_automation_proposal prop
          WHERE prop.org_id = m.org_id
            AND prop.project_id = m.project_id
            AND prop.milestone_id = m.id
            AND prop.action_type = 'create_milestone_invoice_draft'
            AND prop.status = 'pending'
            AND (prop.expires_at IS NULL OR prop.expires_at > pg_catalog.now())
        ) AS has_pending_invoice_proposal
      FROM ludy_projects.project_milestone m
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.project_id = ANY(${manageableProjectIds}::uuid[])
        AND (
          (
            m.status <> 'archived'
            AND m.billable_amount IS NOT NULL
            AND m.billable_amount > 0
            AND COALESCE(m.billing_due_on, m.target_on, m.retainer_period_end_on) >= ${asOf}::date
            AND COALESCE(m.billing_due_on, m.target_on, m.retainer_period_end_on) <= ${horizonEnd}::date
          )
          OR (
            (m.retainer_period_key IS NOT NULL OR (m.retainer_period_start_on IS NOT NULL AND m.retainer_period_end_on IS NOT NULL))
            AND (m.retainer_period_end_on IS NULL OR m.retainer_period_end_on >= ${dedupMinEnd}::date)
          )
        )
      ORDER BY COALESCE(m.billing_due_on, m.target_on, m.retainer_period_end_on) ASC NULLS LAST, m.id ASC
      LIMIT ${MILESTONES_CAP + 1}`.execute(ctx.trx);

    if (rawMilestones.length > MILESTONES_CAP) {
      truncated = true;
    }
    const milestones = rawMilestones.slice(0, MILESTONES_CAP);

    const existingRetainerCyclesByProject = new Map<string, ExistingRetainerCycleRef[]>();
    const excludedByCurrency = new Map<ProjectBudgetCurrency, { count: number; amount: InstanceType<typeof Decimal> }>();
    let excludedAlreadyInvoicedCount = 0;
    let otherCurrenciesCount = 0;
    const candidates: InternalInflowCandidate[] = [];

    for (const m of milestones) {
      const project = projectById.get(m.project_id);
      if (!project) continue;

      const alreadyInvoiced = isMilestoneExcludedAsAlreadyInvoiced({
        billingStatus: m.billing_status,
        financeDraftId: m.finance_draft_id,
        billedAmount: m.billed_amount,
      });

      // Collect existing materialized retainer cycles (active OR already invoiced) for strict dedup.
      if (
        (m.status !== 'archived' || alreadyInvoiced) &&
        (m.retainer_period_key !== null || (m.retainer_period_start_on !== null && m.retainer_period_end_on !== null))
      ) {
        let refs = existingRetainerCyclesByProject.get(m.project_id);
        if (!refs) {
          refs = [];
          existingRetainerCyclesByProject.set(m.project_id, refs);
        }
        refs.push({
          periodKey: m.retainer_period_key,
          startOn: m.retainer_period_start_on,
          endOn: m.retainer_period_end_on,
        });
      }

      if (m.status === 'archived') continue;
      if (m.billable_amount === null || m.billable_amount.trim() === '') continue;

      let billableDec: InstanceType<typeof Decimal>;
      try {
        billableDec = money(m.billable_amount);
      } catch {
        continue;
      }
      if (!billableDec.isFinite() || billableDec.lessThanOrEqualTo(ZERO)) continue;

      const expectedDate = m.billing_due_on ?? m.target_on ?? m.retainer_period_end_on;
      if (expectedDate === null || expectedDate < asOf || expectedDate > horizonEnd) continue;

      const itemCurrency = asProjectCurrency(m.billing_currency);

      if (alreadyInvoiced) {
        if (currencyFilter === null || itemCurrency === currencyFilter) {
          excludedAlreadyInvoicedCount += 1;
          const prev = excludedByCurrency.get(itemCurrency) ?? { count: 0, amount: ZERO };
          excludedByCurrency.set(itemCurrency, {
            count: prev.count + 1,
            amount: prev.amount.plus(billableDec),
          });
        }
        continue;
      }

      if (currencyFilter !== null && itemCurrency !== currencyFilter) {
        otherCurrenciesCount += 1;
        continue;
      }

      const { confidence, sourceKind } = classifyMilestoneCashInflowConfidence(m.billing_status, {
        hasPendingInvoiceProposal: m.has_pending_invoice_proposal,
      });

      candidates.push({
        kind: 'milestone',
        sortId: m.id,
        expectedDate,
        amount: canonicalProjectCashAmount(billableDec),
        currency: itemCurrency,
        confidence,
        sourceKind,
        periodKey: m.retainer_period_key,
        projectId: project.id,
        milestoneId: m.id,
        projectName: project.name,
        milestoneName: m.name,
        clientName: project.client_name,
      });
    }

    // 3. Project future unmaterialized retainer cycles for ACTIVE retainer projects only.
    for (const p of manageableProjects) {
      if (p.status !== 'active' || p.billing_mode !== 'retainer') continue;
      if (p.retainer_fee_amount === null || p.retainer_fee_amount.trim() === '') continue;

      const feeCurrency = asProjectCurrency(p.retainer_fee_currency);
      const projectedCycles = projectUpcomingRetainerCycles({
        asOf,
        horizonDays,
        cadence: asRetainerCadence(p.retainer_cadence),
        feeAmount: p.retainer_fee_amount,
        renewalOn: p.retainer_renewal_on,
        existingCycles: existingRetainerCyclesByProject.get(p.id),
      });

      for (const cycle of projectedCycles) {
        if (currencyFilter !== null && feeCurrency !== currencyFilter) {
          otherCurrenciesCount += 1;
          continue;
        }
        candidates.push({
          kind: 'projected',
          sortId: `projected:${p.id}:${cycle.periodKey}`,
          expectedDate: cycle.expectedDate,
          amount: cycle.amount,
          currency: feeCurrency,
          confidence: 'projected',
          sourceKind: 'projected_retainer',
          periodKey: cycle.periodKey,
          projectId: p.id,
          milestoneId: null,
          projectName: p.name,
          milestoneName: null,
          clientName: p.client_name,
        });
      }
    }

    candidates.sort((a, b) => {
      if (a.expectedDate !== b.expectedDate) return a.expectedDate.localeCompare(b.expectedDate);
      return a.sortId.localeCompare(b.sortId);
    });

    const buckets: ProjectCashForecastCurrencyBuckets[] = aggregateProjectCashInflowBuckets({
      asOf,
      items: candidates.map((c) => ({
        id: c.sortId,
        expectedDate: c.expectedDate,
        amount: c.amount,
        currency: c.currency,
        confidence: c.confidence,
      })),
    }).map((b) => ({
      currency: asProjectCurrency(b.currency),
      d30: b.d30,
      d60: b.d60,
      d90: b.d90,
    }));

    if (candidates.length > limit) {
      truncated = true;
    }

    const bounded = candidates.slice(0, limit);
    const items: ProjectCashForecastInflowItem[] = bounded.map((c, index) => {
      if (summaryOnly) {
        // Strictly omit projectId, milestoneId, projectName, milestoneName, clientName (PII-free invariant).
        return {
          id: c.kind === 'milestone' ? `milestone:${index}` : `projected:${index}:${c.periodKey ?? 'cycle'}`,
          expectedDate: c.expectedDate,
          amount: c.amount,
          currency: c.currency,
          confidence: c.confidence,
          sourceKind: c.sourceKind,
          periodKey: c.periodKey,
        };
      }
      return {
        id: c.sortId,
        expectedDate: c.expectedDate,
        amount: c.amount,
        currency: c.currency,
        confidence: c.confidence,
        sourceKind: c.sourceKind,
        periodKey: c.periodKey,
        projectId: c.projectId,
        milestoneId: c.milestoneId,
        projectName: c.projectName,
        milestoneName: c.milestoneName,
        clientName: c.clientName,
      };
    });

    const excludedAlreadyInvoicedByCurrency: ProjectCashForecastExcludedCurrencyTotal[] = [...excludedByCurrency.entries()]
      .sort(([a], [b]) => {
        const ra = CURRENCY_ORDER[a] ?? 99;
        const rb = CURRENCY_ORDER[b] ?? 99;
        return ra !== rb ? ra - rb : a.localeCompare(b);
      })
      .map(([currency, entry]) => ({
        currency,
        count: entry.count,
        amount: canonicalProjectCashAmount(entry.amount),
      }));

    let excludedAlreadyInvoicedAmount: string | null = '0';
    if (currencyFilter !== null) {
      const matched = excludedByCurrency.get(currencyFilter);
      excludedAlreadyInvoicedAmount = matched ? canonicalProjectCashAmount(matched.amount) : '0';
    } else if (excludedAlreadyInvoicedByCurrency.length === 1) {
      excludedAlreadyInvoicedAmount = excludedAlreadyInvoicedByCurrency[0]?.amount ?? '0';
    } else if (excludedAlreadyInvoicedByCurrency.length > 1) {
      // Never mix multi-currency amounts into one decimal string.
      excludedAlreadyInvoicedAmount = null;
    }

    return {
      asOf,
      horizonDays,
      currency: currencyFilter,
      canManageAny: true,
      buckets,
      items,
      excludedAlreadyInvoicedCount,
      excludedAlreadyInvoicedAmount,
      excludedAlreadyInvoicedByCurrency,
      otherCurrenciesCount,
      truncated,
    };
  },
});

export const projectRetainerCashInflowQueries = [projectsCashForecastUpcomingInflows] as const;
