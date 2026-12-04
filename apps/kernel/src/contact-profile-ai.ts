// SPDX-License-Identifier: AGPL-3.0-only
// Dy's opt-in contact signature extraction on the API side (#6496, Phase 1c of #6362):
//   1. Reads caller-scoped party profile, missing flags, AI switches/budget, and up to 3 newest
//      inbound messages inside the member's own read transaction (`crm.contact.profile_extract_source`).
//   2. Outside any DB transaction, runs one metered model call (`crm.contact_profile_extract`) with
//      zero tools, ADR-0018 prompt fencing, and strict deterministic verbatim verification.
//   3. Audits only non-PII IDs and counts via `crm.contact.profile_extract.audit`.
import { AiBudgetExhaustedError, type InboxReader } from '@ludy/agent';
import type {
  ContactProfileExtractAiState,
  ContactProfileExtractAuditInput,
  ContactProfileExtractInput,
  ContactProfileExtractOutput,
  ContactProfileExtractSourceInput,
  ContactProfileExtractSourceOutput,
  ContactProfileSuggestionItem,
} from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ContactProfileExtractAi {
  reader: Pick<InboxReader, 'extractContactProfile'> | null;
  budget: DraftBudget;
}

export interface ContactProfileExtractPorts {
  readSource(input: ContactProfileExtractSourceInput): Promise<ContactProfileExtractSourceOutput>;
  recordAudit(entry: ContactProfileExtractAuditInput): Promise<void>;
}

export function contactProfileExtractAi(
  reader: ContactProfileExtractAi['reader'],
  budget: DraftBudget,
): ContactProfileExtractAi {
  return { reader, budget };
}

/** Runs on-demand Dy contact signature extraction outside SQL transactions and records an IDs/counts-only audit row. */
export async function extractContactProfileWithDy(
  ai: ContactProfileExtractAi,
  orgId: string,
  userId: string,
  input: ContactProfileExtractInput,
  ports: ContactProfileExtractPorts,
): Promise<ContactProfileExtractOutput> {
  const source = await ports.readSource(input);

  const finish = async (
    aiState: ContactProfileExtractAiState,
    messagesCount: number,
    sourceChars: number,
    fields: readonly ContactProfileSuggestionItem[],
    companyHint: string | null,
    refusedCode: string | null,
  ): Promise<ContactProfileExtractOutput> => {
    await ports.recordAudit({
      targetPartyId: source.currentParty.id,
      aiState,
      messagesCount,
      sourceChars,
      fieldsCount: fields.length,
      refusedCode,
    });
    return {
      partyId: source.currentParty.id,
      ai: aiState,
      currentParty: source.currentParty,
      fields: [...fields],
      companyHint,
      tainted: true,
    };
  };

  if (!ai.reader || !source.wordsAllowed) {
    return finish('off', 0, 0, [], null, null);
  }
  if (source.aiStopped) {
    return finish('paused', 0, 0, [], null, null);
  }
  if (source.aiBudgetSpent) {
    return finish('budget', 0, 0, [], null, null);
  }

  const hasMissing =
    source.missing.phone ||
    source.missing.jobTitle ||
    source.missing.website ||
    source.missing.companyName;
  if (!hasMissing || source.messages.length === 0) {
    return finish('ok', 0, 0, [], null, null);
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return finish('busy', 0, 0, [], null, null);
  }

  let aiState: ContactProfileExtractAiState = 'failed';
  let messagesCount = source.messages.length;
  let sourceChars = 0;
  let fields: ContactProfileSuggestionItem[] = [];
  let companyHint: string | null = null;
  let refusedCode: string | null = null;

  try {
    const result = await ai.reader.extractContactProfile({
      messages: source.messages,
      missing: source.missing,
      verifiedDomains: source.verifiedDomains,
      ...(source.excludedDomains ? { excludedDomains: source.excludedDomains } : {}),
    });
    messagesCount = result.messagesCount;
    sourceChars = result.sourceChars;

    if (result.kind === 'extracted') {
      if (result.messagesCount === 0) {
        ticket.refund?.();
      }
      aiState = 'ok';
      const items: ContactProfileSuggestionItem[] = [];
      if (result.fields.jobTitle && result.citations.jobTitle) {
        items.push({
          field: 'jobTitle',
          value: result.fields.jobTitle,
          sourceKind: 'dy_signature',
          sourceId: result.citations.jobTitle.sourceId,
          excerpt: result.citations.jobTitle.excerpt,
          tainted: true,
        });
      }
      if (result.fields.website && result.citations.website) {
        items.push({
          field: 'website',
          value: result.fields.website,
          sourceKind: 'dy_signature',
          sourceId: result.citations.website.sourceId,
          excerpt: result.citations.website.excerpt,
          tainted: true,
        });
      }
      if (result.fields.phone && result.citations.phone) {
        items.push({
          field: 'phone',
          value: result.fields.phone,
          sourceKind: 'dy_signature',
          sourceId: result.citations.phone.sourceId,
          excerpt: result.citations.phone.excerpt,
          tainted: true,
        });
      }
      fields = items;
      companyHint = result.fields.companyName;
    } else {
      console.error(`[contact-profile-ai] extraction refused: ${result.code}`);
      aiState = 'refused';
      refusedCode = result.code;
    }
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      aiState = 'budget';
      ticket.refund?.();
    } else {
      console.error('[contact-profile-ai] extraction failed', error instanceof Error ? error.name : typeof error);
      aiState = 'failed';
    }
  } finally {
    ticket.release();
  }

  return finish(aiState, messagesCount, sourceChars, fields, companyHint, refusedCode);
}
