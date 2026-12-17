// SPDX-License-Identifier: AGPL-3.0-only
// Dy's opt-in bounded email-signature, quote, and booking refinement orchestrator on the API side (#9547):
//   1. Reads org AI kill switches, budget, caller-scoped parties missing fields (capped at 5), and bounded
//      first-party snippets inside a short read-only transaction (`crm.enrichment.signature_ai_source`).
//   2. Outside any DB transaction, runs one metered model call (`crm.enrichment_signature`) under DraftBudget
//      with zero tools, ADR-0018 prompt fencing, and strict per-party verbatim verification.
//   3. Resolves extracted companies via matchOrgCompanyRef (linking existing orgs or proposing createCompany: true),
//      guards against taken tax codes, never writes business tables directly, and records an IDs/counts-only
//      audit event via `crm.enrichment.signature_audit`.
import {
  AiBudgetExhaustedError,
  type EnrichmentSignatureExtractInput,
  type EnrichmentSignatureExtractResult,
  type InboxReader,
} from '@ludy/agent';
import {
  ENRICHMENT_SOURCE_LABEL_MAX,
  type CrmEnrichmentCandidate,
  type CrmEnrichmentSignatureInput,
  type CrmEnrichmentSignatureOutput,
  type EnrichmentAiState,
  type EnrichmentField,
  type EnrichmentSource,
} from '@ludy/kernel-contract';
import {
  foldCompanyKey,
  hasCorporateNameCue,
  matchOrgCompanyRef,
  type EnrichmentSignatureAiSourceOutput,
  type SignatureAiPartySource,
} from '@ludy/mod-crm';
import type { Runtime, UserActor } from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface CrmEnrichmentSignatureAi {
  reader: Pick<InboxReader, 'extractEnrichmentSignature'> | null;
  budget: DraftBudget;
}

export function crmEnrichmentSignatureAi(
  reader: CrmEnrichmentSignatureAi['reader'],
  budget: DraftBudget,
): CrmEnrichmentSignatureAi {
  return { reader, budget };
}

function cleanSourceLabel(raw: string): string {
  const cleaned = raw
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length <= ENRICHMENT_SOURCE_LABEL_MAX
    ? cleaned
    : cleaned.slice(0, ENRICHMENT_SOURCE_LABEL_MAX).trim();
}

function mapExtractedToCandidates(
  result: Extract<EnrichmentSignatureExtractResult, { kind: 'extracted' }>,
  source: EnrichmentSignatureAiSourceOutput,
): CrmEnrichmentCandidate[] {
  const partyById = new Map<string, SignatureAiPartySource>();
  for (const p of source.parties) {
    partyById.set(p.partyId, p);
  }
  const takenTaxSet = new Set(source.takenTaxCodes);
  const excludedEmailSet = new Set(source.excludedEmails.map((e) => e.trim().toLowerCase()).filter(Boolean));
  const excludedDomainSet = new Set(source.excludedDomains);
  const candidates: CrmEnrichmentCandidate[] = [];

  for (const item of result.items) {
    const party = partyById.get(item.partyId);
    if (!party) continue;

    const addField = (params: {
      field: EnrichmentField;
      source: EnrichmentSource;
      sourceLabel: string;
      proposedValue: string;
      proposedLabel?: string | undefined;
      createCompany?: boolean | undefined;
    }) => {
      candidates.push({
        id: `${party.partyId}:${params.field}:${params.source}:ai`,
        partyId: party.partyId,
        partyKind: party.partyKind,
        partyName: party.partyName,
        partyVersion: party.partyVersion,
        field: params.field,
        source: params.source,
        sourceLabel: cleanSourceLabel(params.sourceLabel),
        currentValue:
          params.field === 'email'
            ? party.currentValues.email
            : params.field === 'phone'
              ? party.currentValues.phone
              : params.field === 'company'
                ? party.currentValues.companyId
                : params.field === 'job_title'
                  ? party.currentValues.jobTitle
                  : params.field === 'tax_code'
                    ? party.currentValues.taxCode
                    : params.field === 'address'
                      ? party.currentValues.address
                      : party.currentValues.website,
        proposedValue: params.proposedValue,
        ...(params.proposedLabel !== undefined ? { proposedLabel: params.proposedLabel } : {}),
        ...(params.createCompany === true ? { createCompany: true } : {}),
        refinedByAi: true,
        isHumanVerified: party.isFieldHumanVerified[params.field],
        tainted: true,
      });
    };

    if (item.fields.email && item.citations.email) {
      const normalizedEmail = item.fields.email.trim().toLowerCase();
      if (!excludedEmailSet.has(normalizedEmail)) {
        addField({
          field: 'email',
          source: item.citations.email.sourceKind,
          sourceLabel: item.citations.email.excerpt || item.citations.email.sourceLabel,
          proposedValue: normalizedEmail,
        });
      }
    }
    if (item.fields.phone && item.citations.phone) {
      addField({
        field: 'phone',
        source: item.citations.phone.sourceKind,
        sourceLabel: item.citations.phone.excerpt || item.citations.phone.sourceLabel,
        proposedValue: item.fields.phone,
      });
    }
    if (item.fields.jobTitle && item.citations.jobTitle) {
      addField({
        field: 'job_title',
        source: item.citations.jobTitle.sourceKind,
        sourceLabel: item.citations.jobTitle.excerpt || item.citations.jobTitle.sourceLabel,
        proposedValue: item.fields.jobTitle,
      });
    }
    if (item.fields.taxCode && item.citations.taxCode && !takenTaxSet.has(item.fields.taxCode)) {
      takenTaxSet.add(item.fields.taxCode);
      addField({
        field: 'tax_code',
        source: item.citations.taxCode.sourceKind,
        sourceLabel: item.citations.taxCode.excerpt || item.citations.taxCode.sourceLabel,
        proposedValue: item.fields.taxCode,
      });
    }
    if (item.fields.address && item.citations.address) {
      addField({
        field: 'address',
        source: item.citations.address.sourceKind,
        sourceLabel: item.citations.address.excerpt || item.citations.address.sourceLabel,
        proposedValue: item.fields.address,
      });
    }
    if (item.fields.website && item.citations.website) {
      addField({
        field: 'website',
        source: item.citations.website.sourceKind,
        sourceLabel: item.citations.website.excerpt || item.citations.website.sourceLabel,
        proposedValue: item.fields.website,
      });
    }
    if (item.fields.companyName && item.citations.companyName && party.partyKind === 'person') {
      const matched = matchOrgCompanyRef(
        {
          companyName: item.fields.companyName,
          taxCode: item.fields.taxCode ?? party.currentValues.taxCode,
          website: item.fields.website ?? party.currentValues.website,
          email: item.fields.email ?? party.currentValues.email,
          excludedDomains: excludedDomainSet,
        },
        source.orgCompanies,
      );
      if (matched) {
        addField({
          field: 'company',
          source: item.citations.companyName.sourceKind,
          sourceLabel: item.citations.companyName.excerpt || item.citations.companyName.sourceLabel,
          proposedValue: matched.id,
          proposedLabel: matched.name,
        });
      } else if (
        item.fields.companyName.length >= 3 &&
        foldCompanyKey(item.fields.companyName) !== foldCompanyKey(party.partyName) &&
        (item.citations.companyName.sourceKind !== 'quote' ||
          hasCorporateNameCue(item.fields.companyName) ||
          /\b(?:công\s*ty|cong\s*ty|đơn\s*vị|don\s*vi|doanh\s*nghiệp|doanh\s*nghiep|tổ\s*chức|to\s*chuc|company|organization|organisation|firm)\s*[:#-]/i.test(
            item.citations.companyName.excerpt,
          )) &&
        (/\s/.test(item.fields.companyName) || hasCorporateNameCue(item.fields.companyName))
      ) {
        addField({
          field: 'company',
          source: item.citations.companyName.sourceKind,
          sourceLabel: item.citations.companyName.excerpt || item.citations.companyName.sourceLabel,
          proposedValue: item.fields.companyName,
          proposedLabel: item.fields.companyName,
          createCompany: true,
        });
      }
    }
  }

  return candidates;
}

/** Runs bounded Dy LLM refinement for missing fields across signature, quote, and booking snippets outside SQL transactions. */
export async function runCrmEnrichmentSignatureRefinement(params: {
  ai: CrmEnrichmentSignatureAi | null | undefined;
  runtime: Runtime;
  orgId: string;
  actor: UserActor;
  input: CrmEnrichmentSignatureInput;
}): Promise<CrmEnrichmentSignatureOutput> {
  const { ai, runtime, orgId, actor, input } = params;

  const source = await runtime.query<EnrichmentSignatureAiSourceOutput>(
    'crm.enrichment.signature_ai_source',
    input,
    { actor, orgId },
  );

  const finish = async (
    aiState: EnrichmentAiState,
    partiesCount: number,
    sourceChars: number,
    items: CrmEnrichmentCandidate[],
    refusedCode: string | null,
  ): Promise<CrmEnrichmentSignatureOutput> => {
    await runtime.execute(
      'crm.enrichment.signature_audit',
      {
        targetPartyId: input.partyId ?? null,
        aiState,
        partiesCount,
        sourceChars,
        candidatesCount: items.length,
        refusedCode,
      },
      { actor, orgId },
    );
    return {
      ai: aiState,
      items,
      partiesScanned: source.partiesScanned,
      tainted: true,
    };
  };

  if (!ai?.reader || !source.wordsAllowed) {
    return finish('off', 0, 0, [], null);
  }
  if (source.aiStopped) {
    return finish('paused', 0, 0, [], null);
  }
  if (source.aiBudgetSpent) {
    return finish('budget', 0, 0, [], null);
  }
  if (source.parties.length === 0) {
    return finish('ok', 0, 0, [], null);
  }

  const ticket = ai.budget.take(orgId, actor.userId);
  if (!ticket.allowed) {
    return finish('busy', source.parties.length, 0, [], null);
  }

  let aiState: EnrichmentAiState = 'failed';
  let partiesCount = source.parties.length;
  let sourceChars = 0;
  let items: CrmEnrichmentCandidate[] = [];
  let refusedCode: string | null = null;

  try {
    const extractInput: EnrichmentSignatureExtractInput = {
      parties: source.parties.map((p) => ({
        partyId: p.partyId,
        partyKind: p.partyKind,
        missing: { ...p.missing },
        snippets: p.snippets.map((s) => ({
          id: s.id,
          sourceKind: s.sourceKind,
          label: s.label,
          text: s.text,
        })),
        verifiedDomains: p.verifiedDomains,
      })),
      excludedEmails: source.excludedEmails,
      excludedDomains: source.excludedDomains,
      excludedLocalTokens: source.excludedLocalTokens,
    };

    const result = await ai.reader.extractEnrichmentSignature(extractInput);
    partiesCount = result.partiesCount;
    sourceChars = result.sourceChars;

    if (result.kind === 'extracted') {
      if (result.partiesCount === 0) {
        ticket.refund?.();
      }
      aiState = 'ok';
      items = mapExtractedToCandidates(result, source);
    } else if (result.partiesCount === 0) {
      ticket.refund?.();
      aiState = 'ok';
    } else {
      console.error(`[crm-enrichment-signature] extraction refused: ${result.code}`);
      aiState = 'refused';
      refusedCode = result.code;
    }
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      aiState = 'budget';
      ticket.refund?.();
    } else {
      console.error('[crm-enrichment-signature] extraction failed', error instanceof Error ? error.name : typeof error);
      aiState = 'failed';
    }
  } finally {
    ticket.release();
  }

  return finish(aiState, partiesCount, sourceChars, items, refusedCode);
}
