// SPDX-License-Identifier: AGPL-3.0-only
// Out-of-transaction worker runner for CRM batch B2B company enrichment (DOS/Ludy#9546):
//   1. Claims the queued run and reads up to 100 active B2B company targets inside short DB transactions.
//   2. Outside any DB transaction, performs rate-limited Vietnam MST lookups (never caching household
//      businesses, persisting non-household cache entries via kernel.party.tax_lookup_batch), SSRF-safe
//      HTTPS-only website metadata probes (concurrency <= 4, no cookies/redirects), and small raster logo
//      thumbnail fetches (<= 12 KiB PNG/JPEG/WebP/ICO encoded as data: URIs for CSP compliance).
//   3. Records sanitized enterprise results via crm.enrichment.batch_scan.record so humans review and
//      approve updates via crm.enrichment.apply.
import {
  ENRICHMENT_BATCH_LOGO_DATA_URI_RE,
  ENRICHMENT_BATCH_MAX_COMPANIES,
  hasMstAddressDrift,
  normalizePartyWebsite,
  type CrmEnrichmentCandidate,
  type CrmEnrichmentWebsiteProbeOutput,
  type EnrichmentBatchCompanyResult,
  type EnrichmentBatchStopReason,
} from '@ludy/kernel-contract';
import {
  TaxLookupLimiter,
  isHouseholdTaxLookupResult,
  type TaxLookupResult,
} from '@ludy/kernel';
import { guardedRequest, type EgressOptions, type Runtime } from '@ludy/kernel-runtime';
import type { EnrichmentBatchClaimResult, EnrichmentBatchPrepareResult } from '@ludy/mod-crm';
import { performBoundedMstBatchLookup } from './crm-enrichment-preview.ts';
import {
  createCompanyWebsiteProbeService,
  normalizePublicHttpsUrl,
  type WebsiteProbeOptions,
  type WebsiteProbeService,
} from './crm-enrichment-website.ts';
import { getPartyTaxLookupAdapter } from './tax-lookup-casso.ts';

const WEBSITE_PROBE_CONCURRENCY = 4;
const LOGO_THUMB_MAX_BYTES = 12 * 1024;
const LOGO_THUMB_TIMEOUT_MS = 4_000;
const LOGO_THUMB_ACCEPT = 'image/png,image/jpeg,image/webp,image/x-icon;q=0.9';
const BATCH_ACTOR = { type: 'system' as const, component: 'crm.enrichment.batch' };

function sanitizeLine(raw: string | null | undefined, maxLen: number): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen).trim() || null;
}

function sniffRasterImageMime(bytes: Uint8Array): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/x-icon' | null {
  if (bytes.byteLength < 4) return null;
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
    return 'image/x-icon';
  }
  return null;
}

function isSameSiteOrSubdomain(logoUrl: string, siteUrl: string): boolean {
  const safeLogo = normalizePublicHttpsUrl(logoUrl);
  const safeSite = normalizePublicHttpsUrl(siteUrl);
  if (!safeLogo || !safeSite) return false;
  const logoHost = safeLogo.hostname.toLowerCase();
  const siteBase = safeSite.hostname.toLowerCase().replace(/^www\./, '');
  if (!siteBase.includes('.')) return false;
  return logoHost === siteBase || logoHost.endsWith(`.${siteBase}`);
}

async function fetchSafeLogoDataUrl(
  logoUrl: string,
  siteUrl: string,
  runRequest: typeof guardedRequest,
  resolve: EgressOptions['resolve'] | undefined,
): Promise<string | null> {
  if (!isSameSiteOrSubdomain(logoUrl, siteUrl)) return null;
  const parsed = normalizePublicHttpsUrl(logoUrl);
  if (!parsed) return null;

  try {
    const response = await runRequest(
      parsed.toString(),
      {
        method: 'GET',
        headers: { accept: LOGO_THUMB_ACCEPT },
      },
      {
        httpsOnly: true,
        maxRedirects: 0,
        timeoutMs: LOGO_THUMB_TIMEOUT_MS,
        maxBytes: LOGO_THUMB_MAX_BYTES,
        overLimit: 'fail',
        accept: LOGO_THUMB_ACCEPT,
        ...(resolve ? { resolve } : {}),
      },
    );
    if (response.status !== 200 || response.body.byteLength === 0 || response.body.byteLength > LOGO_THUMB_MAX_BYTES) {
      return null;
    }
    const mime = sniffRasterImageMime(response.body);
    if (!mime) return null;
    const dataUrl = `data:${mime};base64,${Buffer.from(response.body).toString('base64')}`;
    if (dataUrl.length > 20_000 || !ENRICHMENT_BATCH_LOGO_DATA_URI_RE.test(dataUrl)) return null;
    return dataUrl;
  } catch {
    return null;
  }
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results: R[] = [];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export interface RunCrmEnrichmentBatchDeps {
  runtime: Runtime;
  defaultTaxLimiter: TaxLookupLimiter;
  websiteProbe?: WebsiteProbeService;
  websiteProbeOptions?: WebsiteProbeOptions;
}

export async function runCrmEnrichmentBatchJob(
  deps: RunCrmEnrichmentBatchDeps,
  orgId: string,
  runId: string,
): Promise<{ status: 'skipped' | 'completed' | 'failed'; scannedCount: number; suggestionCount: number }> {
  const claim = await deps.runtime.execute<EnrichmentBatchClaimResult>(
    'crm.enrichment.batch_scan.claim',
    { runId },
    { actor: BATCH_ACTOR, orgId },
  );
  if (!claim.claimed) {
    return { status: 'skipped', scannedCount: 0, suggestionCount: 0 };
  }

  let prepared: EnrichmentBatchPrepareResult;
  try {
    prepared = await deps.runtime.query<EnrichmentBatchPrepareResult>(
      'crm.enrichment.batch_scan.prepare_targets',
      { runId },
      { actor: BATCH_ACTOR, orgId },
    );

    const targets = prepared.targets.slice(0, ENRICHMENT_BATCH_MAX_COMPANIES);
    const adapter = getPartyTaxLookupAdapter(deps.runtime);
    const taxProvider = adapter?.provider;
    const taxProviderEnabled = prepared.taxLookupEnabled && taxProvider !== undefined && taxProvider.id !== 'off';
    const effectiveLimiter = adapter?.limiter ?? deps.defaultTaxLimiter;

    // 1. Live MST lookup for uncached enterprise tax codes (rate-limited, zero DB tx open).
    let mstStopReason: EnrichmentBatchStopReason | null = null;
    const liveTaxByCode = new Map<string, TaxLookupResult & { household: boolean }>();

    if (prepared.includeMst) {
      const uncachedCodes = targets
        .filter((t) => t.taxCode !== null && t.cachedTax === null)
        .map((t) => t.taxCode!);

      if (uncachedCodes.length > 0) {
        if (!taxProviderEnabled) {
          mstStopReason = 'disabled';
        } else {
          const hourRemaining = Math.max(0, effectiveLimiter.orgPerHour - prepared.recentTaxLookups.hourCount);
          const dayRemaining = Math.max(0, effectiveLimiter.orgPerDay - prepared.recentTaxLookups.dayCount);
          const maxLookups = Math.min(ENRICHMENT_BATCH_MAX_COMPANIES, hourRemaining, dayRemaining);
          if (maxLookups <= 0) {
            mstStopReason = 'rate_limit';
          } else {
            const mstOut = await performBoundedMstBatchLookup({
              runtime: deps.runtime,
              adapter,
              defaultLimiter: deps.defaultTaxLimiter,
              orgId,
              actor: BATCH_ACTOR,
              taxCodes: uncachedCodes,
              limiterActorKey: 'batch',
              skipMemberLimit: true,
              maxLookups,
            });
            mstStopReason = mstOut.stopReason;
            if (mstStopReason === null && new Set(uncachedCodes).size > maxLookups) {
              mstStopReason = 'rate_limit';
            }
            for (const [code, val] of mstOut.fetchedByCode) {
              liveTaxByCode.set(code, val);
            }
          }
        }
      }
    }

    // 2. Deduplicated SSRF-safe HTTPS-only website & small raster logo probes outside any DB transaction.
    const probeService =
      deps.websiteProbe ??
      createCompanyWebsiteProbeService({
        ...deps.websiteProbeOptions,
        perUserPerMinute: deps.websiteProbeOptions?.perUserPerMinute ?? 120,
        perOrgPerMinute: deps.websiteProbeOptions?.perOrgPerMinute ?? 120,
      });
    const runLogoRequest = deps.websiteProbeOptions?.request ?? guardedRequest;
    const resolveLogoHost = deps.websiteProbeOptions?.resolve;

    const targetUrlByParty = new Map<string, { url: string; derived: boolean }>();
    const uniqueUrls: string[] = [];
    const seenUrls = new Set<string>();

    if (prepared.includeWebsite) {
      for (const target of targets) {
        const stored = sanitizeLine(target.storedWebsite, 512);
        const derivedUrl = !stored && target.corporateEmailDomain ? `https://${target.corporateEmailDomain}` : null;
        const urlToProbe = stored ?? derivedUrl;
        if (!urlToProbe) continue;
        targetUrlByParty.set(target.partyId, { url: urlToProbe, derived: derivedUrl !== null });
        if (!seenUrls.has(urlToProbe)) {
          seenUrls.add(urlToProbe);
          uniqueUrls.push(urlToProbe);
        }
      }
    }

    const probeEntries = await mapWithConcurrency(
      uniqueUrls,
      WEBSITE_PROBE_CONCURRENCY,
      async (url): Promise<[string, CrmEnrichmentWebsiteProbeOutput]> => [
        url,
        await probeService.probe({ url, orgId, userId: `batch:${runId}` }),
      ],
    );
    const probeByUrl = new Map<string, CrmEnrichmentWebsiteProbeOutput>(probeEntries);

    const logoCacheKey = (siteUrl: string, logoUrl: string) => `${siteUrl}\0${logoUrl}`;
    const uniqueLogoPairs: Array<{ cacheKey: string; logoUrl: string; siteUrl: string }> = [];
    const seenLogos = new Set<string>();
    for (const [, probe] of probeEntries) {
      if (probe.domainStatus !== 'reachable' || !probe.logoUrl || !probe.normalizedUrl) continue;
      const cacheKey = logoCacheKey(probe.normalizedUrl, probe.logoUrl);
      if (seenLogos.has(cacheKey)) continue;
      seenLogos.add(cacheKey);
      uniqueLogoPairs.push({ cacheKey, logoUrl: probe.logoUrl, siteUrl: probe.normalizedUrl });
    }
    const logoEntries = await mapWithConcurrency(
      uniqueLogoPairs,
      WEBSITE_PROBE_CONCURRENCY,
      async ({ cacheKey, logoUrl, siteUrl }): Promise<[string, string | null]> => [
        cacheKey,
        await fetchSafeLogoDataUrl(logoUrl, siteUrl, runLogoRequest, resolveLogoHost),
      ],
    );
    const logoDataByUrl = new Map<string, string | null>(logoEntries);

    // 3. Build sanitized enterprise results & count proposals (storage keeps candidates minimal at [] and batchRunGet computes fresh candidates).
    const companyResults: EnrichmentBatchCompanyResult[] = [];
    let mstHitCount = 0;
    let websiteHitCount = 0;
    let logoHitCount = 0;
    let suggestionCount = 0;
    let errorCount = 0;

    for (const target of targets) {
      let companySuggestionCount = 0;
      let mstFound = false;
      let mstName: string | null = null;
      let mstAddress: string | null = null;
      let mstStatusText: string | null = null;

      if (prepared.includeMst && target.taxCode) {
        const cached = target.cachedTax;
        const fetched = liveTaxByCode.get(target.taxCode);
        const taxHit = cached ?? fetched ?? null;
        const household =
          taxHit === null
            ? false
            : (fetched ? fetched.household : false) ||
              isHouseholdTaxLookupResult({ name: taxHit.name, statusText: taxHit.statusText });

        if (taxHit && taxHit.found && !household) {
          mstFound = true;
          mstName = sanitizeLine(taxHit.name, 500);
          mstAddress = sanitizeLine(taxHit.address, 500);
          mstStatusText = sanitizeLine(taxHit.statusText, 200);
          mstHitCount += 1;

          if (mstAddress && (!target.storedAddress?.trim() || hasMstAddressDrift(target.storedAddress, mstAddress))) {
            companySuggestionCount += 1;
          }
        }
      }

      const siteTarget = targetUrlByParty.get(target.partyId);
      const probe = siteTarget ? probeByUrl.get(siteTarget.url) : undefined;
      let websiteStatus: CrmEnrichmentWebsiteProbeOutput['domainStatus'] | null = null;
      let websiteHttpStatus: number | null = null;
      let websiteTitle: string | null = null;
      let websiteSiteName: string | null = null;
      let websiteDescription: string | null = null;
      let websiteLogoUrl: string | null = null;
      let websiteLogoDataUrl: string | null = null;
      let derivedFromEmailDomain = false;
      let errorCode: string | null = null;
      let websiteUrl = sanitizeLine(target.storedWebsite, 512);

      if (probe && siteTarget) {
        websiteStatus = probe.domainStatus;
        websiteHttpStatus = probe.httpStatus;
        websiteTitle = probe.title;
        websiteSiteName = probe.siteName;
        websiteDescription = probe.description;
        websiteLogoUrl = probe.logoUrl;
        websiteLogoDataUrl =
          probe.logoUrl && probe.normalizedUrl
            ? (logoDataByUrl.get(logoCacheKey(probe.normalizedUrl, probe.logoUrl)) ?? null)
            : null;
        derivedFromEmailDomain = siteTarget.derived;
        if (probe.domainStatus === 'reachable') {
          websiteHitCount += 1;
          if (websiteLogoDataUrl) logoHitCount += 1;
          if (probe.normalizedUrl) websiteUrl = probe.normalizedUrl;
          if (siteTarget.derived && !target.storedWebsite?.trim() && probe.normalizedUrl) {
            const normSite = normalizePartyWebsite(probe.normalizedUrl);
            if (normSite) {
              companySuggestionCount += 1;
            }
          }
        } else {
          errorCount += 1;
          errorCode = `WEBSITE_${probe.domainStatus.toUpperCase()}`;
        }
      }

      suggestionCount += companySuggestionCount;
      const candidates: CrmEnrichmentCandidate[] = [];
      companyResults.push({
        partyId: target.partyId,
        partyName: sanitizeLine(target.partyName, 300) ?? target.partyId,
        partyVersion: target.partyVersion,
        taxCode: sanitizeLine(target.taxCode, 40),
        websiteUrl,
        mstFound,
        mstName,
        mstAddress,
        mstStatusText,
        websiteStatus,
        websiteHttpStatus,
        websiteTitle,
        websiteSiteName,
        websiteDescription,
        websiteLogoUrl,
        websiteLogoDataUrl,
        derivedFromEmailDomain,
        candidates,
        errorCode,
      });
    }

    await deps.runtime.execute(
      'crm.enrichment.batch_scan.record',
      {
        runId,
        status: 'completed',
        scannedCount: targets.length,
        mstHitCount,
        websiteHitCount,
        logoHitCount,
        suggestionCount,
        errorCount,
        stopReason: mstStopReason,
        results: companyResults,
      },
      { actor: BATCH_ACTOR, orgId },
    );

    return {
      status: 'completed',
      scannedCount: targets.length,
      suggestionCount,
    };
  } catch (error) {
    await deps.runtime
      .execute(
        'crm.enrichment.batch_scan.record',
        {
          runId,
          status: 'failed',
          scannedCount: 0,
          mstHitCount: 0,
          websiteHitCount: 0,
          logoHitCount: 0,
          suggestionCount: 0,
          errorCount: 1,
          stopReason: 'unavailable',
          results: [],
        },
        { actor: BATCH_ACTOR, orgId },
      )
      .catch(() => {});
    throw error;
  }
}
