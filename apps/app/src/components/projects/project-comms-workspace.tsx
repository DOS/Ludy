// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15G Slice 2 (#7718, Refs #7715; docs/plan/projects-comms-wave15g.md):
// Async Project Comms UI: 3-pane workspace (Channels, Threads, Messages), Cross-Project Comms Inbox,
// 1-click message-to-task conversion, and task detail linked threads section.
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROJECT_COMMS_ATTACHMENTS_MAX,
  PROJECT_COMMS_CHANNEL_DESCRIPTION_MAX,
  PROJECT_COMMS_CHANNEL_NAME_MAX,
  PROJECT_COMMS_DEFAULT_CHANNEL_NAME,
  PROJECT_COMMS_DEFAULT_CHANNEL_SLUG,
  PROJECT_COMMS_MESSAGE_BODY_MAX,
  PROJECT_COMMS_SCHEDULE_MAX_DAYS,
  PROJECT_COMMS_SEARCH_QUERY_MAX,
  PROJECT_COMMS_THREAD_TITLE_MAX,
  type ProjectCommsAttachmentItem,
  type ProjectCommsBookmarkItem,
  type ProjectCommsChannelItem,
  type ProjectCommsDecisionNoteDraftResult,
  type ProjectCommsDigestSuggestedTask,
  type ProjectCommsInboxFilter,
  type ProjectCommsMessageItem,
  type ProjectCommsOriginMessageItem,
  type ProjectCommsScheduledItem,
  type ProjectCommsSearchHit,
  type ProjectCommsThreadDigestResult,
  type ProjectCommsThreadItem,
  type ProjectMemberView,
  type ProjectTaskCard,
} from '@ludy/kernel-contract';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@ludy/ui/components/dropdown-menu';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat, useLocaleSetting } from '../../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCurrentOrg } from '../../lib/http-fetch.ts';
import {
  fetchProjectCommsAttachmentBlob,
  triggerBlobDownload,
  uploadProjectCommsAttachment,
} from '../../lib/attachments.ts';
import { useMediaQuery } from '../../lib/media.ts';
import { formatRelativeNotificationTime } from '../../lib/notifications.ts';
import { notifyProjectViewSelect } from '../../lib/project-nav-prefs.ts';
import { toast } from '../../lib/toast.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch, type OptimisticTxHandle } from '../../lib/cache-epoch.ts';
import { readLiveOrgSlug } from '../../lib/notes-cache-guard.ts';
import {
  applyOptimisticCommsCreateMessage,
  applyOptimisticCommsMarkRead,
  applyOptimisticCommsReactMessage,
  applyOptimisticCommsUpdateMessage,
  enqueueCommsTx,
  hasCommsUserReaction,
  isOptimisticCommsMessageId,
  makeOptimisticCommsMessageId,
  reconcileOptimisticCommsMessage,
  rollbackCommsTx,
  settleCommsTx,
  updateCommsTx,
} from '../../lib/comms-optimistic.ts';
import { useFormPanelRequestClose } from '../form-panel-context.ts';
import { notesInstalled } from '../notes-panel.tsx';
import { memberLabel, refreshProjectQueries } from '../project-task-dialog.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { Empty, ErrorText, ListSkeleton, LoadError } from '../ui.tsx';
import { ProjectCommsBlockerSummaryCard } from './project-comms-blocker-summary-card.tsx';
import {
  ProjectCommsCheckinDialog,
  ProjectCommsCheckinMessageCard,
  ProjectCommsCheckinPanel,
} from './project-comms-checkin-panel.tsx';
import { ProjectCommsPollCard } from './project-comms-poll-card.tsx';
import { ProjectCommsPollDialog } from './project-comms-poll-dialog.tsx';

export const COMMS_QUICK_REACTIONS = ['👍', '✅', '🎉', '❤️', '👀'] as const;
export const COMMS_MESSAGE_HIGHLIGHT_MS = 3000;

const DAY_MS = 24 * 60 * 60 * 1000;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function buildLocalDateTimeInputValue(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

export function parseLocalDateTimeInputValue(value: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const local = new Date(year, month - 1, day, hour, minute, 0, 0);
  if (
    Number.isNaN(local.getTime()) ||
    local.getFullYear() !== year ||
    local.getMonth() !== month - 1 ||
    local.getDate() !== day ||
    local.getHours() !== hour ||
    local.getMinutes() !== minute
  ) {
    return null;
  }
  return local.toISOString();
}

export function isValidFutureScheduleIso(isoString: string | null, now = new Date()): boolean {
  if (!isoString) return false;
  const ms = new Date(isoString).getTime();
  if (Number.isNaN(ms)) return false;
  return ms > now.getTime() && ms <= now.getTime() + PROJECT_COMMS_SCHEDULE_MAX_DAYS * DAY_MS;
}

export function computeTomorrowMorningAt830(now = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 8, 30, 0, 0);
}

export function computeNextMondayMorningAt830(now = new Date()): Date {
  const day = now.getDay(); // 0 = Sun, 1 = Mon, ...
  let daysUntilMonday = (1 - day + 7) % 7;
  const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysUntilMonday, 8, 30, 0, 0);
  if (candidate.getTime() <= now.getTime()) {
    daysUntilMonday += 7;
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysUntilMonday, 8, 30, 0, 0);
  }
  return candidate;
}

export type CommsThreadStatusFilter = 'open' | 'resolved' | 'all';

export interface CommsTextSegment {
  text: string;
  isMention: boolean;
}

export interface CommsReplyDraft {
  body: string;
  mentions: string[];
}

const EMPTY_COMMS_REPLY_DRAFT: CommsReplyDraft = { body: '', mentions: [] };

export function getCommsReplyDraft(
  drafts: Readonly<Record<string, CommsReplyDraft>>,
  threadId: string | null,
): CommsReplyDraft {
  if (!threadId) return EMPTY_COMMS_REPLY_DRAFT;
  return drafts[threadId] ?? EMPTY_COMMS_REPLY_DRAFT;
}

export function setCommsReplyDraft(
  drafts: Readonly<Record<string, CommsReplyDraft>>,
  threadId: string,
  updater: (prev: CommsReplyDraft) => CommsReplyDraft,
): Record<string, CommsReplyDraft> {
  const prev = drafts[threadId] ?? EMPTY_COMMS_REPLY_DRAFT;
  const next = updater(prev);
  if (next.body === '' && next.mentions.length === 0) {
    if (!(threadId in drafts)) return drafts as Record<string, CommsReplyDraft>;
    const copy = { ...drafts };
    delete copy[threadId];
    return copy;
  }
  return { ...drafts, [threadId]: next };
}

export function clearCommsReplyDraft(
  drafts: Readonly<Record<string, CommsReplyDraft>>,
  threadId: string,
): Record<string, CommsReplyDraft> {
  if (!(threadId in drafts)) return drafts as Record<string, CommsReplyDraft>;
  const copy = { ...drafts };
  delete copy[threadId];
  return copy;
}

export function buildProjectCommsHref(
  slug: string,
  projectId: string,
  opts?: {
    channelId?: string | null | undefined;
    threadId?: string | null | undefined;
    messageId?: string | null | undefined;
  },
): string {
  const params = new URLSearchParams();
  params.set('view', 'comms');
  if (opts?.channelId) params.set('channelId', opts.channelId);
  if (opts?.threadId) params.set('threadId', opts.threadId);
  if (opts?.messageId) params.set('messageId', opts.messageId);
  return `/${encodeURIComponent(slug)}/projects/${encodeURIComponent(projectId)}?${params.toString()}`;
}

export function filterDeduplicatedLinkedThreads(
  threads: readonly ProjectCommsThreadItem[],
  taskId: string,
  originMessages: readonly ProjectCommsOriginMessageItem[],
): ProjectCommsThreadItem[] {
  const originThreadIds = new Set(originMessages.map((msg) => msg.threadId));
  return threads.filter((th) => th.linkedTaskId === taskId && !originThreadIds.has(th.id));
}

function isMentionTokenChar(ch: string): boolean {
  return /[\p{L}\p{N}._-]/u.test(ch);
}

export function splitCommsMentions(
  body: string,
  mentionedNames: readonly string[],
): CommsTextSegment[] {
  if (!body) return [];
  const sortedNames = mentionedNames
    .map((name) => name.trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  const segments: CommsTextSegment[] = [];
  let cursor = 0;
  let i = 0;

  while (i < body.length) {
    if (body[i] !== '@' || (i > 0 && isMentionTokenChar(body[i - 1]!))) {
      i += 1;
      continue;
    }

    let matchLen = 0;
    for (const name of sortedNames) {
      if (body.startsWith(name, i + 1)) {
        matchLen = 1 + name.length;
        break;
      }
    }
    if (matchLen === 0) {
      let j = i + 1;
      while (j < body.length && isMentionTokenChar(body[j]!)) {
        j += 1;
      }
      if (j > i + 1) {
        matchLen = j - i;
      }
    }

    if (matchLen > 0) {
      if (i > cursor) {
        segments.push({ text: body.slice(cursor, i), isMention: false });
      }
      segments.push({ text: body.slice(i, i + matchLen), isMention: true });
      i += matchLen;
      cursor = i;
    } else {
      i += 1;
    }
  }

  if (cursor < body.length) {
    segments.push({ text: body.slice(cursor), isMention: false });
  }
  return segments;
}

function memberInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ''}${parts[parts.length - 1]![0] ?? ''}`.toUpperCase();
}

function invalidateCommsQueries(): Promise<void> {
  return queryClient.invalidateQueries({ queryKey: orpc.projects.comms.key() });
}

function MoreHorizontalIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn('size-4 shrink-0', className)}
    >
      <circle cx="5" cy="12" r="1.25" fill="currentColor" />
      <circle cx="12" cy="12" r="1.25" fill="currentColor" />
      <circle cx="19" cy="12" r="1.25" fill="currentColor" />
    </svg>
  );
}

function SmilePlusIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn('size-3.5 shrink-0', className)}
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M8.5 14.5s1.25 1.75 3.5 1.75 3.5-1.75 3.5-1.75" />
      <line x1="9" y1="10" x2="9.01" y2="10" />
      <line x1="15" y1="10" x2="15.01" y2="10" />
    </svg>
  );
}

function summarizeThreadSnippet(
  thread: ProjectCommsThreadItem,
  messages: readonly ProjectCommsMessageItem[] | undefined,
  linkedTask: ProjectTaskCard | undefined,
  messageCountLabel: string,
): string {
  if (messages && messages.length > 0) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (!msg || msg.deletedAt !== null) continue;
      const raw =
        msg.poll?.question ||
        msg.checkin?.doneText ||
        msg.checkin?.nextText ||
        msg.checkin?.blockerText ||
        msg.body;
      const compact = raw.replace(/\s+/g, ' ').trim();
      if (compact) return compact;
    }
  }
  const parts = [`#${thread.channelName}`];
  if (linkedTask) {
    parts.push(linkedTask.taskKey ? `${linkedTask.taskKey} ${linkedTask.title}` : linkedTask.title);
  }
  parts.push(messageCountLabel);
  return parts.join(' · ');
}

const IMAGE_PREVIEW_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export function formatCommsAttachmentSize(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MB`;
}

function CommsAttachmentCard({
  attachment,
  slug,
  canDelete,
  deleting,
  onDelete,
  downloadLabel,
  deleteLabel,
  imageAlt,
}: {
  attachment: ProjectCommsAttachmentItem;
  slug: string;
  canDelete: boolean;
  deleting: boolean;
  onDelete: () => void;
  downloadLabel: string;
  deleteLabel: string;
  imageAlt: string;
}) {
  const isImage = IMAGE_PREVIEW_TYPES.has(attachment.contentType.toLowerCase());
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);

  useEffect(() => {
    if (!isImage) return;
    let active = true;
    let createdUrl: string | null = null;
    void fetchProjectCommsAttachmentBlob(attachment.id, slug)
      .then((blob) => {
        if (!active) return;
        createdUrl = URL.createObjectURL(blob);
        setPreviewUrl(createdUrl);
      })
      .catch(() => {
        // Preview failure stays silent; download button remains available.
      });
    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [attachment.id, isImage, slug]);

  const handleDownload = async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      const blob = await fetchProjectCommsAttachmentBlob(attachment.id, slug);
      triggerBlobDownload(blob, attachment.filename);
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div
      data-testid={`comms-attachment-${attachment.id}`}
      className="flex flex-col gap-2 rounded-lg bg-muted/30 p-2.5 text-xs"
    >
      {isImage && previewUrl && (
        <img
          src={previewUrl}
          alt={imageAlt}
          data-testid={`comms-attachment-preview-${attachment.id}`}
          className="max-h-48 w-auto max-w-full rounded border border-border object-contain"
        />
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <ProjectIcon name="paperclip" className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate font-medium text-foreground">
            {attachment.filename}
          </span>
          <span className="shrink-0 text-muted-foreground tabular-nums">
            ({formatCommsAttachmentSize(attachment.sizeBytes)})
          </span>
        </div>
        <div className="flex items-center gap-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            loading={downloading}
            onClick={() => void handleDownload()}
            data-testid={`comms-attachment-download-${attachment.id}`}
            className="min-h-11 gap-1 px-2 text-xs md:min-h-7"
          >
            <ProjectIcon name="download" className="size-3" />
            <span>{downloadLabel}</span>
          </Button>
          {canDelete && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={deleting}
              onClick={onDelete}
              data-testid={`comms-attachment-delete-${attachment.id}`}
              className="min-h-11 gap-1 px-2 text-xs text-muted-foreground hover:text-destructive md:min-h-7"
            >
              <ProjectIcon name="trash" className="size-3" />
              <span>{deleteLabel}</span>
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

function MentionPickerBar({
  members,
  selectedIds,
  onToggle,
  label,
  emptyLabel,
  idPrefix,
}: {
  members: readonly ProjectMemberView[];
  selectedIds: readonly string[];
  onToggle: (member: ProjectMemberView) => void;
  label: string;
  emptyLabel: string;
  idPrefix: string;
}) {
  if (members.length === 0) {
    return <p className="text-xs text-muted-foreground">{emptyLabel}</p>;
  }
  return (
    <div className="space-y-1.5" data-testid={`${idPrefix}-mention-picker`}>
      <span className="block text-xs font-medium text-muted-foreground">{label}</span>
      <div className="flex flex-wrap gap-1.5">
        {members.map((member) => {
          const active = selectedIds.includes(member.userId);
          const display = memberLabel(member);
          return (
            <button
              key={member.userId}
              type="button"
              aria-pressed={active}
              onClick={() => onToggle(member)}
              data-testid={`${idPrefix}-mention-${member.userId}`}
              className={cn(
                'inline-flex min-h-11 items-center gap-1 rounded-full border px-2.5 text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7',
                active
                  ? 'border-primary/40 bg-primary/15 font-medium text-primary'
                  : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground',
              )}
            >
              <span>@{display}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** Render a relative timestamp visually while preserving the full localized timestamp for screen readers. */
function RelativeTimeText({
  iso,
  relative,
  absolute,
  className,
}: {
  iso: string;
  relative: string;
  absolute: string;
  className?: string;
}) {
  return (
    <time dateTime={iso} className={cn('tabular-nums', className)}>
      {relative ? (
        <>
          <span>{relative}</span>
          <span className="sr-only"> ({absolute})</span>
        </>
      ) : (
        absolute
      )}
    </time>
  );
}

export function ProjectCommsWorkspace({
  slug,
  projectId,
  projectName,
  projectArchived,
  canWrite,
  isOrgAdmin,
  canManageProject,
  currentUserId,
  members,
  tasks,
  initialChannelId = null,
  initialThreadId = null,
  initialMessageId = null,
  initialMessageFocusKey = 0,
  onSelectionChange,
  onOpenTask,
}: {
  slug: string;
  projectId: string;
  projectName: string;
  projectArchived: boolean;
  canWrite: boolean;
  isOrgAdmin: boolean;
  canManageProject?: boolean | undefined;
  currentUserId: string | null;
  members: readonly ProjectMemberView[];
  tasks: readonly ProjectTaskCard[];
  initialChannelId?: string | null | undefined;
  initialThreadId?: string | null | undefined;
  initialMessageId?: string | null | undefined;
  initialMessageFocusKey?: number | undefined;
  onSelectionChange?: (selection: {
    channelId: string | null;
    threadId: string | null;
    messageId?: string | null | undefined;
  }) => void;
  onOpenTask?: (taskId: string) => void;
}) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const f = useFormat();
  const { locale } = useLocaleSetting();

  const navigate = useNavigate();

  const [selectedChannelId, setSelectedChannelId] = useState<string | null>(initialChannelId ?? null);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(initialThreadId ?? null);
  const [pendingScrollMessageId, setPendingScrollMessageId] = useState<string | null>(initialMessageId ?? null);
  const [activeWindowMessageId, setActiveWindowMessageId] = useState<string | null>(initialMessageId ?? null);
  const activeWindowMessageIdRef = useRef(activeWindowMessageId);
  activeWindowMessageIdRef.current = activeWindowMessageId;
  const [dismissedMissingMessageId, setDismissedMissingMessageId] = useState<string | null>(null);
  const [highlightedMessage, setHighlightedMessage] = useState<{ id: string; seq: number } | null>(null);
  const highlightSeqRef = useRef(0);
  const messageElementRefs = useRef<Map<string, HTMLElement>>(new Map());
  const onOpenTaskRef = useRef(onOpenTask);
  onOpenTaskRef.current = onOpenTask;
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const slugRef = useRef(slug);
  slugRef.current = slug;
  const isDesktopLg = useMediaQuery('(min-width: 64rem)');
  const [convertingMessageId, setConvertingMessageId] = useState<string | null>(null);
  const [convertedTaskByMessageId, setConvertedTaskByMessageId] = useState<Record<string, string>>({});
  const [statusFilter, setStatusFilter] = useState<CommsThreadStatusFilter>('open');
  const [unreadOnly, setUnreadOnly] = useState(false);

  // Create channel dialog state
  const [createChannelOpen, setCreateChannelOpen] = useState(false);
  const [newChannelName, setNewChannelName] = useState('');
  const [newChannelDesc, setNewChannelDesc] = useState('');

  // Edit channel dialog state
  const [editingChannel, setEditingChannel] = useState<ProjectCommsChannelItem | null>(null);
  const [editChannelName, setEditChannelName] = useState('');
  const [editChannelDesc, setEditChannelDesc] = useState('');

  // Create thread dialog state
  const [createThreadOpen, setCreateThreadOpen] = useState(false);
  const [newThreadChannelId, setNewThreadChannelId] = useState('');
  const [newThreadTitle, setNewThreadTitle] = useState('');
  const [newThreadBody, setNewThreadBody] = useState('');
  const [newThreadMentions, setNewThreadMentions] = useState<string[]>([]);
  const [newThreadLinkedTaskId, setNewThreadLinkedTaskId] = useState('');

  // Reply composer state keyed per thread so switching threads preserves unsent drafts (#7769)
  const [replyDrafts, setReplyDrafts] = useState<Record<string, CommsReplyDraft>>({});
  const replyDraftsRef = useRef(replyDrafts);
  replyDraftsRef.current = replyDrafts;
  const [replyMentionPickerOpen, setReplyMentionPickerOpen] = useState(false);
  const [composerPlusOpen, setComposerPlusOpen] = useState(false);

  // Wave 17D Slice 1 (#8340): Comms FTS search + Scheduled async messages state
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [schedulePickerOpen, setSchedulePickerOpen] = useState(false);
  const [replyScheduledByThread, setReplyScheduledByThread] = useState<Record<string, string>>({});
  const replyScheduledByThreadRef = useRef(replyScheduledByThread);
  replyScheduledByThreadRef.current = replyScheduledByThread;
  const setThreadScheduledForLocal = (threadId: string | null, value: string) => {
    if (!threadId) return;
    setReplyScheduledByThread((prev) => {
      if (!value) {
        if (!(threadId in prev)) return prev;
        const copy = { ...prev };
        delete copy[threadId];
        return copy;
      }
      if (prev[threadId] === value) return prev;
      return { ...prev, [threadId]: value };
    });
  };
  const [scheduledPopoverOpen, setScheduledPopoverOpen] = useState(false);
  const [editingScheduledId, setEditingScheduledId] = useState<string | null>(null);
  const [editingScheduledBody, setEditingScheduledBody] = useState('');
  const [editingScheduledLocal, setEditingScheduledLocal] = useState('');

  useEffect(() => {
    const trimmed = searchInput.trim();
    if (trimmed.length < 2) {
      setDebouncedSearch('');
      return;
    }
    const handle = setTimeout(() => setDebouncedSearch(trimmed), 250);
    return () => clearTimeout(handle);
  }, [searchInput]);

  // Message inline edit/delete/reaction picker state
  const [editingMessageId, setEditingMessageId] = useState<string | null>(null);
  const editingMessageIdRef = useRef(editingMessageId);
  editingMessageIdRef.current = editingMessageId;
  const [editingMessageBody, setEditingMessageBody] = useState('');
  const [confirmDeleteMessageId, setConfirmDeleteMessageId] = useState<string | null>(null);
  const [reactionPickerMessageId, setReactionPickerMessageId] = useState<string | null>(null);
  const [poppedReactionKey, setPoppedReactionKey] = useState<string | null>(null);
  const [pendingReactionKeys, setPendingReactionKeys] = useState<Record<string, true>>({});
  const pendingReactionKeysRef = useRef<Set<string>>(new Set());
  const [submittingSyncThreads, setSubmittingSyncThreads] = useState<Record<string, true>>({});
  const submittingSyncThreadsRef = useRef<Set<string>>(new Set());
  const reactionPopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (reactionPopTimerRef.current) clearTimeout(reactionPopTimerRef.current);
  }, []);
  useEffect(() => {
    if (submittingSyncThreadsRef.current.size === 0) return;
    const toClear: string[] = [];
    for (const threadId of submittingSyncThreadsRef.current) {
      if (getCommsReplyDraft(replyDrafts, threadId).body === '') {
        toClear.push(threadId);
      }
    }
    if (toClear.length === 0) return;
    for (const threadId of toClear) submittingSyncThreadsRef.current.delete(threadId);
    setSubmittingSyncThreads((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const threadId of toClear) {
        if (threadId in next) {
          delete next[threadId];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [replyDrafts]);

  // Wave 17D Slice 2 (#8340): Personal Bookmarks, Isolated Comms Attachments & @Vy Decision Note Draft state
  const [bookmarksOnly, setBookmarksOnly] = useState(false);

  // Wave 18D Slice 3 (#8657): Quick Polls & Async Check-ins view/dialog state
  const [commsSection, setCommsSection] = useState<'discussions' | 'checkins'>('discussions');
  const [pollDialogOpen, setPollDialogOpen] = useState(false);
  const [pollInitialTarget, setPollInitialTarget] = useState<'thread' | 'new_thread' | undefined>(undefined);
  const [checkinDialogOpen, setCheckinDialogOpen] = useState(false);
  const [pendingReplyFiles, setPendingReplyFiles] = useState<File[]>([]);
  const [uploadingFiles, setUploadingFiles] = useState(false);
  const [uploadingMessageId, setUploadingMessageId] = useState<string | null>(null);
  const [attachmentActionError, setAttachmentActionError] = useState<string | null>(null);
  const replyFileInputRef = useRef<HTMLInputElement | null>(null);

  const [decisionNoteOpen, setDecisionNoteOpen] = useState(false);
  const [decisionNoteDraft, setDecisionNoteDraft] = useState<ProjectCommsDecisionNoteDraftResult | null>(null);
  const [decisionNoteTitle, setDecisionNoteTitle] = useState('');
  const [decisionNoteBody, setDecisionNoteBody] = useState('');
  const [decisionNoteSavedId, setDecisionNoteSavedId] = useState<string | null>(null);
  const [decisionNoteError, setDecisionNoteError] = useState<string | null>(null);

  // @Vy AI thread digest & action-task extractor state (Wave 15G Slice 3)
  const [digestResult, setDigestResult] = useState<ProjectCommsThreadDigestResult | null>(null);
  const [digestTaskTitles, setDigestTaskTitles] = useState<Record<number, string>>({});
  const [digestCreatedTaskIds, setDigestCreatedTaskIds] = useState<Record<number, string>>({});
  const [creatingDigestTaskIdx, setCreatingDigestTaskIdx] = useState<number | null>(null);

  const markedReadKeyRef = useRef<Set<string>>(new Set());
  const prevInitialThreadIdRef = useRef<string | null | undefined>(initialThreadId);

  useEffect(() => {
    if (initialChannelId !== undefined) {
      setSelectedChannelId(initialChannelId ?? null);
    }
  }, [initialChannelId]);

  useEffect(() => {
    if (initialThreadId !== undefined) {
      const threadChanged = initialThreadId !== prevInitialThreadIdRef.current;
      prevInitialThreadIdRef.current = initialThreadId;
      setSelectedThreadId(initialThreadId ?? null);
      if (initialThreadId) {
        setCommsSection('discussions');
      }
      if (threadChanged && !initialMessageId) {
        setPendingScrollMessageId(null);
        setActiveWindowMessageId(null);
        setDismissedMissingMessageId(null);
      }
    }
  }, [initialThreadId, initialMessageId]);

  useEffect(() => {
    if (initialMessageId) {
      setCommsSection('discussions');
      setPendingScrollMessageId(initialMessageId);
      setActiveWindowMessageId(initialMessageId);
      setDismissedMissingMessageId(null);
    } else if (initialMessageId === null) {
      setPendingScrollMessageId(null);
      setActiveWindowMessageId(null);
      setDismissedMissingMessageId(null);
    }
  }, [initialMessageId, initialMessageFocusKey]);

  const effectiveCanWrite = canWrite && !projectArchived;
  const effectiveCanManageProject = canManageProject ?? isOrgAdmin;

  const memberById = useMemo(
    () => new Map(members.map((member) => [member.userId, member])),
    [members],
  );
  const mentionableMembers = useMemo(
    () => members.filter((member) => member.userId !== currentUserId),
    [members, currentUserId],
  );
  const taskById = useMemo(
    () => new Map(tasks.map((task) => [task.id, task])),
    [tasks],
  );
  const taskByIdRef = useRef(taskById);
  taskByIdRef.current = taskById;

  const channelsQuery = useQuery(
    orpc.projects.comms.channels.list.queryOptions({
      input: { projectId },
    }),
  );
  const channels = channelsQuery.data?.channels ?? [];
  const unreadTotal = channelsQuery.data?.unreadTotal ?? 0;

  const commsCacheKeys = useMemo(
    () => ({
      commsKey: orpc.projects.comms.key(),
      channelsListKey: orpc.projects.comms.channels.list.key(),
      threadsListKey: orpc.projects.comms.threads.list.key(),
      threadsGetKey: orpc.projects.comms.threads.get.key(),
      inboxListKey: orpc.projects.comms.inbox.list.key(),
      bookmarksListKey: orpc.projects.comms.bookmarks.list.key(),
    }),
    [],
  );

  const keepOrgPreviousData = createOrgScopedKeepPreviousData(queryClient, slug, () => readLiveOrgSlug(getCurrentOrg));
  const threadsQuery = useQuery({
    ...orpc.projects.comms.threads.list.queryOptions({
      input: {
        projectId,
        ...(selectedChannelId ? { channelId: selectedChannelId } : {}),
        status: statusFilter,
        limit: 100,
      },
    }),
    placeholderData: keepOrgPreviousData,
  });
  const allFetchedThreads = threadsQuery.data?.threads ?? [];
  const visibleThreads = useMemo(
    () => (unreadOnly ? allFetchedThreads.filter((th) => th.unreadCount > 0 && !th.muted) : allFetchedThreads),
    [allFetchedThreads, unreadOnly],
  );

  const requestedAroundMessageId = pendingScrollMessageId ?? activeWindowMessageId;

  const threadDetailQuery = useQuery({
    ...orpc.projects.comms.threads.get.queryOptions({
      input: {
        projectId,
        threadId: selectedThreadId ?? '00000000-0000-4000-8000-000000000000',
        limit: 200,
        ...(requestedAroundMessageId ? { aroundMessageId: requestedAroundMessageId } : {}),
      },
    }),
    enabled: Boolean(selectedThreadId),
    placeholderData: keepOrgPreviousData,
  });

  const searchQuery = useQuery({
    ...orpc.projects.comms.search.queryOptions({
      input: {
        q: debouncedSearch || 'xx',
        projectId,
        ...(selectedChannelId ? { channelId: selectedChannelId } : {}),
        limit: 25,
      },
    }),
    enabled: debouncedSearch.length >= 2,
    staleTime: 15_000,
  });
  const searchHits: readonly ProjectCommsSearchHit[] = debouncedSearch.length >= 2 ? (searchQuery.data?.hits ?? []) : [];

  const scheduledQuery = useQuery(
    orpc.projects.comms.scheduled.list.queryOptions({
      input: { projectId, limit: 50 },
    }),
  );
  const scheduledItems: readonly ProjectCommsScheduledItem[] = scheduledQuery.data?.items ?? [];

  useEffect(() => {
    if (!scheduledQuery.isPending && !scheduledQuery.isFetching && scheduledItems.length === 0) {
      setScheduledPopoverOpen(false);
    }
  }, [scheduledQuery.isPending, scheduledQuery.isFetching, scheduledItems.length]);

  const bookmarksQuery = useQuery(
    orpc.projects.comms.bookmarks.list.queryOptions({
      input: { projectId, limit: 100 },
    }),
  );
  const bookmarkItems: readonly ProjectCommsBookmarkItem[] = bookmarksQuery.data?.items ?? [];
  const bookmarkedMessageIds = useMemo(
    () => new Set(bookmarkItems.map((b) => b.messageId)),
    [bookmarkItems],
  );

  const activeThread = threadDetailQuery.data?.thread ?? null;
  const activeMessages = threadDetailQuery.data?.messages ?? [];
  const activeReadCursor = threadDetailQuery.data?.readCursor ?? null;
  const isThreadTransitioning =
    threadDetailQuery.isPlaceholderData ||
    (Boolean(selectedThreadId) && activeThread !== null && activeThread.id !== selectedThreadId);
  const replyTargetThreadId = selectedThreadId ?? activeThread?.id ?? null;
  const isTargetMessageMissing =
    Boolean(activeThread) &&
    activeThread?.id === selectedThreadId &&
    !threadDetailQuery.isPlaceholderData &&
    threadDetailQuery.data?.targetMessageMissing === true &&
    requestedAroundMessageId !== null;
  const showTargetMessageMissingBanner =
    isTargetMessageMissing && dismissedMissingMessageId !== requestedAroundMessageId;
  const isWindowedSlice =
    Boolean(activeThread) &&
    activeThread?.id === selectedThreadId &&
    !threadDetailQuery.isPlaceholderData &&
    Boolean(threadDetailQuery.data?.windowedAroundMessageId);
  const currentReplyDraft = getCommsReplyDraft(replyDrafts, replyTargetThreadId);
  const replyBody = currentReplyDraft.body;
  const replyMentions = currentReplyDraft.mentions;
  const scheduledForLocal = replyTargetThreadId ? (replyScheduledByThread[replyTargetThreadId] ?? '') : '';
  const nonDeletedMessagesCount = useMemo(
    () => activeMessages.filter((m) => m.deletedAt === null).length,
    [activeMessages],
  );

  const createChannelMutation = useMutation(
    orpc.projects.comms.channels.create.mutationOptions({
      onSuccess: async (res) => {
        setCreateChannelOpen(false);
        setNewChannelName('');
        setNewChannelDesc('');
        setSelectedChannelId(res.channel.id);
        setSelectedThreadId(null);
        setPendingScrollMessageId(null);
        setActiveWindowMessageId(null);
        setDismissedMissingMessageId(null);
        onSelectionChange?.({ channelId: res.channel.id, threadId: null, messageId: null });
        await invalidateCommsQueries();
        toast(t('comms.channelCreatedToast', { name: res.channel.name }), 'success');
      },
    }),
  );

  const updateChannelMutation = useMutation(
    orpc.projects.comms.channels.update.mutationOptions({
      onSuccess: async (res) => {
        setEditingChannel(null);
        if (res.channel.archivedAt && selectedChannelId === res.channel.id) {
          setSelectedChannelId(null);
          setSelectedThreadId(null);
          setPendingScrollMessageId(null);
          setActiveWindowMessageId(null);
          setDismissedMissingMessageId(null);
          onSelectionChange?.({ channelId: null, threadId: null, messageId: null });
        }
        await invalidateCommsQueries();
        toast(
          res.channel.archivedAt
            ? t('comms.channelArchivedToast', { name: res.channel.name })
            : t('comms.channelUpdatedToast', { name: res.channel.name }),
          'success',
        );
      },
    }),
  );

  const createThreadMutation = useMutation(
    orpc.projects.comms.threads.create.mutationOptions({
      onSuccess: async (res) => {
        setCreateThreadOpen(false);
        setNewThreadTitle('');
        setNewThreadBody('');
        setNewThreadMentions([]);
        setNewThreadLinkedTaskId('');
        setSelectedChannelId(res.thread.channelId);
        setSelectedThreadId(res.thread.id);
        setPendingScrollMessageId(null);
        setActiveWindowMessageId(null);
        setDismissedMissingMessageId(null);
        setStatusFilter('open');
        setUnreadOnly(false);
        onSelectionChange?.({ channelId: res.thread.channelId, threadId: res.thread.id, messageId: null });
        await invalidateCommsQueries();
        toast(t('comms.threadCreatedToast'), 'success');
      },
    }),
  );

  const updateThreadMutation = useMutation(
    orpc.projects.comms.threads.update.mutationOptions({
      onSuccess: async () => {
        await invalidateCommsQueries();
      },
    }),
  );

  const markReadMutation = useMutation({
    ...orpc.projects.comms.threads.markRead.mutationOptions(),
    onMutate: async (variables) => {
      const originSlug = slugRef.current;
      const originEpoch = getCacheEpoch(queryClient);
      const now = new Date();
      const handle = await enqueueCommsTx(queryClient, {
        cancelKeys: [commsCacheKeys.threadsListKey, commsCacheKeys.channelsListKey, commsCacheKeys.inboxListKey],
        snapshotKeys: [
          commsCacheKeys.threadsListKey,
          commsCacheKeys.channelsListKey,
          commsCacheKeys.threadsGetKey,
          commsCacheKeys.inboxListKey,
        ],
        apply: () =>
          applyOptimisticCommsMarkRead(
            queryClient,
            commsCacheKeys,
            {
              projectId: variables.projectId,
              threadId: variables.threadId,
              ...(variables.muted !== undefined ? { muted: variables.muted } : {}),
            },
            now,
          ),
      });
      return { originEpoch, originSlug, handle };
    },
    onError: (err, _variables, ctx) => {
      rollbackCommsTx(queryClient, ctx?.handle);
      const sharedOrg = getCurrentOrg();
      if (
        !ctx ||
        (getCacheEpoch(queryClient) === ctx.originEpoch &&
          slugRef.current === ctx.originSlug &&
          (sharedOrg === null || sharedOrg === ctx.originSlug))
      ) {
        toast(errorMessage(err), 'error');
      }
    },
    onSettled: (_data, _err, _vars, ctx) => {
      settleCommsTx(queryClient, ctx?.handle, () => void invalidateCommsQueries());
    },
  });

  const createMessageMutation = useMutation({
    ...orpc.projects.comms.messages.create.mutationOptions(),
    onMutate: async (variables) => {
      const originSlug = slugRef.current;
      const originEpoch = getCacheEpoch(queryClient);
      const previousDraft = getCommsReplyDraft(replyDraftsRef.current, variables.threadId);
      const previousScheduledForLocal = replyScheduledByThreadRef.current[variables.threadId] ?? '';

      setReplyDrafts((prev) => clearCommsReplyDraft(prev, variables.threadId));
      setThreadScheduledForLocal(variables.threadId, '');
      setReplyMentionPickerOpen(false);
      setSchedulePickerOpen(false);

      let optimisticId: string | undefined;
      let handle: OptimisticTxHandle | null = null;
      if (!variables.scheduledFor) {
        const nextOptimisticId = makeOptimisticCommsMessageId();
        optimisticId = nextOptimisticId;
        const now = new Date();
        handle = await enqueueCommsTx(queryClient, {
          cancelKeys: [commsCacheKeys.threadsGetKey, commsCacheKeys.threadsListKey],
          snapshotKeys: [commsCacheKeys.threadsGetKey, commsCacheKeys.threadsListKey],
          apply: () =>
            applyOptimisticCommsCreateMessage(
              queryClient,
              commsCacheKeys,
              {
                projectId: variables.projectId,
                threadId: variables.threadId,
                body: variables.body,
                ...(variables.mentions ? { mentions: variables.mentions } : {}),
                ...(variables.linkedTaskId ? { linkedTaskId: variables.linkedTaskId } : {}),
              },
              nextOptimisticId,
              currentUserId,
              now,
            ),
        });
      }

      return { originEpoch, originSlug, handle, optimisticId, previousDraft, previousScheduledForLocal };
    },
    onSuccess: (res, variables, ctx) => {
      if (!variables.scheduledFor) {
        const optimisticId = ctx?.optimisticId;
        if (optimisticId) {
          updateCommsTx(queryClient, ctx?.handle, () =>
            reconcileOptimisticCommsMessage(queryClient, commsCacheKeys, optimisticId, res, ctx?.originEpoch),
          );
        }
        if (ctx) {
          const sharedOrg = getCurrentOrg();
          if (
            getCacheEpoch(queryClient) !== ctx.originEpoch ||
            slugRef.current !== ctx.originSlug ||
            (sharedOrg !== null && sharedOrg !== ctx.originSlug)
          ) {
            return;
          }
        }
        const hadWindow = activeWindowMessageIdRef.current !== null;
        setActiveWindowMessageId(null);
        setPendingScrollMessageId(null);
        setDismissedMissingMessageId(null);
        if (hadWindow) {
          onSelectionChange?.({
            channelId: selectedChannelId ?? activeThread?.channelId ?? null,
            threadId: variables.threadId,
            messageId: null,
          });
        }
      } else {
        const sharedOrg = getCurrentOrg();
        if (
          !ctx ||
          (getCacheEpoch(queryClient) === ctx.originEpoch &&
            slugRef.current === ctx.originSlug &&
            (sharedOrg === null || sharedOrg === ctx.originSlug))
        ) {
          void invalidateCommsQueries();
          toast(t('comms.scheduledCreatedToast', { time: f.dateTime(variables.scheduledFor) }), 'success');
        }
      }
    },
    onError: (err, variables, ctx) => {
      rollbackCommsTx(queryClient, ctx?.handle);
      if (ctx) {
        const sharedOrg = getCurrentOrg();
        if (
          getCacheEpoch(queryClient) !== ctx.originEpoch ||
          slugRef.current !== ctx.originSlug ||
          (sharedOrg !== null && sharedOrg !== ctx.originSlug)
        ) {
          return;
        }
      }
      let needsManualRestore = false;
      if (ctx) {
        const current = getCommsReplyDraft(replyDraftsRef.current, variables.threadId);
        const currentScheduled = replyScheduledByThreadRef.current[variables.threadId] ?? '';
        if (current.body === '' && current.mentions.length === 0 && currentScheduled === '') {
          setReplyDrafts((prev) => setCommsReplyDraft(prev, variables.threadId, () => ctx.previousDraft));
          if (ctx.previousScheduledForLocal) {
            setThreadScheduledForLocal(variables.threadId, ctx.previousScheduledForLocal);
          }
        } else {
          needsManualRestore = true;
        }
      }
      if (needsManualRestore && ctx) {
        const savedOriginEpoch = ctx.originEpoch;
        const savedOriginSlug = ctx.originSlug;
        const savedDraft = ctx.previousDraft;
        const savedScheduled = ctx.previousScheduledForLocal;
        toast(errorMessage(err), 'error', {
          action: {
            label: tc('restoreDraft'),
            run: () => {
              const sharedOrg = getCurrentOrg();
              if (
                getCacheEpoch(queryClient) !== savedOriginEpoch ||
                slugRef.current !== savedOriginSlug ||
                (sharedOrg !== null && sharedOrg !== savedOriginSlug)
              ) {
                return;
              }
              setReplyDrafts((prev) => setCommsReplyDraft(prev, variables.threadId, () => savedDraft));
              setThreadScheduledForLocal(variables.threadId, savedScheduled);
            },
          },
        });
        return;
      }
      toast(errorMessage(err), 'error');
    },
    onSettled: (_data, _err, _vars, ctx) => {
      settleCommsTx(queryClient, ctx?.handle, () => void invalidateCommsQueries());
    },
  });

  const updateScheduledMutation = useMutation(
    orpc.projects.comms.scheduled.update.mutationOptions({
      onSuccess: async (_res, variables) => {
        setEditingScheduledId(null);
        setEditingScheduledBody('');
        setEditingScheduledLocal('');
        await invalidateCommsQueries();
        toast(
          variables.sendNow ? t('comms.scheduledSentNowToast') : t('comms.scheduledUpdatedToast'),
          'success',
        );
      },
    }),
  );

  const cancelScheduledMutation = useMutation(
    orpc.projects.comms.scheduled.cancel.mutationOptions({
      onSuccess: async () => {
        setEditingScheduledId(null);
        await invalidateCommsQueries();
        toast(t('comms.scheduledCancelledToast'), 'success');
      },
    }),
  );

  const updateMessageMutation = useMutation({
    ...orpc.projects.comms.messages.update.mutationOptions(),
    onMutate: async (variables) => {
      const originSlug = slugRef.current;
      const originEpoch = getCacheEpoch(queryClient);
      const prevEditingId = editingMessageId;
      const prevEditingBody = editingMessageBody;
      setEditingMessageId(null);
      setEditingMessageBody('');
      setConfirmDeleteMessageId(null);

      const now = new Date();
      const handle = await enqueueCommsTx(queryClient, {
        cancelKeys: [commsCacheKeys.threadsGetKey, commsCacheKeys.bookmarksListKey],
        snapshotKeys: [commsCacheKeys.threadsGetKey, commsCacheKeys.bookmarksListKey],
        apply: () =>
          applyOptimisticCommsUpdateMessage(
            queryClient,
            commsCacheKeys,
            {
              projectId: variables.projectId,
              threadId: variables.threadId,
              messageId: variables.messageId,
              ...(variables.body !== undefined ? { body: variables.body } : {}),
              ...(variables.delete !== undefined ? { delete: variables.delete } : {}),
            },
            now,
          ),
      });
      return { originEpoch, originSlug, handle, prevEditingId, prevEditingBody };
    },
    onSuccess: (_res, variables, ctx) => {
      if (ctx) {
        const sharedOrg = getCurrentOrg();
        if (
          getCacheEpoch(queryClient) !== ctx.originEpoch ||
          slugRef.current !== ctx.originSlug ||
          (sharedOrg !== null && sharedOrg !== ctx.originSlug)
        ) {
          return;
        }
      }
      if (variables.delete) {
        const deletedTargetedWindow = activeWindowMessageIdRef.current === variables.messageId;
        setActiveWindowMessageId((prev) => (prev === variables.messageId ? null : prev));
        setPendingScrollMessageId((prev) => (prev === variables.messageId ? null : prev));
        if (deletedTargetedWindow) {
          setDismissedMissingMessageId(null);
          onSelectionChange?.({
            channelId: selectedChannelId ?? activeThread?.channelId ?? null,
            threadId: variables.threadId,
            messageId: null,
          });
        }
      }
    },
    onError: (err, variables, ctx) => {
      rollbackCommsTx(queryClient, ctx?.handle);
      if (ctx) {
        const sharedOrg = getCurrentOrg();
        if (
          getCacheEpoch(queryClient) !== ctx.originEpoch ||
          slugRef.current !== ctx.originSlug ||
          (sharedOrg !== null && sharedOrg !== ctx.originSlug)
        ) {
          return;
        }
      }
      if (!variables.delete && ctx?.prevEditingId === variables.messageId) {
        const savedOriginEpoch = ctx.originEpoch;
        const savedOriginSlug = ctx.originSlug;
        const savedBody = ctx.prevEditingBody;
        if (editingMessageIdRef.current === null) {
          setEditingMessageId(variables.messageId);
          setEditingMessageBody(savedBody);
        } else {
          toast(errorMessage(err), 'error', {
            action: {
              label: tc('restoreDraft'),
              run: () => {
                const sharedOrg = getCurrentOrg();
                if (
                  getCacheEpoch(queryClient) !== savedOriginEpoch ||
                  slugRef.current !== savedOriginSlug ||
                  (sharedOrg !== null && sharedOrg !== savedOriginSlug)
                ) {
                  return;
                }
                setEditingMessageId(variables.messageId);
                setEditingMessageBody(savedBody);
              },
            },
          });
          return;
        }
      }
      toast(errorMessage(err), 'error');
    },
    onSettled: (_data, _err, _vars, ctx) => {
      settleCommsTx(queryClient, ctx?.handle, () => void invalidateCommsQueries());
    },
  });

  const reactMessageMutation = useMutation({
    ...orpc.projects.comms.messages.react.mutationOptions(),
    onMutate: async (variables) => {
      const originSlug = slugRef.current;
      const originEpoch = getCacheEpoch(queryClient);
      setReactionPickerMessageId(null);
      const popKey = `${variables.messageId}:${variables.emoji}`;
      setPoppedReactionKey(popKey);
      if (reactionPopTimerRef.current) clearTimeout(reactionPopTimerRef.current);
      reactionPopTimerRef.current = setTimeout(() => {
        setPoppedReactionKey((cur) => (cur === popKey ? null : cur));
      }, 260);

      let resolvedDesiredReacted: boolean | undefined;
      const handle = await enqueueCommsTx(queryClient, {
        cancelKeys: [commsCacheKeys.threadsGetKey],
        snapshotKeys: [commsCacheKeys.threadsGetKey],
        apply: () => {
          const target = {
            projectId: variables.projectId,
            threadId: variables.threadId,
            messageId: variables.messageId,
            emoji: variables.emoji,
          };
          if (resolvedDesiredReacted === undefined) {
            resolvedDesiredReacted = !hasCommsUserReaction(queryClient, commsCacheKeys, target, currentUserId);
          }
          applyOptimisticCommsReactMessage(
            queryClient,
            commsCacheKeys,
            target,
            currentUserId,
            resolvedDesiredReacted,
          );
        },
      });
      return { originEpoch, originSlug, handle };
    },
    onError: (err, _variables, ctx) => {
      rollbackCommsTx(queryClient, ctx?.handle);
      const sharedOrg = getCurrentOrg();
      if (
        !ctx ||
        (getCacheEpoch(queryClient) === ctx.originEpoch &&
          slugRef.current === ctx.originSlug &&
          (sharedOrg === null || sharedOrg === ctx.originSlug))
      ) {
        toast(errorMessage(err), 'error');
      }
    },
    onSettled: (_data, _err, variables, ctx) => {
      const reactionKey = `${variables.messageId}:${variables.emoji}`;
      pendingReactionKeysRef.current.delete(reactionKey);
      setPendingReactionKeys((prev) => {
        if (!(reactionKey in prev)) return prev;
        const next = { ...prev };
        delete next[reactionKey];
        return next;
      });
      settleCommsTx(queryClient, ctx?.handle, () => void invalidateCommsQueries());
    },
  });

  const handleReactMessage = (threadId: string, messageId: string, emoji: string) => {
    if (!effectiveCanWrite || isThreadTransitioning) return;
    const reactionKey = `${messageId}:${emoji}`;
    if (pendingReactionKeysRef.current.has(reactionKey)) return;
    pendingReactionKeysRef.current.add(reactionKey);
    setPendingReactionKeys((prev) => ({ ...prev, [reactionKey]: true }));
    reactMessageMutation.mutate({
      projectId,
      threadId,
      messageId,
      emoji,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const convertToTaskMutation = useMutation(
    orpc.projects.comms.messages.convertToTask.mutationOptions({
      onSuccess: async (res) => {
        setConvertedTaskByMessageId((prev) => ({ ...prev, [res.message.id]: res.taskId }));
        try {
          await Promise.all([invalidateCommsQueries(), refreshProjectQueries()]);
        } finally {
          setConvertedTaskByMessageId((prev) => {
            if (!(res.message.id in prev)) return prev;
            const next = { ...prev };
            delete next[res.message.id];
            return next;
          });
        }
        toast(t('comms.convertedToTaskToast'), 'success', {
          action: {
            label: t('comms.openCreatedTask'),
            run: () => {
              if (onOpenTaskRef.current && taskByIdRef.current.has(res.taskId)) {
                onOpenTaskRef.current(res.taskId);
              } else {
                void navigateRef.current({
                  to: '/$slug/tasks/$id',
                  params: { slug: slugRef.current, id: res.taskId },
                });
              }
            },
          },
        });
      },
      onSettled: () => {
        setConvertingMessageId(null);
      },
    }),
  );

  const digestThreadMutation = useMutation(
    orpc.projects.comms.threads.digest.mutationOptions({
      onSuccess: (res) => {
        setDigestResult(res);
        const initialTitles: Record<number, string> = {};
        res.suggestedTasks.forEach((task, idx) => {
          initialTitles[idx] = task.title;
        });
        setDigestTaskTitles(initialTitles);
        setDigestCreatedTaskIds({});
        setCreatingDigestTaskIdx(null);
      },
    }),
  );

  const createDigestTaskMutation = useMutation(
    orpc.projects.createTask.mutationOptions({
      onSuccess: async () => {
        await Promise.all([invalidateCommsQueries(), refreshProjectQueries()]);
      },
    }),
  );

  const addBookmarkMutation = useMutation(
    orpc.projects.comms.bookmarks.add.mutationOptions({
      onSuccess: async () => {
        await invalidateCommsQueries();
        toast(t('comms.bookmarkAddedToast'), 'success');
      },
      onError: (err) => {
        toast(errorMessage(err), 'error');
      },
    }),
  );

  const removeBookmarkMutation = useMutation(
    orpc.projects.comms.bookmarks.remove.mutationOptions({
      onSuccess: async () => {
        await invalidateCommsQueries();
        toast(t('comms.bookmarkRemovedToast'), 'success');
      },
      onError: (err) => {
        toast(errorMessage(err), 'error');
      },
    }),
  );

  const deleteAttachmentMutation = useMutation(
    orpc.projects.comms.attachments.delete.mutationOptions({
      onSuccess: async () => {
        await invalidateCommsQueries();
        toast(t('comms.attachmentDeletedToast'), 'success');
      },
      onError: (err) => {
        toast(errorMessage(err), 'error');
      },
    }),
  );

  const decisionNoteDraftMutation = useMutation(
    orpc.projects.comms.threads.decisionNoteDraft.mutationOptions({
      onSuccess: (res) => {
        setDecisionNoteDraft(res);
        setDecisionNoteTitle(res.title);
        setDecisionNoteBody(res.bodyMarkdown);
        setDecisionNoteSavedId(null);
        setDecisionNoteError(null);
        setDecisionNoteOpen(true);
      },
      onError: (err) => {
        const msg = errorMessage(err);
        setDecisionNoteError(msg);
        toast(msg, 'error');
      },
    }),
  );

  const saveDecisionNoteMutation = useMutation({
    ...orpc.notes.create.mutationOptions(),
    onSuccess: (created) => {
      setDecisionNoteSavedId(created.noteId);
      setDecisionNoteError(null);
      const notesApi = (orpc as { notes?: { key?: () => unknown[] } } | undefined)?.notes;
      void queryClient.invalidateQueries({
        queryKey: typeof notesApi?.key === 'function' ? notesApi.key() : ['notes'],
      });
      toast(t('comms.decisionNoteSavedToast'), 'success');
    },
    onError: (err) => {
      const msg = errorMessage(err);
      setDecisionNoteError(msg);
      toast(msg, 'error');
    },
  });

  const decisionNoteFallbackNotice = useMemo(() => {
    if (!decisionNoteDraft || decisionNoteDraft.source !== 'deterministic') return null;
    switch (decisionNoteDraft.fallbackReason) {
      case 'ai_off':
        return t('comms.digestFallbackAiOff');
      case 'budget_exceeded':
        return t('comms.digestFallbackBudget');
      case 'leak_refused':
        return t('comms.digestFallbackLeakRefused');
      case 'unavailable':
        return t('comms.digestFallbackUnavailable');
      default:
        return t('comms.digestFallbackAiOff');
    }
  }, [decisionNoteDraft, t]);

  let isNotesAppOn = false;
  if (decisionNoteOpen) {
    try {
      isNotesAppOn = notesInstalled();
    } catch {
      isNotesAppOn = false;
    }
  }

  useEffect(() => {
    setEditingMessageId(null);
    setConfirmDeleteMessageId(null);
    setReactionPickerMessageId(null);
    setDigestResult(null);
    setDigestTaskTitles({});
    setDigestCreatedTaskIds({});
    setCreatingDigestTaskIdx(null);
    setReplyMentionPickerOpen(false);
    setComposerPlusOpen(false);
    setSchedulePickerOpen(false);
    setScheduledPopoverOpen(false);
    setPendingReplyFiles([]);
    setAttachmentActionError(null);
    setDecisionNoteOpen(false);
    setDecisionNoteDraft(null);
    setDecisionNoteSavedId(null);
    setDecisionNoteError(null);
  }, [selectedThreadId]);

  const handleApproveDigestTask = async (idx: number, suggestion: ProjectCommsDigestSuggestedTask) => {
    if (isThreadTransitioning || !activeThread || !effectiveCanWrite || creatingDigestTaskIdx !== null) return;
    if (digestCreatedTaskIds[idx]) return;
    const rawTitle = (digestTaskTitles[idx] ?? suggestion.title).trim();
    if (!rawTitle) return;
    setCreatingDigestTaskIdx(idx);
    try {
      const sourceMsg = suggestion.sourceMessageId
        ? activeMessages.find((m) => m.id === suggestion.sourceMessageId && m.deletedAt === null && m.linkedTaskId === null)
        : undefined;
      let createdTaskId: string;
      if (sourceMsg) {
        const res = await convertToTaskMutation.mutateAsync({
          projectId,
          threadId: activeThread.id,
          messageId: sourceMsg.id,
          title: rawTitle.slice(0, PROJECT_COMMS_THREAD_TITLE_MAX),
          idempotencyKey: crypto.randomUUID(),
        });
        createdTaskId = res.taskId;
      } else {
        const res = await createDigestTaskMutation.mutateAsync({
          projectId,
          title: rawTitle.slice(0, PROJECT_COMMS_THREAD_TITLE_MAX),
          ...(suggestion.description ? { description: suggestion.description } : {}),
          priority: suggestion.priority,
          assigneePositionId: null,
          idempotencyKey: crypto.randomUUID(),
        });
        createdTaskId = res.taskId;
        toast(t('comms.digestTaskCreatedToast'), 'success');
      }
      setDigestCreatedTaskIds((prev) => ({ ...prev, [idx]: createdTaskId }));
    } catch {
      // Mutation error is surfaced via activeError below.
    } finally {
      setCreatingDigestTaskIdx(null);
    }
  };

  const digestFallbackNotice = useMemo(() => {
    if (!digestResult || digestResult.source !== 'deterministic') return null;
    switch (digestResult.fallbackReason) {
      case 'ai_off':
        return t('comms.digestFallbackAiOff');
      case 'budget_exceeded':
        return t('comms.digestFallbackBudget');
      case 'leak_refused':
        return t('comms.digestFallbackLeakRefused');
      case 'unavailable':
        return t('comms.digestFallbackUnavailable');
      default:
        return t('comms.digestFallbackAiOff');
    }
  }, [digestResult, t]);

  const markReadMutate = markReadMutation.mutate;
  const activeThreadId = activeThread?.id ?? null;
  const activeThreadLastMessageAt = activeThread?.lastMessageAt ?? null;
  const activeThreadUnreadCount = activeThread?.unreadCount ?? 0;

  useEffect(() => {
    if (!pendingScrollMessageId || !isTargetMessageMissing) return;
    setPendingScrollMessageId(null);
  }, [pendingScrollMessageId, isTargetMessageMissing]);

  useEffect(() => {
    if (commsSection !== 'discussions') return;
    if (threadDetailQuery.isPlaceholderData) return;
    if (!pendingScrollMessageId || !activeThread || activeThread.id !== selectedThreadId) return;
    if (!activeMessages.some((m) => m.id === pendingScrollMessageId)) return;
    const el = messageElementRefs.current.get(pendingScrollMessageId);
    if (!el) return;
    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({
        block: 'nearest',
        behavior: prefersReducedMotion ? 'auto' : 'smooth',
      });
    }
    highlightSeqRef.current += 1;
    setHighlightedMessage({ id: pendingScrollMessageId, seq: highlightSeqRef.current });
    setPendingScrollMessageId(null);
  }, [commsSection, threadDetailQuery.isPlaceholderData, pendingScrollMessageId, activeThread, selectedThreadId, activeMessages]);

  useEffect(() => {
    if (!highlightedMessage) return;
    const targetSeq = highlightedMessage.seq;
    const timer = setTimeout(() => {
      setHighlightedMessage((current) => (current && current.seq === targetSeq ? null : current));
    }, COMMS_MESSAGE_HIGHLIGHT_MS);
    return () => clearTimeout(timer);
  }, [highlightedMessage]);

  const highlightedMessageId = highlightedMessage?.id ?? null;

  // Auto-mark thread read when opened with unread messages.
  useEffect(() => {
    if (isThreadTransitioning || !activeThreadId || !activeThreadLastMessageAt || activeThreadUnreadCount <= 0) return;
    const key = `${activeThreadId}:${activeThreadLastMessageAt}`;
    if (markedReadKeyRef.current.has(key)) return;
    markedReadKeyRef.current.add(key);
    markReadMutate({
      projectId,
      threadId: activeThreadId,
      idempotencyKey: crypto.randomUUID(),
    });
  }, [isThreadTransitioning, activeThreadId, activeThreadLastMessageAt, activeThreadUnreadCount, projectId, markReadMutate]);

  // Auto-select the first open thread on desktop (>= lg) when none is selected.
  useEffect(() => {
    if (
      !isDesktopLg ||
      commsSection !== 'discussions' ||
      bookmarksOnly ||
      debouncedSearch.length >= 2 ||
      selectedThreadId !== null ||
      threadsQuery.isPending ||
      threadsQuery.isPlaceholderData ||
      visibleThreads.length === 0
    ) {
      return;
    }
    const firstOpen = visibleThreads.find((th) => th.status === 'open') ?? visibleThreads[0];
    if (!firstOpen) return;
    setSelectedThreadId(firstOpen.id);
    onSelectionChangeRef.current?.({
      channelId: selectedChannelId,
      threadId: firstOpen.id,
      messageId: null,
    });
  }, [
    isDesktopLg,
    commsSection,
    bookmarksOnly,
    debouncedSearch,
    selectedThreadId,
    threadsQuery.isPending,
    threadsQuery.isPlaceholderData,
    visibleThreads,
    selectedChannelId,
  ]);

  const handleBackToLatest = () => {
    setActiveWindowMessageId(null);
    setPendingScrollMessageId(null);
    setHighlightedMessage(null);
    setDismissedMissingMessageId(null);
    if (activeThread) {
      onSelectionChange?.({
        channelId: selectedChannelId ?? activeThread.channelId,
        threadId: activeThread.id,
        messageId: null,
      });
    }
  };

  const handleSelectChannel = (nextChannelId: string | null) => {
    setSelectedChannelId(nextChannelId);
    setSelectedThreadId(null);
    setPendingScrollMessageId(null);
    setActiveWindowMessageId(null);
    setDismissedMissingMessageId(null);
    setHighlightedMessage(null);
    onSelectionChange?.({ channelId: nextChannelId, threadId: null, messageId: null });
  };

  const handleSelectThread = (thread: ProjectCommsThreadItem) => {
    setSelectedThreadId(thread.id);
    setPendingScrollMessageId(null);
    setActiveWindowMessageId(null);
    setDismissedMissingMessageId(null);
    setHighlightedMessage(null);
    setEditingMessageId(null);
    setConfirmDeleteMessageId(null);
    setReactionPickerMessageId(null);
    onSelectionChange?.({ channelId: selectedChannelId ?? thread.channelId, threadId: thread.id, messageId: null });
  };

  const handleOpenCreateThread = () => {
    const defaultChannel = channels.find((c) => c.isDefault) ?? channels[0];
    setNewThreadChannelId(selectedChannelId ?? defaultChannel?.id ?? '');
    setNewThreadTitle('');
    setNewThreadBody('');
    setNewThreadMentions([]);
    setNewThreadLinkedTaskId('');
    createThreadMutation.reset();
    setCreateThreadOpen(true);
  };

  const handleToggleThreadMention = (member: ProjectMemberView) => {
    const display = memberLabel(member);
    if (newThreadMentions.includes(member.userId)) {
      setNewThreadMentions((prev) => prev.filter((id) => id !== member.userId));
      return;
    }
    const token = `@${display}`;
    setNewThreadMentions((prev) => (prev.includes(member.userId) ? prev : [...prev, member.userId]));
    setNewThreadBody((body) => (body.includes(token) ? body : `${body}${body && !body.endsWith(' ') ? ' ' : ''}${token} `));
  };

  const handleToggleReplyMention = (member: ProjectMemberView) => {
    if (!replyTargetThreadId) return;
    const display = memberLabel(member);
    const threadId = replyTargetThreadId;
    setReplyDrafts((prev) =>
      setCommsReplyDraft(prev, threadId, (draft) => {
        if (draft.mentions.includes(member.userId)) {
          return {
            ...draft,
            mentions: draft.mentions.filter((id) => id !== member.userId),
          };
        }
        const token = `@${display}`;
        const nextBody = draft.body.includes(token)
          ? draft.body
          : `${draft.body}${draft.body && !draft.body.endsWith(' ') ? ' ' : ''}${token} `;
        return {
          body: nextBody,
          mentions: [...draft.mentions, member.userId],
        };
      }),
    );
  };

  const parsedReplyScheduledIso = scheduledForLocal ? parseLocalDateTimeInputValue(scheduledForLocal) : null;
  const replyScheduleActive = Boolean(scheduledForLocal);
  const replyScheduleValid = !replyScheduleActive || isValidFutureScheduleIso(parsedReplyScheduledIso);

  const handleSendReply = async () => {
    const targetThreadId = replyTargetThreadId;
    if (!targetThreadId || !effectiveCanWrite || uploadingFiles || isThreadTransitioning) return;
    if (submittingSyncThreadsRef.current.has(targetThreadId)) return;
    const filesToUpload = [...pendingReplyFiles];
    if (filesToUpload.length > 0 && createMessageMutation.isPending) return;
    const liveDraft = getCommsReplyDraft(replyDraftsRef.current, targetThreadId);
    const trimmed = liveDraft.body.trim();
    if (!trimmed) return;
    const liveScheduled = replyScheduledByThreadRef.current[targetThreadId] ?? '';
    const liveParsedScheduledIso = liveScheduled ? parseLocalDateTimeInputValue(liveScheduled) : null;
    if (liveScheduled && !isValidFutureScheduleIso(liveParsedScheduledIso)) return;
    submittingSyncThreadsRef.current.add(targetThreadId);
    setSubmittingSyncThreads((prev) => (prev[targetThreadId] ? prev : { ...prev, [targetThreadId]: true }));
    setAttachmentActionError(null);
    try {
      const created = await createMessageMutation.mutateAsync({
        projectId,
        threadId: targetThreadId,
        body: trimmed,
        ...(liveDraft.mentions.length > 0 ? { mentions: liveDraft.mentions } : {}),
        ...(liveParsedScheduledIso ? { scheduledFor: liveParsedScheduledIso } : {}),
        idempotencyKey: crypto.randomUUID(),
      });
      if (filesToUpload.length > 0) {
        setUploadingFiles(true);
        let uploadedCount = 0;
        try {
          for (const file of filesToUpload) {
            await uploadProjectCommsAttachment(projectId, targetThreadId, created.message.id, file, slug);
            uploadedCount += 1;
            setPendingReplyFiles((prev) => prev.filter((item) => item !== file));
          }
          toast(t('comms.attachmentUploadedToast'), 'success');
        } catch (err) {
          const msg = errorMessage(err);
          setAttachmentActionError(msg);
          toast(msg, 'error');
        } finally {
          if (uploadedCount > 0) {
            await invalidateCommsQueries();
          }
          setUploadingFiles(false);
        }
      }
    } catch {
      // createMessageMutation error is surfaced via toast and activeError below.
    } finally {
      submittingSyncThreadsRef.current.delete(targetThreadId);
      setSubmittingSyncThreads((prev) => {
        if (!(targetThreadId in prev)) return prev;
        const next = { ...prev };
        delete next[targetThreadId];
        return next;
      });
    }
  };

  const handleAttachToExistingMessage = async (messageId: string, files: FileList | null) => {
    if (isThreadTransitioning || !activeThread || !effectiveCanWrite || !files || files.length === 0) return;
    setUploadingMessageId(messageId);
    setAttachmentActionError(null);
    let uploadedCount = 0;
    try {
      const list = Array.from(files).slice(0, PROJECT_COMMS_ATTACHMENTS_MAX);
      for (const file of list) {
        await uploadProjectCommsAttachment(projectId, activeThread.id, messageId, file, slug);
        uploadedCount += 1;
      }
      toast(t('comms.attachmentUploadedToast'), 'success');
    } catch (err) {
      const msg = errorMessage(err);
      setAttachmentActionError(msg);
      toast(msg, 'error');
    } finally {
      if (uploadedCount > 0) {
        await invalidateCommsQueries();
      }
      setUploadingMessageId(null);
    }
  };

  const handleCopyDecisionNote = async () => {
    const cleanTitle = decisionNoteTitle.trim();
    const cleanBody = decisionNoteBody.trim();
    const payload = cleanBody.startsWith('#') ? cleanBody : `# ${cleanTitle}\n\n${cleanBody}`;
    if (!navigator.clipboard?.writeText) {
      toast(t('comms.decisionNoteCopyUnsupported'), 'error');
      return;
    }
    try {
      await navigator.clipboard.writeText(payload);
      toast(t('comms.decisionNoteCopiedToast'), 'success');
    } catch {
      toast(t('comms.decisionNoteCopyUnsupported'), 'error');
    }
  };

  const handleSaveDecisionNote = () => {
    const cleanTitle = decisionNoteTitle.trim();
    const cleanBody = decisionNoteBody.trim();
    if (!cleanTitle || !cleanBody || !decisionNoteDraft || saveDecisionNoteMutation.isPending) return;
    setDecisionNoteError(null);
    saveDecisionNoteMutation.mutate({
      title: cleanTitle.slice(0, 200),
      body: cleanBody,
      tags: decisionNoteDraft.tags,
      visibility: 'org',
      tainted: decisionNoteDraft.tainted,
    });
  };

  const activeChannelObj = selectedChannelId
    ? channels.find((ch) => ch.id === selectedChannelId) ?? null
    : null;

  const renderLinkedTaskChip = (taskId: string, testId: string) => {
    const task = taskById.get(taskId);
    const taskKey = task?.taskKey ?? null;
    const label = task ? task.title : t('comms.linkedTaskFallback');
    const content = (
      <>
        <ProjectIcon name="checklist" className="size-3 shrink-0" />
        {taskKey && <span className="shrink-0 font-mono text-xs font-semibold">{taskKey}</span>}
        <span className="truncate">{label}</span>
      </>
    );
    if (onOpenTask && task) {
      return (
        <button
          type="button"
          onClick={() => onOpenTask(taskId)}
          data-testid={testId}
          className="inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-full border border-primary/35 bg-primary/10 px-2.5 text-xs font-medium text-primary hover:bg-primary/15 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8"
        >
          {content}
        </button>
      );
    }
    return (
      <Link
        to="/$slug/tasks/$id"
        params={{ slug, id: taskId }}
        data-testid={testId}
        className="inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-full border border-primary/35 bg-primary/10 px-2.5 text-xs font-medium text-primary hover:bg-primary/15 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8"
      >
        {content}
      </Link>
    );
  };

  const activeError =
    createChannelMutation.error ??
    updateChannelMutation.error ??
    createThreadMutation.error ??
    updateThreadMutation.error ??
    markReadMutation.error ??
    createMessageMutation.error ??
    updateScheduledMutation.error ??
    cancelScheduledMutation.error ??
    updateMessageMutation.error ??
    reactMessageMutation.error ??
    convertToTaskMutation.error ??
    digestThreadMutation.error ??
    createDigestTaskMutation.error;

  const renderScheduledPopover = () => {
    if (scheduledItems.length === 0) return null;
    return (
      <Popover open={scheduledPopoverOpen} onOpenChange={setScheduledPopoverOpen}>
        <PopoverTrigger
          type="button"
          data-testid="comms-scheduled-popover-trigger"
          className={cn(
            buttonVariants({ variant: 'ghost', size: 'sm' }),
            'min-h-11 gap-1.5 rounded-full bg-muted/60 px-2.5 text-xs font-medium text-foreground hover:bg-muted md:min-h-7',
          )}
        >
          <ProjectIcon name="clock" className="size-3.5 text-primary" />
          <span className="tabular-nums">
            {t('comms.scheduledStripHeading', { count: String(scheduledItems.length) })}
          </span>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          side="top"
          data-testid="comms-scheduled-strip"
          className="w-96 max-w-[calc(100vw-2rem)] p-0"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border px-3.5 py-2">
            <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
              <ProjectIcon name="clock" className="size-3.5 text-primary" />
              <span>{t('comms.scheduledStripHeading', { count: String(scheduledItems.length) })}</span>
            </span>
          </div>
          <ul className="max-h-72 divide-y divide-border overflow-y-auto" data-testid="comms-scheduled-list">
            {scheduledItems.map((item) => {
              const isEditingItem = editingScheduledId === item.id;
              const parsedEditIso = editingScheduledLocal ? parseLocalDateTimeInputValue(editingScheduledLocal) : null;
              const editTimeValid = isValidFutureScheduleIso(parsedEditIso);
              return (
                <li key={item.id} data-testid={`comms-scheduled-item-${item.id}`} className="space-y-2 px-3.5 py-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setScheduledPopoverOpen(false);
                        setSelectedChannelId(item.channelId);
                        setSelectedThreadId(item.threadId);
                        setPendingScrollMessageId(null);
                        setActiveWindowMessageId(null);
                        setDismissedMissingMessageId(null);
                        onSelectionChange?.({ channelId: item.channelId, threadId: item.threadId, messageId: null });
                      }}
                      className="flex min-h-11 min-w-0 items-center gap-1.5 text-left text-xs hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6"
                    >
                      <span className="text-muted-foreground">#{item.channelName}</span>
                      <span className="truncate font-medium text-foreground">{item.threadTitle}</span>
                    </button>
                    <Badge variant="outline" className="text-xs tabular-nums">
                      {t('comms.scheduledForLabel', { time: f.dateTime(item.scheduledFor) })}
                    </Badge>
                  </div>

                  {isEditingItem ? (
                    <form
                      className="space-y-2"
                      onSubmit={(event) => {
                        event.preventDefault();
                        const trimmed = editingScheduledBody.trim();
                        if (!trimmed || !parsedEditIso || !editTimeValid || updateScheduledMutation.isPending) return;
                        updateScheduledMutation.mutate({
                          projectId: item.projectId,
                          threadId: item.threadId,
                          messageId: item.id,
                          body: trimmed,
                          scheduledFor: parsedEditIso,
                          idempotencyKey: crypto.randomUUID(),
                        });
                      }}
                    >
                      <div className="space-y-1">
                        <Label htmlFor={`comms-sched-body-${item.id}`} className="sr-only">
                          {t('comms.scheduledBodyLabel')}
                        </Label>
                        <Textarea
                          id={`comms-sched-body-${item.id}`}
                          rows={2}
                          maxLength={PROJECT_COMMS_MESSAGE_BODY_MAX}
                          value={editingScheduledBody}
                          onChange={(e) => setEditingScheduledBody(e.target.value)}
                          data-testid={`comms-scheduled-edit-body-${item.id}`}
                        />
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Label htmlFor={`comms-sched-time-${item.id}`} className="text-xs text-muted-foreground">
                          {t('comms.scheduledTimeLabel')}
                        </Label>
                        <Input
                          id={`comms-sched-time-${item.id}`}
                          type="datetime-local"
                          aria-invalid={!editTimeValid}
                          value={editingScheduledLocal}
                          onChange={(e) => setEditingScheduledLocal(e.target.value)}
                          data-testid={`comms-scheduled-edit-time-${item.id}`}
                          className="w-auto max-w-full text-xs max-md:min-h-11"
                        />
                        {!editTimeValid && (
                          <span role="alert" className="text-xs text-destructive">{t('comms.scheduleInvalidHint')}</span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          type="submit"
                          size="sm"
                          loading={updateScheduledMutation.isPending}
                          disabled={!editingScheduledBody.trim() || !editTimeValid}
                          data-testid={`comms-scheduled-edit-save-${item.id}`}
                          className="min-h-11 text-xs md:min-h-7"
                        >
                          {t('comms.save')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setEditingScheduledId(null);
                            setEditingScheduledBody('');
                            setEditingScheduledLocal('');
                          }}
                          className="min-h-11 text-xs md:min-h-7"
                        >
                          {tc('cancel')}
                        </Button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <p className="line-clamp-2 whitespace-pre-wrap break-words text-xs text-foreground">{item.body}</p>
                      {effectiveCanWrite && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => {
                              setEditingScheduledId(item.id);
                              setEditingScheduledBody(item.body);
                              setEditingScheduledLocal(buildLocalDateTimeInputValue(new Date(item.scheduledFor)));
                            }}
                            data-testid={`comms-scheduled-edit-${item.id}`}
                            className="min-h-11 px-2 text-xs md:min-h-7"
                          >
                            {t('comms.scheduledEdit')}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={updateScheduledMutation.isPending}
                            onClick={() =>
                              updateScheduledMutation.mutate({
                                projectId: item.projectId,
                                threadId: item.threadId,
                                messageId: item.id,
                                sendNow: true,
                                idempotencyKey: crypto.randomUUID(),
                              })
                            }
                            data-testid={`comms-scheduled-send-now-${item.id}`}
                            className="min-h-11 px-2 text-xs md:min-h-7"
                          >
                            {t('comms.scheduledSendNow')}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            disabled={cancelScheduledMutation.isPending}
                            onClick={() =>
                              cancelScheduledMutation.mutate({
                                projectId: item.projectId,
                                threadId: item.threadId,
                                messageId: item.id,
                                idempotencyKey: crypto.randomUUID(),
                              })
                            }
                            data-testid={`comms-scheduled-cancel-${item.id}`}
                            className="min-h-11 px-2 text-xs text-muted-foreground hover:text-destructive md:min-h-7"
                          >
                            {t('comms.scheduledCancel')}
                          </Button>
                        </div>
                      )}
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        </PopoverContent>
      </Popover>
    );
  };

  return (
    <section
      aria-label={t('comms.workspaceLabel', { project: projectName })}
      data-testid="project-comms-workspace"
      className="space-y-3"
    >
      {activeError && <ErrorText>{errorMessage(activeError)}</ErrorText>}

      {/* Top mode switcher & quick actions (Discussions / Check-ins, New Poll, Post Check-in) */}
      <div className="flex flex-wrap items-center justify-between gap-2" data-testid="comms-workspace-toolbar">
        <div
          role="group"
          aria-label={t('comms.sectionSwitcherLabel')}
          className="inline-flex items-center gap-1 rounded-lg border border-border bg-card p-1"
        >
          <button
            type="button"
            aria-pressed={commsSection === 'discussions'}
            onClick={() => setCommsSection('discussions')}
            data-testid="comms-tab-discussions"
            className={cn(
              'inline-flex min-h-11 items-center gap-1.5 rounded-md px-3 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
              commsSection === 'discussions'
                ? 'bg-primary/15 text-primary'
                : 'text-muted-foreground hover:bg-muted hover:text-foreground',
            )}
          >
            <NavIcon name="comments" className="size-3.5" />
            <span>{t('comms.sectionDiscussions')}</span>
          </button>
          <button
            type="button"
            aria-pressed={commsSection === 'checkins'}
            onClick={() => setCommsSection('checkins')}
            data-testid="comms-tab-checkins"
            className={cn(
              'inline-flex min-h-11 items-center gap-1.5 rounded-md px-3 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
              commsSection === 'checkins'
                ? 'bg-primary/15 text-primary'
                : 'text-muted-foreground hover:bg-muted hover:text-foreground',
            )}
          >
            <ProjectIcon name="checklist" className="size-3.5" />
            <span>{t('comms.sectionCheckins')}</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {commsSection === 'discussions' && (!activeThread || !effectiveCanWrite) && renderScheduledPopover()}
          {effectiveCanWrite && (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={commsSection === 'discussions' && isThreadTransitioning}
                onClick={() => {
                  setPollInitialTarget(activeThread && !isThreadTransitioning ? 'thread' : 'new_thread');
                  setPollDialogOpen(true);
                }}
                data-testid="comms-new-poll-button"
                className="min-h-11 gap-1.5 text-xs md:min-h-8"
              >
                <ProjectIcon name="list" className="size-3.5" />
                <span>{t('comms.newPollButton')}</span>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setCheckinDialogOpen(true)}
                data-testid="comms-new-checkin-button"
                className="min-h-11 gap-1.5 text-xs md:min-h-8"
              >
                <ProjectIcon name="checklist" className="size-3.5" />
                <span>{t('comms.newCheckinButton')}</span>
              </Button>
            </>
          )}
        </div>
      </div>

      {commsSection === 'checkins' ? (
        <ProjectCommsCheckinPanel
          slug={slug}
          projectId={projectId}
          selectedChannelId={null}
          canWrite={effectiveCanWrite}
          tasks={tasks}
          headerSlot={
            <ProjectCommsBlockerSummaryCard
              key={`${projectId}:all`}
              slug={slug}
              projectId={projectId}
              channelId={null}
              canWrite={effectiveCanWrite}
              tasks={tasks}
              onOpenTask={onOpenTask}
            />
          }
          onOpenCompose={() => setCheckinDialogOpen(true)}
          onJumpToMessage={(target) => {
            setCommsSection('discussions');
            setSelectedChannelId(target.channelId);
            setSelectedThreadId(target.threadId);
            setPendingScrollMessageId(target.messageId);
            setActiveWindowMessageId(target.messageId);
            setDismissedMissingMessageId(null);
            onSelectionChange?.({
              channelId: target.channelId,
              threadId: target.threadId,
              messageId: target.messageId,
            });
          }}
          onConvertToTask={(item) => {
            if (convertToTaskMutation.isPending) return;
            setConvertingMessageId(item.messageId);
            convertToTaskMutation.mutate({
              projectId,
              threadId: item.threadId,
              messageId: item.messageId,
              linkThread: true,
              idempotencyKey: crypto.randomUUID(),
            });
          }}
          convertingMessageId={convertingMessageId}
          convertedTaskByMessageId={convertedTaskByMessageId}
          onOpenTask={onOpenTask}
        />
      ) : (
        <>
      <div
        data-testid="comms-3pane-shell"
        className="grid min-h-[32rem] grid-cols-1 overflow-hidden rounded-xl border border-border bg-card lg:h-[calc(100dvh-13rem)] lg:grid-cols-[220px_310px_minmax(0,1fr)] lg:grid-rows-[minmax(0,1fr)]"
      >
        {/* Pane 1: Channels sidebar */}
        <aside
          aria-label={t('comms.channelsHeading')}
          data-testid="comms-channels-pane"
          className={cn(
            'min-h-0 min-w-0 flex flex-col border-b border-border bg-muted/20 lg:border-r lg:border-b-0',
            selectedThreadId ? 'hidden lg:flex' : 'flex',
          )}
        >
          <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2.5">
            <h2 className="text-xs font-semibold tracking-wide text-foreground">{t('comms.channelsHeading')}</h2>
            {effectiveCanWrite && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  createChannelMutation.reset();
                  setNewChannelName('');
                  setNewChannelDesc('');
                  setCreateChannelOpen(true);
                }}
                data-testid="comms-new-channel-button"
                className="min-h-11 gap-1 px-2 text-xs md:min-h-7"
              >
                <ProjectIcon name="plus" className="size-3.5" />
                <span>{t('comms.newChannelShort')}</span>
              </Button>
            )}
          </div>

          <nav aria-label={t('comms.channelsNavLabel')} className="flex-1 space-y-0.5 overflow-y-auto p-2">
            <button
              type="button"
              onClick={() => handleSelectChannel(null)}
              data-testid="comms-channel-all"
              aria-current={selectedChannelId === null ? 'true' : undefined}
              className={cn(
                'flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2.5 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                selectedChannelId === null
                  ? 'bg-primary/15 font-medium text-primary'
                  : 'text-muted-foreground hover:bg-muted hover:text-foreground',
              )}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <NavIcon name="comments" className="size-3.5 shrink-0" />
                <span className="truncate">{t('comms.allChannels')}</span>
              </span>
              {unreadTotal > 0 && (
                <Badge variant="secondary" className="h-4.5 px-1.5 text-xs tabular-nums" data-testid="comms-all-unread-badge">
                  {String(unreadTotal)}
                </Badge>
              )}
            </button>

            {channelsQuery.isPending ? (
              <div className="p-2">
                <ListSkeleton rows={2} />
              </div>
            ) : channelsQuery.error ? (
              <div className="p-2">
                <LoadError
                  error={channelsQuery.error}
                  refetch={channelsQuery.refetch}
                  isFetching={channelsQuery.isFetching}
                />
              </div>
            ) : channels.length === 0 ? (
              <div
                data-testid="comms-channel-default-virtual"
                className="mt-1 rounded-md border border-dashed border-border bg-background/60 px-2.5 py-2 text-xs"
              >
                <div className="font-medium text-foreground">
                  #{PROJECT_COMMS_DEFAULT_CHANNEL_SLUG} · {PROJECT_COMMS_DEFAULT_CHANNEL_NAME}
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">{t('comms.defaultChannelAutoHint')}</p>
              </div>
            ) : (
              channels.map((ch) => {
                const isSelected = selectedChannelId === ch.id;
                return (
                  <div
                    key={ch.id}
                    className={cn(
                      'group flex items-center gap-1 rounded-md',
                      isSelected ? 'bg-primary/15' : 'hover:bg-muted',
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => handleSelectChannel(ch.id)}
                      data-testid={`comms-channel-${ch.id}`}
                      aria-current={isSelected ? 'true' : undefined}
                      className={cn(
                        'flex min-h-11 min-w-0 flex-1 items-center justify-between gap-2 rounded-md px-2.5 text-left text-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                        isSelected ? 'font-medium text-primary' : 'text-foreground',
                      )}
                    >
                      <span className="min-w-0 truncate" title={ch.description || ch.name}>
                        <span className="text-muted-foreground">#</span>
                        {ch.name}
                      </span>
                      {ch.unreadCount > 0 ? (
                        <Badge
                          variant="brand"
                          className="h-4.5 px-1.5 text-xs tabular-nums"
                          data-testid={`comms-channel-unread-${ch.id}`}
                        >
                          {String(ch.unreadCount)}
                        </Badge>
                      ) : ch.threadCount > 0 ? (
                        <span className="text-xs text-muted-foreground tabular-nums">{ch.threadCount}</span>
                      ) : null}
                    </button>
                    {effectiveCanWrite && (
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          aria-label={t('comms.channelMenuLabel', { name: ch.name })}
                          data-testid={`comms-channel-menu-${ch.id}`}
                          className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-opacity hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-7 md:min-h-0 md:min-w-0 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 data-popup-open:md:opacity-100"
                        >
                          <MoreHorizontalIcon className="size-3.5" />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem
                            onClick={() => {
                              updateChannelMutation.reset();
                              setEditingChannel(ch);
                              setEditChannelName(ch.name);
                              setEditChannelDesc(ch.description);
                            }}
                            data-testid={`comms-channel-rename-${ch.id}`}
                          >
                            {t('comms.renameChannel')}
                          </DropdownMenuItem>
                          {!ch.isDefault && (
                            <DropdownMenuItem
                              onClick={() => {
                                updateChannelMutation.mutate({
                                  projectId,
                                  channelId: ch.id,
                                  archived: true,
                                  idempotencyKey: crypto.randomUUID(),
                                });
                              }}
                              data-testid={`comms-channel-archive-${ch.id}`}
                            >
                              {t('comms.archiveChannel')}
                            </DropdownMenuItem>
                          )}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </div>
                );
              })
            )}
          </nav>
        </aside>

        {/* Pane 2: Topic Threads list */}
        <section
          aria-label={t('comms.threadsHeading')}
          data-testid="comms-threads-pane"
          className={cn(
            'min-h-0 min-w-0 flex flex-col border-b border-border lg:border-r lg:border-b-0',
            selectedThreadId ? 'hidden lg:flex' : 'flex',
          )}
        >
          <div className="space-y-2 border-b border-border px-3 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="min-w-0 truncate text-sm font-semibold text-foreground">
                {activeChannelObj ? `#${activeChannelObj.name}` : t('comms.allChannels')}
              </h2>
              {effectiveCanWrite && (
                <Button
                  type="button"
                  size="sm"
                  onClick={handleOpenCreateThread}
                  data-testid="comms-new-thread-button"
                  className="min-h-11 shrink-0 gap-1 px-2.5 text-xs md:min-h-7"
                >
                  <ProjectIcon name="plus" className="size-3.5" />
                  <span>{t('comms.newThread')}</span>
                </Button>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <Label htmlFor={`comms-search-${projectId}`} className="sr-only">
                {t('comms.searchLabel')}
              </Label>
              <Input
                id={`comms-search-${projectId}`}
                type="search"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                maxLength={PROJECT_COMMS_SEARCH_QUERY_MAX}
                placeholder={t('comms.searchPlaceholder')}
                data-testid="comms-search-input"
                className="h-9 text-xs max-md:min-h-11"
              />
              {searchInput && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setSearchInput('');
                    setDebouncedSearch('');
                  }}
                  aria-label={t('comms.searchClear')}
                  data-testid="comms-search-clear"
                  className="min-h-11 shrink-0 px-2 text-xs md:min-h-8"
                >
                  {t('comms.searchClear')}
                </Button>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <div className="min-w-0 flex-1">
                <Label htmlFor={`comms-status-select-${projectId}`} className="sr-only">
                  {t('comms.threadStatusSelectLabel')}
                </Label>
                <NativeSelect
                  id={`comms-status-select-${projectId}`}
                  size="sm"
                  value={statusFilter}
                  onChange={(e) => {
                    setStatusFilter(e.target.value as CommsThreadStatusFilter);
                    setBookmarksOnly(false);
                  }}
                  data-testid="comms-filter-status"
                  className="w-full text-xs"
                >
                  <NativeSelectOption value="open">{t('comms.filters.open')}</NativeSelectOption>
                  <NativeSelectOption value="resolved">{t('comms.filters.resolved')}</NativeSelectOption>
                  <NativeSelectOption value="all">{t('comms.filters.all')}</NativeSelectOption>
                </NativeSelect>
              </div>
              <div
                className="inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-border bg-muted/40 p-0.5"
                role="group"
                aria-label={t('comms.threadFiltersLabel')}
              >
                <button
                  type="button"
                  aria-pressed={unreadOnly}
                  onClick={() => {
                    setUnreadOnly((prev) => !prev);
                    setBookmarksOnly(false);
                  }}
                  data-testid="comms-filter-unread"
                  className={cn(
                    'inline-flex min-h-11 items-center rounded-md px-2 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6',
                    unreadOnly
                      ? 'bg-background text-primary shadow-xs'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {t('comms.filters.unread')}
                </button>
                <button
                  type="button"
                  aria-pressed={bookmarksOnly}
                  onClick={() => {
                    setBookmarksOnly((prev) => !prev);
                    setUnreadOnly(false);
                  }}
                  data-testid="comms-filter-bookmarks"
                  className={cn(
                    'inline-flex min-h-11 items-center gap-1 rounded-md px-2 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6',
                    bookmarksOnly
                      ? 'bg-background text-primary shadow-xs'
                      : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  <span>{t('comms.bookmarksFilter')}</span>
                  {bookmarkItems.length > 0 && (
                    <span className="tabular-nums" data-testid="comms-bookmarks-count">
                      ({bookmarkItems.length})
                    </span>
                  )}
                </button>
              </div>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto">
            {debouncedSearch.length >= 2 ? (
              searchQuery.isPending ? (
                <div className="p-3">
                  <ListSkeleton rows={3} />
                </div>
              ) : searchQuery.error ? (
                <div className="p-3">
                  <LoadError
                    error={searchQuery.error}
                    refetch={searchQuery.refetch}
                    isFetching={searchQuery.isFetching}
                  />
                </div>
              ) : searchHits.length === 0 ? (
                <div className="p-4" data-testid="comms-search-empty">
                  <Empty
                    compact
                    title={t('comms.searchEmpty')}
                    hint={t('comms.searchEmptyHint')}
                  />
                </div>
              ) : (
                <div data-testid="comms-search-results">
                  <p className="border-b border-border bg-muted/20 px-3 py-1.5 text-xs font-medium text-muted-foreground">
                    {t('comms.searchResultsHeading', { count: String(searchHits.length) })}
                  </p>
                  <ul className="divide-y divide-border">
                    {searchHits.map((hit) => (
                      <li key={hit.messageId}>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedChannelId(hit.channelId);
                            setSelectedThreadId(hit.threadId);
                            setPendingScrollMessageId(hit.messageId);
                            setActiveWindowMessageId(hit.messageId);
                            setDismissedMissingMessageId(null);
                            onSelectionChange?.({
                              channelId: hit.channelId,
                              threadId: hit.threadId,
                              messageId: hit.messageId,
                            });
                          }}
                          data-testid={`comms-search-hit-${hit.messageId}`}
                          className="flex min-h-11 w-full flex-col gap-1 px-3 py-2.5 text-left transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        >
                          <span className="truncate text-xs font-semibold text-foreground">{hit.threadTitle}</span>
                          <span className="line-clamp-2 text-xs text-muted-foreground">{hit.excerpt}</span>
                          <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                            <span>#{hit.channelName}</span>
                            <span aria-hidden="true">·</span>
                            <span>{hit.authorName}</span>
                            <span aria-hidden="true">·</span>
                            <time dateTime={hit.createdAt} className="tabular-nums">
                              {f.dateTime(hit.createdAt)}
                            </time>
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )
            ) : bookmarksOnly ? (
              bookmarksQuery.isPending ? (
                <div className="p-3">
                  <ListSkeleton rows={3} />
                </div>
              ) : bookmarksQuery.error ? (
                <div className="p-3">
                  <LoadError
                    error={bookmarksQuery.error}
                    refetch={bookmarksQuery.refetch}
                    isFetching={bookmarksQuery.isFetching}
                  />
                </div>
              ) : bookmarkItems.length === 0 ? (
                <div className="p-4" data-testid="comms-bookmarks-empty">
                  <Empty
                    compact
                    title={t('comms.bookmarksEmpty')}
                    hint={t('comms.bookmarksEmptyHint')}
                  />
                </div>
              ) : (
                <div data-testid="comms-bookmarks-list">
                  <p className="border-b border-border bg-muted/20 px-3 py-1.5 text-xs font-medium text-muted-foreground">
                    {t('comms.bookmarksHeading', { count: String(bookmarkItems.length) })}
                  </p>
                  <ul className="divide-y divide-border">
                    {bookmarkItems.map((bm) => (
                      <li key={bm.bookmarkId} className="flex items-start gap-1 px-2 py-2">
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedChannelId(bm.channelId);
                            setSelectedThreadId(bm.threadId);
                            setPendingScrollMessageId(bm.messageId);
                            setActiveWindowMessageId(bm.messageId);
                            setDismissedMissingMessageId(null);
                            onSelectionChange?.({
                              channelId: bm.channelId,
                              threadId: bm.threadId,
                              messageId: bm.messageId,
                            });
                          }}
                          data-testid={`comms-bookmark-item-${bm.messageId}`}
                          className="flex min-h-11 min-w-0 flex-1 flex-col gap-1 rounded-md px-1.5 py-1 text-left transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        >
                          <span className="truncate text-xs font-semibold text-foreground">{bm.threadTitle}</span>
                          <span className="line-clamp-2 text-xs text-muted-foreground">{bm.body}</span>
                          <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                            <span>#{bm.channelName}</span>
                            <span aria-hidden="true">·</span>
                            <span>{bm.authorName}</span>
                            <span aria-hidden="true">·</span>
                            <time dateTime={bm.messageCreatedAt} className="tabular-nums">
                              {f.dateTime(bm.messageCreatedAt)}
                            </time>
                          </span>
                        </button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={removeBookmarkMutation.isPending}
                          onClick={() =>
                            removeBookmarkMutation.mutate({
                              projectId: bm.projectId,
                              messageId: bm.messageId,
                              idempotencyKey: crypto.randomUUID(),
                            })
                          }
                          data-testid={`comms-bookmark-remove-${bm.messageId}`}
                          className="min-h-11 shrink-0 px-2 text-xs text-muted-foreground hover:text-destructive md:min-h-7"
                        >
                          {t('comms.bookmarkRemove')}
                        </Button>
                      </li>
                    ))}
                  </ul>
                </div>
              )
            ) : threadsQuery.isPending ? (
              <div className="p-3">
                <ListSkeleton rows={4} />
              </div>
            ) : threadsQuery.error ? (
              <div className="p-3">
                <LoadError
                  error={threadsQuery.error}
                  refetch={threadsQuery.refetch}
                  isFetching={threadsQuery.isFetching}
                />
              </div>
            ) : visibleThreads.length === 0 ? (
              <div className="p-4">
                <Empty
                  compact
                  title={unreadOnly ? t('comms.emptyUnreadThreads') : t('comms.emptyThreads')}
                  hint={unreadOnly ? t('comms.emptyUnreadThreadsHint') : t('comms.emptyThreadsHint')}
                  action={
                    effectiveCanWrite && !unreadOnly ? (
                      <Button type="button" size="sm" onClick={handleOpenCreateThread} className="min-h-11 md:min-h-8">
                        <ProjectIcon name="plus" className="size-3.5" />
                        {t('comms.newThread')}
                      </Button>
                    ) : undefined
                  }
                />
              </div>
            ) : (
              <ul className="divide-y divide-border" data-testid="comms-thread-list">
                {visibleThreads.map((thread) => {
                  const isSelected = selectedThreadId === thread.id;
                  const isUnread = thread.unreadCount > 0 && !thread.muted;
                  const linkedTask = thread.linkedTaskId ? taskById.get(thread.linkedTaskId) : undefined;
                  const cachedThreadData =
                    activeThread?.id === thread.id
                      ? { messages: activeMessages }
                      : typeof queryClient?.getQueryData === 'function'
                        ? queryClient.getQueryData<{ messages?: readonly ProjectCommsMessageItem[] }>(
                            orpc.projects.comms.threads.get.queryOptions({
                              input: {
                                projectId,
                                threadId: thread.id,
                                limit: 200,
                              },
                            }).queryKey,
                          )
                        : undefined;
                  const snippet = summarizeThreadSnippet(
                    thread,
                    cachedThreadData?.messages,
                    linkedTask,
                    t('comms.messageCount', { count: String(thread.messageCount) }),
                  );
                  const relativeLast = formatRelativeNotificationTime(thread.lastMessageAt, locale);
                  return (
                    <li key={thread.id} className="ludy-cv-row">
                      <button
                        type="button"
                        onClick={() => handleSelectThread(thread)}
                        data-testid={`comms-thread-item-${thread.id}`}
                        aria-current={isSelected ? 'true' : undefined}
                        className={cn(
                          'flex min-h-11 w-full flex-col gap-1 px-3 py-2.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                          isSelected ? 'bg-primary/10' : 'hover:bg-muted/40',
                        )}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex min-w-0 items-center gap-1.5">
                            {isUnread && (
                              <>
                                <span
                                  aria-hidden="true"
                                  className="size-2 shrink-0 rounded-full bg-primary"
                                  data-testid={`comms-thread-unread-dot-${thread.id}`}
                                />
                                <span className="sr-only">{t('comms.unreadDotLabel')}</span>
                              </>
                            )}
                            <span
                              className={cn(
                                'truncate text-sm',
                                isUnread ? 'font-semibold text-foreground' : 'font-medium text-foreground',
                              )}
                            >
                              {thread.title}
                            </span>
                          </span>
                          <RelativeTimeText
                            iso={thread.lastMessageAt}
                            relative={relativeLast}
                            absolute={f.dateTime(thread.lastMessageAt)}
                            className="shrink-0 text-xs text-muted-foreground"
                          />
                        </div>

                        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                          <span
                            data-testid={`comms-thread-snippet-${thread.id}`}
                            className="min-w-0 flex-1 truncate"
                          >
                            {snippet}
                          </span>
                          {(thread.pinned || thread.status === 'resolved' || thread.muted) && (
                            <span className="shrink-0 text-xs text-muted-foreground">
                              {thread.pinned ? t('comms.pinnedBadge') : thread.status === 'resolved' ? t('comms.resolvedBadge') : t('comms.mutedBadge')}
                            </span>
                          )}
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </section>

        {/* Pane 3: Thread detail & messages */}
        <section
          aria-label={t('comms.threadDetailHeading')}
          data-testid="comms-detail-pane"
          className={cn(
            'min-h-0 flex min-w-0 flex-col bg-background',
            selectedThreadId ? 'flex' : 'hidden lg:flex',
          )}
        >
          {!selectedThreadId ? (
            isDesktopLg && threadsQuery.isPending ? (
              <div className="p-4">
                <ListSkeleton rows={4} />
              </div>
            ) : (
              <div
                className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
                data-testid="comms-detail-empty"
              >
                <div className="max-w-sm space-y-1">
                  <p className="text-sm font-medium text-foreground">{t('comms.selectThreadPrompt')}</p>
                  <p className="text-xs text-muted-foreground">{t('comms.selectThreadHint')}</p>
                </div>
                {effectiveCanWrite && (
                  <Button type="button" size="sm" onClick={handleOpenCreateThread} className="min-h-11 md:min-h-8">
                    <ProjectIcon name="plus" className="size-3.5" />
                    <span>{t('comms.newThread')}</span>
                  </Button>
                )}
              </div>
            )
          ) : threadDetailQuery.isPending ? (
            <div className="p-4">
              <ListSkeleton rows={4} />
            </div>
          ) : threadDetailQuery.error || !activeThread ? (
            <div className="p-4">
              <LoadError
                error={threadDetailQuery.error ?? new Error(t('comms.threadNotFound'))}
                refetch={threadDetailQuery.refetch}
                isFetching={threadDetailQuery.isFetching}
              />
            </div>
          ) : (
            <>
              {/* Calm Thread header */}
              <header className="shrink-0 space-y-2 border-b border-border px-4 py-3" data-testid="comms-thread-header">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setSelectedThreadId(null);
                          setPendingScrollMessageId(null);
                          setActiveWindowMessageId(null);
                          setDismissedMissingMessageId(null);
                          onSelectionChange?.({ channelId: selectedChannelId, threadId: null, messageId: null });
                        }}
                        data-testid="comms-mobile-back"
                        className="min-h-11 gap-1 px-2 text-xs lg:hidden"
                      >
                        <ProjectIcon name="back" className="size-3.5" />
                        <span>{t('comms.backToThreads')}</span>
                      </Button>
                      <span className="text-xs font-medium text-muted-foreground">#{activeThread.channelName}</span>
                      <Badge variant={activeThread.status === 'resolved' ? 'secondary' : 'brand'}>
                        {activeThread.status === 'resolved' ? t('comms.resolvedBadge') : t('comms.openBadge')}
                      </Badge>
                      {activeThread.pinned && (
                        <Badge variant="outline">{t('comms.pinnedBadge')}</Badge>
                      )}
                    </div>
                    <h2 className="break-words text-base font-semibold text-foreground" data-testid="comms-thread-title">
                      {activeThread.title}
                    </h2>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {effectiveCanWrite && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={isThreadTransitioning || updateThreadMutation.isPending}
                        onClick={() => {
                          if (isThreadTransitioning || updateThreadMutation.isPending) return;
                          updateThreadMutation.mutate({
                            projectId,
                            threadId: activeThread.id,
                            status: activeThread.status === 'resolved' ? 'open' : 'resolved',
                            idempotencyKey: crypto.randomUUID(),
                          });
                        }}
                        data-testid="comms-thread-toggle-status"
                        className="min-h-11 text-xs md:min-h-7"
                      >
                        {activeThread.status === 'resolved' ? t('comms.reopenThread') : t('comms.resolveThread')}
                      </Button>
                    )}

                    {effectiveCanWrite && nonDeletedMessagesCount >= 1 && (
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          disabled={isThreadTransitioning}
                          aria-label={t('comms.vyMenuAriaLabel')}
                          data-testid="comms-vy-menu-trigger"
                          className={cn(
                            buttonVariants({ variant: 'outline', size: 'sm' }),
                            'min-h-11 gap-1 text-xs md:min-h-7',
                          )}
                        >
                          <ProjectIcon name="sparkles" className="size-3.5 text-primary" />
                          <span>{t('comms.vyMenuLabel')}</span>
                          <NavIcon name="expand" className="size-3 opacity-70" />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="min-w-52" data-testid="comms-vy-menu-content">
                          <DropdownMenuItem
                            disabled={isThreadTransitioning || digestThreadMutation.isPending}
                            onClick={() => {
                              if (isThreadTransitioning || digestThreadMutation.isPending) return;
                              digestThreadMutation.mutate({
                                projectId,
                                threadId: activeThread.id,
                                locale: locale === 'en' ? 'en' : 'vi',
                              });
                            }}
                            data-testid="comms-thread-digest-button"
                          >
                            {digestThreadMutation.isPending ? t('comms.digestLoading') : t('comms.digestButton')}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            disabled={isThreadTransitioning || decisionNoteDraftMutation.isPending}
                            onClick={() => {
                              if (isThreadTransitioning || decisionNoteDraftMutation.isPending) return;
                              decisionNoteDraftMutation.mutate({
                                projectId,
                                threadId: activeThread.id,
                                locale: locale === 'en' ? 'en' : 'vi',
                              });
                            }}
                            data-testid="comms-decision-note-button"
                          >
                            {decisionNoteDraftMutation.isPending
                              ? t('comms.decisionNoteLoading')
                              : t('comms.decisionNoteButton')}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}

                    <DropdownMenu>
                      <DropdownMenuTrigger
                        disabled={isThreadTransitioning}
                        aria-label={t('comms.threadActionsMenuLabel')}
                        data-testid="comms-thread-more-trigger"
                        className={cn(
                          buttonVariants({ variant: 'ghost', size: 'icon-sm' }),
                          'min-h-11 min-w-11 md:size-7 md:min-h-0 md:min-w-0',
                        )}
                      >
                        <MoreHorizontalIcon className="size-4" />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" data-testid="comms-thread-more-content">
                        {effectiveCanWrite && (
                          <DropdownMenuItem
                            disabled={isThreadTransitioning || updateThreadMutation.isPending}
                            onClick={() => {
                              if (isThreadTransitioning || updateThreadMutation.isPending) return;
                              updateThreadMutation.mutate({
                                projectId,
                                threadId: activeThread.id,
                                pinned: !activeThread.pinned,
                                idempotencyKey: crypto.randomUUID(),
                              });
                            }}
                            data-testid="comms-thread-toggle-pin"
                          >
                            {activeThread.pinned ? t('comms.unpinThread') : t('comms.pinThread')}
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuItem
                          disabled={isThreadTransitioning || markReadMutation.isPending}
                          onClick={() => {
                            if (isThreadTransitioning || markReadMutation.isPending) return;
                            const currentlyMuted = activeReadCursor?.muted ?? activeThread.muted;
                            markReadMutation.mutate({
                              projectId,
                              threadId: activeThread.id,
                              muted: !currentlyMuted,
                              idempotencyKey: crypto.randomUUID(),
                            });
                          }}
                          data-testid="comms-thread-toggle-mute"
                        >
                          {(activeReadCursor?.muted ?? activeThread.muted)
                            ? t('comms.unmuteThread')
                            : t('comms.muteThread')}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </div>

                {activeThread.linkedTaskId && (
                  <div className="flex flex-wrap items-center gap-2 pt-0.5">
                    <span className="text-xs text-muted-foreground">{t('comms.linkedTaskLabel')}:</span>
                    {renderLinkedTaskChip(activeThread.linkedTaskId, 'comms-thread-linked-task')}
                  </div>
                )}
              </header>

              {showTargetMessageMissingBanner && (
                <div
                  role="status"
                  data-testid="comms-target-message-missing-banner"
                  className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-4 py-2 text-xs text-foreground"
                >
                  <span>{t('comms.targetMessageMissingNotice')}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setDismissedMissingMessageId(requestedAroundMessageId)}
                    data-testid="comms-target-message-missing-dismiss"
                    className="min-h-11 min-w-11 shrink-0 px-2 text-xs md:min-h-8 md:min-w-0"
                  >
                    {t('comms.targetMessageMissingDismiss')}
                  </Button>
                </div>
              )}

              {isWindowedSlice && (
                <div
                  role="status"
                  data-testid="comms-windowed-banner"
                  className="flex flex-wrap items-center justify-between gap-2 border-b border-primary/25 bg-primary/10 px-4 py-2 text-xs text-foreground"
                >
                  <span className="font-medium text-foreground">{t('comms.windowedMessagesNotice')}</span>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleBackToLatest}
                    data-testid="comms-window-back-to-latest"
                    className="min-h-11 shrink-0 text-xs md:min-h-8"
                  >
                    {t('comms.windowBackToLatest')}
                  </Button>
                </div>
              )}

              {/* Chronological cardless message feed */}
              <div
                className={cn(
                  'flex-1 space-y-1 overflow-y-auto px-4 pt-4 pb-3 transition-opacity motion-reduce:transition-none',
                  isThreadTransitioning && 'opacity-70',
                )}
                data-testid="comms-messages-list"
              >
                {digestResult && digestResult.threadId === activeThread.id && (
                  <ProposalSurface
                    as="section"
                    proposed={digestResult.source === 'ai'}
                    aria-label={t('comms.digestTitle')}
                    data-testid="comms-digest-panel"
                    className="space-y-3"
                  >
                    <CoworkerAttribution
                      coworker="gm"
                      title={t('comms.digestTitle')}
                      titleAs="h3"
                      badgeLabel={
                        digestResult.source === 'ai'
                          ? t('comms.digestBadgeAi')
                          : t('comms.digestBadgeDeterministic')
                      }
                      badgeVariant={digestResult.source === 'ai' ? 'proposal' : 'secondary'}
                      badgeTestId="comms-digest-source-badge"
                      source={digestFallbackNotice}
                      sourceTestId="comms-digest-fallback-notice"
                      aside={
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          onClick={() => setDigestResult(null)}
                          data-testid="comms-digest-dismiss"
                          className="min-h-11 px-2 text-xs md:min-h-7"
                        >
                          {t('comms.digestClose')}
                        </Button>
                      }
                    />

                    <div className="space-y-1">
                      <p className="text-xs font-semibold text-foreground">{t('comms.digestSummaryLabel')}</p>
                      <p className="text-sm leading-relaxed text-foreground" data-testid="comms-digest-summary">
                        {digestResult.summary}
                      </p>
                    </div>

                    {digestResult.decisions.length > 0 && (
                      <div className="space-y-1" data-testid="comms-digest-decisions">
                        <p className="text-xs font-semibold text-foreground">{t('comms.digestDecisionsLabel')}</p>
                        <ul className="list-disc space-y-1 pl-4 text-sm text-foreground">
                          {digestResult.decisions.map((decision, idx) => (
                            <li key={`decision-${idx}`}>{decision}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {digestResult.openQuestions.length > 0 && (
                      <div className="space-y-1" data-testid="comms-digest-questions">
                        <p className="text-xs font-semibold text-foreground">{t('comms.digestQuestionsLabel')}</p>
                        <ul className="list-disc space-y-1 pl-4 text-sm text-foreground">
                          {digestResult.openQuestions.map((question, idx) => (
                            <li key={`question-${idx}`}>{question}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    <div className="space-y-2 border-t border-border pt-2.5" data-testid="comms-digest-tasks">
                      <div>
                        <p className="text-xs font-semibold text-foreground">{t('comms.digestTasksLabel')}</p>
                        <p className="text-xs text-muted-foreground">{t('comms.digestTasksHint')}</p>
                      </div>

                      {digestResult.suggestedTasks.length === 0 ? (
                        <p className="text-xs text-muted-foreground">{t('comms.digestNoTasks')}</p>
                      ) : (
                        <ul className="space-y-2">
                          {digestResult.suggestedTasks.map((item, idx) => {
                            const createdTaskId = digestCreatedTaskIds[idx];
                            const inputId = `comms-digest-task-title-${idx}`;
                            const editedTitle = digestTaskTitles[idx] ?? item.title;
                            const isCreating = creatingDigestTaskIdx === idx;
                            return (
                              <li
                                key={`digest-task-${idx}`}
                                data-testid={`comms-digest-task-${idx}`}
                                className="space-y-2 rounded-lg border border-border bg-card p-2.5"
                              >
                                <div className="flex flex-wrap items-center gap-2">
                                  <Label htmlFor={inputId} className="sr-only">
                                    {t('comms.digestTaskTitleLabel', { index: String(idx + 1) })}
                                  </Label>
                                  <Input
                                    id={inputId}
                                    type="text"
                                    maxLength={PROJECT_COMMS_THREAD_TITLE_MAX}
                                    disabled={Boolean(createdTaskId) || isCreating}
                                    value={editedTitle}
                                    onChange={(e) =>
                                      setDigestTaskTitles((prev) => ({ ...prev, [idx]: e.target.value }))
                                    }
                                    data-testid={`comms-digest-task-title-${idx}`}
                                    className="min-w-44 flex-1 text-sm"
                                  />
                                  <Badge variant="outline" className="shrink-0 text-xs">
                                    {t(`comms.digestPriority.${item.priority}`)}
                                  </Badge>
                                  {createdTaskId ? (
                                    <div className="flex items-center gap-1.5">
                                      <Badge variant="secondary" data-testid={`comms-digest-created-badge-${idx}`}>
                                        {t('comms.digestCreatedBadge')}
                                      </Badge>
                                      {renderLinkedTaskChip(createdTaskId, `comms-digest-created-task-${idx}`)}
                                    </div>
                                  ) : (
                                    <Button
                                      type="button"
                                      size="sm"
                                      disabled={
                                        isThreadTransitioning ||
                                        !effectiveCanWrite ||
                                        !editedTitle.trim() ||
                                        creatingDigestTaskIdx !== null
                                      }
                                      loading={isCreating}
                                      onClick={() => void handleApproveDigestTask(idx, item)}
                                      data-testid={`comms-digest-create-task-${idx}`}
                                      className="min-h-11 shrink-0 text-xs md:min-h-8"
                                    >
                                      {t('comms.digestCreateTask')}
                                    </Button>
                                  )}
                                </div>
                                {item.description && (
                                  <p className="text-xs text-muted-foreground">{item.description}</p>
                                )}
                                <p className="text-xs text-muted-foreground">{item.rationale}</p>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </div>
                  </ProposalSurface>
                )}
                {activeMessages.map((msg: ProjectCommsMessageItem) => {
                  const author = msg.authorUserId ? memberById.get(msg.authorUserId) : undefined;
                  const authorName = author ? memberLabel(author) : t('comms.unknownAuthor');
                  const isStructuredMessage = Boolean(msg.poll || msg.checkin);
                  const canModify =
                    effectiveCanWrite &&
                    msg.deletedAt === null &&
                    (msg.authorUserId === currentUserId || isOrgAdmin);
                  const canEditText = canModify && !isStructuredMessage;
                  const isEditing = editingMessageId === msg.id;
                  const reactionEntries = Object.entries(msg.reactions);
                  const mentionedNames = msg.mentions
                    .map((uid) => {
                      const m = memberById.get(uid);
                      return m ? memberLabel(m) : '';
                    })
                    .filter(Boolean);

                  const isHighlighted = highlightedMessageId === msg.id;
                  const isPublished = !msg.scheduledFor || msg.publishedAt !== null;
                  const effectiveLinkedTaskId = msg.linkedTaskId ?? convertedTaskByMessageId[msg.id] ?? null;
                  const isBookmarked = msg.bookmarked === true || bookmarkedMessageIds.has(msg.id);
                  const msgTimestamp = msg.publishedAt ?? msg.createdAt;
                  const relativeMsgTime = formatRelativeNotificationTime(msgTimestamp, locale);
                  const isOptimisticSyncing = isOptimisticCommsMessageId(msg.id);
                  const showActionBar =
                    msg.deletedAt === null && !isEditing && !isOptimisticSyncing && !isThreadTransitioning;
                  const keepActionBarVisible =
                    reactionPickerMessageId === msg.id ||
                    confirmDeleteMessageId === msg.id ||
                    convertingMessageId === msg.id ||
                    uploadingMessageId === msg.id;

                  return (
                    <article
                      key={msg.id}
                      ref={(node) => {
                        if (node) messageElementRefs.current.set(msg.id, node);
                        else messageElementRefs.current.delete(msg.id);
                      }}
                      data-testid={`comms-message-${msg.id}`}
                      data-comms-message-id={isOptimisticSyncing ? undefined : msg.id}
                      data-optimistic-message-id={isOptimisticSyncing ? msg.id : undefined}
                      data-optimistic={isOptimisticSyncing ? 'true' : undefined}
                      data-highlighted={isHighlighted ? 'true' : undefined}
                      className={cn(
                        'ludy-cv-message group relative scroll-mt-20 rounded-lg px-3 py-2.5 transition-colors motion-reduce:transition-none',
                        isHighlighted
                          ? 'bg-primary/10 ring-2 ring-primary ring-inset'
                          : 'hover:bg-muted/30',
                        isOptimisticSyncing && 'opacity-75',
                      )}
                    >
                      <div className="flex items-start gap-2.5">
                        <div
                          aria-hidden="true"
                          className="flex size-8 shrink-0 items-center justify-center rounded-full bg-primary/15 text-xs font-semibold text-primary"
                        >
                          {memberInitials(authorName)}
                        </div>
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-1.5 text-xs">
                            <span className="font-semibold text-foreground">{authorName}</span>
                            <RelativeTimeText
                              iso={msgTimestamp}
                              relative={relativeMsgTime}
                              absolute={f.dateTime(msgTimestamp)}
                              className="text-muted-foreground"
                            />
                            {isOptimisticSyncing && (
                              <span
                                data-testid="comms-message-syncing"
                                aria-live="polite"
                                className="text-xs text-muted-foreground"
                              >
                                {t('comms.sendingLabel')}
                              </span>
                            )}
                            {msg.editedAt && !msg.deletedAt && (
                              <span className="text-muted-foreground">({t('comms.editedLabel')})</span>
                            )}
                          </div>

                          {msg.deletedAt ? (
                            <p
                              data-testid={`comms-message-deleted-${msg.id}`}
                              className="text-sm italic text-muted-foreground"
                            >
                              {t('comms.deletedMessagePlaceholder')}
                            </p>
                          ) : isEditing ? (
                            <form
                              className="space-y-2"
                              onSubmit={(event) => {
                                event.preventDefault();
                                const trimmed = editingMessageBody.trim();
                                if (isThreadTransitioning || !trimmed || updateMessageMutation.isPending) return;
                                updateMessageMutation.mutate({
                                  projectId,
                                  threadId: activeThread.id,
                                  messageId: msg.id,
                                  body: trimmed,
                                  idempotencyKey: crypto.randomUUID(),
                                });
                              }}
                            >
                              <Label htmlFor={`comms-edit-body-${msg.id}`} className="sr-only">
                                {t('comms.editMessageLabel')}
                              </Label>
                              <Textarea
                                id={`comms-edit-body-${msg.id}`}
                                rows={3}
                                maxLength={PROJECT_COMMS_MESSAGE_BODY_MAX}
                                value={editingMessageBody}
                                onChange={(e) => setEditingMessageBody(e.target.value)}
                                data-testid={`comms-message-edit-input-${msg.id}`}
                              />
                              <div className="flex items-center gap-2">
                                <Button
                                  type="submit"
                                  size="sm"
                                  loading={updateMessageMutation.isPending}
                                  disabled={isThreadTransitioning || !editingMessageBody.trim()}
                                  data-testid={`comms-message-edit-save-${msg.id}`}
                                  className="min-h-11 md:min-h-7"
                                >
                                  {t('comms.save')}
                                </Button>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  onClick={() => {
                                    setEditingMessageId(null);
                                    setEditingMessageBody('');
                                  }}
                                  className="min-h-11 md:min-h-7"
                                >
                                  {tc('cancel')}
                                </Button>
                              </div>
                            </form>
                          ) : msg.poll ? (
                            <ProjectCommsPollCard
                              projectId={projectId}
                              threadId={activeThread.id}
                              messageId={msg.id}
                              authorUserId={msg.authorUserId}
                              poll={msg.poll}
                              currentUserId={currentUserId}
                              canWrite={effectiveCanWrite && !isThreadTransitioning}
                              canManageProject={effectiveCanManageProject && !isThreadTransitioning}
                            />
                          ) : msg.checkin ? (
                            <ProjectCommsCheckinMessageCard
                              messageId={msg.id}
                              checkin={msg.checkin}
                            />
                          ) : (
                            <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
                              {splitCommsMentions(msg.body, mentionedNames).map((seg, idx) =>
                                seg.isMention ? (
                                  <span
                                    key={`${msg.id}-seg-${idx}`}
                                    className="rounded bg-primary/15 px-1 font-medium text-primary"
                                  >
                                    {seg.text}
                                  </span>
                                ) : (
                                  <span key={`${msg.id}-seg-${idx}`}>{seg.text}</span>
                                ),
                              )}
                            </p>
                          )}

                          {msg.deletedAt === null && msg.attachments && msg.attachments.length > 0 && (
                            <div
                              className="space-y-1.5 pt-1"
                              data-testid={`comms-message-attachments-${msg.id}`}
                            >
                              {msg.attachments.map((att) => {
                                const canDeleteAtt =
                                  effectiveCanWrite &&
                                  (att.uploadedBy === currentUserId ||
                                    msg.authorUserId === currentUserId ||
                                    isOrgAdmin);
                                return (
                                  <CommsAttachmentCard
                                    key={att.id}
                                    attachment={att}
                                    slug={slug}
                                    canDelete={canDeleteAtt && !isThreadTransitioning}
                                    deleting={deleteAttachmentMutation.isPending}
                                    onDelete={() =>
                                      deleteAttachmentMutation.mutate({
                                        projectId,
                                        threadId: activeThread.id,
                                        attachmentId: att.id,
                                        idempotencyKey: crypto.randomUUID(),
                                      })
                                    }
                                    downloadLabel={t('comms.attachmentDownload')}
                                    deleteLabel={t('comms.attachmentDelete')}
                                    imageAlt={t('comms.attachmentImagePreviewAlt', { name: att.filename })}
                                  />
                                );
                              })}
                            </div>
                          )}

                          {msg.deletedAt === null &&
                            (reactionEntries.length > 0 ||
                              effectiveLinkedTaskId !== null ||
                              reactionPickerMessageId === msg.id) && (
                              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                                {reactionEntries.map(([emoji, users]) => {
                                  const reacted = currentUserId !== null && users.includes(currentUserId);
                                  const isPopping = poppedReactionKey === `${msg.id}:${emoji}`;
                                  const isReactionPending = Boolean(pendingReactionKeys[`${msg.id}:${emoji}`]);
                                  return (
                                    <button
                                      key={emoji}
                                      type="button"
                                      disabled={!effectiveCanWrite || isThreadTransitioning || isReactionPending}
                                      aria-pressed={reacted}
                                      data-popping={isPopping ? 'true' : undefined}
                                      onClick={() => handleReactMessage(activeThread.id, msg.id, emoji)}
                                      data-testid={`comms-reaction-${msg.id}-${emoji}`}
                                      className={cn(
                                        'inline-flex min-h-11 items-center gap-1 rounded-full border px-2 text-xs tabular-nums transition-colors motion-safe:transition-transform motion-safe:active:scale-95 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60 md:min-h-7',
                                        isPopping && 'ludy-reaction-pop',
                                        reacted
                                          ? 'border-primary/40 bg-primary/15 font-medium text-primary'
                                          : 'border-border bg-muted/30 text-foreground hover:bg-muted',
                                      )}
                                    >
                                      <span>{emoji}</span>
                                      <span>{users.length}</span>
                                    </button>
                                  );
                                })}

                                {effectiveCanWrite && reactionPickerMessageId === msg.id && (
                                  <div
                                    role="group"
                                    aria-label={t('comms.quickReactionsLabel')}
                                    className="inline-flex items-center gap-0.5 rounded-full border border-border bg-background px-1"
                                  >
                                    {COMMS_QUICK_REACTIONS.map((emoji) => {
                                      const isReactionPending = Boolean(pendingReactionKeys[`${msg.id}:${emoji}`]);
                                      return (
                                        <button
                                          key={emoji}
                                          type="button"
                                          disabled={!effectiveCanWrite || isThreadTransitioning || isReactionPending}
                                          onClick={() => handleReactMessage(activeThread.id, msg.id, emoji)}
                                          data-testid={`comms-quick-react-${msg.id}-${emoji}`}
                                          className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-full text-sm transition-transform hover:bg-muted motion-safe:active:scale-95 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60 md:size-7 md:min-h-0 md:min-w-0"
                                        >
                                          {emoji}
                                        </button>
                                      );
                                    })}
                                  </div>
                                )}

                                {effectiveLinkedTaskId &&
                                  renderLinkedTaskChip(effectiveLinkedTaskId, `comms-message-linked-task-${msg.id}`)}
                              </div>
                            )}

                          {showActionBar && (
                            <div
                              role="toolbar"
                              aria-label={t('comms.messageActionsLabel')}
                              data-testid={`comms-message-actions-${msg.id}`}
                              className={cn(
                                'mt-1.5 flex flex-wrap items-center gap-0.5 transition-opacity motion-reduce:transition-none',
                                'md:absolute md:top-1 md:right-2 md:z-10 md:mt-0 md:rounded-lg md:border md:border-border md:bg-popover/95 md:px-1 md:py-0.5 md:shadow-sm',
                                keepActionBarVisible
                                  ? 'md:opacity-100'
                                  : 'md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100',
                              )}
                            >
                              {effectiveCanWrite && (
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <button
                                        type="button"
                                        aria-label={t('comms.addReaction')}
                                        aria-expanded={reactionPickerMessageId === msg.id}
                                        onClick={() =>
                                          setReactionPickerMessageId((prev) => (prev === msg.id ? null : msg.id))
                                        }
                                        data-testid={`comms-react-toggle-${msg.id}`}
                                        className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-7 md:min-h-0 md:min-w-0"
                                      >
                                        <SmilePlusIcon className="size-3.5" />
                                      </button>
                                    }
                                  />
                                  <TooltipContent>{t('comms.addReaction')}</TooltipContent>
                                </Tooltip>
                              )}

                              {!effectiveLinkedTaskId && effectiveCanWrite && isPublished && (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  loading={convertingMessageId === msg.id}
                                  disabled={isThreadTransitioning || convertToTaskMutation.isPending}
                                  onClick={() => {
                                    if (isThreadTransitioning || convertToTaskMutation.isPending) return;
                                    setConvertingMessageId(msg.id);
                                    convertToTaskMutation.mutate({
                                      projectId,
                                      threadId: activeThread.id,
                                      messageId: msg.id,
                                      linkThread: true,
                                      idempotencyKey: crypto.randomUUID(),
                                    });
                                  }}
                                  data-testid={`comms-convert-task-${msg.id}`}
                                  className="min-h-11 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground md:min-h-7"
                                >
                                  <ProjectIcon name="checklist" className="size-3.5" />
                                  <span>{t('comms.convertToTask')}</span>
                                </Button>
                              )}

                              <Tooltip>
                                <TooltipTrigger
                                  render={
                                    <button
                                      type="button"
                                      aria-pressed={isBookmarked}
                                      aria-label={isBookmarked ? t('comms.bookmarkRemove') : t('comms.bookmarkAdd')}
                                      disabled={
                                        isThreadTransitioning ||
                                        addBookmarkMutation.isPending ||
                                        removeBookmarkMutation.isPending
                                      }
                                      onClick={() => {
                                        if (isThreadTransitioning) return;
                                        if (isBookmarked) {
                                          removeBookmarkMutation.mutate({
                                            projectId,
                                            messageId: msg.id,
                                            idempotencyKey: crypto.randomUUID(),
                                          });
                                        } else {
                                          addBookmarkMutation.mutate({
                                            projectId,
                                            threadId: activeThread.id,
                                            messageId: msg.id,
                                            idempotencyKey: crypto.randomUUID(),
                                          });
                                        }
                                      }}
                                      data-testid={`comms-bookmark-toggle-${msg.id}`}
                                      className={cn(
                                        'inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-7 md:min-h-0 md:min-w-0',
                                        isBookmarked
                                          ? 'bg-primary/15 text-primary'
                                          : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                                      )}
                                    >
                                      <ProjectIcon name="flag" className="size-3.5" />
                                    </button>
                                  }
                                />
                                <TooltipContent>
                                  {isBookmarked ? t('comms.bookmarkRemove') : t('comms.bookmarkAdd')}
                                </TooltipContent>
                              </Tooltip>

                              {canModify && (
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <label
                                        className="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-md text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-within:ring-2 focus-within:ring-ring md:size-7 md:min-h-0 md:min-w-0"
                                      >
                                        <ProjectIcon name="paperclip" className="size-3.5" />
                                        <span className="sr-only">{t('comms.attachToMessageButton')}</span>
                                        <input
                                          type="file"
                                          multiple
                                          aria-label={t('comms.attachToMessageButton')}
                                          disabled={isThreadTransitioning || uploadingMessageId === msg.id}
                                          onChange={(e) => {
                                            void handleAttachToExistingMessage(msg.id, e.target.files);
                                            e.target.value = '';
                                          }}
                                          data-testid={`comms-message-file-input-${msg.id}`}
                                          className="sr-only"
                                        />
                                      </label>
                                    }
                                  />
                                  <TooltipContent>{t('comms.attachToMessageButton')}</TooltipContent>
                                </Tooltip>
                              )}

                              {canModify && canEditText && (
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <button
                                        type="button"
                                        aria-label={t('comms.editMessage')}
                                        onClick={() => {
                                          setEditingMessageId(msg.id);
                                          setEditingMessageBody(msg.body);
                                          setConfirmDeleteMessageId(null);
                                        }}
                                        data-testid={`comms-message-edit-${msg.id}`}
                                        className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-7 md:min-h-0 md:min-w-0"
                                      >
                                        <ProjectIcon name="edit" className="size-3.5" />
                                      </button>
                                    }
                                  />
                                  <TooltipContent>{t('comms.editMessage')}</TooltipContent>
                                </Tooltip>
                              )}

                              {canModify &&
                                (confirmDeleteMessageId === msg.id ? (
                                  <div className="flex items-center gap-1 pl-1">
                                    <Button
                                      type="button"
                                      variant="destructive"
                                      size="sm"
                                      disabled={isThreadTransitioning || updateMessageMutation.isPending}
                                      onClick={() => {
                                        if (isThreadTransitioning || updateMessageMutation.isPending) return;
                                        updateMessageMutation.mutate({
                                          projectId,
                                          threadId: activeThread.id,
                                          messageId: msg.id,
                                          delete: true,
                                          idempotencyKey: crypto.randomUUID(),
                                        });
                                      }}
                                      data-testid={`comms-message-confirm-delete-${msg.id}`}
                                      className="min-h-11 px-2 text-xs md:min-h-7"
                                    >
                                      {t('comms.confirmDeleteMessage')}
                                    </Button>
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="sm"
                                      onClick={() => setConfirmDeleteMessageId(null)}
                                      className="min-h-11 px-2 text-xs md:min-h-7"
                                    >
                                      {tc('cancel')}
                                    </Button>
                                  </div>
                                ) : (
                                  <Tooltip>
                                    <TooltipTrigger
                                      render={
                                        <button
                                          type="button"
                                          aria-label={t('comms.deleteMessage')}
                                          onClick={() => setConfirmDeleteMessageId(msg.id)}
                                          data-testid={`comms-message-delete-${msg.id}`}
                                          className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-7 md:min-h-0 md:min-w-0"
                                        >
                                          <ProjectIcon name="trash" className="size-3.5" />
                                        </button>
                                      }
                                    />
                                    <TooltipContent>{t('comms.deleteMessage')}</TooltipContent>
                                  </Tooltip>
                                ))}
                            </div>
                          )}
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>

              {/* Compact + Composer pinned at bottom */}
              <div className="shrink-0 border-t border-border bg-muted/10 p-3" data-testid="comms-reply-composer">
                {effectiveCanWrite ? (
                  <form
                    className="space-y-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void handleSendReply();
                    }}
                  >
                    <input
                      ref={replyFileInputRef}
                      type="file"
                      multiple
                      tabIndex={-1}
                      aria-label={t('comms.attachFilesButton')}
                      onChange={(e) => {
                        const picked = Array.from(e.target.files ?? []);
                        if (picked.length > 0) {
                          setPendingReplyFiles((prev) =>
                            [...prev, ...picked].slice(0, PROJECT_COMMS_ATTACHMENTS_MAX),
                          );
                        }
                        e.target.value = '';
                      }}
                      data-testid="comms-reply-file-input"
                      className="sr-only"
                    />
                    {replyMentionPickerOpen && (
                      <MentionPickerBar
                        members={mentionableMembers}
                        selectedIds={replyMentions}
                        onToggle={handleToggleReplyMention}
                        label={t('comms.mentionMembersLabel')}
                        emptyLabel={t('comms.noOtherMembers')}
                        idPrefix="comms-reply"
                      />
                    )}
                    {schedulePickerOpen && (
                      <div
                        role="group"
                        aria-label={t('comms.schedulePickerLabel')}
                        data-testid="comms-schedule-picker"
                        className="space-y-2 rounded-lg border border-border bg-background p-2.5"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              setThreadScheduledForLocal(
                                replyTargetThreadId,
                                buildLocalDateTimeInputValue(computeTomorrowMorningAt830()),
                              )
                            }
                            data-testid="comms-schedule-preset-tomorrow"
                            className="min-h-11 px-2.5 text-xs md:min-h-7"
                          >
                            {t('comms.schedulePresetTomorrow')}
                          </Button>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() =>
                              setThreadScheduledForLocal(
                                replyTargetThreadId,
                                buildLocalDateTimeInputValue(computeNextMondayMorningAt830()),
                              )
                            }
                            data-testid="comms-schedule-preset-monday"
                            className="min-h-11 px-2.5 text-xs md:min-h-7"
                          >
                            {t('comms.schedulePresetMonday')}
                          </Button>
                          {scheduledForLocal && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => setThreadScheduledForLocal(replyTargetThreadId, '')}
                              data-testid="comms-schedule-clear"
                              className="min-h-11 px-2 text-xs text-muted-foreground md:min-h-7"
                            >
                              {t('comms.scheduleClear')}
                            </Button>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Label
                            htmlFor={`comms-schedule-input-${replyTargetThreadId ?? activeThread.id}`}
                            className="text-xs text-muted-foreground"
                          >
                            {t('comms.scheduleCustomLabel')}
                          </Label>
                          <Input
                            id={`comms-schedule-input-${replyTargetThreadId ?? activeThread.id}`}
                            type="datetime-local"
                            aria-invalid={replyScheduleActive && !replyScheduleValid}
                            value={scheduledForLocal}
                            onChange={(e) => setThreadScheduledForLocal(replyTargetThreadId, e.target.value)}
                            data-testid="comms-schedule-datetime-input"
                            className="w-auto max-w-full text-xs max-md:min-h-11"
                          />
                          {replyScheduleActive && !replyScheduleValid && (
                            <span role="alert" className="text-xs text-destructive" data-testid="comms-schedule-invalid-hint">
                              {t('comms.scheduleInvalidHint')}
                            </span>
                          )}
                        </div>
                      </div>
                    )}
                    {pendingReplyFiles.length > 0 && (
                      <div
                        className="space-y-1.5 rounded-lg border border-border bg-background p-2"
                        data-testid="comms-pending-attachments"
                      >
                        <p className="text-xs font-medium text-muted-foreground">
                          {t('comms.attachmentsPendingLabel', { count: String(pendingReplyFiles.length) })}
                        </p>
                        <div className="flex flex-wrap gap-1.5">
                          {pendingReplyFiles.map((file, idx) => (
                            <span
                              key={`${file.name}-${file.size}-${idx}`}
                              className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/40 px-2 py-0.5 text-xs text-foreground"
                            >
                              <ProjectIcon name="paperclip" className="size-3 text-muted-foreground" />
                              <span className="max-w-44 truncate">{file.name}</span>
                              <button
                                type="button"
                                onClick={() =>
                                  setPendingReplyFiles((prev) => prev.filter((_, fileIdx) => fileIdx !== idx))
                                }
                                aria-label={t('comms.attachmentRemovePending', { name: file.name })}
                                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-full text-muted-foreground hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-5 md:min-h-0 md:min-w-0"
                              >
                                <ProjectIcon name="remove" className="size-3" />
                              </button>
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                    {attachmentActionError && <ErrorText>{attachmentActionError}</ErrorText>}
                    <div className="rounded-xl border border-field-border bg-background shadow-xs focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/30">
                      <Label htmlFor={`comms-reply-input-${replyTargetThreadId ?? activeThread.id}`} className="sr-only">
                        {t('comms.replyLabel')}
                      </Label>
                      <Textarea
                        id={`comms-reply-input-${replyTargetThreadId ?? activeThread.id}`}
                        rows={2}
                        maxLength={PROJECT_COMMS_MESSAGE_BODY_MAX}
                        placeholder={t('comms.replyPlaceholder')}
                        aria-keyshortcuts="Control+Enter Meta+Enter"
                        value={replyBody}
                        onChange={(e) => {
                          if (!replyTargetThreadId) return;
                          const nextValue = e.target.value;
                          setReplyDrafts((prev) =>
                            setCommsReplyDraft(prev, replyTargetThreadId, (draft) => ({ ...draft, body: nextValue })),
                          );
                        }}
                        onKeyDown={(e) => {
                          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                            e.preventDefault();
                            void handleSendReply();
                          }
                        }}
                        data-testid="comms-reply-input"
                        className="min-h-[2.75rem] resize-none border-0 bg-transparent px-3 pt-2.5 pb-1 text-sm shadow-none focus-visible:ring-0"
                      />
                      <div className="flex flex-wrap items-center justify-between gap-1.5 px-2 pt-1 pb-2">
                        <div className="flex flex-wrap items-center gap-1">
                          <Popover open={composerPlusOpen} onOpenChange={setComposerPlusOpen}>
                            <PopoverTrigger
                              type="button"
                              aria-label={t('comms.composerMoreActionsLabel')}
                              data-testid="comms-composer-plus-trigger"
                              className={cn(
                                buttonVariants({ variant: 'ghost', size: 'icon-sm' }),
                                'min-h-11 min-w-11 rounded-lg text-muted-foreground hover:text-foreground md:size-7 md:min-h-0 md:min-w-0',
                              )}
                            >
                              <ProjectIcon name="plus" className="size-4" />
                            </PopoverTrigger>
                            <PopoverContent
                              align="start"
                              side="top"
                              data-testid="comms-composer-plus-popover"
                              className="w-56 p-1.5"
                            >
                              <div
                                role="group"
                                aria-label={t('comms.composerMoreActionsLabel')}
                                className="flex flex-col gap-0.5"
                              >
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => {
                                    setComposerPlusOpen(false);
                                    replyFileInputRef.current?.click();
                                  }}
                                  data-testid="comms-reply-attach-button"
                                  className="min-h-11 w-full justify-start gap-2 px-2.5 text-xs font-normal md:min-h-8"
                                >
                                  <ProjectIcon name="paperclip" className="size-3.5 text-muted-foreground" />
                                  <span>{t('comms.attachFilesButton')}</span>
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  disabled={isThreadTransitioning}
                                  onClick={() => {
                                    if (isThreadTransitioning) return;
                                    setComposerPlusOpen(false);
                                    setPollInitialTarget('thread');
                                    setPollDialogOpen(true);
                                  }}
                                  data-testid="comms-reply-poll-button"
                                  className="min-h-11 w-full justify-start gap-2 px-2.5 text-xs font-normal md:min-h-8"
                                >
                                  <ProjectIcon name="list" className="size-3.5 text-muted-foreground" />
                                  <span>{t('comms.newPollButton')}</span>
                                </Button>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  aria-expanded={schedulePickerOpen}
                                  onClick={() => {
                                    setComposerPlusOpen(false);
                                    setSchedulePickerOpen((prev) => !prev);
                                  }}
                                  data-testid="comms-schedule-toggle"
                                  className="min-h-11 w-full justify-start gap-2 px-2.5 text-xs font-normal md:min-h-8"
                                >
                                  <ProjectIcon name="clock" className="size-3.5 text-muted-foreground" />
                                  <span>
                                    {parsedReplyScheduledIso
                                      ? f.dateTime(parsedReplyScheduledIso)
                                      : t('comms.scheduleButton')}
                                  </span>
                                </Button>
                              </div>
                            </PopoverContent>
                          </Popover>

                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  variant={replyMentionPickerOpen || replyMentions.length > 0 ? 'secondary' : 'ghost'}
                                  size="sm"
                                  aria-label={t('comms.mentionButton')}
                                  aria-expanded={replyMentionPickerOpen}
                                  onClick={() => setReplyMentionPickerOpen((prev) => !prev)}
                                  data-testid="comms-reply-mention-toggle"
                                  className="min-h-11 min-w-11 gap-0.5 rounded-lg px-2 text-xs md:size-auto md:min-h-7 md:min-w-7"
                                >
                                  <span aria-hidden="true" className="text-sm leading-none font-semibold">@</span>
                                  {replyMentions.length > 0 && (
                                    <span className="tabular-nums">{replyMentions.length}</span>
                                  )}
                                </Button>
                              }
                            />
                            <TooltipContent>{t('comms.mentionButton')}</TooltipContent>
                          </Tooltip>

                          {parsedReplyScheduledIso && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-xs text-primary">
                              <ProjectIcon name="clock" className="size-3" />
                              <span className="tabular-nums">{f.dateTime(parsedReplyScheduledIso)}</span>
                              <button
                                type="button"
                                aria-label={t('comms.scheduleClear')}
                                onClick={() => setThreadScheduledForLocal(replyTargetThreadId, '')}
                                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-full hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-4 md:min-h-0 md:min-w-0"
                              >
                                <ProjectIcon name="remove" className="size-2.5" />
                              </button>
                            </span>
                          )}

                          {renderScheduledPopover()}
                        </div>

                        <Button
                          type="submit"
                          size="sm"
                          loading={
                            uploadingFiles ||
                            Boolean(replyTargetThreadId && submittingSyncThreads[replyTargetThreadId]) ||
                            (pendingReplyFiles.length > 0 && createMessageMutation.isPending)
                          }
                          disabled={
                            !replyBody.trim() ||
                            !replyScheduleValid ||
                            uploadingFiles ||
                            isThreadTransitioning ||
                            Boolean(replyTargetThreadId && submittingSyncThreads[replyTargetThreadId]) ||
                            (pendingReplyFiles.length > 0 && createMessageMutation.isPending)
                          }
                          data-testid="comms-reply-submit"
                          className="min-h-11 px-4 text-xs md:min-h-7"
                        >
                          {replyScheduleActive ? t('comms.scheduleSubmit') : t('comms.sendReply')}
                        </Button>
                      </div>
                    </div>
                  </form>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {projectArchived ? t('comms.archivedReadOnlyHint') : t('comms.readOnlyHint')}
                  </p>
                )}
              </div>
            </>
          )}
        </section>
      </div>
        </>
      )}

      {/* Create Quick Poll Dialog */}
      <ProjectCommsPollDialog
        open={pollDialogOpen}
        onOpenChange={setPollDialogOpen}
        projectId={projectId}
        channels={channels}
        defaultChannelId={selectedChannelId}
        activeThreadId={isThreadTransitioning ? null : activeThread?.id ?? null}
        activeThreadTitle={isThreadTransitioning ? null : activeThread?.title ?? null}
        initialPostTarget={pollInitialTarget}
        onCreated={(res) => {
          setCommsSection('discussions');
          setSelectedChannelId(res.channelId);
          setSelectedThreadId(res.threadId);
          setPendingScrollMessageId(res.messageId);
          setActiveWindowMessageId(res.messageId);
          setDismissedMissingMessageId(null);
          setStatusFilter('open');
          setUnreadOnly(false);
          onSelectionChange?.({
            channelId: res.channelId,
            threadId: res.threadId,
            messageId: res.messageId,
          });
        }}
      />

      {/* Post 3-Question Async Check-in Dialog */}
      <ProjectCommsCheckinDialog
        open={checkinDialogOpen}
        onOpenChange={setCheckinDialogOpen}
        projectId={projectId}
        channels={channels}
        defaultChannelId={selectedChannelId}
        activeThreadId={isThreadTransitioning ? null : activeThread?.id ?? null}
        activeThreadTitle={isThreadTransitioning ? null : activeThread?.title ?? null}
        onCreated={(res) => {
          if (commsSection !== 'checkins') {
            setSelectedChannelId(res.channelId);
            setSelectedThreadId(res.threadId);
            setPendingScrollMessageId(res.messageId);
            setActiveWindowMessageId(res.messageId);
            setDismissedMissingMessageId(null);
            setStatusFilter('open');
            setUnreadOnly(false);
            onSelectionChange?.({
              channelId: res.channelId,
              threadId: res.threadId,
              messageId: res.messageId,
            });
          }
        }}
      />

      {/* Create Channel Dialog */}
      <Dialog open={createChannelOpen} onOpenChange={setCreateChannelOpen}>
        <DialogContent className="sm:max-w-md" closeLabel={tc('close')} data-testid="comms-create-channel-dialog">
          <DialogHeader>
            <DialogTitle>{t('comms.createChannelTitle')}</DialogTitle>
            <DialogDescription>{t('comms.createChannelDesc')}</DialogDescription>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              const trimmed = newChannelName.trim();
              if (!trimmed || createChannelMutation.isPending) return;
              createChannelMutation.mutate({
                projectId,
                name: trimmed,
                ...(newChannelDesc.trim() ? { description: newChannelDesc.trim() } : {}),
                idempotencyKey: crypto.randomUUID(),
              });
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor="comms-new-channel-name">{t('comms.channelNameLabel')}</Label>
              <Input
                id="comms-new-channel-name"
                value={newChannelName}
                onChange={(e) => setNewChannelName(e.target.value)}
                maxLength={PROJECT_COMMS_CHANNEL_NAME_MAX}
                placeholder={t('comms.channelNamePlaceholder')}
                required
                data-testid="comms-new-channel-name"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="comms-new-channel-desc">{t('comms.channelDescLabel')}</Label>
              <Input
                id="comms-new-channel-desc"
                value={newChannelDesc}
                onChange={(e) => setNewChannelDesc(e.target.value)}
                maxLength={PROJECT_COMMS_CHANNEL_DESCRIPTION_MAX}
                placeholder={t('comms.channelDescPlaceholder')}
              />
            </div>
            {createChannelMutation.error && <ErrorText>{errorMessage(createChannelMutation.error)}</ErrorText>}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setCreateChannelOpen(false)}
                className="max-md:min-h-11"
              >
                {tc('cancel')}
              </Button>
              <Button
                type="submit"
                loading={createChannelMutation.isPending}
                disabled={!newChannelName.trim()}
                data-testid="comms-create-channel-submit"
                className="max-md:min-h-11"
              >
                {t('comms.createChannelSubmit')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Rename Channel Dialog */}
      <Dialog open={editingChannel !== null} onOpenChange={(next) => { if (!next) setEditingChannel(null); }}>
        <DialogContent className="sm:max-w-md" closeLabel={tc('close')} data-testid="comms-rename-channel-dialog">
          <DialogHeader>
            <DialogTitle>{t('comms.renameChannelTitle')}</DialogTitle>
            <DialogDescription>{t('comms.renameChannelDesc')}</DialogDescription>
          </DialogHeader>
          {editingChannel && (
            <form
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                const trimmed = editChannelName.trim();
                if (!trimmed || updateChannelMutation.isPending) return;
                updateChannelMutation.mutate({
                  projectId,
                  channelId: editingChannel.id,
                  name: trimmed,
                  description: editChannelDesc.trim(),
                  idempotencyKey: crypto.randomUUID(),
                });
              }}
            >
              <div className="space-y-1.5">
                <Label htmlFor="comms-edit-channel-name">{t('comms.channelNameLabel')}</Label>
                <Input
                  id="comms-edit-channel-name"
                  value={editChannelName}
                  onChange={(e) => setEditChannelName(e.target.value)}
                  maxLength={PROJECT_COMMS_CHANNEL_NAME_MAX}
                  required
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="comms-edit-channel-desc">{t('comms.channelDescLabel')}</Label>
                <Input
                  id="comms-edit-channel-desc"
                  value={editChannelDesc}
                  onChange={(e) => setEditChannelDesc(e.target.value)}
                  maxLength={PROJECT_COMMS_CHANNEL_DESCRIPTION_MAX}
                />
              </div>
              {updateChannelMutation.error && <ErrorText>{errorMessage(updateChannelMutation.error)}</ErrorText>}
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setEditingChannel(null)}
                  className="max-md:min-h-11"
                >
                  {tc('cancel')}
                </Button>
                <Button
                  type="submit"
                  loading={updateChannelMutation.isPending}
                  disabled={!editChannelName.trim()}
                  className="max-md:min-h-11"
                >
                  {t('comms.save')}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Create Thread Dialog */}
      <Dialog open={createThreadOpen} onOpenChange={setCreateThreadOpen}>
        <DialogContent
          className="max-h-[90vh] overflow-y-auto sm:max-w-lg"
          closeLabel={tc('close')}
          data-testid="comms-new-thread-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t('comms.createThreadTitle')}</DialogTitle>
            <DialogDescription>{t('comms.createThreadDesc')}</DialogDescription>
          </DialogHeader>
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              const title = newThreadTitle.trim();
              const body = newThreadBody.trim();
              if (!title || !body || createThreadMutation.isPending) return;
              createThreadMutation.mutate({
                projectId,
                ...(newThreadChannelId ? { channelId: newThreadChannelId } : {}),
                title,
                body,
                ...(newThreadMentions.length > 0 ? { mentions: newThreadMentions } : {}),
                ...(newThreadLinkedTaskId ? { linkedTaskId: newThreadLinkedTaskId } : {}),
                idempotencyKey: crypto.randomUUID(),
              });
            }}
          >
            {channels.length > 0 ? (
              <div className="space-y-1.5">
                <Label htmlFor="comms-new-thread-channel">{t('comms.threadChannelLabel')}</Label>
                <NativeSelect
                  id="comms-new-thread-channel"
                  value={newThreadChannelId}
                  onChange={(e) => setNewThreadChannelId(e.target.value)}
                  className="w-full max-md:[&>select]:min-h-11"
                >
                  {channels.map((ch) => (
                    <NativeSelectOption key={ch.id} value={ch.id}>
                      #{ch.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            ) : (
              <p className="rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                {t('comms.createThreadDefaultChannelNotice', {
                  slug: PROJECT_COMMS_DEFAULT_CHANNEL_SLUG,
                  name: PROJECT_COMMS_DEFAULT_CHANNEL_NAME,
                })}
              </p>
            )}

            <div className="space-y-1.5">
              <Label htmlFor="comms-new-thread-title">{t('comms.threadTitleLabel')}</Label>
              <Input
                id="comms-new-thread-title"
                value={newThreadTitle}
                onChange={(e) => setNewThreadTitle(e.target.value)}
                maxLength={PROJECT_COMMS_THREAD_TITLE_MAX}
                placeholder={t('comms.threadTitlePlaceholder')}
                required
                data-testid="comms-new-thread-title"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="comms-new-thread-body">{t('comms.threadBodyLabel')}</Label>
              <Textarea
                id="comms-new-thread-body"
                rows={4}
                value={newThreadBody}
                onChange={(e) => setNewThreadBody(e.target.value)}
                maxLength={PROJECT_COMMS_MESSAGE_BODY_MAX}
                placeholder={t('comms.threadBodyPlaceholder')}
                required
                data-testid="comms-new-thread-body"
              />
            </div>

            <MentionPickerBar
              members={mentionableMembers}
              selectedIds={newThreadMentions}
              onToggle={handleToggleThreadMention}
              label={t('comms.mentionMembersLabel')}
              emptyLabel={t('comms.noOtherMembers')}
              idPrefix="comms-new-thread"
            />

            {tasks.length > 0 && (
              <div className="space-y-1.5">
                <Label htmlFor="comms-new-thread-task">{t('comms.linkedTaskSelectLabel')}</Label>
                <NativeSelect
                  id="comms-new-thread-task"
                  value={newThreadLinkedTaskId}
                  onChange={(e) => setNewThreadLinkedTaskId(e.target.value)}
                  className="w-full max-md:[&>select]:min-h-11"
                >
                  <NativeSelectOption value="">{t('comms.linkedTaskNone')}</NativeSelectOption>
                  {tasks.map((task) => (
                    <NativeSelectOption key={task.id} value={task.id}>
                      {task.title}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}

            {createThreadMutation.error && <ErrorText>{errorMessage(createThreadMutation.error)}</ErrorText>}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => setCreateThreadOpen(false)}
                className="max-md:min-h-11"
              >
                {tc('cancel')}
              </Button>
              <Button
                type="submit"
                loading={createThreadMutation.isPending}
                disabled={!newThreadTitle.trim() || !newThreadBody.trim()}
                data-testid="comms-create-thread-submit"
                className="max-md:min-h-11"
              >
                {t('comms.createThreadSubmit')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* @Vy Decision Note Draft Dialog */}
      <Dialog open={decisionNoteOpen} onOpenChange={setDecisionNoteOpen}>
        <DialogContent className="sm:max-w-2xl" closeLabel={tc('close')} data-testid="comms-decision-note-dialog">
          <DialogHeader>
            <DialogTitle>{t('comms.decisionNoteDialogTitle')}</DialogTitle>
            <DialogDescription>{t('comms.decisionNoteDialogDesc')}</DialogDescription>
          </DialogHeader>

          {decisionNoteDraft && (
            <div className="space-y-3">
              <CoworkerAttribution
                coworker="gm"
                title={t('comms.decisionNoteDialogTitle')}
                badgeLabel={
                  decisionNoteDraft.source === 'ai'
                    ? t('comms.digestBadgeAi')
                    : t('comms.digestBadgeDeterministic')
                }
                badgeVariant={decisionNoteDraft.source === 'ai' ? 'proposal' : 'secondary'}
                badgeTestId="comms-decision-note-source-badge"
                source={decisionNoteFallbackNotice}
                sourceTestId="comms-decision-note-fallback-notice"
              />

              <div className="space-y-1.5">
                <Label htmlFor="comms-decision-note-title">{t('comms.decisionNoteTitleLabel')}</Label>
                <Input
                  id="comms-decision-note-title"
                  value={decisionNoteTitle}
                  onChange={(e) => setDecisionNoteTitle(e.target.value)}
                  maxLength={200}
                  data-testid="comms-decision-note-title"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="comms-decision-note-body">{t('comms.decisionNoteBodyLabel')}</Label>
                <Textarea
                  id="comms-decision-note-body"
                  rows={10}
                  value={decisionNoteBody}
                  onChange={(e) => setDecisionNoteBody(e.target.value)}
                  data-testid="comms-decision-note-body"
                  className="font-mono text-xs"
                />
              </div>

              {!isNotesAppOn && (
                <p className="text-xs text-muted-foreground" data-testid="comms-decision-note-notes-off">
                  {t('comms.decisionNoteNotesOffHint')}
                </p>
              )}

              {decisionNoteSavedId && (
                <div
                  data-testid="comms-decision-note-saved-banner"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-primary/30 bg-primary/10 px-3 py-2 text-xs text-foreground"
                >
                  <span>{t('comms.decisionNoteSavedToast')}</span>
                  <Link
                    to="/$slug/notes"
                    params={{ slug }}
                    search={{ note: decisionNoteSavedId }}
                    data-testid="comms-decision-note-saved-link"
                    className="inline-flex min-h-11 items-center font-medium text-primary underline underline-offset-2 md:min-h-0"
                  >
                    {t('comms.decisionNoteOpenNote')}
                  </Link>
                </div>
              )}

              {decisionNoteError && <ErrorText>{decisionNoteError}</ErrorText>}
            </div>
          )}

          <DialogFooter className="flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => void handleCopyDecisionNote()}
              data-testid="comms-decision-note-copy"
              className="max-md:min-h-11"
            >
              <ProjectIcon name="template" className="size-3.5" />
              <span>{t('comms.decisionNoteCopyButton')}</span>
            </Button>
            {activeThread && (
              <Button
                type="button"
                variant="outline"
                loading={decisionNoteDraftMutation.isPending}
                disabled={isThreadTransitioning}
                onClick={() => {
                  if (isThreadTransitioning || decisionNoteDraftMutation.isPending) return;
                  decisionNoteDraftMutation.mutate({
                    projectId,
                    threadId: activeThread.id,
                    locale: locale === 'en' ? 'en' : 'vi',
                  });
                }}
                data-testid="comms-decision-note-regenerate"
                className="max-md:min-h-11"
              >
                {t('comms.decisionNoteRegenerate')}
              </Button>
            )}
            {isNotesAppOn && (
              <Button
                type="button"
                loading={saveDecisionNoteMutation.isPending}
                disabled={
                  !decisionNoteTitle.trim() ||
                  !decisionNoteBody.trim() ||
                  Boolean(decisionNoteSavedId)
                }
                onClick={handleSaveDecisionNote}
                data-testid="comms-decision-note-save"
                className="max-md:min-h-11"
              >
                {t('comms.decisionNoteSaveButton')}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

export function ProjectCommsInboxPanel({ orgSlug }: { orgSlug: string }) {
  const t = useTranslations('projects');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const orgSlugRef = useRef(orgSlug);
  orgSlugRef.current = orgSlug;
  const [filter, setFilter] = useState<ProjectCommsInboxFilter | 'bookmarks'>('unread');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [markingReadIds, setMarkingReadIds] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    const trimmed = searchInput.trim();
    if (trimmed.length < 2) {
      setDebouncedSearch('');
      return;
    }
    const handle = setTimeout(() => setDebouncedSearch(trimmed), 250);
    return () => clearTimeout(handle);
  }, [searchInput]);

  const inboxCacheKeys = useMemo(
    () => ({
      channelsListKey: orpc.projects.comms.channels.list.key(),
      threadsListKey: orpc.projects.comms.threads.list.key(),
      threadsGetKey: orpc.projects.comms.threads.get.key(),
      inboxListKey: orpc.projects.comms.inbox.list.key(),
    }),
    [],
  );

  const keepInboxOrgPreviousData = createOrgScopedKeepPreviousData(queryClient, orgSlug, () => readLiveOrgSlug(getCurrentOrg));
  const inboxQuery = useQuery({
    ...orpc.projects.comms.inbox.list.queryOptions({
      input: { filter: filter === 'bookmarks' ? 'all' : filter, limit: 50 },
    }),
    enabled: filter !== 'bookmarks',
    placeholderData: keepInboxOrgPreviousData,
  });

  const bookmarksQuery = useQuery({
    ...orpc.projects.comms.bookmarks.list.queryOptions({
      input: { limit: 50 },
    }),
    enabled: filter === 'bookmarks',
    placeholderData: keepInboxOrgPreviousData,
  });

  const searchQuery = useQuery({
    ...orpc.projects.comms.search.queryOptions({
      input: { q: debouncedSearch || 'xx', limit: 30 },
    }),
    enabled: debouncedSearch.length >= 2,
    staleTime: 15_000,
  });

  const inboxMarkReadMutation = useMutation({
    ...orpc.projects.comms.threads.markRead.mutationOptions(),
    onMutate: async (variables) => {
      const originSlug = orgSlugRef.current;
      const originEpoch = getCacheEpoch(queryClient);
      const now = new Date();
      const handle = await enqueueCommsTx(queryClient, {
        cancelKeys: [inboxCacheKeys.inboxListKey, inboxCacheKeys.threadsListKey, inboxCacheKeys.channelsListKey],
        snapshotKeys: [
          inboxCacheKeys.inboxListKey,
          inboxCacheKeys.threadsListKey,
          inboxCacheKeys.channelsListKey,
          inboxCacheKeys.threadsGetKey,
        ],
        apply: () =>
          applyOptimisticCommsMarkRead(
            queryClient,
            inboxCacheKeys,
            {
              projectId: variables.projectId,
              threadId: variables.threadId,
            },
            now,
          ),
      });
      return { originEpoch, originSlug, handle };
    },
    onError: (err, _variables, ctx) => {
      rollbackCommsTx(queryClient, ctx?.handle);
      const sharedOrg = getCurrentOrg();
      if (
        !ctx ||
        (getCacheEpoch(queryClient) === ctx.originEpoch &&
          orgSlugRef.current === ctx.originSlug &&
          (sharedOrg === null || sharedOrg === ctx.originSlug))
      ) {
        toast(errorMessage(err), 'error');
      }
    },
    onSettled: (_data, _error, variables, ctx) => {
      const sharedOrg = getCurrentOrg();
      if (
        !ctx ||
        (getCacheEpoch(queryClient) === ctx.originEpoch &&
          orgSlugRef.current === ctx.originSlug &&
          (sharedOrg === null || sharedOrg === ctx.originSlug))
      ) {
        setMarkingReadIds((prev) => {
          if (!prev.has(variables.threadId)) return prev;
          const next = new Set(prev);
          next.delete(variables.threadId);
          return next;
        });
      }
      settleCommsTx(queryClient, ctx?.handle, () => void invalidateCommsQueries());
    },
  });

  const items = inboxQuery.data?.items ?? [];
  const bookmarkItems = bookmarksQuery.data?.items ?? [];
  const searchHits = debouncedSearch.length >= 2 ? (searchQuery.data?.hits ?? []) : [];

  return (
    <section aria-label={t('comms.inboxHeading')} data-testid="projects-comms-inbox-panel" className="min-w-0 space-y-3">
      {inboxMarkReadMutation.error && <ErrorText>{errorMessage(inboxMarkReadMutation.error)}</ErrorText>}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="group" aria-label={t('comms.inboxFiltersLabel')} className="flex min-w-0 flex-wrap items-center gap-1.5">
          {(['unread', 'mentioned', 'all'] as const).map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={filter === option}
              onClick={() => setFilter(option)}
              data-testid={`comms-inbox-filter-${option}`}
              className={cn(
                'inline-flex min-h-11 items-center rounded-md border px-3 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                filter === option
                  ? 'border-primary/40 bg-primary/15 text-primary'
                  : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground',
              )}
            >
              {t(`comms.inboxFilters.${option}`)}
            </button>
          ))}
          <button
            type="button"
            aria-pressed={filter === 'bookmarks'}
            onClick={() => setFilter('bookmarks')}
            data-testid="comms-inbox-filter-bookmarks"
            className={cn(
              'inline-flex min-h-11 items-center rounded-md border px-3 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
              filter === 'bookmarks'
                ? 'border-primary/40 bg-primary/15 text-primary'
                : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground',
            )}
          >
            {t('comms.bookmarksFilter')}
          </button>
        </div>

        <div className="flex w-full min-w-0 items-center gap-1.5 sm:w-auto sm:flex-1 sm:max-w-sm">
          <Label htmlFor="comms-inbox-search" className="sr-only">
            {t('comms.searchLabel')}
          </Label>
          <Input
            id="comms-inbox-search"
            type="search"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            maxLength={PROJECT_COMMS_SEARCH_QUERY_MAX}
            placeholder={t('comms.searchInboxPlaceholder')}
            data-testid="comms-inbox-search-input"
            className="h-9 text-xs max-md:min-h-11"
          />
          {searchInput && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => {
                setSearchInput('');
                setDebouncedSearch('');
              }}
              aria-label={t('comms.searchClear')}
              className="min-h-11 shrink-0 px-2 text-xs md:min-h-8"
            >
              {t('comms.searchClear')}
            </Button>
          )}
        </div>
      </div>

      {debouncedSearch.length >= 2 ? (
        searchQuery.isPending ? (
          <ListSkeleton rows={3} />
        ) : searchQuery.error ? (
          <LoadError
            error={searchQuery.error}
            refetch={searchQuery.refetch}
            isFetching={searchQuery.isFetching}
          />
        ) : searchHits.length === 0 ? (
          <Empty title={t('comms.searchEmpty')} hint={t('comms.searchEmptyHint')} />
        ) : (
          <ul className="divide-y divide-border" data-testid="comms-inbox-search-results">
            {searchHits.map((hit) => {
              const relativeTime = formatRelativeNotificationTime(hit.createdAt, locale);
              return (
                <li key={hit.messageId}>
                  <Link
                    to="/$slug/projects/$id"
                    params={{ slug: orgSlug, id: hit.projectId }}
                    search={
                      {
                        view: 'comms',
                        channelId: hit.channelId,
                        threadId: hit.threadId,
                        messageId: hit.messageId,
                      } as never
                    }
                    data-testid={`comms-inbox-search-hit-${hit.messageId}`}
                    className="flex min-h-11 flex-col gap-1 px-2 py-3 transition-colors hover:bg-muted/30 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    <div className="flex min-w-0 items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span className="min-w-0 truncate">
                        {hit.projectName} · #{hit.channelName} · {hit.authorName}
                      </span>
                      <RelativeTimeText
                        iso={hit.createdAt}
                        relative={relativeTime}
                        absolute={f.dateTime(hit.createdAt)}
                        className="shrink-0"
                      />
                    </div>
                    <p className="min-w-0 truncate text-sm font-semibold text-foreground">{hit.threadTitle}</p>
                    <p className="min-w-0 truncate text-xs text-muted-foreground">{hit.excerpt}</p>
                  </Link>
                </li>
              );
            })}
          </ul>
        )
      ) : filter === 'bookmarks' ? (
        bookmarksQuery.isPending ? (
          <ListSkeleton rows={3} />
        ) : bookmarksQuery.error ? (
          <LoadError
            error={bookmarksQuery.error}
            refetch={bookmarksQuery.refetch}
            isFetching={bookmarksQuery.isFetching}
          />
        ) : bookmarkItems.length === 0 ? (
          <Empty title={t('comms.bookmarksEmpty')} hint={t('comms.bookmarksEmptyHint')} />
        ) : (
          <ul className="divide-y divide-border" data-testid="comms-inbox-bookmarks-list">
            {bookmarkItems.map((bm) => {
              const relativeTime = formatRelativeNotificationTime(bm.messageCreatedAt, locale);
              return (
                <li key={bm.bookmarkId}>
                  <Link
                    to="/$slug/projects/$id"
                    params={{ slug: orgSlug, id: bm.projectId }}
                    search={
                      {
                        view: 'comms',
                        channelId: bm.channelId,
                        threadId: bm.threadId,
                        messageId: bm.messageId,
                      } as never
                    }
                    data-testid={`comms-inbox-bookmark-${bm.messageId}`}
                    className="flex min-h-11 flex-col gap-1 px-2 py-3 transition-colors hover:bg-muted/30 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    <div className="flex min-w-0 items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span className="min-w-0 truncate">
                        {bm.projectName} · #{bm.channelName} · {bm.authorName}
                      </span>
                      <RelativeTimeText
                        iso={bm.messageCreatedAt}
                        relative={relativeTime}
                        absolute={f.dateTime(bm.messageCreatedAt)}
                        className="shrink-0"
                      />
                    </div>
                    <p className="min-w-0 truncate text-sm font-semibold text-foreground">{bm.threadTitle}</p>
                    <p className="min-w-0 truncate text-xs text-muted-foreground">{bm.body}</p>
                  </Link>
                </li>
              );
            })}
          </ul>
        )
      ) : inboxQuery.isPending ? (
        <ListSkeleton rows={4} />
      ) : inboxQuery.error ? (
        <LoadError
          error={inboxQuery.error}
          refetch={inboxQuery.refetch}
          isFetching={inboxQuery.isFetching}
        />
      ) : items.length === 0 ? (
        <Empty
          title={t(`comms.inboxEmpty.${filter}`)}
          hint={t(`comms.inboxEmptyHint.${filter}`)}
        />
      ) : (
        <ul className="divide-y divide-border" data-testid="comms-inbox-list">
          {items.map((item) => {
            const hasUnread = item.unreadCount > 0 && !item.muted;
            const relativeLast = formatRelativeNotificationTime(item.lastMessageAt, locale);
            const snippetParts = [
              item.projectName,
              `#${item.channelName}`,
              t('comms.messageCount', { count: String(item.messageCount) }),
            ];
            if (item.mentioned) snippetParts.push(t('comms.mentionedBadge'));
            if (item.status === 'resolved') snippetParts.push(t('comms.resolvedBadge'));
            const snippetText = snippetParts.join(' · ');

            return (
              <li
                key={item.threadId}
                className="ludy-cv-row group flex flex-col gap-1.5 px-2 py-3 transition-colors hover:bg-muted/30 sm:flex-row sm:items-center sm:justify-between sm:gap-2"
              >
                <Link
                  to="/$slug/projects/$id"
                  params={{ slug: orgSlug, id: item.projectId }}
                  search={
                    {
                      view: 'comms',
                      channelId: item.channelId,
                      threadId: item.threadId,
                    } as never
                  }
                  data-testid={`comms-inbox-item-${item.threadId}`}
                  className="flex min-h-11 w-full min-w-0 flex-col justify-center gap-1 rounded-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:w-auto sm:flex-1"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    {hasUnread && (
                      <>
                        <span
                          aria-hidden="true"
                          className="size-2 shrink-0 rounded-full bg-primary"
                          data-testid={`comms-inbox-unread-${item.threadId}`}
                        />
                        <span className="sr-only">{t('comms.unreadDotLabel')}</span>
                      </>
                    )}
                    <p
                      className={cn(
                        'min-w-0 truncate text-sm',
                        hasUnread ? 'font-semibold text-foreground' : 'font-medium text-foreground',
                      )}
                    >
                      {item.title}
                    </p>
                  </div>
                  <p
                    data-testid={`comms-inbox-snippet-${item.threadId}`}
                    className="min-w-0 truncate text-xs text-muted-foreground"
                  >
                    {snippetText}
                  </p>
                </Link>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums sm:shrink-0 sm:justify-end">
                  <RelativeTimeText
                    iso={item.lastMessageAt}
                    relative={relativeLast}
                    absolute={f.dateTime(item.lastMessageAt)}
                  />
                  {hasUnread && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      loading={markingReadIds.has(item.threadId)}
                      disabled={markingReadIds.has(item.threadId)}
                      onClick={() => {
                        setMarkingReadIds((prev) => new Set(prev).add(item.threadId));
                        inboxMarkReadMutation.mutate({
                          projectId: item.projectId,
                          threadId: item.threadId,
                          idempotencyKey: crypto.randomUUID(),
                        });
                      }}
                      data-testid={`comms-inbox-mark-read-${item.threadId}`}
                      className="min-h-11 px-2.5 text-xs text-muted-foreground transition-opacity hover:text-foreground md:min-h-7 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100"
                    >
                      {t('comms.inboxMarkRead')}
                    </Button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function ProjectTaskLinkedThreadsSection({
  slug,
  projectId,
  taskId,
  onNavigateThread,
}: {
  slug: string;
  projectId: string;
  taskId: string;
  onNavigateThread?: () => void;
}) {
  const t = useTranslations('projects');
  const requestPanelClose = useFormPanelRequestClose();
  const originQuery = useQuery(
    orpc.projects.comms.messages.originForTask.queryOptions({
      input: { projectId, taskId },
    }),
  );
  const threadsQuery = useQuery(
    orpc.projects.comms.threads.list.queryOptions({
      input: { projectId, status: 'all', limit: 100 },
    }),
  );

  const originMessages = originQuery.data?.messages ?? [];
  const linkedThreads = filterDeduplicatedLinkedThreads(
    threadsQuery.data?.threads ?? [],
    taskId,
    originMessages,
  );

  if (originMessages.length === 0 && linkedThreads.length === 0) {
    return null;
  }

  const handleCommsLinkClick = (
    event: ReactMouseEvent<HTMLAnchorElement>,
    href: string,
    target: { channelId: string; threadId: string; messageId?: string },
  ) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.altKey ||
      event.ctrlKey ||
      event.shiftKey
    ) {
      return;
    }
    const isSameProjectPage =
      typeof window !== 'undefined' &&
      window.location.pathname.replace(/\/+$/, '') ===
        `/${encodeURIComponent(slug)}/projects/${encodeURIComponent(projectId)}`;
    if (!isSameProjectPage && !requestPanelClose) return;
    const performNavigate = () => {
      if (isSameProjectPage) {
        window.history.pushState(window.history.state, '', href);
        notifyProjectViewSelect(projectId, 'comms', {
          channelId: target.channelId,
          threadId: target.threadId,
          ...(target.messageId ? { messageId: target.messageId } : {}),
        });
      } else if (typeof window !== 'undefined') {
        window.location.assign(href);
      }
    };
    event.preventDefault();
    if (requestPanelClose) {
      requestPanelClose(performNavigate);
    } else {
      performNavigate();
      onNavigateThread?.();
    }
  };

  return (
    <div className="space-y-3">
      {originMessages.length > 0 && (
        <section
          aria-label={t('comms.taskOriginMessagesTitle')}
          data-testid="task-origin-comms-messages"
          className="space-y-2"
        >
          <div className="flex items-center gap-1.5">
            <NavIcon name="comments" className="size-4 text-primary" />
            <h3 className="text-xs font-semibold text-foreground">
              {t('comms.taskOriginMessagesTitle')} ({originMessages.length})
            </h3>
          </div>
          <ul className="space-y-1.5">
            {originMessages.map((msg) => {
              const href = buildProjectCommsHref(slug, projectId, {
                channelId: msg.channelId,
                threadId: msg.threadId,
                messageId: msg.messageId,
              });
              return (
                <li key={msg.messageId}>
                  <a
                    href={href}
                    onClick={(event) =>
                      handleCommsLinkClick(event, href, {
                        channelId: msg.channelId,
                        threadId: msg.threadId,
                        messageId: msg.messageId,
                      })
                    }
                    data-testid={`task-origin-message-${msg.messageId}`}
                    className="flex min-h-11 min-w-0 flex-col gap-1.5 rounded-lg border border-border bg-muted/20 px-3 py-2.5 text-xs transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    <span className="line-clamp-2 break-words text-xs leading-relaxed text-foreground">
                      {msg.bodyPreview}
                    </span>
                    <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      <span className="font-medium text-foreground">{msg.authorName}</span>
                      <span aria-hidden="true">·</span>
                      <span>#{msg.channelSlug}</span>
                      <span aria-hidden="true">·</span>
                      <span className="min-w-0 max-w-full truncate">{msg.threadTitle}</span>
                    </span>
                  </a>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {linkedThreads.length > 0 && (
        <section
          aria-label={t('comms.taskLinkedThreadsTitle')}
          data-testid="task-linked-comms-threads"
          className="space-y-2"
        >
          <div className="flex items-center gap-1.5">
            <NavIcon name="comments" className="size-4 text-muted-foreground" />
            <h3 className="text-xs font-semibold text-foreground">
              {t('comms.taskLinkedThreadsTitle')} ({linkedThreads.length})
            </h3>
          </div>
          <ul className="space-y-1.5">
            {linkedThreads.map((thread) => {
              const href = buildProjectCommsHref(slug, projectId, {
                channelId: thread.channelId,
                threadId: thread.id,
              });
              return (
                <li key={thread.id}>
                  <a
                    href={href}
                    onClick={(event) =>
                      handleCommsLinkClick(event, href, {
                        channelId: thread.channelId,
                        threadId: thread.id,
                      })
                    }
                    data-testid={`task-linked-thread-${thread.id}`}
                    className="flex min-h-11 items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-9"
                  >
                    <span className="min-w-0 flex-1 space-y-0.5">
                      <span className="block truncate font-medium text-foreground">{thread.title}</span>
                      <span className="block text-xs text-muted-foreground">#{thread.channelSlug}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      {thread.unreadCount > 0 && !thread.muted && (
                        <Badge variant="brand" className="h-4.5 px-1.5 text-xs tabular-nums">
                          {String(thread.unreadCount)}
                        </Badge>
                      )}
                      <Badge variant={thread.status === 'resolved' ? 'secondary' : 'outline'}>
                        {thread.status === 'resolved' ? t('comms.resolvedBadge') : t('comms.openBadge')}
                      </Badge>
                    </span>
                  </a>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </div>
  );
}
