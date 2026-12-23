// SPDX-License-Identifier: AGPL-3.0-only
// Data hygiene & risk shield queries (Issue #9083, Slices E1 & E2):
// - E1: Company MST operating-status monitor & tax-registered address drift detection from cached
//   ludy_kernel.tax_lookup_cache rows (honors tax_lookup = off default, excludes HKD & 12-digit IDs).
// - E2: Bounced/suppressed email warnings from org-scoped ludy_kernel.mail_suppression via
//   ludy_kernel.mail_address_hash(text) under caller RLS (closed to sealed MCP & member_vy contexts).
// - Strict single-tenant org_id isolation, canonical duplicate_of resolution, and PDPL erased-party
//   exclusions (erased_at IS NULL, name <> erased marker, and contact_point.erased_at IS NULL).
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  ENRICHMENT_PREVIEW_MAX_PARTIES,
  classifyMstOperatingStatus,
  hasMstAddressDrift,
  isMstRiskStatus,
  normalizeTaxCode,
  zCrmHygieneBatchInput,
  zCrmHygieneSummaryInput,
  zCrmPartyHygieneInput,
  zId,
  type CrmHygieneBatchOutput,
  type CrmHygieneSummaryOutput,
  type CrmPartyHygieneOutput,
  type EmailRiskWarning,
  type HygieneEmailSuppressionReason,
  type MstRiskWarning,
} from '@ludy/kernel-contract';
import { isEnterpriseTaxCode, isHouseholdTaxLookupResult, readTaxLookupSwitch } from '@ludy/kernel';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
export const ERASED_PARTY_NAME = 'Đã xóa theo yêu cầu';
const ORG_MST_SCAN_CAP = 200;
const HYGIENE_LIVE_MST_CAP = 10;

const toDate = (value: Date | string): Date => (value instanceof Date ? value : new Date(value));
const iso = (value: Date | string): string => toDate(value).toISOString();

function userOf(actor: QueryContext['actor']): string {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới đọc được cảnh báo vệ sinh dữ liệu');
  }
  return actor.userId;
}

export interface EmailSuppressionHit {
  suppressionId: string;
  warning: EmailRiskWarning;
}

export interface MstRiskHit {
  cacheId: string;
  latestQuoteId: string | null;
  warning: MstRiskWarning;
}

export interface UncachedMstMonitorParty {
  partyId: string;
  partyName: string;
  partyVersion: number;
  taxCode: string;
  storedAddress: string | null;
  isHumanVerified: boolean;
}

export interface HygieneSummaryPrepared extends CrmHygieneSummaryOutput {
  uncachedTaxLookupParties: UncachedMstMonitorParty[];
}

interface RawSuppressedPartyRow {
  requested_party_id: string;
  party_id: string;
  party_kind: 'person' | 'organization';
  party_name: string;
  party_version: number;
  email: string;
  suppression_id: string;
  scope: 'all' | 'marketing' | 'followup';
  reason: HygieneEmailSuppressionReason;
  suppressed_at: Date | string;
  has_open_deal: boolean;
  has_sent_quote: boolean;
  latest_deal_id: string | null;
}

function toEmailWarning(row: RawSuppressedPartyRow): EmailRiskWarning {
  return {
    partyId: row.party_id,
    partyKind: row.party_kind,
    partyName: row.party_name,
    partyVersion: row.party_version,
    email: row.email,
    suppressed: true,
    suppressionScope: row.scope,
    suppressionReason: row.reason,
    suppressedAt: iso(row.suppressed_at),
    mxStatus: 'unchecked',
    hasOpenDeal: row.has_open_deal,
    hasSentQuote: row.has_sent_quote,
    latestDealId: row.latest_deal_id,
  };
}

/**
 * Loads active suppressed-email hits for canonical non-erased parties in ctx.orgId.
 * Runs under caller RLS so ludy_kernel.mail_suppression yields 0 rows for sealed contexts.
 */
export async function loadEmailSuppressionHits(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  opts: { partyIds?: readonly string[]; limit?: number } = {},
): Promise<EmailSuppressionHit[]> {
  const uniqueIds = opts.partyIds ? [...new Set(opts.partyIds)] : null;
  if (uniqueIds && uniqueIds.length === 0) return [];
  const limit = opts.limit ?? (uniqueIds ? uniqueIds.length : ENRICHMENT_PREVIEW_MAX_PARTIES);

  const { rows } = await sql<RawSuppressedPartyRow>`
    WITH scoped_parties AS (
      SELECT
        ${
          uniqueIds
            ? sql`u.req_id AS requested_party_id,`
            : sql`p.id AS requested_party_id,`
        }
        k.id AS canonical_id,
        k.kind,
        k.name,
        k.version,
        k.email,
        k.updated_at
      FROM ${
        uniqueIds
          ? sql`pg_catalog.unnest(${uniqueIds}::uuid[]) AS u(req_id)
              JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.id = u.req_id
              JOIN ludy_kernel.party k ON k.org_id = p.org_id AND k.id = coalesce(p.duplicate_of, p.id) AND k.duplicate_of IS NULL`
          : sql`ludy_kernel.party p
              JOIN ludy_kernel.party k ON k.org_id = p.org_id AND k.id = p.id`
      }
      WHERE p.org_id = ${ctx.orgId}::uuid
        ${uniqueIds ? sql`` : sql`AND p.duplicate_of IS NULL`}
        AND p.erased_at IS NULL
        AND p.name <> ${ERASED_PARTY_NAME}
        AND k.erased_at IS NULL
        AND k.name <> ${ERASED_PARTY_NAME}
        AND NOT EXISTS (
          SELECT 1 FROM ludy_kernel.contact_point cp_erased
          WHERE cp_erased.org_id = k.org_id
            AND (cp_erased.party_id = k.id OR cp_erased.party_id = p.id)
            AND cp_erased.erased_at IS NOT NULL
        )
    ),
    party_emails AS (
      SELECT
        sp.requested_party_id,
        sp.canonical_id,
        sp.kind,
        sp.name,
        sp.version,
        coalesce(
          NULLIF(pg_catalog.btrim(sp.email), ''),
          (
            SELECT cp.value_norm
            FROM ludy_kernel.contact_point cp
            WHERE cp.org_id = ${ctx.orgId}::uuid
              AND cp.party_id = sp.canonical_id
              AND cp.kind = 'email'
              AND cp.erased_at IS NULL
              AND cp.value_norm IS NOT NULL
              AND pg_catalog.btrim(cp.value_norm) <> ''
              AND cp.updated_at >= sp.updated_at
            ORDER BY cp.verified_at DESC NULLS LAST, cp.updated_at DESC, cp.id DESC
            LIMIT 1
          )
        ) AS active_email
      FROM scoped_parties sp
    ),
    suppressed AS (
      SELECT
        pe.requested_party_id,
        pe.canonical_id AS party_id,
        pe.kind AS party_kind,
        pe.name AS party_name,
        pe.version AS party_version,
        pe.active_email AS email,
        ms.id AS suppression_id,
        ms.scope,
        ms.reason,
        coalesce(ms.last_blocked_at, ms.last_unsubscribed_at, ms.created_at) AS suppressed_at,
        EXISTS (
          SELECT 1 FROM ludy_crm.deal d
          JOIN ludy_crm.pipeline_stage st ON st.org_id = d.org_id AND st.id = d.stage_id
          WHERE d.org_id = ${ctx.orgId}::uuid
            AND st.kind = 'open'
            AND d.party_id = pe.canonical_id
        ) AS has_open_deal,
        EXISTS (
          SELECT 1 FROM ludy_crm.quote q
          WHERE q.org_id = ${ctx.orgId}::uuid
            AND q.status = 'sent'
            AND q.party_id = pe.canonical_id
        ) AS has_sent_quote,
        (
          SELECT d.id FROM ludy_crm.deal d
          JOIN ludy_crm.pipeline_stage st ON st.org_id = d.org_id AND st.id = d.stage_id
          WHERE d.org_id = ${ctx.orgId}::uuid
            AND d.party_id = pe.canonical_id
          ORDER BY CASE WHEN st.kind = 'open' THEN 0 ELSE 1 END ASC, d.updated_at DESC, d.id DESC
          LIMIT 1
        ) AS latest_deal_id
      FROM party_emails pe
      CROSS JOIN LATERAL (
        SELECT ms.id, ms.scope, ms.reason, ms.last_blocked_at, ms.last_unsubscribed_at, ms.created_at
        FROM ludy_kernel.mail_suppression ms
        WHERE ms.org_id = ${ctx.orgId}::uuid
          AND ms.lifted_at IS NULL
          AND pe.active_email IS NOT NULL
          AND pg_catalog.btrim(pe.active_email) <> ''
          AND ms.to_hash = ludy_kernel.mail_address_hash(pe.active_email)
        ORDER BY CASE WHEN ms.scope = 'all' THEN 0 ELSE 1 END ASC,
                 coalesce(ms.last_blocked_at, ms.last_unsubscribed_at, ms.created_at) DESC,
                 ms.id DESC
        LIMIT 1
      ) ms
    )
    SELECT *
    FROM suppressed
    ORDER BY
      CASE WHEN has_open_deal OR has_sent_quote THEN 0 ELSE 1 END ASC,
      CASE WHEN scope = 'all' THEN 0 ELSE 1 END ASC,
      suppressed_at DESC,
      party_id DESC
    LIMIT ${limit}
  `.execute(ctx.trx);

  return rows.map((r) => ({
    suppressionId: r.suppression_id,
    warning: toEmailWarning(r),
  }));
}

/**
 * Checks whether a single typed email address matches an active org-scoped suppression row.
 * Used on Quote Send preflight when the user types an alternate recipient email.
 */
export async function checkEmailSuppressionDirect(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  rawEmail: string,
): Promise<{ id: string; scope: 'all' | 'marketing' | 'followup'; reason: HygieneEmailSuppressionReason; suppressedAt: string } | null> {
  const normalized = rawEmail.trim().toLowerCase();
  if (!normalized) return null;
  const { rows } = await sql<{
    id: string;
    scope: 'all' | 'marketing';
    reason: HygieneEmailSuppressionReason;
    suppressed_at: Date | string;
  }>`
    SELECT
      ms.id,
      ms.scope,
      ms.reason,
      coalesce(ms.last_blocked_at, ms.last_unsubscribed_at, ms.created_at) AS suppressed_at
    FROM ludy_kernel.mail_suppression ms
    WHERE ms.org_id = ${ctx.orgId}::uuid
      AND ms.lifted_at IS NULL
      -- A follow-up email stop (scope followup, #12178) is no bar to a quote.
      AND ms.scope <> 'followup'
      AND ms.to_hash = ludy_kernel.mail_address_hash(${normalized})
    ORDER BY CASE WHEN ms.scope = 'all' THEN 0 ELSE 1 END ASC,
             coalesce(ms.last_blocked_at, ms.last_unsubscribed_at, ms.created_at) DESC,
             ms.id DESC
    LIMIT 1
  `.execute(ctx.trx);
  const hit = rows[0];
  if (!hit) return null;
  return {
    id: hit.id,
    scope: hit.scope,
    reason: hit.reason,
    suppressedAt: iso(hit.suppressed_at),
  };
}

interface RawMstPartyRow {
  requested_party_id: string;
  org_party_id: string;
  org_party_name: string;
  org_party_version: number;
  org_tax_code: string | null;
  org_address: string | null;
  has_open_deal: boolean;
  has_sent_quote: boolean;
  latest_deal_id: string | null;
  latest_quote_id: string | null;
}

interface RawTaxCacheRow {
  id: string;
  tax_code: string;
  found: boolean;
  name: string | null;
  address: string | null;
  status_text: string | null;
  fetched_at: Date | string;
  updated_at: Date | string;
}

/**
 * Loads E1 MST operating-status and registered-address drift risks from cached, non-expired,
 * non-household tax_lookup_cache rows in ctx.orgId.
 * Never makes outbound network calls inside DB transactions.
 */
export async function loadMstStatusRisks(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  opts: {
    partyIds?: readonly string[];
    includePersonCompany?: boolean;
    limit?: number;
  } = {},
): Promise<{ byRequestedPartyId: Map<string, MstRiskHit>; hits: MstRiskHit[] }> {
  const uniqueIds = opts.partyIds ? [...new Set(opts.partyIds)] : null;
  if (uniqueIds && uniqueIds.length === 0) {
    return { byRequestedPartyId: new Map(), hits: [] };
  }
  const limit = opts.limit ?? (uniqueIds ? uniqueIds.length : ENRICHMENT_PREVIEW_MAX_PARTIES);

  const { rows: orgRows } = uniqueIds
    ? await sql<RawMstPartyRow>`
        SELECT DISTINCT ON (u.req_id)
          u.req_id AS requested_party_id,
          org.id AS org_party_id,
          org.name AS org_party_name,
          org.version AS org_party_version,
          org.tax_code AS org_tax_code,
          org.address AS org_address,
          EXISTS (
            SELECT 1 FROM ludy_crm.deal d
            JOIN ludy_crm.pipeline_stage st ON st.org_id = d.org_id AND st.id = d.stage_id
            WHERE d.org_id = ${ctx.orgId}::uuid
              AND st.kind = 'open'
              AND (
                d.party_id = org.id
                OR EXISTS (
                  SELECT 1 FROM ludy_kernel.party emp
                  WHERE emp.org_id = ${ctx.orgId}::uuid
                    AND emp.company_id = org.id
                    AND emp.duplicate_of IS NULL
                    AND emp.erased_at IS NULL
                    AND d.party_id = emp.id
                )
              )
          ) AS has_open_deal,
          EXISTS (
            SELECT 1 FROM ludy_crm.quote q
            WHERE q.org_id = ${ctx.orgId}::uuid
              AND q.status = 'sent'
              AND (
                q.party_id = org.id
                OR EXISTS (
                  SELECT 1 FROM ludy_kernel.party emp
                  WHERE emp.org_id = ${ctx.orgId}::uuid
                    AND emp.company_id = org.id
                    AND emp.duplicate_of IS NULL
                    AND emp.erased_at IS NULL
                    AND q.party_id = emp.id
                )
              )
          ) AS has_sent_quote,
          (
            SELECT d.id FROM ludy_crm.deal d
            JOIN ludy_crm.pipeline_stage st ON st.org_id = d.org_id AND st.id = d.stage_id
            WHERE d.org_id = ${ctx.orgId}::uuid
              AND (
                d.party_id = k.id
                OR (
                  k.kind = 'organization'
                  AND EXISTS (
                    SELECT 1 FROM ludy_kernel.party emp
                    WHERE emp.org_id = ${ctx.orgId}::uuid
                      AND emp.company_id = k.id
                      AND emp.duplicate_of IS NULL
                      AND emp.erased_at IS NULL
                      AND d.party_id = emp.id
                  )
                )
              )
            ORDER BY CASE WHEN st.kind = 'open' THEN 0 ELSE 1 END ASC, d.updated_at DESC, d.id DESC
            LIMIT 1
          ) AS latest_deal_id,
          (
            SELECT q.id FROM ludy_crm.quote q
            WHERE q.org_id = ${ctx.orgId}::uuid
              AND q.status = 'sent'
              AND (
                q.party_id = k.id
                OR (
                  k.kind = 'organization'
                  AND EXISTS (
                    SELECT 1 FROM ludy_kernel.party emp
                    WHERE emp.org_id = ${ctx.orgId}::uuid
                      AND emp.company_id = k.id
                      AND emp.duplicate_of IS NULL
                      AND emp.erased_at IS NULL
                      AND q.party_id = emp.id
                  )
                )
              )
            ORDER BY coalesce(q.sent_at, q.created_at) DESC, q.id DESC
            LIMIT 1
          ) AS latest_quote_id
        FROM pg_catalog.unnest(${uniqueIds}::uuid[]) AS u(req_id)
        JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.id = u.req_id
        JOIN ludy_kernel.party k ON k.org_id = p.org_id AND k.id = coalesce(p.duplicate_of, p.id) AND k.duplicate_of IS NULL
        LEFT JOIN ludy_kernel.party co ON co.org_id = k.org_id AND co.id = k.company_id
        LEFT JOIN ludy_kernel.party co_kept ON co_kept.org_id = k.org_id AND co_kept.id = coalesce(co.duplicate_of, co.id) AND co_kept.duplicate_of IS NULL
        JOIN ludy_kernel.party org ON org.org_id = k.org_id AND org.id = CASE
          WHEN k.kind = 'organization' THEN k.id
          WHEN ${Boolean(opts.includePersonCompany)}::boolean THEN co_kept.id
          ELSE NULL::uuid
        END
        WHERE p.erased_at IS NULL
          AND p.name <> ${ERASED_PARTY_NAME}
          AND k.erased_at IS NULL
          AND k.name <> ${ERASED_PARTY_NAME}
          AND (co.id IS NULL OR (co.erased_at IS NULL AND co.name <> ${ERASED_PARTY_NAME}))
          AND org.kind = 'organization'
          AND org.duplicate_of IS NULL
          AND org.erased_at IS NULL
          AND org.name <> ${ERASED_PARTY_NAME}
          AND org.tax_code IS NOT NULL
          AND pg_catalog.btrim(org.tax_code) <> ''
          AND NOT EXISTS (
            SELECT 1 FROM ludy_kernel.contact_point cp_erased
            WHERE cp_erased.org_id = k.org_id
              AND cp_erased.party_id IN (p.id, k.id, org.id)
              AND cp_erased.erased_at IS NOT NULL
          )
        ORDER BY u.req_id
      `.execute(ctx.trx)
    : await sql<RawMstPartyRow>`
        SELECT
          org.id AS requested_party_id,
          org.id AS org_party_id,
          org.name AS org_party_name,
          org.version AS org_party_version,
          org.tax_code AS org_tax_code,
          org.address AS org_address,
          EXISTS (
            SELECT 1 FROM ludy_crm.deal d
            JOIN ludy_crm.pipeline_stage st ON st.org_id = d.org_id AND st.id = d.stage_id
            WHERE d.org_id = ${ctx.orgId}::uuid
              AND st.kind = 'open'
              AND (
                d.party_id = org.id
                OR EXISTS (
                  SELECT 1 FROM ludy_kernel.party emp
                  WHERE emp.org_id = ${ctx.orgId}::uuid
                    AND emp.company_id = org.id
                    AND emp.duplicate_of IS NULL
                    AND emp.erased_at IS NULL
                    AND d.party_id = emp.id
                )
              )
          ) AS has_open_deal,
          EXISTS (
            SELECT 1 FROM ludy_crm.quote q
            WHERE q.org_id = ${ctx.orgId}::uuid
              AND q.status = 'sent'
              AND (
                q.party_id = org.id
                OR EXISTS (
                  SELECT 1 FROM ludy_kernel.party emp
                  WHERE emp.org_id = ${ctx.orgId}::uuid
                    AND emp.company_id = org.id
                    AND emp.duplicate_of IS NULL
                    AND emp.erased_at IS NULL
                    AND q.party_id = emp.id
                )
              )
          ) AS has_sent_quote,
          (
            SELECT d.id FROM ludy_crm.deal d
            JOIN ludy_crm.pipeline_stage st ON st.org_id = d.org_id AND st.id = d.stage_id
            WHERE d.org_id = ${ctx.orgId}::uuid
              AND (
                d.party_id = org.id
                OR EXISTS (
                  SELECT 1 FROM ludy_kernel.party emp
                  WHERE emp.org_id = ${ctx.orgId}::uuid
                    AND emp.company_id = org.id
                    AND emp.duplicate_of IS NULL
                    AND emp.erased_at IS NULL
                    AND d.party_id = emp.id
                )
              )
            ORDER BY CASE WHEN st.kind = 'open' THEN 0 ELSE 1 END ASC, d.updated_at DESC, d.id DESC
            LIMIT 1
          ) AS latest_deal_id,
          (
            SELECT q.id FROM ludy_crm.quote q
            WHERE q.org_id = ${ctx.orgId}::uuid
              AND q.status = 'sent'
              AND (
                q.party_id = org.id
                OR EXISTS (
                  SELECT 1 FROM ludy_kernel.party emp
                  WHERE emp.org_id = ${ctx.orgId}::uuid
                    AND emp.company_id = org.id
                    AND emp.duplicate_of IS NULL
                    AND emp.erased_at IS NULL
                    AND q.party_id = emp.id
                )
              )
            ORDER BY coalesce(q.sent_at, q.created_at) DESC, q.id DESC
            LIMIT 1
          ) AS latest_quote_id
        FROM ludy_kernel.party org
        WHERE org.org_id = ${ctx.orgId}::uuid
          AND org.kind = 'organization'
          AND org.duplicate_of IS NULL
          AND org.erased_at IS NULL
          AND org.name <> ${ERASED_PARTY_NAME}
          AND org.tax_code IS NOT NULL
          AND pg_catalog.btrim(org.tax_code) <> ''
          AND EXISTS (
            SELECT 1 FROM ludy_kernel.tax_lookup_cache tlc
            WHERE tlc.org_id = org.org_id
              AND tlc.tax_code = pg_catalog.regexp_replace(pg_catalog.btrim(org.tax_code), '\s+', '', 'g')
              AND tlc.found = true
              AND tlc.expires_at > pg_catalog.now()
          )
          AND NOT EXISTS (
            SELECT 1 FROM ludy_kernel.contact_point cp_erased
            WHERE cp_erased.org_id = org.org_id
              AND cp_erased.party_id = org.id
              AND cp_erased.erased_at IS NOT NULL
          )
        ORDER BY has_open_deal DESC, has_sent_quote DESC, org.updated_at DESC, org.id DESC
        LIMIT ${ORG_MST_SCAN_CAP}
      `.execute(ctx.trx);

  const enterpriseCodes = [
    ...new Set(
      orgRows
        .map((r) => normalizeTaxCode(r.org_tax_code ?? ''))
        .filter((code): code is string => isEnterpriseTaxCode(code)),
    ),
  ];

  const byRequestedPartyId = new Map<string, MstRiskHit>();
  if (enterpriseCodes.length === 0) {
    return { byRequestedPartyId, hits: [] };
  }

  const { rows: cacheRows } = await sql<RawTaxCacheRow>`
    SELECT t.id, t.tax_code, t.found, t.name, t.address, t.status_text, t.fetched_at, t.updated_at
    FROM ludy_kernel.tax_lookup_cache t
    WHERE t.org_id = ${ctx.orgId}::uuid
      AND t.tax_code = ANY(${enterpriseCodes}::text[])
      AND t.found = true
      AND t.expires_at > pg_catalog.now()
  `.execute(ctx.trx);

  const cacheByCode = new Map<string, RawTaxCacheRow>();
  for (const row of cacheRows) {
    if (isHouseholdTaxLookupResult({ name: row.name, statusText: row.status_text })) continue;
    cacheByCode.set(row.tax_code, row);
  }

  const hits: MstRiskHit[] = [];
  const seenOrgIds = new Set<string>();

  for (const row of orgRows) {
    const taxCode = normalizeTaxCode(row.org_tax_code ?? '');
    if (!isEnterpriseTaxCode(taxCode)) continue;
    const cached = cacheByCode.get(taxCode);
    if (!cached) continue;

    const mstStatus = classifyMstOperatingStatus(cached.status_text);
    const registeredAddress = cached.address?.trim() ? cached.address.trim().slice(0, 500) : null;
    const addressDrifted = hasMstAddressDrift(row.org_address, registeredAddress);

    if (!isMstRiskStatus(mstStatus) && !addressDrifted) continue;

    const hit: MstRiskHit = {
      cacheId: cached.id,
      latestQuoteId: row.latest_quote_id,
      warning: {
        partyId: row.org_party_id,
        partyKind: 'organization',
        partyName: row.org_party_name,
        partyVersion: row.org_party_version,
        taxCode,
        cacheId: cached.id,
        mstStatus,
        statusText: cached.status_text ? cached.status_text.slice(0, 200) : null,
        storedAddress: row.org_address ? row.org_address.slice(0, 500) : null,
        registeredAddress,
        addressDrifted,
        fetchedAt: iso(cached.fetched_at ?? cached.updated_at),
        hasOpenDeal: row.has_open_deal,
        hasSentQuote: row.has_sent_quote,
        latestDealId: row.latest_deal_id,
      },
    };
    byRequestedPartyId.set(row.requested_party_id, hit);
    if (!seenOrgIds.has(row.org_party_id)) {
      seenOrgIds.add(row.org_party_id);
      hits.push(hit);
    }
  }

  hits.sort((a, b) => {
    const aActive = a.warning.hasOpenDeal || a.warning.hasSentQuote ? 0 : 1;
    const bActive = b.warning.hasOpenDeal || b.warning.hasSentQuote ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    const aStatusRisk = isMstRiskStatus(a.warning.mstStatus) ? 0 : 1;
    const bStatusRisk = isMstRiskStatus(b.warning.mstStatus) ? 0 : 1;
    if (aStatusRisk !== bStatusRisk) return aStatusRisk - bStatusRisk;
    return Date.parse(b.warning.fetchedAt) - Date.parse(a.warning.fetchedAt);
  });

  return {
    byRequestedPartyId,
    hits: uniqueIds ? hits : hits.slice(0, limit),
  };
}

async function loadUncachedMstMonitorOrgs(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  limit = HYGIENE_LIVE_MST_CAP,
): Promise<UncachedMstMonitorParty[]> {
  const { rows } = await sql<{
    id: string;
    name: string;
    version: number;
    tax_code: string;
    address: string | null;
    verified_at: Date | string | null;
    has_open_deal: boolean;
    has_sent_quote: boolean;
  }>`
    SELECT
      p.id,
      p.name,
      p.version,
      p.tax_code,
      p.address,
      p.verified_at,
      EXISTS (
        SELECT 1 FROM ludy_crm.deal d
        JOIN ludy_crm.pipeline_stage st ON st.org_id = d.org_id AND st.id = d.stage_id
        WHERE d.org_id = p.org_id AND st.kind = 'open' AND (
          d.party_id = p.id
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.party emp
            WHERE emp.org_id = p.org_id AND emp.company_id = p.id
              AND emp.duplicate_of IS NULL AND emp.erased_at IS NULL AND d.party_id = emp.id
          )
        )
      ) AS has_open_deal,
      EXISTS (
        SELECT 1 FROM ludy_crm.quote q
        WHERE q.org_id = p.org_id AND q.status = 'sent' AND q.party_id = p.id
      ) AS has_sent_quote
    FROM ludy_kernel.party p
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.kind = 'organization'
      AND p.duplicate_of IS NULL
      AND p.erased_at IS NULL
      AND p.name <> ${ERASED_PARTY_NAME}
      AND p.tax_code IS NOT NULL
      AND pg_catalog.btrim(p.tax_code) <> ''
      AND NOT EXISTS (
        SELECT 1 FROM ludy_kernel.contact_point cp_erased
        WHERE cp_erased.org_id = p.org_id
          AND cp_erased.party_id = p.id
          AND cp_erased.erased_at IS NOT NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM ludy_kernel.tax_lookup_cache tlc
        WHERE tlc.org_id = p.org_id
          AND tlc.tax_code = pg_catalog.regexp_replace(pg_catalog.btrim(p.tax_code), '\s+', '', 'g')
          AND tlc.expires_at > pg_catalog.now()
      )
    ORDER BY has_open_deal DESC, has_sent_quote DESC, p.updated_at DESC, p.id DESC
    LIMIT ${limit * 2}
  `.execute(ctx.trx);

  const out: UncachedMstMonitorParty[] = [];
  for (const r of rows) {
    const normTax = normalizeTaxCode(r.tax_code);
    if (!isEnterpriseTaxCode(normTax)) continue;
    out.push({
      partyId: r.id,
      partyName: r.name,
      partyVersion: r.version,
      taxCode: normTax,
      storedAddress: r.address,
      isHumanVerified: r.verified_at !== null,
    });
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * Computes org-scoped E1 + E2 risk shield summary plus uncached B2B MST lookup candidates (when
 * includeTaxLookup is requested and org switch is enabled). Zero network I/O inside DB tx.
 */
export const enrichmentHygieneCandidates = defineQuery({
  name: 'crm.enrichment.hygiene_candidates',
  input: zCrmHygieneSummaryInput,
  access: ALL,
  handler: async (ctx, input): Promise<HygieneSummaryPrepared> => {
    userOf(ctx.actor);
    const limit = Math.min(Math.max(1, input.limit), ENRICHMENT_PREVIEW_MAX_PARTIES);
    const taxLookupEnabled = await readTaxLookupSwitch(ctx.trx, ctx.orgId);

    const [suppressedHits, mstResult, uncachedTaxLookupParties] = await Promise.all([
      loadEmailSuppressionHits(ctx, { limit }),
      loadMstStatusRisks(ctx, { limit }),
      input.includeTaxLookup && taxLookupEnabled && ctx.role !== 'viewer'
        ? loadUncachedMstMonitorOrgs(ctx, HYGIENE_LIVE_MST_CAP)
        : Promise.resolve<UncachedMstMonitorParty[]>([]),
    ]);

    const bouncedEmails = suppressedHits.map((h) => h.warning);
    const mstRisks = mstResult.hits.map((h) => h.warning);

    const openDealIds = new Set<string>();
    for (const item of bouncedEmails) {
      if (item.hasOpenDeal) openDealIds.add(item.latestDealId ?? item.partyId);
    }
    for (const item of mstRisks) {
      if (item.hasOpenDeal) openDealIds.add(item.latestDealId ?? item.partyId);
    }

    return {
      bouncedEmails,
      mstRisks,
      summary: {
        bouncedCount: bouncedEmails.length,
        mstRiskCount: mstRisks.length,
        mstAddressDriftCount: mstRisks.filter((m) => m.addressDrifted).length,
        impactedOpenDeals: openDealIds.size,
      },
      taxLookupEnabled,
      taxLookupApplied: false,
      taxLookupStopReason: null,
      uncachedTaxLookupParties,
    };
  },
});

const zHygienePartyCoreInput = z.strictObject({
  partyId: zId,
  email: z.string().trim().max(254).optional(),
});

export interface PartyHygieneDbResult extends Omit<CrmPartyHygieneOutput, 'mxStatus'> {
  domainToCheck: string | null;
}

/**
 * Single-party DB hygiene check (suppression + MST risk + domain to probe for optional MX check
 * outside this DB transaction). Never leaks erased or cross-tenant records.
 */
export const contactHygieneDb = defineQuery({
  name: 'crm.contact.hygiene_db',
  input: zHygienePartyCoreInput,
  access: ALL,
  handler: async (ctx, input): Promise<PartyHygieneDbResult> => {
    userOf(ctx.actor);
    const taxLookupEnabled = await readTaxLookupSwitch(ctx.trx, ctx.orgId);

    const row = await sql<{
      canonical_id: string;
      kind: 'person' | 'organization';
      name: string;
      version: number;
      email: string | null;
      erased: boolean;
      has_open_deal: boolean;
      has_sent_quote: boolean;
      latest_deal_id: string | null;
    }>`
      SELECT
        k.id AS canonical_id,
        k.kind,
        k.name,
        k.version,
        coalesce(
          NULLIF(pg_catalog.btrim(k.email), ''),
          (
            SELECT cp.value_norm
            FROM ludy_kernel.contact_point cp
            WHERE cp.org_id = ${ctx.orgId}::uuid
              AND cp.party_id = k.id
              AND cp.kind = 'email'
              AND cp.erased_at IS NULL
              AND cp.value_norm IS NOT NULL
              AND pg_catalog.btrim(cp.value_norm) <> ''
              AND cp.updated_at >= k.updated_at
            ORDER BY cp.verified_at DESC NULLS LAST, cp.updated_at DESC, cp.id DESC
            LIMIT 1
          )
        ) AS email,
        (
          p.erased_at IS NOT NULL
          OR p.name = ${ERASED_PARTY_NAME}
          OR k.erased_at IS NOT NULL
          OR k.name = ${ERASED_PARTY_NAME}
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.contact_point cp_erased
            WHERE cp_erased.org_id = k.org_id
              AND cp_erased.party_id IN (p.id, k.id)
              AND cp_erased.erased_at IS NOT NULL
          )
        ) AS erased,
        EXISTS (
          SELECT 1 FROM ludy_crm.deal d
          JOIN ludy_crm.pipeline_stage st ON st.org_id = d.org_id AND st.id = d.stage_id
          WHERE d.org_id = ${ctx.orgId}::uuid AND st.kind = 'open' AND d.party_id = k.id
        ) AS has_open_deal,
        EXISTS (
          SELECT 1 FROM ludy_crm.quote q
          WHERE q.org_id = ${ctx.orgId}::uuid AND q.status = 'sent' AND q.party_id = k.id
        ) AS has_sent_quote,
        (
          SELECT d.id FROM ludy_crm.deal d
          JOIN ludy_crm.pipeline_stage st ON st.org_id = d.org_id AND st.id = d.stage_id
          WHERE d.org_id = ${ctx.orgId}::uuid AND d.party_id = k.id
          ORDER BY CASE WHEN st.kind = 'open' THEN 0 ELSE 1 END ASC, d.updated_at DESC, d.id DESC
          LIMIT 1
        ) AS latest_deal_id
      FROM ludy_kernel.party p
      JOIN ludy_kernel.party k ON k.org_id = p.org_id AND k.id = coalesce(p.duplicate_of, p.id) AND k.duplicate_of IS NULL
      WHERE p.org_id = ${ctx.orgId}::uuid AND p.id = ${input.partyId}::uuid
    `.execute(ctx.trx);

    const party = row.rows[0];
    if (!party) throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ hoặc công ty này');

    if (party.erased) {
      return {
        partyId: party.canonical_id,
        partyVersion: null,
        emailRisk: null,
        mstRisk: null,
        checkedEmail: null,
        domainToCheck: null,
        taxLookupEnabled,
      };
    }

    const overrideEmail = input.email?.trim() ? input.email.trim().toLowerCase() : null;
    const effectiveEmail = overrideEmail ?? (party.email ? party.email.trim().toLowerCase() : null);

    let emailRisk: EmailRiskWarning | null = null;
    if (overrideEmail) {
      const hit = await checkEmailSuppressionDirect(ctx, overrideEmail);
      if (hit) {
        emailRisk = {
          partyId: party.canonical_id,
          partyKind: party.kind,
          partyName: party.name,
          partyVersion: party.version,
          email: overrideEmail,
          suppressed: true,
          suppressionScope: hit.scope,
          suppressionReason: hit.reason,
          suppressedAt: hit.suppressedAt,
          mxStatus: 'unchecked',
          hasOpenDeal: party.has_open_deal,
          hasSentQuote: party.has_sent_quote,
          latestDealId: party.latest_deal_id,
        };
      }
    } else {
      const hits = await loadEmailSuppressionHits(ctx, { partyIds: [party.canonical_id] });
      emailRisk = hits[0]?.warning ?? null;
    }

    const mstResult = await loadMstStatusRisks(ctx, {
      partyIds: [party.canonical_id],
      includePersonCompany: true,
    });
    const mstRisk = mstResult.byRequestedPartyId.get(party.canonical_id)?.warning ?? null;

    const atIdx = effectiveEmail ? effectiveEmail.lastIndexOf('@') : -1;
    const domainToCheck = atIdx > 0 ? effectiveEmail!.slice(atIdx + 1).trim() || null : null;

    return {
      partyId: party.canonical_id,
      partyVersion: party.version,
      emailRisk,
      mstRisk,
      checkedEmail: effectiveEmail,
      domainToCheck,
      taxLookupEnabled,
    };
  },
});

/**
 * Fast batched hygiene check for Contacts and Deals boards/lists (DB-only, 0 network calls).
 */
export const contactHygieneBatch = defineQuery({
  name: 'crm.contact.hygiene_batch',
  input: zCrmHygieneBatchInput,
  access: ALL,
  handler: async (ctx, input): Promise<CrmHygieneBatchOutput> => {
    userOf(ctx.actor);
    const uniqueIds = [...new Set(input.partyIds)];
    if (uniqueIds.length === 0) return { items: [] };

    const [suppressedHits, mstResult] = await Promise.all([
      loadEmailSuppressionHits(ctx, { partyIds: uniqueIds, limit: uniqueIds.length }),
      loadMstStatusRisks(ctx, { partyIds: uniqueIds, includePersonCompany: true, limit: uniqueIds.length }),
    ]);

    const emailByRequestedId = new Map<string, EmailRiskWarning>();
    // Map back using original party or canonical ID cleanly.
    const { rows: idMappings } = await sql<{ req_id: string; canonical_id: string }>`
      SELECT u.req_id, coalesce(p.duplicate_of, p.id) AS canonical_id
      FROM pg_catalog.unnest(${uniqueIds}::uuid[]) AS u(req_id)
      JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.id = u.req_id
      JOIN ludy_kernel.party k ON k.org_id = p.org_id AND k.id = coalesce(p.duplicate_of, p.id) AND k.duplicate_of IS NULL
      WHERE p.erased_at IS NULL
        AND p.name <> ${ERASED_PARTY_NAME}
        AND k.erased_at IS NULL
        AND k.name <> ${ERASED_PARTY_NAME}
    `.execute(ctx.trx);

    const byCanonical = new Map<string, EmailRiskWarning>();
    for (const hit of suppressedHits) {
      byCanonical.set(hit.warning.partyId, hit.warning);
    }
    for (const m of idMappings) {
      const w = byCanonical.get(m.canonical_id);
      if (w) emailByRequestedId.set(m.req_id, w);
    }

    return {
      items: uniqueIds.map((partyId) => ({
        partyId,
        emailRisk: emailByRequestedId.get(partyId) ?? null,
        mstRisk: mstResult.byRequestedPartyId.get(partyId)?.warning ?? null,
      })),
    };
  },
});

/** Non-MX entrypoint returning DB-only hygiene output for direct module queries in tests. */
export const contactHygiene = defineQuery({
  name: 'crm.contact.hygiene',
  input: zCrmPartyHygieneInput,
  access: ALL,
  handler: async (ctx, input): Promise<CrmPartyHygieneOutput> => {
    const res = await contactHygieneDb.handler(ctx, {
      partyId: input.partyId,
      ...(input.email !== undefined ? { email: input.email } : {}),
    });
    return {
      partyId: res.partyId,
      partyVersion: res.partyVersion,
      emailRisk: res.emailRisk,
      mstRisk: res.mstRisk,
      checkedEmail: res.checkedEmail,
      mxStatus: 'unchecked',
      taxLookupEnabled: res.taxLookupEnabled,
    };
  },
});

export const enrichmentHygiene = defineQuery({
  name: 'crm.enrichment.hygiene',
  input: zCrmHygieneSummaryInput,
  access: ALL,
  handler: async (ctx, input): Promise<CrmHygieneSummaryOutput> => {
    const res = await enrichmentHygieneCandidates.handler(ctx, input);
    return {
      bouncedEmails: res.bouncedEmails,
      mstRisks: res.mstRisks,
      summary: res.summary,
      taxLookupEnabled: res.taxLookupEnabled,
      taxLookupApplied: res.taxLookupApplied,
      taxLookupStopReason: res.taxLookupStopReason,
    };
  },
});

export const hygieneQueries = [
  enrichmentHygieneCandidates,
  enrichmentHygiene,
  contactHygieneDb,
  contactHygiene,
  contactHygieneBatch,
];
