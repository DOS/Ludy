// SPDX-License-Identifier: AGPL-3.0-only
// Kernel bridge for Ly's Stage 12C candidate recruiting email draft (`hr.candidate_email_draft`, #6672).
// Always runs owner/admin sensitive read (`hr.recruiting.email.draft_read`) FIRST, calls InboxReader outside DB tx
// using strictly placeholder tokens (0 real candidate PII sent to LLM), interpolates placeholders locally for
// human preview, and audits non-PII metadata via `hr.recruiting.email.draft_audit`.
import {
  AiBudgetExhaustedError,
  PayrollPromptLeakError,
  draftCandidateEmail,
  withAiScope,
  type AiMeter,
  type HrCandidateEmailDraftOutcome,
  type InboxReader,
} from '@ludy/agent';
import type {
  HrCandidateEmailDraftAsk,
  HrCandidateEmailDraftReadAsk,
  HrCandidateEmailDraftResult,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type { HrCandidateEmailDraftSource } from '@ludy/mod-hr';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter, memberMeter, type MeterOptions } from './ai-meter.ts';

export interface HrCandidateEmailAi {
  reader: Pick<InboxReader, 'hrCandidateEmailDraft'> | null;
  budget: DraftBudget;
}

export interface HrCandidateEmailDraftPorts {
  read(input: HrCandidateEmailDraftReadAsk): Promise<HrCandidateEmailDraftSource>;
  isAiStopped(): Promise<boolean>;
  record(input: {
    candidateId: string;
    templateKind: HrCandidateEmailDraftAsk['templateKind'];
    lang: 'vi' | 'en';
    includeBookingLink: boolean;
    aiReason: HrCandidateEmailDraftOutcome['ai']['reason'];
  }): Promise<unknown>;
}

class HrCandidateEmailStoppedError extends Error {
  constructor() {
    super('HR candidate email AI is stopped by kill switch');
    this.name = 'HrCandidateEmailStoppedError';
  }
}

export function hrCandidateEmailAi(
  reader: HrCandidateEmailAi['reader'],
  budget: DraftBudget,
): HrCandidateEmailAi {
  return { reader, budget };
}

type UserActor = Extract<Actor, { type: 'user' }>;

function isRateLimitError(error: unknown): boolean {
  return error instanceof DomainError && (error.code === 'RATE_LIMITED' || error.status === 429);
}

function interpolateDraftPreview(
  templateText: string,
  source: HrCandidateEmailDraftSource,
  lang: 'vi' | 'en',
): string {
  const linkValue =
    source.verifiedBookingPath ??
    source.careersPath ??
    (lang === 'en' ? '[1-time interview booking link]' : '[liên kết tự chọn lịch phỏng vấn]');
  return templateText
    .replaceAll('{{candidate_name}}', source.candidateName)
    .replaceAll('{{role_title}}', source.openingTitle)
    .replaceAll('{{company_name}}', source.companyName)
    .replaceAll('{{booking_link}}', linkValue)
    .trim();
}

export async function generateCandidateEmailDraft(
  ai: HrCandidateEmailAi,
  ports: HrCandidateEmailDraftPorts,
  runtime: Pick<Runtime, 'query' | 'execute'>,
  orgId: string,
  actor: UserActor,
  input: HrCandidateEmailDraftAsk,
  meter: AiMeter | 'runtime' = 'runtime',
  meterOptions?: MeterOptions,
): Promise<HrCandidateEmailDraftResult> {
  // Always run owner/admin sensitive read FIRST so non-admin or cross-org callers receive 403/404 even when AI is off.
  const { withAi: _withAi, ...readInput } = input;
  const source = await ports.read(readInput);
  const lang = input.lang ?? 'vi';
  const withBooking = source.templateKind === 'interview_invite' && source.includeBookingLink;
  const promptInput = {
    language: lang,
    templateKind: source.templateKind,
    includeBookingLink: withBooking,
  } as const;

  let outcome: HrCandidateEmailDraftOutcome;
  const reader = ai.reader;
  if (input.withAi === false || !reader || source.aiStopped || (await ports.isAiStopped())) {
    outcome = await draftCandidateEmail(promptInput, {
      generate: null,
      aiDisabledReason: 'off',
      forbidden: source.forbiddenNames,
    });
  } else if (source.aiBudgetSpent) {
    outcome = await draftCandidateEmail(promptInput, {
      generate: null,
      aiDisabledReason: 'budget',
      forbidden: source.forbiddenNames,
    });
  } else {
    const ticket = ai.budget.take(orgId, actor.userId);
    if (!ticket.allowed) {
      outcome = await draftCandidateEmail(promptInput, {
        generate: null,
        aiDisabledReason: 'rate_limited',
        forbidden: source.forbiddenNames,
      });
    } else {
      const baseMeter =
        meter === 'runtime' ? memberMeter(runtime as Runtime, actor, meterOptions ?? {}) : meter;
      const guardedMeter = guardAiMeter(baseMeter, {
        isStopped: () => ports.isAiStopped(),
        stoppedError: () => new HrCandidateEmailStoppedError(),
        checkStoppedAfterAdmit: true,
        onAdmitRejected: () => ticket.refund?.(),
      });
      try {
        outcome = await withAiScope({ orgId, meter: guardedMeter }, () =>
          reader.hrCandidateEmailDraft(promptInput, { forbidden: source.forbiddenNames }),
        );
        if (await ports.isAiStopped()) {
          throw new HrCandidateEmailStoppedError();
        }
      } catch (error: unknown) {
        if (error instanceof HrCandidateEmailStoppedError) {
          outcome = await draftCandidateEmail(promptInput, {
            generate: null,
            aiDisabledReason: 'off',
            forbidden: source.forbiddenNames,
          });
        } else if (error instanceof AiBudgetExhaustedError) {
          outcome = await draftCandidateEmail(promptInput, {
            generate: null,
            aiDisabledReason: 'budget',
            forbidden: source.forbiddenNames,
          });
        } else if (isRateLimitError(error)) {
          outcome = await draftCandidateEmail(promptInput, {
            generate: null,
            aiDisabledReason: 'rate_limited',
            forbidden: source.forbiddenNames,
          });
        } else if (error instanceof PayrollPromptLeakError) {
          ticket.refund?.();
          const fallback = await draftCandidateEmail(promptInput, {
            generate: null,
            aiDisabledReason: 'unavailable',
            forbidden: source.forbiddenNames,
          });
          outcome = { ...fallback, ai: { ok: false, reason: 'refused' } };
        } else {
          outcome = await draftCandidateEmail(promptInput, {
            generate: null,
            aiDisabledReason: 'unavailable',
            forbidden: source.forbiddenNames,
          });
        }
      } finally {
        ticket.release?.();
      }
    }
  }

  await ports
    .record({
      candidateId: source.candidateId,
      templateKind: source.templateKind,
      lang,
      includeBookingLink: outcome.includeBookingLink,
      aiReason: outcome.ai.reason,
    })
    .catch((error: unknown) => {
      console.error('[hr-candidate-email-ai] audit failed', error instanceof Error ? error.name : typeof error);
    });

  return {
    candidateId: source.candidateId,
    templateKind: source.templateKind,
    lang,
    subjectTemplate: outcome.subject,
    bodyTemplate: outcome.body,
    subjectPreview: interpolateDraftPreview(outcome.subject, source, lang),
    bodyPreview: interpolateDraftPreview(outcome.body, source, lang),
    includeBookingLink: outcome.includeBookingLink,
    autoRejected: false,
    autoSent: false,
    humanApprovalRequired: true,
    ai: outcome.ai,
  };
}
