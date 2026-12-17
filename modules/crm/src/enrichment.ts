// SPDX-License-Identifier: AGPL-3.0-only
// CRM Data Enrichment Coverage & PDPL-compliant enricher (#8943):
// - 100% single-tenant (org_id-scoped, RLS enforced); zero cross-tenant pooling, zero third-party personal data.
// - Computes Contact & Company property coverage, match rates, and deal/won attribution via indexed org_id-scoped SQL
//   queries on existing ludy_kernel.party, ludy_kernel.contact_point, and ludy_crm.deal tables (zero migrations).
// - Aggregates lawful enrichment candidates from first-party signals (profile-suggest, company-suggest) and cached
//   Vietnam MST lookups, flagging human-verified (verified_at IS NOT NULL) records.
// - Applies human-selected enrichments strictly through Runtime.execute() (crm.enrichment.apply), refusing silent
//   overwrites of human-verified values unless explicitly confirmed.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  ENRICHMENT_COMPANY_PROPERTIES,
  ENRICHMENT_CONTACT_PROPERTIES,
  ENRICHMENT_PREVIEW_MAX_PARTIES,
  ENRICHMENT_SOURCE_LABEL_MAX,
  PARTY_JOB_TITLE_MAX_LENGTH,
  PARTY_WEBSITE_MAX_LENGTH,
  classifyMstOperatingStatus,
  hasMstAddressDrift,
  isMstRiskStatus,
  normalizePartyJobTitle,
  normalizePartyWebsite,
  normalizeTaxCode,
  zCrmEnrichmentApplyInput,
  zCrmEnrichmentPreviewInput,
  zId,
  type CrmEnrichmentApplyOutput,
  type CrmEnrichmentCandidate,
  type CrmEnrichmentCoverageOutput,
  type EnrichmentField,
  type EnrichmentPropertyCoverage,
  type EnrichmentSource,
} from '@ludy/kernel-contract';
import { isEnterpriseTaxCode, readTaxLookupCacheBatch, readTaxLookupSwitch } from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { emailDomainOf, taxCodesIn } from './company-suggest.ts';
import {
  extractDeterministicSignatureCandidates,
  findSuppressedEmailSet,
  foldCompanyKey,
  type SignatureBookingInput,
  type SignatureMessageInput,
  type SignatureOrgCompanyRef,
  type SignatureQuoteInput,
} from './enrichment-signature.ts';
import {
  extractDeterministicProfileCandidates,
  type ProfileSuggestBooking,
  type ProfileSuggestChannelIdentity,
  type ProfileSuggestMessage,
} from './profile-suggest.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ERASED_PARTY_NAME = 'Đã xóa theo yêu cầu';
const PHONE_PATTERN = /^\+?[0-9 ().-]{3,30}$/;
const EMAIL_MAX_LENGTH = 254;
const ADDRESS_MAX_LENGTH = 500;
const COMPANY_NAME_MAX_LENGTH = 300;
const COVERAGE_KIND_BATCH_CAP = 500;

function isEmpty(value: string | null | undefined): boolean {
  return value === null || value === undefined || value.trim() === '';
}

function pct(part: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((part / total) * 1000) / 10;
}

function cleanOneLine(raw: string, maxLen: number): string | null {
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen).trim() || null;
}

function normalizeEmailValue(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > EMAIL_MAX_LENGTH || trimmed.includes('..') || /\p{Cc}/u.test(raw)) return null;
  return z.email().safeParse(trimmed).success ? trimmed : null;
}

function normalizePhoneValue(raw: string): string | null {
  if (/\p{Cc}/u.test(raw)) return null;
  const value = raw.replace(/\s+/g, ' ').trim();
  if (!value || value.length > 30 || !PHONE_PATTERN.test(value) || !/(?:.*\d){3}/.test(value)) return null;
  return value;
}

function normalizeAddressValue(raw: string): string | null {
  if (/\p{Cc}/u.test(raw.replace(/[\r\n\t]/g, ' '))) return null;
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length > ADDRESS_MAX_LENGTH) return null;
  return cleaned;
}

function domainOfWebsite(website: string | null): string | null {
  if (!website) return null;
  try {
    const host = new URL(website).hostname.toLowerCase();
    return host.startsWith('www.') ? host.slice(4) : host;
  } catch {
    return null;
  }
}

function truncateSourceLabel(raw: string): string {
  const cleaned = cleanOneLine(raw, ENRICHMENT_SOURCE_LABEL_MAX);
  return cleaned ?? '';
}

function mapProfileFieldToEnrichmentField(field: 'email' | 'phone' | 'taxCode' | 'jobTitle' | 'website'): EnrichmentField {
  if (field === 'taxCode') return 'tax_code';
  if (field === 'jobTitle') return 'job_title';
  return field;
}

function mapProfileSourceToEnrichmentSource(
  sourceKind: 'email_sender' | 'whatsapp_sender' | 'conversation_message' | 'booking' | 'dy_signature',
): EnrichmentSource {
  if (sourceKind === 'dy_signature') return 'conversation_message';
  return sourceKind;
}

function canReadAllOrgBookings(ctx: QueryContext): boolean {
  return ctx.role === 'owner' || ctx.role === 'admin';
}

interface BatchPartyRow {
  id: string;
  kind: 'person' | 'organization';
  name: string;
  address: string | null;
  email: string | null;
  phone: string | null;
  tax_code: string | null;
  job_title: string | null;
  website: string | null;
  company_id: string | null;
  verified_at: Date | string | null;
  version: number;
}

interface OrgCompanyRef {
  id: string;
  name: string;
  email: string | null;
  website: string | null;
  tax_code: string | null;
}

export interface UncachedTaxLookupParty {
  partyId: string;
  partyName: string;
  partyVersion: number;
  taxCode: string;
  storedAddress: string | null;
  isHumanVerified: boolean;
}

export interface EnrichmentPreviewQueryResult {
  items: CrmEnrichmentCandidate[];
  partiesScanned: number;
  taxLookupEnabled: boolean;
  uncachedTaxLookupParties: UncachedTaxLookupParty[];
}

export interface EnrichmentAiSourceOutput {
  aiStopped: boolean;
  aiBudgetSpent: boolean;
  wordsAllowed: boolean;
  coverage: CrmEnrichmentCoverageOutput;
}

async function computePreviewBatch(
  ctx: QueryContext,
  options: { kind: 'all' | 'person' | 'organization'; limit: number; includeDriftCheck?: boolean; partyId?: string },
): Promise<EnrichmentPreviewQueryResult> {
  const taxLookupEnabled = await readTaxLookupSwitch(ctx.trx, ctx.orgId);

  const kindFilter =
    options.kind === 'all'
      ? sql`p.kind IN ('person', 'organization')`
      : sql`p.kind = ${options.kind}`;
  const partyIdFilter = options.partyId ? sql`AND p.id = ${options.partyId}::uuid` : sql``;

  const driftMonitorFilter =
    options.includeDriftCheck === true && taxLookupEnabled
      ? sql`OR (
          NULLIF(pg_catalog.btrim(COALESCE(p.tax_code, '')), '') IS NOT NULL
          AND (
            EXISTS (
              SELECT 1 FROM ludy_crm.deal d
              JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
              WHERE d.org_id = p.org_id AND s.kind = 'open' AND (
                d.party_id = p.id
                OR EXISTS (
                  SELECT 1 FROM ludy_kernel.party emp
                  WHERE emp.org_id = p.org_id AND emp.company_id = p.id
                    AND emp.duplicate_of IS NULL AND emp.erased_at IS NULL AND d.party_id = emp.id
                )
              )
            )
            OR EXISTS (
              SELECT 1 FROM ludy_crm.quote q
              WHERE q.org_id = p.org_id AND q.status = 'sent' AND q.party_id = p.id
            )
          )
        )`
      : sql``;

  const missingFilter = sql`(
    (p.kind = 'person' AND (
      NULLIF(pg_catalog.btrim(COALESCE(p.email, '')), '') IS NULL
      OR NULLIF(pg_catalog.btrim(COALESCE(p.phone, '')), '') IS NULL
      OR p.company_id IS NULL
      OR NULLIF(pg_catalog.btrim(COALESCE(p.website, '')), '') IS NULL
      OR NULLIF(pg_catalog.btrim(COALESCE(p.job_title, '')), '') IS NULL
      OR NULLIF(pg_catalog.btrim(COALESCE(p.tax_code, '')), '') IS NULL
      OR NULLIF(pg_catalog.btrim(COALESCE(p.address, '')), '') IS NULL
    ))
    OR (p.kind = 'organization' AND (
      NULLIF(pg_catalog.btrim(COALESCE(p.website, '')), '') IS NULL
      OR NULLIF(pg_catalog.btrim(COALESCE(p.tax_code, '')), '') IS NULL
      OR NULLIF(pg_catalog.btrim(COALESCE(p.address, '')), '') IS NULL
      OR NULLIF(pg_catalog.btrim(COALESCE(p.email, '')), '') IS NULL
      OR NULLIF(pg_catalog.btrim(COALESCE(p.phone, '')), '') IS NULL
      OR (
        NULLIF(pg_catalog.btrim(COALESCE(p.tax_code, '')), '') IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM ludy_kernel.tax_lookup_cache tlc
          WHERE tlc.org_id = p.org_id
            AND tlc.tax_code = pg_catalog.regexp_replace(pg_catalog.btrim(p.tax_code), '\s+', '', 'g')
            AND tlc.found = true
            AND tlc.expires_at > pg_catalog.now()
        )
      )
      ${driftMonitorFilter}
    ))
  )`;

  const { rows: partyRows } = await sql<BatchPartyRow>`
    SELECT p.id, p.kind, p.name, p.address, p.email, p.phone, p.tax_code, p.job_title, p.website, p.company_id, p.verified_at, p.version
    FROM ludy_kernel.party p
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.duplicate_of IS NULL
      AND p.erased_at IS NULL
      AND p.name <> ${ERASED_PARTY_NAME}
      AND ${kindFilter}
      ${partyIdFilter}
      AND ${missingFilter}
      AND NOT EXISTS (
        SELECT 1 FROM ludy_kernel.mail_suppression ms
        WHERE ms.org_id = p.org_id
          AND ms.lifted_at IS NULL
          AND ms.reason = 'erasure'
          AND p.email IS NOT NULL
          AND pg_catalog.btrim(p.email) <> ''
          AND ms.to_hash = ludy_kernel.mail_address_hash(p.email)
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
      p.updated_at DESC,
      p.id DESC
    LIMIT ${options.limit}
  `.execute(ctx.trx);

  if (partyRows.length === 0) {
    return {
      items: [],
      partiesScanned: 0,
      taxLookupEnabled,
      uncachedTaxLookupParties: [],
    };
  }

  const partyIds = partyRows.map((r) => r.id);

  // Resolve duplicate clusters and exclude any canonical party whose cluster has PDPL erasure (party, contact_point, or mail_suppression reason = 'erasure').
  const { rows: clusterRows } = await sql<{ id: string; canonical_id: string; erased: boolean }>`
    SELECT
      p.id,
      COALESCE(p.duplicate_of, p.id) AS canonical_id,
      (
        p.erased_at IS NOT NULL
        OR p.name = ${ERASED_PARTY_NAME}
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.contact_point cp
          WHERE cp.org_id = p.org_id AND cp.party_id = p.id AND cp.erased_at IS NOT NULL
        )
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.mail_suppression ms
          WHERE ms.org_id = p.org_id
            AND ms.lifted_at IS NULL
            AND ms.reason = 'erasure'
            AND (
              (p.email IS NOT NULL AND pg_catalog.btrim(p.email) <> '' AND ms.to_hash = ludy_kernel.mail_address_hash(p.email))
              OR EXISTS (
                SELECT 1 FROM ludy_kernel.contact_point cpe
                WHERE cpe.org_id = p.org_id
                  AND cpe.party_id = p.id
                  AND cpe.kind = 'email'
                  AND ms.to_hash = ludy_kernel.mail_address_hash(cpe.value_norm)
              )
            )
        )
      ) AS erased
    FROM ludy_kernel.party p
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND (p.id = ANY(${partyIds}::uuid[]) OR p.duplicate_of = ANY(${partyIds}::uuid[]))
  `.execute(ctx.trx);

  const erasedCanonicals = new Set<string>();
  const clusterMemberToCanonical = new Map<string, string>();
  for (const row of clusterRows) {
    if (row.erased) erasedCanonicals.add(row.canonical_id);
    clusterMemberToCanonical.set(row.id, row.canonical_id);
  }

  const activeParties = partyRows.filter((p) => !erasedCanonicals.has(p.id));
  if (activeParties.length === 0) {
    return {
      items: [],
      partiesScanned: 0,
      taxLookupEnabled,
      uncachedTaxLookupParties: [],
    };
  }
  const activeIds = activeParties.map((p) => p.id);
  const allLookupIds = [...clusterMemberToCanonical.entries()]
    .filter(([, canon]) => !erasedCanonicals.has(canon))
    .map(([memberId]) => memberId);

  // Verified contact points (email / phone) for human-verified protection flags.
  const { rows: verifiedCpRows } = await sql<{ party_id: string; kind: string }>`
    SELECT cp.party_id, cp.kind
    FROM ludy_kernel.contact_point cp
    WHERE cp.org_id = ${ctx.orgId}::uuid
      AND cp.party_id = ANY(${activeIds}::uuid[])
      AND cp.verified_at IS NOT NULL
      AND cp.erased_at IS NULL
  `.execute(ctx.trx);
  const verifiedCpByParty = new Map<string, Set<string>>();
  for (const row of verifiedCpRows) {
    let set = verifiedCpByParty.get(row.party_id);
    if (!set) {
      set = new Set<string>();
      verifiedCpByParty.set(row.party_id, set);
    }
    set.add(row.kind);
  }

  // Tenant own contact info to exclude from candidate extraction.
  const { rows: tenantRows } = await sql<{
    contact_email: string | null;
    inbound_token: string | null;
    conversation_token: string | null;
  }>`
    SELECT t.contact_email, t.inbound_token, t.conversation_token
    FROM ludy_kernel.tenant t
    WHERE t.org_id = ${ctx.orgId}::uuid
  `.execute(ctx.trx);
  const tenant = tenantRows[0];
  const excludedEmails = tenant?.contact_email ? [tenant.contact_email] : [];
  const ownDomain = emailDomainOf(tenant?.contact_email ?? null);
  const excludedDomains = ownDomain ? [ownDomain] : [];
  const excludedLocalTokens = [tenant?.inbound_token, tenant?.conversation_token].filter((v): v is string => Boolean(v));

  // Batch load person-linked conversations and verified channel identities under caller RLS.
  const { rows: convRows } = await sql<{
    party_id: string;
    id: string;
    kind: string;
    sender_unverified: boolean;
    provider: string;
    external_user_id: string | null;
    erased_at: Date | string | null;
  }>`
    SELECT ranked.party_id, ranked.id, ranked.kind, ranked.sender_unverified, ranked.provider, ranked.external_user_id, ranked.erased_at
    FROM (
      SELECT
        c.party_id,
        c.id,
        c.kind,
        c.sender_unverified,
        ch.provider,
        i.external_user_id,
        i.erased_at,
        ROW_NUMBER() OVER (PARTITION BY c.party_id ORDER BY c.last_inbound_at DESC NULLS LAST, c.last_message_at DESC NULLS LAST, c.id DESC) AS rn
      FROM ludy_kernel.conversation c
      JOIN ludy_kernel.channel_connection ch ON ch.org_id = c.org_id AND ch.id = c.channel_connection_id
      LEFT JOIN ludy_kernel.conversation_identity i ON i.org_id = c.org_id AND i.id = c.identity_id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.party_id = ANY(${allLookupIds}::uuid[])
        AND c.party_linked_by = 'person'
    ) ranked
    WHERE ranked.rn <= 10
  `.execute(ctx.trx);

  const identitiesByParty = new Map<string, ProfileSuggestChannelIdentity[]>();
  for (const c of convRows) {
    if (c.erased_at !== null || !c.external_user_id) continue;
    const canonId = clusterMemberToCanonical.get(c.party_id) ?? c.party_id;
    let list = identitiesByParty.get(canonId);
    if (!list) {
      list = [];
      identitiesByParty.set(canonId, list);
    }
    if (c.kind === 'email' && !c.sender_unverified) {
      list.push({ conversationId: c.id, sourceKind: 'email_sender', value: c.external_user_id });
    } else if (c.provider === 'whatsapp') {
      list.push({ conversationId: c.id, sourceKind: 'whatsapp_sender', value: c.external_user_id });
    }
  }

  // Batch load newest inbound messages per party (bounded to 10 per party, under caller RLS and erased-identity guard).
  const { rows: msgRows } = await sql<{
    party_id: string;
    id: string;
    conversation_id: string;
    conversation_kind: string;
    sender_unverified: boolean;
    external_user_id: string | null;
    head: string;
    tail: string;
    body_len: number;
  }>`
    SELECT ranked.party_id, ranked.id, ranked.conversation_id, ranked.conversation_kind, ranked.sender_unverified, ranked.external_user_id, ranked.head, ranked.tail, ranked.body_len
    FROM (
      SELECT
        c.party_id,
        m.id,
        m.conversation_id,
        c.kind AS conversation_kind,
        c.sender_unverified,
        i.external_user_id,
        pg_catalog.left(COALESCE(m.body, ''), 6000) AS head,
        pg_catalog.right(COALESCE(m.body, ''), 2000) AS tail,
        pg_catalog.char_length(COALESCE(m.body, ''))::int AS body_len,
        ROW_NUMBER() OVER (PARTITION BY c.party_id ORDER BY m.sent_at DESC, m.id DESC) AS rn
      FROM ludy_kernel.conversation_message m
      JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
      LEFT JOIN ludy_kernel.conversation_identity i ON i.org_id = c.org_id AND i.id = c.identity_id
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.party_id = ANY(${allLookupIds}::uuid[])
        AND c.party_linked_by = 'person'
        AND (i.id IS NULL OR i.erased_at IS NULL)
        AND m.direction = 'in'
        AND m.platform_removed_at IS NULL
        AND m.hidden_at IS NULL
        AND COALESCE(m.body, '') <> ''
    ) ranked
    WHERE ranked.rn <= 10
  `.execute(ctx.trx);

  const messagesByParty = new Map<string, ProfileSuggestMessage[]>();
  const sigMessagesByParty = new Map<string, SignatureMessageInput[]>();
  for (const m of msgRows) {
    const canonId = clusterMemberToCanonical.get(m.party_id) ?? m.party_id;
    let list = messagesByParty.get(canonId);
    if (!list) {
      list = [];
      messagesByParty.set(canonId, list);
    }
    list.push({
      id: m.id,
      conversationId: m.conversation_id,
      head: m.head.slice(0, 2000),
      tail: m.body_len > 2000 ? m.tail.slice(-1500) : '',
    });

    let sigList = sigMessagesByParty.get(canonId);
    if (!sigList) {
      sigList = [];
      sigMessagesByParty.set(canonId, sigList);
    }
    sigList.push({
      id: m.id,
      conversationId: m.conversation_id,
      conversationKind: m.conversation_kind,
      senderUnverified: m.sender_unverified,
      externalUserId: m.external_user_id,
      body: m.body_len > 6000 ? `${m.head}\n${m.tail}` : m.head,
    });
  }

  // Batch load confirmed bookings visible to the caller (matching modules/crm/src/bookings.ts loadBookings scope)
  // and org-owned quotes (accepted, sent, draft) for signature/document contact extraction (#9547).
  const userId = ctx.actor.type === 'user' ? ctx.actor.userId : null;
  const bookingAccessFilter = canReadAllOrgBookings(ctx)
    ? sql`true`
    : userId !== null
      ? sql`(
          et.host_user_id = ${userId}::uuid
          OR ev.user_id = ${userId}::uuid
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.calendar_event h
            WHERE h.org_id = b.org_id AND h.id = ANY(b.hold_event_ids) AND h.user_id = ${userId}::uuid
          )
        )`
      : sql`false`;

  const [{ rows: bookingRows }, { rows: quoteRows }] = await Promise.all([
    sql<{
      party_id: string;
      id: string;
      title: string;
      visitor_name: string | null;
      email: string | null;
      phone: string | null;
      note: string | null;
    }>`
      SELECT ranked.party_id, ranked.id, ranked.title, ranked.visitor_name, ranked.email, ranked.phone, ranked.note
      FROM (
        SELECT
          b.party_id,
          b.id,
          et.title,
          b.visitor_name,
          b.email,
          b.phone,
          b.note,
          ROW_NUMBER() OVER (PARTITION BY b.party_id ORDER BY b.starts_at DESC, b.id DESC) AS rn
        FROM ludy_crm.booking b
        JOIN ludy_crm.event_type et ON et.org_id = b.org_id AND et.id = b.event_type_id
        LEFT JOIN ludy_kernel.calendar_event ev ON ev.org_id = b.org_id AND ev.id = b.calendar_event_id
        WHERE b.org_id = ${ctx.orgId}::uuid
          AND b.party_id = ANY(${allLookupIds}::uuid[])
          AND b.party_unverified = false
          AND b.status = 'confirmed'
          AND ${bookingAccessFilter}
      ) ranked
      WHERE ranked.rn <= 5
    `.execute(ctx.trx),
    sql<{
      party_id: string;
      id: string;
      number: string | null;
      status: string;
      buyer_name: string | null;
      buyer_tax_code: string | null;
      buyer_address: string | null;
      buyer_email: string | null;
      remarks: string | null;
    }>`
      SELECT ranked.party_id, ranked.id, ranked.number, ranked.status, ranked.buyer_name, ranked.buyer_tax_code, ranked.buyer_address, ranked.buyer_email, ranked.remarks
      FROM (
        SELECT
          q.party_id,
          q.id,
          q.number,
          q.status,
          q.buyer_name,
          q.buyer_tax_code,
          q.buyer_address,
          q.buyer_email,
          q.remarks,
          ROW_NUMBER() OVER (
            PARTITION BY q.party_id
            ORDER BY CASE WHEN q.status = 'accepted' THEN 0 WHEN q.status = 'sent' THEN 1 ELSE 2 END, q.updated_at DESC, q.id DESC
          ) AS rn
        FROM ludy_crm.quote q
        WHERE q.org_id = ${ctx.orgId}::uuid
          AND q.party_id = ANY(${allLookupIds}::uuid[])
          AND q.status IN ('accepted', 'sent', 'draft')
      ) ranked
      WHERE ranked.rn <= 3
    `.execute(ctx.trx),
  ]);

  const bookingsByParty = new Map<string, ProfileSuggestBooking[]>();
  const sigBookingsByParty = new Map<string, SignatureBookingInput[]>();
  for (const b of bookingRows) {
    const canonId = clusterMemberToCanonical.get(b.party_id) ?? b.party_id;
    let list = bookingsByParty.get(canonId);
    if (!list) {
      list = [];
      bookingsByParty.set(canonId, list);
    }
    list.push({
      id: b.id,
      title: b.title,
      email: b.email,
      phone: b.phone,
      note: b.note,
    });

    let sigList = sigBookingsByParty.get(canonId);
    if (!sigList) {
      sigList = [];
      sigBookingsByParty.set(canonId, sigList);
    }
    sigList.push({
      id: b.id,
      title: b.title,
      visitorName: b.visitor_name,
      email: b.email,
      phone: b.phone,
      note: b.note,
    });
  }

  const sigQuotesByParty = new Map<string, SignatureQuoteInput[]>();
  for (const q of quoteRows) {
    const canonId = clusterMemberToCanonical.get(q.party_id) ?? q.party_id;
    let sigList = sigQuotesByParty.get(canonId);
    if (!sigList) {
      sigList = [];
      sigQuotesByParty.set(canonId, sigList);
    }
    sigList.push({
      id: q.id,
      number: q.number,
      status: q.status,
      buyerName: q.buyer_name,
      buyerTaxCode: q.buyer_tax_code,
      buyerAddress: q.buyer_address,
      buyerEmail: q.buyer_email,
      remarks: q.remarks,
    });
  }

  // Load org companies for person -> company matching (email domain, MST, and signature company names).
  const hasPersonsMissingCompany = activeParties.some((p) => p.kind === 'person' && p.company_id === null);
  const companiesByDomain = new Map<string, OrgCompanyRef>();
  const companiesByTaxBase = new Map<string, OrgCompanyRef>();
  const sigOrgCompanies: SignatureOrgCompanyRef[] = [];
  if (hasPersonsMissingCompany) {
    const { rows: orgCompanies } = await sql<OrgCompanyRef>`
      SELECT p.id, p.name, p.email, p.website, p.tax_code
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.kind = 'organization'
        AND p.duplicate_of IS NULL
        AND p.erased_at IS NULL
        AND p.name <> ${ERASED_PARTY_NAME}
      ORDER BY p.name ASC, p.id ASC
      LIMIT 500
    `.execute(ctx.trx);

    for (const company of orgCompanies) {
      sigOrgCompanies.push({
        id: company.id,
        name: company.name,
        email: company.email,
        website: company.website,
        taxCode: company.tax_code,
      });
      const eDomain = emailDomainOf(company.email);
      if (eDomain && !companiesByDomain.has(eDomain)) {
        companiesByDomain.set(eDomain, company);
      }
      const wDomain = domainOfWebsite(company.website);
      if (wDomain && !companiesByDomain.has(wDomain)) {
        companiesByDomain.set(wDomain, company);
      }
      const normTax = company.tax_code ? normalizeTaxCode(company.tax_code) : null;
      if (isEnterpriseTaxCode(normTax)) {
        const base = normTax.slice(0, 10);
        if (!companiesByTaxBase.has(base)) {
          companiesByTaxBase.set(base, company);
        }
      }
    }
  }

  // Load taken tax codes in the org when any party is missing a tax code, plus suppressed email hashes across sources.
  const takenTaxCodes = new Set<string>();
  if (activeParties.some((p) => isEmpty(p.tax_code))) {
    const { rows: taxRows } = await sql<{ tax_code: string }>`
      SELECT p.tax_code
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.tax_code IS NOT NULL
        AND pg_catalog.btrim(p.tax_code) <> ''
    `.execute(ctx.trx);
    for (const row of taxRows) {
      const norm = normalizeTaxCode(row.tax_code);
      if (norm) takenTaxCodes.add(norm);
    }
  }

  const candidateEmailsToCheck = new Set<string>();
  const collectEmailsFromText = (text: string | null | undefined) => {
    if (!text) return;
    for (const match of text.matchAll(/[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)) {
      candidateEmailsToCheck.add(match[0].toLowerCase());
    }
  };
  for (const ids of identitiesByParty.values()) {
    for (const i of ids) {
      if (i.sourceKind === 'email_sender') collectEmailsFromText(i.value);
    }
  }
  for (const msgs of sigMessagesByParty.values()) {
    for (const m of msgs) {
      collectEmailsFromText(m.externalUserId);
      collectEmailsFromText(m.body);
    }
  }
  for (const quotes of sigQuotesByParty.values()) {
    for (const q of quotes) {
      collectEmailsFromText(q.buyerEmail);
      collectEmailsFromText(q.remarks);
    }
  }
  for (const bookings of sigBookingsByParty.values()) {
    for (const b of bookings) {
      collectEmailsFromText(b.email);
      collectEmailsFromText(b.note);
    }
  }
  const suppressedEmails =
    candidateEmailsToCheck.size > 0
      ? await findSuppressedEmailSet(ctx, [...candidateEmailsToCheck])
      : new Set<string>();
  const effectiveExcludedEmails = [...new Set([...excludedEmails, ...suppressedEmails])];

  // Load cached Vietnam MST lookup entries for B2B organizations (both missing address and address drift monitor).
  const orgsWithEnterpriseTax = activeParties.filter(
    (p) => p.kind === 'organization' && isEnterpriseTaxCode(normalizeTaxCode(p.tax_code ?? '')),
  );
  const mstCodes = orgsWithEnterpriseTax
    .map((p) => normalizeTaxCode(p.tax_code ?? ''))
    .filter(isEnterpriseTaxCode);
  const taxCache = await readTaxLookupCacheBatch(ctx.trx, ctx.orgId, mstCodes);

  const items: CrmEnrichmentCandidate[] = [];
  const uncachedTaxLookupParties: UncachedTaxLookupParty[] = [];

  for (const party of activeParties) {
    const verifiedKinds = verifiedCpByParty.get(party.id);
    const isFieldHumanVerified = (field: EnrichmentField): boolean => {
      if (party.verified_at !== null) return true;
      if (field === 'email' && verifiedKinds?.has('email')) return true;
      if (field === 'phone' && verifiedKinds?.has('phone')) return true;
      return false;
    };

    const currentFieldValue = (field: EnrichmentField): string | null => {
      switch (field) {
        case 'email':
          return party.email;
        case 'phone':
          return party.phone;
        case 'company':
          return party.company_id;
        case 'job_title':
          return party.job_title;
        case 'tax_code':
          return party.tax_code;
        case 'address':
          return party.address;
        case 'website':
          return party.website;
      }
    };

    const seenFields = new Set<EnrichmentField>();
    const pushCandidate = (candidate: Omit<CrmEnrichmentCandidate, 'id' | 'partyId' | 'partyKind' | 'partyName' | 'partyVersion' | 'currentValue' | 'isHumanVerified' | 'tainted'>) => {
      if (seenFields.has(candidate.field)) return;
      if (candidate.field === 'tax_code') {
        const normTax = normalizeTaxCode(candidate.proposedValue);
        if (!normTax || takenTaxCodes.has(normTax)) return;
        // Reserve emitted MST across the preview batch so batch apply never hits party_tax_code_uq.
        takenTaxCodes.add(normTax);
      }
      seenFields.add(candidate.field);
      items.push({
        id: `${party.id}:${candidate.field}:${candidate.source}`,
        partyId: party.id,
        partyKind: party.kind,
        partyName: party.name,
        partyVersion: party.version,
        field: candidate.field,
        source: candidate.source,
        sourceLabel: truncateSourceLabel(candidate.sourceLabel),
        currentValue: currentFieldValue(candidate.field),
        proposedValue: candidate.proposedValue,
        ...(candidate.proposedLabel !== undefined ? { proposedLabel: candidate.proposedLabel } : {}),
        ...(candidate.createCompany === true ? { createCompany: true } : {}),
        isHumanVerified: isFieldHumanVerified(candidate.field),
        tainted: true,
      });
    };

    // 1. First-party profile suggestions (verified channel identities, confirmed bookings, inbound messages).
    const profileResult = extractDeterministicProfileCandidates({
      party: {
        id: party.id,
        kind: party.kind,
        name: party.name,
        address: party.address,
        email: party.email,
        phone: party.phone,
        taxCode: party.tax_code,
        jobTitle: party.job_title,
        website: party.website,
        hasCompany: party.company_id !== null,
        version: party.version,
      },
      channelIdentities: identitiesByParty.get(party.id) ?? [],
      bookings: bookingsByParty.get(party.id) ?? [],
      messages: messagesByParty.get(party.id) ?? [],
      excludedEmails: effectiveExcludedEmails,
      excludedDomains,
      excludedLocalTokens,
    });

    // Tier 1: verified email / WhatsApp sender channel identities take precedence.
    const deferredProfileFields: typeof profileResult.fields = [];
    for (const f of profileResult.fields) {
      if (f.sourceKind === 'email_sender' || f.sourceKind === 'whatsapp_sender') {
        const mappedField = mapProfileFieldToEnrichmentField(f.field);
        if (mappedField === 'email' && suppressedEmails.has(f.value.trim().toLowerCase())) continue;
        pushCandidate({
          field: mappedField,
          source: mapProfileSourceToEnrichmentSource(f.sourceKind),
          sourceLabel: f.excerpt || f.value,
          proposedValue: f.value,
        });
      } else {
        deferredProfileFields.push(f);
      }
    }

    // 2. First-party company suggestion for persons missing company_id (tax code / domain -> existing company).
    if (party.kind === 'person' && party.company_id === null) {
      const msgs = messagesByParty.get(party.id) ?? [];
      let matchedCompany: { company: OrgCompanyRef; source: EnrichmentSource; label: string } | null = null;
      for (const m of msgs) {
        const codes = taxCodesIn(`${m.head}\n${m.tail}`);
        for (const code of codes) {
          const hit = companiesByTaxBase.get(code.slice(0, 10));
          if (hit) {
            matchedCompany = { company: hit, source: 'company_tax_code', label: `MST ${code}` };
            break;
          }
        }
        if (matchedCompany) break;
      }

      if (!matchedCompany) {
        const personDomain = emailDomainOf(party.email);
        if (personDomain && !excludedDomains.includes(personDomain)) {
          const hit = companiesByDomain.get(personDomain);
          if (hit) {
            matchedCompany = { company: hit, source: 'company_domain', label: personDomain };
          }
        }
      }

      if (matchedCompany) {
        pushCandidate({
          field: 'company',
          source: matchedCompany.source,
          sourceLabel: matchedCompany.label,
          proposedValue: matchedCompany.company.id,
          proposedLabel: matchedCompany.company.name,
        });
      }
    }

    // 3. Organization corporate email -> website derivation (first-party domain signal).
    if (party.kind === 'organization' && isEmpty(party.website) && !seenFields.has('website')) {
      const orgDomain = emailDomainOf(party.email);
      if (orgDomain && !excludedDomains.includes(orgDomain)) {
        const site = normalizePartyWebsite(`https://${orgDomain}`);
        if (site) {
          pushCandidate({
            field: 'website',
            source: 'company_domain',
            sourceLabel: orgDomain,
            proposedValue: site,
          });
        }
      }
    }

    // 4. Cached Vietnam MST lookup for B2B organizations (runs before document/signature address so authoritative registry wins).
    let pendingUncachedMst: UncachedTaxLookupParty | null = null;
    if (party.kind === 'organization') {
      const normTax = normalizeTaxCode(party.tax_code ?? '');
      if (isEnterpriseTaxCode(normTax)) {
        const cached = taxCache.get(normTax);
        if (cached) {
          if (cached.found && cached.address) {
            const addr = normalizeAddressValue(cached.address);
            if (addr && (isEmpty(party.address) || hasMstAddressDrift(party.address, addr))) {
              const mstStatus = classifyMstOperatingStatus(cached.statusText);
              const label =
                isMstRiskStatus(mstStatus) && cached.statusText
                  ? `MST ${normTax} · ${cached.statusText}`
                  : `MST ${normTax}`;
              pushCandidate({
                field: 'address',
                source: 'vietnam_mst_lookup',
                sourceLabel: label,
                proposedValue: addr,
              });
            }
          }
        } else if (taxLookupEnabled && (isEmpty(party.address) || options.includeDriftCheck === true)) {
          pendingUncachedMst = {
            partyId: party.id,
            partyName: party.name,
            partyVersion: party.version,
            taxCode: normTax,
            storedAddress: party.address,
            isHumanVerified: isFieldHumanVerified('address'),
          };
        }
      }
    }

    // 5. Structured quotes, confirmed bookings, and VN/EN email signature extraction (#9547).
    const signatureDrafts = extractDeterministicSignatureCandidates({
      party: {
        id: party.id,
        kind: party.kind,
        name: party.name,
        email: party.email,
        phone: party.phone,
        taxCode: party.tax_code,
        jobTitle: party.job_title,
        address: party.address,
        website: party.website,
        companyId: party.company_id,
      },
      messages: sigMessagesByParty.get(party.id) ?? [],
      quotes: sigQuotesByParty.get(party.id) ?? [],
      bookings: sigBookingsByParty.get(party.id) ?? [],
      orgCompanies: sigOrgCompanies,
      takenTaxCodes,
      excludedEmails: effectiveExcludedEmails,
      excludedDomains,
      excludedLocalTokens,
    });

    for (const draft of signatureDrafts) {
      if (draft.field === 'email' && suppressedEmails.has(draft.proposedValue.trim().toLowerCase())) continue;
      pushCandidate({
        field: draft.field,
        source: draft.source,
        sourceLabel: draft.sourceLabel,
        proposedValue: draft.proposedValue,
        ...(draft.proposedLabel !== undefined ? { proposedLabel: draft.proposedLabel } : {}),
        ...(draft.createCompany === true ? { createCompany: true } : {}),
      });
    }

    // 6. Fallback generic profile-suggest fields (bookings & inline conversation messages) for still-empty fields.
    for (const f of deferredProfileFields) {
      const mappedField = mapProfileFieldToEnrichmentField(f.field);
      if (mappedField === 'email' && suppressedEmails.has(f.value.trim().toLowerCase())) continue;
      pushCandidate({
        field: mappedField,
        source: mapProfileSourceToEnrichmentSource(f.sourceKind),
        sourceLabel: f.excerpt || f.value,
        proposedValue: f.value,
      });
    }

    if (pendingUncachedMst && !seenFields.has('address')) {
      uncachedTaxLookupParties.push(pendingUncachedMst);
    }
  }

  return {
    items,
    partiesScanned: activeParties.length,
    taxLookupEnabled,
    uncachedTaxLookupParties,
  };
}

export async function loadEnrichmentCoverage(ctx: QueryContext): Promise<CrmEnrichmentCoverageOutput> {
  const taxLookupEnabled = await readTaxLookupSwitch(ctx.trx, ctx.orgId);

  // 1. Exact org-scoped party counts, per-property fill counts, and deal/won attribution in one indexed query.
  const { rows: aggRows } = await sql<{
    contacts_analyzed: number;
    contacts_email: number;
    contacts_phone: number;
    contacts_company: number;
    contacts_job_title: number;
    contacts_tax_code: number;
    contacts_address: number;
    contacts_website: number;
    companies_analyzed: number;
    companies_website: number;
    companies_tax_code: number;
    companies_address: number;
    companies_email: number;
    companies_phone: number;
    enriched_contacts_qualified: number;
    enriched_contacts_open_deals: number;
    enriched_contacts_won_deals: number;
    enriched_companies_open_deals: number;
    enriched_companies_won_deals: number;
    enriched_total_deals: number;
    enriched_total_won_deals: number;
  }>`
    WITH base AS (
      SELECT
        p.id,
        p.kind,
        (NULLIF(pg_catalog.btrim(COALESCE(p.email, '')), '') IS NOT NULL) AS has_email,
        (NULLIF(pg_catalog.btrim(COALESCE(p.phone, '')), '') IS NOT NULL) AS has_phone,
        (p.company_id IS NOT NULL) AS has_company,
        (NULLIF(pg_catalog.btrim(COALESCE(p.job_title, '')), '') IS NOT NULL) AS has_job_title,
        (NULLIF(pg_catalog.btrim(COALESCE(p.tax_code, '')), '') IS NOT NULL) AS has_tax_code,
        (NULLIF(pg_catalog.btrim(COALESCE(p.address, '')), '') IS NOT NULL) AS has_address,
        (NULLIF(pg_catalog.btrim(COALESCE(p.website, '')), '') IS NOT NULL) AS has_website,
        (
          p.verified_at IS NOT NULL
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.contact_point cp
            WHERE cp.org_id = p.org_id AND cp.party_id = p.id AND cp.verified_at IS NOT NULL AND cp.erased_at IS NULL
          )
        ) AS is_verified
      FROM ludy_kernel.party p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.duplicate_of IS NULL
        AND p.erased_at IS NULL
        AND p.name <> ${ERASED_PARTY_NAME}
    ),
    classified AS (
      SELECT
        b.*,
        (
          CASE
            WHEN b.kind = 'person' THEN (
              b.is_verified OR (
                (CASE WHEN b.has_email THEN 1 ELSE 0 END)
                + (CASE WHEN b.has_phone THEN 1 ELSE 0 END)
                + (CASE WHEN b.has_company THEN 1 ELSE 0 END)
                + (CASE WHEN b.has_job_title THEN 1 ELSE 0 END)
                + (CASE WHEN b.has_tax_code THEN 1 ELSE 0 END)
                + (CASE WHEN b.has_address THEN 1 ELSE 0 END)
                + (CASE WHEN b.has_website THEN 1 ELSE 0 END)
              ) >= 2
            )
            ELSE (
              b.is_verified OR (
                (CASE WHEN b.has_website THEN 1 ELSE 0 END)
                + (CASE WHEN b.has_tax_code THEN 1 ELSE 0 END)
                + (CASE WHEN b.has_address THEN 1 ELSE 0 END)
                + (CASE WHEN b.has_email THEN 1 ELSE 0 END)
                + (CASE WHEN b.has_phone THEN 1 ELSE 0 END)
              ) >= 2
            )
          END
        ) AS is_enriched,
        EXISTS (
          SELECT 1
          FROM ludy_crm.deal d
          JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
          WHERE d.org_id = ${ctx.orgId}::uuid
            AND s.kind = 'open'
            AND (
              d.party_id = b.id
              OR (
                b.kind = 'organization'
                AND EXISTS (
                  SELECT 1 FROM ludy_kernel.party emp
                  WHERE emp.org_id = ${ctx.orgId}::uuid
                    AND emp.company_id = b.id
                    AND emp.duplicate_of IS NULL
                    AND emp.erased_at IS NULL
                    AND d.party_id = emp.id
                )
              )
            )
        ) AS has_open_deal,
        EXISTS (
          SELECT 1
          FROM ludy_crm.deal d
          JOIN ludy_crm.pipeline_stage s ON s.org_id = d.org_id AND s.id = d.stage_id
          WHERE d.org_id = ${ctx.orgId}::uuid
            AND s.kind = 'won'
            AND (
              d.party_id = b.id
              OR (
                b.kind = 'organization'
                AND EXISTS (
                  SELECT 1 FROM ludy_kernel.party emp
                  WHERE emp.org_id = ${ctx.orgId}::uuid
                    AND emp.company_id = b.id
                    AND emp.duplicate_of IS NULL
                    AND emp.erased_at IS NULL
                    AND d.party_id = emp.id
                )
              )
            )
        ) AS has_won_deal,
        EXISTS (
          SELECT 1
          FROM ludy_crm.booking bk
          WHERE bk.org_id = ${ctx.orgId}::uuid
            AND bk.party_id = b.id
            AND bk.party_unverified = false
            AND bk.status = 'confirmed'
        ) AS has_confirmed_booking
      FROM base b
    )
    SELECT
      COUNT(*) FILTER (WHERE kind = 'person')::int AS contacts_analyzed,
      COUNT(*) FILTER (WHERE kind = 'person' AND has_email)::int AS contacts_email,
      COUNT(*) FILTER (WHERE kind = 'person' AND has_phone)::int AS contacts_phone,
      COUNT(*) FILTER (WHERE kind = 'person' AND has_company)::int AS contacts_company,
      COUNT(*) FILTER (WHERE kind = 'person' AND has_job_title)::int AS contacts_job_title,
      COUNT(*) FILTER (WHERE kind = 'person' AND has_tax_code)::int AS contacts_tax_code,
      COUNT(*) FILTER (WHERE kind = 'person' AND has_address)::int AS contacts_address,
      COUNT(*) FILTER (WHERE kind = 'person' AND has_website)::int AS contacts_website,
      COUNT(*) FILTER (WHERE kind = 'organization')::int AS companies_analyzed,
      COUNT(*) FILTER (WHERE kind = 'organization' AND has_website)::int AS companies_website,
      COUNT(*) FILTER (WHERE kind = 'organization' AND has_tax_code)::int AS companies_tax_code,
      COUNT(*) FILTER (WHERE kind = 'organization' AND has_address)::int AS companies_address,
      COUNT(*) FILTER (WHERE kind = 'organization' AND has_email)::int AS companies_email,
      COUNT(*) FILTER (WHERE kind = 'organization' AND has_phone)::int AS companies_phone,
      COUNT(*) FILTER (WHERE kind = 'person' AND is_enriched AND (has_open_deal OR has_won_deal OR has_confirmed_booking))::int AS enriched_contacts_qualified,
      COUNT(*) FILTER (WHERE kind = 'person' AND is_enriched AND has_open_deal)::int AS enriched_contacts_open_deals,
      COUNT(*) FILTER (WHERE kind = 'person' AND is_enriched AND has_won_deal)::int AS enriched_contacts_won_deals,
      COUNT(*) FILTER (WHERE kind = 'organization' AND is_enriched AND has_open_deal)::int AS enriched_companies_open_deals,
      COUNT(*) FILTER (WHERE kind = 'organization' AND is_enriched AND has_won_deal)::int AS enriched_companies_won_deals,
      COUNT(*) FILTER (WHERE is_enriched AND (has_open_deal OR has_won_deal))::int AS enriched_total_deals,
      COUNT(*) FILTER (WHERE is_enriched AND has_won_deal)::int AS enriched_total_won_deals
    FROM classified
  `.execute(ctx.trx);

  const agg = aggRows[0] ?? {
    contacts_analyzed: 0,
    contacts_email: 0,
    contacts_phone: 0,
    contacts_company: 0,
    contacts_job_title: 0,
    contacts_tax_code: 0,
    contacts_address: 0,
    contacts_website: 0,
    companies_analyzed: 0,
    companies_website: 0,
    companies_tax_code: 0,
    companies_address: 0,
    companies_email: 0,
    companies_phone: 0,
    enriched_contacts_qualified: 0,
    enriched_contacts_open_deals: 0,
    enriched_contacts_won_deals: 0,
    enriched_companies_open_deals: 0,
    enriched_companies_won_deals: 0,
    enriched_total_deals: 0,
    enriched_total_won_deals: 0,
  };

  // 2. Compute available enrichment candidates separately per kind (bounded per kind so contacts cannot starve companies).
  const contactPreview =
    agg.contacts_analyzed > 0
      ? await computePreviewBatch(ctx, { kind: 'person', limit: COVERAGE_KIND_BATCH_CAP, includeDriftCheck: false })
      : { items: [], partiesScanned: 0, taxLookupEnabled, uncachedTaxLookupParties: [] };
  const companyPreview =
    agg.companies_analyzed > 0
      ? await computePreviewBatch(ctx, { kind: 'organization', limit: COVERAGE_KIND_BATCH_CAP, includeDriftCheck: false })
      : { items: [], partiesScanned: 0, taxLookupEnabled, uncachedTaxLookupParties: [] };

  const contactEnrichableParties = new Set<string>();
  const companyEnrichableParties = new Set<string>();
  const contactPropEnrichable = new Map<EnrichmentField, Set<string>>();
  const companyPropEnrichable = new Map<EnrichmentField, Set<string>>();

  const trackEnrichable = (
    partyKind: 'person' | 'organization',
    partyId: string,
    field: EnrichmentField,
  ) => {
    if (partyKind === 'person') {
      contactEnrichableParties.add(partyId);
      let set = contactPropEnrichable.get(field);
      if (!set) {
        set = new Set<string>();
        contactPropEnrichable.set(field, set);
      }
      set.add(partyId);
    } else {
      companyEnrichableParties.add(partyId);
      let set = companyPropEnrichable.get(field);
      if (!set) {
        set = new Set<string>();
        companyPropEnrichable.set(field, set);
      }
      set.add(partyId);
    }
  };

  for (const item of contactPreview.items) {
    trackEnrichable(item.partyKind, item.partyId, item.field);
  }
  for (const item of companyPreview.items) {
    trackEnrichable(item.partyKind, item.partyId, item.field);
  }
  // Organizations with a valid enterprise tax code missing address also have available enrichment when MST lookup is enabled.
  for (const mstParty of companyPreview.uncachedTaxLookupParties) {
    trackEnrichable('organization', mstParty.partyId, 'address');
  }

  const contactFilledMap: Record<(typeof ENRICHMENT_CONTACT_PROPERTIES)[number], number> = {
    email: agg.contacts_email,
    phone: agg.contacts_phone,
    company: agg.contacts_company,
    job_title: agg.contacts_job_title,
    tax_code: agg.contacts_tax_code,
    address: agg.contacts_address,
    website: agg.contacts_website,
  };

  const companyFilledMap: Record<(typeof ENRICHMENT_COMPANY_PROPERTIES)[number], number> = {
    website: agg.companies_website,
    tax_code: agg.companies_tax_code,
    address: agg.companies_address,
    email: agg.companies_email,
    phone: agg.companies_phone,
  };

  const contactProperties: EnrichmentPropertyCoverage[] = ENRICHMENT_CONTACT_PROPERTIES.map((property) => {
    const filled = contactFilledMap[property];
    const total = agg.contacts_analyzed;
    return {
      property,
      filled,
      total,
      fillRatePct: pct(filled, total),
      enrichable: contactPropEnrichable.get(property)?.size ?? 0,
    };
  });

  const companyProperties: EnrichmentPropertyCoverage[] = ENRICHMENT_COMPANY_PROPERTIES.map((property) => {
    const filled = companyFilledMap[property];
    const total = agg.companies_analyzed;
    return {
      property,
      filled,
      total,
      fillRatePct: pct(filled, total),
      enrichable: companyPropEnrichable.get(property)?.size ?? 0,
    };
  });

  const contactsWithAvailable = contactEnrichableParties.size;
  const companiesWithAvailable = companyEnrichableParties.size;

  return {
    contacts: {
      analyzed: agg.contacts_analyzed,
      withAvailableEnrichment: contactsWithAvailable,
      matchRatePct: pct(contactsWithAvailable, agg.contacts_analyzed),
      properties: contactProperties,
    },
    companies: {
      analyzed: agg.companies_analyzed,
      withAvailableEnrichment: companiesWithAvailable,
      matchRatePct: pct(companiesWithAvailable, agg.companies_analyzed),
      properties: companyProperties,
    },
    attribution: {
      enrichedContactsWithQualifiedLeads: agg.enriched_contacts_qualified,
      enrichedContactsWithOpenDeals: agg.enriched_contacts_open_deals,
      enrichedContactsWithWonDeals: agg.enriched_contacts_won_deals,
      enrichedCompaniesWithOpenDeals: agg.enriched_companies_open_deals,
      enrichedCompaniesWithWonDeals: agg.enriched_companies_won_deals,
      enrichedTotalWithDeals: agg.enriched_total_deals,
      enrichedTotalWithWonDeals: agg.enriched_total_won_deals,
    },
    taxLookupEnabled,
  };
}

export const enrichmentCoverage = defineQuery({
  name: 'crm.enrichment.coverage',
  input: z.strictObject({}),
  access: ALL,
  handler: async (ctx): Promise<CrmEnrichmentCoverageOutput> => loadEnrichmentCoverage(ctx),
});

export const enrichmentPreviewCandidates = defineQuery({
  name: 'crm.enrichment.preview_candidates',
  input: zCrmEnrichmentPreviewInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<EnrichmentPreviewQueryResult> => {
    const limit = Math.min(Math.max(1, input.limit), ENRICHMENT_PREVIEW_MAX_PARTIES);
    return computePreviewBatch(ctx, {
      kind: input.kind,
      limit,
      includeDriftCheck: input.includeTaxLookup,
      ...(input.partyId ? { partyId: input.partyId } : {}),
    });
  },
});

export const enrichmentProbeAccess = defineQuery({
  name: 'crm.enrichment.probe_access',
  input: z.strictObject({ partyId: zId.optional() }),
  access: WRITERS,
  handler: async (ctx, input): Promise<{ ok: true }> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới tra cứu website doanh nghiệp');
    }
    if (input.partyId) {
      const party = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['id', 'kind', 'duplicate_of', 'erased_at', 'name'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.partyId)
        .executeTakeFirst();
      if (!party || party.duplicate_of !== null || party.erased_at !== null || party.name === ERASED_PARTY_NAME) {
        throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy công ty này');
      }
      if (party.kind !== 'organization') {
        throw new DomainError('INVALID_PARTY_KIND', 422, 'Chỉ tra cứu website công khai cho hồ sơ công ty');
      }
    }
    return { ok: true };
  },
});

export const enrichmentAiSource = defineQuery({
  name: 'crm.enrichment.ai_source',
  input: z.strictObject({}),
  access: WRITERS,
  handler: async (ctx): Promise<EnrichmentAiSourceOutput> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới yêu cầu gợi ý ưu tiên');
    }
    const [aiGateRes, settingRes, coverage] = await Promise.all([
      sql<{ ai_stopped: boolean; budget_spent: boolean }>`
        SELECT
          (
            ludy_kernel.global_kill_switch_on('ai')
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.kill_switch k
              WHERE k.org_id = ${ctx.orgId}::uuid
                AND k.released_at IS NULL
                AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
            )
          ) AS ai_stopped,
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'crm', NULL::uuid) AS budget_spent
      `.execute(ctx.trx),
      sql<{ auto_draft: boolean }>`
        SELECT auto_draft FROM ludy_kernel.conversation_setting WHERE org_id = ${ctx.orgId}::uuid
      `.execute(ctx.trx),
      loadEnrichmentCoverage(ctx),
    ]);
    const aiGate = aiGateRes.rows[0];
    return {
      aiStopped: Boolean(aiGate?.ai_stopped),
      aiBudgetSpent: Boolean(aiGate?.budget_spent),
      wordsAllowed: settingRes.rows[0]?.auto_draft ?? true,
      coverage,
    };
  },
});

async function syncPartyEmailContactPoint(ctx: CommandContext, partyId: string, rawEmail: string): Promise<void> {
  const valueNorm = rawEmail.trim().toLowerCase();
  if (!valueNorm) return;
  const existing = await ctx.trx
    .selectFrom('ludy_kernel.contact_point')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('party_id', '=', partyId)
    .where('kind', '=', 'email')
    .where('value_norm', '=', valueNorm)
    .where('erased_at', 'is', null)
    .limit(1)
    .executeTakeFirst();
  if (existing) return;
  await ctx.trx
    .insertInto('ludy_kernel.contact_point')
    .values({
      id: randomUUID(),
      org_id: ctx.orgId,
      party_id: partyId,
      kind: 'email',
      value_norm: valueNorm,
      source_trust: 'user',
      created_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
      created_at: ctx.now,
      updated_at: ctx.now,
    })
    .execute();
}

export const enrichmentApply = defineCommand({
  name: 'crm.enrichment.apply',
  input: zCrmEnrichmentApplyInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  handler: async (ctx, input): Promise<CrmEnrichmentApplyOutput> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới được phê duyệt và áp dụng làm giàu dữ liệu');
    }

    // Group items by partyId in sorted order to avoid lock ordering deadlocks.
    const byParty = new Map<string, typeof input.items>();
    for (const item of input.items) {
      const id = item.partyId.toLowerCase();
      const list = byParty.get(id);
      if (list) list.push(item);
      else byParty.set(id, [item]);
    }
    const partyIds = [...byParty.keys()].sort();

    let appliedCount = 0;
    let skippedCount = 0;
    const updatedParties: CrmEnrichmentApplyOutput['updatedParties'] = [];
    const auditFields = new Set<EnrichmentField>();
    const auditSources = new Set<EnrichmentSource>();

    for (const partyId of partyIds) {
      const partyItems = byParty.get(partyId)!;
      const party = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select([
          'id',
          'kind',
          'name',
          'email',
          'email_trust',
          'phone',
          'phone_trust',
          'company_id',
          'job_title',
          'tax_code',
          'address',
          'website',
          'verified_at',
          'duplicate_of',
          'erased_at',
          'version',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', partyId)
        .forUpdate()
        .executeTakeFirst();

      if (!party) {
        throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy đối tác để cập nhật');
      }
      if (party.duplicate_of !== null) {
        throw new DomainError('PARTY_IS_DUPLICATE', 409, 'Đối tác này đã được gộp vào bản ghi khác');
      }
      const erasedCp = await ctx.trx
        .selectFrom('ludy_kernel.contact_point')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('party_id', '=', party.id)
        .where('erased_at', 'is not', null)
        .limit(1)
        .executeTakeFirst();
      if (party.erased_at !== null || party.name === ERASED_PARTY_NAME || erasedCp !== undefined) {
        throw new DomainError('PARTY_ERASED', 409, 'Đối tác này đã bị xóa dữ liệu cá nhân theo yêu cầu');
      }

      const expectedVersion = partyItems[0]!.expectedVersion;
      if (partyItems.some((item) => item.expectedVersion !== expectedVersion) || party.version !== expectedVersion) {
        throw new DomainError(
          'PARTY_CHANGED',
          409,
          'Thông tin đối tác vừa được người khác cập nhật; hãy tải lại danh sách đề xuất',
          { partyId: party.id, version: party.version },
        );
      }

      const verifiedCpRows = await ctx.trx
        .selectFrom('ludy_kernel.contact_point')
        .select('kind')
        .where('org_id', '=', ctx.orgId)
        .where('party_id', '=', party.id)
        .where('verified_at', 'is not', null)
        .where('erased_at', 'is', null)
        .execute();
      const verifiedKinds = new Set(verifiedCpRows.map((r) => r.kind));

      const patch: {
        email?: string;
        email_trust?: null;
        email_source_conversation_id?: null;
        phone?: string;
        phone_trust?: null;
        phone_source_conversation_id?: null;
        company_id?: string;
        job_title?: string;
        tax_code?: string;
        address?: string;
        website?: string;
      } = {};
      const appliedFields: EnrichmentField[] = [];
      const seenFields = new Set<EnrichmentField>();

      for (const item of partyItems) {
        if (seenFields.has(item.field)) {
          throw new DomainError('DUPLICATE_ENRICHMENT_FIELD', 422, 'Mỗi trường dữ liệu chỉ được cập nhật một lần trong cùng đợt');
        }
        seenFields.add(item.field);

        const isFieldVerified =
          party.verified_at !== null ||
          (item.field === 'email' && verifiedKinds.has('email')) ||
          (item.field === 'phone' && verifiedKinds.has('phone'));

        const guardVerifiedOverwrite = (currentVal: string | null, nextVal: string) => {
          if (!isEmpty(currentVal) && currentVal!.trim().toLowerCase() !== nextVal.trim().toLowerCase()) {
            if (isFieldVerified && item.confirmOverwriteVerified !== true) {
              throw new DomainError(
                'VERIFIED_VALUE_PROTECTED',
                409,
                'Giá trị này đã được con người xác minh và cần xác nhận ghi đè rõ ràng',
                { partyId: party.id, field: item.field },
              );
            }
          }
        };

        if (item.field === 'email') {
          const email = normalizeEmailValue(item.value);
          if (!email) throw new DomainError('INVALID_EMAIL', 422, 'Email không hợp lệ');
          if (party.email !== null && party.email.trim().toLowerCase() === email) {
            skippedCount += 1;
            continue;
          }
          guardVerifiedOverwrite(party.email, email);
          patch.email = email;
          patch.email_trust = null;
          patch.email_source_conversation_id = null;
          appliedFields.push('email');
          auditFields.add('email');
          auditSources.add(item.source);
        } else if (item.field === 'phone') {
          const phone = normalizePhoneValue(item.value);
          if (!phone) {
            throw new DomainError('INVALID_PHONE', 422, 'Số điện thoại không hợp lệ');
          }
          if (party.phone !== null && party.phone.trim() === phone) {
            skippedCount += 1;
            continue;
          }
          guardVerifiedOverwrite(party.phone, phone);
          patch.phone = phone;
          patch.phone_trust = null;
          patch.phone_source_conversation_id = null;
          appliedFields.push('phone');
          auditFields.add('phone');
          auditSources.add(item.source);
        } else if (item.field === 'company') {
          if (party.kind !== 'person') {
            throw new DomainError('INVALID_COMPANY_TARGET', 422, 'Chỉ gán công ty cho hồ sơ người liên hệ');
          }
          if (item.createCompany === true) {
            const companyName = cleanOneLine(item.value, COMPANY_NAME_MAX_LENGTH);
            if (!companyName || companyName.length < 2) {
              throw new DomainError('INVALID_COMPANY_NAME', 422, 'Tên công ty không hợp lệ');
            }
            const targetKey = foldCompanyKey(companyName);
            const orgRows = await ctx.trx
              .selectFrom('ludy_kernel.party')
              .select(['id', 'name'])
              .where('org_id', '=', ctx.orgId)
              .where('kind', '=', 'organization')
              .where('duplicate_of', 'is', null)
              .where('erased_at', 'is', null)
              .where('name', '<>', ERASED_PARTY_NAME)
              .orderBy('name', 'asc')
              .orderBy('id', 'asc')
              .limit(500)
              .execute();
            const existingOrg = orgRows.find((r) => foldCompanyKey(r.name) === targetKey);
            if (existingOrg) {
              if (party.company_id !== null && party.company_id.toLowerCase() === existingOrg.id.toLowerCase()) {
                skippedCount += 1;
                continue;
              }
              guardVerifiedOverwrite(party.company_id, existingOrg.id);
              patch.company_id = existingOrg.id;
            } else {
              guardVerifiedOverwrite(party.company_id, companyName);
              // Insert without RETURNING because party_link_new runs in a BEFORE/AFTER trigger (#1280/#1538).
              const newCompanyId = randomUUID();
              await ctx.trx
                .insertInto('ludy_kernel.party')
                .values({
                  id: newCompanyId,
                  org_id: ctx.orgId,
                  kind: 'organization',
                  name: companyName,
                  source_trust: 'user',
                  created_at: ctx.now,
                  updated_at: ctx.now,
                })
                .execute();
              await ctx.activity('kernel.party', newCompanyId, 'party.created', 'Tạo công ty từ gợi ý làm giàu dữ liệu');
              patch.company_id = newCompanyId;
            }
            appliedFields.push('company');
            auditFields.add('company');
            auditSources.add(item.source);
          } else {
            const parsedCompanyId = zId.safeParse(item.value);
            if (!parsedCompanyId.success) {
              throw new DomainError('INVALID_COMPANY_ID', 422, 'Mã công ty không hợp lệ');
            }
            const companyId = parsedCompanyId.data.toLowerCase();
            if (party.company_id !== null && party.company_id.toLowerCase() === companyId) {
              skippedCount += 1;
              continue;
            }
            guardVerifiedOverwrite(party.company_id, companyId);
            const targetCompany = await ctx.trx
              .selectFrom('ludy_kernel.party')
              .select(['id', 'kind', 'duplicate_of', 'erased_at', 'name'])
              .where('org_id', '=', ctx.orgId)
              .where('id', '=', companyId)
              .executeTakeFirst();
            if (
              !targetCompany ||
              targetCompany.kind !== 'organization' ||
              targetCompany.duplicate_of !== null ||
              targetCompany.erased_at !== null ||
              targetCompany.name === ERASED_PARTY_NAME
            ) {
              throw new DomainError('COMPANY_NOT_FOUND', 404, 'Không tìm thấy công ty đích trong tổ chức');
            }
            patch.company_id = targetCompany.id;
            appliedFields.push('company');
            auditFields.add('company');
            auditSources.add(item.source);
          }
        } else if (item.field === 'job_title') {
          const jobTitle = normalizePartyJobTitle(item.value);
          if (!jobTitle) {
            throw new DomainError(
              'INVALID_JOB_TITLE',
              422,
              `Chức danh không hợp lệ: tối đa ${PARTY_JOB_TITLE_MAX_LENGTH} ký tự`,
            );
          }
          if (party.job_title !== null && party.job_title.trim() === jobTitle) {
            skippedCount += 1;
            continue;
          }
          guardVerifiedOverwrite(party.job_title, jobTitle);
          patch.job_title = jobTitle;
          appliedFields.push('job_title');
          auditFields.add('job_title');
          auditSources.add(item.source);
        } else if (item.field === 'tax_code') {
          const taxCode = normalizeTaxCode(item.value);
          if (!taxCode) {
            throw new DomainError('INVALID_TAX_CODE', 422, 'Mã số thuế không hợp lệ');
          }
          if (party.tax_code !== null) {
            if (party.tax_code === taxCode) {
              skippedCount += 1;
              continue;
            }
            throw new DomainError(
              'PARTY_TAX_CODE_LOCKED',
              422,
              'Mã số thuế đã có thì không thể ghi đè qua làm giàu dữ liệu',
            );
          }
          const taken = await ctx.trx
            .selectFrom('ludy_kernel.party')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('tax_code', '=', taxCode)
            .executeTakeFirst();
          if (taken) {
            throw new DomainError('PARTY_TAX_CODE_TAKEN', 409, `Mã số thuế ${taxCode} đã thuộc một đối tác khác`);
          }
          patch.tax_code = taxCode;
          appliedFields.push('tax_code');
          auditFields.add('tax_code');
          auditSources.add(item.source);
        } else if (item.field === 'address') {
          const address = normalizeAddressValue(item.value);
          if (!address) {
            throw new DomainError('INVALID_ADDRESS', 422, 'Địa chỉ không hợp lệ: tối đa 500 ký tự');
          }
          if (party.address !== null && party.address.trim() === address) {
            skippedCount += 1;
            continue;
          }
          guardVerifiedOverwrite(party.address, address);
          patch.address = address;
          appliedFields.push('address');
          auditFields.add('address');
          auditSources.add(item.source);
        } else if (item.field === 'website') {
          const website = normalizePartyWebsite(item.value);
          if (!website) {
            throw new DomainError(
              'INVALID_WEBSITE',
              422,
              `Website không hợp lệ: địa chỉ http:// hoặc https:// công khai, tối đa ${PARTY_WEBSITE_MAX_LENGTH} ký tự`,
            );
          }
          if (party.website !== null && party.website.trim().toLowerCase() === website.toLowerCase()) {
            skippedCount += 1;
            continue;
          }
          guardVerifiedOverwrite(party.website, website);
          patch.website = website;
          appliedFields.push('website');
          auditFields.add('website');
          auditSources.add(item.source);
        }
      }

      if (appliedFields.length === 0) continue;

      const updated = await ctx.trx
        .updateTable('ludy_kernel.party')
        .set({
          ...patch,
          source_trust: 'user',
          version: party.version + 1,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', party.id)
        .returning('version')
        .executeTakeFirstOrThrow()
        .catch((error: unknown) => {
          if ((error as { code?: string }).code === '23505') {
            throw new DomainError('PARTY_TAX_CODE_TAKEN', 409, 'Mã số thuế đã thuộc một đối tác khác');
          }
          throw error;
        });

      if (patch.email) {
        await syncPartyEmailContactPoint(ctx, party.id, patch.email);
      }

      await ctx.activity('kernel.party', party.id, 'party.updated', 'Bổ sung dữ liệu hồ sơ');
      appliedCount += appliedFields.length;
      updatedParties.push({
        partyId: party.id,
        version: updated.version,
        appliedFields,
      });
    }

    // Metadata-only audit (zero raw PII).
    ctx.audit({
      appliedCount,
      skippedCount,
      partyCount: updatedParties.length,
      fields: [...auditFields],
      sources: [...auditSources],
    });

    return {
      appliedCount,
      skippedCount,
      updatedParties,
    };
  },
});

export const enrichmentCommands = [enrichmentApply];
export const enrichmentQueries = [
  enrichmentCoverage,
  enrichmentPreviewCandidates,
  enrichmentProbeAccess,
  enrichmentAiSource,
];
