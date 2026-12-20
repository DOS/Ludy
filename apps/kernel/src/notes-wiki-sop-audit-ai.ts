// SPDX-License-Identifier: AGPL-3.0-only
// Kernel orchestrator for @Vy Wiki Freshness Auditor & Client FAQ / SOP Drafter (Wave 34D Slice 3, Refs #10721).
// Consumes shared-only ('org') RLS inputs with zero private notes and zero member PII, enforces
// forbidden/empty/off/paused/budget/busy short-circuits at 0 tokens outside any DB transaction, runs
// metered Vy generation (notes.wiki_sop_audit) under withAiScope + DraftBudget, and degrades cleanly to
// the 100% deterministic VI/EN audit and drafts. Strictly read-only: zero DB writes.
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  buildDeterministicNotesWikiSopAudit,
  withAiScope,
  type AiMeter,
  type InboxReader,
  type NotesWikiSopAuditInput,
  type NotesWikiSopAuditOutput,
} from '@ludy/agent';
import type {
  NoteWikiSopAuditResult,
  NoteWikiSopAuditState,
} from '@ludy/kernel-contract';
import type { NotesWikiSopAuditInputs } from '@ludy/mod-notes';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface NotesWikiSopAuditAi {
  reader: Partial<Pick<InboxReader, 'notesWikiSopAudit'>> | null;
  budget: DraftBudget;
}

export function notesWikiSopAuditAi(
  reader: NotesWikiSopAuditAi['reader'],
  budget: DraftBudget,
): NotesWikiSopAuditAi {
  return { reader, budget };
}

export interface PrepareNotesWikiSopAuditOptions {
  meter?: AiMeter | null | undefined;
}

export async function prepareNotesWikiSopAudit(
  ai: NotesWikiSopAuditAi,
  orgId: string,
  userId: string,
  source: NotesWikiSopAuditInputs,
  language: 'vi' | 'en' = 'vi',
  options?: PrepareNotesWikiSopAuditOptions,
): Promise<NoteWikiSopAuditResult> {
  const input: NotesWikiSopAuditInput = {
    language,
    asOfDate: source.asOfDate,
    notebookId: source.notebookId,
    notebookName: source.notebookName,
    pages: source.pages,
    packs: source.packs,
    truncated: source.truncated,
  };

  const buildResult = (
    aiState: NoteWikiSopAuditState,
    payload: NotesWikiSopAuditOutput,
  ): NoteWikiSopAuditResult => ({
    asOfDate: source.asOfDate,
    notebookId: source.notebookId,
    notebookName: source.notebookName,
    language,
    aiState,
    source: payload.source,
    tainted: true,
    humanApprovalRequired: true,
    freshnessScore: payload.freshnessScore,
    summary: payload.summary,
    counts: payload.counts,
    findings: payload.findings,
    drafts: payload.drafts,
    truncated: source.truncated,
  });

  const deterministicFallback = (aiState: NoteWikiSopAuditState): NoteWikiSopAuditResult => {
    const det = buildDeterministicNotesWikiSopAudit(input);
    return buildResult(aiState, det);
  };

  if (!source.aiAllowed) {
    return deterministicFallback('forbidden');
  }
  if (source.pages.length === 0 && source.packs.length === 0) {
    return deterministicFallback('empty');
  }
  if (!ai.reader?.notesWikiSopAudit) {
    return deterministicFallback('off');
  }
  if (source.aiStopped) {
    return deterministicFallback('paused');
  }
  if (source.aiBudgetSpent) {
    return deterministicFallback('budget');
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return deterministicFallback('busy');
  }

  const runReader = () => ai.reader!.notesWikiSopAudit!(input);

  try {
    const out = options?.meter
      ? await withAiScope({ orgId, meter: options.meter }, runReader)
      : await runReader();

    if (out.source === 'deterministic') {
      if (
        out.fallbackReason === 'budget' ||
        out.fallbackReason === 'off' ||
        out.fallbackReason === 'empty'
      ) {
        ticket.refund?.();
      }
      const mappedState: NoteWikiSopAuditState =
        out.fallbackReason === 'budget'
          ? 'budget'
          : out.fallbackReason === 'off'
            ? 'off'
            : out.fallbackReason === 'empty'
              ? 'empty'
              : 'unavailable';
      return buildResult(mappedState, out);
    }

    return buildResult('used', out);
  } catch (error: unknown) {
    if (error instanceof AiMeterMissingError) {
      ticket.refund?.();
      throw error;
    }
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return deterministicFallback('budget');
    }
    console.error(
      '[notes-wiki-sop-audit-ai] wiki/SOP audit failed',
      error instanceof Error ? error.name : typeof error,
    );
    return deterministicFallback('unavailable');
  } finally {
    ticket.release();
  }
}
