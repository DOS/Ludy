// SPDX-License-Identifier: AGPL-3.0-only
// Document discussion comments with @mentions, section heading anchors, 1-level replies,
// resolve/reopen, and 1-click personal to-do creation for shared org notes
// (Wave 19B Slice 4, Refs #8781, Refs #8774).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  NOTE_COMMENT_BODY_MAX,
  NOTE_COMMENT_MENTIONS_MAX,
  NOTE_COMMENT_SECTION_HEADING_MAX,
  TODO_DETAILS_MAX,
  TODO_TITLE_MAX,
  type Note,
  type NoteCommentItem,
  type NoteSummary,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { clientForOrg, errorMessage, orpc } from '../../lib/api.ts';
import { browserTimeZone } from '../../lib/my-work.ts';
import { extractMarkdownHeadings, type NoteTocHeading } from '../../lib/note-toc.ts';
import { toast } from '../../lib/toast.ts';
import { refreshNotes } from '../notes-panel.tsx';
import { ErrorText, ListSkeleton } from '../ui.tsx';

export const NOTE_COMMENT_FILTERS = ['open', 'resolved', 'all'] as const;
export type NoteCommentFilter = (typeof NOTE_COMMENT_FILTERS)[number];

export interface NoteCommentMemberOption {
  userId: string;
  displayName: string | null;
  email: string;
  role?: string | undefined;
}

export interface NoteCommentThread {
  root: NoteCommentItem;
  replies: NoteCommentItem[];
}

/** Resolves a display label for an org member, never falling back to a raw UUID when name/email exist. */
export function resolveCommentMemberLabel(member: Pick<NoteCommentMemberOption, 'displayName' | 'email' | 'userId'>): string {
  const name = member.displayName?.trim();
  if (name) return name;
  const email = member.email?.trim();
  if (email) return email;
  return member.userId;
}

/** Groups flat comment items into deterministic 1-level threads ordered chronologically. */
export function groupNoteComments(comments: readonly NoteCommentItem[]): NoteCommentThread[] {
  const roots: NoteCommentThread[] = [];
  const byRootId = new Map<string, NoteCommentThread>();

  for (const item of comments) {
    if (item.parentCommentId === null) {
      const thread: NoteCommentThread = { root: item, replies: [] };
      roots.push(thread);
      byRootId.set(item.id, thread);
    }
  }

  for (const item of comments) {
    if (item.parentCommentId !== null) {
      const parent = byRootId.get(item.parentCommentId);
      if (parent) {
        parent.replies.push(item);
      }
    }
  }

  return roots;
}

/** Filters grouped comment threads by open / resolved / all state of the root thread. */
export function filterNoteCommentThreads(
  threads: readonly NoteCommentThread[],
  filter: NoteCommentFilter,
): NoteCommentThread[] {
  if (filter === 'all') return [...threads];
  if (filter === 'open') return threads.filter((t) => t.root.resolvedAt === null);
  return threads.filter((t) => t.root.resolvedAt !== null);
}

/** Counts open top-level comment threads (matches backend notes.sop.governance_list openCommentCount). */
export function countOpenNoteComments(comments: readonly NoteCommentItem[]): number {
  let count = 0;
  for (const item of comments) {
    if (item.parentCommentId === null && item.resolvedAt === null) {
      count += 1;
    }
  }
  return count;
}

/** Matches backend author-only edit guard on notes.comment.update. */
export function canEditNoteComment(
  comment: Pick<NoteCommentItem, 'authorUserId'>,
  currentUserId: string | undefined,
): boolean {
  return Boolean(currentUserId && comment.authorUserId === currentUserId);
}

/** Normalizes a heading string to fit the backend `sectionHeading` length limit (160 chars). */
export function normalizeCommentSectionAnchor(raw: string): string {
  return raw.trim().slice(0, NOTE_COMMENT_SECTION_HEADING_MAX).trim();
}

/** Matches backend resolve/reopen and delete guard (writer + comment author, note author, or org owner/admin). */
export function canResolveOrDeleteNoteComment(
  comment: Pick<NoteCommentItem, 'authorUserId'>,
  note: Pick<NoteSummary, 'authorUserId' | 'mine'>,
  currentUserId: string | undefined,
  role: string | undefined,
): boolean {
  if (role === undefined || role === 'viewer') return false;
  if (role === 'owner' || role === 'admin') return true;
  if (note.mine) return true;
  if (!currentUserId) return false;
  return comment.authorUserId === currentUserId || note.authorUserId === currentUserId;
}

/** Extracts an active `@query` mention token immediately before the end of draft text, if any. */
export function extractActiveMentionQuery(text: string): string | null {
  const match = /(?:^|\s)@([^\s@]{0,40})$/.exec(text);
  return match ? (match[1] ?? '') : null;
}

/** Builds a bounded personal to-do payload from a comment, linked to its source note. */
export function buildCommentTodoPayload(
  comment: Pick<NoteCommentItem, 'body' | 'sectionHeading' | 'authorName'>,
  note: Pick<NoteSummary, 'id' | 'title'>,
  language: 'vi' | 'en' = 'vi',
): { title: string; details: string; sourceNoteId: string } {
  const singleLine = comment.body.replace(/\s+/g, ' ').trim();
  const excerpt = singleLine.length > 140 ? `${singleLine.slice(0, 137).trimEnd()}...` : singleLine;
  const fallbackTitle =
    language === 'en'
      ? `Follow up on comment in ${note.title}`
      : `Xử lý bình luận tại ${note.title}`;
  const rawTitle = excerpt.length > 0 ? excerpt : fallbackTitle;
  const title = rawTitle.slice(0, TODO_TITLE_MAX).trim();

  const detailParts: string[] = [];
  if (note.title.trim()) {
    detailParts.push(language === 'en' ? `Document: ${note.title.trim()}` : `Tài liệu: ${note.title.trim()}`);
  }
  if (comment.sectionHeading) {
    detailParts.push(language === 'en' ? `Section: ${comment.sectionHeading}` : `Mục: ${comment.sectionHeading}`);
  }
  if (comment.authorName) {
    detailParts.push(language === 'en' ? `Comment by: ${comment.authorName}` : `Bình luận bởi: ${comment.authorName}`);
  }
  if (comment.body.trim()) {
    detailParts.push(comment.body.trim());
  }

  return {
    title,
    details: detailParts.join('\n').slice(0, TODO_DETAILS_MAX),
    sourceNoteId: note.id,
  };
}

export interface NoteCommentsPanelProps {
  note: Pick<Note, 'id' | 'title' | 'visibility' | 'authorUserId' | 'mine' | 'deletedAt'>;
  slug: string;
  role: string | undefined;
  currentUserId?: string | undefined;
  bodyValue: string;
  headingIdPrefix?: string | undefined;
  onJumpToHeading?: ((heading: NoteTocHeading) => void) | undefined;
  /** Optional initial comments for deterministic SSR/unit testing. */
  initialComments?: readonly NoteCommentItem[] | undefined;
  /** Optional initial org members for deterministic SSR/unit testing. */
  initialMembers?: readonly NoteCommentMemberOption[] | undefined;
  /** Disables live TanStack queries during static SSR tests. */
  skipLiveQueries?: boolean | undefined;
}

export function NoteCommentsPanel({
  note,
  slug,
  role,
  currentUserId,
  bodyValue,
  headingIdPrefix = 'note-heading',
  onJumpToHeading,
  initialComments,
  initialMembers,
  skipLiveQueries = false,
}: NoteCommentsPanelProps) {
  const t = useTranslations('notes.comments');
  const locale = useLocale();
  const language: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';
  const f = useFormat();
  const queryClient = useQueryClient();
  const fieldId = useId();

  const writer = role !== undefined && role !== 'viewer';
  const eligible = note.visibility === 'org' && note.deletedAt === null && writer;

  const contextKey = `${slug}:${note.id}`;
  const contextKeyRef = useRef(contextKey);
  contextKeyRef.current = contextKey;
  const [prevContextKey, setPrevContextKey] = useState(contextKey);
  const [filter, setFilter] = useState<NoteCommentFilter>('open');
  const [draftBody, setDraftBody] = useState('');
  const [draftSection, setDraftSection] = useState('');
  const [draftMentions, setDraftMentions] = useState<string[]>([]);
  const [replyingToId, setReplyingToId] = useState<string | null>(null);
  const [replyBody, setReplyBody] = useState('');
  const [replyMentions, setReplyMentions] = useState<string[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editBody, setEditBody] = useState('');
  const [createdTodoByComment, setCreatedTodoByComment] = useState<Record<string, string>>({});
  const [actionError, setActionError] = useState<unknown>(null);

  if (contextKey !== prevContextKey) {
    setPrevContextKey(contextKey);
    setFilter('open');
    setDraftBody('');
    setDraftSection('');
    setDraftMentions([]);
    setReplyingToId(null);
    setReplyBody('');
    setReplyMentions([]);
    setEditingId(null);
    setEditBody('');
    setCreatedTodoByComment({});
    setActionError(null);
  }

  const api = useMemo(() => clientForOrg(slug), [slug]);

  const commentsQuery = useQuery({
    ...orpc.notes.comments.list.queryOptions({ input: { noteId: note.id } }),
    enabled: eligible && !skipLiveQueries,
  });

  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: eligible && !skipLiveQueries && initialMembers === undefined,
  });

  const comments: readonly NoteCommentItem[] = commentsQuery.data ?? initialComments ?? [];
  const members: readonly NoteCommentMemberOption[] = useMemo(() => {
    const raw = initialMembers ?? orgQuery.data?.members ?? [];
    // Sort other members before the current user so teammates are easiest to pick while keeping self available in 1-person orgs.
    return [...raw].sort((a, b) => {
      const aSelf = currentUserId && a.userId === currentUserId ? 1 : 0;
      const bSelf = currentUserId && b.userId === currentUserId ? 1 : 0;
      if (aSelf !== bSelf) return aSelf - bSelf;
      return resolveCommentMemberLabel(a).localeCompare(resolveCommentMemberLabel(b), 'vi');
    });
  }, [initialMembers, orgQuery.data?.members, currentUserId]);

  const memberById = useMemo(() => new Map(members.map((m) => [m.userId, m])), [members]);

  const headings = useMemo(() => extractMarkdownHeadings(bodyValue, headingIdPrefix), [bodyValue, headingIdPrefix]);
  const headingOptions = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{ id: string; level: 1 | 2 | 3; anchor: string; heading: NoteTocHeading }> = [];
    for (const h of headings) {
      const anchor = normalizeCommentSectionAnchor(h.text);
      if (anchor !== '' && !seen.has(anchor)) {
        seen.add(anchor);
        list.push({ id: h.id, level: h.level, anchor, heading: h });
      }
    }
    return list;
  }, [headings]);

  const threads = useMemo(() => groupNoteComments(comments), [comments]);
  const filteredThreads = useMemo(() => filterNoteCommentThreads(threads, filter), [threads, filter]);
  const openCount = useMemo(() => countOpenNoteComments(comments), [comments]);
  const resolvedCount = threads.length - openCount;

  const invalidateComments = async (targetNoteId: string) => {
    await queryClient.invalidateQueries({ queryKey: orpc.notes.comments.list.key({ input: { noteId: targetNoteId } }) });
    void refreshNotes();
  };

  const createMutation = useMutation({
    mutationFn: async (vars: {
      contextKey: string;
      noteId: string;
      body: string;
      parentCommentId: string | null;
      sectionHeading: string | null;
      mentionedUserIds: string[];
    }) => {
      return api.notes.comments.create({
        noteId: vars.noteId,
        body: vars.body,
        ...(vars.parentCommentId ? { parentCommentId: vars.parentCommentId } : {}),
        ...(vars.sectionHeading ? { sectionHeading: vars.sectionHeading } : {}),
        ...(vars.mentionedUserIds.length > 0 ? { mentionedUserIds: vars.mentionedUserIds } : {}),
      });
    },
    onSuccess: async (_created, vars) => {
      if (vars.contextKey !== contextKeyRef.current) return;
      setActionError(null);
      if (vars.parentCommentId) {
        setReplyingToId(null);
        setReplyBody('');
        setReplyMentions([]);
      } else {
        setDraftBody('');
        setDraftSection('');
        setDraftMentions([]);
      }
      await invalidateComments(vars.noteId);
      toast(vars.parentCommentId ? t('replyPostedToast') : t('postedToast'), 'success');
    },
    onError: (err, vars) => {
      if (vars.contextKey !== contextKeyRef.current) return;
      setActionError(err);
    },
  });

  const updateMutation = useMutation({
    mutationFn: async (vars: { contextKey: string; noteId: string; commentId: string; body: string }) => {
      return api.notes.comments.update({ commentId: vars.commentId, body: vars.body });
    },
    onSuccess: async (_updated, vars) => {
      if (vars.contextKey !== contextKeyRef.current) return;
      setActionError(null);
      setEditingId(null);
      setEditBody('');
      await invalidateComments(vars.noteId);
      toast(t('updatedToast'), 'success');
    },
    onError: (err, vars) => {
      if (vars.contextKey !== contextKeyRef.current) return;
      setActionError(err);
    },
  });

  const resolveMutation = useMutation({
    mutationFn: async (vars: { contextKey: string; noteId: string; commentId: string; resolved: boolean }) => {
      return api.notes.comments.resolve({ commentId: vars.commentId, resolved: vars.resolved });
    },
    onSuccess: async (_res, vars) => {
      if (vars.contextKey !== contextKeyRef.current) return;
      setActionError(null);
      await invalidateComments(vars.noteId);
      toast(vars.resolved ? t('resolvedToast') : t('reopenedToast'), 'success');
    },
    onError: (err, vars) => {
      if (vars.contextKey !== contextKeyRef.current) return;
      setActionError(err);
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (vars: { contextKey: string; noteId: string; commentId: string }) => {
      return api.notes.comments.delete({ commentId: vars.commentId });
    },
    onSuccess: async (_res, vars) => {
      if (vars.contextKey !== contextKeyRef.current) return;
      setActionError(null);
      setEditingId((prev) => (prev === vars.commentId ? null : prev));
      setReplyingToId((prev) => (prev === vars.commentId ? null : prev));
      await invalidateComments(vars.noteId);
      toast(t('deletedToast'), 'success');
    },
    onError: (err, vars) => {
      if (vars.contextKey !== contextKeyRef.current) return;
      setActionError(err);
    },
  });

  const createTodoMutation = useMutation({
    mutationFn: async (vars: { contextKey: string; comment: NoteCommentItem }) => {
      const payload = buildCommentTodoPayload(vars.comment, note, language);
      const created = await api.notes.todos.create({ ...payload, timeZone: browserTimeZone() });
      return { commentId: vars.comment.id, todoId: created.todoId };
    },
    onSuccess: ({ commentId, todoId }, vars) => {
      if (vars.contextKey !== contextKeyRef.current) return;
      setActionError(null);
      setCreatedTodoByComment((prev) => ({ ...prev, [commentId]: todoId }));
      void refreshNotes();
      toast(t('todoCreatedToast'), 'success');
    },
    onError: (err, vars) => {
      if (vars.contextKey !== contextKeyRef.current) return;
      setActionError(err);
    },
  });

  const activeDraftMentionQuery = extractActiveMentionQuery(draftBody);
  const inlineMentionSuggestions = useMemo(() => {
    if (activeDraftMentionQuery === null) return [];
    if (draftMentions.length >= NOTE_COMMENT_MENTIONS_MAX) return [];
    const q = activeDraftMentionQuery.toLowerCase();
    return members
      .filter((m) => !draftMentions.includes(m.userId))
      .filter((m) => {
        if (q === '') return true;
        return resolveCommentMemberLabel(m).toLowerCase().includes(q) || m.email.toLowerCase().includes(q);
      })
      .slice(0, 5);
  }, [activeDraftMentionQuery, draftMentions, members]);

  if (!eligible) return null;

  const addDraftMention = (userId: string, replaceInlineToken = false) => {
    if (!userId || draftMentions.includes(userId) || draftMentions.length >= NOTE_COMMENT_MENTIONS_MAX) return;
    setDraftMentions((prev) => [...prev, userId]);
    if (replaceInlineToken) {
      const member = memberById.get(userId);
      const label = member ? resolveCommentMemberLabel(member) : '';
      setDraftBody((prev) => prev.replace(/(^|\s)@([^\s@]{0,40})$/, (_match, lead: string) => `${lead}@${label} `));
    }
  };

  const removeDraftMention = (userId: string) => {
    setDraftMentions((prev) => prev.filter((id) => id !== userId));
  };

  const addReplyMention = (userId: string) => {
    if (!userId || replyMentions.includes(userId) || replyMentions.length >= NOTE_COMMENT_MENTIONS_MAX) return;
    setReplyMentions((prev) => [...prev, userId]);
  };

  const removeReplyMention = (userId: string) => {
    setReplyMentions((prev) => prev.filter((id) => id !== userId));
  };

  const handleSubmitRoot = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = draftBody.trim();
    if (!trimmed || createMutation.isPending) return;
    const normalizedSection = normalizeCommentSectionAnchor(draftSection);
    createMutation.mutate({
      contextKey,
      noteId: note.id,
      body: trimmed,
      parentCommentId: null,
      sectionHeading: normalizedSection || null,
      mentionedUserIds: draftMentions,
    });
  };

  const handleSubmitReply = (e: React.FormEvent, parentId: string) => {
    e.preventDefault();
    const trimmed = replyBody.trim();
    if (!trimmed || createMutation.isPending) return;
    createMutation.mutate({
      contextKey,
      noteId: note.id,
      body: trimmed,
      parentCommentId: parentId,
      sectionHeading: null,
      mentionedUserIds: replyMentions,
    });
  };

  const handleSaveEdit = (e: React.FormEvent, commentId: string) => {
    e.preventDefault();
    const trimmed = editBody.trim();
    if (!trimmed || updateMutation.isPending) return;
    updateMutation.mutate({ contextKey, noteId: note.id, commentId, body: trimmed });
  };

  const handleJumpSection = (sectionText: string) => {
    if (!onJumpToHeading) return;
    const normalized = normalizeCommentSectionAnchor(sectionText);
    const match = headingOptions.find((h) => h.anchor === normalized);
    if (match) onJumpToHeading(match.heading);
  };

  const availableDraftMembers = members.filter((m) => !draftMentions.includes(m.userId));
  const availableReplyMembers = members.filter((m) => !replyMentions.includes(m.userId));

  return (
    <section
      aria-label={t('sectionLabel')}
      data-testid="note-comments-panel"
      className="min-w-0 max-w-full space-y-3 rounded-lg border border-border bg-card/60 p-3 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <h3 className="text-xs font-semibold text-foreground">{t('title')}</h3>
          <Badge
            variant={openCount > 0 ? 'brand' : 'outline'}
            className="tabular-nums"
            data-testid="note-comments-open-badge"
          >
            {t('openCountBadge', { count: String(openCount) })}
          </Badge>
        </div>
      </div>

      <div
        role="group"
        aria-label={t('filterLabel')}
        className="flex flex-wrap items-center gap-1"
      >
        {NOTE_COMMENT_FILTERS.map((key) => {
          const active = filter === key;
          const count = key === 'open' ? openCount : key === 'resolved' ? resolvedCount : threads.length;
          return (
            <Button
              key={key}
              type="button"
              size="xs"
              variant={active ? 'default' : 'outline'}
              aria-pressed={active}
              onClick={() => setFilter(key)}
              data-testid={`note-comments-filter-${key}`}
              className="rounded-full max-md:min-h-11"
            >
              <span>{t(`filters.${key}`)}</span>
              <span className="tabular-nums opacity-80">({count})</span>
            </Button>
          );
        })}
      </div>

      <form onSubmit={handleSubmitRoot} className="min-w-0 max-w-full space-y-2 rounded-md border border-border/80 bg-muted/20 p-2.5">
        {headingOptions.length > 0 && (
          <div className="min-w-0 max-w-full space-y-1">
            <label htmlFor={`${fieldId}-section`} className="block text-xs font-medium text-muted-foreground">
              {t('sectionLabelInput')}
            </label>
            <NativeSelect
              id={`${fieldId}-section`}
              size="sm"
              value={draftSection}
              onChange={(e) => setDraftSection(e.target.value)}
              disabled={createMutation.isPending}
              data-testid="note-comment-section-select"
              className="w-full min-w-0 max-w-full text-xs max-md:min-h-11"
            >
              <NativeSelectOption value="">{t('sectionGeneral')}</NativeSelectOption>
              {headingOptions.map((h) => (
                <NativeSelectOption key={h.id} value={h.anchor}>
                  {`${'#'.repeat(h.level)} ${h.anchor}`}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}

        <div className="space-y-1">
          <label htmlFor={`${fieldId}-body`} className="sr-only">
            {t('bodyLabel')}
          </label>
          <Textarea
            id={`${fieldId}-body`}
            value={draftBody}
            onChange={(e) => setDraftBody(e.target.value)}
            maxLength={NOTE_COMMENT_BODY_MAX}
            rows={2}
            disabled={createMutation.isPending}
            placeholder={t('bodyPlaceholder')}
            data-testid="note-comment-composer-input"
            className="min-h-16 text-xs"
          />
        </div>

        {inlineMentionSuggestions.length > 0 && (
          <div
            role="group"
            aria-label={t('mentionSuggestionsLabel')}
            data-testid="note-comment-inline-mentions"
            className="flex flex-wrap gap-1 rounded-md border border-border bg-popover p-1.5"
          >
            {inlineMentionSuggestions.map((m) => (
              <Button
                key={m.userId}
                type="button"
                size="xs"
                variant="outline"
                onClick={() => addDraftMention(m.userId, true)}
                data-testid={`note-comment-inline-mention-${m.userId}`}
                className="max-w-full max-md:min-h-11"
              >
                <span className="truncate">@{resolveCommentMemberLabel(m)}</span>
              </Button>
            ))}
          </div>
        )}

        {draftMentions.length > 0 && (
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1" data-testid="note-comment-selected-mentions">
            {draftMentions.map((uid) => {
              const member = memberById.get(uid);
              const label = member ? resolveCommentMemberLabel(member) : uid;
              return (
                <Badge key={uid} variant="secondary" className="min-w-0 max-w-full gap-1 pr-1">
                  <span className="min-w-0 truncate">@{label}</span>
                  <button
                    type="button"
                    onClick={() => removeDraftMention(uid)}
                    aria-label={t('removeMentionAria', { name: label })}
                    className="inline-flex size-6 shrink-0 items-center justify-center rounded-full hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:size-11"
                  >
                    <ProjectIcon name="remove" className="size-3" />
                  </button>
                </Badge>
              );
            })}
          </div>
        )}

        <div className="flex min-w-0 max-w-full flex-wrap items-center justify-between gap-2">
          {members.length > 0 ? (
            <div className="min-w-0 max-w-full flex-1 basis-36">
              <label htmlFor={`${fieldId}-mention`} className="sr-only">
                {t('mentionPickerLabel')}
              </label>
              <NativeSelect
                id={`${fieldId}-mention`}
                size="sm"
                value=""
                disabled={createMutation.isPending || availableDraftMembers.length === 0 || draftMentions.length >= NOTE_COMMENT_MENTIONS_MAX}
                onChange={(e) => {
                  if (e.target.value) addDraftMention(e.target.value, false);
                }}
                data-testid="note-comment-mention-select"
                className="w-full min-w-0 max-w-full text-xs max-md:min-h-11"
              >
                <NativeSelectOption value="">
                  {draftMentions.length >= NOTE_COMMENT_MENTIONS_MAX
                    ? t('mentionLimitReached')
                    : t('mentionPlaceholder')}
                </NativeSelectOption>
                {availableDraftMembers.map((m) => (
                  <NativeSelectOption key={m.userId} value={m.userId}>
                    {`@${resolveCommentMemberLabel(m)}${currentUserId && m.userId === currentUserId ? ` (${t('youTag')})` : ''}`}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          ) : null}
          <Button
            type="submit"
            size="sm"
            loading={createMutation.isPending && createMutation.variables?.parentCommentId === null}
            disabled={draftBody.trim().length === 0 || createMutation.isPending}
            data-testid="note-comment-submit"
            className="shrink-0 max-md:min-h-11"
          >
            {t('postButton')}
          </Button>
        </div>
      </form>

      {actionError ? <ErrorText>{errorMessage(actionError)}</ErrorText> : null}
      {commentsQuery.error ? <ErrorText>{errorMessage(commentsQuery.error)}</ErrorText> : null}

      {commentsQuery.isPending && !skipLiveQueries && comments.length === 0 ? (
        <ListSkeleton />
      ) : filteredThreads.length === 0 ? (
        <p className="py-1 text-xs text-subtle-foreground" data-testid="note-comments-empty">
          {filter === 'resolved'
            ? t('emptyResolved')
            : filter === 'open' && resolvedCount > 0
              ? t('emptyOpenHasResolved')
              : t('empty')}
        </p>
      ) : (
        <ul className="min-w-0 max-w-full space-y-2.5" data-testid="note-comments-list">
          {filteredThreads.map(({ root, replies }) => {
            const isResolved = root.resolvedAt !== null;
            const canEditRoot = canEditNoteComment(root, currentUserId);
            const canModerateRoot = canResolveOrDeleteNoteComment(root, note, currentUserId, role);
            const rootTodoId = createdTodoByComment[root.id];
            const matchingHeading = root.sectionHeading
              ? headingOptions.find((h) => h.anchor === normalizeCommentSectionAnchor(root.sectionHeading!))
              : undefined;

            return (
              <li
                key={root.id}
                data-testid={`note-comment-thread-${root.id}`}
                data-resolved={isResolved ? 'true' : 'false'}
                className={cn(
                  'min-w-0 max-w-full space-y-2 rounded-lg border p-2.5',
                  isResolved ? 'border-border/70 bg-muted/20' : 'border-border bg-card',
                )}
              >
                <div className="flex min-w-0 max-w-full flex-wrap items-center justify-between gap-1.5">
                  <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
                    <span className="max-w-full truncate font-medium text-foreground">
                      {root.authorName ?? t('unknownAuthor')}
                    </span>
                    <span className="text-xs text-subtle-foreground tabular-nums">
                      {f.dateTime(root.createdAt)}
                    </span>
                  </div>
                  {isResolved && (
                    <Badge variant="success" data-testid={`note-comment-resolved-badge-${root.id}`}>
                      {t('resolvedBadge')}
                    </Badge>
                  )}
                </div>

                {root.sectionHeading && (
                  <div className="min-w-0 max-w-full">
                    {matchingHeading && onJumpToHeading ? (
                      <button
                        type="button"
                        onClick={() => handleJumpSection(root.sectionHeading!)}
                        data-testid={`note-comment-section-${root.id}`}
                        className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs font-medium text-link hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11"
                      >
                        <ProjectIcon name="link" className="size-3 shrink-0" />
                        <span className="truncate">{root.sectionHeading}</span>
                      </button>
                    ) : (
                      <Badge variant="outline" className="min-w-0 max-w-full" data-testid={`note-comment-section-${root.id}`}>
                        <span className="min-w-0 truncate">{root.sectionHeading}</span>
                      </Badge>
                    )}
                  </div>
                )}

                {editingId === root.id ? (
                  <form onSubmit={(e) => handleSaveEdit(e, root.id)} className="space-y-2">
                    <label htmlFor={`${fieldId}-edit-${root.id}`} className="sr-only">
                      {t('editBodyLabel')}
                    </label>
                    <Textarea
                      id={`${fieldId}-edit-${root.id}`}
                      value={editBody}
                      onChange={(e) => setEditBody(e.target.value)}
                      maxLength={NOTE_COMMENT_BODY_MAX}
                      rows={2}
                      disabled={updateMutation.isPending}
                      data-testid={`note-comment-edit-input-${root.id}`}
                      className="min-h-14 text-xs"
                    />
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="submit"
                        size="xs"
                        loading={updateMutation.isPending}
                        disabled={editBody.trim().length === 0 || updateMutation.isPending}
                        data-testid={`note-comment-edit-save-${root.id}`}
                        className="max-md:min-h-11"
                      >
                        {t('saveEditButton')}
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={updateMutation.isPending}
                        onClick={() => {
                          setEditingId(null);
                          setEditBody('');
                        }}
                        className="max-md:min-h-11"
                      >
                        {t('cancelButton')}
                      </Button>
                    </div>
                  </form>
                ) : (
                  <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-foreground" data-testid={`note-comment-body-${root.id}`}>
                    {root.body}
                  </p>
                )}

                {root.mentionedUsers.length > 0 && (
                  <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1" data-testid={`note-comment-mentions-${root.id}`}>
                    {root.mentionedUsers.map((u) => (
                      <Badge key={u.userId} variant="brand" className="min-w-0 max-w-full" data-testid="note-comment-mention-chip">
                        <span className="min-w-0 truncate">@{u.name ?? t('unknownAuthor')}</span>
                      </Badge>
                    ))}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-1 pt-0.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setReplyingToId((prev) => (prev === root.id ? null : root.id));
                      setReplyBody('');
                      setReplyMentions([]);
                    }}
                    data-testid={`note-comment-reply-btn-${root.id}`}
                    className="max-md:min-h-11"
                  >
                    {t('replyButton')}
                  </Button>

                  {canEditRoot && editingId !== root.id && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => {
                        setEditingId(root.id);
                        setEditBody(root.body);
                      }}
                      data-testid={`note-comment-edit-btn-${root.id}`}
                      className="max-md:min-h-11"
                    >
                      {t('editButton')}
                    </Button>
                  )}

                  {canModerateRoot && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={resolveMutation.isPending}
                      onClick={() =>
                        resolveMutation.mutate({
                          contextKey,
                          noteId: note.id,
                          commentId: root.id,
                          resolved: !isResolved,
                        })
                      }
                      data-testid={`note-comment-resolve-btn-${root.id}`}
                      className="max-md:min-h-11"
                    >
                      {isResolved ? t('reopenButton') : t('resolveButton')}
                    </Button>
                  )}

                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={Boolean(rootTodoId) || createTodoMutation.isPending}
                    loading={createTodoMutation.isPending && createTodoMutation.variables?.comment.id === root.id}
                    onClick={() => createTodoMutation.mutate({ contextKey, comment: root })}
                    data-testid={`note-comment-todo-btn-${root.id}`}
                    className="max-md:min-h-11"
                  >
                    <ProjectIcon name="checklist" className="size-3" />
                    <span>{rootTodoId ? t('todoCreatedButton') : t('createTodoButton')}</span>
                  </Button>

                  {canModerateRoot && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={deleteMutation.isPending}
                      onClick={() => deleteMutation.mutate({ contextKey, noteId: note.id, commentId: root.id })}
                      data-testid={`note-comment-delete-btn-${root.id}`}
                      className="text-destructive hover:text-destructive max-md:min-h-11"
                    >
                      {t('deleteButton')}
                    </Button>
                  )}
                </div>

                {replies.length > 0 && (
                  <ul className="min-w-0 max-w-full space-y-2 border-l-2 border-border pl-2.5 pt-1" data-testid={`note-comment-replies-${root.id}`}>
                    {replies.map((reply) => {
                      const canEditReply = canEditNoteComment(reply, currentUserId);
                      const canDeleteReply = canResolveOrDeleteNoteComment(reply, note, currentUserId, role);
                      const replyTodoId = createdTodoByComment[reply.id];
                      return (
                        <li
                          key={reply.id}
                          data-testid={`note-comment-reply-${reply.id}`}
                          className="min-w-0 max-w-full space-y-1.5 rounded-md bg-muted/30 p-2"
                        >
                          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
                            <span className="max-w-full truncate font-medium text-foreground">
                              {reply.authorName ?? t('unknownAuthor')}
                            </span>
                            <span className="text-xs text-subtle-foreground tabular-nums">
                              {f.dateTime(reply.createdAt)}
                            </span>
                          </div>

                          {editingId === reply.id ? (
                            <form onSubmit={(e) => handleSaveEdit(e, reply.id)} className="space-y-1.5">
                              <label htmlFor={`${fieldId}-edit-${reply.id}`} className="sr-only">
                                {t('editBodyLabel')}
                              </label>
                              <Textarea
                                id={`${fieldId}-edit-${reply.id}`}
                                value={editBody}
                                onChange={(e) => setEditBody(e.target.value)}
                                maxLength={NOTE_COMMENT_BODY_MAX}
                                rows={2}
                                disabled={updateMutation.isPending}
                                data-testid={`note-comment-edit-input-${reply.id}`}
                                className="min-h-14 text-xs"
                              />
                              <div className="flex flex-wrap items-center gap-1">
                                <Button
                                  type="submit"
                                  size="xs"
                                  loading={updateMutation.isPending}
                                  disabled={editBody.trim().length === 0 || updateMutation.isPending}
                                  data-testid={`note-comment-edit-save-${reply.id}`}
                                  className="max-md:min-h-11"
                                >
                                  {t('saveEditButton')}
                                </Button>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  onClick={() => {
                                    setEditingId(null);
                                    setEditBody('');
                                  }}
                                  className="max-md:min-h-11"
                                >
                                  {t('cancelButton')}
                                </Button>
                              </div>
                            </form>
                          ) : (
                            <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-foreground" data-testid={`note-comment-body-${reply.id}`}>
                              {reply.body}
                            </p>
                          )}

                          {reply.mentionedUsers.length > 0 && (
                            <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
                              {reply.mentionedUsers.map((u) => (
                                <Badge key={u.userId} variant="brand" className="min-w-0 max-w-full" data-testid="note-comment-mention-chip">
                                  <span className="min-w-0 truncate">@{u.name ?? t('unknownAuthor')}</span>
                                </Badge>
                              ))}
                            </div>
                          )}

                          <div className="flex flex-wrap items-center gap-1">
                            {canEditReply && editingId !== reply.id && (
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                onClick={() => {
                                  setEditingId(reply.id);
                                  setEditBody(reply.body);
                                }}
                                data-testid={`note-comment-edit-btn-${reply.id}`}
                                className="max-md:min-h-11"
                              >
                                {t('editButton')}
                              </Button>
                            )}
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={Boolean(replyTodoId) || createTodoMutation.isPending}
                              loading={createTodoMutation.isPending && createTodoMutation.variables?.comment.id === reply.id}
                              onClick={() => createTodoMutation.mutate({ contextKey, comment: reply })}
                              data-testid={`note-comment-todo-btn-${reply.id}`}
                              className="max-md:min-h-11"
                            >
                              <ProjectIcon name="checklist" className="size-3" />
                              <span>{replyTodoId ? t('todoCreatedButton') : t('createTodoButton')}</span>
                            </Button>
                            {canDeleteReply && (
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost"
                                disabled={deleteMutation.isPending}
                                onClick={() => deleteMutation.mutate({ contextKey, noteId: note.id, commentId: reply.id })}
                                data-testid={`note-comment-delete-btn-${reply.id}`}
                                className="text-destructive hover:text-destructive max-md:min-h-11"
                              >
                                {t('deleteButton')}
                              </Button>
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}

                {replyingToId === root.id && (
                  <form
                    onSubmit={(e) => handleSubmitReply(e, root.id)}
                    className="space-y-2 border-l-2 border-primary/40 pl-2.5 pt-1"
                    data-testid={`note-comment-reply-form-${root.id}`}
                  >
                    <label htmlFor={`${fieldId}-reply-${root.id}`} className="sr-only">
                      {t('replyPlaceholder')}
                    </label>
                    <Textarea
                      id={`${fieldId}-reply-${root.id}`}
                      value={replyBody}
                      onChange={(e) => setReplyBody(e.target.value)}
                      maxLength={NOTE_COMMENT_BODY_MAX}
                      rows={2}
                      disabled={createMutation.isPending}
                      placeholder={t('replyPlaceholder')}
                      data-testid={`note-comment-reply-input-${root.id}`}
                      className="min-h-14 text-xs"
                    />
                    {replyMentions.length > 0 && (
                      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
                        {replyMentions.map((uid) => {
                          const member = memberById.get(uid);
                          const label = member ? resolveCommentMemberLabel(member) : uid;
                          return (
                            <Badge key={uid} variant="secondary" className="min-w-0 max-w-full gap-1 pr-1">
                              <span className="min-w-0 truncate">@{label}</span>
                              <button
                                type="button"
                                onClick={() => removeReplyMention(uid)}
                                aria-label={t('removeMentionAria', { name: label })}
                                className="inline-flex size-6 shrink-0 items-center justify-center rounded-full hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:size-11"
                              >
                                <ProjectIcon name="remove" className="size-3" />
                              </button>
                            </Badge>
                          );
                        })}
                      </div>
                    )}
                    <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
                      {availableReplyMembers.length > 0 && replyMentions.length < NOTE_COMMENT_MENTIONS_MAX && (
                        <NativeSelect
                          size="sm"
                          value=""
                          aria-label={t('mentionPickerLabel')}
                          disabled={createMutation.isPending}
                          onChange={(e) => {
                            if (e.target.value) addReplyMention(e.target.value);
                          }}
                          className="w-full min-w-0 max-w-44 text-xs max-md:min-h-11"
                        >
                          <NativeSelectOption value="">{t('mentionPlaceholder')}</NativeSelectOption>
                          {availableReplyMembers.map((m) => (
                            <NativeSelectOption key={m.userId} value={m.userId}>
                              @{resolveCommentMemberLabel(m)}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      )}
                      <Button
                        type="submit"
                        size="xs"
                        loading={createMutation.isPending && createMutation.variables?.parentCommentId === root.id}
                        disabled={replyBody.trim().length === 0 || createMutation.isPending}
                        data-testid={`note-comment-reply-submit-${root.id}`}
                        className="max-md:min-h-11"
                      >
                        {t('sendReplyButton')}
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        disabled={createMutation.isPending}
                        onClick={() => {
                          setReplyingToId(null);
                          setReplyBody('');
                          setReplyMentions([]);
                        }}
                        className="max-md:min-h-11"
                      >
                        {t('cancelButton')}
                      </Button>
                    </div>
                  </form>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
