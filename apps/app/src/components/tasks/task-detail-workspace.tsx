// SPDX-License-Identifier: AGPL-3.0-only
// Linear/Plane-style 2-column standalone task workspace (#8819): click-to-edit title and borderless description,
// compact provenance strip, smart + action strip hiding empty sections until needed, comments above the fold,
// and a sticky properties rail with one canonical status control.
import { isImeComposing } from '../../lib/ime.ts';
import { useMutation, useQuery } from '@tanstack/react-query';
import { runViewTransition } from '../../lib/view-transition.ts';
import { Link } from '@tanstack/react-router';
import {
  PROJECT_TASK_ATTACHMENTS_MAX,
  countTaskChecklistSteps,
  type ProjectBoard,
  type ProjectGoalAlignmentBadge,
  type ProjectGoalView,
  type ProjectTaskAttachment,
  type ProjectTaskGoalAlignmentResult,
  type TaskChecklistStep,
} from '@ludy/kernel-contract';
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
} from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import type { Locale } from '../../i18n/locale.ts';
import { useFormat } from '../../i18n/provider.tsx';
import {
  TASK_STATUSES,
  conversationOf,
  fromTodo,
  meetingItemOf,
  meetingSourceOf,
  messengerMessageOf,
  socialPostOf,
  taskDueDay,
  taskDueFromDay,
  type AgentPermissions,
  type TaskStatus,
} from '../../lib/agents.ts';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import {
  extractClipboardFiles,
  fetchProjectTaskAttachmentBlob,
  triggerBlobDownload,
  uploadProjectTaskAttachment,
} from '../../lib/attachments.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { useMessengerAppEnabled } from '../../lib/cross-app-modules.ts';
import { formatFileSize } from '../../lib/format.ts';
import { messengerMessageThreadPath, messengerObjectThreadPath } from '../../lib/messenger.ts';
import { browserTimeZone } from '../../lib/my-work.ts';
import {
  findQueryCacheEntry,
  isSameOrgContext,
  isSameQueryCacheEntry,
  wasObservedCacheCleared,
} from '../../lib/notes-cache-guard.ts';
import { projectsInstalled } from '../../lib/projects.ts';
import { useRootAssigneeLabel } from '../../lib/root-assignee.ts';
import {
  filterMentionCandidates,
  findActiveMentionRange,
  insertMentionAtRange,
  mentionCandidateLabel,
  mentionInsertLabel,
  pruneMentionedUserIds,
  resolveMentionDisplayNames,
  splitConfirmedMentions,
  type ActiveMentionRange,
} from '../../lib/task-comment-mentions.ts';
import { taskTitleHidden, taskTitleText } from '../../lib/task-title.ts';
import { toast } from '../../lib/toast.ts';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { DateInput } from '../date-input.tsx';
import { meetingsInstalled } from '../linked-meetings.tsx';
import { MailSourceLinks } from '../mail-source-links.tsx';
import { RecordNotesPanel, notesInstalled } from '../notes-panel.tsx';
import { ProjectTaskCustomFieldsSection } from '../project-custom-fields-dialog.tsx';
import { ProjectDependencies, shouldConfirmBlockedStatusMove, splitTaskDependencies } from '../project-dependencies.tsx';
import { ProjectSubIssuesSection } from '../project-sub-issues.tsx';
import { ProjectTaskAttachmentsSection, validateProjectTaskAttachmentFile } from '../project-task-attachments.tsx';
import { ProjectTaskGithubLinks } from '../project-task-github-links.tsx';
import { TaskTimeTrackingPanel } from '../project-time-panel.tsx';
import { ProjectTaskLinkedThreadsSection } from '../projects/project-comms-workspace.tsx';
import {
  TaskChecklistSection,
  taskRevisionPrecondition,
} from '../task-checklist.tsx';
import { TaskConversationLink } from '../task-conversation-link.tsx';
import { TaskRecurrenceControl, formatRecurrenceBadgeLabel } from '../task-recurrence-control.tsx';
import { ErrorText, FieldError, fieldControl, fieldHintId } from '../ui.tsx';

type Chart = Awaited<ReturnType<typeof orpc.chart.get.call>>;
type OrgData = Awaited<ReturnType<typeof orpc.org.get.call>>;
type TaskDetailData = Awaited<ReturnType<typeof orpc.tasks.get.call>>;
type RecurrenceView = Awaited<ReturnType<typeof orpc.projects.getTaskRecurrence.call>>;
type TaskProjectEntry = Awaited<ReturnType<typeof orpc.projects.taskProjects.call>>[number];

type RevealKey = 'checklist' | 'subIssues' | 'attachments' | 'dependencies' | 'notes';

const EMPTY_REVEALED: Record<RevealKey, boolean> = {
  checklist: false,
  subIssues: false,
  attachments: false,
  dependencies: false,
  notes: false,
};

const STATUS_DOT_CLASS: Record<TaskStatus, string> = {
  todo: 'bg-muted-foreground/60',
  in_progress: 'bg-primary',
  waiting: 'bg-warning',
  in_review: 'bg-proposal',
  done: 'bg-success',
  cancelled: 'bg-muted-foreground/30',
};

type TaskCommentItem = TaskDetailData['comments'][number];
type OrgMemberItem = NonNullable<OrgData>['members'][number];

const EMPTY_CHECKLIST: readonly TaskChecklistStep[] = [];
const EMPTY_MEMBERS: readonly OrgMemberItem[] = [];
const EMPTY_ATTACHMENTS: readonly ProjectTaskAttachment[] = [];
const COMMENT_IMAGE_PREVIEW_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const COMMENT_IMAGE_AUTO_PREVIEW_MAX_BYTES = 5 * 1024 * 1024;

interface PendingCommentFile {
  id: string;
  file: File;
  previewUrl: string | null;
}

const refresh = () => void queryClient.invalidateQueries();

const TaskCommentAttachmentItem = memo(function TaskCommentAttachmentItem({
  attachment,
  slug,
}: {
  attachment: ProjectTaskAttachment;
  slug: string;
}) {
  const t = useTranslations('tasks');
  const locale = useLocale() as Locale;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const isImage = COMMENT_IMAGE_PREVIEW_TYPES.has(attachment.contentType.toLowerCase());
  const canAutoPreview = isImage && attachment.sizeBytes <= COMMENT_IMAGE_AUTO_PREVIEW_MAX_BYTES;
  const [loadRequested, setLoadRequested] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [downloading, setDownloading] = useState(false);

  useEffect(() => {
    if (!canAutoPreview || loadRequested) return;
    if (typeof IntersectionObserver !== 'function') return;
    const node = containerRef.current;
    if (!node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setLoadRequested(true);
          observer.disconnect();
        }
      },
      { rootMargin: '120px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [canAutoPreview, loadRequested]);

  useEffect(() => {
    if (!isImage || !loadRequested) return;
    let active = true;
    let createdUrl: string | null = null;
    setLoadingPreview(true);
    void fetchProjectTaskAttachmentBlob(attachment.id, slug)
      .then((blob) => {
        if (!active) return;
        createdUrl = URL.createObjectURL(blob);
        setPreviewUrl(createdUrl);
      })
      .catch(() => {
        // Preview failure stays silent; download button remains available.
      })
      .finally(() => {
        if (active) setLoadingPreview(false);
      });
    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [attachment.id, isImage, loadRequested, slug]);

  const handleDownload = async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      const blob = await fetchProjectTaskAttachmentBlob(attachment.id, slug);
      triggerBlobDownload(blob, attachment.filename);
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div
      ref={containerRef}
      data-testid={`task-comment-attachment-${attachment.id}`}
      className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/30 p-2 text-xs"
    >
      {isImage && previewUrl && (
        <img
          src={previewUrl}
          alt={t('commentComposer.attachmentImageAlt', { name: attachment.filename })}
          data-testid={`task-comment-attachment-preview-${attachment.id}`}
          className="max-h-48 w-auto max-w-full rounded border border-border object-contain"
        />
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <ProjectIcon name="paperclip" className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate font-medium text-foreground">{attachment.filename}</span>
          <span className="shrink-0 text-muted-foreground tabular-nums">
            ({formatFileSize(attachment.sizeBytes, locale)})
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {isImage && !previewUrl && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              loading={loadingPreview}
              disabled={loadingPreview}
              onClick={() => setLoadRequested(true)}
              data-testid={`task-comment-attachment-load-${attachment.id}`}
              className="min-h-11 px-2 text-xs md:min-h-7"
            >
              {t('commentComposer.previewImage')}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            loading={downloading}
            disabled={downloading}
            aria-label={`${t('commentComposer.downloadAttachment')}: ${attachment.filename}`}
            onClick={() => void handleDownload()}
            data-testid={`task-comment-attachment-download-${attachment.id}`}
            className="min-h-11 gap-1 px-2 text-xs md:min-h-7"
          >
            <ProjectIcon name="download" className="size-3" />
            <span>{t('commentComposer.downloadAttachment')}</span>
          </Button>
        </div>
      </div>
    </div>
  );
});

const TaskCommentsList = memo(function TaskCommentsList({
  comments,
  members,
  attachments,
  slug,
}: {
  comments: readonly TaskCommentItem[];
  members: readonly OrgMemberItem[];
  attachments: readonly ProjectTaskAttachment[];
  slug: string;
}) {
  const t = useTranslations('tasks');
  const ta = useTranslations('agents');
  const f = useFormat();

  const memberDisplayNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const member of members) {
      map.set(member.userId, member.displayName ?? member.email);
    }
    return map;
  }, [members]);

  const attachmentsByCommentId = useMemo(() => {
    const map = new Map<string, ProjectTaskAttachment[]>();
    for (const att of attachments) {
      if (!att.commentId) continue;
      const bucket = map.get(att.commentId);
      if (bucket) bucket.push(att);
      else map.set(att.commentId, [att]);
    }
    return map;
  }, [attachments]);

  if (comments.length === 0) {
    return <p className="text-sm text-muted-foreground">{t('noComments')}</p>;
  }

  return (
    <ul className="space-y-2.5">
      {comments.map((c) => {
        const authorLabel =
          c.authorType === 'agent'
            ? t('author.agent')
            : c.authorType === 'user'
              ? (c.authorId ? memberDisplayNameById.get(c.authorId) : undefined) ?? t('author.user')
              : t('author.system');
        const mentionedNames = resolveMentionDisplayNames(c.mentionedUserIds, members);
        const commentAttachments = attachmentsByCommentId.get(c.id) ?? EMPTY_ATTACHMENTS;
        return (
          <li key={c.id}>
            <Card className="gap-1.5 p-3" data-testid="comment">
              <div className="flex flex-wrap items-center gap-2 text-xs text-subtle-foreground">
                <span className="font-medium text-foreground">{authorLabel}</span>
                {c.authorType === 'agent' && <Badge variant="secondary">{ta('aiBadge')}</Badge>}
                {c.tainted && <Badge variant="warning">{t('tainted')}</Badge>}
                <span className="tabular-nums">{f.dateTime(c.createdAt)}</span>
              </div>
              <p className="whitespace-pre-wrap break-words text-sm text-foreground">
                {mentionedNames.length > 0
                  ? splitConfirmedMentions(c.body, mentionedNames).map((seg, idx) =>
                      seg.isMention ? (
                        <span
                          key={`${c.id}-seg-${idx}`}
                          data-testid="task-comment-mention-chip"
                          className="rounded bg-primary/10 px-1 py-0.5 font-medium text-primary"
                        >
                          {seg.text}
                        </span>
                      ) : (
                        <span key={`${c.id}-seg-${idx}`}>{seg.text}</span>
                      ),
                    )
                  : c.body}
              </p>
              {commentAttachments.length > 0 && (
                <div className="mt-1 space-y-1.5" data-testid={`task-comment-attachments-${c.id}`}>
                  {commentAttachments.map((att) => (
                    <TaskCommentAttachmentItem key={att.id} attachment={att} slug={slug} />
                  ))}
                </div>
              )}
            </Card>
          </li>
        );
      })}
    </ul>
  );
});

const TaskCommentComposer = memo(function TaskCommentComposer({
  taskId,
  slug,
  members,
  projectId,
  projectTaskId,
  canAttach,
  existingAttachmentCount,
}: {
  taskId: string;
  slug: string;
  members: readonly OrgMemberItem[];
  projectId: string | null;
  projectTaskId: string | null;
  canAttach: boolean;
  existingAttachmentCount: number;
}) {
  const t = useTranslations('tasks');
  const locale = useLocale() as Locale;
  const listboxId = useId();
  const fileInputId = useId();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const selectedMentionsRef = useRef<Map<string, string>>(new Map());
  const pendingUrlsRef = useRef<Set<string>>(new Set());

  const [body, setBody] = useState('');
  const [commentKey, setCommentKey] = useState(() => crypto.randomUUID());
  const [activeMention, setActiveMention] = useState<ActiveMentionRange | null>(null);
  const [activeMentionIndex, setActiveMentionIndex] = useState(0);
  const [pendingFiles, setPendingFiles] = useState<PendingCommentFile[]>([]);
  const [retryQueues, setRetryQueues] = useState<Array<{ commentId: string; files: PendingCommentFile[] }>>([]);
  const [uploadingName, setUploadingName] = useState<string | null>(null);
  const [attachError, setAttachError] = useState<unknown>(null);

  useEffect(() => {
    const urls = pendingUrlsRef.current;
    return () => {
      for (const url of urls) {
        URL.revokeObjectURL(url);
      }
      urls.clear();
    };
  }, []);

  const comment = useMutation(
    orpc.tasks.comment.mutationOptions({
      onSuccess: refresh,
    }),
  );

  const suggestions = useMemo(
    () => (activeMention ? filterMentionCandidates(members, activeMention.query, 8) : []),
    [activeMention, members],
  );
  const mentionMenuOpen = activeMention !== null && members.length > 0;
  const clampedActiveIndex =
    suggestions.length === 0 ? 0 : Math.min(activeMentionIndex, suggestions.length - 1);

  useEffect(() => {
    if (!mentionMenuOpen) return;
    const active = suggestions[clampedActiveIndex];
    if (!active) return;
    const node = optionRefs.current.get(active.userId);
    if (node && typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ block: 'nearest' });
    }
  }, [clampedActiveIndex, mentionMenuOpen, suggestions]);

  const retryFilesCount = retryQueues.reduce((acc, q) => acc + q.files.length, 0);
  const remainingAttachmentSlots = Math.max(
    0,
    PROJECT_TASK_ATTACHMENTS_MAX - existingAttachmentCount - pendingFiles.length - retryFilesCount,
  );

  const syncActiveMention = useCallback(
    (value: string, caret: number) => {
      const next = findActiveMentionRange(value, caret);
      setActiveMention(next);
      setActiveMentionIndex(0);
    },
    [],
  );

  const addPendingFiles = useCallback(
    (files: readonly File[]) => {
      if (!canAttach || files.length === 0) return;
      setAttachError(null);
      if (remainingAttachmentSlots <= 0) {
        toast(t('commentComposer.attachmentLimitReached', { max: String(PROJECT_TASK_ATTACHMENTS_MAX) }), 'error');
        return;
      }
      const nextItems: PendingCommentFile[] = [];
      for (const file of files) {
        if (nextItems.length >= remainingAttachmentSlots) {
          toast(t('commentComposer.attachmentLimitReached', { max: String(PROJECT_TASK_ATTACHMENTS_MAX) }), 'error');
          break;
        }
        const invalid = validateProjectTaskAttachmentFile(file);
        if (invalid) {
          for (const created of nextItems) {
            if (created.previewUrl) {
              URL.revokeObjectURL(created.previewUrl);
              pendingUrlsRef.current.delete(created.previewUrl);
            }
          }
          setAttachError(invalid);
          return;
        }
        const isImage = COMMENT_IMAGE_PREVIEW_TYPES.has(file.type.toLowerCase());
        const previewUrl =
          isImage && typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : null;
        if (previewUrl) pendingUrlsRef.current.add(previewUrl);
        nextItems.push({ id: crypto.randomUUID(), file, previewUrl });
      }
      if (nextItems.length > 0) {
        setPendingFiles((prev) => [...prev, ...nextItems]);
      }
    },
    [canAttach, remainingAttachmentSlots, t],
  );

  const removePendingFile = useCallback((id: string) => {
    setPendingFiles((prev) => {
      const target = prev.find((item) => item.id === id);
      if (target?.previewUrl) {
        URL.revokeObjectURL(target.previewUrl);
        pendingUrlsRef.current.delete(target.previewUrl);
      }
      return prev.filter((item) => item.id !== id);
    });
  }, []);

  const dismissRetryQueue = useCallback((commentId: string) => {
    setRetryQueues((prev) => {
      const target = prev.find((q) => q.commentId === commentId);
      if (target) {
        for (const item of target.files) {
          if (item.previewUrl) {
            URL.revokeObjectURL(item.previewUrl);
            pendingUrlsRef.current.delete(item.previewUrl);
          }
        }
      }
      const next = prev.filter((q) => q.commentId !== commentId);
      if (next.length === 0) setAttachError(null);
      return next;
    });
  }, []);

  const selectMentionMember = useCallback(
    (member: OrgMemberItem) => {
      if (!activeMention) return;
      const label = mentionInsertLabel(member, members);
      const { nextText, nextCaret } = insertMentionAtRange(body, activeMention, label);
      selectedMentionsRef.current.set(member.userId, label);
      setBody(nextText);
      setActiveMention(null);
      setActiveMentionIndex(0);
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (!el) return;
          el.focus();
          if (typeof el.setSelectionRange === 'function') {
            el.setSelectionRange(nextCaret, nextCaret);
          }
        });
      }
    },
    [activeMention, body, members],
  );

  const triggerMentionInsert = useCallback(() => {
    const el = textareaRef.current;
    const caret = el?.selectionStart ?? body.length;
    const prefix = body.slice(0, caret);
    const suffix = body.slice(caret);
    const needsSpace = prefix.length > 0 && !/\s$/.test(prefix);
    const inserted = needsSpace ? ' @' : '@';
    const nextText = `${prefix}${inserted}${suffix}`;
    const nextCaret = prefix.length + inserted.length;
    setBody(nextText);
    setActiveMention({ start: nextCaret - 1, end: nextCaret, query: '' });
    setActiveMentionIndex(0);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        const target = textareaRef.current;
        if (!target) return;
        target.focus();
        if (typeof target.setSelectionRange === 'function') {
          target.setSelectionRange(nextCaret, nextCaret);
        }
      });
    }
  }, [body]);

  const uploadFilesForComment = useCallback(
    async (targetCommentId: string, files: readonly PendingCommentFile[]) => {
      if (!projectId || !projectTaskId || files.length === 0) return;
      setAttachError(null);
      const failed: PendingCommentFile[] = [];
      let lastErr: unknown = null;
      for (const item of files) {
        setUploadingName(item.file.name || 'dinh-kem');
        try {
          await uploadProjectTaskAttachment(projectId, projectTaskId, item.file, slug, targetCommentId);
        } catch (err) {
          failed.push(item);
          lastErr = err;
        }
      }
      setUploadingName(null);
      if (failed.length === 0) {
        for (const item of files) {
          if (item.previewUrl) {
            URL.revokeObjectURL(item.previewUrl);
            pendingUrlsRef.current.delete(item.previewUrl);
          }
        }
        setRetryQueues((prev) => {
          const next = prev.filter((q) => q.commentId !== targetCommentId);
          return next.length === prev.length ? prev : next;
        });
        refresh();
        return;
      }
      const failedIds = new Set(failed.map((f) => f.id));
      for (const item of files) {
        if (!failedIds.has(item.id) && item.previewUrl) {
          URL.revokeObjectURL(item.previewUrl);
          pendingUrlsRef.current.delete(item.previewUrl);
        }
      }
      setRetryQueues((prev) => {
        const idx = prev.findIndex((q) => q.commentId === targetCommentId);
        if (idx >= 0) {
          return prev.map((q, i) => (i === idx ? { commentId: targetCommentId, files: failed } : q));
        }
        return [...prev, { commentId: targetCommentId, files: failed }];
      });
      setAttachError(lastErr);
      refresh();
    },
    [projectId, projectTaskId, slug],
  );

  const handleSubmit = useCallback(async () => {
    if (comment.isPending || uploadingName !== null) return;
    const trimmed = body.trim();
    const attachablePending = canAttach ? pendingFiles : [];
    if (!trimmed && attachablePending.length === 0) return;
    const effectiveBody =
      trimmed ||
      attachablePending
        .map((item) => item.file.name || 'dinh-kem')
        .join(', ')
        .slice(0, 10000);
    const mentionedUserIds = pruneMentionedUserIds(effectiveBody, selectedMentionsRef.current);
    const filesSnapshot = [...attachablePending];

    try {
      const result = await comment.mutateAsync({
        id: taskId,
        body: effectiveBody,
        ...(mentionedUserIds.length > 0 ? { mentionedUserIds } : {}),
        idempotencyKey: commentKey,
      });
      setBody('');
      setActiveMention(null);
      setActiveMentionIndex(0);
      selectedMentionsRef.current.clear();
      setCommentKey(crypto.randomUUID());
      if (filesSnapshot.length > 0) {
        if (result?.commentId) {
          setPendingFiles([]);
          await uploadFilesForComment(result.commentId, filesSnapshot);
        } else {
          setAttachError(new Error(t('commentComposer.uploadRetryButton')));
        }
      }
    } catch {
      // Mutation error is surfaced via comment.error.
    }
  }, [
    body,
    canAttach,
    comment,
    commentKey,
    pendingFiles,
    taskId,
    uploadFilesForComment,
    uploadingName,
  ]);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionMenuOpen) {
      if (isImeComposing(event)) return;
      if (event.key === 'ArrowDown' && suggestions.length > 0) {
        event.preventDefault();
        setActiveMentionIndex((prev) => (prev + 1) % suggestions.length);
        return;
      }
      if (event.key === 'ArrowUp' && suggestions.length > 0) {
        event.preventDefault();
        setActiveMentionIndex((prev) => (prev - 1 + suggestions.length) % suggestions.length);
        return;
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && suggestions.length > 0) {
        const picked = suggestions[clampedActiveIndex];
        if (picked) {
          event.preventDefault();
          selectMentionMember(picked);
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setActiveMention(null);
        setActiveMentionIndex(0);
        return;
      }
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !isImeComposing(event)) {
      event.preventDefault();
      void handleSubmit();
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!canAttach) return;
    const pasted = extractClipboardFiles(event.clipboardData);
    if (pasted.length === 0) return;
    event.preventDefault();
    addPendingFiles(pasted);
  };

  const isBusy = comment.isPending || uploadingName !== null;
  const canSubmit = body.trim().length > 0 || (canAttach && pendingFiles.length > 0);
  const activeOptionId =
    mentionMenuOpen && suggestions[clampedActiveIndex]
      ? `${listboxId}-opt-${suggestions[clampedActiveIndex]!.userId}`
      : undefined;

  return (
    <div className="space-y-2">
      {retryQueues.map((queue) => (
        <div
          key={queue.commentId}
          data-testid="task-comment-retry-queue"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-xs text-foreground"
        >
          <span>{t('commentComposer.uploadRetryHint', { count: String(queue.files.length) })}</span>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={isBusy}
              onClick={() => void uploadFilesForComment(queue.commentId, queue.files)}
              data-testid="task-comment-attachment-retry"
              className="min-h-11 px-2.5 text-xs md:min-h-7"
            >
              {t('commentComposer.uploadRetryButton')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={isBusy}
              onClick={() => dismissRetryQueue(queue.commentId)}
              data-testid="task-comment-attachment-dismiss"
              className="min-h-11 px-2 text-xs md:min-h-7"
            >
              {t('commentComposer.uploadDismissButton')}
            </Button>
          </div>
        </div>
      ))}
      <form
        className="relative space-y-2 rounded-lg border border-border bg-card p-2.5 focus-within:ring-2 focus-within:ring-ring/40"
        onSubmit={(event) => {
          event.preventDefault();
          void handleSubmit();
        }}
      >
        {mentionMenuOpen && (
          <div
            id={listboxId}
            role="listbox"
            aria-label={t('commentComposer.mentionSuggestionsLabel')}
            data-testid="task-comment-mention-popover"
            className="max-h-56 overflow-y-auto rounded-md border border-border bg-popover p-1 shadow-sm"
          >
            {suggestions.length === 0 ? (
              <p className="px-2.5 py-2 text-xs text-muted-foreground">
                {t('commentComposer.mentionEmpty')}
              </p>
            ) : (
              suggestions.map((member, idx) => {
                const label = mentionCandidateLabel(member);
                const selected = idx === clampedActiveIndex;
                return (
                  <button
                    key={member.userId}
                    ref={(el) => {
                      if (el) optionRefs.current.set(member.userId, el);
                      else optionRefs.current.delete(member.userId);
                    }}
                    id={`${listboxId}-opt-${member.userId}`}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onMouseDown={(e) => e.preventDefault()}
                    onMouseEnter={() => setActiveMentionIndex(idx)}
                    onClick={() => selectMentionMember(member)}
                    data-testid={`task-comment-mention-option-${member.userId}`}
                    className={cn(
                      'flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-9',
                      selected
                        ? 'bg-primary/10 font-medium text-primary'
                        : 'text-foreground hover:bg-muted',
                    )}
                  >
                    <span className="truncate font-medium">@{label}</span>
                    {member.displayName && member.email && (
                      <span className="shrink-0 truncate text-muted-foreground">{member.email}</span>
                    )}
                  </button>
                );
              })
            )}
          </div>
        )}

        <Textarea
          ref={textareaRef}
          rows={2}
          maxLength={10000}
          role="combobox"
          placeholder={t('commentPlaceholder')}
          aria-label={t('commentPlaceholder')}
          aria-expanded={mentionMenuOpen}
          aria-controls={mentionMenuOpen ? listboxId : undefined}
          aria-activedescendant={activeOptionId}
          aria-autocomplete="list"
          data-testid="task-detail-comment-input"
          value={body}
          disabled={isBusy}
          onChange={(e) => {
            const nextVal = e.target.value;
            setBody(nextVal);
            syncActiveMention(nextVal, e.target.selectionStart ?? nextVal.length);
          }}
          onClick={(e) => {
            syncActiveMention(e.currentTarget.value, e.currentTarget.selectionStart ?? e.currentTarget.value.length);
          }}
          onKeyUp={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === 'Escape' || e.key === 'Tab') {
              return;
            }
            if (isImeComposing(e)) return;
            syncActiveMention(e.currentTarget.value, e.currentTarget.selectionStart ?? e.currentTarget.value.length);
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          className="min-h-16 resize-y border-0 bg-transparent p-1 text-sm shadow-none focus-visible:ring-0 max-md:min-h-20"
        />

        {pendingFiles.length > 0 && (
          <div className="space-y-1.5" data-testid="task-comment-pending-attachments">
            <div className="flex flex-wrap gap-2">
              {pendingFiles.map((item) => (
                <div
                  key={item.id}
                  data-testid={`task-comment-pending-file-${item.id}`}
                  className="flex max-w-full items-center gap-2 rounded-md border border-border bg-muted/40 p-1.5 text-xs"
                >
                  {item.previewUrl ? (
                    <img
                      src={item.previewUrl}
                      alt={t('commentComposer.attachmentImageAlt', { name: item.file.name })}
                      className="size-10 shrink-0 rounded object-cover"
                    />
                  ) : (
                    <ProjectIcon name="paperclip" className="size-4 shrink-0 text-muted-foreground" />
                  )}
                  <div className="min-w-0">
                    <p className="max-w-44 truncate font-medium text-foreground">{item.file.name}</p>
                    <p className="text-muted-foreground tabular-nums">{formatFileSize(item.file.size, locale)}</p>
                  </div>
                  <button
                    type="button"
                    disabled={isBusy}
                    aria-label={t('commentComposer.removeAttachmentAria', { name: item.file.name })}
                    onClick={() => removePendingFile(item.id)}
                    data-testid={`task-comment-pending-remove-${item.id}`}
                    className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7 md:min-w-7"
                  >
                    <ProjectIcon name="remove" className="size-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
          <div className="flex flex-wrap items-center gap-1">
            {members.length > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={isBusy}
                aria-label={t('commentComposer.mentionButton')}
                onClick={triggerMentionInsert}
                data-testid="task-comment-mention-trigger"
                className="min-h-11 min-w-11 px-2 text-xs md:min-h-8 md:min-w-8"
              >
                <span aria-hidden="true" className="text-sm font-semibold">@</span>
              </Button>
            )}
            {canAttach && (
              <>
                <input
                  id={fileInputId}
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="sr-only"
                  aria-label={t('commentComposer.attachButton')}
                  data-testid="task-comment-file-input"
                  onChange={(e) => {
                    const selected = Array.from(e.target.files ?? []);
                    e.currentTarget.value = '';
                    if (selected.length > 0) addPendingFiles(selected);
                  }}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={isBusy || remainingAttachmentSlots <= 0}
                  aria-label={t('commentComposer.attachButton')}
                  onClick={() => fileInputRef.current?.click()}
                  data-testid="task-comment-attach-button"
                  className="min-h-11 min-w-11 gap-1 px-2 text-xs md:min-h-8 md:min-w-8"
                >
                  <ProjectIcon name="paperclip" className="size-3.5" />
                </Button>
              </>
            )}
            {uploadingName ? (
              <span className="text-xs text-muted-foreground" role="status">
                {t('commentComposer.uploadingAttachment', { name: uploadingName })}
              </span>
            ) : (
              <span className="hidden text-xs text-muted-foreground sm:inline">
                {t('commentComposer.pasteHint')}
              </span>
            )}
          </div>
          <Button
            type="submit"
            size="sm"
            loading={isBusy}
            disabled={isBusy || !canSubmit}
            data-testid="task-detail-comment-submit"
            className="shrink-0 max-md:min-h-11"
          >
            {t('send')}
          </Button>
        </div>
      </form>
      {comment.error && <ErrorText>{errorMessage(comment.error)}</ErrorText>}
      {attachError !== null && <ErrorText>{errorMessage(attachError)}</ErrorText>}
    </div>
  );
});

function assignable(chart: Chart | undefined, current: string | null) {
  return (chart?.positions ?? []).filter((p) => p.status !== 'archived' || p.id === current);
}

function positionTitle(chart: Chart | undefined, id: string | null, root: string, unknown: string): string {
  if (id === null) return root;
  return chart?.positions.find((p) => p.id === id)?.title ?? unknown;
}

function focusFirstControl(container: HTMLElement | null) {
  if (!container) return;
  if (typeof container.scrollIntoView === 'function') {
    container.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
  const focusable = container.querySelector<HTMLElement>(
    'input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled]), button:not([disabled])',
  );
  if (focusable && typeof focusable.focus === 'function') {
    focusable.focus();
  }
}

export interface TaskDetailWorkspaceProps {
  slug: string;
  detail: TaskDetailData;
  org: OrgData | undefined;
  chart: Chart | undefined;
  perms: AgentPermissions;
  projectEntry: TaskProjectEntry | null;
  projectRecurrence: RecurrenceView | null;
}

export function TaskDetailWorkspace({
  slug,
  detail,
  org,
  chart,
  perms,
  projectEntry,
  projectRecurrence,
}: TaskDetailWorkspaceProps) {
  const t = useTranslations('tasks');
  const tn = useTranslations('notes');
  const tp = useTranslations('projects');
  const rootAssignee = useRootAssigneeLabel();
  const messengerEnabled = useMessengerAppEnabled();
  const f = useFormat();
  const tz = browserTimeZone();

  const { task, comments, proposal } = detail;
  const canEdit = perms.tasks && !task.checkedOut;
  const resolvedProject = projectEntry?.project ?? null;
  const resolvedProjectId = resolvedProject?.id ?? projectRecurrence?.projectId ?? null;
  const hasProjects = projectsInstalled() && resolvedProjectId !== null;
  const hasNotes = notesInstalled();

  const statusSelectId = useId();
  const assigneeSelectId = useId();
  const dueInputId = useId();

  const activeOrgSlugRef = useRef(slug);
  activeOrgSlugRef.current = slug;

  // Render-time state sync with server revision (tracks any server revision change while allowing
  // rapid back-to-back inline edits to advance optimistically between refetches; no useEffect resets).
  const [prevPropRevision, setPrevPropRevision] = useState<number | undefined>(task.revision);
  const [localRevision, setLocalRevision] = useState<number | undefined>(task.revision);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(task.title);
  const [titleError, setTitleError] = useState(false);
  const [editingDesc, setEditingDesc] = useState(false);
  const [descDraft, setDescDraft] = useState(task.description ?? '');
  const [revealed, setRevealed] = useState<Record<RevealKey, boolean>>(EMPTY_REVEALED);
  const [recurrenceExpanded, setRecurrenceExpanded] = useState(false);
  const [pendingBlockedStatus, setPendingBlockedStatus] = useState<TaskStatus | null>(null);
  const [savedVisible, setSavedVisible] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);

  if (task.revision !== prevPropRevision) {
    setPrevPropRevision(task.revision);
    setLocalRevision(task.revision);
  }

  const cancelTitleBlurRef = useRef(false);
  const titleTriggerRef = useRef<HTMLButtonElement | null>(null);
  const descTriggerRef = useRef<HTMLButtonElement | null>(null);
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sectionRefs = useRef<Record<RevealKey, HTMLDivElement | null>>({
    checklist: null,
    subIssues: null,
    attachments: null,
    dependencies: null,
    notes: null,
  });

  useEffect(() => {
    return () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const markSaved = () => {
    setSavedVisible(true);
    if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
    savedTimerRef.current = setTimeout(() => setSavedVisible(false), 2200);
  };

  // Deduplicated queries (share exact keys with child sections so TanStack Query caches cleanly).
  const depsQuery = useQuery({
    ...orpc.projects.listDependencies.queryOptions({ input: { projectId: resolvedProjectId ?? '', taskId: task.id } }),
    enabled: hasProjects,
    retry: false,
  });
  const subIssuesQuery = useQuery({
    ...orpc.projects.task.listSubIssues.queryOptions({ input: { projectId: resolvedProjectId ?? '', taskId: task.id } }),
    enabled: hasProjects,
    retry: false,
  });
  const attachmentsQuery = useQuery({
    ...orpc.projects.task.attachmentsList.queryOptions({ input: { projectId: resolvedProjectId ?? '', taskId: task.id } }),
    enabled: hasProjects,
    retry: false,
  });
  const projectBoardQuery = useQuery({
    ...orpc.projects.board.queryOptions({ input: { projectId: resolvedProjectId ?? '', includeCancelled: true } }),
    enabled: hasProjects,
    retry: false,
  });
  const notesPanelQuery = useQuery({
    ...orpc.notes.panel.queryOptions({ input: { targetType: 'kernel.task', targetId: task.id } }),
    enabled: hasNotes,
    retry: false,
  });

  const depsSplit = useMemo(
    () => splitTaskDependencies(depsQuery.data?.edges ?? [], task.id),
    [depsQuery.data?.edges, task.id],
  );
  const openBlockerCount = depsSplit.openBlockerCount;
  const depCount = depsSplit.blockedBy.length + depsSplit.blocking.length;

  const { done: checklistDone, total: checklistTotal } = countTaskChecklistSteps(task.checklist ?? []);
  const subIssueCount = subIssuesQuery.data?.subIssueCount ?? 0;
  const hasParentSubIssue = (subIssuesQuery.data?.parent ?? null) !== null;
  const attachmentCount = attachmentsQuery.data?.attachments.length ?? 0;
  const notesCount =
    (notesPanelQuery.data?.pinned.length ?? 0) +
    (notesPanelQuery.data?.latest.length ?? 0) +
    (notesPanelQuery.data?.todos?.length ?? 0);

  const boardData = projectBoardQuery.data;
  const boardTask = boardData?.tasks.find((item) => item.id === task.id);
  const githubEnabled = boardData?.project.githubEnabled === true;
  const goalsEnabled = hasProjects && boardData?.goalsEnabled === true;
  const canManageProjectGoals =
    boardData?.project.canManage ?? (org?.role === 'owner' || org?.role === 'admin');
  const canEditTaskGoals =
    canEdit &&
    Boolean(resolvedProjectId) &&
    goalsEnabled &&
    boardData?.project.status !== 'archived' &&
    boardData?.project.canWrite !== false &&
    canManageProjectGoals;

  const [goalsPopoverOpen, setGoalsPopoverOpen] = useState(false);
  const [goalSearch, setGoalSearch] = useState('');
  const [pendingGoalOps, setPendingGoalOps] = useState<ReadonlySet<string>>(() => new Set());

  const boardQueryKey = useMemo(
    () =>
      orpc.projects.board.queryOptions({
        input: { projectId: resolvedProjectId ?? '', includeCancelled: true },
      }).queryKey,
    [resolvedProjectId],
  );
  const taskGoalAlignmentKey = useMemo(
    () =>
      orpc.projects.task.goalAlignment.queryOptions({
        input: { projectId: resolvedProjectId ?? '', taskId: task.id },
      }).queryKey,
    [resolvedProjectId, task.id],
  );
  const needsTaskGoalFallback = goalsEnabled && Boolean(resolvedProjectId) && boardData !== undefined && !boardTask;
  const taskGoalAlignmentQuery = useQuery({
    ...orpc.projects.task.goalAlignment.queryOptions({
      input: { projectId: resolvedProjectId ?? '', taskId: task.id },
    }),
    enabled: needsTaskGoalFallback,
    retry: false,
  });

  const goalsListQuery = useQuery({
    ...orpc.projects.goal.list.queryOptions({
      input: { includeArchived: false, includeHrOptions: false },
    }),
    enabled: canEditTaskGoals && goalsPopoverOpen,
    retry: false,
  });

  const directGoals: readonly ProjectGoalAlignmentBadge[] = useMemo(() => {
    if (!goalsEnabled) return [];
    if (boardTask) return boardTask.goals ?? [];
    return taskGoalAlignmentQuery.data?.directGoals ?? [];
  }, [goalsEnabled, boardTask, taskGoalAlignmentQuery.data?.directGoals]);

  const inheritedGoals = useMemo(() => {
    if (!goalsEnabled || !boardData) return [] as Array<{ badge: ProjectGoalAlignmentBadge; source: 'milestone' | 'project' }>;
    const directIds = new Set(directGoals.map((g) => g.id));
    const seen = new Set<string>();
    const out: Array<{ badge: ProjectGoalAlignmentBadge; source: 'milestone' | 'project' }> = [];
    const milestoneGoals = boardTask
      ? (boardTask.milestoneId ? (boardData.milestones?.find((m) => m.id === boardTask.milestoneId)?.goals ?? []) : [])
      : (taskGoalAlignmentQuery.data?.milestoneGoals ?? []);
    const projectGoals = boardTask
      ? (boardData.project.goals ?? [])
      : (taskGoalAlignmentQuery.data?.projectGoals ?? boardData.project.goals ?? []);
    for (const g of milestoneGoals) {
      if (!directIds.has(g.id) && !seen.has(g.id)) {
        seen.add(g.id);
        out.push({ badge: g, source: 'milestone' });
      }
    }
    for (const g of projectGoals) {
      if (!directIds.has(g.id) && !seen.has(g.id)) {
        seen.add(g.id);
        out.push({ badge: g, source: 'project' });
      }
    }
    return out;
  }, [
    goalsEnabled,
    boardData,
    boardTask,
    taskGoalAlignmentQuery.data?.milestoneGoals,
    taskGoalAlignmentQuery.data?.projectGoals,
    directGoals,
  ]);

  interface OptimisticGoalContext {
    originOrg: string;
    originEpoch: number;
    boardKey: readonly unknown[];
    observedBoardEntry: unknown;
    alignmentKey: readonly unknown[];
    observedAlignmentEntry: unknown;
    goalId: string;
    optimisticLinkId?: string | undefined;
    removedBadge?: ProjectGoalAlignmentBadge | undefined;
  }

  const updateDirectGoalCaches = (
    bKey: readonly unknown[],
    aKey: readonly unknown[],
    transform: (goals: readonly ProjectGoalAlignmentBadge[]) => ProjectGoalAlignmentBadge[],
    guards?: { observedBoardEntry?: unknown; observedAlignmentEntry?: unknown },
  ) => {
    const canTouchBoard = guards?.observedBoardEntry === undefined || isSameQueryCacheEntry(queryClient, bKey, guards.observedBoardEntry);
    if (canTouchBoard) {
      queryClient.setQueryData<ProjectBoard>(bKey, (old) => {
        if (!old) return old;
        return {
          ...old,
          tasks: old.tasks.map((t) => (t.id === task.id ? { ...t, goals: transform(t.goals ?? []) } : t)),
        };
      });
    }
    const canTouchAlign =
      guards?.observedAlignmentEntry === undefined
        ? Boolean(findQueryCacheEntry(queryClient, aKey))
        : Boolean(guards.observedAlignmentEntry) && isSameQueryCacheEntry(queryClient, aKey, guards.observedAlignmentEntry);
    if (canTouchAlign) {
      queryClient.setQueryData<ProjectTaskGoalAlignmentResult>(aKey, (old) =>
        old ? { ...old, directGoals: transform(old.directGoals) } : old,
      );
    }
  };

  const pendingLinkBadgesRef = useRef<Map<string, ProjectGoalAlignmentBadge>>(new Map());
  const pendingUnlinkBadgesRef = useRef<Map<string, ProjectGoalAlignmentBadge>>(new Map());

  const orderedGoalPickerItems = useMemo(() => {
    const rawGoals = goalsListQuery.data?.goals ?? [];
    const query = goalSearch.trim().toLowerCase();
    const matches = (g: ProjectGoalView) =>
      !query ||
      g.title.toLowerCase().includes(query) ||
      (g.quarter?.toLowerCase().includes(query) ?? false);
    const byId = new Map(rawGoals.map((g) => [g.id, g]));
    const childrenByParent = new Map<string, ProjectGoalView[]>();
    const roots: ProjectGoalView[] = [];
    for (const g of rawGoals) {
      if (g.parentGoalId && byId.has(g.parentGoalId)) {
        const list = childrenByParent.get(g.parentGoalId) ?? [];
        list.push(g);
        childrenByParent.set(g.parentGoalId, list);
      } else {
        roots.push(g);
      }
    }
    const items: Array<{ goal: ProjectGoalView; isChildKr: boolean }> = [];
    for (const root of roots) {
      const children = childrenByParent.get(root.id) ?? [];
      const matchingChildren = children.filter(matches);
      const rootMatches = matches(root);
      if (rootMatches || matchingChildren.length > 0) {
        items.push({ goal: root, isChildKr: false });
        for (const child of rootMatches ? children : matchingChildren) {
          items.push({ goal: child, isChildKr: true });
        }
      }
    }
    return items;
  }, [goalsListQuery.data?.goals, goalSearch]);

  const markGoalPending = (goalId: string, pending: boolean) => {
    setPendingGoalOps((prev) => {
      const next = new Set(prev);
      if (pending) next.add(goalId);
      else next.delete(goalId);
      return next;
    });
  };

  const linkGoalMutation = useMutation(
    orpc.projects.goal.link.mutationOptions({
      onMutate: (variables): OptimisticGoalContext | undefined => {
        const originOrg = slug;
        if (!isSameOrgContext(originOrg, activeOrgSlugRef)) return undefined;
        const originEpoch = getCacheEpoch(queryClient);
        const badge = pendingLinkBadgesRef.current.get(variables.idempotencyKey);
        pendingLinkBadgesRef.current.delete(variables.idempotencyKey);
        if (!badge) return undefined;

        void queryClient.cancelQueries({ queryKey: boardQueryKey });
        void queryClient.cancelQueries({ queryKey: taskGoalAlignmentKey });
        updateDirectGoalCaches(boardQueryKey, taskGoalAlignmentKey, (existing) =>
          existing.some((g) => g.id === badge.id) ? [...existing] : [...existing, badge],
        );
        const observedBoardEntry = findQueryCacheEntry(queryClient, boardQueryKey);
        const observedAlignmentEntry = findQueryCacheEntry(queryClient, taskGoalAlignmentKey);
        return {
          originOrg,
          originEpoch,
          boardKey: boardQueryKey,
          observedBoardEntry,
          alignmentKey: taskGoalAlignmentKey,
          observedAlignmentEntry,
          goalId: variables.goalId,
          optimisticLinkId: badge.linkId,
        };
      },
      onSuccess: (result, _variables, context) => {
        if (!context) return;
        const observed = [
          ...(context.observedBoardEntry ? [{ key: context.boardKey, entry: context.observedBoardEntry }] : []),
          ...(context.observedAlignmentEntry ? [{ key: context.alignmentKey, entry: context.observedAlignmentEntry }] : []),
        ];
        if (
          !isSameOrgContext(context.originOrg, activeOrgSlugRef) ||
          getCacheEpoch(queryClient) !== context.originEpoch ||
          wasObservedCacheCleared(queryClient, observed)
        ) {
          return;
        }
        if (result?.linkId && context.optimisticLinkId) {
          updateDirectGoalCaches(
            context.boardKey,
            context.alignmentKey,
            (existing) =>
              existing.map((g) => (g.linkId === context.optimisticLinkId ? { ...g, linkId: result.linkId } : g)),
            {
              observedBoardEntry: context.observedBoardEntry ?? null,
              observedAlignmentEntry: context.observedAlignmentEntry ?? null,
            },
          );
        }
        void queryClient.invalidateQueries({ queryKey: orpc.projects.board.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.task.goalAlignment.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.goal.list.key() });
      },
      onError: (err, _variables, context) => {
        if (!context) return;
        const observed = [
          ...(context.observedBoardEntry ? [{ key: context.boardKey, entry: context.observedBoardEntry }] : []),
          ...(context.observedAlignmentEntry ? [{ key: context.alignmentKey, entry: context.observedAlignmentEntry }] : []),
        ];
        if (
          !isSameOrgContext(context.originOrg, activeOrgSlugRef) ||
          getCacheEpoch(queryClient) !== context.originEpoch ||
          wasObservedCacheCleared(queryClient, observed)
        ) {
          return;
        }
        updateDirectGoalCaches(
          context.boardKey,
          context.alignmentKey,
          (existing) => existing.filter((g) => g.linkId !== context.optimisticLinkId),
          {
            observedBoardEntry: context.observedBoardEntry ?? null,
            observedAlignmentEntry: context.observedAlignmentEntry ?? null,
          },
        );
        toast(errorMessage(err), 'error');
      },
      onSettled: (_data, _err, variables) => {
        markGoalPending(variables.goalId, false);
      },
    }),
  );

  const unlinkGoalMutation = useMutation(
    orpc.projects.goal.unlink.mutationOptions({
      onMutate: (variables): OptimisticGoalContext | undefined => {
        const originOrg = slug;
        if (!isSameOrgContext(originOrg, activeOrgSlugRef)) return undefined;
        const originEpoch = getCacheEpoch(queryClient);
        const removedBadge = pendingUnlinkBadgesRef.current.get(variables.idempotencyKey);
        pendingUnlinkBadgesRef.current.delete(variables.idempotencyKey);
        if (!removedBadge) return undefined;

        void queryClient.cancelQueries({ queryKey: boardQueryKey });
        void queryClient.cancelQueries({ queryKey: taskGoalAlignmentKey });
        updateDirectGoalCaches(boardQueryKey, taskGoalAlignmentKey, (existing) =>
          existing.filter((g) => g.id !== removedBadge.id),
        );
        const observedBoardEntry = findQueryCacheEntry(queryClient, boardQueryKey);
        const observedAlignmentEntry = findQueryCacheEntry(queryClient, taskGoalAlignmentKey);
        return {
          originOrg,
          originEpoch,
          boardKey: boardQueryKey,
          observedBoardEntry,
          alignmentKey: taskGoalAlignmentKey,
          observedAlignmentEntry,
          goalId: removedBadge.id,
          removedBadge,
        };
      },
      onSuccess: (_result, _variables, context) => {
        if (!context) return;
        const observed = [
          ...(context.observedBoardEntry ? [{ key: context.boardKey, entry: context.observedBoardEntry }] : []),
          ...(context.observedAlignmentEntry ? [{ key: context.alignmentKey, entry: context.observedAlignmentEntry }] : []),
        ];
        if (
          !isSameOrgContext(context.originOrg, activeOrgSlugRef) ||
          getCacheEpoch(queryClient) !== context.originEpoch ||
          wasObservedCacheCleared(queryClient, observed)
        ) {
          return;
        }
        void queryClient.invalidateQueries({ queryKey: orpc.projects.board.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.task.goalAlignment.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.goal.list.key() });
      },
      onError: (err, _variables, context) => {
        if (!context || !context.removedBadge) return;
        const observed = [
          ...(context.observedBoardEntry ? [{ key: context.boardKey, entry: context.observedBoardEntry }] : []),
          ...(context.observedAlignmentEntry ? [{ key: context.alignmentKey, entry: context.observedAlignmentEntry }] : []),
        ];
        if (
          !isSameOrgContext(context.originOrg, activeOrgSlugRef) ||
          getCacheEpoch(queryClient) !== context.originEpoch ||
          wasObservedCacheCleared(queryClient, observed)
        ) {
          return;
        }
        const restored = context.removedBadge;
        updateDirectGoalCaches(
          context.boardKey,
          context.alignmentKey,
          (existing) => (existing.some((g) => g.id === restored.id) ? [...existing] : [...existing, restored]),
          {
            observedBoardEntry: context.observedBoardEntry ?? null,
            observedAlignmentEntry: context.observedAlignmentEntry ?? null,
          },
        );
        toast(errorMessage(err), 'error');
      },
      onSettled: (_data, _err, _variables, context) => {
        if (context) {
          markGoalPending(context.goalId, false);
        }
      },
    }),
  );

  const triggerUnlinkDirectGoal = (badge: ProjectGoalAlignmentBadge) => {
    if (!canEditTaskGoals || !resolvedProjectId || pendingGoalOps.has(badge.id)) return;
    getCacheEpoch(queryClient);
    const idempotencyKey = crypto.randomUUID();
    pendingUnlinkBadgesRef.current.set(idempotencyKey, badge);
    markGoalPending(badge.id, true);
    if (badge.linkId.startsWith('optimistic:')) {
      unlinkGoalMutation.mutate({
        goalId: badge.id,
        projectId: resolvedProjectId,
        milestoneId: null,
        taskId: task.id,
        idempotencyKey,
      });
    } else {
      unlinkGoalMutation.mutate({ linkId: badge.linkId, idempotencyKey });
    }
  };

  const triggerToggleGoalFromPicker = (goal: ProjectGoalView) => {
    if (!canEditTaskGoals || !resolvedProjectId || pendingGoalOps.has(goal.id)) return;
    const existingBadge = directGoals.find((g) => g.id === goal.id);
    if (existingBadge) {
      triggerUnlinkDirectGoal(existingBadge);
      return;
    }
    getCacheEpoch(queryClient);
    const idempotencyKey = crypto.randomUUID();
    const optimisticBadge: ProjectGoalAlignmentBadge = {
      id: goal.id,
      linkId: `optimistic:${goal.id}:${task.id}`,
      title: goal.title,
      quarter: goal.quarter,
      status: goal.status,
      progressMode: goal.progressMode,
      computedProgressPct: goal.computedProgressPct,
    };
    pendingLinkBadgesRef.current.set(idempotencyKey, optimisticBadge);
    markGoalPending(goal.id, true);
    linkGoalMutation.mutate({
      goalId: goal.id,
      projectId: resolvedProjectId,
      milestoneId: null,
      taskId: task.id,
      idempotencyKey,
    });
  };

  // Smart progressive disclosure: empty sections stay hidden until non-empty or clicked via the + strip.
  const showChecklist = checklistTotal > 0 || revealed.checklist;
  const showSubIssues = hasProjects && (subIssueCount > 0 || hasParentSubIssue || revealed.subIssues);
  const showAttachments = hasProjects && (attachmentCount > 0 || revealed.attachments);
  const showDependencies = hasProjects && (depCount > 0 || revealed.dependencies);
  const showNotes = hasNotes && (notesCount > 0 || revealed.notes);

  const updateTask = useMutation(
    orpc.tasks.update.mutationOptions({
      onMutate: async (variables) => {
        const listKey = orpc.tasks.list.key();
        const detailKey = orpc.tasks.get.queryKey({ input: { id: task.id } });
        await queryClient.cancelQueries({ queryKey: listKey });
        await queryClient.cancelQueries({ queryKey: detailKey });
        const previousDetail = queryClient.getQueryData(detailKey);
        const previousList = queryClient.getQueryData(listKey);
        const { expectedRevision: _expectedRevision, idempotencyKey: _idempotencyKey, id: _id, ...patch } = variables as any;
        runViewTransition(() => {
          queryClient.setQueryData(detailKey, (old: any) => old ? { ...old, ...patch } : old);
          queryClient.setQueriesData({ queryKey: listKey }, (old: any) => old ? old.map((t: any) => t.id === variables.id ? { ...t, ...patch } : t) : old);
        });
        return { previousDetail, previousList };
      },
      onSuccess: (result, variables) => {
        const nextRevision = result?.revision;
        if (variables.id === task.id && typeof nextRevision === 'number') {
          setLocalRevision((prev) => (prev === undefined || nextRevision > prev ? nextRevision : prev));
        }
        markSaved();
        refresh();
      },
      onError: (err, _vars, context) => {
        const listKey = orpc.tasks.list.key();
        const detailKey = orpc.tasks.get.queryKey({ input: { id: task.id } });
        if (context?.previousDetail !== undefined) queryClient.setQueryData(detailKey, context.previousDetail);
        if (context?.previousList !== undefined) queryClient.setQueriesData({ queryKey: listKey }, context.previousList);
        refresh();
        toast(errorMessage(err), 'error');
      },
    }),
  );
  const setStatus = useMutation(
    orpc.tasks.setStatus.mutationOptions({
      onMutate: async (variables) => {
        const listKey = orpc.tasks.list.key();
        const detailKey = orpc.tasks.get.queryKey({ input: { id: task.id } });
        await queryClient.cancelQueries({ queryKey: listKey });
        await queryClient.cancelQueries({ queryKey: detailKey });
        const previousDetail = queryClient.getQueryData(detailKey);
        const previousList = queryClient.getQueryData(listKey);
        runViewTransition(() => {
          queryClient.setQueryData(detailKey, (old: any) => old ? { ...old, status: variables.status } : old);
          queryClient.setQueriesData({ queryKey: listKey }, (old: any) => old ? old.map((t: any) => t.id === variables.id ? { ...t, status: variables.status } : t) : old);
        });
        return { previousDetail, previousList };
      },
      onSuccess: () => {
        markSaved();
        refresh();
      },
      onError: (err, _vars, context) => {
        const listKey = orpc.tasks.list.key();
        const detailKey = orpc.tasks.get.queryKey({ input: { id: task.id } });
        if (context?.previousDetail !== undefined) queryClient.setQueryData(detailKey, context.previousDetail);
        if (context?.previousList !== undefined) queryClient.setQueriesData({ queryKey: listKey }, context.previousList);
        refresh();
        toast(errorMessage(err), 'error');
      },
    }),
  );

  const runInlineUpdate = (
    patch: {
      title?: string;
      description?: string | null;
      assigneePositionId?: string | null;
      due?: string | null;
    },
    onDone?: () => void,
  ) => {
    updateTask.mutate(
      {
        id: task.id,
        ...patch,
        ...taskRevisionPrecondition(localRevision),
        idempotencyKey: crypto.randomUUID(),
      },
      {
        onSuccess: () => onDone?.(),
      },
    );
  };

  const openTitleEdit = () => {
    if (!canEdit) return;
    cancelTitleBlurRef.current = false;
    setTitleDraft(task.title);
    setTitleError(false);
    setEditingTitle(true);
  };

  const cancelTitleEdit = () => {
    cancelTitleBlurRef.current = true;
    setTitleDraft(task.title);
    setTitleError(false);
    setEditingTitle(false);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => titleTriggerRef.current?.focus());
    }
  };

  const commitTitle = (mode: 'enter' | 'blur') => {
    if (cancelTitleBlurRef.current) {
      cancelTitleBlurRef.current = false;
      return;
    }
    const trimmed = titleDraft.trim();
    if (!trimmed) {
      if (mode === 'enter') {
        setTitleError(true);
        return;
      }
      setTitleDraft(task.title);
      setTitleError(false);
      setEditingTitle(false);
      return;
    }
    if (mode === 'enter') {
      cancelTitleBlurRef.current = true;
    }
    setTitleError(false);
    setEditingTitle(false);
    if (trimmed !== task.title) {
      runInlineUpdate({ title: trimmed });
    }
    if (mode === 'enter' && typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => titleTriggerRef.current?.focus());
    }
  };

  const openDescEdit = () => {
    if (!canEdit) return;
    setDescDraft(task.description ?? '');
    setEditingDesc(true);
  };

  const cancelDescEdit = () => {
    setDescDraft(task.description ?? '');
    setEditingDesc(false);
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => descTriggerRef.current?.focus());
    }
  };

  const commitDesc = () => {
    const nextDesc = descDraft.trim() ? descDraft.trim() : null;
    const prevDesc = task.description?.trim() ? task.description.trim() : null;
    const finish = () => {
      setEditingDesc(false);
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => descTriggerRef.current?.focus());
      }
    };
    if (nextDesc === prevDesc) {
      finish();
      return;
    }
    runInlineUpdate({ description: nextDesc }, finish);
  };

  const currentDueDay = taskDueDay(task.due, tz);
  const handleDueChange = (nextDay: string) => {
    if (!canEdit || nextDay === currentDueDay) return;
    const nextDue = taskDueFromDay(nextDay, tz);
    if (nextDay !== '' && nextDue === null) return;
    runInlineUpdate({ due: nextDue });
  };

  const handleAssigneeChange = (nextValue: string) => {
    if (!canEdit) return;
    const nextAssignee = nextValue || null;
    if (nextAssignee === task.assigneePositionId) return;
    runInlineUpdate({ assigneePositionId: nextAssignee });
  };

  const handleStatusChange = (nextStatus: TaskStatus) => {
    if (!perms.tasks || nextStatus === task.status) return;
    if (shouldConfirmBlockedStatusMove(task.status, nextStatus, openBlockerCount)) {
      setPendingBlockedStatus(nextStatus);
      return;
    }
    setStatus.mutate({ id: task.id, status: nextStatus, idempotencyKey: crypto.randomUUID() });
  };

  const handleCopyLink = async () => {
    if (typeof window === 'undefined') return;
    const url = window.location.href;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
      }
    } catch {
      // Ignore clipboard permission errors in restricted contexts.
    }
    setCopiedLink(true);
    toast(t('detail.linkCopiedToast'), 'success');
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedLink(false), 2000);
  };

  const toggleSection = (key: RevealKey, hasItems: boolean) => {
    if (hasItems) {
      focusFirstControl(sectionRefs.current[key]);
      return;
    }
    const opening = !revealed[key];
    setRevealed((prev) => ({ ...prev, [key]: opening }));
    if (opening && typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => focusFirstControl(sectionRefs.current[key]));
    }
  };

  const postId = socialPostOf(task.sourceRef);
  const meetingItemId = meetingItemOf(task.sourceRef);
  const directMeetingId = meetingSourceOf(task.sourceRef);
  const conversationId = conversationOf(task.sourceRef);
  const messengerSource = messengerMessageOf(task.sourceRef);
  const hasProvenance = Boolean(
    proposal || fromTodo(task.sourceRef) || postId || meetingItemId || directMeetingId || conversationId || messengerSource,
  );

  const members = org?.members ?? EMPTY_MEMBERS;
  const taskAttachments = attachmentsQuery.data?.attachments ?? EMPTY_ATTACHMENTS;
  const resolvedProjectTaskId = attachmentsQuery.data?.projectTaskId ?? null;
  const mentionableMembers = useMemo<readonly OrgMemberItem[]>(() => {
    if (!hasProjects) return members;
    // Fail closed while board visibility is still loading so private-project non-members are never flashed.
    if (!boardData) return EMPTY_MEMBERS;
    if (boardData.project.visibility === 'private') {
      if (!Array.isArray(boardData.members)) return EMPTY_MEMBERS;
      const allowedIds = new Set(
        boardData.members
          .filter((m) => m.onProject || m.role === 'owner' || m.role === 'admin' || m.userId === boardData.project.ownerUserId)
          .map((m) => m.userId),
      );
      return members.filter((m) => allowedIds.has(m.userId));
    }
    return members;
  }, [hasProjects, boardData, members]);
  const taskChecklist = task.checklist ?? EMPTY_CHECKLIST;

  const assignablePositions = assignable(chart, task.assigneePositionId);
  const hasUnknownAssignee =
    task.assigneePositionId !== null && !assignablePositions.some((p) => p.id === task.assigneePositionId);

  const hiddenInTitle = taskTitleHidden({ title: titleDraft, tainted: task.tainted });
  const titleField = fieldControl(`task-detail-${task.id}-title`, {
    error: titleError,
    hint: hiddenInTitle !== null,
  });

  const hasRecurrenceConfig = Boolean(projectRecurrence?.recurrence || projectRecurrence?.recurrenceSourceTaskId);
  const showRecurrenceControl = projectRecurrence !== null && (hasRecurrenceConfig || recurrenceExpanded);

  const hasActionStrip =
    canEdit ||
    checklistTotal > 0 ||
    (hasProjects && (subIssueCount > 0 || hasParentSubIssue || attachmentCount > 0 || depCount > 0)) ||
    (hasNotes && notesCount > 0);

  return (
    <div
      className="mx-auto max-w-6xl overflow-clip rounded-xl border border-border bg-background"
      data-testid="task-detail-workspace"
    >
      {/* Top Clean Breadcrumb & Copy Link Bar (zero clumsy standalone Edit button) */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-card/60 px-4 py-2.5 sm:px-6"
        data-testid="task-detail-topbar"
      >
        <nav
          aria-label={t('detail.breadcrumbLabel')}
          className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground"
        >
          <Link
            to="/$slug/tasks"
            params={{ slug }}
            data-testid="task-detail-back-link"
            className="inline-flex min-h-8 items-center gap-1 rounded-md px-1.5 font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11"
          >
            <ProjectIcon name="back" className="size-3.5" />
            <span>{t('back')}</span>
          </Link>
          {resolvedProject && (
            <>
              <span aria-hidden="true">/</span>
              <Link
                to="/$slug/projects/$id"
                params={{ slug, id: resolvedProject.id }}
                data-testid="task-detail-breadcrumb-project"
                className="inline-flex min-h-8 max-w-52 items-center gap-1.5 rounded-md px-1.5 font-medium text-foreground transition-colors hover:bg-muted hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11"
              >
                <span className="size-2 shrink-0 rounded-sm bg-primary" aria-hidden="true" />
                <span className="truncate">{resolvedProject.name}</span>
              </Link>
            </>
          )}
          {boardTask?.taskKey && (
            <>
              <span aria-hidden="true">/</span>
              <span className="font-mono font-medium text-foreground" data-testid="task-detail-key">
                {boardTask.taskKey}
              </span>
            </>
          )}
          {savedVisible && (
            <span
              role="status"
              aria-live="polite"
              data-testid="task-detail-saved-badge"
              className="ml-1 inline-flex items-center gap-1 rounded-full border border-border bg-card px-2 py-0.5 text-xs font-medium text-foreground"
            >
              <ProjectIcon name="check" className="size-3 text-success" />
              <span>{t('detail.saved')}</span>
            </span>
          )}
        </nav>

        <div className="flex shrink-0 items-center gap-1.5">
          {messengerEnabled && (
            <Link
              to={messengerObjectThreadPath(slug, 'task', task.id) as never}
              data-testid="task-detail-discuss-messenger-link"
              className={cn(
                buttonVariants({ variant: 'outline', size: 'sm' }),
                'h-8 gap-1.5 px-2.5 text-xs max-md:min-h-11',
              )}
            >
              <NavIcon name="messenger" className="size-3.5 shrink-0" />
              <span>{t('detail.discussInMessenger')}</span>
            </Link>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void handleCopyLink()}
            data-testid="task-detail-copy-link"
            className="h-8 gap-1.5 px-2.5 text-xs max-md:min-h-11"
          >
            <ProjectIcon name={copiedLink ? 'check' : 'link'} className="size-3.5" />
            <span>{copiedLink ? t('detail.linkCopied') : t('detail.copyLink')}</span>
          </Button>
        </div>
      </div>

      {/* 2-Column Linear/Plane Workspace */}
      <div className="grid min-w-0 grid-cols-1 lg:grid-cols-12">
        {/* Left Main Column (~68%) */}
        <div className="min-w-0 space-y-5 px-4 py-5 sm:px-7 lg:col-span-8" data-testid="task-detail-main">
          {/* Inline-Editable Title */}
          <div className="min-w-0 space-y-1.5">
            {editingTitle && canEdit ? (
              <form
                data-testid="task-detail-title-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  commitTitle('enter');
                }}
              >
                <h1 className="sr-only">{taskTitleText(task)}</h1>
                <Input
                  {...titleField}
                  autoFocus
                  required
                  maxLength={300}
                  aria-label={t('newTitle')}
                  data-testid="task-detail-title-input"
                  value={titleDraft}
                  onChange={(e) => {
                    setTitleDraft(e.target.value);
                    if (titleError && e.target.value.trim()) setTitleError(false);
                  }}
                  onBlur={() => commitTitle('blur')}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                      if (isImeComposing(e)) return;
                      e.preventDefault();
                      commitTitle('enter');
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      cancelTitleEdit();
                    }
                  }}
                  className="h-auto py-1.5 text-xl font-semibold text-foreground max-md:min-h-11"
                />
                <FieldError id={titleField.id}>{titleError ? t('titleRequired') : null}</FieldError>
                {hiddenInTitle && (
                  <p
                    id={fieldHintId(titleField.id)}
                    className="text-xs text-warning"
                    data-testid="task-detail-title-hidden-warning"
                  >
                    {t('titleHidden', { marked: hiddenInTitle })}
                  </p>
                )}
              </form>
            ) : canEdit ? (
              <h1 className="min-w-0 text-xl font-semibold leading-snug text-foreground">
                <button
                  ref={titleTriggerRef}
                  type="button"
                  onClick={openTitleEdit}
                  data-testid="task-detail-title-trigger"
                  className="group -mx-2 flex w-[calc(100%+1rem)] cursor-text items-center justify-between gap-2 rounded-lg px-2 py-1 text-left transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11"
                >
                  <span className="min-w-0 break-words">{taskTitleText(task)}</span>
                  <span
                    aria-hidden="true"
                    className="shrink-0 text-xs font-normal text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
                  >
                    {t('detail.clickToEdit')}
                  </span>
                </button>
              </h1>
            ) : (
              <h1 className="break-words text-xl font-semibold leading-snug text-foreground" data-testid="task-detail-title">
                {taskTitleText(task)}
              </h1>
            )}
          </div>

          {/* Inline-Editable Borderless Description (Zero giant empty box!) */}
          <div className="min-w-0">
            {editingDesc && canEdit ? (
              <div
                className="space-y-2.5 rounded-lg border border-primary/50 bg-card p-3"
                data-testid="task-detail-description-editor"
              >
                <Textarea
                  autoFocus
                  rows={4}
                  maxLength={10000}
                  aria-label={t('description')}
                  placeholder={t('detail.descriptionPlaceholder')}
                  data-testid="task-detail-description-input"
                  value={descDraft}
                  onChange={(e) => setDescDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      cancelDescEdit();
                    } else if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      commitDesc();
                    }
                  }}
                  className="min-h-24 resize-y border-0 bg-transparent p-0 text-sm leading-relaxed shadow-none focus-visible:ring-0"
                />
                <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-2">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={updateTask.isPending}
                    onClick={cancelDescEdit}
                    data-testid="task-detail-description-cancel"
                    className="max-md:min-h-11"
                  >
                    {t('cancel')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    loading={updateTask.isPending}
                    onClick={commitDesc}
                    data-testid="task-detail-description-save"
                    className="max-md:min-h-11"
                  >
                    {t('save')}
                  </Button>
                </div>
              </div>
            ) : canEdit ? (
              <button
                ref={descTriggerRef}
                type="button"
                onClick={openDescEdit}
                data-testid="task-detail-description-trigger"
                className="-mx-2 block w-[calc(100%+1rem)] cursor-text rounded-lg px-2 py-2 text-left text-sm leading-relaxed transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11"
              >
                {task.description ? (
                  <span className="block whitespace-pre-wrap break-words text-foreground">{task.description}</span>
                ) : (
                  <span className="block text-muted-foreground">{t('detail.descriptionPlaceholder')}</span>
                )}
              </button>
            ) : task.description ? (
              <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">{task.description}</p>
            ) : null}
            {editingDesc ? null : <MailSourceLinks text={task.description} slug={slug} />}
          </div>

          {updateTask.error && <ErrorText>{errorMessage(updateTask.error)}</ErrorText>}

          {/* Compact Provenance Row (only when present) */}
          {hasProvenance && (
            <div
              className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-lg border border-border/70 bg-muted/25 px-3 py-2 text-sm"
              data-testid="task-detail-provenance"
            >
              {proposal && (
                <p className="text-sm text-muted-foreground">
                  {t('proposal', { title: proposal.title })}{' '}
                  <Link to="/$slug/inbox/$id" params={{ slug, id: proposal.id }} className="text-link underline">
                    {t('openProposal')}
                  </Link>
                </p>
              )}
              {fromTodo(task.sourceRef) && <p className="text-sm text-muted-foreground">{t('fromTodo')}</p>}
              {postId && (
                <p className="text-sm">
                  <Link to="/$slug/social/$id" params={{ slug, id: postId }} className="text-link underline">
                    {t('openPost')}
                  </Link>
                </p>
              )}
              {meetingItemId && <MeetingLink itemId={meetingItemId} slug={slug} />}
              {directMeetingId && <DirectMeetingLink meetingId={directMeetingId} slug={slug} />}
              {conversationId && <TaskConversationLink conversationId={conversationId} slug={slug} />}
              {messengerSource && (
                <p className="text-sm" data-testid="task-provenance-messenger">
                  {messengerEnabled ? (
                    <Link
                      to={messengerMessageThreadPath(slug, messengerSource.channelId, messengerSource.id) as never}
                      className="inline-flex max-md:min-h-11 items-center gap-1 text-link underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                      data-testid="task-provenance-messenger-link"
                    >
                      <NavIcon name="messenger" className="size-3.5 shrink-0" />
                      <span>{t('openMessengerThread')}</span>
                    </Link>
                  ) : (
                    <span className="text-muted-foreground">{t('fromMessenger')}</span>
                  )}
                </p>
              )}
            </div>
          )}

          {/* Smart Compact + Action Strip */}
          {hasActionStrip && (
            <div
              className="flex flex-wrap items-center gap-1.5 border-y border-border py-2.5"
              data-testid="task-detail-action-strip"
            >
              {(canEdit || checklistTotal > 0) && (
                <button
                  type="button"
                  aria-expanded={checklistTotal === 0 ? showChecklist : undefined}
                  data-testid="action-pill-checklist"
                  onClick={() => toggleSection('checklist', checklistTotal > 0)}
                  className={`inline-flex min-h-8 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11 ${
                    showChecklist
                      ? 'border-primary/40 bg-primary/5 text-foreground'
                      : 'border-border bg-card text-foreground hover:bg-muted'
                  }`}
                >
                  <ProjectIcon name="checklist" className="size-3.5 text-muted-foreground" />
                  <span>
                    {checklistTotal > 0
                      ? `${t('checklist')} (${checklistDone}/${checklistTotal})`
                      : `+ ${t('detail.addSteps')}`}
                  </span>
                </button>
              )}

              {hasProjects && (canEdit || subIssueCount > 0 || hasParentSubIssue) && (
                <button
                  type="button"
                  aria-expanded={subIssueCount === 0 && !hasParentSubIssue ? showSubIssues : undefined}
                  data-testid="action-pill-subissues"
                  onClick={() => toggleSection('subIssues', subIssueCount > 0 || hasParentSubIssue)}
                  className={`inline-flex min-h-8 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11 ${
                    showSubIssues
                      ? 'border-primary/40 bg-primary/5 text-foreground'
                      : 'border-border bg-card text-foreground hover:bg-muted'
                  }`}
                >
                  <ProjectIcon name="folderTree" className="size-3.5 text-muted-foreground" />
                  <span>
                    {subIssueCount > 0
                      ? `${t('detail.subIssuesLabel')} (${subIssueCount})`
                      : `+ ${t('detail.addSubIssues')}`}
                  </span>
                </button>
              )}

              {hasProjects && (canEdit || attachmentCount > 0) && (
                <button
                  type="button"
                  aria-expanded={attachmentCount === 0 ? showAttachments : undefined}
                  data-testid="action-pill-attachments"
                  onClick={() => toggleSection('attachments', attachmentCount > 0)}
                  className={`inline-flex min-h-8 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11 ${
                    showAttachments
                      ? 'border-primary/40 bg-primary/5 text-foreground'
                      : 'border-border bg-card text-foreground hover:bg-muted'
                  }`}
                >
                  <ProjectIcon name="paperclip" className="size-3.5 text-muted-foreground" />
                  <span>
                    {attachmentCount > 0
                      ? `${t('detail.attachmentsLabel')} (${attachmentCount})`
                      : `+ ${t('detail.addAttachments')}`}
                  </span>
                </button>
              )}

              {hasProjects && (canEdit || depCount > 0) && (
                <button
                  type="button"
                  aria-expanded={depCount === 0 ? showDependencies : undefined}
                  data-testid="action-pill-dependencies"
                  onClick={() => toggleSection('dependencies', depCount > 0)}
                  className={`inline-flex min-h-8 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11 ${
                    showDependencies
                      ? 'border-primary/40 bg-primary/5 text-foreground'
                      : 'border-border bg-card text-foreground hover:bg-muted'
                  }`}
                >
                  <ProjectIcon name="link" className="size-3.5 text-muted-foreground" />
                  <span>
                    {depCount > 0
                      ? `${t('detail.dependenciesLabel')} (${depCount})`
                      : `+ ${t('detail.addDependencies')}`}
                  </span>
                </button>
              )}

              {hasNotes && (canEdit || notesCount > 0) && (
                <button
                  type="button"
                  aria-expanded={notesCount === 0 ? showNotes : undefined}
                  data-testid="action-pill-notes"
                  onClick={() => toggleSection('notes', notesCount > 0)}
                  className={`inline-flex min-h-8 items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11 ${
                    showNotes
                      ? 'border-primary/40 bg-primary/5 text-foreground'
                      : 'border-border bg-card text-foreground hover:bg-muted'
                  }`}
                >
                  <ProjectIcon name="file" className="size-3.5 text-muted-foreground" />
                  <span>
                    {notesCount > 0 ? `${t('detail.notesLabel')} (${notesCount})` : `+ ${t('detail.addNotes')}`}
                  </span>
                </button>
              )}
            </div>
          )}

          {/* Establishes valid h1 -> h2 -> h3 heading hierarchy whenever optional h3 panels appear above Comments */}
          <h2 className="sr-only">{t('detail.detailsSection')}</h2>

          {/* Optional Sections: 100% hidden when empty unless revealed by clicking the + pill */}
          {showChecklist && (
            <div
              ref={(el) => {
                sectionRefs.current.checklist = el;
              }}
              className="rounded-lg border border-border bg-card/50 p-3.5"
            >
              <TaskChecklistSection
                key={task.id}
                taskId={task.id}
                checklist={taskChecklist}
                revision={localRevision}
                checkedOut={task.checkedOut}
                readOnly={!canEdit}
              />
            </div>
          )}

          {showSubIssues && resolvedProjectId && (
            <div
              ref={(el) => {
                sectionRefs.current.subIssues = el;
              }}
            >
              <ProjectSubIssuesSection
                slug={slug}
                projectId={resolvedProjectId}
                taskId={task.id}
                canWrite={canEdit}
                projectTasks={projectBoardQuery.data?.tasks}
                onChanged={refresh}
              />
            </div>
          )}

          {showAttachments && resolvedProjectId && (
            <div
              ref={(el) => {
                sectionRefs.current.attachments = el;
              }}
            >
              <ProjectTaskAttachmentsSection
                slug={slug}
                projectId={resolvedProjectId}
                taskId={task.id}
                canWrite={canEdit}
                onChanged={refresh}
              />
            </div>
          )}

          {showDependencies && resolvedProjectId && (
            <div
              ref={(el) => {
                sectionRefs.current.dependencies = el;
              }}
            >
              <ProjectDependencies
                projectId={resolvedProjectId}
                taskId={task.id}
                canWrite={canEdit}
                projectTasks={projectBoardQuery.data?.tasks}
                onChanged={refresh}
              />
            </div>
          )}

          {hasProjects && resolvedProjectId && (
            <>
              <ProjectTaskGithubLinks
                projectId={resolvedProjectId}
                taskId={task.id}
                taskTitle={taskTitleText(task)}
                issueType={boardTask?.issueType ?? 'task'}
                githubEnabled={githubEnabled}
                canWrite={canEdit}
                onChanged={refresh}
              />
              <ProjectTaskLinkedThreadsSection slug={slug} projectId={resolvedProjectId} taskId={task.id} />
            </>
          )}

          {showNotes && (
            <div
              ref={(el) => {
                sectionRefs.current.notes = el;
              }}
            >
              <RecordNotesPanel
                slug={slug}
                target={{ targetType: 'kernel.task', targetId: task.id }}
                headingId={`notes-task-${task.id}`}
                label={tn('panel.toggleOf', { name: taskTitleText(task) })}
                empty={tn('panel.emptyRecord')}
              />
            </div>
          )}

          {/* Comments Section (immediately visible without scrolling past empty cards) */}
          <section
            aria-labelledby={`task-comments-heading-${task.id}`}
            className="space-y-3 pt-1"
            data-testid="task-detail-comments"
          >
            <div className="flex items-center justify-between gap-2">
              <h2
                id={`task-comments-heading-${task.id}`}
                className="text-xs font-semibold uppercase tracking-wide text-muted-foreground"
              >
                {t('comments')}
                {comments.length > 0 ? ` (${comments.length})` : ''}
              </h2>
            </div>

            <TaskCommentsList
              comments={comments}
              members={members}
              attachments={taskAttachments}
              slug={slug}
            />

            {perms.tasks && (
              <TaskCommentComposer
                key={task.id}
                taskId={task.id}
                slug={slug}
                members={mentionableMembers}
                projectId={resolvedProjectId}
                projectTaskId={resolvedProjectTaskId}
                canAttach={
                  canEdit &&
                  hasProjects &&
                  boardData?.project.status !== 'archived' &&
                  Boolean(resolvedProjectId) &&
                  Boolean(resolvedProjectTaskId)
                }
                existingAttachmentCount={taskAttachments.length}
              />
            )}
          </section>
        </div>

        {/* Right Sticky Properties Rail (~32%) - uses <section> so page.getByRole('complementary') stays unique to app sidebar */}
        <section
          aria-labelledby={`task-props-heading-${task.id}`}
          data-testid="task-detail-properties"
          className="min-w-0 border-t border-border bg-muted/20 px-4 py-5 sm:px-5 lg:col-span-4 lg:border-t-0 lg:border-l"
        >
          <div className="space-y-4 lg:sticky lg:top-4">
            <h2
              id={`task-props-heading-${task.id}`}
              className="text-xs font-semibold uppercase tracking-wide text-muted-foreground"
            >
              {t('detail.properties')}
            </h2>

            {task.tainted && (
              <div
                data-testid="task-detail-tainted-alert"
                className="space-y-1 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-foreground"
              >
                <Badge variant="warning">{t('tainted')}</Badge>
                <p className="text-muted-foreground">{t('taintedHint')}</p>
              </div>
            )}

            {task.checkedOut && (
              <div
                data-testid="task-detail-checked-out-alert"
                className="flex items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs text-muted-foreground"
              >
                <ProjectIcon name="bot" className="size-3.5 shrink-0 text-primary" />
                <span>{t('checkedOut')}</span>
              </div>
            )}

            {/* Core Properties */}
            <div className="space-y-3 text-xs">
              {/* Single Canonical Status Selector (ZERO duplicate status badge!) */}
              <div className="grid grid-cols-12 items-center gap-2">
                <label htmlFor={statusSelectId} className="col-span-5 text-muted-foreground">
                  {t('setStatus')}
                </label>
                <div className="col-span-7 flex min-w-0 items-center gap-2">
                  <span
                    className={`size-2.5 shrink-0 rounded-full ${STATUS_DOT_CLASS[task.status]}`}
                    aria-hidden="true"
                  />
                  {perms.tasks ? (
                    <NativeSelect
                      id={statusSelectId}
                      data-testid="task-detail-status-select"
                      value={task.status}
                      disabled={setStatus.isPending}
                      onChange={(e) => handleStatusChange(e.target.value as TaskStatus)}
                      className="min-w-0 flex-1 [&_select]:h-8 [&_select]:text-xs max-md:[&_select]:min-h-11"
                    >
                      {TASK_STATUSES.map((s) => (
                        <NativeSelectOption key={s} value={s}>
                          {t(`status.${s}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  ) : (
                    <span className="truncate font-medium text-foreground" data-testid="task-detail-status-readonly">
                      {t(`status.${task.status}`)}
                    </span>
                  )}
                </div>
              </div>
              {setStatus.error && <ErrorText>{errorMessage(setStatus.error)}</ErrorText>}

              {/* Inline Assignee Position Selector */}
              <div className="grid grid-cols-12 items-center gap-2">
                <label htmlFor={assigneeSelectId} className="col-span-5 text-muted-foreground">
                  {t('detail.assignee')}
                </label>
                <div className="col-span-7 min-w-0">
                  {canEdit ? (
                    <NativeSelect
                      id={assigneeSelectId}
                      data-testid="task-detail-assignee-select"
                      value={task.assigneePositionId ?? ''}
                      disabled={updateTask.isPending}
                      onChange={(e) => handleAssigneeChange(e.target.value)}
                      className="w-full [&_select]:h-8 [&_select]:text-xs max-md:[&_select]:min-h-11"
                    >
                      <NativeSelectOption value="">{rootAssignee}</NativeSelectOption>
                      {hasUnknownAssignee && task.assigneePositionId && (
                        <NativeSelectOption value={task.assigneePositionId}>{t('unknownPosition')}</NativeSelectOption>
                      )}
                      {assignablePositions.map((p) => (
                        <NativeSelectOption key={p.id} value={p.id}>
                          {p.title}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  ) : (
                    <span className="block truncate font-medium text-foreground" data-testid="task-detail-assignee-readonly">
                      {positionTitle(chart, task.assigneePositionId, rootAssignee, t('unknownPosition'))}
                    </span>
                  )}
                </div>
              </div>

              {/* Inline Due Date Picker */}
              <div className="grid grid-cols-12 items-center gap-2">
                <label htmlFor={dueInputId} className="col-span-5 text-muted-foreground">
                  {t('dueLabel')}
                </label>
                <div className="col-span-7 min-w-0">
                  {canEdit ? (
                    <DateInput
                      key={task.id}
                      id={dueInputId}
                      data-testid="task-detail-due-input"
                      value={currentDueDay}
                      aria-label={t('dueLabel')}
                      inputClassName="h-8 text-xs max-md:min-h-11"
                      onChange={handleDueChange}
                    />
                  ) : (
                    <span className="block tabular-nums text-foreground" data-testid="task-detail-due-readonly">
                      {task.due ? f.date(task.due) : t('detail.none')}
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* Project Context (only when linked to a project or has recurrence) */}
            {(resolvedProject || projectRecurrence || hasProjects) && (
              <div className="space-y-3 border-t border-border pt-4 text-xs">
                {resolvedProject && (
                  <div className="grid grid-cols-12 items-center gap-2">
                    <span className="col-span-5 text-muted-foreground">{t('detail.project')}</span>
                    <div className="col-span-7 min-w-0">
                      <Link
                        to="/$slug/projects/$id"
                        params={{ slug, id: resolvedProject.id }}
                        data-testid="task-detail-rail-project"
                        className="inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1 font-medium text-foreground transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11"
                      >
                        <span className="size-2 shrink-0 rounded-sm bg-primary" aria-hidden="true" />
                        <span className="truncate">{resolvedProject.name}</span>
                      </Link>
                    </div>
                  </div>
                )}

                {/* Recurrence row & control */}
                {projectRecurrence && (
                  <div className="space-y-2" data-testid="task-detail-recurrence-row">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-muted-foreground">{t('detail.recurrence')}</span>
                      <div className="flex items-center gap-1.5">
                        {projectRecurrence.recurrence ? (
                          <Badge variant="outline" className="gap-1" data-testid="task-recurrence-badge">
                            <ProjectIcon name="repeat" className="size-3" />
                            <span>{formatRecurrenceBadgeLabel(projectRecurrence.recurrence, tp)}</span>
                          </Badge>
                        ) : (
                          <>
                            <span className="text-muted-foreground">{t('detail.recurrenceNone')}</span>
                            {canEdit && !projectRecurrence.recurrenceSourceTaskId && (
                              <button
                                type="button"
                                onClick={() => setRecurrenceExpanded((prev) => !prev)}
                                data-testid="rail-recurrence-toggle"
                                className="inline-flex min-h-8 items-center rounded-md px-2 text-xs font-medium text-link hover:bg-muted hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11"
                              >
                                {recurrenceExpanded ? t('detail.hide') : t('detail.recurrenceConfigure')}
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                    {showRecurrenceControl && (
                      <TaskRecurrenceControl
                        projectId={projectRecurrence.projectId}
                        taskId={task.id}
                        canEdit={canEdit}
                        view={projectRecurrence}
                        onUpdated={refresh}
                      />
                    )}
                  </div>
                )}

                {/* OKR Goal Alignment & Direct Linker (hidden when OKRs disabled) */}
                {goalsEnabled && (
                  <section
                    aria-label={t('detail.goalsLabel')}
                    className="space-y-2 border-t border-border pt-3"
                    data-testid="task-detail-goals-section"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-muted-foreground">{t('detail.goalsLabel')}</span>
                      {canEditTaskGoals && (
                        <Popover
                          open={goalsPopoverOpen}
                          onOpenChange={(nextOpen) => {
                            setGoalsPopoverOpen(nextOpen);
                            if (!nextOpen) setGoalSearch('');
                          }}
                        >
                          <PopoverTrigger
                            data-testid="task-detail-goals-manage-btn"
                            render={
                              <Button
                                type="button"
                                variant="outline"
                                size="sm"
                                className="min-h-8 gap-1 px-2 text-xs max-md:min-h-11"
                              />
                            }
                          >
                            <ProjectIcon name="target" className="size-3.5 text-primary" />
                            <span>{t('detail.goalsManage')}</span>
                          </PopoverTrigger>
                          <PopoverContent align="end" className="w-80 space-y-2.5 p-3" data-testid="task-detail-goals-popover">
                            <PopoverTitle className="text-xs font-semibold">{t('detail.goalsPopoverTitle')}</PopoverTitle>
                            <Input
                              type="search"
                              value={goalSearch}
                              onChange={(e) => setGoalSearch(e.target.value)}
                              placeholder={t('detail.goalsSearchPlaceholder')}
                              aria-label={t('detail.goalsSearchPlaceholder')}
                              className="h-8 text-xs max-md:min-h-11"
                              data-testid="task-detail-goals-search"
                            />
                            {goalsListQuery.isLoading ? (
                              <p className="py-2 text-xs text-muted-foreground">...</p>
                            ) : orderedGoalPickerItems.length === 0 ? (
                              <p className="py-1 text-xs text-muted-foreground" data-testid="task-detail-goals-popover-empty">
                                {t('detail.goalsPopoverEmpty')}
                              </p>
                            ) : (
                              <div className="max-h-60 space-y-1 overflow-y-auto" role="group" aria-label={t('detail.goalsPopoverTitle')}>
                                {orderedGoalPickerItems.map(({ goal, isChildKr }) => {
                                  const isLinked = directGoals.some((g) => g.id === goal.id);
                                  const pctVal = Math.max(0, Math.min(100, Math.round(Number(goal.computedProgressPct) || 0)));
                                  return (
                                    <Button
                                      key={goal.id}
                                      type="button"
                                      variant={isLinked ? 'secondary' : 'ghost'}
                                      size="sm"
                                      role="checkbox"
                                      aria-checked={isLinked}
                                      disabled={pendingGoalOps.has(goal.id)}
                                      onClick={() => triggerToggleGoalFromPicker(goal)}
                                      className={`h-auto min-h-9 w-full justify-between gap-2 py-1.5 text-left text-xs max-md:min-h-11 ${isChildKr ? 'pr-2 pl-5' : 'px-2'}`}
                                      data-testid={`task-detail-goal-option-${goal.id}`}
                                    >
                                      <span className="flex min-w-0 flex-1 items-center gap-1.5">
                                        <ProjectIcon
                                          name={isLinked ? 'check' : 'target'}
                                          className={`size-3.5 shrink-0 ${isLinked ? 'text-primary' : 'text-muted-foreground'}`}
                                        />
                                        <span className="truncate font-medium text-foreground">{goal.title}</span>
                                      </span>
                                      <span className="shrink-0 tabular-nums text-muted-foreground">
                                        {goal.quarter ? `${goal.quarter} · ` : ''}
                                        {pctVal}%
                                      </span>
                                    </Button>
                                  );
                                })}
                              </div>
                            )}
                          </PopoverContent>
                        </Popover>
                      )}
                    </div>

                    {directGoals.length === 0 && inheritedGoals.length === 0 ? (
                      <p className="text-muted-foreground" data-testid="task-detail-goals-empty">
                        {t('detail.goalsNone')}
                      </p>
                    ) : (
                      <ul className="space-y-2" data-testid="task-detail-goals-list">
                        {[
                          ...directGoals.map((badge) => ({ badge, origin: 'direct' as const })),
                          ...inheritedGoals.map(({ badge, source }) => ({ badge, origin: source })),
                        ].map(({ badge: goal, origin }) => {
                          const isDirect = origin === 'direct';
                          const pctVal = Math.max(0, Math.min(100, Math.round(Number(goal.computedProgressPct) || 0)));
                          return (
                            <li
                              key={`${origin}-${goal.id}`}
                              className={`space-y-1.5 rounded-md border p-2 ${isDirect ? 'border-border bg-card' : 'border-border/80 bg-card/60'}`}
                              data-testid={`task-detail-goal-card-${goal.id}`}
                            >
                              <div className="flex items-start justify-between gap-1.5">
                                <a
                                  href={`/${encodeURIComponent(slug)}/projects?tab=goals`}
                                  className="inline-flex min-h-8 min-w-0 flex-1 items-center gap-1.5 rounded-sm font-medium text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11"
                                  data-testid={`task-detail-goal-link-${goal.id}`}
                                >
                                  <ProjectIcon name="target" className="size-3.5 shrink-0 text-primary" />
                                  <span className="truncate">{goal.title}</span>
                                </a>
                                {isDirect && canEditTaskGoals && (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    disabled={pendingGoalOps.has(goal.id)}
                                    onClick={() => triggerUnlinkDirectGoal(goal)}
                                    aria-label={tp('goals.unlinkBtn', { name: goal.title })}
                                    className="min-h-8 min-w-8 shrink-0 p-0 text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-11"
                                    data-testid={`task-detail-goal-unlink-${goal.id}`}
                                  >
                                    <ProjectIcon name="remove" className="size-3.5" />
                                  </Button>
                                )}
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5">
                                {isDirect ? (
                                  <Badge variant="brand" data-testid={`task-detail-goal-badge-direct-${goal.id}`}>
                                    {t('detail.goalsDirectBadge')}
                                  </Badge>
                                ) : (
                                  <>
                                    <Badge variant="outline" data-testid={`task-detail-goal-badge-inherited-${goal.id}`}>
                                      {t('detail.goalsInheritedBadge')}
                                    </Badge>
                                    <span className="text-muted-foreground">
                                      {origin === 'milestone'
                                        ? t('detail.goalsInheritedFromMilestone')
                                        : t('detail.goalsInheritedFromProject')}
                                    </span>
                                  </>
                                )}
                                {goal.quarter && <Badge variant="secondary">{goal.quarter}</Badge>}
                                <span className="ml-auto tabular-nums font-medium text-foreground">{pctVal}%</span>
                              </div>
                              <div
                                role="progressbar"
                                aria-valuenow={pctVal}
                                aria-valuemin={0}
                                aria-valuemax={100}
                                aria-label={t('detail.goalsProgressLabel', { pct: String(pctVal) })}
                                className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                                data-testid={`task-detail-goal-progress-${goal.id}`}
                              >
                                <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pctVal}%` }} />
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </section>
                )}

                {/* Compact Dependencies summary row + toggle (zero 200px empty card!) */}
                {hasProjects && (
                  <div className="space-y-1.5" data-testid="task-detail-dependencies-rail">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-muted-foreground">{t('detail.dependenciesLabel')}</span>
                      <div className="flex items-center gap-2">
                        {depCount === 0 ? (
                          <span className="text-muted-foreground">{t('detail.none')}</span>
                        ) : (
                          <span className="font-medium tabular-nums text-foreground">
                            {[
                              depsSplit.blockedBy.length > 0
                                ? t('detail.blockedByCount', { count: String(depsSplit.blockedBy.length) })
                                : null,
                              depsSplit.blocking.length > 0
                                ? t('detail.blockingCount', { count: String(depsSplit.blocking.length) })
                                : null,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                        )}
                        {canEdit && depCount === 0 && (
                          <button
                            type="button"
                            aria-expanded={showDependencies}
                            onClick={() => toggleSection('dependencies', false)}
                            data-testid="rail-dependencies-toggle"
                            className="inline-flex min-h-8 items-center rounded-md px-1.5 text-xs font-medium text-link hover:bg-muted hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11"
                          >
                            {showDependencies ? t('detail.hide') : t('detail.linkDependency')}
                          </button>
                        )}
                      </div>
                    </div>
                    {openBlockerCount > 0 && (
                      <Badge variant="warning" className="text-xs">
                        {t('detail.openBlockersCount', { count: String(openBlockerCount) })}
                      </Badge>
                    )}
                  </div>
                )}

                {/* Compact Time Tracking in Rail */}
                {hasProjects && resolvedProjectId && (
                  <TaskTimeTrackingPanel
                    projectId={resolvedProjectId}
                    taskId={task.id}
                    taskTitle={taskTitleText(task)}
                    canWrite={canEdit}
                  />
                )}

                {/* Custom Fields (only renders when the project has custom fields defined) */}
                {hasProjects && resolvedProjectId && (
                  <ProjectTaskCustomFieldsSection
                    slug={slug}
                    projectId={resolvedProjectId}
                    taskId={task.id}
                    canWrite={canEdit}
                  />
                )}
              </div>
            )}

            {/* Subtle Created Timestamp Footer */}
            <div
              className="border-t border-border pt-3 text-xs tabular-nums text-muted-foreground"
              data-testid="task-detail-created-at"
            >
              {t('colCreated')}: {f.dateTime(task.createdAt)}
            </div>
          </div>
        </section>
      </div>

      {/* Blocked Dependency Status Confirmation Dialog */}
      {pendingBlockedStatus && (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setPendingBlockedStatus(null);
          }}
          title={tp('dependencies.moveBlockedTitle')}
          description={tp('dependencies.moveBlockedDesc', {
            title: taskTitleText(task),
            count: openBlockerCount,
          })}
          confirm={tp('dependencies.moveBlockedConfirm')}
          onConfirm={() => {
            setStatus.mutate({ id: task.id, status: pendingBlockedStatus, idempotencyKey: crypto.randomUUID() });
            setPendingBlockedStatus(null);
          }}
        />
      )}
    </div>
  );
}

// The meeting a task came from (#2580). Only a reader of the meeting is told where it is; anyone else, and the days after the meeting's text is erased, read
// "the record cannot be opened": the same answer for an unknown item, so the task reveals nothing of the meeting.
function MeetingLink({ itemId, slug }: { itemId: string; slug: string }) {
  const t = useTranslations('tasks');
  const source = useQuery({ ...orpc.meetings.actionItems.source.queryOptions({ input: { itemId } }), retry: false });
  if (source.isPending) return null;
  if (source.error) return <p className="text-sm text-muted-foreground">{t('meetingClosed')}</p>;
  return (
    <p className="text-sm">
      <Link to="/$slug/meetings/$id" params={{ slug, id: source.data.meetingId }} className="text-link underline">
        {t('openMeeting')}
      </Link>
    </p>
  );
}

/** Provenance link for tasks proposed directly from a meeting (#2608): opens /meetings/$id only when readable; neutral fallback otherwise. */
export function DirectMeetingLink({ meetingId, slug }: { meetingId: string; slug: string }) {
  const t = useTranslations('tasks');
  const installed = meetingsInstalled();
  const detail = useQuery({ ...orpc.meetings.get.queryOptions({ input: { meetingId } }), enabled: installed, retry: false });
  if (!installed) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="task-provenance-closed">
        {t('meetingClosed')}
      </p>
    );
  }
  if (detail.isPending) return null;
  if (detail.error) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="task-provenance-closed">
        {t('meetingClosed')}
      </p>
    );
  }
  const title = detail.data.title.trim();
  return (
    <p className="text-sm" data-testid="task-provenance-meeting">
      <Link to="/$slug/meetings/$id" params={{ slug, id: meetingId }} className="text-link underline">
        {title ? t('openMeetingNamed', { title }) : t('openMeeting')}
      </Link>
    </p>
  );
}
