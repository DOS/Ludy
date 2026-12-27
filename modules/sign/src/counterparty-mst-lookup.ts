// SPDX-License-Identifier: AGPL-3.0-only
// 1-Tap Vietnam MST Auto-Fill & Tax-Status Shield query (Wave 53D, #12996).
// Pure PostgreSQL read query (zero outbound network I/O inside transaction):
//   1. Strictly enforces authenticated workspace writer role, org_app_on(org_id, 'sign'), and org RLS.
//   2. PDPL 91/2025/QH15 Guard: deterministically blocks 12-digit personal CCCD / personal tax IDs
//      before any DB lookup or external registry egress.
//   3. Resolves first-party crm.party (kind = 'organization', when CRM app is enabled) and confirmed
//      ludy_sign counterparty obligations (with HR/meeting visibility filters) at 0 ms offline.
//   4. Reads org-scoped non-expired, non-household ludy_kernel.tax_lookup_cache (#4988) to enrich
//      tax status / inactive warnings or resolve cached corporate records.
//   5. Signals whether the RPC layer may perform an out-of-transaction external tax-lookup fallback
//      when TAX_LOOKUP_PROVIDER != off and the org has enabled tax lookup.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  normalizeTaxCode,
  type SignCounterpartyMstExternalNote,
  type SignCounterpartyMstLookupResult,
  type SignCounterpartyMstTaxStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { applyEnvelopeVisibilityFilter } from './hr-visibility.ts';
import { applyMeetingMinutesVisibilityFilter } from './meeting-visibility.ts';
import type { SignQueryList } from './shared.ts';

const WRITERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

const INACTIVE_TAX_STATUS_RE =
  /\b(?:khong con hoat dong|ngung hoat dong|tam ngung|nghi kinh doanh|giai the|cham dut|dong ma so thue|dong mst|khoa mst|khong hoat dong|inactive|closed|dissolved|suspended|ceased)\b/;
const NEGATED_STATUS_RE =
  /\b(?:khong|chua|ngung|nghi|dung hoat|dong mst|dong ma so|khoa mst|not|non|no longer)\b/;
const ACTIVE_TAX_STATUS_RE = /\b(?:dang hoat dong|hoat dong|active|operating)\b/;
const HOUSEHOLD_STATUS_OR_NAME_RE =
  /(?:^|[\s,(/-])(?:ho kinh doanh|ho ca the|hkd|ho kd)(?:$|[\s,)/.-])/;

function foldAsciiLower(text: string): string {
  return text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanLine(raw: string | null | undefined, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() : cleaned;
}

function isHouseholdCachedRow(name: string | null, statusText: string | null): boolean {
  if (name && HOUSEHOLD_STATUS_OR_NAME_RE.test(foldAsciiLower(name))) return true;
  if (statusText && HOUSEHOLD_STATUS_OR_NAME_RE.test(foldAsciiLower(statusText))) return true;
  return false;
}

/**
 * Validates and normalizes a Vietnam corporate MST (10-digit enterprise or 10-3 branch).
 * PDPL 91/2025/QH15 Guard: strictly rejects 12-digit personal CCCD / personal tax IDs
 * before any lookup or external egress.
 */
export function normalizeSignCounterpartyMst(raw: string): {
  normalizedTaxCode: string;
  digits: string;
  codeKind: 'enterprise_10' | 'branch_13';
} {
  const cleaned = raw.replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/[\u2013\u2014]/g, '-').trim();
  const normalized = normalizeTaxCode(cleaned);
  if (!normalized) {
    throw new DomainError(
      'INVALID_TAX_CODE',
      422,
      'Mã số thuế doanh nghiệp không hợp lệ: cần 10 chữ số hoặc 13 chữ số chi nhánh (10-3)',
    );
  }
  if (/^\d{12}$/.test(normalized)) {
    throw new DomainError(
      'CITIZEN_ID_NOT_ALLOWED',
      422,
      'Không tra cứu mã định danh cá nhân (CCCD 12 chữ số) theo quy định bảo vệ dữ liệu cá nhân (PDPL 91/2025/QH15)',
    );
  }
  if (!/^\d{10}(?:-(?!000)\d{3})?$/.test(normalized)) {
    throw new DomainError(
      'INVALID_TAX_CODE',
      422,
      'Mã số thuế doanh nghiệp không hợp lệ: cần 10 chữ số hoặc 13 chữ số chi nhánh (10-3)',
    );
  }
  const digits = normalized.replace(/-/g, '');
  return {
    normalizedTaxCode: normalized,
    digits,
    codeKind: digits.length === 10 ? 'enterprise_10' : 'branch_13',
  };
}

/** Classifies a tax-authority operating status string into canonical active/inactive/unknown + shield flag. */
export function classifyVietnamTaxStatus(statusText: string | null | undefined): {
  taxStatus: SignCounterpartyMstTaxStatus;
  inactiveWarning: boolean;
} {
  if (!statusText) return { taxStatus: 'unknown', inactiveWarning: false };
  const folded = foldAsciiLower(statusText);
  if (!folded) return { taxStatus: 'unknown', inactiveWarning: false };
  if (INACTIVE_TAX_STATUS_RE.test(folded)) {
    return { taxStatus: 'inactive', inactiveWarning: true };
  }
  if (NEGATED_STATUS_RE.test(folded)) {
    return { taxStatus: 'unknown', inactiveWarning: false };
  }
  if (ACTIVE_TAX_STATUS_RE.test(folded)) {
    return { taxStatus: 'active', inactiveWarning: false };
  }
  return { taxStatus: 'unknown', inactiveWarning: false };
}

function assertUser(ctx: QueryContext): void {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên đăng nhập mới được tra cứu mã số thuế');
  }
}

const zSignCounterpartyMstLookupQueryInput = z.strictObject({
  taxCode: z.string().trim().min(1).max(40),
  deploymentExternalEnabled: z.boolean().optional(),
});

export const signCounterpartyMstLookup = defineQuery({
  name: 'sign.counterparty.lookup_mst',
  input: zSignCounterpartyMstLookupQueryInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<SignCounterpartyMstLookupResult> => {
    assertUser(ctx);

    const { rows: appRows } = await sql<{ sign_enabled: boolean; crm_enabled: boolean }>`
      SELECT
        ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'sign') AS sign_enabled,
        ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'crm') AS crm_enabled
    `.execute(ctx.trx);

    if (!appRows[0]?.sign_enabled) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng sign chưa được bật cho công ty này', {
        module: 'sign',
      });
    }

    // PDPL 91/2025/QH15 Guard + corporate format validation (before any DB/external lookup).
    const { normalizedTaxCode, digits, codeKind } = normalizeSignCounterpartyMst(input.taxCode);
    const crmEnabled = Boolean(appRows[0]?.crm_enabled);
    const deploymentExternalEnabled = input.deploymentExternalEnabled === true;

    const tenantRow = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['tax_lookup_enabled', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    const orgTaxLookupEnabled =
      tenantRow?.tax_lookup_enabled === true && tenantRow?.localization_pack !== 'global';

    // Read fresh org-scoped tax_lookup_cache (0 ms local DB read; never returns household entries).
    const cacheRow = await ctx.trx
      .selectFrom('ludy_kernel.tax_lookup_cache')
      .select(['found', 'name', 'address', 'status_text', 'fetched_at'])
      .where('org_id', '=', ctx.orgId)
      .where('tax_code', '=', normalizedTaxCode)
      .where(sql<boolean>`expires_at > pg_catalog.now()`)
      .executeTakeFirst();

    const usableCacheRow =
      cacheRow && !isHouseholdCachedRow(cacheRow.name, cacheRow.status_text) ? cacheRow : null;
    const cachedName = usableCacheRow?.found ? cleanLine(usableCacheRow.name, 500) : null;
    const cachedAddress = usableCacheRow?.found ? cleanLine(usableCacheRow.address, 1000) : null;
    const cachedStatusText = usableCacheRow?.found ? cleanLine(usableCacheRow.status_text, 200) : null;
    const cachedFetchedAt = usableCacheRow?.fetched_at
      ? new Date(usableCacheRow.fetched_at).toISOString()
      : null;
    const cachedStatus = classifyVietnamTaxStatus(cachedStatusText);

    // 1. First-party crm.party lookup (organization records only, indexed tax_code match, 0 ms offline).
    if (crmEnabled) {
      const partyCandidates = digits === normalizedTaxCode ? [normalizedTaxCode] : [normalizedTaxCode, digits];
      const partyRows = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['name', 'address', 'updated_at'])
        .where('org_id', '=', ctx.orgId)
        .where('kind', '=', 'organization')
        .where('erased_at', 'is', null)
        .where('duplicate_of', 'is', null)
        .where('tax_code', 'in', partyCandidates)
        .orderBy('updated_at', 'desc')
        .limit(1)
        .execute();

      const matchedParty = partyRows[0];
      if (matchedParty) {
        const legalName = cleanLine(matchedParty.name, 500) ?? cachedName;
        const address = cleanLine(matchedParty.address, 1000) ?? cachedAddress;
        if (legalName) {
          return {
            found: true,
            normalizedTaxCode,
            codeKind,
            source: 'crm_party',
            legalName,
            address,
            taxStatus: cachedStatus.taxStatus,
            taxStatusText: cachedStatusText,
            inactiveWarning: cachedStatus.inactiveWarning,
            externalLookupAvailable: deploymentExternalEnabled,
            externalLookupAttempted: false,
            externalLookupNote: null,
            fetchedAt: cachedFetchedAt ?? new Date(matchedParty.updated_at).toISOString(),
          };
        }
      }
    }

    // 2. First-party confirmed ludy_sign counterparty history (indexed match + HR/meeting visibility).
    const obligationCodeCandidates =
      digits === normalizedTaxCode ? [digits] : [digits, normalizedTaxCode];
    const obligationCandidates = await ctx.trx
      .selectFrom('ludy_sign.envelope_obligation')
      .select(['envelope_id', 'counterparty_name', 'confirmed_at', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('status', '=', 'confirmed')
      .where('counterparty_name', 'is not', null)
      .where('counterparty_tax_code', 'in', obligationCodeCandidates)
      .orderBy('confirmed_at', 'desc')
      .orderBy('updated_at', 'desc')
      .limit(20)
      .execute();

    if (obligationCandidates.length > 0) {
      const candidateEnvelopeIds = [...new Set(obligationCandidates.map((row) => row.envelope_id))];
      let visibleEnvQuery = ctx.trx
        .selectFrom('ludy_sign.envelope')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', candidateEnvelopeIds);
      visibleEnvQuery = applyEnvelopeVisibilityFilter(visibleEnvQuery, ctx);
      visibleEnvQuery = applyMeetingMinutesVisibilityFilter(visibleEnvQuery, ctx);
      const visibleEnvRows = await visibleEnvQuery.execute();
      const visibleIds = new Set(visibleEnvRows.map((row) => row.id));

      const matchedSign = obligationCandidates.find((row) => visibleIds.has(row.envelope_id));
      if (matchedSign) {
        const legalName = cleanLine(matchedSign.counterparty_name, 500) ?? cachedName;
        if (legalName) {
          const ts = matchedSign.confirmed_at ?? matchedSign.updated_at;
          return {
            found: true,
            normalizedTaxCode,
            codeKind,
            source: 'sign_history',
            legalName,
            address: cachedAddress,
            taxStatus: cachedStatus.taxStatus,
            taxStatusText: cachedStatusText,
            inactiveWarning: cachedStatus.inactiveWarning,
            externalLookupAvailable: deploymentExternalEnabled,
            externalLookupAttempted: false,
            externalLookupNote: null,
            fetchedAt: cachedFetchedAt ?? new Date(ts).toISOString(),
          };
        }
      }
    }

    // 3. Fresh org-scoped tax_lookup_cache hit (#4988, 24h hit / 1h negative cache).
    if (usableCacheRow) {
      if (usableCacheRow.found && cachedName) {
        return {
          found: true,
          normalizedTaxCode,
          codeKind,
          source: 'tax_cache',
          legalName: cachedName,
          address: cachedAddress,
          taxStatus: cachedStatus.taxStatus,
          taxStatusText: cachedStatusText,
          inactiveWarning: cachedStatus.inactiveWarning,
          externalLookupAvailable: deploymentExternalEnabled,
          externalLookupAttempted: false,
          externalLookupNote: null,
          fetchedAt: cachedFetchedAt,
        };
      }
      return {
        found: false,
        normalizedTaxCode,
        codeKind,
        source: 'tax_cache',
        legalName: null,
        address: null,
        taxStatus: 'unknown',
        taxStatusText: null,
        inactiveWarning: false,
        externalLookupAvailable: deploymentExternalEnabled,
        externalLookupAttempted: false,
        externalLookupNote: null,
        fetchedAt: cachedFetchedAt,
      };
    }

    // 4. Local miss: indicate whether RPC may fall back to external tax registry outside the tx.
    const externalLookupNote: SignCounterpartyMstExternalNote | null = !deploymentExternalEnabled
      ? 'disabled'
      : !orgTaxLookupEnabled
        ? 'org_disabled'
        : null;

    return {
      found: false,
      normalizedTaxCode,
      codeKind,
      source: 'none',
      legalName: null,
      address: null,
      taxStatus: 'unknown',
      taxStatusText: null,
      inactiveWarning: false,
      externalLookupAvailable: deploymentExternalEnabled,
      externalLookupAttempted: false,
      externalLookupNote,
      fetchedAt: null,
    };
  },
});

export const signCounterpartyMstLookupQueries: SignQueryList = [signCounterpartyMstLookup];
