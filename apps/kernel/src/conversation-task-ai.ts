// SPDX-License-Identifier: AGPL-3.0-only
// Dy's conversation follow-up task title suggestion on the API side (#6577):
//   1. Reads caller-scoped thread metadata, AI switches/budget, and bounded messages inside the member's
//      own read transaction (`kernel.conversation.task_title_source`) under Postgres RLS.
//   2. Outside any DB transaction, runs one metered model call (`conversations.task_title_suggest`) with
//      zero tools, ADR-0018 prompt fencing, and fail-closed deterministic output verification.
//   3. Audits only non-PII IDs, states, and counts via `kernel.conversation.task_title_audit`.
import { AiBudgetExhaustedError, type InboxReader } from '@ludy/agent';
import type {
  ConversationTaskTitleAiState,
  ConversationTaskTitleAuditInput,
  ConversationTaskTitleSourceOutput,
  ConversationTaskTitleSuggestInput,
  ConversationTaskTitleSuggestOutput,
} from '@ludy/kernel-contract';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ConversationTaskTitleAi {
  reader: Pick<InboxReader, 'suggestTaskTitle'> | null;
  budget: DraftBudget;
}

export interface ConversationTaskTitlePorts {
  readSource(input: ConversationTaskTitleSuggestInput): Promise<ConversationTaskTitleSourceOutput>;
  recordAudit(entry: ConversationTaskTitleAuditInput): Promise<void>;
}

export function conversationTaskTitleAi(
  reader: ConversationTaskTitleAi['reader'],
  budget: DraftBudget,
): ConversationTaskTitleAi {
  return { reader, budget };
}

/** Runs on-demand Dy task title suggestion outside SQL transactions and records an IDs/counts-only audit row. */
export async function suggestConversationTaskTitleWithDy(
  ai: ConversationTaskTitleAi,
  orgId: string,
  userId: string,
  input: ConversationTaskTitleSuggestInput,
  ports: ConversationTaskTitlePorts,
): Promise<ConversationTaskTitleSuggestOutput> {
  const source = await ports.readSource(input);

  const finish = async (
    aiState: ConversationTaskTitleAiState,
    messagesCount: number,
    sourceChars: number,
    title: string | null,
    refusedCode: string | null,
  ): Promise<ConversationTaskTitleSuggestOutput> => {
    await ports.recordAudit({
      conversationId: source.conversationId,
      aiState,
      messagesCount,
      sourceChars,
      suggested: title !== null,
      refusedCode,
    });
    return {
      ai: aiState,
      title,
      tainted: true,
    };
  };

  if (!ai.reader || !source.wordsAllowed) {
    return finish('off', 0, 0, null, null);
  }
  if (source.aiStopped) {
    return finish('stopped', 0, 0, null, null);
  }
  if (source.aiBudgetSpent) {
    return finish('budget', 0, 0, null, null);
  }
  if (source.messages.length === 0 && !source.subject) {
    return finish('ok', 0, 0, null, null);
  }

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) {
    return finish('failed', 0, 0, null, 'RATE_LIMITED');
  }

  let aiState: ConversationTaskTitleAiState = 'failed';
  let messagesCount = source.messages.length;
  let sourceChars = 0;
  let title: string | null = null;
  let refusedCode: string | null = null;

  try {
    const result = await ai.reader.suggestTaskTitle({
      kind: source.kind,
      channelName: source.channelName,
      subject: source.subject,
      messages: source.messages,
    });
    messagesCount = result.messagesCount;
    sourceChars = result.sourceChars;

    if (result.kind === 'suggested') {
      if (result.messagesCount === 0 && !source.subject) {
        ticket.refund?.();
      }
      aiState = 'ok';
      title = result.title;
    } else {
      if (result.messagesCount === 0 && !source.subject && result.code === 'EMPTY') {
        ticket.refund?.();
      }
      aiState = result.code === 'NO_SUGGESTION' ? 'ok' : 'failed';
      refusedCode = result.code;
    }
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      aiState = 'budget';
      ticket.refund?.();
    } else {
      console.error('[conversation-task-ai] suggest failed', error instanceof Error ? error.name : typeof error);
      aiState = 'failed';
    }
  } finally {
    ticket.release();
  }

  return finish(aiState, messagesCount, sourceChars, title, refusedCode);
}
