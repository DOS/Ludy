// SPDX-License-Identifier: AGPL-3.0-only
// Message composer with unified @mention autocomplete picker for human teammates and AI coworkers
// (@Vy, @Ly, @Uy, @Dy) in Ludy Messenger (#9639, #13436, Refs #13378).
// Wired to real org permissions (useOrgPermissions) and AI budget meter (useAiAvailability).
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { useTranslations } from 'use-intl';
import type { MessengerMentionCandidatesResult } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Textarea } from '@ludy/ui/components/textarea';
import type { AiAvailabilityStatus } from '../../lib/ai-availability.ts';
import {
  insertVyMention,
  resolveMessengerVyStatus,
} from '../../lib/messenger.ts';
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

export interface MessengerComposerProps {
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
  onSend: (body: string, mentions?: string[]) => void | Promise<unknown>;
  prefillDraft?: { text: string; seq: number } | null;
  testIdPrefix?: string;
}

export function MessengerComposer({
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
  const [draft, setDraft] = useState('');
  const [pickedHumans, setPickedHumans] = useState<PickedHumanMention[]>([]);
  const [pickedCoworkerAliases, setPickedCoworkerAliases] = useState<string[]>([]);
  const [mentionRange, setMentionRange] = useState<MentionQueryRange | null>(null);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const isComposingRef = useRef(false);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const listboxId = useId();

  useEffect(() => {
    return () => {
      if (blurTimerRef.current !== null) {
        clearTimeout(blurTimerRef.current);
        blurTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!prefillDraft) return;
    setDraft((prev) => (prev.trim().length > 0 ? `${prev.trimEnd()}\n${prefillDraft.text}` : prefillDraft.text));
    textareaRef.current?.focus();
  }, [prefillDraft]);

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
    const inserted = insertMentionToken(draft, activeRange, candidate.displayName);
    if (!inserted) {
      setMentionRange(null);
      return;
    }
    setDraft(inserted.nextText);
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

    const focusAndSetCaret = (pos: number) => {
      const target = textareaRef.current;
      if (!target) return;
      target.focus();
      if (typeof target.setSelectionRange === 'function') {
        target.setSelectionRange(pos, pos);
      }
    };

    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => focusAndSetCaret(inserted.nextCursor));
    } else {
      focusAndSetCaret(inserted.nextCursor);
    }
  };

  const submit = () => {
    const trimmed = draft.trim();
    if (!trimmed || disabled || sending) return;
    const savedHumans = pickedHumans;
    const savedCoworkerAliases = pickedCoworkerAliases;
    const resolvedMentions = resolveSubmissionMentions(
      trimmed,
      savedHumans,
      mentionCandidates,
      new Set(savedCoworkerAliases),
    );
    setDraft('');
    setPickedHumans([]);
    setPickedCoworkerAliases([]);
    setMentionRange(null);
    setDismissedAt(null);
    setActiveIndex(0);
    Promise.resolve(onSend(trimmed, resolvedMentions.length > 0 ? resolvedMentions : undefined)).catch(() => {
      // Restore draft and tracked mentions when optimistic send fails so the user does not lose typed text.
      setDraft((prev) => (prev.trim().length === 0 ? trimmed : prev));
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

  const handleInsertVy = () => {
    if (!vyEnabled || disabled) return;
    setDraft((prev) => insertVyMention(prev, gmName));
    setMentionRange(null);
    textareaRef.current?.focus();
  };

  const handleTriggerMentionPicker = () => {
    if (disabled) return;
    if (blurTimerRef.current !== null) {
      clearTimeout(blurTimerRef.current);
      blurTimerRef.current = null;
    }
    const el = textareaRef.current;
    const cursor = el?.selectionStart ?? draft.length;
    const before = draft.slice(0, cursor);
    const after = draft.slice(cursor);
    const needsSpace = before.length > 0 && !/\s$/.test(before);
    const prefix = needsSpace ? ' @' : '@';
    const nextDraft = `${before}${prefix}${after}`;
    const nextCursor = cursor + prefix.length;
    setDraft(nextDraft);
    setDismissedAt(null);
    setMentionRange({ start: nextCursor - 1, end: nextCursor, query: '' });
    setActiveIndex(0);
    const focusAndSetCaret = (pos: number) => {
      const target = textareaRef.current;
      if (!target) return;
      target.focus();
      if (typeof target.setSelectionRange === 'function') {
        target.setSelectionRange(pos, pos);
      }
    };
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => focusAndSetCaret(nextCursor));
    } else {
      focusAndSetCaret(nextCursor);
    }
  };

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

  return (
    <form
      onSubmit={handleSubmit}
      className="border-t border-border/70 bg-background p-3"
      data-testid={testIdPrefix}
    >
      <div className="space-y-2">
        <div className="relative">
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
              setPickedHumans((prev) => (prev.length > 0 ? prunePickedHumansToDraft(nextVal, prev) : prev));
              syncMentionAtCaret(nextVal, e.currentTarget.selectionStart, true);
            }}
            onChange={(e) => {
              const nextVal = e.target.value;
              setDraft(nextVal);
              if (!isComposingRef.current) {
                setPickedHumans((prev) => (prev.length > 0 ? prunePickedHumansToDraft(nextVal, prev) : prev));
                syncMentionAtCaret(nextVal, e.target.selectionStart, true);
              }
            }}
            onClick={(e) => {
              if (!isComposingRef.current) {
                syncMentionAtCaret(e.currentTarget.value, e.currentTarget.selectionStart);
              }
            }}
            onSelect={(e) => {
              if (!isComposingRef.current) {
                syncMentionAtCaret(e.currentTarget.value, e.currentTarget.selectionStart);
              }
            }}
            onKeyUp={(e) => {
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
            onFocus={() => {
              if (blurTimerRef.current !== null) {
                clearTimeout(blurTimerRef.current);
                blurTimerRef.current = null;
              }
            }}
            onBlur={() => {
              blurTimerRef.current = setTimeout(() => {
                blurTimerRef.current = null;
                setMentionRange(null);
              }, 150);
            }}
            onKeyDown={handleKeyDown}
            placeholder={placeholder}
            aria-label={placeholder}
            disabled={disabled}
            rows={2}
            maxLength={10_000}
            className="min-h-11 resize-none text-sm"
            data-testid={`${testIdPrefix}-input`}
          />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled}
              onMouseDown={(e) => {
                e.preventDefault();
              }}
              onClick={handleTriggerMentionPicker}
              aria-label={t('mentionTriggerLabel')}
              className="min-h-11 px-3 text-xs motion-reduce:transition-none md:min-h-8"
              data-testid={`${testIdPrefix}-mention-btn`}
            >
              @
            </Button>

            <Button
              type="button"
              size="sm"
              variant={mentionsVy && vyEnabled ? 'secondary' : 'outline'}
              disabled={!vyEnabled || disabled}
              onClick={handleInsertVy}
              aria-label={t('mentionVyLabel', { name: gmName })}
              className="min-h-11 px-3 text-xs motion-reduce:transition-none md:min-h-8"
              data-testid={`${testIdPrefix}-vy-btn`}
            >
              {t('mentionVy', { name: gmName })}
            </Button>

            {statusHint ? (
              <span
                className="text-xs text-muted-foreground"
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
              </span>
            ) : null}
          </div>

          <Button
            type="submit"
            size="sm"
            loading={sending}
            disabled={!draft.trim() || disabled || sending}
            className="min-h-11 px-4 motion-reduce:transition-none md:min-h-8"
            data-testid={`${testIdPrefix}-send`}
          >
            {t('send')}
          </Button>
        </div>
      </div>
    </form>
  );
}
