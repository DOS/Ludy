// SPDX-License-Identifier: AGPL-3.0-only
// CRM Batch B2B Company Enrichment module logic (DOS/Ludy#9546):
// - 100% single-tenant (org_id scoped, RLS enforced) and PDPL compliant: strictly public B2B enterprises,
//   zero individual citizen IDs or household businesses, excludes erased/merged parties.
// - Enforces <= 100 companies per run, per-org concurrent run serialization via advisory lock,
//   owner/admin schedule governance, and live party verification/version re-checks in approval preview.
// - Zero network I/O inside DB transactions; outbound MST + HTTPS website probes execute in apps/kernel worker.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  ENRICHMENT_BATCH_MAX_COMPANIES,
  ENRICHMENT_BATCH_STOP_REASONS,
  classifyMstOperatingStatus,
  hasMstAddressDrift,
  isMstRiskStatus,
  normalizePartyWebsite,
  normalizeTaxCode,
  zEnrichmentBatchCompanyResult,
  zEnrichmentBatchRunGetInput,
  zEnrichmentBatchRunsListInput,
  zEnrichmentBatchScheduleSetInput,
  zEnrichmentBatchStartInput,
  zId,
  type CrmEnrichmentCandidate,
  type EnrichmentBatchCadence,
  type EnrichmentBatchCompanyResult,
  type EnrichmentBatchRunGetOutput,
  type EnrichmentBatchRunSummary,
  type EnrichmentBatchRunsListOutput,
  type EnrichmentBatchScheduleOutput,
  type EnrichmentBatchTrigger,
} from '@ludy/kernel-contract';
import {
  isEnterpriseTaxCode,
  readTaxLookupCacheBatch,
  readTaxLookupSwitch,
  type CachedTaxLookupEntry,
} from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { FREE_MAIL_DOMAINS, emailDomainOf } from './company-suggest.ts';
import { ERASED_PARTY_NAME, normalizeAddressValue, truncateSourceLabel } from './enrichment.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];
const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
export const ENRICHMENT_BATCH_STALE_QUEUED_MINUTES = 30;
export const ENRICHMENT_BATCH_STALE_RUNNING_MINUTES = 45;
export const ENRICHMENT_BATCH_SWEEP_ORGS_BATCH = 100;
export const ENRICHMENT_BATCH_RESULTS_RETENTION_DAYS = 14;

export interface EnrichmentBatchPreparedTarget {
  partyId: string;
  partyName: string;
  partyVersion: number;
  storedAddress: string | null;
  storedWebsite: string | null;
  corporateEmailDomain: string | null;
  taxCode: string | null;
  cachedTax: CachedTaxLookupEntry | null;
  isHumanVerified: boolean;
}

export interface EnrichmentBatchPrepareResult {
  runId: string;
  triggerKind: EnrichmentBatchTrigger;
  requestedLimit: number;
  includeMst: boolean;
  includeWebsite: boolean;
  taxLookupEnabled: boolean;
  excludedDomains: string[];
  recentTaxLookups: {
    hourCount: number;
    dayCount: number;
  };
  targets: EnrichmentBatchPreparedTarget[];
}

export interface EnrichmentBatchClaimResult {
  claimed: boolean;
  triggerKind?: EnrichmentBatchTrigger;
  requestedLimit?: number;
  includeMst?: boolean;
  includeWebsite?: boolean;
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function computeNextRunAt(cadence: EnrichmentBatchCadence, base: Date): Date | null {
  if (cadence === 'off') return null;
  const days = cadence === 'weekly' ? 7 : 14;
  return new Date(base.getTime() + days * DAY_MS);
}

function isEmpty(value: string | null | undefined): boolean {
  return value === null || value === undefined || value.trim() === '';
}

function clampText(value: string | null | undefined, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length <= maxLen ? cleaned : cleaned.slice(0, maxLen).trim() || null;
}

function mapRunSummary(row: {
  id: string;
  trigger_kind: 'manual' | 'scheduled';
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  requested_limit: number;
  include_mst: boolean;
  include_website: boolean;
  scanned_count: number;
  mst_hit_count: number;
  website_hit_count: number;
  logo_hit_count: number;
  suggestion_count: number;
  error_count: number;
  stop_reason: 'rate_limit' | 'unavailable' | 'disabled' | null;
  created_at: Date | string;
  started_at: Date | string | null;
  finished_at: Date | string | null;
}): EnrichmentBatchRunSummary {
  return {
    id: row.id,
    triggerKind: row.trigger_kind,
    status: row.status,
    requestedLimit: row.requested_limit,
    includeMst: row.include_mst,
    includeWebsite: row.include_website,
    scannedCount: row.scanned_count,
    mstHitCount: row.mst_hit_count,
    websiteHitCount: row.website_hit_count,
    logoHitCount: row.logo_hit_count,
    suggestionCount: row.suggestion_count,
    errorCount: row.error_count,
    stopReason: row.stop_reason,
    createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
    startedAt: toIso(row.started_at),
    finishedAt: toIso(row.finished_at),
  };
}

async function loadScheduleView(ctx: QueryContext): Promise<EnrichmentBatchScheduleOutput> {
  const canEdit = ctx.actor.type === 'user' && (ctx.role === 'owner' || ctx.role === 'admin');
  const [scheduleRow, latestFinished] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_crm.enrichment_schedule')
      .select(['cadence', 'next_run_at', 'last_run_at', 'last_run_id', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_crm.enrichment_run')
      .select(['id', 'finished_at'])
      .where('org_id', '=', ctx.orgId)
      .where('status', 'in', ['completed', 'failed'])
      .orderBy('finished_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst(),
  ]);

  const fallbackLastRunAt = toIso(latestFinished?.finished_at);
  const fallbackLastRunId = latestFinished?.id ?? null;

  return {
    cadence: scheduleRow?.cadence ?? 'off',
    nextRunAt: toIso(scheduleRow?.next_run_at),
    lastRunAt: toIso(scheduleRow?.last_run_at) ?? fallbackLastRunAt,
    lastRunId: scheduleRow?.last_run_id ?? fallbackLastRunId,
    updatedAt: toIso(scheduleRow?.updated_at),
    canEdit,
  };
}

export const enrichmentBatchScheduleGet = defineQuery({
  name: 'crm.enrichment.batch_schedule.get',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<EnrichmentBatchScheduleOutput> => loadScheduleView(ctx),
});

export const enrichmentBatchScheduleSet = defineCommand({
  name: 'crm.enrichment.batch_schedule.set',
  input: zEnrichmentBatchScheduleSetInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<EnrichmentBatchScheduleOutput> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới cấu hình được lịch quét định kỳ');
    }
    const nextRunAt = computeNextRunAt(input.cadence, ctx.now);

    const existing = await ctx.trx
      .selectFrom('ludy_crm.enrichment_schedule')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .forUpdate()
      .executeTakeFirst();

    if (existing) {
      await ctx.trx
        .updateTable('ludy_crm.enrichment_schedule')
        .set({
          cadence: input.cadence,
          next_run_at: nextRunAt,
          updated_by: ctx.actor.userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .execute();
    } else {
      await ctx.trx
        .insertInto('ludy_crm.enrichment_schedule')
        .values({
          id: randomUUID(),
          org_id: ctx.orgId,
          cadence: input.cadence,
          next_run_at: nextRunAt,
          updated_by: ctx.actor.userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .execute();
    }

    ctx.audit({
      cadence: input.cadence,
      nextRunAt: nextRunAt?.toISOString() ?? null,
    });

    return loadScheduleView(ctx);
  },
});

export const enrichmentBatchRunsList = defineQuery({
  name: 'crm.enrichment.batch_runs.list',
  input: zEnrichmentBatchRunsListInput,
  access: ALL,
  handler: async (ctx, input): Promise<EnrichmentBatchRunsListOutput> => {
    const [schedule, runRows, taxLookupEnabled] = await Promise.all([
      loadScheduleView(ctx),
      ctx.trx
        .selectFrom('ludy_crm.enrichment_run')
        .select([
          'id',
          'trigger_kind',
          'status',
          'requested_limit',
          'include_mst',
          'include_website',
          'scanned_count',
          'mst_hit_count',
          'website_hit_count',
          'logo_hit_count',
          'suggestion_count',
          'error_count',
          'stop_reason',
          'created_at',
          'started_at',
          'finished_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(input.limit)
        .execute(),
      readTaxLookupSwitch(ctx.trx, ctx.orgId),
    ]);

    const canStart =
      ctx.actor.type === 'user' && (ctx.role === 'owner' || ctx.role === 'admin' || ctx.role === 'member');

    return {
      schedule,
      runs: runRows.map(mapRunSummary),
      taxLookupEnabled,
      canStart,
    };
  },
});

export const enrichmentBatchRunGet = defineQuery({
  name: 'crm.enrichment.batch_run.get',
  input: zEnrichmentBatchRunGetInput,
  access: ALL,
  handler: async (ctx, input): Promise<EnrichmentBatchRunGetOutput> => {
    const [row, taxLookupEnabled] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_crm.enrichment_run')
        .select([
          'id',
          'trigger_kind',
          'status',
          'requested_limit',
          'include_mst',
          'include_website',
          'scanned_count',
          'mst_hit_count',
          'website_hit_count',
          'logo_hit_count',
          'suggestion_count',
          'error_count',
          'stop_reason',
          'results',
          'created_at',
          'started_at',
          'finished_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.runId)
        .executeTakeFirst(),
      readTaxLookupSwitch(ctx.trx, ctx.orgId),
    ]);

    if (!row) {
      throw new DomainError('ENRICHMENT_RUN_NOT_FOUND', 404, 'Không tìm thấy lượt quét làm giàu dữ liệu');
    }

    const parsedArray = z.array(zEnrichmentBatchCompanyResult).safeParse(row.results);
    const storedItems = parsedArray.success ? parsedArray.data : [];

    if (storedItems.length === 0) {
      return {
        run: mapRunSummary(row),
        items: [],
        taxLookupEnabled,
      };
    }

    const partyIds = [...new Set(storedItems.map((item) => item.partyId))];
    const [partyRows, erasedCpRows] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.party')
        .select([
          'id',
          'kind',
          'name',
          'address',
          'email',
          'website',
          'tax_code',
          'verified_at',
          'version',
          'duplicate_of',
          'erased_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', partyIds)
        .execute(),
      ctx.trx
        .selectFrom('ludy_kernel.contact_point')
        .select('party_id')
        .distinct()
        .where('org_id', '=', ctx.orgId)
        .where('party_id', 'in', partyIds)
        .where('erased_at', 'is not', null)
        .execute(),
    ]);

    const erasedCpParties = new Set(erasedCpRows.map((r) => r.party_id));
    const liveParties = new Map(
      partyRows
        .filter(
          (p) =>
            p.kind === 'organization' &&
            p.duplicate_of === null &&
            p.erased_at === null &&
            p.name !== ERASED_PARTY_NAME &&
            !erasedCpParties.has(p.id),
        )
        .map((p) => [p.id, p]),
    );

    const items: EnrichmentBatchCompanyResult[] = [];
    for (const stored of storedItems) {
      const live = liveParties.get(stored.partyId);
      if (!live) continue;

      const isVerified = live.verified_at !== null;
      const candidates: CrmEnrichmentCandidate[] = [];

      if (stored.mstFound && stored.mstAddress) {
        const normAddr = normalizeAddressValue(stored.mstAddress);
        const liveTax = normalizeTaxCode(live.tax_code ?? '') ?? '';
        const storedTax = normalizeTaxCode(stored.taxCode ?? '') ?? '';
        if (
          normAddr &&
          isEnterpriseTaxCode(liveTax) &&
          liveTax === storedTax &&
          (isEmpty(live.address) || hasMstAddressDrift(live.address, normAddr))
        ) {
          const mstStatus = classifyMstOperatingStatus(stored.mstStatusText);
          const sourceLabel =
            isMstRiskStatus(mstStatus) && stored.mstStatusText
              ? truncateSourceLabel(`MST ${liveTax} · ${stored.mstStatusText}`)
              : truncateSourceLabel(`MST ${liveTax}`);
          candidates.push({
            id: `${live.id}:address:vietnam_mst_lookup`,
            partyId: live.id,
            partyKind: 'organization',
            partyName: clampText(live.name, 300) ?? live.id,
            partyVersion: live.version,
            field: 'address',
            source: 'vietnam_mst_lookup',
            sourceLabel,
            currentValue: clampText(live.address, 1000),
            proposedValue: normAddr,
            isHumanVerified: isVerified,
            tainted: true,
          });
        }
      }

      const liveEmailDomain = emailDomainOf(live.email);
      if (
        stored.derivedFromEmailDomain &&
        stored.websiteStatus === 'reachable' &&
        stored.websiteUrl &&
        isEmpty(live.website)
      ) {
        const normSite = normalizePartyWebsite(stored.websiteUrl);
        if (normSite && /^https:\/\//i.test(normSite)) {
          let host = '';
          try {
            host = new URL(normSite).hostname.toLowerCase();
          } catch {
            host = '';
          }
          if (host && liveEmailDomain && host === liveEmailDomain) {
            candidates.push({
              id: `${live.id}:website:company_domain`,
              partyId: live.id,
              partyKind: 'organization',
              partyName: clampText(live.name, 300) ?? live.id,
              partyVersion: live.version,
              field: 'website',
              source: 'company_domain',
              sourceLabel: truncateSourceLabel(host),
              currentValue: clampText(live.website, 1000),
              proposedValue: normSite,
              isHumanVerified: isVerified,
              tainted: true,
            });
          }
        }
      }

      const normLiveTax = normalizeTaxCode(live.tax_code ?? '');
      const enterpriseTax = isEnterpriseTaxCode(normLiveTax) ? normLiveTax : null;
      items.push({
        ...stored,
        partyName: clampText(live.name, 300) ?? live.id,
        partyVersion: live.version,
        taxCode: enterpriseTax,
        candidates,
      });
    }

    return {
      run: mapRunSummary(row),
      items,
      taxLookupEnabled,
    };
  },
});

export const enrichmentBatchScanStart = defineCommand({
  name: 'crm.enrichment.batch_scan.start',
  input: zEnrichmentBatchStartInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WRITERS,
  handler: async (ctx, input): Promise<EnrichmentBatchRunSummary> => {
    if (ctx.actor.type !== 'user' && ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên hoặc hệ thống mới được khởi chạy quét dữ liệu doanh nghiệp');
    }
    if (input.triggerKind === 'scheduled' && ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được chạy lượt quét định kỳ');
    }
    if (!input.includeMst && !input.includeWebsite) {
      throw new DomainError('ENRICHMENT_BATCH_SOURCE_REQUIRED', 422, 'Cần chọn ít nhất một nguồn quét (MST hoặc website doanh nghiệp)');
    }

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`crm.enrichment.batch:${ctx.orgId}`}, 0))`.execute(
      ctx.trx,
    );

    const active = await ctx.trx
      .selectFrom('ludy_crm.enrichment_run')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('status', 'in', ['queued', 'running'])
      .limit(1)
      .executeTakeFirst();

    if (active) {
      throw new DomainError('ENRICHMENT_RUN_ALREADY_ACTIVE', 409, 'Đang có lượt quét dữ liệu doanh nghiệp đang xử lý');
    }

    let scheduledCadence: EnrichmentBatchCadence | null = null;
    if (input.triggerKind === 'scheduled') {
      const sched = await ctx.trx
        .selectFrom('ludy_crm.enrichment_schedule')
        .select(['cadence', 'next_run_at'])
        .where('org_id', '=', ctx.orgId)
        .forUpdate()
        .executeTakeFirst();
      const nextRunDate = sched?.next_run_at ? new Date(sched.next_run_at) : null;
      if (!sched || sched.cadence === 'off' || !nextRunDate || Number.isNaN(nextRunDate.getTime()) || nextRunDate.getTime() > ctx.now.getTime()) {
        throw new DomainError('ENRICHMENT_SCHEDULE_NOT_DUE', 409, 'Lịch quét dữ liệu định kỳ chưa đến hạn hoặc đã tắt');
      }
      scheduledCadence = sched.cadence;
    }

    const runId = randomUUID();
    const limit = Math.min(Math.max(1, input.limit), ENRICHMENT_BATCH_MAX_COMPANIES);
    const createdBy = ctx.actor.type === 'user' ? ctx.actor.userId : null;

    const inserted = await ctx.trx
      .insertInto('ludy_crm.enrichment_run')
      .values({
        id: runId,
        org_id: ctx.orgId,
        trigger_kind: input.triggerKind,
        status: 'queued',
        requested_limit: limit,
        include_mst: input.includeMst,
        include_website: input.includeWebsite,
        created_by: createdBy,
        created_at: ctx.now,
      })
      .returning([
        'id',
        'trigger_kind',
        'status',
        'requested_limit',
        'include_mst',
        'include_website',
        'scanned_count',
        'mst_hit_count',
        'website_hit_count',
        'logo_hit_count',
        'suggestion_count',
        'error_count',
        'stop_reason',
        'created_at',
        'started_at',
        'finished_at',
      ])
      .executeTakeFirstOrThrow();

    if (scheduledCadence) {
      const nextRunAt = computeNextRunAt(scheduledCadence, ctx.now);
      await ctx.trx
        .updateTable('ludy_crm.enrichment_schedule')
        .set({
          next_run_at: nextRunAt,
          last_run_id: runId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .execute();
    }

    await ctx.emit('crm.enrichment.batch_scan_requested', {
      runId,
      triggerKind: input.triggerKind,
    });

    ctx.audit({
      runId,
      triggerKind: input.triggerKind,
      requestedLimit: limit,
      includeMst: input.includeMst,
      includeWebsite: input.includeWebsite,
    });

    return mapRunSummary(inserted);
  },
});

export const enrichmentBatchScanPrepareTargets = defineQuery({
  name: 'crm.enrichment.batch_scan.prepare_targets',
  input: z.strictObject({ runId: zId }),
  access: 'system',
  handler: async (ctx, input): Promise<EnrichmentBatchPrepareResult> => {
    const run = await ctx.trx
      .selectFrom('ludy_crm.enrichment_run')
      .select(['id', 'trigger_kind', 'status', 'requested_limit', 'include_mst', 'include_website'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .executeTakeFirst();

    if (!run) {
      throw new DomainError('ENRICHMENT_RUN_NOT_FOUND', 404, 'Không tìm thấy lượt quét làm giàu dữ liệu');
    }

    const limit = Math.min(Math.max(1, run.requested_limit), ENRICHMENT_BATCH_MAX_COMPANIES);
    const sqlFetchLimit = Math.min(limit * 5, 500);

    const [taxLookupEnabled, tenantRows, quotaRows] = await Promise.all([
      readTaxLookupSwitch(ctx.trx, ctx.orgId),
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['contact_email'])
        .where('org_id', '=', ctx.orgId)
        .execute(),
      sql<{ hour_count: string; day_count: string }>`
        SELECT
          pg_catalog.count(*) FILTER (WHERE fetched_at > pg_catalog.now() - interval '1 hour')::text AS hour_count,
          pg_catalog.count(*) FILTER (WHERE fetched_at > pg_catalog.now() - interval '24 hours')::text AS day_count
        FROM ludy_kernel.tax_lookup_cache
        WHERE org_id = ${ctx.orgId}::uuid
          AND fetched_at > pg_catalog.now() - interval '24 hours'
      `.execute(ctx.trx).then((res) => res.rows[0]),
    ]);

    const ownDomain = emailDomainOf(tenantRows[0]?.contact_email ?? null);
    const excludedDomains = ownDomain ? [ownDomain] : [];
    const excludedEmailDomainsForSql = [...FREE_MAIL_DOMAINS, ...excludedDomains];

    const partyRows = await sql<{
      id: string;
      name: string;
      address: string | null;
      email: string | null;
      tax_code: string | null;
      website: string | null;
      verified_at: Date | string | null;
      version: number;
    }>`
      SELECT p.id, p.name, p.address, p.email, p.tax_code, p.website, p.verified_at, p.version
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.kind = 'organization'
        AND p.duplicate_of IS NULL
        AND p.erased_at IS NULL
        AND p.name <> ${ERASED_PARTY_NAME}
        AND NOT EXISTS (
          SELECT 1 FROM ludy_kernel.contact_point cp
          WHERE cp.org_id = p.org_id AND cp.party_id = p.id AND cp.erased_at IS NOT NULL
        )
        AND (
          (${run.include_mst}
            AND NULLIF(pg_catalog.btrim(COALESCE(p.tax_code, '')), '') IS NOT NULL
            AND pg_catalog.regexp_replace(COALESCE(p.tax_code, ''), '[[:space:].]+', '', 'g') ~ '^[0-9]{10}(-?[0-9]{3})?$')
          OR
          (${run.include_website}
            AND (NULLIF(pg_catalog.btrim(COALESCE(p.website, '')), '') IS NOT NULL
                 OR (
                   pg_catalog.strpos(COALESCE(p.email, ''), '@') > 1
                   AND pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p.email, ''), '^.*@', ''))) ~ '^[a-z0-9-]+(\\.[a-z0-9-]+)+$'
                   AND NOT (pg_catalog.lower(pg_catalog.btrim(pg_catalog.regexp_replace(COALESCE(p.email, ''), '^.*@', ''))) = ANY(${excludedEmailDomainsForSql}::text[]))
                 )))
        )
      ORDER BY
        CASE WHEN EXISTS (
          SELECT 1 FROM ludy_crm.deal d
          JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
          WHERE d.org_id = p.org_id AND d.party_id = p.id AND s.kind = 'open'
        ) OR EXISTS (
          SELECT 1 FROM ludy_crm.quote q
          WHERE q.org_id = p.org_id AND q.party_id = p.id AND q.status = 'sent'
        ) THEN 0 ELSE 1 END,
        CASE WHEN NULLIF(pg_catalog.btrim(COALESCE(p.website, '')), '') IS NULL
               OR NULLIF(pg_catalog.btrim(COALESCE(p.address, '')), '') IS NULL
               OR NULLIF(pg_catalog.btrim(COALESCE(p.tax_code, '')), '') IS NULL
             THEN 0 ELSE 1 END,
        p.updated_at DESC,
        p.id DESC
      LIMIT ${sqlFetchLimit}
    `.execute(ctx.trx).then((res) => res.rows);

    const mappedTargets: Array<{
      id: string;
      name: string;
      version: number;
      storedAddress: string | null;
      storedWebsite: string | null;
      corporateEmailDomain: string | null;
      taxCode: string | null;
      isHumanVerified: boolean;
    }> = [];
    for (const p of partyRows) {
      const normTax = normalizeTaxCode(p.tax_code ?? '');
      const taxCode = isEnterpriseTaxCode(normTax) ? normTax : null;
      const storedWebsite = clampText(p.website, 1000);
      const emailDomain = emailDomainOf(p.email);
      const safeEmailDomain = emailDomain && !excludedDomains.includes(emailDomain) ? emailDomain : null;
      const hasMstTarget = run.include_mst && taxCode !== null;
      const hasWebsiteTarget = run.include_website && (storedWebsite !== null || safeEmailDomain !== null);
      if (!hasMstTarget && !hasWebsiteTarget) continue;
      mappedTargets.push({
        id: p.id,
        name: clampText(p.name, 300) ?? p.id,
        version: p.version,
        storedAddress: clampText(p.address, 1000),
        storedWebsite,
        corporateEmailDomain: safeEmailDomain,
        taxCode,
        isHumanVerified: p.verified_at !== null,
      });
      if (mappedTargets.length >= limit) break;
    }

    const enterpriseCodes = mappedTargets
      .map((t) => t.taxCode)
      .filter((code): code is string => code !== null);

    const taxCache =
      run.include_mst && enterpriseCodes.length > 0
        ? await readTaxLookupCacheBatch(ctx.trx, ctx.orgId, enterpriseCodes)
        : new Map<string, CachedTaxLookupEntry>();

    const targets: EnrichmentBatchPreparedTarget[] = mappedTargets.map((t) => ({
      partyId: t.id,
      partyName: t.name,
      partyVersion: t.version,
      storedAddress: t.storedAddress,
      storedWebsite: t.storedWebsite,
      corporateEmailDomain: t.corporateEmailDomain,
      taxCode: t.taxCode,
      cachedTax: t.taxCode ? (taxCache.get(t.taxCode) ?? null) : null,
      isHumanVerified: t.isHumanVerified,
    }));

    return {
      runId: run.id,
      triggerKind: run.trigger_kind,
      requestedLimit: limit,
      includeMst: run.include_mst,
      includeWebsite: run.include_website,
      taxLookupEnabled,
      excludedDomains,
      recentTaxLookups: {
        hourCount: Number.parseInt(quotaRows?.hour_count ?? '0', 10) || 0,
        dayCount: Number.parseInt(quotaRows?.day_count ?? '0', 10) || 0,
      },
      targets,
    };
  },
});

export const enrichmentBatchScanClaim = defineCommand({
  name: 'crm.enrichment.batch_scan.claim',
  input: z.strictObject({ runId: zId }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<EnrichmentBatchClaimResult> => {
    const run = await ctx.trx
      .selectFrom('ludy_crm.enrichment_run')
      .select(['id', 'status', 'trigger_kind', 'requested_limit', 'include_mst', 'include_website'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .forUpdate()
      .executeTakeFirst();

    if (!run || run.status !== 'queued') {
      return { claimed: false };
    }

    await ctx.trx
      .updateTable('ludy_crm.enrichment_run')
      .set({
        status: 'running',
        started_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', run.id)
      .execute();

    ctx.audit({ runId: run.id });

    return {
      claimed: true,
      triggerKind: run.trigger_kind,
      requestedLimit: run.requested_limit,
      includeMst: run.include_mst,
      includeWebsite: run.include_website,
    };
  },
});

const zBatchRecordInput = z.strictObject({
  runId: zId,
  status: z.enum(['completed', 'failed']),
  scannedCount: z.number().int().min(0).max(ENRICHMENT_BATCH_MAX_COMPANIES),
  mstHitCount: z.number().int().min(0).max(ENRICHMENT_BATCH_MAX_COMPANIES),
  websiteHitCount: z.number().int().min(0).max(ENRICHMENT_BATCH_MAX_COMPANIES),
  logoHitCount: z.number().int().min(0).max(ENRICHMENT_BATCH_MAX_COMPANIES),
  suggestionCount: z.number().int().min(0).max(ENRICHMENT_BATCH_MAX_COMPANIES * 4),
  errorCount: z.number().int().min(0).max(ENRICHMENT_BATCH_MAX_COMPANIES),
  stopReason: z.enum(ENRICHMENT_BATCH_STOP_REASONS).nullable(),
  results: z.array(zEnrichmentBatchCompanyResult).max(ENRICHMENT_BATCH_MAX_COMPANIES),
});

export const enrichmentBatchScanRecord = defineCommand({
  name: 'crm.enrichment.batch_scan.record',
  input: zBatchRecordInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx, input): Promise<{ recorded: boolean }> => {
    const run = await ctx.trx
      .selectFrom('ludy_crm.enrichment_run')
      .select(['id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.runId)
      .forUpdate()
      .executeTakeFirst();

    if (!run || (run.status !== 'running' && run.status !== 'queued')) {
      return { recorded: false };
    }

    let liveResults: EnrichmentBatchCompanyResult[] = [];
    if (input.results.length > 0) {
      const resultPartyIds = [...new Set(input.results.map((r) => r.partyId))];
      const [livePartyRows, erasedCpRows] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_kernel.party')
          .select(['id', 'kind', 'name', 'tax_code', 'duplicate_of', 'erased_at'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', resultPartyIds)
          .execute(),
        ctx.trx
          .selectFrom('ludy_kernel.contact_point')
          .select('party_id')
          .distinct()
          .where('org_id', '=', ctx.orgId)
          .where('party_id', 'in', resultPartyIds)
          .where('erased_at', 'is not', null)
          .execute(),
      ]);
      const erasedCpSet = new Set(erasedCpRows.map((r) => r.party_id));
      const allowedParties = new Map(
        livePartyRows
          .filter(
            (p) =>
              p.kind === 'organization' &&
              p.duplicate_of === null &&
              p.erased_at === null &&
              p.name !== ERASED_PARTY_NAME &&
              !erasedCpSet.has(p.id),
          )
          .map((p) => [p.id, p]),
      );
      liveResults = input.results
        .filter((r) => allowedParties.has(r.partyId))
        .map((r) => {
          const party = allowedParties.get(r.partyId)!;
          const normPartyTax = normalizeTaxCode(party.tax_code ?? '');
          const currentTax = normPartyTax && isEnterpriseTaxCode(normPartyTax) ? normPartyTax : null;
          const normScannedTax = normalizeTaxCode(r.taxCode ?? '');
          const scannedTax = normScannedTax && isEnterpriseTaxCode(normScannedTax) ? normScannedTax : null;
          const mstMatchesLiveTax = scannedTax !== null && currentTax === scannedTax;
          return {
            ...r,
            partyName: clampText(party.name, 300) ?? r.partyName,
            taxCode: currentTax,
            ...(!r.mstFound || !mstMatchesLiveTax
              ? {
                  mstFound: false,
                  mstName: null,
                  mstAddress: null,
                  mstStatusText: null,
                }
              : {}),
            candidates: [],
          };
        });
    }

    await ctx.trx
      .updateTable('ludy_crm.enrichment_run')
      .set({
        status: input.status,
        scanned_count: input.scannedCount,
        mst_hit_count: input.mstHitCount,
        website_hit_count: input.websiteHitCount,
        logo_hit_count: input.logoHitCount,
        suggestion_count: input.suggestionCount,
        error_count: input.errorCount,
        stop_reason: input.stopReason,
        results: JSON.stringify(liveResults),
        finished_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', run.id)
      .execute();

    const sched = await ctx.trx
      .selectFrom('ludy_crm.enrichment_schedule')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .forUpdate()
      .executeTakeFirst();

    if (sched) {
      await ctx.trx
        .updateTable('ludy_crm.enrichment_schedule')
        .set({
          last_run_at: ctx.now,
          last_run_id: run.id,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .execute();
    }

    ctx.audit({
      runId: run.id,
      status: input.status,
      scannedCount: input.scannedCount,
      mstHitCount: input.mstHitCount,
      websiteHitCount: input.websiteHitCount,
      logoHitCount: input.logoHitCount,
      suggestionCount: input.suggestionCount,
      errorCount: input.errorCount,
      stopReason: input.stopReason,
    });

    return { recorded: true };
  },
});

export const enrichmentBatchScanSettleStale = defineCommand({
  name: 'crm.enrichment.batch_scan.settle_stale',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx): Promise<{ settled: number }> => {
    const queuedBefore = new Date(ctx.now.getTime() - ENRICHMENT_BATCH_STALE_QUEUED_MINUTES * MINUTE_MS);
    const runningBefore = new Date(ctx.now.getTime() - ENRICHMENT_BATCH_STALE_RUNNING_MINUTES * MINUTE_MS);

    const staleRows = await sql<{ id: string }>`
      SELECT r.id
      FROM ludy_crm.enrichment_run r
      WHERE r.org_id = ${ctx.orgId}::uuid
        AND (
          (r.status = 'queued' AND r.created_at < ${queuedBefore}::timestamptz)
          OR (r.status = 'running' AND COALESCE(r.started_at, r.created_at) < ${runningBefore}::timestamptz)
        )
      ORDER BY r.id
      FOR UPDATE
    `
      .execute(ctx.trx)
      .then((res) => res.rows);

    if (staleRows.length === 0) {
      return { settled: 0 };
    }

    const ids = staleRows.map((r) => r.id);
    await ctx.trx
      .updateTable('ludy_crm.enrichment_run')
      .set({
        status: 'failed',
        stop_reason: 'unavailable',
        finished_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', ids)
      .execute();

    ctx.audit({ settled: ids.length });
    return { settled: ids.length };
  },
});

export const enrichmentBatchScanPruneResults = defineCommand({
  name: 'crm.enrichment.batch_scan.prune_results',
  input: z.strictObject({}),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  handler: async (ctx): Promise<{ prunedRuns: number; scrubbedEntries: number }> => {
    const expiredBefore = new Date(ctx.now.getTime() - ENRICHMENT_BATCH_RESULTS_RETENTION_DAYS * DAY_MS);

    const candidateRuns = await sql<{ id: string; finished_at: Date | string | null; results: unknown }>`
      SELECT r.id, r.finished_at, r.results
      FROM ludy_crm.enrichment_run r
      WHERE r.org_id = ${ctx.orgId}::uuid
        AND r.results <> '[]'::jsonb
        AND (
          (r.finished_at IS NOT NULL AND r.finished_at < ${expiredBefore}::timestamptz)
          OR EXISTS (
            SELECT 1
            FROM pg_catalog.jsonb_array_elements(r.results) AS elem
            WHERE NOT EXISTS (
              SELECT 1
              FROM ludy_kernel.party p
              WHERE p.org_id = r.org_id
                AND p.id = CASE
                  WHEN elem->>'partyId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                    THEN (elem->>'partyId')::uuid
                  ELSE NULL
                END
                AND p.kind = 'organization'
                AND p.duplicate_of IS NULL
                AND p.erased_at IS NULL
                AND p.name <> ${ERASED_PARTY_NAME}
                AND NOT EXISTS (
                  SELECT 1
                  FROM ludy_kernel.contact_point cp
                  WHERE cp.org_id = p.org_id
                    AND cp.party_id = p.id
                    AND cp.erased_at IS NOT NULL
                )
            )
          )
        )
      ORDER BY r.created_at ASC, r.id ASC
      LIMIT 100
      FOR UPDATE
    `
      .execute(ctx.trx)
      .then((res) => res.rows);

    if (candidateRuns.length === 0) {
      return { prunedRuns: 0, scrubbedEntries: 0 };
    }

    const partyIds = new Set<string>();
    const parsedByRun = new Map<string, EnrichmentBatchCompanyResult[]>();
    const expiredIds: string[] = [];
    let scrubbedEntries = 0;

    for (const run of candidateRuns) {
      const finishedDate = run.finished_at ? new Date(run.finished_at) : null;
      if (finishedDate && !Number.isNaN(finishedDate.getTime()) && finishedDate.getTime() < expiredBefore.getTime()) {
        expiredIds.push(run.id);
        continue;
      }
      const parsed = z.array(zEnrichmentBatchCompanyResult).safeParse(run.results);
      if (!parsed.success) {
        expiredIds.push(run.id);
        continue;
      }
      parsedByRun.set(run.id, parsed.data);
      for (const item of parsed.data) partyIds.add(item.partyId);
    }

    let prunedRuns = 0;
    if (expiredIds.length > 0) {
      await ctx.trx
        .updateTable('ludy_crm.enrichment_run')
        .set({ results: '[]' })
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', expiredIds)
        .execute();
      prunedRuns += expiredIds.length;
    }

    if (parsedByRun.size > 0) {
      const validIds = new Set<string>();
      if (partyIds.size > 0) {
        const idList = [...partyIds];
        const [liveParties, erasedCpRows] = await Promise.all([
          ctx.trx
            .selectFrom('ludy_kernel.party')
            .select(['id', 'kind', 'name', 'duplicate_of', 'erased_at'])
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', idList)
            .execute(),
          ctx.trx
            .selectFrom('ludy_kernel.contact_point')
            .select('party_id')
            .distinct()
            .where('org_id', '=', ctx.orgId)
            .where('party_id', 'in', idList)
            .where('erased_at', 'is not', null)
            .execute(),
        ]);
        const erasedCpSet = new Set(erasedCpRows.map((r) => r.party_id));
        for (const p of liveParties) {
          if (
            p.kind === 'organization' &&
            p.duplicate_of === null &&
            p.erased_at === null &&
            p.name !== ERASED_PARTY_NAME &&
            !erasedCpSet.has(p.id)
          ) {
            validIds.add(p.id);
          }
        }
      }

      for (const [runId, entries] of parsedByRun) {
        const nextEntries = entries.filter((item) => validIds.has(item.partyId)).map((item) => ({ ...item, candidates: [] }));
        if (nextEntries.length === entries.length) continue;
        scrubbedEntries += entries.length - nextEntries.length;
        prunedRuns += 1;
        await ctx.trx
          .updateTable('ludy_crm.enrichment_run')
          .set({ results: JSON.stringify(nextEntries) })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', runId)
          .execute();
      }
    }

    if (prunedRuns > 0 || scrubbedEntries > 0) {
      ctx.audit({ prunedRuns, scrubbedEntries, expiredCount: expiredIds.length });
    }
    return { prunedRuns, scrubbedEntries };
  },
});

export const enrichmentBatchCommands = [
  enrichmentBatchScheduleSet,
  enrichmentBatchScanStart,
  enrichmentBatchScanClaim,
  enrichmentBatchScanRecord,
  enrichmentBatchScanSettleStale,
  enrichmentBatchScanPruneResults,
];

export const enrichmentBatchQueries = [
  enrichmentBatchScheduleGet,
  enrichmentBatchRunsList,
  enrichmentBatchRunGet,
  enrichmentBatchScanPrepareTargets,
];
