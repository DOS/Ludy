// SPDX-License-Identifier: AGPL-3.0-only
// Out-of-transaction enrichment preview orchestrator (#8943):
//   1. Reads org-scoped first-party candidates and cached MST hits in one short read tx (`crm.enrichment.preview_candidates`).
//   2. When opt-in `includeTaxLookup` is requested and both deployment + org MST switches are enabled, calls the
//      existing Vietnam MST lookup provider outside any DB transaction (capped at 10 lookups/preview, rate-limited,
//      never caching household businesses, writing cache via `kernel.party.tax_lookup_batch`).
import type {
  CrmEnrichmentCandidate,
  CrmEnrichmentPreviewInput,
  CrmEnrichmentPreviewOutput,
} from '@ludy/kernel-contract';
import {
  TAX_LOOKUP_QUOTA_WARN_PERCENT,
  TAX_LOOKUP_TIMEOUT_MS,
  TaxLookupLimiter,
  TaxLookupUpstreamError,
  isHouseholdTaxLookupResult,
  offTaxLookupProvider,
  type PartyTaxLookupOptions,
  type TaxLookupResult,
} from '@ludy/kernel';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import type { EnrichmentPreviewQueryResult } from '@ludy/mod-crm';

const LIVE_MST_LOOKUP_CAP = 10;
const ADDRESS_MAX_LENGTH = 500;

function cleanAddress(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  if (cleaned.length <= ADDRESS_MAX_LENGTH) return cleaned;
  return cleaned.slice(0, ADDRESS_MAX_LENGTH).trim() || null;
}

export interface RunEnrichmentPreviewInput {
  runtime: Runtime;
  adapter: PartyTaxLookupOptions | undefined;
  defaultLimiter: TaxLookupLimiter;
  orgId: string;
  actor: UserActor;
  input: CrmEnrichmentPreviewInput;
}

export async function runCrmEnrichmentPreview({
  runtime,
  adapter,
  defaultLimiter,
  orgId,
  actor,
  input,
}: RunEnrichmentPreviewInput): Promise<CrmEnrichmentPreviewOutput> {
  // 1. Short read-only transaction (no outbound network I/O).
  const prepared = await runtime.query<EnrichmentPreviewQueryResult>(
    'crm.enrichment.preview_candidates',
    input,
    { actor, orgId },
  );

  const items: CrmEnrichmentCandidate[] = [...prepared.items];
  const provider = adapter?.provider ?? offTaxLookupProvider;
  const limiter = adapter?.limiter ?? defaultLimiter;

  if (!input.includeTaxLookup || prepared.uncachedTaxLookupParties.length === 0) {
    return {
      items,
      partiesScanned: prepared.partiesScanned,
      taxLookupEnabled: prepared.taxLookupEnabled && provider.id !== 'off',
      taxLookupApplied: false,
      taxLookupStopReason: null,
    };
  }

  if (!prepared.taxLookupEnabled || provider.id === 'off') {
    return {
      items,
      partiesScanned: prepared.partiesScanned,
      taxLookupEnabled: false,
      taxLookupApplied: false,
      taxLookupStopReason: 'disabled',
    };
  }

  // 2. Opt-in live Vietnam MST lookup outside any DB transaction (bounded, rate-limited).
  const targetParties = prepared.uncachedTaxLookupParties.slice(0, LIVE_MST_LOOKUP_CAP);
  const uniqueCodes: string[] = [];
  const seenCodes = new Set<string>();
  for (const p of targetParties) {
    if (!seenCodes.has(p.taxCode)) {
      seenCodes.add(p.taxCode);
      uniqueCodes.push(p.taxCode);
    }
  }

  const fetchedByCode = new Map<string, TaxLookupResult & { household: boolean }>();
  const missesForWrite: Array<{
    taxCode: string;
    found: boolean;
    name: string | null;
    address: string | null;
    statusText: string | null;
    source: string | null;
    household: boolean;
  }> = [];

  let stopReason: 'rate_limit' | 'unavailable' | 'disabled' | null = null;
  let quotaWarning = false;

  for (const code of uniqueCodes) {
    if (limiter.isBackedOff().backedOff) {
      stopReason = 'unavailable';
      break;
    }
    const acquired = limiter.tryAcquire(orgId, actor.userId);
    if (!acquired.ok) {
      stopReason = acquired.scope === 'backoff' ? 'unavailable' : 'rate_limit';
      break;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TAX_LOOKUP_TIMEOUT_MS);
    let answer: TaxLookupResult;
    try {
      answer = await provider.lookup(code, controller.signal);
    } catch (error) {
      if (error instanceof DomainError && (error.code === 'TAX_LOOKUP_DISABLED' || error.code === 'TAX_LOOKUP_ORG_DISABLED')) {
        stopReason = 'disabled';
        break;
      }
      if (error instanceof TaxLookupUpstreamError && error.kind === 'rate_limited') {
        limiter.triggerBackoff(error.retryAfterSeconds !== undefined ? error.retryAfterSeconds * 1000 : undefined);
      }
      stopReason = 'unavailable';
      break;
    } finally {
      clearTimeout(timer);
    }

    const household = isHouseholdTaxLookupResult(answer);
    const orgPercent = Math.round((acquired.orgDailyCount / acquired.orgDailyLimit) * 100);
    const effectivePercent = Math.max(orgPercent, answer.quotaUsedPercent ?? 0);
    if (effectivePercent >= TAX_LOOKUP_QUOTA_WARN_PERCENT) {
      quotaWarning = true;
      if (limiter.shouldEmitQuotaWarning(orgId)) {
        adapter?.onQuotaWarning?.({ orgId, provider: provider.id, usedPercent: effectivePercent });
      }
    }

    fetchedByCode.set(code, { ...answer, household });
    missesForWrite.push({
      taxCode: code,
      found: answer.found,
      name: answer.name,
      address: answer.address,
      statusText: answer.statusText,
      source: answer.source,
      household,
    });
  }

  // 3. Persist non-household cache entries and metadata-only audit counts in a short write tx.
  // In kernel.party.tax_lookup_batch, `hits` are pre-existing DB cache-hit tax codes (counted only),
  // whereas `misses` are newly fetched upstream answers persisted into tax_lookup_cache (both found=true and found=false).
  if (missesForWrite.length > 0) {
    await runtime.execute(
      'kernel.party.tax_lookup_batch',
      {
        provider: provider.id,
        hits: [],
        misses: missesForWrite,
        ...(quotaWarning ? { quotaWarning: true } : {}),
      },
      { actor, orgId },
    );
  }

  let addedFromLiveLookup = 0;
  for (const p of targetParties) {
    const entry = fetchedByCode.get(p.taxCode);
    if (!entry || !entry.found || entry.household) continue;
    const address = cleanAddress(entry.address);
    if (!address) continue;
    addedFromLiveLookup += 1;
    items.push({
      id: `${p.partyId}:address:vietnam_mst_lookup`,
      partyId: p.partyId,
      partyKind: 'organization',
      partyName: p.partyName,
      partyVersion: p.partyVersion,
      field: 'address',
      source: 'vietnam_mst_lookup',
      sourceLabel: `MST ${p.taxCode}`,
      currentValue: null,
      proposedValue: address,
      isHumanVerified: p.isHumanVerified,
      tainted: true,
    });
  }

  return {
    items,
    partiesScanned: prepared.partiesScanned,
    taxLookupEnabled: true,
    taxLookupApplied: addedFromLiveLookup > 0,
    taxLookupStopReason: stopReason,
  };
}
