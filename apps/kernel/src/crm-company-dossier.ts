// SPDX-License-Identifier: AGPL-3.0-only
// Out-of-transaction Partner Pitch Deck & Company Profile Dossier orchestrator (#9552 Slice 2b + 2c):
// - Phase 1 (short read-only tx): crm.dossier.access verifies writer role, CRM app gate, target party/deal, org MST switch, and AI kill-switch/budget state.
// - Phase 2 (strictly outside DB tx):
//   (a) sandboxed document parsing via apps/extract (pdf_pages_text, docx_text, pptx_pages_text; buffers zeroed in finally);
//   (b) deterministic slide/page-cited claim + MST + URL extraction (works 100% with AI off);
//   (c) optional Dy AI draft via @ludy/agent InboxReader.draftCompanyDossier under withAiScope + 'crm.company_dossier' meter & DraftBudget,
//       falling back cleanly to the deterministic draft whenever AI is off, paused, budget-exhausted, rate-limited, refused, or unavailable;
//   (d) Vietnam MST cross-check via packages/kernel/src/tax-lookup.ts (respecting org switch, cache, rate limits, household exclusion);
//   (e) SSRF-safe public HTTPS website probe via apps/kernel/src/crm-enrichment-website.ts;
//   (f) Column 3 unverified gaps & meeting questions with explicit unlisted-SME disclosure.
// - Phase 3 (short write tx): crm.dossier.create persists the 3-column dossier through Runtime.execute() and optionally emits zero-PII crm.dossier_requested.
import {
  AiBudgetExhaustedError,
  withAiScope,
  type AiMeter,
  type CompanyDossierDraft,
  type InboxReader,
} from '@ludy/agent';
import {
  ExtractServiceError,
  type ExtractClient,
  type ExtractResult,
} from '@ludy/extract-contract';
import {
  isEnterpriseTaxCode,
  TaxLookupLimiter,
  TaxLookupUpstreamError,
  type PartyTaxLookupOptions,
  type PartyTaxLookupPrepareResult,
} from '@ludy/kernel';
import {
  CRM_DOSSIER_CLAIMS_MAX,
  CRM_DOSSIER_DOCX_MIME,
  CRM_DOSSIER_MAX_DOCX_BYTES,
  CRM_DOSSIER_MAX_PDF_BYTES,
  CRM_DOSSIER_MAX_PPTX_BYTES,
  CRM_DOSSIER_PDF_MIME,
  CRM_DOSSIER_PPTX_MIME,
  CRM_DOSSIER_RPC_MAX_BYTES,
  classifyMstOperatingStatus,
  isMstRiskStatus,
  normalizeTaxCode,
  zCrmDossierDeckClaims,
  zCrmDossierQuestion,
  type CrmCompanyDossier,
  type CrmDossierAllowedMime,
  type CrmDossierAnalyzeInput,
  type CrmDossierDeckClaims,
  type CrmDossierMstFact,
  type CrmDossierPublicVerified,
  type CrmDossierQuestion,
  type CrmDossierWebsiteFact,
  type PartyTaxLookupResult,
} from '@ludy/kernel-contract';
import { DomainError, type Runtime, type UserActor } from '@ludy/kernel-runtime';
import {
  buildUnverifiedAndQuestions,
  extractDeterministicCompanyDossier,
  normalizePublicHttpsOrigin,
  type CompanyDossierAccessResult,
  type DossierSourcePage,
} from '@ludy/mod-crm';
import type { DraftBudget } from './ai-draft-limit.ts';
import {
  createCompanyWebsiteProbeService,
  type WebsiteProbeService,
} from './crm-enrichment-website.ts';
import { getRuntimeExtractClient } from './hr-id-ocr.ts';
import { getPartyTaxLookupAdapter } from './tax-lookup-casso.ts';

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const;
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const;

export function maxBytesForDossierMime(mimeType: CrmDossierAllowedMime): number {
  if (mimeType === CRM_DOSSIER_DOCX_MIME) return CRM_DOSSIER_MAX_DOCX_BYTES;
  if (mimeType === CRM_DOSSIER_PPTX_MIME) return CRM_DOSSIER_MAX_PPTX_BYTES;
  return CRM_DOSSIER_MAX_PDF_BYTES;
}

export function classifyDossierMime(
  filename: string,
  rawMime: string,
  bytes: Uint8Array,
): CrmDossierAllowedMime | null {
  const ext = filename.trim().toLowerCase().split('.').pop() ?? '';
  const mime = rawMime.trim().toLowerCase();
  const isPdfMagic =
    bytes.byteLength >= PDF_MAGIC.length &&
    PDF_MAGIC.every((b, idx) => bytes[idx] === b);
  const isZipMagic =
    bytes.byteLength >= ZIP_MAGIC.length &&
    ZIP_MAGIC.every((b, idx) => bytes[idx] === b);

  if (ext === 'pdf' || mime === CRM_DOSSIER_PDF_MIME) {
    return isPdfMagic ? CRM_DOSSIER_PDF_MIME : null;
  }
  if (ext === 'docx' || mime === CRM_DOSSIER_DOCX_MIME) {
    return isZipMagic ? CRM_DOSSIER_DOCX_MIME : null;
  }
  if (ext === 'pptx' || mime === CRM_DOSSIER_PPTX_MIME) {
    return isZipMagic ? CRM_DOSSIER_PPTX_MIME : null;
  }
  return null;
}

export function decodeDossierBase64(rawBase64: string): Uint8Array {
  const cleaned = rawBase64.replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new DomainError('DOSSIER_FILE_INVALID', 422, 'Dữ liệu tài liệu đối tác không đúng định dạng base64');
  }
  const raw = Buffer.from(cleaned, 'base64');
  // Copy into a dedicated ArrayBuffer so zeroing uploaded bytes in finally never mutates Node's shared 8 KiB Buffer pool.
  const copy = new Uint8Array(raw);
  return copy;
}

const DOCX_SECTION_CHARS_MAX = 1_900;
const DOCX_SECTIONS_MAX = 40;

/** Splits continuous DOCX plain text into paragraph-aligned virtual sections so long profiles are not truncated at 2,000 chars. */
function splitDocxTextIntoPages(text: string): DossierSourcePage[] {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];
  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  const pages: DossierSourcePage[] = [];
  let current = '';
  for (const para of paragraphs) {
    if (pages.length >= DOCX_SECTIONS_MAX) break;
    if (para.length > DOCX_SECTION_CHARS_MAX) {
      if (current) {
        pages.push({ page: pages.length + 1, text: current });
        current = '';
      }
      for (let i = 0; i < para.length && pages.length < DOCX_SECTIONS_MAX; i += DOCX_SECTION_CHARS_MAX) {
        pages.push({ page: pages.length + 1, text: para.slice(i, i + DOCX_SECTION_CHARS_MAX) });
      }
      continue;
    }
    const candidate = current ? `${current}\n\n${para}` : para;
    if (candidate.length > DOCX_SECTION_CHARS_MAX && current) {
      pages.push({ page: pages.length + 1, text: current });
      current = para;
    } else {
      current = candidate;
    }
  }
  if (current && pages.length < DOCX_SECTIONS_MAX) {
    pages.push({ page: pages.length + 1, text: current });
  }
  return pages;
}

async function extractDeckPages(
  client: ExtractClient,
  mimeType: CrmDossierAllowedMime,
  bytes: Uint8Array,
): Promise<{ pages: DossierSourcePage[]; totalPages: number }> {
  try {
    if (mimeType === CRM_DOSSIER_PDF_MIME) {
      const res: ExtractResult<'pdf_pages_text'> = await client.extract('pdf_pages_text', bytes);
      if (!res.ok) {
        if (res.code === 'too_large') {
          throw new DomainError('DOSSIER_FILE_TOO_LARGE', 413, res.message);
        }
        throw new DomainError('DOSSIER_EXTRACT_FAILED', 422, res.message || 'Không đọc được nội dung tệp PDF');
      }
      return {
        totalPages: res.totalPages,
        pages: res.pages.map((p) => ({ page: p.page, text: p.text })),
      };
    }

    if (mimeType === CRM_DOSSIER_PPTX_MIME) {
      const res: ExtractResult<'pptx_pages_text'> = await client.extract('pptx_pages_text', bytes);
      if (!res.ok) {
        if (res.code === 'too_large') {
          throw new DomainError('DOSSIER_FILE_TOO_LARGE', 413, res.message);
        }
        throw new DomainError('DOSSIER_EXTRACT_FAILED', 422, res.message || 'Không đọc được nội dung tệp PowerPoint');
      }
      return {
        totalPages: res.totalPages,
        pages: res.pages.map((slide) => ({
          page: slide.page,
          text: slide.notes ? `${slide.text}\n${slide.notes}`.trim() : slide.text,
        })),
      };
    }

    const res: ExtractResult<'docx_text'> = await client.extract('docx_text', bytes);
    if (!res.ok) {
      if (res.code === 'too_large') {
        throw new DomainError('DOSSIER_FILE_TOO_LARGE', 413, res.message);
      }
      throw new DomainError('DOSSIER_EXTRACT_FAILED', 422, res.message || 'Không đọc được nội dung tệp Word (.docx)');
    }
    const pages = splitDocxTextIntoPages(res.text);
    return {
      totalPages: pages.length,
      pages,
    };
  } catch (error) {
    if (error instanceof DomainError) throw error;
    if (error instanceof ExtractServiceError) {
      throw new DomainError(
        'DOSSIER_EXTRACT_UNAVAILABLE',
        503,
        'Dịch vụ bóc tách tài liệu đang tạm bận hoặc chưa sẵn sàng, vui lòng thử lại sau',
      );
    }
    throw error;
  }
}

async function crossCheckMstOutOfTx(params: {
  runtime: Runtime;
  orgId: string;
  actor: UserActor;
  taxCode: string;
  taxLookupEnabled: boolean;
  adapter: PartyTaxLookupOptions | undefined;
  defaultLimiter: TaxLookupLimiter;
  now: () => Date;
}): Promise<CrmDossierMstFact> {
  const checkedAt = params.now().toISOString();
  const provider = params.adapter?.provider;
  if (!params.taxLookupEnabled || !provider || provider.id === 'off') {
    return {
      status: 'disabled',
      taxCode: params.taxCode,
      legalName: null,
      address: null,
      operatingStatus: null,
      riskLevel: 'unknown',
      source: null,
      checkedAt,
    };
  }

  try {
    const prep = await params.runtime.query<PartyTaxLookupPrepareResult>(
      'kernel.party.tax_lookup_prepare',
      { taxCode: params.taxCode, deploymentEnabled: true },
      { actor: params.actor, orgId: params.orgId },
    );

    if (prep.status === 'hit') {
      const recorded = await params.runtime.execute<PartyTaxLookupResult>(
        'kernel.party.tax_lookup',
        { mode: 'hit', taxCode: prep.normalized, provider: provider.id },
        { actor: params.actor, orgId: params.orgId },
      );
      if (recorded.household) {
        return {
          status: 'household_skipped',
          taxCode: prep.normalized,
          legalName: null,
          address: null,
          operatingStatus: null,
          riskLevel: 'unknown',
          source: recorded.source,
          checkedAt,
        };
      }

      if (!recorded.found) {
        return {
          status: 'not_found',
          taxCode: prep.normalized,
          legalName: null,
          address: null,
          operatingStatus: null,
          riskLevel: 'unknown',
          source: recorded.source,
          checkedAt,
        };
      }
      const statusClass = classifyMstOperatingStatus(recorded.statusText);
      const riskLevel =
        isMstRiskStatus(statusClass) ? 'warning' : statusClass === 'active' ? 'ok' : 'unknown';
      return {
        status: 'verified',
        taxCode: prep.normalized,
        legalName: recorded.name,
        address: recorded.address,
        operatingStatus: recorded.statusText,
        riskLevel,
        source: recorded.source,
        checkedAt,
      };
    }

    const limiter = params.adapter?.limiter ?? params.defaultLimiter;
    const acquired = limiter.tryAcquire(params.orgId, params.actor.userId);
    if (!acquired.ok) {
      return {
        status: 'error',
        taxCode: prep.normalized,
        legalName: null,
        address: null,
        operatingStatus: null,
        riskLevel: 'unknown',
        source: provider.id,
        checkedAt,
      };
    }

    const upstream = await provider.lookup(prep.normalized);
    if (upstream.household) {
      await params.runtime.execute<PartyTaxLookupResult>(
        'kernel.party.tax_lookup',
        {
          mode: 'miss',
          taxCode: prep.normalized,
          provider: provider.id,
          found: upstream.found,
          name: upstream.name,
          address: upstream.address,
          statusText: upstream.statusText,
          source: upstream.source,
          household: true,
        },
        { actor: params.actor, orgId: params.orgId },
      );
      return {
        status: 'household_skipped',
        taxCode: prep.normalized,
        legalName: null,
        address: null,
        operatingStatus: null,
        riskLevel: 'unknown',
        source: upstream.source,
        checkedAt,
      };
    }

    const recorded = await params.runtime.execute<PartyTaxLookupResult>(
      'kernel.party.tax_lookup',
      {
        mode: 'miss',
        taxCode: prep.normalized,
        provider: provider.id,
        found: upstream.found,
        name: upstream.name,
        address: upstream.address,
        statusText: upstream.statusText,
        source: upstream.source,
        household: false,
      },
      { actor: params.actor, orgId: params.orgId },
    );

    if (recorded.household) {
      return {
        status: 'household_skipped',
        taxCode: prep.normalized,
        legalName: null,
        address: null,
        operatingStatus: null,
        riskLevel: 'unknown',
        source: recorded.source,
        checkedAt,
      };
    }

    if (!recorded.found) {
      return {
        status: 'not_found',
        taxCode: prep.normalized,
        legalName: null,
        address: null,
        operatingStatus: null,
        riskLevel: 'unknown',
        source: recorded.source,
        checkedAt,
      };
    }
    const statusClass = classifyMstOperatingStatus(recorded.statusText);
    const riskLevel =
      isMstRiskStatus(statusClass) ? 'warning' : statusClass === 'active' ? 'ok' : 'unknown';
    return {
      status: 'verified',
      taxCode: prep.normalized,
      legalName: recorded.name,
      address: recorded.address,
      operatingStatus: recorded.statusText,
      riskLevel,
      source: recorded.source,
      checkedAt,
    };
  } catch (error) {
    if (error instanceof TaxLookupUpstreamError && error.kind === 'rate_limited') {
      const limiter = params.adapter?.limiter ?? params.defaultLimiter;
      limiter.triggerBackoff(error.retryAfterSeconds ? error.retryAfterSeconds * 1000 : undefined);
    }
    return {
      status: 'error',
      taxCode: params.taxCode,
      legalName: null,
      address: null,
      operatingStatus: null,
      riskLevel: 'unknown',
      source: provider.id,
      checkedAt,
    };
  }
}

export interface CompanyDossierAi {
  reader: Pick<InboxReader, 'draftCompanyDossier'> | null;
  meter?: ((actor: UserActor) => AiMeter) | undefined;
  budget: DraftBudget;
}

export interface AnalyzeCompanyDossierParams {
  runtime: Runtime;
  orgId: string;
  actor: UserActor;
  partyId?: string | undefined;
  dealId?: string | undefined;
  sourceFileId?: string | undefined;
  filename: string;
  mimeType: CrmDossierAllowedMime;
  bytes: Uint8Array;
  locale: 'vi' | 'en';
  requestExternalResearch: boolean;
  idempotencyKey?: string | undefined;
  extract?: ExtractClient | undefined;
  taxLookupAdapter?: PartyTaxLookupOptions | undefined;
  defaultTaxLookupLimiter?: TaxLookupLimiter | undefined;
  websiteProbe?: WebsiteProbeService | undefined;
  ai?: CompanyDossierAi | null | undefined;
  now?: (() => Date) | undefined;
}

const sharedTaxLookupLimiters = new WeakMap<Runtime, TaxLookupLimiter>();
const sharedWebsiteProbes = new WeakMap<Runtime, WebsiteProbeService>();
const companyDossierAiByRuntime = new WeakMap<Runtime, CompanyDossierAi>();

/** Registers per-Runtime Dy AI dossier drafter + meter + rate budget for both RPC and multipart HTTP routes. */
export function registerRuntimeCompanyDossierAi(runtime: Runtime, ai: CompanyDossierAi): void {
  companyDossierAiByRuntime.set(runtime, ai);
}

/** Shared per-Runtime MST tax lookup limiter used by both RPC and multipart HTTP routes. */
export function getSharedTaxLookupLimiter(runtime: Runtime): TaxLookupLimiter {
  let existing = sharedTaxLookupLimiters.get(runtime);
  if (!existing) {
    existing = new TaxLookupLimiter();
    sharedTaxLookupLimiters.set(runtime, existing);
  }
  return existing;
}

/** Shared per-Runtime SSRF-safe website probe service used by both RPC and multipart HTTP routes. */
export function getSharedWebsiteProbe(runtime: Runtime): WebsiteProbeService {
  let existing = sharedWebsiteProbes.get(runtime);
  if (!existing) {
    existing = createCompanyWebsiteProbeService();
    sharedWebsiteProbes.set(runtime, existing);
  }
  return existing;
}

async function runCompanyDossierAiDraft(params: {
  ai: CompanyDossierAi | null | undefined;
  orgId: string;
  actor: UserActor;
  pages: readonly DossierSourcePage[];
  locale: 'vi' | 'en';
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}): Promise<CompanyDossierDraft | null> {
  const { ai } = params;
  if (!ai?.reader || params.aiStopped || params.aiBudgetSpent || params.pages.length === 0) {
    return null;
  }
  const ticket = ai.budget.take(params.orgId, params.actor.userId);
  if (!ticket.allowed) {
    return null;
  }
  try {
    const run = () => ai.reader!.draftCompanyDossier({ pages: params.pages, locale: params.locale });
    const draft = ai.meter
      ? await withAiScope({ orgId: params.orgId, meter: ai.meter(params.actor) }, run)
      : await run();
    if (draft.pagesRead === 0) {
      ticket.refund?.();
      return null;
    }
    if (draft.source !== 'model') {
      if (draft.refusedCode) {
        console.error(`[crm-company-dossier] AI draft refused: ${draft.refusedCode}`);
      }
      return null;
    }
    return draft;
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
    } else {
      console.error('[crm-company-dossier] AI draft failed', error instanceof Error ? error.name : typeof error);
    }
    return null;
  } finally {
    ticket.release();
  }
}

function applyAiCompanyDossierDraft(
  deterministicDeck: CrmDossierDeckClaims,
  aiDraft: CompanyDossierDraft | null,
  totalPages: number,
): { deckClaims: CrmDossierDeckClaims; extraQuestions: CrmDossierQuestion[] } {
  if (!aiDraft || aiDraft.source !== 'model') {
    return { deckClaims: deterministicDeck, extraQuestions: [] };
  }

  const extraQuestions: CrmDossierQuestion[] = [];
  for (const gap of aiDraft.gaps) {
    if (gap.kind !== 'question') continue;
    const parsedQ = zCrmDossierQuestion.safeParse({ topic: gap.topic, text: gap.text });
    if (parsedQ.success) {
      extraQuestions.push(parsedQ.data);
    }
  }

  if (aiDraft.claims.length === 0 && extraQuestions.length === 0) {
    return { deckClaims: deterministicDeck, extraQuestions: [] };
  }

  const candidateDeck: CrmDossierDeckClaims = {
    source: 'model',
    pagesRead: aiDraft.pagesRead,
    totalPages: Math.max(totalPages, deterministicDeck.totalPages, aiDraft.pagesRead),
    truncated: aiDraft.truncated || deterministicDeck.truncated,
    detectedCompanyName: deterministicDeck.detectedCompanyName,
    claims:
      aiDraft.claims.length > 0
        ? aiDraft.claims.slice(0, CRM_DOSSIER_CLAIMS_MAX).map((c) => ({
            page: c.page,
            topic: c.topic,
            quote: c.quote,
            basis: c.basis,
            needsVerification: c.needsVerification,
          }))
        : deterministicDeck.claims,
    identifiers: deterministicDeck.identifiers,
  };

  const parsedDeck = zCrmDossierDeckClaims.safeParse(candidateDeck);
  if (!parsedDeck.success) {
    return { deckClaims: deterministicDeck, extraQuestions: [] };
  }

  return { deckClaims: parsedDeck.data, extraQuestions };
}

/**
 * Full out-of-transaction Partner Pitch Deck & Company Profile Dossier orchestrator.
 * Runs sandboxed PDF/DOCX/PPTX parsing, deterministic claim/identifier extraction,
 * Vietnam MST cross-check, and SSRF-safe website verification outside DB transactions,
 * then writes the 3-column dossier through Runtime.execute().
 */
export async function analyzeCompanyDossier(params: AnalyzeCompanyDossierParams): Promise<CrmCompanyDossier> {
  const now = params.now ?? (() => new Date());

  // Phase 1 + sandboxed extraction: always zero uploaded bytes in finally even if preflight throws.
  let access: CompanyDossierAccessResult;
  let pages: DossierSourcePage[];
  let totalPages: number;
  try {
    // Phase 1: short read-only tx verifying access, CRM app gate, target company/deal, and idempotent replay.
    access = await params.runtime.query<CompanyDossierAccessResult>(
      'crm.dossier.access',
      {
        ...(params.partyId ? { partyId: params.partyId } : {}),
        ...(params.dealId ? { dealId: params.dealId } : {}),
        ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
        sourceFilename: params.filename,
      },
      { actor: params.actor, orgId: params.orgId },
    );
    if (access.existingDossier) {
      return access.existingDossier;
    }

    if (params.bytes.byteLength === 0) {
      throw new DomainError('DOSSIER_FILE_INVALID', 422, 'Tệp hồ sơ đối tác rỗng');
    }
    const maxBytes = maxBytesForDossierMime(params.mimeType);
    if (params.bytes.byteLength > maxBytes) {
      const maxMb = Math.round(maxBytes / (1024 * 1024));
      throw new DomainError('DOSSIER_FILE_TOO_LARGE', 413, `Tệp vượt quá giới hạn ${maxMb} MB`);
    }
    const verifiedMime = classifyDossierMime(params.filename, params.mimeType, params.bytes);
    if (verifiedMime !== params.mimeType) {
      throw new DomainError(
        'DOSSIER_FILE_UNSUPPORTED',
        415,
        'Nội dung tệp không khớp định dạng PDF, DOCX hoặc PPTX hợp lệ',
      );
    }

    const client = params.extract ?? getRuntimeExtractClient(params.runtime);
    if (!client) {
      throw new DomainError(
        'DOSSIER_EXTRACT_UNAVAILABLE',
        503,
        'Dịch vụ bóc tách tài liệu sandbox (ludy-extract) chưa được cấu hình trên máy chủ',
      );
    }

    const extracted = await extractDeckPages(client, params.mimeType, params.bytes);
    pages = extracted.pages;
    totalPages = extracted.totalPages;
  } finally {
    params.bytes.fill(0);
  }

  // Deterministic slide/page-cited claim + MST + website extraction (works 100% with AI off).
  const deterministicDeck = extractDeterministicCompanyDossier({ pages, totalPages });

  // Pick MST to cross-check: prefer code extracted from deck, else fallback to company card MST.
  const deckTaxCode = deterministicDeck.identifiers.taxCodes[0]?.value ?? null;
  const partyTaxNormalized = access.partyTaxCode ? normalizeTaxCode(access.partyTaxCode) : null;
  const candidateTaxCode = deckTaxCode ?? (isEnterpriseTaxCode(partyTaxNormalized) ? partyTaxNormalized : null);

  // Pick public HTTPS website to probe: prefer deck URL, else fallback to company card website.
  const deckWebsite = deterministicDeck.identifiers.websites[0]?.url ?? null;
  const partyWebsiteOrigin = access.partyWebsite ? normalizePublicHttpsOrigin(access.partyWebsite)?.url ?? null : null;
  const candidateWebsite = deckWebsite ?? partyWebsiteOrigin;

  const adapter = params.taxLookupAdapter ?? getPartyTaxLookupAdapter(params.runtime);
  const limiter = params.defaultTaxLookupLimiter ?? getSharedTaxLookupLimiter(params.runtime);
  const websiteProbe = params.websiteProbe ?? getSharedWebsiteProbe(params.runtime);
  const ai = params.ai !== undefined ? params.ai : companyDossierAiByRuntime.get(params.runtime);

  // Run MST cross-check, SSRF-safe website probe, and optional metered Dy AI draft concurrently outside any DB transaction.
  const [mstFact, websiteFact, aiDraft] = await Promise.all([
    candidateTaxCode
      ? crossCheckMstOutOfTx({
          runtime: params.runtime,
          orgId: params.orgId,
          actor: params.actor,
          taxCode: candidateTaxCode,
          taxLookupEnabled: access.taxLookupEnabled,
          adapter,
          defaultLimiter: limiter,
          now,
        })
      : Promise.resolve<CrmDossierMstFact | null>(null),
    candidateWebsite
      ? websiteProbe
          .probe({ url: candidateWebsite, orgId: params.orgId, userId: params.actor.userId })
          .then<CrmDossierWebsiteFact>((res) => ({
            status: res.domainStatus,
            normalizedUrl: res.normalizedUrl || candidateWebsite,
            domain: res.domain,
            httpStatus: res.httpStatus,
            title: res.title,
            siteName: res.siteName,
            description: res.description,
            logoUrl: res.logoUrl,
            probedAt: res.probedAt,
          }))
          .catch(() => null)
      : Promise.resolve<CrmDossierWebsiteFact | null>(null),
    runCompanyDossierAiDraft({
      ai,
      orgId: params.orgId,
      actor: params.actor,
      pages,
      locale: params.locale,
      aiStopped: access.aiStopped === true,
      aiBudgetSpent: access.aiBudgetSpent === true,
    }),
  ]);

  const { deckClaims, extraQuestions } = applyAiCompanyDossierDraft(deterministicDeck, aiDraft, totalPages);

  const publicVerified: CrmDossierPublicVerified = {
    mst: mstFact,
    website: websiteFact,
    mcpResearch: [],
  };

  const unverifiedAndQuestions = buildUnverifiedAndQuestions({
    deckClaims,
    mst: mstFact,
    website: websiteFact,
    locale: params.locale,
    ...(extraQuestions.length > 0 ? { extraQuestions } : {}),
  });

  // When idempotencyKey is supplied, omit volatile lookup timestamps so retries hash identically and replay cleanly;
  // companyDossierCreate stamps ctx.now inside the transaction on first execution.
  const createPublicVerified = params.idempotencyKey
    ? {
        mst: mstFact ? { ...mstFact, checkedAt: undefined } : null,
        website: websiteFact ? { ...websiteFact, probedAt: undefined } : null,
        mcpResearch: [] as CrmDossierPublicVerified['mcpResearch'],
      }
    : publicVerified;

  // Phase 3: short write tx through Runtime.execute() returning only { id } (zero PII in idempotency_key.response),
  // followed by live read via crm.dossier.get.
  // When idempotencyKey is supplied, a concurrent duplicate request may race and commit first with a different
  // deterministic vs AI-drafted payload; on IDEMPOTENCY_MISMATCH, re-verify via crm.dossier.access (which enforces
  // command, target party/deal, and filename match) and replay the winning dossier cleanly.
  let created: { id: string };
  try {
    created = await params.runtime.execute<{ id: string }>(
      'crm.dossier.create',
      {
        partyId: access.partyId,
        dealId: access.dealId,
        sourceFileId: params.sourceFileId ?? null,
        sourceFilename: params.filename,
        status: 'ready',
        deckClaims,
        publicVerified: createPublicVerified,
        unverifiedAndQuestions,
        requestExternalResearch: params.requestExternalResearch,
      },
      {
        actor: params.actor,
        orgId: params.orgId,
        ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
      },
    );
  } catch (error: unknown) {
    if (params.idempotencyKey && error instanceof DomainError && error.code === 'IDEMPOTENCY_MISMATCH') {
      const replay = await params.runtime.query<CompanyDossierAccessResult>(
        'crm.dossier.access',
        {
          ...(params.partyId ? { partyId: params.partyId } : {}),
          ...(params.dealId ? { dealId: params.dealId } : {}),
          idempotencyKey: params.idempotencyKey,
          sourceFilename: params.filename,
        },
        { actor: params.actor, orgId: params.orgId },
      );
      if (replay.existingDossier) {
        return replay.existingDossier;
      }
    }
    throw error;
  }
  return params.runtime.query<CrmCompanyDossier>(
    'crm.dossier.get',
    { dossierId: created.id },
    { actor: params.actor, orgId: params.orgId },
  );
}

/** Inline base64 RPC entrypoint (<= 700 KiB raw binary; larger files use multipart POST /api/crm/company-dossier/upload). */
export async function analyzeCompanyDossierFromBase64(params: {
  runtime: Runtime;
  orgId: string;
  actor: UserActor;
  input: CrmDossierAnalyzeInput;
  extract?: ExtractClient | undefined;
  taxLookupAdapter?: PartyTaxLookupOptions | undefined;
  defaultTaxLookupLimiter?: TaxLookupLimiter | undefined;
  websiteProbe?: WebsiteProbeService | undefined;
  ai?: CompanyDossierAi | null | undefined;
  now?: (() => Date) | undefined;
}): Promise<CrmCompanyDossier> {
  const bytes = decodeDossierBase64(params.input.fileBase64);
  if (bytes.byteLength > CRM_DOSSIER_RPC_MAX_BYTES) {
    bytes.fill(0);
    throw new DomainError(
      'DOSSIER_FILE_TOO_LARGE',
      413,
      'Tệp lớn hơn 700 KB vui lòng tải lên qua đường tải tệp trực tiếp (POST /api/crm/company-dossier/upload)',
    );
  }
  return analyzeCompanyDossier({
    runtime: params.runtime,
    orgId: params.orgId,
    actor: params.actor,
    partyId: params.input.partyId,
    dealId: params.input.dealId,
    filename: params.input.filename,
    mimeType: params.input.mimeType,
    bytes,
    locale: params.input.locale,
    requestExternalResearch: params.input.requestExternalResearch,
    idempotencyKey: params.input.idempotencyKey,
    extract: params.extract,
    taxLookupAdapter: params.taxLookupAdapter,
    defaultTaxLookupLimiter: params.defaultTaxLookupLimiter,
    websiteProbe: params.websiteProbe,
    ai: params.ai,
    now: params.now,
  });
}
