// SPDX-License-Identifier: AGPL-3.0-only
// Member-scoped @Vy SOP Standardizer & Verified Internal Link Suggester dialog for Notes
// (Wave 18A Slice 3, #8534, Epic #8531, ADR-0037, ADR-0049):
// shows Vy's structured SOP draft (title, Markdown body, suggested review cycle), deterministic vs AI badge/banner,
// selectable verified [[Note Title]] internal link checkboxes, and an explicit human "Apply to note" confirmation
// that persists via notes.update with optimistic revision locking.
import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  NOTE_BODY_MAX,
  NOTE_TITLE_MAX,
  type NoteSopReviewDays,
  type NoteSopSuggestedLink,
  type NoteStandardizeSopResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Textarea } from '@ludy/ui/components/textarea';
import { clientForOrg, errorMessage } from '../../lib/api.ts';
import { normalizeWikiTitle } from '../../lib/notes.ts';
import { ErrorText } from '../ui.tsx';

export interface NoteSopRequestToken {
  readonly slug: string;
  readonly noteId: string;
  readonly seq: number;
}

export function isCurrentSopRequest(
  request: NoteSopRequestToken,
  current: NoteSopRequestToken,
): boolean {
  return (
    request.slug === current.slug &&
    request.noteId === current.noteId &&
    request.seq === current.seq
  );
}

export function canApplySopDraft(draftTitle: string, draftBody: string, busy: boolean): boolean {
  const titleLen = draftTitle.trim().length;
  return !busy && titleLen > 0 && titleLen <= NOTE_TITLE_MAX && draftBody.length <= NOTE_BODY_MAX;
}

/** Formats a verified suggested link as a clean `[[Title]]` (or `[[id|Title]]` when disambiguation is needed). */
export function formatSopWikiLinkToken(
  link: Pick<NoteSopSuggestedLink, 'noteId' | 'title'>,
  duplicateTitles?: ReadonlySet<string>,
): string {
  const safeTitle = link.title.replace(/[[\]|]/g, ' ').replace(/\s+/g, ' ').trim();
  const normalizedOriginal = normalizeWikiTitle(link.title);
  const needsId =
    safeTitle === '' ||
    normalizeWikiTitle(safeTitle) !== normalizedOriginal ||
    Boolean(duplicateTitles?.has(normalizedOriginal));
  if (safeTitle === '') return `[[${link.noteId}]]`;
  return needsId ? `[[${link.noteId}|${safeTitle}]]` : `[[${safeTitle}]]`;
}

/** Appends a clean Related Notes section with checked `[[Title]]` wikilinks when any links are selected. */
export function buildAppliedSopBody(
  draftBody: string,
  selectedLinks: readonly NoteSopSuggestedLink[],
  language: 'vi' | 'en' = 'vi',
): string {
  const base = draftBody.trimEnd();
  if (selectedLinks.length === 0) {
    return base.slice(0, NOTE_BODY_MAX);
  }

  const titleCounts = new Map<string, number>();
  for (const link of selectedLinks) {
    const key = normalizeWikiTitle(link.title);
    titleCounts.set(key, (titleCounts.get(key) ?? 0) + 1);
  }
  const duplicateTitles = new Set<string>();
  for (const [key, count] of titleCounts) {
    if (count > 1) duplicateTitles.add(key);
  }

  const heading = language === 'en' ? '## Related Notes' : '## Tài liệu liên quan';
  const lines = selectedLinks.map((link) => {
    const token = formatSopWikiLinkToken(link, duplicateTitles);
    const reason = link.reason.trim();
    return reason ? `- ${token} (${reason})` : `- ${token}`;
  });

  // Fit whole link lines within NOTE_BODY_MAX so a [[Title]] wikilink is never sliced mid-token.
  const keptLines: string[] = [];
  let sectionLen = heading.length;
  for (const line of lines) {
    const nextLen = sectionLen + 1 + line.length;
    if (nextLen > NOTE_BODY_MAX) break;
    keptLines.push(line);
    sectionLen = nextLen;
  }
  if (keptLines.length === 0) {
    return base.slice(0, NOTE_BODY_MAX);
  }
  const section = `${heading}\n${keptLines.join('\n')}`;

  if (base.length === 0) {
    return section;
  }
  if (base.length + 2 + section.length <= NOTE_BODY_MAX) {
    return `${base}\n\n${section}`;
  }
  const maxBase = NOTE_BODY_MAX - section.length - 2;
  if (maxBase <= 0) {
    return section;
  }
  const clippedBase = base.slice(0, maxBase).trimEnd();
  return clippedBase.length > 0 ? `${clippedBase}\n\n${section}` : section;
}

export interface NoteSopVyDialogProps {
  slug: string;
  noteId: string;
  noteRevision: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Optional callback to flush pending autosave and return the freshest optimistic revision. */
  beforeAction?: (() => Promise<number>) | undefined;
  /** Called after the user explicitly confirms and notes.update persists cleanly. */
  onApplied: (
    nextRevision: number,
    meta: { suggestedReviewDays: NoteSopReviewDays },
  ) => void | Promise<void>;
  /** Optional initial result for deterministic SSR/unit tests. */
  initialResult?: NoteStandardizeSopResult | null | undefined;
}

export function NoteSopVyDialog({
  slug,
  noteId,
  noteRevision,
  open,
  onOpenChange,
  beforeAction,
  onApplied,
  initialResult = null,
}: NoteSopVyDialogProps) {
  const t = useTranslations('notes.sopVy');
  const tCommon = useTranslations('common');
  const locale = useLocale();
  const language: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';
  const titleId = useId();
  const bodyId = useId();
  const checkboxPrefix = useId();

  const [result, setResult] = useState<NoteStandardizeSopResult | null>(initialResult);
  const [draftTitle, setDraftTitle] = useState(initialResult?.draftTitle ?? '');
  const [draftBody, setDraftBody] = useState(initialResult?.draftBody ?? '');
  const [selectedLinkIds, setSelectedLinkIds] = useState<ReadonlySet<string>>(
    () => new Set((initialResult?.suggestedLinks ?? []).map((item) => item.noteId)),
  );

  const activeRef = useRef<NoteSopRequestToken>({ slug, noteId, seq: 0 });
  const prevContextRef = useRef<{ slug: string; noteId: string; open: boolean } | null>(null);

  const generateMutation = useMutation({
    mutationFn: async (vars: NoteSopRequestToken): Promise<NoteStandardizeSopResult | null> => {
      if (beforeAction) {
        await beforeAction();
      }
      if (!isCurrentSopRequest(vars, activeRef.current)) return null;
      return clientForOrg(vars.slug).notes.standardizeSop({
        noteId: vars.noteId,
        language,
      });
    },
    onSuccess: (data, vars) => {
      if (!data || !isCurrentSopRequest(vars, activeRef.current)) return;
      setResult(data);
      setDraftTitle(data.draftTitle);
      setDraftBody(data.draftBody);
      setSelectedLinkIds(new Set(data.suggestedLinks.map((item) => item.noteId)));
    },
    onError: (_err, vars) => {
      if (!isCurrentSopRequest(vars, activeRef.current)) return;
      setResult(null);
    },
  });

  const applyMutation = useMutation({
    mutationFn: async (vars: {
      token: NoteSopRequestToken;
      title: string;
      body: string;
      links: NoteSopSuggestedLink[];
      suggestedReviewDays: NoteSopReviewDays;
    }) => {
      const expectedRevision = beforeAction ? await beforeAction() : noteRevision;
      const finalBody = buildAppliedSopBody(vars.body, vars.links, language);
      return clientForOrg(vars.token.slug).notes.update({
        noteId: vars.token.noteId,
        revision: expectedRevision,
        title: vars.title.trim(),
        body: finalBody,
      });
    },
    onSuccess: async (done, vars) => {
      if (vars.token.slug !== activeRef.current.slug || vars.token.noteId !== activeRef.current.noteId) return;
      await onApplied(done.revision, { suggestedReviewDays: vars.suggestedReviewDays });
      onOpenChange(false);
    },
  });

  const resetGenerate = generateMutation.reset;
  const triggerGenerate = generateMutation.mutate;
  const resetApply = applyMutation.reset;

  // Guard against org switches, note switches, and dialog reopen stale state.
  useEffect(() => {
    const prev = prevContextRef.current;
    prevContextRef.current = { slug, noteId, open };

    if (prev === null) {
      if (open && initialResult === null) {
        const nextToken: NoteSopRequestToken = {
          slug,
          noteId,
          seq: activeRef.current.seq + 1,
        };
        activeRef.current = nextToken;
        triggerGenerate(nextToken);
      }
      return;
    }

    const contextChanged = prev.slug !== slug || prev.noteId !== noteId;
    const reopened = open && !prev.open;
    const closed = !open && prev.open;

    if (contextChanged || closed) {
      activeRef.current = { slug, noteId, seq: activeRef.current.seq + 1 };
      setResult(null);
      setDraftTitle('');
      setDraftBody('');
      setSelectedLinkIds(new Set());
      resetGenerate();
      resetApply();
    }

    if (open && (reopened || contextChanged)) {
      const nextToken: NoteSopRequestToken = {
        slug,
        noteId,
        seq: activeRef.current.seq + 1,
      };
      activeRef.current = nextToken;
      setResult(null);
      setDraftTitle('');
      setDraftBody('');
      setSelectedLinkIds(new Set());
      resetGenerate();
      resetApply();
      triggerGenerate(nextToken);
    }
  }, [slug, noteId, open, initialResult, resetGenerate, resetApply, triggerGenerate]);

  const selectedLinks = useMemo(
    () => (result?.suggestedLinks ?? []).filter((link) => selectedLinkIds.has(link.noteId)),
    [result, selectedLinkIds],
  );

  const toggleLink = (targetId: string, checked: boolean) => {
    setSelectedLinkIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(targetId);
      else next.delete(targetId);
      return next;
    });
  };

  const handleRegenerate = () => {
    if (generateMutation.isPending || applyMutation.isPending) return;
    const nextToken: NoteSopRequestToken = {
      slug,
      noteId,
      seq: activeRef.current.seq + 1,
    };
    activeRef.current = nextToken;
    resetApply();
    triggerGenerate(nextToken);
  };

  const handleApply = () => {
    if (!result || !canApplySopDraft(draftTitle, draftBody, generateMutation.isPending || applyMutation.isPending)) {
      return;
    }
    applyMutation.mutate({
      token: { ...activeRef.current },
      title: draftTitle,
      body: draftBody,
      links: selectedLinks,
      suggestedReviewDays: result.suggestedReviewDays,
    });
  };

  const modeHintKey =
    result?.ai === 'budget'
      ? 'modeHintBudget'
      : result?.ai === 'unavailable'
        ? 'modeHintUnavailable'
        : result?.ai === 'off'
          ? 'modeHintOff'
          : null;

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && applyMutation.isPending) return;
    onOpenChange(nextOpen);
  };

  const busy = generateMutation.isPending || applyMutation.isPending;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        closeLabel={tCommon('close')}
        className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl"
        data-testid="note-sop-vy-dialog"
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ProjectIcon name="sparkles" className="size-4 text-primary" />
            <span>{t('title')}</span>
          </DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-4">
          {generateMutation.error && (
            <div data-testid="note-sop-vy-error">
              <ErrorText>{errorMessage(generateMutation.error)}</ErrorText>
            </div>
          )}

          {generateMutation.isPending && (
            <div
              role="status"
              aria-busy="true"
              aria-label={t('loading')}
              data-testid="note-sop-vy-loading"
              className="space-y-2.5 rounded-lg border border-border bg-muted/30 p-4"
            >
              <p className="text-xs text-subtle-foreground">{t('loading')}</p>
              <Skeleton className="h-5 w-2/3" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-5/6" />
              <Skeleton className="h-4 w-3/4" />
            </div>
          )}

          {!generateMutation.isPending && result && (
            <div className="min-w-0 space-y-4" data-testid="note-sop-vy-result">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="proposal" data-testid="note-sop-vy-draft-badge">
                  {t('draftBadge')}
                </Badge>
                <Badge
                  variant={result.ai === 'used' ? 'secondary' : 'outline'}
                  data-testid="note-sop-vy-mode-badge"
                >
                  {result.ai === 'used' ? t('modeAi') : t('modeDeterministic')}
                </Badge>
                <Badge variant="secondary" data-testid="note-sop-vy-review-days">
                  {t('reviewCycleBadge', { days: String(result.suggestedReviewDays) })}
                </Badge>
              </div>

              {modeHintKey && (
                <p
                  role="note"
                  data-testid="note-sop-vy-mode-hint"
                  className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-subtle-foreground"
                >
                  {t(modeHintKey)}
                </p>
              )}

              <div className="space-y-1.5">
                <label htmlFor={titleId} className="block text-xs font-medium text-foreground">
                  {t('draftTitleLabel')}
                </label>
                <Input
                  id={titleId}
                  type="text"
                  value={draftTitle}
                  maxLength={NOTE_TITLE_MAX}
                  disabled={applyMutation.isPending}
                  onChange={(event) => setDraftTitle(event.target.value)}
                  data-testid="note-sop-vy-title-input"
                  className="min-h-11"
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor={bodyId} className="block text-xs font-medium text-foreground">
                  {t('draftBodyLabel')}
                </label>
                <Textarea
                  id={bodyId}
                  value={draftBody}
                  rows={12}
                  maxLength={NOTE_BODY_MAX}
                  disabled={applyMutation.isPending}
                  onChange={(event) => setDraftBody(event.target.value)}
                  data-testid="note-sop-vy-body-input"
                  className="font-mono text-sm"
                />
              </div>

              <section
                aria-label={t('linksHeading')}
                data-testid="note-sop-vy-links"
                className="space-y-2 rounded-lg border border-border bg-muted/20 p-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-medium text-foreground">{t('linksHeading')}</p>
                  {result.suggestedLinks.length > 0 && (
                    <span className="text-xs text-subtle-foreground" data-testid="note-sop-vy-links-count">
                      {t('linksSelectedCount', {
                        selected: String(selectedLinks.length),
                        total: String(result.suggestedLinks.length),
                      })}
                    </span>
                  )}
                </div>

                {result.suggestedLinks.length === 0 ? (
                  <p className="text-xs text-subtle-foreground" data-testid="note-sop-vy-links-empty">
                    {t('linksEmpty')}
                  </p>
                ) : (
                  <ul className="space-y-2">
                    {result.suggestedLinks.map((link) => {
                      const checkboxId = `${checkboxPrefix}-${link.noteId}`;
                      const checked = selectedLinkIds.has(link.noteId);
                      return (
                        <li key={link.noteId}>
                          <label
                            htmlFor={checkboxId}
                            className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-border bg-background px-3 py-2.5 transition-colors hover:bg-muted/40"
                            data-testid={`note-sop-vy-link-item-${link.noteId}`}
                          >
                            <Checkbox
                              id={checkboxId}
                              checked={checked}
                              disabled={applyMutation.isPending}
                              onCheckedChange={(next) => toggleLink(link.noteId, next === true)}
                              data-testid={`note-sop-vy-link-checkbox-${link.noteId}`}
                              className="mt-0.5"
                            />
                            <span className="min-w-0 flex-1 space-y-0.5">
                              <span className="block break-words text-sm font-medium text-foreground">
                                {`[[${link.title}]]`}
                              </span>
                              {link.reason && (
                                <span className="block break-words text-xs text-subtle-foreground">
                                  {link.reason}
                                </span>
                              )}
                            </span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              {applyMutation.error && (
                <div data-testid="note-sop-vy-apply-error">
                  <ErrorText>{errorMessage(applyMutation.error)}</ErrorText>
                </div>
              )}

              <p className="text-xs text-subtle-foreground">{t('humanConfirmNotice')}</p>
            </div>
          )}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            disabled={applyMutation.isPending}
            onClick={() => handleOpenChange(false)}
            className="min-h-11"
            data-testid="note-sop-vy-cancel"
          >
            {tCommon('cancel')}
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            loading={generateMutation.isPending}
            onClick={handleRegenerate}
            className="min-h-11"
            data-testid="note-sop-vy-regenerate"
          >
            {t('regenerateAction')}
          </Button>
          <Button
            type="button"
            disabled={!result || !canApplySopDraft(draftTitle, draftBody, busy)}
            loading={applyMutation.isPending}
            onClick={handleApply}
            className="min-h-11"
            data-testid="note-sop-vy-apply"
          >
            {t('applyAction')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
