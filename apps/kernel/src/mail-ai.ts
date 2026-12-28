// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Slice 4b (#13559, Refs #13355, ADR-0071, docs/plan/ludy-mail.md sections 5.3 & 6):
// Interactive Vy AI orchestrators (summarize_thread, draft_reply) and outside-DB-transaction
// Finance attachment handover (SHA-256 verification + create-only org/<orgId>/<sha256> copy
// followed by Runtime.execute('mail.cross_app.send_attachment_to_finance') -> kernel.file.ingest).
// Zero direct SQL here: every read and write goes through Runtime.query / Runtime.execute.
import { createHash } from 'node:crypto';
import {
  AiBudgetExhaustedError,
  AiMeterMissingError,
  MailAiDisabledError,
  buildFallbackMailReplyDraft,
  buildFallbackMailThreadSummary,
  draftMailReply,
  summarizeMailThread,
  triageAndExtractMail,
  withAiScope,
  type AiConfig,
  type AiMeter,
  type MailReplyDraftData,
  type MailReplyDraftInput,
  type MailReplyDraftResult,
  type MailThreadSummaryData,
  type MailThreadSummaryInput,
  type MailThreadSummaryResult,
  type MailTriageInput,
  type MailTriageResult,
} from '@ludy/agent';
import {
  zMailAiDraftReplyResult,
  zMailAiSummarizeThreadResult,
  zMailCrossAppSendAttachmentToFinanceResult,
  type MailAiDraftReplyInput,
  type MailAiDraftReplyResult,
  type MailAiDraftReplySourceView,
  type MailAiState,
  type MailAiSummarizeThreadInput,
  type MailAiSummarizeThreadResult,
  type MailAiSummarySourceView,
  type MailAiUserStatusView,
  type MailCrossAppAttachmentForFinanceView,
  type MailCrossAppSendAttachmentToFinanceResult,
  type MailCrossAppSendAttachmentToFinanceRpcInput,
} from '@ludy/kernel-contract';
import {
  DomainError,
  contentGeneration,
  fileKey,
  mailKey,
  type BlobStore,
  type Runtime,
  type UserActor,
} from '@ludy/kernel-runtime';
import type { DraftBudget } from './ai-draft-limit.ts';
import { guardAiMeter } from './ai-meter.ts';

const MAX_FINANCE_ATTACHMENT_BYTES = 25 * 1024 * 1024;

// Process-local in-flight guard so concurrent retries carrying the same idempotencyKey while an LLM call
// is still running receive 409 RETRY (or 422 IDEMPOTENCY_MISMATCH on payload mismatch) instead of racing
// into DraftBudget fallback_busy and hijacking the idempotency row.
const inFlightIdempotency = new Map<string, string>();

function acquireInFlightIdempotency(
  orgId: string,
  userId: string,
  command: 'mail.ai.summarize_thread' | 'mail.ai.draft_reply',
  idempotencyKey: string | undefined,
  requestFingerprint: string,
): (() => void) | null {
  if (!idempotencyKey) return null;
  const flightKey = `${orgId}:${userId}:${command}:${idempotencyKey}`;
  const activeFingerprint = inFlightIdempotency.get(flightKey);
  if (activeFingerprint !== undefined) {
    if (activeFingerprint !== requestFingerprint) {
      throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Khóa idempotency đã dùng cho yêu cầu khác');
    }
    throw new DomainError('RETRY', 409, 'Yêu cầu đang được xử lý');
  }
  inFlightIdempotency.set(flightKey, requestFingerprint);
  return () => {
    if (inFlightIdempotency.get(flightKey) === requestFingerprint) {
      inFlightIdempotency.delete(flightKey);
    }
  };
}

export interface MailAiPort {
  summarizeThread(input: MailThreadSummaryInput): Promise<MailThreadSummaryResult>;
  draftReply(input: MailReplyDraftInput): Promise<MailReplyDraftResult>;
  triageThread(input: MailTriageInput): Promise<MailTriageResult>;
}

export function createMailAiPort(config: AiConfig): MailAiPort {
  return {
    summarizeThread: (input) => summarizeMailThread(config, input),
    draftReply: (input) => draftMailReply(config, input),
    triageThread: (input) => triageAndExtractMail(config, input),
  };
}

export interface MailInteractiveAiDeps {
  runtime: Runtime;
  aiPort: Pick<MailAiPort, 'summarizeThread' | 'draftReply'> | null;
  aiEnabled: boolean;
  meter: AiMeter | null;
  budget: DraftBudget;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function requestFingerprintOf(payload: unknown): string {
  return sha256Hex(Buffer.from(JSON.stringify(payload), 'utf8'));
}

function makeMailKillSwitchGuard(
  runtime: Runtime,
  orgId: string,
  actor: UserActor,
  meter: AiMeter,
  onAdmitRejected?: () => void,
): AiMeter {
  return guardAiMeter(meter, {
    isStopped: async () => {
      const status = await runtime.query<MailAiUserStatusView>(
        'mail.ai.user_status',
        {},
        { actor, orgId },
      );
      return status.aiStopped || !status.vyAllowed;
    },
    stoppedError: () => new DomainError('AI_STOPPED', 422, 'Vy đang tạm dừng cho tổ chức hoặc hộp thư này'),
    checkStoppedAfterAdmit: true,
    ...(onAdmitRejected ? { onAdmitRejected } : {}),
  });
}

async function lookupIdempotencyReplay(
  runtime: Runtime,
  orgId: string,
  actor: UserActor,
  command: 'mail.ai.summarize_thread' | 'mail.ai.draft_reply',
  idempotencyKey: string,
  requestFingerprint: string,
): Promise<{ hit: true; result: unknown } | { hit: false }> {
  return runtime.query<{ hit: true; result: unknown } | { hit: false }>(
    'mail.ai.idempotency_replay',
    { command, idempotencyKey, requestFingerprint },
    { actor, orgId },
  );
}

async function lookupSummaryIdempotencyReplay(
  runtime: Runtime,
  orgId: string,
  actor: UserActor,
  threadId: string,
  idempotencyKey: string,
  requestFingerprint: string,
): Promise<MailAiSummarizeThreadResult | null> {
  const replay = await lookupIdempotencyReplay(
    runtime,
    orgId,
    actor,
    'mail.ai.summarize_thread',
    idempotencyKey,
    requestFingerprint,
  );
  if (!replay.hit) return null;
  const parsed = zMailAiSummarizeThreadResult.parse(replay.result);
  if (parsed.threadId.toLowerCase() !== threadId.toLowerCase()) {
    throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Khóa idempotency đã dùng cho yêu cầu khác');
  }
  return parsed;
}

async function lookupDraftReplyIdempotencyReplay(
  runtime: Runtime,
  orgId: string,
  actor: UserActor,
  threadId: string,
  idempotencyKey: string,
  requestFingerprint: string,
): Promise<MailAiDraftReplyResult | null> {
  const replay = await lookupIdempotencyReplay(
    runtime,
    orgId,
    actor,
    'mail.ai.draft_reply',
    idempotencyKey,
    requestFingerprint,
  );
  if (!replay.hit) return null;
  const parsed = zMailAiDraftReplyResult.parse(replay.result);
  if (parsed.draft.threadId.toLowerCase() !== threadId.toLowerCase()) {
    throw new DomainError('IDEMPOTENCY_MISMATCH', 422, 'Khóa idempotency đã dùng cho yêu cầu khác');
  }
  return parsed;
}

/**
 * Interactive Vy thread summary (`mail.ai.summarize_thread`):
 * - Checks DB-backed idempotency replay before invoking the LLM so retries never double-spend AI budget.
 * - Reads caller-visible non-draft messages via `mail.ai.summary_source` (RLS enforced).
 * - Executes metered `mail.thread_summary` strictly outside any DB transaction under `withAiScope`.
 * - Degrades cleanly to deterministic summary on AI-off, kill switch, vy.use off, budget exhausted, or error.
 * - Persists tainted `ai_summary` on the mail thread when `persist !== false` and caller can write the mailbox.
 */
export async function summarizeMailThreadInteractive(
  deps: MailInteractiveAiDeps,
  orgId: string,
  actor: UserActor,
  input: MailAiSummarizeThreadInput & { idempotencyKey?: string | undefined },
): Promise<MailAiSummarizeThreadResult> {
  const normalizedThreadId = input.threadId.toLowerCase();
  const language = input.language ?? 'vi';
  const persist = input.persist !== false;
  const requestFingerprint = requestFingerprintOf({
    command: 'mail.ai.summarize_thread',
    threadId: normalizedThreadId,
    language,
    persist,
  });

  const releaseInFlight = persist
    ? acquireInFlightIdempotency(orgId, actor.userId, 'mail.ai.summarize_thread', input.idempotencyKey, requestFingerprint)
    : null;

  try {
    if (input.idempotencyKey && persist) {
      const replayed = await lookupSummaryIdempotencyReplay(
        deps.runtime,
        orgId,
        actor,
        input.threadId,
        input.idempotencyKey,
        requestFingerprint,
      );
      if (replayed) {
        return replayed;
      }
    }

    const source = await deps.runtime.query<MailAiSummarySourceView>(
      'mail.ai.summary_source',
      { threadId: input.threadId },
      { actor, orgId },
    );

    const agentInput: MailThreadSummaryInput = {
      language,
      threadSubject: source.threadSubject,
      messages: source.messages,
    };

    let data: MailThreadSummaryData = buildFallbackMailThreadSummary(agentInput);
    let sourceKind: 'ai' | 'deterministic' = 'deterministic';
    let aiState: MailAiState = 'fallback_ai_off';

    if (!source.vyAllowed || source.aiStopped) {
      aiState = 'fallback_paused';
    } else if (!deps.aiEnabled || !deps.aiPort || !deps.meter) {
      aiState = 'fallback_ai_off';
    } else {
      const ticket = deps.budget.take(orgId, actor.userId);
      if (!ticket.allowed) {
        aiState = 'fallback_busy';
      } else {
        try {
          const guarded = makeMailKillSwitchGuard(
            deps.runtime,
            orgId,
            actor,
            deps.meter,
            () => ticket.refund?.(),
          );
          const res = await withAiScope(
            {
              orgId,
              ...(source.memberVyAgentId ? { agentId: source.memberVyAgentId } : {}),
              meter: guarded,
            },
            () => deps.aiPort!.summarizeThread(agentInput),
          );
          if (res.kind === 'ok') {
            data = res.data;
            sourceKind = 'ai';
            aiState = 'used';
          } else if (res.kind === 'refused') {
            aiState = 'fallback_refused';
          } else {
            aiState = 'fallback_error';
          }
        } catch (error: unknown) {
          if (error instanceof AiMeterMissingError) throw error;
          if (error instanceof AiBudgetExhaustedError) {
            aiState = 'fallback_budget';
          } else if (error instanceof MailAiDisabledError) {
            aiState = 'fallback_ai_off';
          } else if (error instanceof DomainError && (error.code === 'AI_STOPPED' || error.code === 'VY_NOT_ALLOWED')) {
            aiState = 'fallback_paused';
          } else {
            aiState = 'fallback_error';
          }
        } finally {
          ticket.release();
        }
      }
    }

    if (persist && source.canWriteThread) {
      const persistSummary = async (
        summaryData: MailThreadSummaryData,
        kind: 'ai' | 'deterministic',
        state: MailAiState,
      ): Promise<MailAiSummarizeThreadResult> => {
        const saved = await deps.runtime.execute<{ result: MailAiSummarizeThreadResult }>(
          'mail.ai.summarize_thread',
          {
            threadId: source.threadId,
            summary: summaryData.summary.slice(0, 2000),
            bullets: summaryData.bullets,
            keyDecisions: summaryData.keyDecisions,
            openQuestions: summaryData.openQuestions,
            nextSteps: summaryData.nextSteps,
            source: kind,
            aiState: state,
            requestFingerprint,
            ...(source.sourceDigest ? { sourceDigest: source.sourceDigest } : {}),
          },
          {
            actor,
            orgId,
            ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
          },
        );
        return zMailAiSummarizeThreadResult.parse(saved.result);
      };

      try {
        return await persistSummary(data, sourceKind, aiState);
      } catch (error: unknown) {
        // If kill switch or vy.use revocation fired mid-flight, discard late AI output and persist deterministic fallback.
        if (sourceKind === 'ai' && error instanceof DomainError && error.code === 'AI_STOPPED') {
          return await persistSummary(buildFallbackMailThreadSummary(agentInput), 'deterministic', 'fallback_paused');
        }
        if (input.idempotencyKey && error instanceof DomainError && error.code === 'IDEMPOTENCY_MISMATCH') {
          const replayed = await lookupSummaryIdempotencyReplay(
            deps.runtime,
            orgId,
            actor,
            input.threadId,
            input.idempotencyKey,
            requestFingerprint,
          );
          if (replayed) {
            return replayed;
          }
        }
        throw error;
      }
    }

    return zMailAiSummarizeThreadResult.parse({
      threadId: source.threadId,
      summary: data.summary,
      bullets: data.bullets,
      keyDecisions: data.keyDecisions,
      openQuestions: data.openQuestions,
      nextSteps: data.nextSteps,
      aiState,
      source: sourceKind,
      tainted: true,
      humanApprovalRequired: true,
      persisted: false,
    });
  } finally {
    releaseInFlight?.();
  }
}

/**
 * Interactive Vy reply draft (`mail.ai.draft_reply`):
 * - Checks DB-backed idempotency replay before invoking the LLM so retries never double-spend AI budget.
 * - Reads caller-visible non-draft thread messages via `mail.ai.draft_reply_source` (write ACL + RLS).
 * - Runs metered `mail.reply_draft` strictly outside any DB transaction under `withAiScope`.
 * - Saves strictly via `mail.ai.draft_reply` as `status = 'draft'`, `tainted = true`,
 *   `draft_visibility = 'author_only'`, owned by `actor.userId`, pinned to `source.sourceMessageId`
 *   so mid-flight replies never cause recipient drift. NEVER invokes `mail.message.send`.
 */
export async function draftMailReplyInteractive(
  deps: MailInteractiveAiDeps,
  orgId: string,
  actor: UserActor,
  input: MailAiDraftReplyInput & { idempotencyKey?: string | undefined },
): Promise<MailAiDraftReplyResult> {
  const normalizedThreadId = input.threadId.toLowerCase();
  const language = input.language ?? 'vi';
  const tone = input.tone ?? 'professional';
  const replyAll = input.replyAll ?? false;
  const userGuidance = input.userGuidance ?? null;
  const requestFingerprint = requestFingerprintOf({
    command: 'mail.ai.draft_reply',
    threadId: normalizedThreadId,
    language,
    tone,
    replyAll,
    userGuidance,
  });

  const releaseInFlight = acquireInFlightIdempotency(
    orgId,
    actor.userId,
    'mail.ai.draft_reply',
    input.idempotencyKey,
    requestFingerprint,
  );

  try {
    if (input.idempotencyKey) {
      const replayed = await lookupDraftReplyIdempotencyReplay(
        deps.runtime,
        orgId,
        actor,
        input.threadId,
        input.idempotencyKey,
        requestFingerprint,
      );
      if (replayed) {
        return replayed;
      }
    }

    const source = await deps.runtime.query<MailAiDraftReplySourceView>(
      'mail.ai.draft_reply_source',
      { threadId: input.threadId },
      { actor, orgId },
    );

    const agentInput: MailReplyDraftInput = {
      language,
      tone,
      threadSubject: source.threadSubject,
      messages: source.messages,
      senderDisplayName: source.senderDisplayName,
      orgName: source.orgName,
      signatureText: source.signatureText,
      userGuidance,
    };

    let data: MailReplyDraftData = buildFallbackMailReplyDraft(agentInput);
    let sourceKind: 'ai' | 'deterministic' = 'deterministic';
    let aiState: MailAiState = 'fallback_ai_off';

    if (!source.vyAllowed || source.aiStopped) {
      aiState = 'fallback_paused';
    } else if (!deps.aiEnabled || !deps.aiPort || !deps.meter) {
      aiState = 'fallback_ai_off';
    } else {
      const ticket = deps.budget.take(orgId, actor.userId);
      if (!ticket.allowed) {
        aiState = 'fallback_busy';
      } else {
        try {
          const guarded = makeMailKillSwitchGuard(
            deps.runtime,
            orgId,
            actor,
            deps.meter,
            () => ticket.refund?.(),
          );
          const res = await withAiScope(
            {
              orgId,
              ...(source.memberVyAgentId ? { agentId: source.memberVyAgentId } : {}),
              meter: guarded,
            },
            () => deps.aiPort!.draftReply(agentInput),
          );
          if (res.kind === 'ok') {
            data = res.data;
            sourceKind = 'ai';
            aiState = 'used';
          } else if (res.kind === 'refused') {
            aiState = 'fallback_refused';
          } else {
            aiState = 'fallback_error';
          }
        } catch (error: unknown) {
          if (error instanceof AiMeterMissingError) throw error;
          if (error instanceof AiBudgetExhaustedError) {
            aiState = 'fallback_budget';
          } else if (error instanceof MailAiDisabledError) {
            aiState = 'fallback_ai_off';
          } else if (error instanceof DomainError && (error.code === 'AI_STOPPED' || error.code === 'VY_NOT_ALLOWED')) {
            aiState = 'fallback_paused';
          } else {
            aiState = 'fallback_error';
          }
        } finally {
          ticket.release();
        }
      }
    }

    const persistDraft = async (
      draftData: MailReplyDraftData,
      kind: 'ai' | 'deterministic',
      state: MailAiState,
    ): Promise<MailAiDraftReplyResult> => {
      const saved = await deps.runtime.execute<{ result: MailAiDraftReplyResult }>(
        'mail.ai.draft_reply',
        {
          threadId: source.threadId,
          subject: draftData.subject,
          bodyText: draftData.bodyText,
          replyAll,
          sourceMessageId: source.sourceMessageId,
          ...(source.sourceDigest ? { sourceDigest: source.sourceDigest } : {}),
          source: kind,
          aiState: state,
          cautionNote: draftData.cautionNote,
          requestFingerprint,
        },
        {
          actor,
          orgId,
          ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
        },
      );
      return zMailAiDraftReplyResult.parse(saved.result);
    };

    try {
      return await persistDraft(data, sourceKind, aiState);
    } catch (error: unknown) {
      // If kill switch or vy.use revocation fired mid-flight, discard late AI output and persist deterministic fallback.
      if (sourceKind === 'ai' && error instanceof DomainError && error.code === 'AI_STOPPED') {
        return await persistDraft(buildFallbackMailReplyDraft(agentInput), 'deterministic', 'fallback_paused');
      }
      if (input.idempotencyKey && error instanceof DomainError && error.code === 'IDEMPOTENCY_MISMATCH') {
        const replayed = await lookupDraftReplyIdempotencyReplay(
          deps.runtime,
          orgId,
          actor,
          input.threadId,
          input.idempotencyKey,
          requestFingerprint,
        );
        if (replayed) {
          return replayed;
        }
      }
      throw error;
    }
  } finally {
    releaseInFlight?.();
  }
}

export interface MailSendAttachmentToFinanceDeps {
  runtime: Runtime;
  store: BlobStore;
}

/**
 * Handover of a Ludy Mail attachment to Finance (`mail.cross_app.send_attachment_to_finance`):
 * 1. Verifies caller mailbox write ACL and Finance module enablement via `mail.cross_app.attachment_for_finance`.
 * 2. Strictly OUTSIDE any DB transaction: reads `mail/<orgId>/<sha256>`, verifies SHA-256 integrity,
 *    and writes a create-only copy to `fileKey(orgId, sha256)` (`org/<orgId>/<sha256>`).
 * 3. Inside `Runtime.execute()`, runs `mail.cross_app.send_attachment_to_finance` -> `kernel.file.ingest`
 *    preserving `createdBy = actor.userId` (four-eyes authorship) and stamping `finance_file_id` idempotently.
 */
export async function sendMailAttachmentToFinanceInteractive(
  deps: MailSendAttachmentToFinanceDeps,
  orgId: string,
  actor: UserActor,
  input: MailCrossAppSendAttachmentToFinanceRpcInput & { idempotencyKey?: string | undefined },
): Promise<MailCrossAppSendAttachmentToFinanceResult> {
  const att = await deps.runtime.query<MailCrossAppAttachmentForFinanceView>(
    'mail.cross_app.attachment_for_finance',
    { attachmentId: input.attachmentId },
    { actor, orgId },
  );

  const expectedSha = att.sha256.toLowerCase();
  const destKey = fileKey(orgId, expectedSha);

  // Idempotent fast-path: already handed over with link present, so perform zero BlobStore I/O
  // and avoid passing a conflicting S3 vs content generation under the caller's idempotencyKey.
  if (att.financeFileId !== null) {
    if (att.existingLink) {
      return zMailCrossAppSendAttachmentToFinanceResult.parse({
        attachmentId: att.attachmentId,
        threadId: att.threadId,
        fileId: att.financeFileId,
        alreadySent: true,
        duplicate: true,
        tainted: true,
        link: att.existingLink,
      });
    }
    const existing = await deps.runtime.execute<MailCrossAppSendAttachmentToFinanceResult>(
      'mail.cross_app.send_attachment_to_finance',
      {
        attachmentId: att.attachmentId,
        storageKey: destKey,
        sha256: expectedSha,
        generation: att.existingFileGeneration ?? contentGeneration(expectedSha),
        ...(input.legalEntityId ? { legalEntityId: input.legalEntityId } : {}),
      },
      {
        actor,
        orgId,
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      },
    );
    return zMailCrossAppSendAttachmentToFinanceResult.parse(existing);
  }

  const expectedSourceKey = mailKey(orgId, expectedSha);
  if (att.storageKey.toLowerCase() !== expectedSourceKey) {
    throw new DomainError('MAIL_STORAGE_KEY_FORBIDDEN', 403, 'Khóa lưu trữ tệp đính kèm không thuộc tổ chức hiện tại');
  }

  // Strictly outside DB transactions: read, SHA-256 verify, and create-only copy to org/<orgId>/<sha256>.
  let bytes: Uint8Array;
  try {
    bytes = await deps.store.get(expectedSourceKey, null, MAX_FINANCE_ATTACHMENT_BYTES);
  } catch (error: unknown) {
    if (error instanceof DomainError) throw error;
    throw new DomainError('MAIL_ATTACHMENT_UNAVAILABLE', 404, 'Không đọc được nội dung tệp đính kèm từ kho lưu trữ');
  }

  const actualSha = sha256Hex(bytes);
  if (actualSha !== expectedSha) {
    throw new DomainError(
      'MAIL_ATTACHMENT_INTEGRITY_MISMATCH',
      422,
      'Nội dung tệp đính kèm không khớp mã băm SHA-256',
    );
  }

  const generation = await deps.store.put(destKey, bytes, att.contentType);

  const result = await deps.runtime.execute<MailCrossAppSendAttachmentToFinanceResult>(
    'mail.cross_app.send_attachment_to_finance',
    {
      attachmentId: att.attachmentId,
      storageKey: destKey,
      sha256: expectedSha,
      generation,
      ...(input.legalEntityId ? { legalEntityId: input.legalEntityId } : {}),
    },
    {
      actor,
      orgId,
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    },
  );
  return zMailCrossAppSendAttachmentToFinanceResult.parse(result);
}
