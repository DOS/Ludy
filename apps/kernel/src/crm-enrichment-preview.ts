// SPDX-License-Identifier: AGPL-3.0-only
// Out-of-transaction enrichment preview orchestrator (#8943):
//   1. Reads org-scoped first-party candidates and cached MST hits in one short read tx (`crm.enrichment.preview_candidates`).
//   2. When opt-in `includeTaxLookup` is requested and both deployment + org MST switches are enabled, calls the
//      existing Vietnam MST lookup provider outside any DB transaction (capped at 10 lookups/preview, rate-limited,
//      never caching household businesses, writing cache via `kernel.party.tax_lookup_batch`).
import {
  classifyMstOperatingStatus,
  hasMstAddressDrift,
  isMstRiskStatus,
  type CrmEnrichmentCandidate,
  type CrmEnrichmentPreviewInput,
  type CrmEnrichmentPreviewOutput,
  type CrmHygieneSummaryInput,
  type CrmHygieneSummaryOutput,
  type CrmPartyHygieneInput,
  type CrmPartyHygieneOutput,
  type MxHealthStatus,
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
import type { EnrichmentPreviewQueryResult, HygieneSummaryPrepared, PartyHygieneDbResult } from '@ludy/mod-crm';
import type { MxHealthChecker } from './crm-enrichment-mx.ts';
import {
  runCrmEnrichmentSignatureRefinement,
  type CrmEnrichmentSignatureAi,
} from './crm-enrichment-signature.ts';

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
  signatureAi?: CrmEnrichmentSignatureAi | null | undefined;
  orgId: string;
  actor: UserActor;
  input: CrmEnrichmentPreviewInput;
}

export async function performBoundedMstBatchLookup(params: {
  runtime: Runtime;
  adapter: PartyTaxLookupOptions | undefined;
  defaultLimiter: TaxLookupLimiter;
  orgId: string;
  actor: UserActor | { type: 'system'; component: string };
  taxCodes: readonly string[];
  limiterActorKey?: string;
  skipMemberLimit?: boolean;
  maxLookups?: number;
}): Promise<{
  fetchedByCode: Map<string, TaxLookupResult & { household: boolean }>;
  stopReason: 'rate_limit' | 'unavailable' | 'disabled' | null;
  persistedCount: number;
}> {
  const { runtime, adapter, defaultLimiter, orgId, actor, taxCodes } = params;
  const provider = adapter?.provider ?? offTaxLookupProvider;
  const limiter = adapter?.limiter ?? defaultLimiter;
  const actorKey = params.limiterActorKey ?? (actor.type === 'user' ? actor.userId : 'system');
  const maxLookups = Math.min(Math.max(1, params.maxLookups ?? LIVE_MST_LOOKUP_CAP), 100);
  const uniqueCodes: string[] = [];
  const seen = new Set<string>();
  for (const code of taxCodes) {
    if (!seen.has(code)) {
      seen.add(code);
      uniqueCodes.push(code);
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

  for (const code of uniqueCodes.slice(0, maxLookups)) {
    if (limiter.isBackedOff().backedOff) {
      stopReason = 'unavailable';
      break;
    }
    const acquired = limiter.tryAcquire(
      orgId,
      actorKey,
      params.skipMemberLimit ? { skipMemberLimit: true } : undefined,
    );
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

  // Persist non-household cache entries and metadata-only audit counts in a short write tx.
  // Never caches individual household (HKD) businesses.
  if (missesForWrite.length > 0) {
    try {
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
    } catch (error) {
      if (error instanceof DomainError && (error.code === 'TAX_LOOKUP_DISABLED' || error.code === 'TAX_LOOKUP_ORG_DISABLED')) {
        stopReason = 'disabled';
        fetchedByCode.clear();
        return {
          fetchedByCode,
          stopReason,
          persistedCount: 0,
        };
      } else {
        throw error;
      }
    }
  }

  return {
    fetchedByCode,
    stopReason,
    persistedCount: missesForWrite.length,
  };
}

export async function runCrmEnrichmentPreview({
  runtime,
  adapter,
  defaultLimiter,
  signatureAi,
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
  let taxLookupEnabled = prepared.taxLookupEnabled && provider.id !== 'off';
  let taxLookupApplied = false;
  let taxLookupStopReason: CrmEnrichmentPreviewOutput['taxLookupStopReason'] = null;

  if (input.includeTaxLookup && prepared.uncachedTaxLookupParties.length > 0) {
    if (!taxLookupEnabled) {
      taxLookupEnabled = false;
      taxLookupApplied = false;
      taxLookupStopReason = 'disabled';
    } else {
      // 2. Opt-in live Vietnam MST lookup outside any DB transaction (bounded, rate-limited).
      const targetParties = prepared.uncachedTaxLookupParties.slice(0, LIVE_MST_LOOKUP_CAP);
      const { fetchedByCode, stopReason } = await performBoundedMstBatchLookup({
        runtime,
        adapter,
        defaultLimiter,
        orgId,
        actor,
        taxCodes: targetParties.map((p) => p.taxCode),
      });

      let addedFromLiveLookup = 0;
      for (const p of targetParties) {
        const entry = fetchedByCode.get(p.taxCode);
        if (!entry || !entry.found || entry.household) continue;
        const address = cleanAddress(entry.address);
        if (!address) continue;
        const isMissing = !p.storedAddress || p.storedAddress.trim() === '';
        if (!isMissing && !hasMstAddressDrift(p.storedAddress, address)) continue;
        const mstStatus = classifyMstOperatingStatus(entry.statusText);
        const label =
          isMstRiskStatus(mstStatus) && entry.statusText ? `MST ${p.taxCode} · ${entry.statusText}` : `MST ${p.taxCode}`;
        addedFromLiveLookup += 1;
        items.push({
          id: `${p.partyId}:address:vietnam_mst_lookup`,
          partyId: p.partyId,
          partyKind: 'organization',
          partyName: p.partyName,
          partyVersion: p.partyVersion,
          field: 'address',
          source: 'vietnam_mst_lookup',
          sourceLabel: label,
          currentValue: p.storedAddress ?? null,
          proposedValue: address,
          isHumanVerified: p.isHumanVerified,
          tainted: true,
        });
      }

      taxLookupEnabled = true;
      taxLookupApplied = addedFromLiveLookup > 0;
      taxLookupStopReason = stopReason;
    }
  }

  // 3. Opt-in bounded Dy LLM signature/quote/booking refinement outside DB transactions (#9547).
  let aiSignatureState: CrmEnrichmentPreviewOutput['aiSignatureState'] = null;
  let aiSignatureApplied = false;
  if (input.includeAiSignature) {
    if (!signatureAi) {
      aiSignatureState = 'off';
    } else {
      const sigRes = await runCrmEnrichmentSignatureRefinement({
        ai: signatureAi,
        runtime,
        orgId,
        actor,
        input: {
          kind: input.kind,
          limit: Math.min(input.limit, 10),
          ...(input.partyId ? { partyId: input.partyId } : { partyIds: prepared.scannedPartyIds }),
        },
      });
      aiSignatureState = sigRes.ai;
      const allowedPartyIds = input.partyId ? new Set([input.partyId]) : new Set(prepared.scannedPartyIds);
      const existingKeys = new Set(items.map((item) => `${item.partyId}:${item.field}`));
      const existingTaxCodes = new Set(
        items.filter((item) => item.field === 'tax_code').map((item) => item.proposedValue.trim()),
      );
      for (const candidate of sigRes.items) {
        if (!allowedPartyIds.has(candidate.partyId)) continue;
        const key = `${candidate.partyId}:${candidate.field}`;
        if (existingKeys.has(key)) continue;
        if (candidate.field === 'tax_code') {
          const val = candidate.proposedValue.trim();
          if (existingTaxCodes.has(val)) continue;
          existingTaxCodes.add(val);
        }
        existingKeys.add(key);
        items.push(candidate);
        aiSignatureApplied = true;
      }
    }
  }

  return {
    items,
    partiesScanned: prepared.partiesScanned,
    taxLookupEnabled,
    taxLookupApplied,
    taxLookupStopReason,
    aiSignatureState,
    aiSignatureApplied,
  };
}

export async function runCrmHygieneSummary({
  runtime,
  adapter,
  defaultLimiter,
  orgId,
  actor,
  input,
}: {
  runtime: Runtime;
  adapter: PartyTaxLookupOptions | undefined;
  defaultLimiter: TaxLookupLimiter;
  orgId: string;
  actor: UserActor;
  input: CrmHygieneSummaryInput;
}): Promise<CrmHygieneSummaryOutput> {
  const prepared = await runtime.query<HygieneSummaryPrepared>(
    'crm.enrichment.hygiene_candidates',
    input,
    { actor, orgId },
  );
  const provider = adapter?.provider ?? offTaxLookupProvider;
  const effectiveEnabled = prepared.taxLookupEnabled && provider.id !== 'off';

  if (!input.includeTaxLookup || prepared.uncachedTaxLookupParties.length === 0) {
    return {
      bouncedEmails: prepared.bouncedEmails,
      mstRisks: prepared.mstRisks,
      summary: prepared.summary,
      taxLookupEnabled: effectiveEnabled,
      taxLookupApplied: false,
      taxLookupStopReason: null,
    };
  }

  if (!effectiveEnabled) {
    return {
      bouncedEmails: prepared.bouncedEmails,
      mstRisks: prepared.mstRisks,
      summary: prepared.summary,
      taxLookupEnabled: false,
      taxLookupApplied: false,
      taxLookupStopReason: 'disabled',
    };
  }

  const { stopReason, persistedCount } = await performBoundedMstBatchLookup({
    runtime,
    adapter,
    defaultLimiter,
    orgId,
    actor,
    taxCodes: prepared.uncachedTaxLookupParties.map((p) => p.taxCode),
  });

  if (persistedCount === 0) {
    return {
      bouncedEmails: prepared.bouncedEmails,
      mstRisks: prepared.mstRisks,
      summary: prepared.summary,
      taxLookupEnabled: true,
      taxLookupApplied: false,
      taxLookupStopReason: stopReason,
    };
  }

  // Re-read in a fresh short tx so newly cached MST risks carry authoritative DB cacheId & timestamps.
  const refreshed = await runtime.query<HygieneSummaryPrepared>(
    'crm.enrichment.hygiene_candidates',
    { limit: input.limit, includeTaxLookup: false },
    { actor, orgId },
  );

  return {
    bouncedEmails: refreshed.bouncedEmails,
    mstRisks: refreshed.mstRisks,
    summary: refreshed.summary,
    taxLookupEnabled: true,
    taxLookupApplied: true,
    taxLookupStopReason: stopReason,
  };
}

export async function runContactHygiene({
  runtime,
  mxChecker,
  orgId,
  actor,
  input,
  taxProviderActive,
}: {
  runtime: Runtime;
  mxChecker: MxHealthChecker;
  orgId: string;
  actor: UserActor;
  input: CrmPartyHygieneInput;
  taxProviderActive: boolean;
}): Promise<CrmPartyHygieneOutput> {
  // 1. Short DB read first (zero network I/O inside transaction).
  const dbRes = await runtime.query<PartyHygieneDbResult>(
    'crm.contact.hygiene_db',
    {
      partyId: input.partyId,
      ...(input.email !== undefined ? { email: input.email } : {}),
    },
    { actor, orgId },
  );

  // 2. Optional bounded DNS MX check outside any DB transaction.
  let mxStatus: MxHealthStatus = 'unchecked';
  if (input.checkMx && dbRes.domainToCheck) {
    mxStatus = await mxChecker.checkDomain(dbRes.domainToCheck, { orgId, userId: actor.userId });
  }

  return {
    partyId: dbRes.partyId,
    partyVersion: dbRes.partyVersion,
    emailRisk: dbRes.emailRisk ? { ...dbRes.emailRisk, mxStatus } : null,
    mstRisk: dbRes.mstRisk,
    checkedEmail: dbRes.checkedEmail,
    mxStatus,
    taxLookupEnabled: dbRes.taxLookupEnabled && taxProviderActive,
  };
}
