// SPDX-License-Identifier: AGPL-3.0-only
// Unified Quick-Send Minutes trigger and slide-over sheet (#8747): brings Email follow-up (with optional Vy personal note),
// 30-day revocable external Share Link, Zalo handoff, and deterministic Copy-as-Text together from the top of the meeting
// detail screen and printable minutes toolbar. Every external send or share requires explicit human approval; works with AI off.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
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
import { FollowupBody } from './meeting-followup.tsx';
import { memberLabel } from './meeting-results.tsx';
import { MeetingZalo } from './meeting-zalo.tsx';
import { MinutesLinkPanel } from './minutes-link.tsx';

export type QuickShareTab = 'email' | 'link' | 'zalo';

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
  const hasPublished = input.published != null || input.items.some((i) => i.stage === 'published');
  if (hasPublished) return true;
  const unread =
    Boolean(input.draft?.tainted) ||
    input.items.some((i) => i.stage === 'draft' && i.tainted) ||
    (input.transcriptUnread ?? 0) > 0;
  if (unread) return false;
  return input.draft != null || input.items.some((i) => i.stage === 'draft');
}

/**
 * The items as the copied text names them (#8815): an item assigned to an org member (`whoUserId`) is written with the member's name as the org knows it, the free-text `who` of the minutes only when the item has no
 * member or the member is not among the org's (a member who left, or the list is not loaded yet).
 */
export function minutesCopyItems(
  items: readonly Pick<ActionItemView, 'title' | 'who' | 'whoUserId' | 'when' | 'whenDate'>[],
  members: ReadonlyArray<{ userId: string; displayName: string | null; email: string }>,
): MinutesCopyItem[] {
  return items.map((item) => ({
    title: item.title,
    who: item.whoUserId ? memberLabel(members, item.whoUserId, item.who) : item.who,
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

export function MeetingQuickShareSheet({
  open,
  onOpenChange,
  meetingId,
  slug,
  title,
  language = 'vi',
  results,
  initialTab = 'email',
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  meetingId: string;
  slug?: string | undefined;
  title: string;
  language?: MeetingLanguage | undefined;
  results: MeetingResults;
  initialTab?: QuickShareTab | undefined;
}) {
  const t = useTranslations('meetings.quickShare');
  const common = useTranslations('common');
  const [tab, setTab] = useState<QuickShareTab>(initialTab);
  const [copyMode, setCopyMode] = useState<'full' | 'concise'>('full');
  const [emailQueued, setEmailQueued] = useState<number | null>(null);
  const [sendRevision, setSendRevision] = useState(0);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mountedRef = useRef(true);
  const copySeqRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const resetCopyFeedback = () => {
    copySeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyState('idle');
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setTab(initialTab);
    setCopyMode('full');
    setEmailQueued(null);
    setSendRevision(0);
    copySeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyState('idle');
  }, [meetingId, initialTab]);

  // The org's members, read once for the whole app (the other meeting screens use the same read): the assigned owner of an item is named from it.
  const members = useQuery(orpc.org.get.queryOptions()).data?.members ?? [];

  const published = results.published;
  const publishedItems = results.items.filter((i) => i.stage === 'published');
  const hasPublishedResult = published !== null;
  const hasPublishedAny = hasPublishedResult || publishedItems.length > 0;
  const activeStage = hasPublishedAny ? 'published' : 'draft';
  const activeSummary = activeStage === 'published' ? (published?.summary ?? null) : (results.draft?.summary ?? null);
  const activeDecisions = activeStage === 'published' ? (published?.decisions ?? []) : (results.draft?.decisions ?? []);
  const activeItems = results.items.filter((i) => i.stage === activeStage);
  const resolvedItems = minutesCopyItems(activeItems, members);

  const fullPlainText = formatMinutesPlainText({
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
    tainted:
      activeStage === 'draft' &&
      (Boolean(results.draft?.tainted) ||
        activeItems.some((i) => i.tainted) ||
        (results.transcriptUnread ?? 0) > 0),
    summary: activeSummary,
    decisions: activeDecisions,
    items: resolvedItems,
  });

  const plainText = copyMode === 'concise' ? concisePlainText : fullPlainText;
  const stats = countLinesAndChars(plainText);
  const readiness = getQuickShareReadiness(results);

  const handleCopyText = () => {
    if (plainText.trim() === '') return;
    const seq = ++copySeqRef.current;
    void copyText(plainText, {
      clipboard: typeof navigator === 'undefined' ? undefined : navigator.clipboard,
      execCopy: () => execCopyFallback(plainText, copyTextareaRef.current),
    }).then((ok) => {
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
        copyTextareaRef.current?.focus?.();
        copyTextareaRef.current?.select?.();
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
          <Tabs value={tab} onValueChange={(next) => setTab(next as QuickShareTab)} className="space-y-4">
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
                  key={sendRevision}
                  meetingId={meetingId}
                  idPrefix="quick-share-"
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
                  <MinutesLinkPanel meetingId={meetingId} slug={slug} idPrefix="quick-share-" />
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
                    className="max-md:min-h-11"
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
                    className="max-md:min-h-11"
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
                    <Label htmlFor="quick-share-copy-preview">{t('copyPreviewLabel')}</Label>
                    <span className="text-xs tabular-nums text-muted-foreground" data-testid="quick-share-copy-stats">
                      {t('copyStats', { lines: stats.lines, chars: stats.chars })}
                    </span>
                  </div>
                  <Textarea
                    id="quick-share-copy-preview"
                    ref={copyTextareaRef}
                    readOnly
                    rows={Math.min(12, Math.max(5, stats.lines || 5))}
                    value={plainText}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return;
                      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && plainText.trim() !== '') {
                        e.preventDefault();
                        handleCopyText();
                      }
                    }}
                    data-testid="quick-share-copy-preview"
                  />
                  {copyMode === 'concise' && plainText === '' && (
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
                    className="max-md:min-h-11"
                    disabled={plainText.trim() === ''}
                    onClick={handleCopyText}
                    data-testid="quick-share-copy-btn"
                  >
                    {copyMode === 'concise' ? t('copyRecapButton') : t('copyButton')}
                  </Button>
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
                  meetingId={meetingId}
                  title={title}
                  summary={published?.summary ?? null}
                  decisions={published?.decisions ?? []}
                  items={publishedItems}
                  idPrefix="quick-share-"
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
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setOpen(false);
  }, [meetingId]);

  if (
    !results ||
    !canQuickShareMinutes({
      isRecorder,
      published: results.published,
      draft: results.draft,
      items: results.items,
      transcriptUnread: results.transcriptUnread,
    })
  ) {
    return null;
  }

  return (
    <>
      <Button
        type="button"
        variant="default"
        size="sm"
        className={className ?? 'min-h-11 sm:min-h-0'}
        onClick={() => setOpen(true)}
        data-testid="meeting-quick-share-trigger"
      >
        {t('trigger')}
      </Button>
      <MeetingQuickShareSheet
        key={meetingId}
        open={open}
        onOpenChange={setOpen}
        meetingId={meetingId}
        slug={slug}
        title={title}
        language={language}
        results={results}
      />
    </>
  );
}
