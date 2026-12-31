// SPDX-License-Identifier: AGPL-3.0-only
// Unified Quick-Send Minutes trigger and slide-over sheet (#8747): brings Email follow-up (with optional Vy personal note),
// 30-day revocable external Share Link, Zalo handoff, and deterministic Copy-as-Text together from the top of the meeting
// detail screen and printable minutes toolbar. Every external send or share requires explicit human approval; works with AI off.
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { ActionItemView, MeetingLanguage, MeetingResults } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Textarea } from '@ludy/ui/components/textarea';
import { orpc } from '../lib/api.ts';
import { isImeComposing } from '../lib/ime.ts';
import {
  countLinesAndChars,
  formatConciseChatRecapPlainText,
} from '../lib/meeting-minutes-workbench.ts';
import {
  execCopyFallback,
  getQuickShareReadiness,
} from '../lib/meeting-recap-digest-workbench.ts';
import { formatMinutesPlainText, type MinutesCopyItem } from '../lib/minutes-copy.ts';
import { copyText } from '../lib/minutes-link.ts';
import { canNativeShare, shareOrCopy } from '../lib/web-share.ts';
import { FollowupBody } from './meeting-followup.tsx';
import { memberLabel } from './meeting-results.tsx';
import { MeetingZalo } from './meeting-zalo.tsx';
import { MinutesLinkPanel } from './minutes-link.tsx';

function ShareIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="size-4 shrink-0"
    >
      <circle cx="18" cy="5" r="3" />
      <circle cx="6" cy="12" r="3" />
      <circle cx="18" cy="19" r="3" />
      <path d="m8.59 13.51 6.83 3.98" />
      <path d="m15.41 6.51-6.82 3.98" />
    </svg>
  );
}

export type QuickShareTab = 'email' | 'link' | 'zalo';

function isQuickShareTab(value: unknown): value is QuickShareTab {
  return value === 'email' || value === 'link' || value === 'zalo';
}

// Fail-closed check for unread transcript counts: non-finite (e.g. NaN) or non-zero (negative or positive) values treat drafts as unread/tainted.
function hasUnreadTranscript(transcriptUnread: number | undefined): boolean {
  return transcriptUnread !== undefined && (!Number.isFinite(transcriptUnread) || transcriptUnread !== 0);
}

export interface QuickShareAvailability {
  isRecorder: boolean;
  published: MeetingResults['published'] | null | undefined;
  draft: MeetingResults['draft'] | null | undefined;
  items: readonly ActionItemView[];
  transcriptUnread?: number | undefined;
}

/** Matches MeetingResults gating: only the recorder sees Quick-Send when published results or a reviewed/manual draft exist. */
export function canQuickShareMinutes(input: QuickShareAvailability): boolean {
  if (!input.isRecorder) return false;
  const items = Array.isArray(input.items) ? input.items : [];
  const hasPublished = input.published != null || items.some((i) => i.stage === 'published');
  if (hasPublished) return true;
  const unread =
    Boolean(input.draft?.tainted) ||
    items.some((i) => i.stage === 'draft' && i.tainted) ||
    hasUnreadTranscript(input.transcriptUnread);
  if (unread) return false;
  return input.draft != null || items.some((i) => i.stage === 'draft');
}

/**
 * The items as the copied text names them (#8815): an item assigned to an org member (`whoUserId`) is written with the member's name as the org knows it, the free-text `who` of the minutes only when the item has no
 * member or the member is not among the org's (a member who left, or the list is not loaded yet).
 */
export function minutesCopyItems(
  items: readonly Pick<ActionItemView, 'title' | 'who' | 'whoUserId' | 'when' | 'whenDate'>[],
  members: ReadonlyArray<{ userId: string; displayName: string | null; email: string }>,
): MinutesCopyItem[] {
  const safeItems = Array.isArray(items) ? items : [];
  const safeMembers = Array.isArray(members) ? members : [];
  return safeItems.map((item) => ({
    title: item.title,
    who: item.whoUserId ? memberLabel(safeMembers, item.whoUserId, item.who) : item.who,
    when: item.when,
    whenDate: item.whenDate,
  }));
}

export interface MeetingQuickShareProps {
  meetingId: string;
  slug?: string | undefined;
  title: string;
  language?: MeetingLanguage | undefined;
  isRecorder: boolean;
  results: MeetingResults | null | undefined;
  /** Optional class name for the trigger button (e.g. responsive sizing). */
  className?: string | undefined;
}

export interface MeetingQuickShareSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  meetingId: string;
  slug?: string | undefined;
  title: string;
  language?: MeetingLanguage | undefined;
  results: MeetingResults;
  initialTab?: QuickShareTab | undefined;
}

export function MeetingQuickShareSheet(props: MeetingQuickShareSheetProps) {
  return <MeetingQuickShareSheetInner key={`${props.slug ?? ''}:${props.meetingId}`} {...props} />;
}

function MeetingQuickShareSheetInner({
  open,
  onOpenChange,
  meetingId,
  slug,
  title,
  language = 'vi',
  results,
  initialTab = 'email',
}: MeetingQuickShareSheetProps) {
  const t = useTranslations('meetings.quickShare');
  const common = useTranslations('common');
  const isEn = useLocale() === 'en';
  const safeInitialTab: QuickShareTab = isQuickShareTab(initialTab) ? initialTab : 'email';
  const instanceId = useId();
  const idPrefix = `quick-share-${instanceId}-`;
  const copyPreviewId = `${idPrefix}copy-preview`;
  const [tab, setTab] = useState<QuickShareTab>(safeInitialTab);
  const [copyMode, setCopyMode] = useState<'full' | 'concise'>('full');
  const [emailQueued, setEmailQueued] = useState<number | null>(null);
  const [sendRevision, setSendRevision] = useState(0);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [copying, setCopying] = useState(false);
  const copyTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mountedRef = useRef(true);
  const copyingRef = useRef(false);
  const copySeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const resetCopyFeedback = useCallback(() => {
    copySeqRef.current += 1;
    copyingRef.current = false;
    setCopying(false);
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyState('idle');
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      copyingRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setTab(safeInitialTab);
  }, [safeInitialTab]);

  useEffect(() => {
    if (!open) {
      setEmailQueued(null);
      resetCopyFeedback();
    }
  }, [open, resetCopyFeedback]);

  // The org's members, read once for the whole app (the other meeting screens use the same read): the assigned owner of an item is named from it.
  const rawMembers = useQuery(orpc.org.get.queryOptions()).data?.members;
  const members = Array.isArray(rawMembers) ? rawMembers : [];

  const rawItems = Array.isArray(results.items) ? results.items : [];
  const published = results.published ?? null;
  const draft = results.draft ?? null;
  const publishedItems = rawItems.filter((i) => i.stage === 'published');
  const hasPublishedResult = published !== null;
  const hasPublishedAny = hasPublishedResult || publishedItems.length > 0;
  const activeStage = hasPublishedAny ? 'published' : 'draft';
  const activeSummary = activeStage === 'published' ? (published?.summary ?? null) : (draft?.summary ?? null);
  const activeDecisionsRaw = activeStage === 'published' ? published?.decisions : draft?.decisions;
  const activeDecisions = Array.isArray(activeDecisionsRaw) ? activeDecisionsRaw : [];
  const activeItems = rawItems.filter((i) => i.stage === activeStage);
  const resolvedItems = minutesCopyItems(activeItems, members);
  const isDraftTainted =
    activeStage === 'draft' &&
    (Boolean(draft?.tainted) ||
      activeItems.some((i) => i.tainted) ||
      hasUnreadTranscript(results.transcriptUnread));

  const fullPlainText = isDraftTainted
    ? ''
    : formatMinutesPlainText({
        title,
        language,
        published: activeStage === 'published',
        summary: activeSummary,
        decisions: activeDecisions,
        items: resolvedItems,
      });

  const concisePlainText = formatConciseChatRecapPlainText({
    title,
    language,
    published: activeStage === 'published',
    tainted: isDraftTainted,
    summary: activeSummary,
    decisions: activeDecisions,
    items: resolvedItems,
  });

  const plainText = copyMode === 'concise' ? concisePlainText : fullPlainText;
  const stats = countLinesAndChars(plainText);
  const readiness = getQuickShareReadiness({
    published: published ? { ...published, decisions: Array.isArray(published.decisions) ? published.decisions : [] } : null,
    draft: draft ? { ...draft, decisions: Array.isArray(draft.decisions) ? draft.decisions : [] } : null,
    items: rawItems,
  });

  const prevPlainTextRef = useRef(plainText);
  useEffect(() => {
    if (prevPlainTextRef.current === plainText) return;
    prevPlainTextRef.current = plainText;
    if (open) {
      resetCopyFeedback();
    }
  }, [open, plainText, resetCopyFeedback]);

  const handleCopyText = () => {
    if (copyingRef.current || plainText.trim() === '') return;
    copyingRef.current = true;
    setCopying(true);
    const seq = ++copySeqRef.current;
    let copyPromise: Promise<boolean>;
    try {
      copyPromise = Promise.resolve(
        copyText(plainText, {
          clipboard: typeof navigator === 'undefined' ? undefined : navigator.clipboard,
          execCopy: () => execCopyFallback(plainText, copyTextareaRef.current),
        }),
      );
    } catch {
      copyPromise = Promise.resolve(false);
    }
    void copyPromise
      .catch(() => false)
      .then((ok) => {
        if (!mountedRef.current || copySeqRef.current !== seq) return;
        if (copyTimerRef.current !== null) {
          clearTimeout(copyTimerRef.current);
          copyTimerRef.current = null;
        }
        setCopyState(ok ? 'copied' : 'failed');
        if (ok) {
          copyTimerRef.current = setTimeout(() => {
            if (!mountedRef.current || copySeqRef.current !== seq) return;
            setCopyState('idle');
            copyTimerRef.current = null;
          }, 2500);
        } else {
          try {
            copyTextareaRef.current?.focus?.();
            copyTextareaRef.current?.select?.();
          } catch {
            // Ignore focus/selection errors on detached or non-focusable controls.
          }
        }
      })
      .finally(() => {
        if (copySeqRef.current === seq) {
          copyingRef.current = false;
          if (mountedRef.current) {
            setCopying(false);
          }
        }
      });
  };

  const sharePayload = !isDraftTainted && plainText.trim() !== '' ? { title, text: plainText } : undefined;
  const showNativeShare = sharePayload !== undefined && canNativeShare(sharePayload);

  const handleNativeShare = () => {
    if (!sharePayload || isDraftTainted || plainText.trim() === '' || copyingRef.current) return;
    copyingRef.current = true;
    setCopying(true);
    const seq = ++copySeqRef.current;
    void shareOrCopy(sharePayload, {
      copyText: (value) =>
        copyText(value, {
          clipboard: typeof navigator === 'undefined' ? undefined : navigator.clipboard,
          execCopy: () => execCopyFallback(value, copyTextareaRef.current),
        }),
    })
      .catch(() => ({ ok: false as const, outcome: 'failed' as const }))
      .then((result) => {
        if (!mountedRef.current || copySeqRef.current !== seq) return;
        if (copyTimerRef.current !== null) {
          clearTimeout(copyTimerRef.current);
          copyTimerRef.current = null;
        }
        if (result.outcome === 'shared' || result.outcome === 'cancelled') {
          setCopyState('idle');
          return;
        }
        if (result.outcome === 'copied') {
          setCopyState('copied');
          copyTimerRef.current = setTimeout(() => {
            if (!mountedRef.current || copySeqRef.current !== seq) return;
            setCopyState('idle');
            copyTimerRef.current = null;
          }, 2500);
        } else {
          setCopyState('failed');
          try {
            copyTextareaRef.current?.focus?.();
            copyTextareaRef.current?.select?.();
          } catch {
            // Ignore focus/selection errors on detached or non-focusable controls.
          }
        }
      })
      .finally(() => {
        if (copySeqRef.current === seq) {
          copyingRef.current = false;
          if (mountedRef.current) {
            setCopying(false);
          }
        }
      });
  };

  return (
    <Sheet
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) {
          setEmailQueued(null);
          resetCopyFeedback();
        }
      }}
    >
      <SheetContent closeLabel={common('close')} className="sm:max-w-2xl" data-testid="meeting-quick-share-sheet">
        <SheetHeader>
          <SheetTitle>{t('title')}</SheetTitle>
          <SheetDescription>{t('desc')}</SheetDescription>
        </SheetHeader>
        <SheetBody className="space-y-4">
          <div className="flex flex-wrap items-center gap-1.5 text-xs" data-testid="quick-share-readiness">
            <Badge
              variant={readiness.stage === 'published' ? 'secondary' : 'outline'}
              data-testid="quick-share-readiness-stage"
            >
              {readiness.stage === 'published' ? t('stagePublished') : t('stageDraft')}
            </Badge>
            <Badge variant="outline" className="tabular-nums" data-testid="quick-share-readiness-decisions">
              {t('readinessDecisions', { count: readiness.decisionCount })}
            </Badge>
            <Badge variant="outline" className="tabular-nums" data-testid="quick-share-readiness-items">
              {t('readinessItems', { count: readiness.itemCount })}
            </Badge>
          </div>
          <Tabs
            value={tab}
            onValueChange={(next) => {
              if (!isQuickShareTab(next)) return;
              if (next !== tab) {
                resetCopyFeedback();
              }
              setTab(next);
            }}
            className="space-y-4"
          >
            <TabsList className="h-auto w-full flex-wrap justify-start" aria-label={t('tabsLabel')}>
              <TabsTrigger value="email" className="min-h-11 sm:min-h-0" data-testid="quick-share-tab-email">
                {t('tabEmail')}
              </TabsTrigger>
              <TabsTrigger value="link" className="min-h-11 sm:min-h-0" data-testid="quick-share-tab-link">
                {t('tabLink')}
              </TabsTrigger>
              <TabsTrigger value="zalo" className="min-h-11 sm:min-h-0" data-testid="quick-share-tab-zalo">
                {t('tabZaloCopy')}
              </TabsTrigger>
            </TabsList>

            <TabsContent value="email" className="space-y-3" data-testid="quick-share-panel-email">
              {emailQueued !== null && (
                <p
                  className="rounded-md border border-primary/40 bg-primary/5 p-3 text-sm text-foreground"
                  role="status"
                  aria-live="polite"
                  data-testid="quick-share-email-done"
                >
                  {t('emailQueued', { count: emailQueued })}
                </p>
              )}
              {open && tab === 'email' && (
                <FollowupBody
                  key={`${slug ?? ''}:${meetingId}:${sendRevision}`}
                  meetingId={meetingId}
                  idPrefix={idPrefix}
                  onSent={(queued) => {
                    setEmailQueued(queued);
                    setSendRevision((n) => n + 1);
                  }}
                />
              )}
            </TabsContent>

            <TabsContent value="link" className="space-y-3" data-testid="quick-share-panel-link">
              {hasPublishedResult ? (
                open && tab === 'link' ? (
                  <MinutesLinkPanel
                    key={`${slug ?? ''}:${meetingId}`}
                    meetingId={meetingId}
                    slug={slug}
                    idPrefix={idPrefix}
                  />
                ) : null
              ) : (
                <div
                  className="space-y-1 rounded-lg border border-dashed border-border p-4 text-sm text-muted-foreground"
                  role="status"
                  data-testid="quick-share-link-unpublished"
                >
                  <p className="font-medium text-foreground">{t('linkUnpublishedTitle')}</p>
                  <p className="text-xs">{t('linkUnpublishedBody')}</p>
                </div>
              )}
            </TabsContent>

            <TabsContent value="zalo" className="space-y-4" data-testid="quick-share-panel-zalo">
              <section className="space-y-3 rounded-lg border border-border p-3" data-testid="quick-share-copy-card">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="space-y-0.5">
                    <h3 className="text-sm font-medium text-foreground">{t('copyTitle')}</h3>
                    <p className="text-xs text-muted-foreground">{t('copyHint')}</p>
                  </div>
                  <Badge variant="outline">
                    {activeStage === 'published' ? t('stagePublished') : t('stageDraft')}
                  </Badge>
                </div>
                <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('copyFormatLabel')} data-testid="quick-share-copy-format-switch">
                  <Button
                    type="button"
                    size="sm"
                    className="min-h-11 sm:min-h-0"
                    variant={copyMode === 'concise' ? 'secondary' : 'outline'}
                    aria-pressed={copyMode === 'concise'}
                    onClick={() => {
                      setCopyMode('concise');
                      resetCopyFeedback();
                    }}
                    data-testid="quick-share-copy-format-concise"
                  >
                    {t('copyFormatConcise')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    className="min-h-11 sm:min-h-0"
                    variant={copyMode === 'full' ? 'secondary' : 'outline'}
                    aria-pressed={copyMode === 'full'}
                    onClick={() => {
                      setCopyMode('full');
                      resetCopyFeedback();
                    }}
                    data-testid="quick-share-copy-format-full"
                  >
                    {t('copyFormatFull')}
                  </Button>
                </div>
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Label htmlFor={copyPreviewId}>{t('copyPreviewLabel')}</Label>
                    <span className="text-xs tabular-nums text-muted-foreground" data-testid="quick-share-copy-stats">
                      {t('copyStats', { lines: stats.lines, chars: stats.chars })}
                    </span>
                  </div>
                  <Textarea
                    id={copyPreviewId}
                    ref={copyTextareaRef}
                    readOnly
                    rows={Math.min(12, Math.max(5, stats.lines || 5))}
                    value={plainText}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return;
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && plainText.trim() !== '') {
                        e.preventDefault();
                        handleCopyText();
                      }
                    }}
                    data-testid="quick-share-copy-preview"
                  />
                  {copyMode === 'concise' && plainText.trim() === '' && (
                    <p className="text-xs text-muted-foreground" data-testid="quick-share-copy-concise-empty">
                      {t('copyConciseEmpty')}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 sm:min-h-0"
                    disabled={plainText.trim() === ''}
                    aria-busy={copying}
                    onClick={handleCopyText}
                    data-testid="quick-share-copy-btn"
                  >
                    {copyMode === 'concise' ? t('copyRecapButton') : t('copyButton')}
                  </Button>
                  {showNativeShare && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11 sm:min-h-0"
                      disabled={isDraftTainted || plainText.trim() === ''}
                      aria-busy={copying}
                      aria-label={isEn ? 'Share meeting minutes' : 'Chia sẻ biên bản họp'}
                      onClick={handleNativeShare}
                      data-testid="quick-share-native-share-btn"
                    >
                      <ShareIcon />
                      {isEn ? 'Share' : 'Chia sẻ'}
                    </Button>
                  )}
                  <p role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="quick-share-copy-status">
                    {copyState === 'copied'
                      ? copyMode === 'concise'
                        ? t('copiedRecap')
                        : t('copied')
                      : copyState === 'failed'
                        ? t('copyFailed')
                        : ''}
                  </p>
                </div>
              </section>

              {open && tab === 'zalo' && hasPublishedAny && title.trim() !== '' && (
                <MeetingZalo
                  key={`${slug ?? ''}:${meetingId}`}
                  meetingId={meetingId}
                  title={title}
                  summary={published?.summary ?? null}
                  decisions={Array.isArray(published?.decisions) ? published.decisions : []}
                  items={publishedItems}
                  idPrefix={idPrefix}
                />
              )}
            </TabsContent>
          </Tabs>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

export function MeetingQuickShareTrigger({
  meetingId,
  slug,
  title,
  language = 'vi',
  isRecorder,
  results,
  className,
}: MeetingQuickShareProps) {
  const t = useTranslations('meetings.quickShare');
  const scopeKey = `${slug ?? ''}:${meetingId}`;
  const canShare =
    results != null &&
    canQuickShareMinutes({
      isRecorder,
      published: results.published,
      draft: results.draft,
      items: results.items,
      transcriptUnread: results.transcriptUnread,
    });
  const [openScope, setOpenScope] = useState<string | null>(null);
  const open = canShare && openScope === scopeKey;

  useEffect(() => {
    if (!canShare) setOpenScope(null);
  }, [canShare]);

  useEffect(() => {
    setOpenScope((current) => (current === scopeKey ? current : null));
  }, [scopeKey]);

  if (!canShare || !results) {
    return null;
  }

  return (
    <>
      <Button
        type="button"
        variant="default"
        size="sm"
        className={className ?? 'min-h-11 sm:min-h-0'}
        onClick={() => setOpenScope(scopeKey)}
        data-testid="meeting-quick-share-trigger"
      >
        {t('trigger')}
      </Button>
      <MeetingQuickShareSheet
        key={scopeKey}
        open={open}
        onOpenChange={(next) => setOpenScope(next ? scopeKey : null)}
        meetingId={meetingId}
        slug={slug}
        title={title}
        language={language}
        results={results}
      />
    </>
  );
}
