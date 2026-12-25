// SPDX-License-Identifier: AGPL-3.0-only
// Human-in-the-loop dialogs for Highlight Clips Library (#12969, Initiative 4K-2):
// - InsertClipToQuoteDialog: appends a scrubbed citation into a Draft Quote's `notes` via `crm.quotes.save`
//   with optimistic `version` lock while preserving all line items & Decimal money strings verbatim (never sends quote).
// - InsertClipToEmailDraftDialog: editable Subject & Body with default-ON Client-Safe scrubbing, clipboard copy,
//   CRLF-safe `mailto:` handoff, and deep link to Meeting Follow-up tab (never auto-sends any email).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { QUOTE_TEXT_MAX, type Quote, type QuoteSummary } from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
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
import { Input } from '@ludy/ui/components/input';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { Switch } from '@ludy/ui/components/switch';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';
import {
  EMAIL_DRAFT_BODY_MAX,
  EMAIL_DRAFT_SUBJECT_MAX,
  appendCitationToQuoteNotes,
  buildClipEmailDraft,
  buildQuoteNotesSavePayload,
  buildSafeMailtoHref,
  formatQuoteNumberLabel,
  formatScrubbedClipCitation,
  getHighlightLibraryCopy,
  type HighlightLibraryClip,
  type HighlightLibraryLocale,
} from '../lib/meeting-highlight-library.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { copyTranscriptQuote } from '../lib/transcript-search.ts';
import { ErrorText } from './ui.tsx';

const SENSITIVE_DIALOG_QUERY_POLICY = {
  staleTime: 0,
  gcTime: 0,
  refetchOnWindowFocus: false,
  retry: false,
} as const;

export interface InsertClipToQuoteDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly clip: HighlightLibraryClip | null;
  readonly slug: string;
  readonly locale: HighlightLibraryLocale;
  readonly crmEnabled: boolean;
  readonly canWrite: boolean;
}

export function InsertClipToQuoteDialog({
  open,
  onOpenChange,
  clip,
  slug,
  locale,
  crmEnabled,
  canWrite,
}: InsertClipToQuoteDialogProps) {
  const copy = getHighlightLibraryCopy(locale);
  const f = useFormat();
  const queryClient = useQueryClient();
  const dealSelectId = useId();
  const quoteSelectId = useId();
  const notesTextareaId = useId();

  const linkedDeal = useMemo(
    () => clip?.links.find((l) => l.kind === 'deal') ?? null,
    [clip],
  );
  const scrubbedCitation = useMemo(
    () => (clip ? formatScrubbedClipCitation(clip, locale) : ''),
    [clip, locale],
  );

  const [selectedDealId, setSelectedDealId] = useState<string>(() => linkedDeal?.id ?? '');
  const [selectedQuoteId, setSelectedQuoteId] = useState<string>('');
  const [notesDraft, setNotesDraft] = useState<string>('');
  const [notesDoesNotFit, setNotesDoesNotFit] = useState<boolean>(false);
  const [savedQuote, setSavedQuote] = useState<Quote | null>(null);
  const [fallbackCopyState, setFallbackCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const initializedQuoteKeyRef = useRef<string>('');
  const selectedQuoteIdRef = useRef<string>('');
  selectedQuoteIdRef.current = selectedQuoteId;
  const openRef = useRef<boolean>(open);
  openRef.current = open;

  // Reset dialog selection whenever the target clip or open state changes.
  useEffect(() => {
    if (!open || !clip) return;
    setSelectedDealId(linkedDeal?.id ?? '');
    setSelectedQuoteId('');
    setNotesDraft('');
    setNotesDoesNotFit(false);
    setSavedQuote(null);
    setFallbackCopyState('idle');
    initializedQuoteKeyRef.current = '';
  }, [open, clip, linkedDeal?.id]);

  const queriesActive = open && clip !== null && crmEnabled && canWrite;

  const dealsQuery = useQuery({
    ...orpc.crm.deals.list.queryOptions({ input: { limit: 50 } }),
    ...SENSITIVE_DIALOG_QUERY_POLICY,
    enabled: queriesActive,
  });

  const dealOptions = useMemo(() => {
    const map = new Map<string, { id: string; title: string }>();
    if (linkedDeal) {
      map.set(linkedDeal.id.toLowerCase(), { id: linkedDeal.id, title: linkedDeal.name });
    }
    for (const deal of dealsQuery.data?.items ?? []) {
      const key = deal.id.toLowerCase();
      if (!map.has(key)) {
        map.set(key, { id: deal.id, title: deal.title });
      }
    }
    return [...map.values()];
  }, [linkedDeal, dealsQuery.data?.items]);

  // Auto-select the first readable deal if the clip had no linked deal yet.
  useEffect(() => {
    if (!queriesActive || selectedDealId !== '' || dealOptions.length === 0) return;
    setSelectedDealId(dealOptions[0]!.id);
  }, [queriesActive, selectedDealId, dealOptions]);

  const byDealQuery = useQuery({
    ...orpc.crm.quotes.byDeal.queryOptions({ input: { dealId: selectedDealId } }),
    ...SENSITIVE_DIALOG_QUERY_POLICY,
    enabled: queriesActive && selectedDealId !== '',
  });

  const draftQuotes = useMemo<QuoteSummary[]>(
    () => (byDealQuery.data ?? []).filter((q) => q.status === 'draft'),
    [byDealQuery.data],
  );

  // Keep selectedQuoteId synced with available draft quotes of the selected deal.
  useEffect(() => {
    if (!queriesActive) return;
    if (draftQuotes.length === 0) {
      if (selectedQuoteId !== '') setSelectedQuoteId('');
      return;
    }
    const stillExists = draftQuotes.some((q) => q.id === selectedQuoteId);
    if (!stillExists) {
      setSelectedQuoteId(draftQuotes[0]!.id);
    }
  }, [queriesActive, draftQuotes, selectedQuoteId]);

  const quoteDetailQuery = useQuery({
    ...orpc.crm.quotes.get.queryOptions({ input: { quoteId: selectedQuoteId } }),
    ...SENSITIVE_DIALOG_QUERY_POLICY,
    enabled: queriesActive && selectedQuoteId !== '',
  });

  const loadedQuote = quoteDetailQuery.data ?? null;

  // Populate the editable notes draft when a draft quote (or newer optimistic version) finishes loading.
  useEffect(() => {
    if (!open || !clip || !loadedQuote || loadedQuote.status !== 'draft') return;
    const key = `${clip.id}:${loadedQuote.id}:v${loadedQuote.version}`;
    if (initializedQuoteKeyRef.current === key) return;
    initializedQuoteKeyRef.current = key;
    const merged = appendCitationToQuoteNotes(loadedQuote.notes, scrubbedCitation, QUOTE_TEXT_MAX);
    setNotesDraft(merged.nextNotes);
    setNotesDoesNotFit(merged.doesNotFit);
  }, [open, clip, loadedQuote, scrubbedCitation]);

  const saveMutation = useMutation({
    mutationFn: async (quote: Quote) => {
      const payload = buildQuoteNotesSavePayload(quote, notesDraft);
      return await client.crm.quotes.save(payload);
    },
    onSuccess: (updated) => {
      // Always update the cached quote detail and invalidate unconditionally so optimistic versions stay fresh.
      queryClient.setQueryData(
        orpc.crm.quotes.get.queryOptions({ input: { quoteId: updated.id } }).queryKey,
        updated,
      );
      void queryClient.invalidateQueries({ queryKey: orpc.crm.quotes.key() });
      // Guard dialog state updates against stale resolutions if the user switched quote or closed the dialog.
      if (!openRef.current || selectedQuoteIdRef.current !== updated.id) {
        return;
      }
      if (clip) {
        initializedQuoteKeyRef.current = `${clip.id}:${updated.id}:v${updated.version}`;
      }
      setNotesDraft(updated.notes ?? '');
      setNotesDoesNotFit(false);
      setSavedQuote(updated);
    },
  });

  const handleFallbackCopy = () => {
    if (!scrubbedCitation) return;
    void (async () => {
      let ok = false;
      try {
        const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
        ok = await copyTranscriptQuote(scrubbedCitation, clipboard);
      } catch {
        ok = false;
      }
      setFallbackCopyState(ok ? 'copied' : 'failed');
    })();
  };

  const overLimit = notesDraft.length > QUOTE_TEXT_MAX;
  const retryMergePreview = useMemo(
    () =>
      notesDoesNotFit
        ? appendCitationToQuoteNotes(notesDraft, scrubbedCitation, QUOTE_TEXT_MAX)
        : null,
    [notesDoesNotFit, notesDraft, scrubbedCitation],
  );
  const canRetryInsert = retryMergePreview !== null && !retryMergePreview.doesNotFit;
  const canSave =
    canWrite &&
    crmEnabled &&
    loadedQuote !== null &&
    loadedQuote.status === 'draft' &&
    !saveMutation.isPending &&
    !overLimit &&
    !notesDoesNotFit &&
    notesDraft.trim() !== '';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-lg"
        closeLabel={copy.closeDialog}
        data-testid="insert-clip-quote-dialog"
      >
        <DialogHeader>
          <DialogTitle>{copy.quoteDialogTitle}</DialogTitle>
          <DialogDescription>{copy.quoteDialogDesc}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {clip?.isPrivate && (
            <Alert
              className="border-warning/60 bg-warning/10"
              data-testid="quote-insert-private-warning"
            >
              <AlertTitle>{copy.privateWarningTitle}</AlertTitle>
              <AlertDescription>{copy.privateWarningDesc}</AlertDescription>
            </Alert>
          )}

          {!canWrite ? (
            <Alert data-testid="quote-insert-viewer-blocked">
              <AlertDescription>{copy.quoteViewerBlocked}</AlertDescription>
            </Alert>
          ) : !crmEnabled ? (
            <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-3.5" data-testid="quote-insert-crm-off">
              <p className="text-sm font-medium text-foreground">{copy.quoteCrmOffTitle}</p>
              <p className="text-xs text-muted-foreground">{copy.quoteCrmOffDesc}</p>
              <pre className="whitespace-pre-wrap break-words rounded-md border border-border bg-background p-2.5 font-sans text-xs text-foreground">
                {scrubbedCitation}
              </pre>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={handleFallbackCopy}
                data-testid="quote-insert-fallback-copy"
              >
                {fallbackCopyState === 'copied' ? copy.quoteFallbackCopied : copy.quoteFallbackCopy}
              </Button>
            </div>
          ) : (
            <>
              <div className="space-y-1.5">
                <label htmlFor={dealSelectId} className="text-xs font-medium text-foreground">
                  {copy.quoteDealLabel}
                </label>
                <NativeSelect
                  id={dealSelectId}
                  className="w-full"
                  disabled={saveMutation.isPending}
                  value={selectedDealId}
                  onChange={(e) => {
                    if (saveMutation.isPending) return;
                    setSelectedDealId(e.target.value);
                    setSelectedQuoteId('');
                    setSavedQuote(null);
                    saveMutation.reset();
                  }}
                  data-testid="quote-insert-deal-select"
                >
                  <option value="">{copy.quoteDealPlaceholder}</option>
                  {dealOptions.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.title}
                    </option>
                  ))}
                </NativeSelect>
              </div>

              {selectedDealId !== '' && byDealQuery.isLoading ? (
                <p className="text-xs text-muted-foreground" role="status">
                  {copy.quoteLoadingDrafts}
                </p>
              ) : selectedDealId !== '' && byDealQuery.error ? (
                <ErrorText>{errorMessage(byDealQuery.error)}</ErrorText>
              ) : selectedDealId !== '' && draftQuotes.length === 0 ? (
                <div
                  className="space-y-3 rounded-lg border border-border bg-muted/30 p-3.5"
                  data-testid="quote-insert-no-draft"
                >
                  <p className="text-sm font-medium text-foreground">{copy.quoteNoDraftTitle}</p>
                  <p className="text-xs text-muted-foreground">{copy.quoteNoDraftDesc}</p>
                  <pre className="whitespace-pre-wrap break-words rounded-md border border-border bg-background p-2.5 font-sans text-xs text-foreground">
                    {scrubbedCitation}
                  </pre>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={handleFallbackCopy}
                      data-testid="quote-insert-fallback-copy"
                    >
                      {fallbackCopyState === 'copied' ? copy.quoteFallbackCopied : copy.quoteFallbackCopy}
                    </Button>
                    <Link
                      to="/$slug/deals/$dealId"
                      params={{ slug, dealId: selectedDealId }}
                      search={{ tab: 'quotes' }}
                      className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
                      data-testid="quote-insert-open-deal-link"
                    >
                      {copy.quoteOpenDealLink}
                    </Link>
                  </div>
                </div>
              ) : selectedDealId === '' ? (
                <div
                  className="space-y-3 rounded-lg border border-border bg-muted/30 p-3.5"
                  data-testid="quote-insert-no-deal"
                >
                  <p className="text-xs text-muted-foreground">{copy.quoteNoDraftDesc}</p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={handleFallbackCopy}
                      data-testid="quote-insert-fallback-copy"
                    >
                      {fallbackCopyState === 'copied' ? copy.quoteFallbackCopied : copy.quoteFallbackCopy}
                    </Button>
                    <Link
                      to="/$slug/quotes"
                      params={{ slug }}
                      className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
                      data-testid="quote-insert-open-quotes-link"
                    >
                      {copy.quoteOpenListLink}
                    </Link>
                  </div>
                </div>
              ) : (
                <>
                  <div className="space-y-1.5">
                    <label htmlFor={quoteSelectId} className="text-xs font-medium text-foreground">
                      {copy.quoteSelectLabel}
                    </label>
                    <NativeSelect
                      id={quoteSelectId}
                      className="w-full"
                      disabled={saveMutation.isPending}
                      value={selectedQuoteId}
                      onChange={(e) => {
                        if (saveMutation.isPending) return;
                        setSelectedQuoteId(e.target.value);
                        setSavedQuote(null);
                        saveMutation.reset();
                      }}
                      data-testid="quote-insert-quote-select"
                    >
                      {draftQuotes.map((q) => {
                        const label = formatQuoteNumberLabel(q) || copy.quoteDraftBadge;
                        const totalText = f.money(q.total, q.currency ?? 'VND');
                        return (
                          <option key={q.id} value={q.id}>
                            {`${label} (${totalText})`}
                          </option>
                        );
                      })}
                    </NativeSelect>
                  </div>

                  {quoteDetailQuery.isLoading ? (
                    <p className="text-xs text-muted-foreground" role="status">
                      {copy.quoteLoadingDetail}
                    </p>
                  ) : quoteDetailQuery.error ? (
                    <ErrorText>{errorMessage(quoteDetailQuery.error)}</ErrorText>
                  ) : loadedQuote ? (
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                        <Badge variant="outline">{copy.quoteDraftBadge}</Badge>
                        <span>
                          {copy.quoteSummaryLine(
                            loadedQuote.lines.length,
                            f.money(loadedQuote.total, loadedQuote.currency ?? 'VND'),
                            loadedQuote.version,
                          )}
                        </span>
                      </div>

                      <div className="space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <label htmlFor={notesTextareaId} className="text-xs font-medium text-foreground">
                            {copy.quoteNotesLabel}
                          </label>
                          <span
                            className={`text-xs tabular-nums ${overLimit ? 'text-destructive' : 'text-muted-foreground'}`}
                            data-testid="quote-insert-notes-counter"
                          >
                            {copy.quoteNotesCounter(notesDraft.length, QUOTE_TEXT_MAX)}
                          </span>
                        </div>
                        <Textarea
                          id={notesTextareaId}
                          rows={6}
                          maxLength={QUOTE_TEXT_MAX}
                          disabled={saveMutation.isPending}
                          value={notesDraft}
                          onChange={(e) => {
                            const nextVal = e.target.value;
                            setNotesDraft(nextVal);
                            if (notesDoesNotFit && scrubbedCitation !== '' && nextVal.includes(scrubbedCitation)) {
                              setNotesDoesNotFit(false);
                            }
                          }}
                          data-testid="quote-insert-notes-textarea"
                        />
                        {notesDoesNotFit && (
                          <div
                            role="alert"
                            className="space-y-2 rounded-md border border-warning/60 bg-warning/10 p-3 text-xs text-foreground"
                            data-testid="quote-insert-does-not-fit"
                          >
                            <p>{copy.quoteNotesDoesNotFit(QUOTE_TEXT_MAX)}</p>
                            <div className="flex flex-wrap items-center gap-2">
                              <Button
                                type="button"
                                size="sm"
                                variant="default"
                                className={PHONE_TARGET}
                                disabled={!canRetryInsert}
                                onClick={() => {
                                  if (!retryMergePreview || retryMergePreview.doesNotFit) return;
                                  setNotesDraft(retryMergePreview.nextNotes);
                                  setNotesDoesNotFit(false);
                                }}
                                data-testid="quote-insert-retry-append"
                              >
                                {copy.quoteInsertCitationRetry}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className={PHONE_TARGET}
                                onClick={handleFallbackCopy}
                                data-testid="quote-insert-fallback-copy"
                              >
                                {fallbackCopyState === 'copied'
                                  ? copy.quoteFallbackCopied
                                  : copy.quoteFallbackCopy}
                              </Button>
                            </div>
                          </div>
                        )}
                        <p className="text-xs text-muted-foreground">{copy.quoteImmutableNotice}</p>
                      </div>

                      {saveMutation.error && (
                        <div className="space-y-2" role="alert" data-testid="quote-insert-save-error">
                          <p className="text-xs text-destructive">{errorMessage(saveMutation.error)}</p>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className={PHONE_TARGET}
                            onClick={() => {
                              initializedQuoteKeyRef.current = '';
                              saveMutation.reset();
                              void quoteDetailQuery.refetch();
                            }}
                          >
                            {copy.quoteRetryRefresh}
                          </Button>
                        </div>
                      )}

                      {savedQuote && (
                        <div
                          role="status"
                          aria-live="polite"
                          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-success/40 bg-success/10 px-3 py-2 text-xs text-foreground"
                          data-testid="quote-insert-saved-status"
                        >
                          <span>{copy.quoteSavedStatus}</span>
                          <Link
                            to="/$slug/deals/$dealId"
                            params={{ slug, dealId: savedQuote.dealId }}
                            search={{ tab: 'quotes', quote: savedQuote.id }}
                            className={`inline-flex items-center font-medium underline underline-offset-2 ${PHONE_TARGET}`}
                          >
                            {copy.quoteOpenDealLink}
                          </Link>
                        </div>
                      )}
                    </div>
                  ) : null}
                </>
              )}
            </>
          )}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className={PHONE_TARGET}
            onClick={() => onOpenChange(false)}
          >
            {copy.cancel}
          </Button>
          {canWrite && crmEnabled && loadedQuote && loadedQuote.status === 'draft' && (
            <Button
              type="button"
              className={PHONE_TARGET}
              disabled={!canSave}
              onClick={() => saveMutation.mutate(loadedQuote)}
              data-testid="quote-insert-save-btn"
            >
              {saveMutation.isPending ? copy.quoteSavingButton : copy.quoteSaveButton}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export interface InsertClipToEmailDraftDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly clip: HighlightLibraryClip | null;
  readonly slug: string;
  readonly locale: HighlightLibraryLocale;
  readonly origin?: string | undefined;
}

export function InsertClipToEmailDraftDialog({
  open,
  onOpenChange,
  clip,
  slug,
  locale,
  origin,
}: InsertClipToEmailDraftDialogProps) {
  const copy = getHighlightLibraryCopy(locale);
  const clientSafeId = useId();
  const subjectId = useId();
  const bodyId = useId();

  const [clientSafe, setClientSafe] = useState<boolean>(true);
  const [subject, setSubject] = useState<string>('');
  const [body, setBody] = useState<string>('');
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  // Reset to client-safe ON whenever a clip is opened in the dialog.
  useEffect(() => {
    if (!open || !clip) return;
    setClientSafe(true);
    const initial = buildClipEmailDraft({
      clip,
      locale,
      clientSafe: true,
      orgSlug: slug,
      origin,
    });
    setSubject(initial.subject);
    setBody(initial.body);
    setCopyState('idle');
  }, [open, clip, locale, slug, origin]);

  const handleToggleClientSafe = (nextChecked: boolean) => {
    setClientSafe(nextChecked);
    if (!clip) return;
    const regenerated = buildClipEmailDraft({
      clip,
      locale,
      clientSafe: nextChecked,
      orgSlug: slug,
      origin,
    });
    setSubject(regenerated.subject);
    setBody(regenerated.body);
    setCopyState('idle');
  };

  const mailto = useMemo(
    () => buildSafeMailtoHref({ subject, body }),
    [subject, body],
  );

  const handleCopyDraft = () => {
    const fullText = subject.trim() !== '' ? `${subject.trim()}\n\n${body}` : body;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    void (async () => {
      let ok = false;
      try {
        const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
        ok = await copyTranscriptQuote(fullText, clipboard);
      } catch {
        ok = false;
      }
      setCopyState(ok ? 'copied' : 'failed');
      if (ok) {
        copyTimerRef.current = setTimeout(() => {
          setCopyState('idle');
          copyTimerRef.current = null;
        }, 2500);
      }
    })();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-lg"
        closeLabel={copy.closeDialog}
        data-testid="insert-clip-email-dialog"
      >
        <DialogHeader>
          <DialogTitle>{copy.emailDialogTitle}</DialogTitle>
          <DialogDescription>{copy.emailDialogDesc}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {clip?.isPrivate && (
            <Alert
              className="border-warning/60 bg-warning/10"
              data-testid="email-insert-private-warning"
            >
              <AlertTitle>{copy.privateWarningTitle}</AlertTitle>
              <AlertDescription>{copy.privateWarningDesc}</AlertDescription>
            </Alert>
          )}

          <div className="flex items-start justify-between gap-3 rounded-lg border border-border bg-muted/30 p-3">
            <div className="min-w-0 space-y-0.5">
              <label htmlFor={clientSafeId} className="text-xs font-medium text-foreground">
                {copy.emailClientSafeLabel}
              </label>
              <p className="text-xs text-muted-foreground">
                {clientSafe ? copy.emailClientSafeHintOn : copy.emailClientSafeHintOff}
              </p>
            </div>
            <Switch
              id={clientSafeId}
              checked={clientSafe}
              onCheckedChange={handleToggleClientSafe}
              data-testid="email-insert-client-safe-toggle"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor={subjectId} className="text-xs font-medium text-foreground">
              {copy.emailSubjectLabel}
            </label>
            <Input
              id={subjectId}
              value={subject}
              maxLength={EMAIL_DRAFT_SUBJECT_MAX}
              onChange={(e) => setSubject(e.target.value)}
              data-testid="email-insert-subject"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor={bodyId} className="text-xs font-medium text-foreground">
              {copy.emailBodyLabel}
            </label>
            <Textarea
              id={bodyId}
              rows={7}
              maxLength={EMAIL_DRAFT_BODY_MAX}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              data-testid="email-insert-body"
            />
            {mailto.truncated && (
              <p className="text-xs text-muted-foreground" data-testid="email-insert-mailto-truncated">
                {copy.emailMailtoTruncatedNotice}
              </p>
            )}
          </div>

          <p className="text-xs text-muted-foreground" data-testid="email-insert-manual-notice">
            {copy.emailManualSendNotice}
          </p>

          <span className="sr-only" role="status" aria-live="polite" data-testid="email-insert-copy-live">
            {copyState === 'copied'
              ? copy.emailCopiedLive
              : copyState === 'failed'
                ? copy.emailCopyFailedLive
                : ''}
          </span>
        </div>

        <DialogFooter className="flex-wrap sm:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            {clip && (
              <Link
                to="/$slug/meetings/$id"
                params={{ slug, id: clip.meetingId }}
                search={{ tab: 'followup' }}
                className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
                data-testid="email-insert-open-followup"
              >
                {copy.emailOpenFollowupButton}
              </Link>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              onClick={handleCopyDraft}
              data-testid="email-insert-copy"
            >
              {copyState === 'copied' ? copy.emailCopiedButton : copy.emailCopyButton}
            </Button>
            <a
              href={mailto.href}
              className={buttonVariants({ variant: 'default', size: 'sm', className: PHONE_TARGET })}
              data-testid="email-insert-mailto"
            >
              {copy.emailOpenAppButton}
            </a>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
