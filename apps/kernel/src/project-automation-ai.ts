// SPDX-License-Identifier: AGPL-3.0-only
// API-side orchestrator for Vy's metered automation NL rule drafter and Tier 2 @Vy non-destructive
// suggestions (#6621, Refs #6617, ADR-0066 D-3). Runs strictly outside DB transactions with tools: [].
import { randomUUID } from 'node:crypto';
import {
  AiBudgetExhaustedError,
  draftAutomationRuleDeterministic,
  type InboxReader,
  type ProjectAutomationRuleDraftFacts,
  type ProjectAutomationVySuggestFacts,
} from '@ludy/agent';
import {
  PROJECT_AUTOMATION_PORTAL_REPLY_MAX,
  PROJECT_AUTOMATION_PROPOSAL_TITLE_MAX,
  PROJECT_AUTOMATION_RELEASE_NOTES_MAX,
  PROJECT_AUTOMATION_THREAD_SUMMARY_MAX,
  PROJECT_AUTOMATION_VY_ACTION_TYPES,
  type ProjectAutomationAiState,
  type ProjectAutomationDraftRuleResult,
  type ProjectAutomationProposalHydrateVyOutput,
  type ProjectAutomationProposalView,
  type ProjectAutomationProposalsListResult,
  type ProjectAutomationVyActionType,
  type ProjectAutomationVySuggestion,
  type ProjectAutomationVySuggestResult,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';
import { DomainError, type Actor, type Runtime } from '@ludy/kernel-runtime';
import type {
  ProjectAutomationDraftSource,
  ProjectAutomationVySuggestSource,
} from '@ludy/mod-projects';
import type { DraftBudget } from './ai-draft-limit.ts';

export interface ProjectAutomationAi {
  reader: Partial<Pick<InboxReader, 'projectAutomationRuleDraft' | 'projectAutomationVySuggest'>> | null;
  budget: DraftBudget;
}

export function projectAutomationAi(
  reader: ProjectAutomationAi['reader'],
  budget: DraftBudget,
): ProjectAutomationAi {
  return { reader, budget };
}

function emptyDraft(ai: ProjectAutomationAiState): ProjectAutomationDraftRuleResult {
  return { ai, draft: null };
}

function emptySuggest(ai: ProjectAutomationAiState): ProjectAutomationVySuggestResult {
  return { ai, suggestion: null, savedProposal: null };
}

export async function prepareProjectAutomationRuleDraft(
  ai: ProjectAutomationAi,
  orgId: string,
  userId: string,
  source: ProjectAutomationDraftSource,
  promptText: string,
  language: 'vi' | 'en' = 'vi',
): Promise<ProjectAutomationDraftRuleResult> {
  const facts: ProjectAutomationRuleDraftFacts = {
    language,
    projectId: source.projectId,
    projectName: source.projectName,
    promptText,
    columns: source.columns,
    labels: source.labels,
    members: source.members,
    cycles: source.cycles,
    customFields: source.customFields,
    templates: source.templates,
    milestones: source.milestones,
    companyGrants: source.companyGrants,
  };

  const fallbackDraft = (aiState: ProjectAutomationAiState): ProjectAutomationDraftRuleResult => {
    if (promptText.trim().length < 3) return emptyDraft(aiState);
    const draft = draftAutomationRuleDeterministic(facts);
    return { ai: aiState, draft };
  };

  if (!ai.reader?.projectAutomationRuleDraft) return fallbackDraft('off');
  if (source.aiStopped) return fallbackDraft('paused');
  if (source.aiBudgetSpent) return fallbackDraft('budget');

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return emptyDraft('busy');

  try {
    const out = await ai.reader.projectAutomationRuleDraft(facts);
    if (out.kind === 'none') {
      console.error(`[project-automation-ai] draft refused: ${out.code}`);
      if (out.code === 'EMPTY') return emptyDraft('empty');
      return fallbackDraft('refused');
    }
    return { ai: 'used', draft: out.draft };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return fallbackDraft('budget');
    }
    console.error('[project-automation-ai] draft failed', error instanceof Error ? error.name : typeof error);
    return fallbackDraft('failed');
  } finally {
    ticket.release();
  }
}

export async function prepareProjectAutomationVySuggest(
  ai: ProjectAutomationAi,
  orgId: string,
  userId: string,
  source: ProjectAutomationVySuggestSource,
  language: 'vi' | 'en' = 'vi',
): Promise<ProjectAutomationVySuggestResult> {
  if (!ai.reader?.projectAutomationVySuggest) return emptySuggest('off');
  if (source.aiStopped) return emptySuggest('paused');
  if (source.aiBudgetSpent) return emptySuggest('budget');

  const ticket = ai.budget.take(orgId, userId);
  if (!ticket.allowed) return emptySuggest('busy');

  const facts: ProjectAutomationVySuggestFacts = {
    language,
    actionType: source.actionType,
    projectName: source.projectName,
    task: source.task,
    comments: source.comments,
    labels: source.labels,
    shippedTasks: source.shippedTasks,
    portalFeedback: source.portalFeedback,
  };

  try {
    const out = await ai.reader.projectAutomationVySuggest(facts);
    if (out.kind === 'none') {
      console.error(`[project-automation-ai] suggest refused: ${out.code}`);
      return emptySuggest(out.code === 'EMPTY' ? 'empty' : 'refused');
    }
    return { ai: 'used', suggestion: out.suggestion, savedProposal: null };
  } catch (error: unknown) {
    if (error instanceof AiBudgetExhaustedError) {
      ticket.refund?.();
      return emptySuggest('budget');
    }
    console.error('[project-automation-ai] suggest failed', error instanceof Error ? error.name : typeof error);
    return emptySuggest('failed');
  } finally {
    ticket.release();
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_TRIAGE_PRIORITIES = new Set<ProjectTaskPriority>(['urgent', 'high', 'medium', 'low']);

function isVyProposalActionType(actionType: string): actionType is ProjectAutomationVyActionType {
  return (PROJECT_AUTOMATION_VY_ACTION_TYPES as readonly string[]).includes(actionType);
}

function normalizeTriagePriority(raw: string | null | undefined): ProjectTaskPriority {
  if (raw && VALID_TRIAGE_PRIORITIES.has(raw as ProjectTaskPriority)) {
    return raw as ProjectTaskPriority;
  }
  return 'medium';
}

function buildDeterministicProposalDraft(
  actionType: ProjectAutomationVyActionType,
  source: ProjectAutomationVySuggestSource,
  context: { taskId?: string | undefined; feedbackId?: string | undefined },
  language: 'vi' | 'en',
): { title: string | null; reason: string; payload: Record<string, unknown> } {
  const isVi = language === 'vi';
  const taskLabel = source.task?.taskKey ? `[${source.task.taskKey}] ${source.task.title}` : (source.task?.title ?? source.projectName);
  const fallbackReason = isVi
    ? 'Bản nháp mặc định khi AI tạm tắt hoặc hết hạn mức. Bạn có thể chỉnh sửa trước khi duyệt.'
    : 'Default editable draft while AI is off or over budget. You can edit before approving.';

  switch (actionType) {
    case 'triage_suggest': {
      const priority = normalizeTriagePriority(source.task?.priority);
      return {
        title: isVi ? `Phân loại: ${taskLabel}`.slice(0, PROJECT_AUTOMATION_PROPOSAL_TITLE_MAX) : `Triage: ${taskLabel}`.slice(0, PROJECT_AUTOMATION_PROPOSAL_TITLE_MAX),
        reason: fallbackReason,
        payload: {
          ...(context.taskId ? { taskId: context.taskId } : {}),
          priority,
          issueType: 'task',
          labelIds: [],
        },
      };
    }
    case 'summarize_thread': {
      const commentCount = source.comments.length;
      const latest = source.comments[commentCount - 1];
      const baseSummary = isVi
        ? `Tóm tắt công việc "${taskLabel}" (trạng thái: ${source.task?.status ?? 'todo'}, ${String(commentCount)} bình luận).${latest ? ` Trao đổi gần nhất (${latest.authorName}): ${latest.body.slice(0, 300)}` : ''}`
        : `Summary for "${taskLabel}" (status: ${source.task?.status ?? 'todo'}, ${String(commentCount)} comments).${latest ? ` Latest update (${latest.authorName}): ${latest.body.slice(0, 300)}` : ''}`;
      return {
        title: isVi ? `Tóm tắt: ${taskLabel}`.slice(0, PROJECT_AUTOMATION_PROPOSAL_TITLE_MAX) : `Summary: ${taskLabel}`.slice(0, PROJECT_AUTOMATION_PROPOSAL_TITLE_MAX),
        reason: fallbackReason,
        payload: {
          ...(context.taskId ? { taskId: context.taskId } : {}),
          summaryText: baseSummary.slice(0, PROJECT_AUTOMATION_THREAD_SUMMARY_MAX),
        },
      };
    }
    case 'draft_subtasks': {
      const subtaskTitles = isVi
        ? [`Rà soát yêu cầu cho "${taskLabel.slice(0, 120)}"`, 'Thực hiện và kiểm tra kết quả bàn giao']
        : [`Review scope for "${taskLabel.slice(0, 120)}"`, 'Implement and verify deliverable'];
      return {
        title: isVi ? `Việc con đề xuất: ${taskLabel}`.slice(0, PROJECT_AUTOMATION_PROPOSAL_TITLE_MAX) : `Draft subtasks: ${taskLabel}`.slice(0, PROJECT_AUTOMATION_PROPOSAL_TITLE_MAX),
        reason: fallbackReason,
        payload: {
          ...(context.taskId ? { taskId: context.taskId } : {}),
          subtaskTitles,
        },
      };
    }
    case 'draft_release_notes': {
      const title = (isVi ? `${source.projectName} - Ghi chú phát hành` : `${source.projectName} - Release notes`).slice(
        0,
        PROJECT_AUTOMATION_PROPOSAL_TITLE_MAX,
      );
      const items =
        source.shippedTasks.length > 0
          ? source.shippedTasks
              .slice(0, 20)
              .map((item) => `- ${item.taskKey ? `[${item.taskKey}] ` : ''}${item.title}`)
              .join('\n')
          : isVi
            ? '- Cập nhật tiến độ và cải thiện vận hành dự án.'
            : '- Project progress updates and operational improvements.';
      const bodyMd = (isVi ? `## Điểm nổi bật\n${items}` : `## Highlights\n${items}`).slice(
        0,
        PROJECT_AUTOMATION_RELEASE_NOTES_MAX,
      );
      return {
        title,
        reason: fallbackReason,
        payload: {
          ...(source.portalLinkId ? { portalLinkId: source.portalLinkId } : {}),
          title,
          bodyMd,
        },
      };
    }
    case 'draft_portal_reply': {
      const author = source.portalFeedback?.authorName?.trim();
      const replyBody = (
        isVi
          ? `Xin chào${author ? ` ${author}` : ''}, cảm ơn bạn đã gửi phản hồi cho dự án ${source.projectName}. Nhóm phụ trách đã tiếp nhận và sẽ cập nhật tiến độ sớm nhất.`
          : `Hi${author ? ` ${author}` : ''}, thank you for your feedback on ${source.projectName}. Our team has received it and will follow up with an update soon.`
      ).slice(0, PROJECT_AUTOMATION_PORTAL_REPLY_MAX);
      return {
        title: isVi ? `Phản hồi cổng khách hàng: ${source.projectName}`.slice(0, PROJECT_AUTOMATION_PROPOSAL_TITLE_MAX) : `Portal reply: ${source.projectName}`.slice(0, PROJECT_AUTOMATION_PROPOSAL_TITLE_MAX),
        reason: fallbackReason,
        payload: {
          ...(context.feedbackId ? { feedbackId: context.feedbackId } : {}),
          ...(source.portalLinkId ? { portalLinkId: source.portalLinkId } : {}),
          replyBody,
        },
      };
    }
  }
}

function buildAiProposalDraft(
  actionType: ProjectAutomationVyActionType,
  suggestion: ProjectAutomationVySuggestion,
  source: ProjectAutomationVySuggestSource,
  context: { taskId?: string | undefined; feedbackId?: string | undefined },
  fallback: { title: string | null; reason: string; payload: Record<string, unknown> },
): { title: string | null; reason: string | null; payload: Record<string, unknown> } {
  const title = suggestion.title && suggestion.title.trim().length > 0 ? suggestion.title.trim() : fallback.title;
  const reason = suggestion.reason && suggestion.reason.trim().length > 0 ? suggestion.reason.trim() : null;

  switch (actionType) {
    case 'triage_suggest': {
      const priority = suggestion.triage?.priority ?? normalizeTriagePriority(source.task?.priority);
      const issueType = suggestion.triage?.issueType ?? null;
      const labelIds = suggestion.triage?.labelIds ?? [];
      return {
        title,
        reason,
        payload: {
          ...(context.taskId ? { taskId: context.taskId } : {}),
          priority,
          issueType,
          labelIds,
        },
      };
    }
    case 'summarize_thread': {
      const summaryText = suggestion.summaryText?.trim() || String(fallback.payload.summaryText ?? '');
      return {
        title,
        reason,
        payload: {
          ...(context.taskId ? { taskId: context.taskId } : {}),
          summaryText,
        },
      };
    }
    case 'draft_subtasks': {
      const subtaskTitles =
        suggestion.subtaskTitles && suggestion.subtaskTitles.length > 0
          ? suggestion.subtaskTitles
          : ((fallback.payload.subtaskTitles as string[] | undefined) ?? []);
      return {
        title,
        reason,
        payload: {
          ...(context.taskId ? { taskId: context.taskId } : {}),
          subtaskTitles,
        },
      };
    }
    case 'draft_release_notes': {
      const releaseTitle = title || String(fallback.payload.title ?? source.projectName);
      const bodyMd = suggestion.releaseNotesMd?.trim() || String(fallback.payload.bodyMd ?? '');
      return {
        title: releaseTitle,
        reason,
        payload: {
          ...(source.portalLinkId ? { portalLinkId: source.portalLinkId } : {}),
          title: releaseTitle,
          bodyMd,
        },
      };
    }
    case 'draft_portal_reply': {
      const replyBody = suggestion.portalReplyBody?.trim() || String(fallback.payload.replyBody ?? '');
      return {
        title,
        reason,
        payload: {
          ...(context.feedbackId ? { feedbackId: context.feedbackId } : {}),
          ...(source.portalLinkId ? { portalLinkId: source.portalLinkId } : {}),
          replyBody,
        },
      };
    }
  }
}

export async function hydrateProjectAutomationProposalWithVy(params: {
  ai: ProjectAutomationAi;
  runtime: Runtime;
  orgId: string;
  actor: Actor;
  projectId: string;
  proposalId: string;
  language?: 'vi' | 'en' | undefined;
}): Promise<ProjectAutomationProposalHydrateVyOutput> {
  const { ai, runtime, orgId, actor, projectId, proposalId } = params;
  const language = params.language ?? 'vi';

  const listResult = await runtime.query<ProjectAutomationProposalsListResult>(
    'projects.automation.proposal.list',
    { projectId, proposalId, limit: 1 },
    { actor, orgId },
  );
  const existing = listResult.proposals[0];
  if (!existing) {
    throw new DomainError('PROJECT_AUTOMATION_PROPOSAL_NOT_FOUND', 404, 'Không tìm thấy đề xuất cần duyệt');
  }
  if (existing.status !== 'pending') {
    throw new DomainError('PROJECT_AUTOMATION_PROPOSAL_ALREADY_DECIDED', 409, 'Đề xuất này đã được xử lý trước đó');
  }
  if (existing.expiresAt !== null && new Date(existing.expiresAt).getTime() <= Date.now()) {
    throw new DomainError('PROJECT_AUTOMATION_PROPOSAL_EXPIRED', 409, 'Đề xuất này đã hết hạn');
  }
  if (!isVyProposalActionType(existing.actionType)) {
    throw new DomainError('PROJECT_AUTOMATION_INVALID_PROPOSAL', 422, 'Loại đề xuất này không hỗ trợ @Vy soạn nội dung');
  }

  const rawTaskId = existing.taskId ?? (typeof existing.payload.taskId === 'string' ? existing.payload.taskId : undefined);
  const taskId = rawTaskId && UUID_RE.test(rawTaskId) ? rawTaskId : undefined;
  const rawFeedbackId = typeof existing.payload.feedbackId === 'string' ? existing.payload.feedbackId : undefined;
  const feedbackId = rawFeedbackId && UUID_RE.test(rawFeedbackId) ? rawFeedbackId : undefined;

  const source = await runtime.query<ProjectAutomationVySuggestSource>(
    'projects.automation.vy_suggest_source',
    {
      projectId,
      ...(taskId ? { taskId } : {}),
      ...(feedbackId ? { feedbackId } : {}),
      actionType: existing.actionType,
    },
    { actor, orgId },
  );

  const actorUserId = actor.type === 'user' ? actor.userId : 'system';
  const aiResult = await prepareProjectAutomationVySuggest(ai, orgId, actorUserId, source, language);
  const fallback = buildDeterministicProposalDraft(existing.actionType, source, { taskId, feedbackId }, language);

  const usedAi = aiResult.ai === 'used' && aiResult.suggestion !== null;
  const nextDraft = usedAi && aiResult.suggestion
    ? buildAiProposalDraft(existing.actionType, aiResult.suggestion, source, { taskId, feedbackId }, fallback)
    : fallback;

  const updated = await runtime.execute<{ proposal: ProjectAutomationProposalView }>(
    'projects.automation.proposal.update_draft',
    {
      projectId,
      proposalId,
      title: nextDraft.title,
      reason: nextDraft.reason,
      payload: nextDraft.payload,
    },
    { actor, orgId, idempotencyKey: randomUUID() },
  );

  return {
    proposal: {
      ...updated.proposal,
      ruleName: existing.ruleName ?? null,
      taskKey: existing.taskKey ?? null,
      taskTitle: existing.taskTitle ?? null,
    },
    usedAi,
  };
}
