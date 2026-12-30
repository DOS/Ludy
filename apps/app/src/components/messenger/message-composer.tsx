// SPDX-License-Identifier: AGPL-3.0-only
// Compact Lark/Slack-style inside-box message composer for Ludy Messenger (#9639, #13436, #13701):
// single rounded container with auto-growing input, toggleable Aa Markdown toolbar, Unicode emoji
// picker popover, unified @ mention trigger (listing @Vy, hired AI coworkers, and teammates),
// expand/collapse mode, and inside-box Send button.
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { useTranslations } from 'use-intl';
import {
  MESSENGER_DOC_MAX_BYTES,
  MESSENGER_IMAGE_MAX_BYTES,
  MESSENGER_INLINE_IMAGE_TYPES,
  MESSENGER_MAX_ATTACHMENTS,
  type MessengerMentionCandidatesResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { Textarea } from '@ludy/ui/components/textarea';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { cn } from '@ludy/ui/lib/utils';
import type { AiAvailabilityStatus } from '../../lib/ai-availability.ts';
import { errorMessage } from '../../lib/api.ts';
import {
  deleteMessengerDraftAttachment,
  extractClipboardFiles,
  uploadMessengerAttachment,
} from '../../lib/attachments.ts';
import { resolveMessengerVyStatus } from '../../lib/messenger.ts';
import { toast } from '../../lib/toast.ts';
import {
  MESSENGER_EMOJI_CATEGORIES,
  applyMessengerFormat,
  insertMentionInsideFormatMarkers,
  insertTextAtCaret,
  needsSpaceBeforeMentionTrigger,
  type MessengerEmojiCategory,
  type MessengerFormatAction,
} from '../../lib/messenger-markdown.ts';
import {
  buildFallbackCoworkers,
  buildMentionCandidateGroups,
  detectCoworkerMentionsClient,
  findActiveMentionQuery,
  insertMentionToken,
  prunePickedHumansToDraft,
  resolveSubmissionMentions,
  type MentionQueryRange,
  type PickedHumanMention,
  type UnifiedMentionCandidate,
} from '../../lib/messenger-mentions.ts';
import { MessengerMentionPopover } from './mention-popover.tsx';
import {
  MessengerDraftAttachments,
  type MessengerDraftAttachment,
} from './message-attachments.tsx';

export interface MessengerComposerProps {
  channelId?: string | undefined;
  orgSlug?: string | undefined;
  channelName: string;
  isDm?: boolean;
  placeholderOverride?: string;
  gmName: string;
  canUseVy: boolean;
  permissionsLoaded: boolean;
  aiStatus: AiAvailabilityStatus;
  mentionCandidates?: MessengerMentionCandidatesResult | undefined;
  onMentionQueryChange?: ((query: string) => void) | undefined;
  currentUserId?: string | undefined;
  disabled?: boolean;
  sending?: boolean;
  onSend: (
    body: string,
    mentions?: string[],
    attachmentFileIds?: string[],
    clientIdempotencyKey?: string,
  ) => void | Promise<unknown>;
  prefillDraft?: { text: string; seq: number } | null;
  testIdPrefix?: string;
}

const MAX_MESSAGE_LENGTH = 10_000;
const AUTO_GROW_MAX_PX = 160;
const INLINE_IMAGE_SET: ReadonlySet<string> = new Set(MESSENGER_INLINE_IMAGE_TYPES);

/**
 * Pure merge helper for failed message sends (#13911):
 * restores previously submitted attachments first and appends newly attached items,
 * deduplicating by draft id and uploaded fileId, capped at `max`.
 */
export function mergeRestoredDraftAttachments<
  T extends { id: string; status: string; uploaded?: { fileId: string } | undefined },
>(
  saved: readonly T[],
  current: readonly T[],
  max: number = MESSENGER_MAX_ATTACHMENTS,
): { merged: T[]; dropped: T[] } {
  const seenIds = new Set<string>();
  const seenFileIds = new Set<string>();
  const merged: T[] = [];
  const dropped: T[] = [];

  for (const item of [...saved, ...current]) {
    const fileId = item.uploaded?.fileId.toLowerCase();
    if (seenIds.has(item.id) || (fileId && seenFileIds.has(fileId))) {
      continue;
    }
    seenIds.add(item.id);
    if (fileId) seenFileIds.add(fileId);
    if (merged.length < max) {
      merged.push(item);
    } else {
      dropped.push(item);
    }
  }
  return { merged, dropped };
}
const BLOCKED_ACTIVE_EXTENSIONS = /\.(?:svg|svgz|html?|xhtml|xml|xsl|xslt|js|mjs|cjs|jsx|ts|tsx|css|php|phtml|asp|aspx|jsp|sh|bat|cmd|ps1|exe|dll|msi|scr|jar|vbs|vbe|hta|lnk|pif|wsf|wsh|reg|inf)$/i;
const FILE_INPUT_ACCEPT =
  'image/jpeg,image/png,image/webp,image/gif,application/pdf,.docx,.xlsx,.zip,.txt,.csv,.md';

function normalizeFilenameForCheck(rawName: string): string {
  // oxlint-disable-next-line no-control-regex
  return rawName.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[.\s]+$/g, '').trim().toLowerCase();
}

const ICON_SVG_PROPS = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.75,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true,
  className: 'size-4 shrink-0',
};

const FORMAT_BUTTONS: ReadonlyArray<{
  readonly action: MessengerFormatAction;
  readonly labelKey:
    | 'formatBold'
    | 'formatItalic'
    | 'formatStrike'
    | 'formatCode'
    | 'formatCodeBlock'
    | 'formatBulletList'
    | 'formatNumberedList'
    | 'formatQuote';
  readonly icon: ReactNode;
}> = [
  {
    action: 'bold',
    labelKey: 'formatBold',
    icon: <span className="text-xs font-bold">B</span>,
  },
  {
    action: 'italic',
    labelKey: 'formatItalic',
    icon: <span className="font-serif text-xs italic">I</span>,
  },
  {
    action: 'strike',
    labelKey: 'formatStrike',
    icon: <span className="text-xs line-through">S</span>,
  },
  {
    action: 'code',
    labelKey: 'formatCode',
    icon: (
      <svg {...ICON_SVG_PROPS} className="size-3.5 shrink-0">
        <polyline points="16 18 22 12 16 6" />
        <polyline points="8 6 2 12 8 18" />
      </svg>
    ),
  },
  {
    action: 'codeBlock',
    labelKey: 'formatCodeBlock',
    icon: (
      <svg {...ICON_SVG_PROPS} className="size-3.5 shrink-0">
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <polyline points="10 9 7 12 10 15" />
        <polyline points="14 9 17 12 14 15" />
      </svg>
    ),
  },
  {
    action: 'bulletList',
    labelKey: 'formatBulletList',
    icon: (
      <svg {...ICON_SVG_PROPS} className="size-3.5 shrink-0">
        <line x1="8" y1="6" x2="21" y2="6" />
        <line x1="8" y1="12" x2="21" y2="12" />
        <line x1="8" y1="18" x2="21" y2="18" />
        <circle cx="4" cy="6" r="1" fill="currentColor" stroke="none" />
        <circle cx="4" cy="12" r="1" fill="currentColor" stroke="none" />
        <circle cx="4" cy="18" r="1" fill="currentColor" stroke="none" />
      </svg>
    ),
  },
  {
    action: 'numberedList',
    labelKey: 'formatNumberedList',
    icon: (
      <svg {...ICON_SVG_PROPS} className="size-3.5 shrink-0">
        <line x1="10" y1="6" x2="21" y2="6" />
        <line x1="10" y1="12" x2="21" y2="12" />
        <line x1="10" y1="18" x2="21" y2="18" />
        <path d="M4 6h1v4" />
        <path d="M4 10h2" />
        <path d="M6 18H4c0-1 2-2 2-3s-1-1.5-2-1" />
      </svg>
    ),
  },
  {
    action: 'quote',
    labelKey: 'formatQuote',
    icon: (
      <svg {...ICON_SVG_PROPS} className="size-3.5 shrink-0">
        <path d="M3 21c3 0 7-1 7-8V5c0-1.25-.75-2-2-2H4c-1.25 0-2 .75-2 2v6c0 1.25.75 2 2 2h3c0 4-1 5-4 5" />
        <path d="M14 21c3 0 7-1 7-8V5c0-1.25-.75-2-2-2h-4c-1.25 0-2 .75-2 2v6c0 1.25.75 2 2 2h3c0 4-1 5-4 5" />
      </svg>
    ),
  },
];

function focusAndSelect(el: HTMLTextAreaElement | null, start: number, end: number): void {
  const apply = () => {
    if (!el) return;
    if (typeof el.focus === 'function') el.focus();
    if (typeof el.setSelectionRange === 'function') {
      el.setSelectionRange(start, end);
    }
  };
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(apply);
  } else {
    apply();
  }
}

export function MessengerComposer({
  channelId,
  orgSlug,
  channelName,
  isDm = false,
  placeholderOverride,
  gmName,
  canUseVy,
  permissionsLoaded,
  aiStatus,
  mentionCandidates,
  onMentionQueryChange,
  currentUserId,
  disabled = false,
  sending = false,
  onSend,
  prefillDraft = null,
  testIdPrefix = 'messenger-composer',
}: MessengerComposerProps) {
  const t = useTranslations('messenger.composer');
  const tAtt = useTranslations('messenger.attachments');
  const [draft, setDraft] = useState('');
  const [draftAttachments, setDraftAttachments] = useState<MessengerDraftAttachment[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const [pickedHumans, setPickedHumans] = useState<PickedHumanMention[]>([]);
  const [pickedCoworkerAliases, setPickedCoworkerAliases] = useState<string[]>([]);
  const [mentionRange, setMentionRange] = useState<MentionQueryRange | null>(null);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [formatOpen, setFormatOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [emojiCategory, setEmojiCategory] = useState<MessengerEmojiCategory['id']>('smileys');

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const previewUrlsRef = useRef<Set<string>>(new Set());
  const reservedCountRef = useRef(0);
  const removedDraftIdsRef = useRef<Set<string>>(new Set());
  const sentFileIdsRef = useRef<Set<string>>(new Set());
  const pendingIdempotencyRef = useRef<{ signature: string; key: string } | null>(null);
  const draftAttachmentsRef = useRef<MessengerDraftAttachment[]>([]);
  const updateDraftAttachments = useCallback(
    (updater: (prev: MessengerDraftAttachment[]) => MessengerDraftAttachment[]) => {
      const next = updater(draftAttachmentsRef.current);
      draftAttachmentsRef.current = next;
      reservedCountRef.current = next.length;
      setDraftAttachments(next);
    },
    [],
  );
  const selectionRef = useRef<{ start: number; end: number }>({ start: 0, end: 0 });
  const isComposingRef = useRef(false);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listboxId = useId();
  const canAttach = Boolean(channelId && !disabled);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (blurTimerRef.current !== null) {
        clearTimeout(blurTimerRef.current);
        blurTimerRef.current = null;
      }
      for (const url of previewUrlsRef.current) {
        URL.revokeObjectURL(url);
      }
      previewUrlsRef.current.clear();
      if (channelId) {
        for (const entry of draftAttachmentsRef.current) {
          if (entry.status === 'ready' && entry.uploaded && !sentFileIdsRef.current.has(entry.uploaded.fileId)) {
            void deleteMessengerDraftAttachment(channelId, entry.uploaded.fileId, orgSlug).catch(() => {});
          }
        }
      }
    };
  }, [channelId, orgSlug]);

  const revokePreviewUrl = useCallback((url: string | null) => {
    if (!url) return;
    if (previewUrlsRef.current.has(url)) {
      previewUrlsRef.current.delete(url);
    }
    URL.revokeObjectURL(url);
  }, []);

  const handleFilesSelected = useCallback(
    (incoming: readonly File[]) => {
      if (!channelId || disabled || incoming.length === 0) return;
      const existingCount = Math.max(draftAttachmentsRef.current.length, reservedCountRef.current);
      const remaining = MESSENGER_MAX_ATTACHMENTS - existingCount;
      if (remaining <= 0) {
        toast(tAtt('tooManyFiles', { max: String(MESSENGER_MAX_ATTACHMENTS) }), 'error');
        return;
      }
      const batch = incoming.slice(0, remaining);
      if (incoming.length > remaining) {
        toast(tAtt('tooManyFiles', { max: String(MESSENGER_MAX_ATTACHMENTS) }), 'error');
      }

      for (const file of batch) {
        const lowerName = normalizeFilenameForCheck(file.name || '');
        const lowerMime = (file.type || '').split(';')[0]?.trim().toLowerCase() ?? '';
        if (file.size < 1) {
          toast(tAtt('emptyFile'), 'error');
          continue;
        }
        if (
          BLOCKED_ACTIVE_EXTENSIONS.test(lowerName) ||
          lowerMime === 'image/svg+xml' ||
          lowerMime === 'text/html' ||
          lowerMime === 'application/xhtml+xml' ||
          lowerMime === 'application/xml' ||
          lowerMime === 'text/xml' ||
          lowerMime === 'text/javascript' ||
          lowerMime === 'application/javascript' ||
          lowerMime === 'text/css'
        ) {
          toast(tAtt('unsupportedType'), 'error');
          continue;
        }
        const isImage = INLINE_IMAGE_SET.has(lowerMime);
        const maxBytes = isImage ? MESSENGER_IMAGE_MAX_BYTES : MESSENGER_DOC_MAX_BYTES;
        if (file.size > maxBytes) {
          toast(
            tAtt(isImage ? 'imageTooLarge' : 'fileTooLarge', { name: file.name || 'dinh-kem' }),
            'error',
          );
          continue;
        }

        const itemId =
          typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const previewUrl =
          isImage && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
            ? URL.createObjectURL(file)
            : null;
        if (previewUrl) previewUrlsRef.current.add(previewUrl);

        reservedCountRef.current += 1;
        const nextItem: MessengerDraftAttachment = {
          id: itemId,
          file,
          filename: file.name || 'dinh-kem',
          sizeBytes: file.size,
          contentType: lowerMime || 'application/octet-stream',
          previewUrl,
          status: 'uploading',
        };
        updateDraftAttachments((prev) => [...prev, nextItem]);

        void uploadMessengerAttachment(channelId, file, orgSlug)
          .then((uploaded) => {
            if (!mountedRef.current || removedDraftIdsRef.current.has(itemId)) {
              removedDraftIdsRef.current.delete(itemId);
              void deleteMessengerDraftAttachment(channelId, uploaded.fileId, orgSlug).catch(() => {});
              return;
            }
            updateDraftAttachments((prev) =>
              prev.map((entry) =>
                entry.id === itemId
                  ? {
                      ...entry,
                      filename: uploaded.filename,
                      sizeBytes: uploaded.sizeBytes,
                      contentType: uploaded.contentType,
                      status: 'ready',
                      uploaded,
                    }
                  : entry,
              ),
            );
          })
          .catch((err) => {
            if (!mountedRef.current) return;
            if (removedDraftIdsRef.current.has(itemId)) {
              removedDraftIdsRef.current.delete(itemId);
              return;
            }
            updateDraftAttachments((prev) =>
              prev.map((entry) =>
                entry.id === itemId
                  ? { ...entry, status: 'error', errorText: errorMessage(err) }
                  : entry,
              ),
            );
          });
      }
    },
    [channelId, disabled, orgSlug, tAtt, updateDraftAttachments],
  );

  const handleRemoveDraftAttachment = useCallback(
    (id: string) => {
      const target = draftAttachmentsRef.current.find((entry) => entry.id === id);
      if (target?.status === 'uploading') {
        removedDraftIdsRef.current.add(id);
      }
      const draftToDelete = target?.status === 'ready' && target.uploaded ? target.uploaded.fileId : null;
      if (target?.previewUrl) revokePreviewUrl(target.previewUrl);
      updateDraftAttachments((prev) => prev.filter((entry) => entry.id !== id));
      if (draftToDelete && channelId) {
        void deleteMessengerDraftAttachment(channelId, draftToDelete, orgSlug).catch(() => {});
      }
    },
    [channelId, orgSlug, revokePreviewUrl, updateDraftAttachments],
  );

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      if (!canAttach) return;
      // Copies from Excel/Word often carry both plain text and a rendered PNG; preserve text paste.
      if ((event.clipboardData?.getData('text/plain') ?? '').length > 0) return;
      const files = extractClipboardFiles(event.clipboardData);
      if (files.length === 0) return;
      event.preventDefault();
      handleFilesSelected(files);
    },
    [canAttach, handleFilesSelected],
  );

  const handleDragOver = (event: DragEvent<HTMLFormElement>) => {
    if (!canAttach) return;
    if (event.dataTransfer?.types && !Array.from(event.dataTransfer.types).includes('Files')) {
      return;
    }
    event.preventDefault();
    if (!dragActive) setDragActive(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLFormElement>) => {
    if (!dragActive) return;
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setDragActive(false);
  };

  const handleDrop = (event: DragEvent<HTMLFormElement>) => {
    if (!canAttach) return;
    event.preventDefault();
    setDragActive(false);
    const dropped = Array.from(event.dataTransfer?.files ?? []);
    if (dropped.length > 0) {
      handleFilesSelected(dropped);
    }
  };

  useEffect(() => {
    if (!prefillDraft) return;
    setDraft((prev) => (prev.trim().length > 0 ? `${prev.trimEnd()}\n${prefillDraft.text}` : prefillDraft.text));
    textareaRef.current?.focus();
  }, [prefillDraft]);

  // Smooth JS auto-grow fallback alongside CSS field-sizing-content for older browsers.
  useEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof window === 'undefined' || !el.style) return;
    if (expanded) {
      el.style.height = '';
      return;
    }
    el.style.height = 'auto';
    if (draft.length > 0 && el.scrollHeight > 0) {
      el.style.height = `${Math.min(el.scrollHeight, AUTO_GROW_MAX_PX)}px`;
    } else {
      el.style.height = '';
    }
  }, [draft, expanded]);

  const recordSelection = (el: HTMLTextAreaElement | null) => {
    if (!el) return;
    const len = el.value?.length ?? draft.length;
    const start = typeof el.selectionStart === 'number' ? el.selectionStart : len;
    const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : start;
    selectionRef.current = { start, end };
  };

  const vyStatus = resolveMessengerVyStatus({ canUseVy, permissionsLoaded, aiStatus });
  const vyEnabled = vyStatus === 'ready';

  const effectiveCoworkers = useMemo(
    () =>
      mentionCandidates?.coworkers && mentionCandidates.coworkers.length > 0
        ? mentionCandidates.coworkers
        : buildFallbackCoworkers(gmName),
    [mentionCandidates?.coworkers, gmName],
  );

  const pickedHumanNameSet = useMemo(() => {
    const set = new Set<string>();
    for (const h of pickedHumans) {
      const norm = h.displayName.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
      if (norm) set.add(norm);
    }
    return set;
  }, [pickedHumans]);

  const mentionedCoworkerKeys = useMemo(
    () => detectCoworkerMentionsClient(draft, effectiveCoworkers, pickedHumanNameSet),
    [draft, effectiveCoworkers, pickedHumanNameSet],
  );
  const mentionsVy = mentionedCoworkerKeys.includes('gm');
  const mentionedCoworkers = useMemo(
    () =>
      mentionedCoworkerKeys
        .map((key) => effectiveCoworkers.find((cw) => cw.coworkerKey === key))
        .filter((cw): cw is NonNullable<typeof cw> => cw !== undefined),
    [mentionedCoworkerKeys, effectiveCoworkers],
  );
  const unhiredMentioned = useMemo(
    () => mentionedCoworkers.find((cw) => cw.readiness === 'unhired' || cw.readiness === 'disabled') ?? null,
    [mentionedCoworkers],
  );

  const popoverOpen = !disabled && mentionRange !== null && dismissedAt !== mentionRange.start;
  const activeMentionQueryText = popoverOpen ? (mentionRange?.query ?? '') : '';

  useEffect(() => {
    onMentionQueryChange?.(activeMentionQueryText);
  }, [activeMentionQueryText, onMentionQueryChange]);

  const candidateGroups = useMemo(
    () =>
      popoverOpen && mentionRange
        ? buildMentionCandidateGroups(mentionCandidates, mentionRange.query, {
            currentUserId,
            gmName,
            aiStatus,
          })
        : { humans: [], coworkers: [], flat: [] },
    [popoverOpen, mentionRange, mentionCandidates, currentUserId, gmName, aiStatus],
  );

  const clampedActiveIndex =
    candidateGroups.flat.length > 0
      ? Math.max(0, Math.min(activeIndex, candidateGroups.flat.length - 1))
      : 0;
  const activeCandidate = candidateGroups.flat[clampedActiveIndex] ?? null;
  const activeOptionId = popoverOpen && activeCandidate ? `${listboxId}-opt-${activeCandidate.id}` : undefined;

  const placeholder =
    placeholderOverride ??
    (isDm
      ? t('dmPlaceholder', { channel: channelName, name: gmName })
      : t('placeholder', { channel: channelName, name: gmName }));

  const syncMentionAtCaret = (value: string, cursor: number | null | undefined, resetDismiss = false) => {
    if (resetDismiss) setDismissedAt(null);
    const found = findActiveMentionQuery(value, cursor ?? value.length);
    setMentionRange((prev) => {
      if (prev && found && prev.start === found.start && prev.end === found.end && prev.query === found.query) {
        return prev;
      }
      return found;
    });
    if (!found || !mentionRange || found.query !== mentionRange.query || found.start !== mentionRange.start) {
      setActiveIndex(0);
    }
  };

  const handleSelectCandidate = (candidate: UnifiedMentionCandidate) => {
    if (blurTimerRef.current !== null) {
      clearTimeout(blurTimerRef.current);
      blurTimerRef.current = null;
    }
    const cursor = textareaRef.current?.selectionStart;
    const activeRange =
      typeof cursor === 'number' ? findActiveMentionQuery(draft, cursor) ?? mentionRange : mentionRange;
    if (!activeRange) {
      setMentionRange(null);
      return;
    }
    const inserted =
      insertMentionInsideFormatMarkers(
        draft,
        activeRange.start,
        activeRange.end,
        candidate.displayName,
        MAX_MESSAGE_LENGTH,
      ) ?? insertMentionToken(draft, activeRange, candidate.displayName, MAX_MESSAGE_LENGTH);
    if (!inserted) {
      setMentionRange(null);
      return;
    }
    setDraft(inserted.nextText);
    selectionRef.current = { start: inserted.nextCursor, end: inserted.nextCursor };
    setMentionRange(null);
    setDismissedAt(null);
    setActiveIndex(0);

    const aliasNorm = candidate.displayName.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
    if (candidate.kind === 'human') {
      setPickedHumans((prev) => {
        const withoutSameId = prev.filter((p) => p.userId.toLowerCase() !== candidate.userId.toLowerCase());
        return prunePickedHumansToDraft(inserted.nextText, [
          ...withoutSameId,
          { userId: candidate.userId, displayName: candidate.displayName },
        ]);
      });
      setPickedCoworkerAliases((prev) => prev.filter((a) => a !== aliasNorm));
    } else {
      const defaultNorm = candidate.defaultName.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
      setPickedCoworkerAliases((prev) => (prev.includes(aliasNorm) ? prev : [...prev, aliasNorm]));
      setPickedHumans((prev) =>
        prunePickedHumansToDraft(
          inserted.nextText,
          prev.filter((p) => {
            const norm = p.displayName.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
            return norm !== aliasNorm && norm !== defaultNorm;
          }),
        ),
      );
    }

    focusAndSelect(textareaRef.current, inserted.nextCursor, inserted.nextCursor);
  };

  const hasUploadingAttachment = draftAttachments.some((item) => item.status === 'uploading');
  const hasErrorAttachment = draftAttachments.some((item) => item.status === 'error');
  const readyAttachments = draftAttachments.filter(
    (item): item is MessengerDraftAttachment & { uploaded: NonNullable<MessengerDraftAttachment['uploaded']> } =>
      item.status === 'ready' && item.uploaded !== undefined,
  );

  const submit = () => {
    const trimmed = draft.trim();
    if ((!trimmed && readyAttachments.length === 0) || hasUploadingAttachment || hasErrorAttachment || disabled || sending) return;
    const savedHumans = pickedHumans;
    const savedCoworkerAliases = pickedCoworkerAliases;
    const savedAttachments = draftAttachments;
    const attachmentFileIds = readyAttachments.map((item) => item.uploaded.fileId);
    for (const id of attachmentFileIds) sentFileIdsRef.current.add(id);
    const resolvedMentions = resolveSubmissionMentions(
      trimmed,
      savedHumans,
      mentionCandidates,
      new Set(savedCoworkerAliases),
    );
    const submitSignature = JSON.stringify({
      body: trimmed,
      mentions: resolvedMentions,
      attachmentFileIds,
    });
    const clientIdempotencyKey =
      pendingIdempotencyRef.current && pendingIdempotencyRef.current.signature === submitSignature
        ? pendingIdempotencyRef.current.key
        : typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    pendingIdempotencyRef.current = { signature: submitSignature, key: clientIdempotencyKey };
    setDraft('');
    updateDraftAttachments(() => []);
    selectionRef.current = { start: 0, end: 0 };
    setPickedHumans([]);
    setPickedCoworkerAliases([]);
    setMentionRange(null);
    setDismissedAt(null);
    setActiveIndex(0);
    setExpanded(false);
    Promise.resolve(
      onSend(
        trimmed,
        resolvedMentions.length > 0 ? resolvedMentions : undefined,
        attachmentFileIds.length > 0 ? attachmentFileIds : undefined,
        clientIdempotencyKey,
      ),
    )
      .then(() => {
        if (pendingIdempotencyRef.current?.key === clientIdempotencyKey) {
          pendingIdempotencyRef.current = null;
        }
        for (const item of savedAttachments) {
          if (item.previewUrl) revokePreviewUrl(item.previewUrl);
        }
      })
      .catch(() => {
        for (const id of attachmentFileIds) sentFileIdsRef.current.delete(id);
        if (!mountedRef.current) {
          for (const item of savedAttachments) {
            if (item.previewUrl) revokePreviewUrl(item.previewUrl);
            if (item.status === 'ready' && item.uploaded && channelId) {
              void deleteMessengerDraftAttachment(channelId, item.uploaded.fileId, orgSlug).catch(() => {});
            }
          }
          return;
        }
        // Restore draft, tracked mentions, and merge restored attachments with any attached while send was in flight.
        // Keep pendingIdempotencyRef intact so retrying the original message payload reuses its idempotency key.
        setDraft((prev) => (prev.trim().length === 0 ? trimmed : prev));
        const { merged, dropped } = mergeRestoredDraftAttachments(
          savedAttachments,
          draftAttachmentsRef.current,
          MESSENGER_MAX_ATTACHMENTS,
        );
        updateDraftAttachments(() => merged);
        if (dropped.length > 0) {
          for (const item of dropped) {
            if (item.status === 'uploading') {
              removedDraftIdsRef.current.add(item.id);
            }
            if (item.previewUrl) revokePreviewUrl(item.previewUrl);
            if (item.status === 'ready' && item.uploaded && channelId) {
              void deleteMessengerDraftAttachment(channelId, item.uploaded.fileId, orgSlug).catch(() => {});
            }
          }
          toast(
            tAtt('mergedAttachmentsDropped', {
              max: String(MESSENGER_MAX_ATTACHMENTS),
              count: String(dropped.length),
            }),
            'error',
          );
        }
        setPickedHumans((prev) => (prev.length === 0 ? savedHumans : prev));
        setPickedCoworkerAliases((prev) => (prev.length === 0 ? savedCoworkerAliases : prev));
      });
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submit();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Strictly respect Vietnamese IME composition (Telex/VNI/macOS): never intercept keys while composing.
    if (isComposingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) {
      return;
    }

    if (popoverOpen) {
      if (event.key === 'Escape') {
        event.preventDefault();
        if (mentionRange) setDismissedAt(mentionRange.start);
        setMentionRange(null);
        setActiveIndex(0);
        return;
      }
      if (candidateGroups.flat.length > 0) {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          setActiveIndex((prev) => (prev + 1) % candidateGroups.flat.length);
          return;
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          setActiveIndex((prev) => (prev - 1 + candidateGroups.flat.length) % candidateGroups.flat.length);
          return;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          event.preventDefault();
          const chosen = candidateGroups.flat[clampedActiveIndex] ?? candidateGroups.flat[0];
          if (chosen) handleSelectCandidate(chosen);
          return;
        }
      }
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      submit();
    }
  };

  const handleTriggerMentionPicker = () => {
    if (disabled) return;
    if (blurTimerRef.current !== null) {
      clearTimeout(blurTimerRef.current);
      blurTimerRef.current = null;
    }
    const el = textareaRef.current;
    const rawCursor =
      el && typeof el.selectionStart === 'number' ? el.selectionStart : selectionRef.current.start;
    const cursor = Math.max(0, Math.min(rawCursor, draft.length));
    const before = draft.slice(0, cursor);
    const after = draft.slice(cursor);
    const needsSpace = needsSpaceBeforeMentionTrigger(before, after);
    const prefix = needsSpace ? ' @' : '@';
    const nextDraft = `${before}${prefix}${after}`;
    if (nextDraft.length > MAX_MESSAGE_LENGTH) return;
    const nextCursor = cursor + prefix.length;
    setDraft(nextDraft);
    selectionRef.current = { start: nextCursor, end: nextCursor };
    setDismissedAt(null);
    setMentionRange({ start: nextCursor - 1, end: nextCursor, query: '' });
    setActiveIndex(0);
    focusAndSelect(el, nextCursor, nextCursor);
  };

  const handleApplyFormat = (action: MessengerFormatAction) => {
    if (disabled) return;
    const el = textareaRef.current;
    const start =
      el && typeof el.selectionStart === 'number' && el.selectionStart <= draft.length
        ? el.selectionStart
        : Math.min(selectionRef.current.start, draft.length);
    const end =
      el && typeof el.selectionEnd === 'number' && el.selectionEnd <= draft.length
        ? el.selectionEnd
        : Math.min(selectionRef.current.end, draft.length);
    const next = applyMessengerFormat({ value: draft, start, end }, action, MAX_MESSAGE_LENGTH);
    if (next.value === draft && next.start === start && next.end === end) return;
    setDraft(next.value);
    selectionRef.current = { start: next.start, end: next.end };
    syncMentionAtCaret(next.value, next.end);
    focusAndSelect(el, next.start, next.end);
  };

  const handleInsertEmoji = (emoji: string) => {
    if (disabled) return;
    const start = Math.min(selectionRef.current.start, draft.length);
    const end = Math.min(selectionRef.current.end, draft.length);
    const next = insertTextAtCaret({ value: draft, start, end }, emoji, MAX_MESSAGE_LENGTH);
    setDraft(next.value);
    selectionRef.current = { start: next.start, end: next.end };
    setEmojiOpen(false);
    syncMentionAtCaret(next.value, next.end);
    focusAndSelect(textareaRef.current, next.start, next.end);
  };

  const activeEmojiList = useMemo(
    () =>
      MESSENGER_EMOJI_CATEGORIES.find((cat) => cat.id === emojiCategory)?.emojis ??
      MESSENGER_EMOJI_CATEGORIES[0]!.emojis,
    [emojiCategory],
  );

  const statusHint =
    vyStatus === 'aiOff'
      ? t('vyOffHint')
      : vyStatus === 'budgetStop'
        ? t('vyBudgetStopHint')
        : vyStatus === 'noPermission'
          ? t('vyNoPermissionHint', { name: gmName })
          : unhiredMentioned
            ? t('coworkerUnhiredHint', { name: unhiredMentioned.displayName })
            : mentionedCoworkers.length > 0
              ? mentionedCoworkers.length === 1 && mentionedCoworkers[0]?.coworkerKey === 'gm'
                ? t('vyActiveHint', { name: mentionedCoworkers[0].displayName })
                : t('coworkerActiveHint', {
                    names: mentionedCoworkers.map((cw) => `@${cw.displayName}`).join(', '),
                  })
              : mentionsVy
                ? t('vyActiveHint', { name: gmName })
                : null;

  const hasActiveCoworkerHint =
    vyEnabled && !unhiredMentioned && (mentionedCoworkers.length > 0 || mentionsVy);

  const hasDraft = draft.trim().length > 0;
  const canSubmit =
    (hasDraft || readyAttachments.length > 0) &&
    !hasUploadingAttachment &&
    !hasErrorAttachment &&
    !disabled &&
    !sending;

  return (
    <TooltipProvider delay={300}>
      <form
        onSubmit={handleSubmit}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className="border-t border-border/70 bg-background px-3 py-2"
        data-testid={testIdPrefix}
      >
        <div className="@container/composer relative">
          {popoverOpen ? (
            <MessengerMentionPopover
              listboxId={listboxId}
              groups={candidateGroups}
              activeIndex={clampedActiveIndex}
              query={mentionRange?.query ?? ''}
              aiStatus={aiStatus}
              canUseVy={canUseVy}
              permissionsLoaded={permissionsLoaded}
              onSelect={handleSelectCandidate}
              onHighlight={setActiveIndex}
              testIdPrefix={`${testIdPrefix}-mention`}
            />
          ) : null}

          <div
            className={cn(
              'rounded-xl border border-border bg-background transition-colors focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/20 motion-reduce:transition-none',
              dragActive && 'border-primary ring-2 ring-primary/30 bg-primary/5',
              disabled && 'bg-muted/30 opacity-80',
            )}
            data-testid={`${testIdPrefix}-box`}
          >
            {dragActive ? (
              <div
                className="border-b border-primary/40 px-3 py-1.5 text-center text-xs font-medium text-primary"
                data-testid={`${testIdPrefix}-drop-hint`}
              >
                {tAtt('dropHint')}
              </div>
            ) : null}

            <MessengerDraftAttachments
              items={draftAttachments}
              onRemove={handleRemoveDraftAttachment}
              testIdPrefix={testIdPrefix}
            />
            {hasErrorAttachment ? (
              <p
                role="alert"
                className="border-b border-destructive/30 bg-destructive/5 px-3 py-1.5 text-xs text-destructive"
                data-testid={`${testIdPrefix}-attachment-error-hint`}
              >
                {tAtt('resolveFailedAttachment')}
              </p>
            ) : null}
            {formatOpen ? (
              <div
                role="toolbar"
                aria-label={t('formatBarLabel')}
                className="flex flex-wrap items-center gap-0.5 border-b border-border/60 px-1.5 py-1"
                data-testid={`${testIdPrefix}-format-bar`}
              >
                {FORMAT_BUTTONS.map(({ action, labelKey, icon }) => {
                  const label = t(labelKey);
                  return (
                    <Tooltip key={action}>
                      <TooltipTrigger
                        render={
                          <Button
                            type="button"
                            size="icon-sm"
                            variant="ghost"
                            disabled={disabled}
                            onMouseDown={(e) => {
                              e.preventDefault();
                            }}
                            onClick={() => handleApplyFormat(action)}
                            aria-label={label}
                            className="text-muted-foreground hover:text-foreground motion-reduce:transition-none"
                            data-testid={`${testIdPrefix}-fmt-${action}`}
                          />
                        }
                      >
                        {icon}
                      </TooltipTrigger>
                      <TooltipContent side="top">{label}</TooltipContent>
                    </Tooltip>
                  );
                })}
              </div>
            ) : null}

            <div
              className={cn(
                'flex flex-col px-1.5 py-1',
                !expanded && '@[30rem]/composer:flex-row @[30rem]/composer:items-end @[30rem]/composer:gap-1',
              )}
            >
              <Textarea
                ref={textareaRef}
                value={draft}
                role="combobox"
                aria-haspopup="listbox"
                aria-autocomplete="list"
                aria-expanded={popoverOpen}
                aria-controls={popoverOpen ? listboxId : undefined}
                aria-activedescendant={activeOptionId}
                onCompositionStart={() => {
                  isComposingRef.current = true;
                }}
                onCompositionEnd={(e) => {
                  isComposingRef.current = false;
                  const nextVal = e.currentTarget.value;
                  recordSelection(e.currentTarget);
                  setPickedHumans((prev) => (prev.length > 0 ? prunePickedHumansToDraft(nextVal, prev) : prev));
                  syncMentionAtCaret(nextVal, e.currentTarget.selectionStart, true);
                }}
                onChange={(e) => {
                  const nextVal = e.target.value;
                  setDraft(nextVal);
                  recordSelection(e.currentTarget);
                  if (!isComposingRef.current) {
                    setPickedHumans((prev) => (prev.length > 0 ? prunePickedHumansToDraft(nextVal, prev) : prev));
                    syncMentionAtCaret(nextVal, e.currentTarget.selectionStart, true);
                  }
                }}
                onClick={(e) => {
                  recordSelection(e.currentTarget);
                  if (!isComposingRef.current) {
                    syncMentionAtCaret(e.currentTarget.value, e.currentTarget.selectionStart);
                  }
                }}
                onSelect={(e) => {
                  recordSelection(e.currentTarget);
                  if (!isComposingRef.current) {
                    syncMentionAtCaret(e.currentTarget.value, e.currentTarget.selectionStart);
                  }
                }}
                onKeyUp={(e) => {
                  recordSelection(e.currentTarget);
                  if (
                    isComposingRef.current ||
                    e.key === 'ArrowDown' ||
                    e.key === 'ArrowUp' ||
                    e.key === 'Enter' ||
                    e.key === 'Tab' ||
                    e.key === 'Escape'
                  ) {
                    return;
                  }
                  syncMentionAtCaret(e.currentTarget.value, e.currentTarget.selectionStart);
                }}
                onFocus={(e) => {
                  recordSelection(e.currentTarget);
                  if (blurTimerRef.current !== null) {
                    clearTimeout(blurTimerRef.current);
                    blurTimerRef.current = null;
                  }
                }}
                onBlur={(e) => {
                  recordSelection(e.currentTarget);
                  blurTimerRef.current = setTimeout(() => {
                    blurTimerRef.current = null;
                    setMentionRange(null);
                  }, 150);
                }}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
                placeholder={placeholder}
                aria-label={placeholder}
                disabled={disabled}
                rows={expanded ? 5 : 1}
                maxLength={MAX_MESSAGE_LENGTH}
                className={cn(
                  'min-w-0 resize-none border-0 bg-transparent px-2 py-1.5 text-sm leading-5 shadow-none focus-visible:border-transparent focus-visible:ring-0 focus-visible:outline-none dark:bg-transparent',
                  expanded
                    ? 'flex-none min-h-40 max-h-[50vh] overflow-y-auto'
                    : 'flex-none @[30rem]/composer:flex-1 min-h-9 max-h-40 overflow-y-auto',
                )}
                data-testid={`${testIdPrefix}-input`}
              />

              <div
                className={cn(
                  'flex shrink-0 items-center justify-between gap-0.5',
                  !expanded && '@[30rem]/composer:justify-end',
                )}
                data-testid={`${testIdPrefix}-toolbar`}
              >
                <div className="flex items-center gap-0.5">
                  {channelId ? (
                    <>
                      <input
                        ref={fileInputRef}
                        type="file"
                        multiple
                        accept={FILE_INPUT_ACCEPT}
                        aria-label={tAtt('attachButton')}
                        className="sr-only"
                        data-testid={`${testIdPrefix}-file-input`}
                        onChange={(e) => {
                          const selected = Array.from(e.target.files ?? []);
                          e.currentTarget.value = '';
                          if (selected.length > 0) handleFilesSelected(selected);
                        }}
                      />
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              type="button"
                              size="icon-sm"
                              variant="ghost"
                              disabled={!canAttach}
                              onClick={() => fileInputRef.current?.click()}
                              aria-label={tAtt('attachButton')}
                              className="min-h-11 min-w-11 text-muted-foreground hover:text-foreground motion-reduce:transition-none md:min-h-8 md:min-w-8"
                              data-testid={`${testIdPrefix}-attach-btn`}
                            />
                          }
                        >
                          <svg {...ICON_SVG_PROPS}>
                            <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
                          </svg>
                        </TooltipTrigger>
                        <TooltipContent side="top">{tAtt('attachButton')}</TooltipContent>
                      </Tooltip>
                    </>
                  ) : null}
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          size="icon-sm"
                          variant={formatOpen ? 'secondary' : 'ghost'}
                          disabled={disabled}
                          aria-label={t('formatToggle')}
                          aria-pressed={formatOpen}
                          aria-expanded={formatOpen}
                          onMouseDown={(e) => {
                            e.preventDefault();
                          }}
                          onClick={() => setFormatOpen((prev) => !prev)}
                          className={cn(
                            'text-xs font-semibold motion-reduce:transition-none',
                            formatOpen ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
                          )}
                          data-testid={`${testIdPrefix}-format-toggle`}
                        />
                      }
                    >
                      Aa
                    </TooltipTrigger>
                    <TooltipContent side="top">{t('formatToggle')}</TooltipContent>
                  </Tooltip>

                  <Popover open={emojiOpen} onOpenChange={setEmojiOpen}>
                    <PopoverTrigger
                      render={
                        <Button
                          type="button"
                          size="icon-sm"
                          variant={emojiOpen ? 'secondary' : 'ghost'}
                          disabled={disabled}
                          aria-label={t('emojiPicker')}
                          onMouseDown={() => {
                            recordSelection(textareaRef.current);
                          }}
                          className="text-muted-foreground hover:text-foreground motion-reduce:transition-none"
                          data-testid={`${testIdPrefix}-emoji-btn`}
                        />
                      }
                    >
                      <svg {...ICON_SVG_PROPS}>
                        <circle cx="12" cy="12" r="10" />
                        <path d="M8 14s1.5 2 4 2 4-2 4-2" />
                        <line x1="9" y1="9" x2="9.01" y2="9" />
                        <line x1="15" y1="9" x2="15.01" y2="9" />
                      </svg>
                    </PopoverTrigger>
                    <PopoverContent
                      side="top"
                      align="end"
                      className="w-80 max-w-[calc(100vw-2rem)] space-y-2 p-2.5"
                      data-testid={`${testIdPrefix}-emoji-popover`}
                    >
                      <div
                        role="tablist"
                        aria-label={t('emojiPicker')}
                        className="flex flex-wrap items-center gap-1 border-b border-border/60 pb-2"
                      >
                        {MESSENGER_EMOJI_CATEGORIES.map((category) => {
                          const selected = category.id === emojiCategory;
                          return (
                            <Button
                              key={category.id}
                              type="button"
                              role="tab"
                              size="xs"
                              variant={selected ? 'secondary' : 'ghost'}
                              aria-selected={selected}
                              onClick={() => setEmojiCategory(category.id)}
                              className="text-xs motion-reduce:transition-none"
                              data-testid={`${testIdPrefix}-emoji-cat-${category.id}`}
                            >
                              {t(`emojiCategories.${category.id}`)}
                            </Button>
                          );
                        })}
                      </div>
                      <div
                        role="group"
                        aria-label={t('emojiGridLabel')}
                        className="grid grid-cols-6 gap-1 sm:grid-cols-8"
                      >
                        {activeEmojiList.map((emoji) => (
                          <button
                            key={emoji}
                            type="button"
                            onClick={() => handleInsertEmoji(emoji)}
                            aria-label={emoji}
                            className="inline-flex min-h-11 items-center justify-center rounded-md text-lg hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none sm:min-h-8"
                            data-testid={`${testIdPrefix}-emoji-opt-${emoji}`}
                          >
                            {emoji}
                          </button>
                        ))}
                      </div>
                    </PopoverContent>
                  </Popover>

                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          size="icon-sm"
                          variant={popoverOpen ? 'secondary' : 'ghost'}
                          disabled={disabled}
                          onMouseDown={(e) => {
                            e.preventDefault();
                          }}
                          onClick={handleTriggerMentionPicker}
                          aria-label={t('mentionTriggerLabel')}
                          className="text-sm font-medium text-muted-foreground hover:text-foreground motion-reduce:transition-none"
                          data-testid={`${testIdPrefix}-mention-btn`}
                        />
                      }
                    >
                      @
                    </TooltipTrigger>
                    <TooltipContent side="top">{t('mentionTriggerLabel')}</TooltipContent>
                  </Tooltip>

                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          size="icon-sm"
                          variant={expanded ? 'secondary' : 'ghost'}
                          disabled={disabled}
                          aria-label={expanded ? t('collapseComposer') : t('expandComposer')}
                          aria-pressed={expanded}
                          onMouseDown={(e) => {
                            e.preventDefault();
                          }}
                          onClick={() => setExpanded((prev) => !prev)}
                          className="text-muted-foreground hover:text-foreground motion-reduce:transition-none"
                          data-testid={`${testIdPrefix}-expand-btn`}
                        />
                      }
                    >
                      {expanded ? (
                        <svg {...ICON_SVG_PROPS} className="size-3.5 shrink-0">
                          <polyline points="4 14 10 14 10 20" />
                          <polyline points="20 10 14 10 14 4" />
                          <line x1="14" y1="10" x2="21" y2="3" />
                          <line x1="3" y1="21" x2="10" y2="14" />
                        </svg>
                      ) : (
                        <svg {...ICON_SVG_PROPS} className="size-3.5 shrink-0">
                          <polyline points="15 3 21 3 21 9" />
                          <polyline points="9 21 3 21 3 15" />
                          <line x1="21" y1="3" x2="14" y2="10" />
                          <line x1="3" y1="21" x2="10" y2="14" />
                        </svg>
                      )}
                    </TooltipTrigger>
                    <TooltipContent side="top">
                      {expanded ? t('collapseComposer') : t('expandComposer')}
                    </TooltipContent>
                  </Tooltip>
                </div>

                <Tooltip>
                  <TooltipTrigger
                    render={
                      <Button
                        type="submit"
                        size="icon-sm"
                        variant={canSubmit ? 'default' : 'ghost'}
                        loading={sending}
                        disabled={!canSubmit}
                        aria-label={t('send')}
                        className={cn(
                          'motion-reduce:transition-none',
                          !canSubmit && 'text-muted-foreground',
                        )}
                        data-testid={`${testIdPrefix}-send`}
                      />
                    }
                  >
                    <svg {...ICON_SVG_PROPS} className="size-4 shrink-0">
                      <line x1="22" y1="2" x2="11" y2="13" />
                      <polygon points="22 2 15 22 11 13 2 9 22 2" />
                    </svg>
                  </TooltipTrigger>
                  <TooltipContent side="top">{t('send')}</TooltipContent>
                </Tooltip>
              </div>
            </div>

            {statusHint ? (
              <div
                className="border-t border-border/50 px-3 py-1 text-xs text-muted-foreground"
                data-testid={`${testIdPrefix}-vy-status`}
              >
                {hasActiveCoworkerHint ? (
                  <Badge variant="secondary" className="text-xs font-normal">
                    {statusHint}
                  </Badge>
                ) : unhiredMentioned && vyEnabled ? (
                  <Badge variant="warning" className="text-xs font-normal">
                    {statusHint}
                  </Badge>
                ) : (
                  statusHint
                )}
              </div>
            ) : null}
          </div>
        </div>
      </form>
    </TooltipProvider>
  );
}
