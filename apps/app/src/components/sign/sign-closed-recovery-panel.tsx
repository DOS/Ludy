// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 77 (#8472): closed-contract recovery queue on the Closed tab. Lists declined, expired and voided
// contracts from the last 30 or 90 days, grouped by reason and newest first, with the counterparty and the offered
// value (pricing table total, else the deposit; per-currency totals of the shown rows). Each row offers the existing
// 1-tap duplicate flow and a re-engage message the person edits and copies for Zalo. Copy only: a person sends it.
// With AI on, Vy drafts the polite invitation through the existing metered invite draft; with AI off the
// deterministic template per reason works.
// Reads stay bounded: three list pages, plus one envelope detail read per shown row (the signer's reason and date, the
// offered value), never a read per row of the whole list. The panel starts collapsed, so a visit to the Closed tab
// reads nothing until the person opens it (#8489).
import { useMutation, useQueries } from '@tanstack/react-query';
import { useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { SignInviteDraftInput, SignInviteDraftResult } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { AiActionButton } from '../ai-action-button.tsx';
import { Empty, ErrorText, TableSkeleton } from '../ui.tsx';
import { useAiAvailability, type AiAvailabilityStatus } from '../../lib/ai-availability.ts';
import { errorMessage, orpc } from '../../lib/api.ts';
import { signApi, type SignEnvelopeSummary } from '../../lib/sign-api.ts';
import {
  CLOSED_RECOVERY_PAGE_SIZE,
  CLOSED_RECOVERY_REASONS,
  CLOSED_RECOVERY_SOURCE_LIMIT,
  CLOSED_RECOVERY_WINDOWS,
  buildClosedRecoveryMessage,
  buildClosedRecoveryQueue,
  closedRecoveryDetailFromEnvelope,
  closedRecoveryTone,
  closedRecoveryTotals,
  closedRecoveryTruncated,
  closedRecoveryVyDocTitle,
  composeVyRecoveryMessage,
  resolveRecoveryDraft,
  type ClosedRecoveryDetail,
  type ClosedRecoveryDraft,
  type ClosedRecoveryLocale,
  type ClosedRecoveryQueue,
  type ClosedRecoveryReason,
  type ClosedRecoveryRow,
  type ClosedRecoveryWindowDays,
} from '../../lib/sign-closed-recovery.ts';
import { formatOverdueMoney, formatYmdDisplay } from '../../lib/sign-overdue-followup.ts';
import { formatCurrencyTotals } from '../../lib/sign-renewal-calendar.ts';
import { toast } from '../../lib/toast.ts';

/** A Vy answer for one row: the invite draft text and how it was made. */
export interface ClosedRecoveryVyResult {
  ai: SignInviteDraftResult['ai'];
  message: string;
}

export interface ClosedRecoveryVy {
  aiStatus: AiAvailabilityStatus;
  pendingId: string | null;
  results: Readonly<Record<string, ClosedRecoveryVyResult | undefined>>;
  onRequest: (row: ClosedRecoveryRow) => void;
}

export type ClosedRecoveryDetailState = 'loading' | 'ready' | 'error';

export interface SignClosedRecoveryViewProps {
  queue: ClosedRecoveryQueue;
  onWindowChange: (days: ClosedRecoveryWindowDays) => void;
  isLoading?: boolean | undefined;
  isError?: boolean | undefined;
  /** Some status lists failed while others loaded. */
  partialError?: boolean | undefined;
  /** A status list was cut off, so older closed contracts may be missing. */
  truncated?: boolean | undefined;
  /** Rows shown per group (defaults to one page). */
  shown?: Partial<Record<ClosedRecoveryReason, number>> | undefined;
  onShowMore?: ((reason: ClosedRecoveryReason) => void) | undefined;
  /** State of the envelope detail read per shown row (decline reason, offered value). */
  detailStates?: Readonly<Record<string, ClosedRecoveryDetailState | undefined>> | undefined;
  /** Left out (viewers), the rows show no duplicate button. */
  onDuplicate?: ((envelopeId: string) => void) | undefined;
  pendingDuplicateId?: string | null | undefined;
  /** Left out (viewers, or the API missing), the rows show no AI control. */
  vy?: ClosedRecoveryVy | undefined;
}

async function copyTextSafe(text: string, successMessage: string, errorText: string): Promise<void> {
  try {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      toast(errorText, 'error');
      return;
    }
    await navigator.clipboard.writeText(text);
    toast(successMessage, 'success');
  } catch {
    toast(errorText, 'error');
  }
}

function RecoveryRowItem({
  row,
  locale,
  detailState,
  onDuplicate,
  duplicatePending,
  duplicateBusy,
  vy,
}: {
  row: ClosedRecoveryRow;
  locale: ClosedRecoveryLocale;
  detailState: ClosedRecoveryDetailState | undefined;
  onDuplicate: ((envelopeId: string) => void) | undefined;
  duplicatePending: boolean;
  duplicateBusy: boolean;
  vy: ClosedRecoveryVy | undefined;
}) {
  const t = useTranslations('sign.closedRecovery');
  const fieldId = useId();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<ClosedRecoveryDraft | null>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  // Replace and Keep close the prompt that holds them, so keyboard focus would drop to the page body; it moves to the
  // message they acted on instead (#8552).
  const focusText = (): void => {
    textRef.current?.focus();
  };

  const vyResult = vy?.results[row.envelopeId];
  // A Vy answer, or newly loaded row details, change the base text. Untouched text follows it; once the person typed,
  // their edits stay and they are asked before the new text replaces them (#8489).
  const base =
    vyResult && vyResult.ai === 'used'
      ? composeVyRecoveryMessage(vyResult.message, row, locale)
      : buildClosedRecoveryMessage(row, locale);
  const { text, staleBase, dirty } = resolveRecoveryDraft(draft, base);
  const vyNote = !vyResult
    ? null
    : vyResult.ai === 'used'
      ? t('vyDraftNote')
      : vyResult.ai === 'off'
        ? t('vyOffNote')
        : vyResult.ai === 'budget'
          ? t('vyBudgetNote')
          : t('vyFallbackNote');
  const dateLabel =
    row.reason === 'declined'
      ? t('declinedOn', { date: formatYmdDisplay(row.displayYmd) })
      : row.reason === 'expired'
        ? t('expiredOn', { date: formatYmdDisplay(row.displayYmd) })
        : t('voidedOn', { date: formatYmdDisplay(row.displayYmd) });
  const titleText = row.title || t('untitled');

  return (
    <li className="min-w-0 space-y-2 rounded-md border border-border p-3" data-testid={`sign-closed-recovery-row-${row.envelopeId}`}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1 text-xs">
          <p className="break-words text-sm font-medium text-foreground">{titleText}</p>
          <p className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
            <span>{row.contactName || t('counterpartyUnknown')}</span>
            <span aria-hidden="true">·</span>
            <span>{dateLabel}</span>
            <span aria-hidden="true">·</span>
            <span className="font-medium text-foreground" data-testid={`sign-closed-recovery-amount-${row.envelopeId}`}>
              {row.amount === null
                ? t('noAmount')
                : row.amountSource === 'deposit'
                  ? t('depositLabel', { amount: formatOverdueMoney(row.amount, row.currency, locale) })
                  : t('amountLabel', { amount: formatOverdueMoney(row.amount, row.currency, locale) })}
            </span>
          </p>
          {row.reason === 'declined' ? (
            <p className="break-words text-foreground" data-testid={`sign-closed-recovery-reason-${row.envelopeId}`}>
              {row.declineReason
                ? t('reasonLabel', { reason: row.declineReason })
                : detailState === 'loading'
                  ? t('reasonLoading')
                  : detailState === 'error'
                    ? t('reasonError')
                    : t('reasonMissing')}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {onDuplicate ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 text-xs"
              aria-label={t('cloneLabel', { title: titleText })}
              data-testid={`sign-closed-recovery-clone-${row.envelopeId}`}
              disabled={duplicateBusy}
              aria-busy={duplicatePending || undefined}
              onClick={() => onDuplicate(row.envelopeId)}
            >
              {duplicatePending ? t('clonePending') : t('cloneButton')}
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant={open ? 'secondary' : 'outline'}
            className="min-h-11 text-xs"
            aria-expanded={open}
            aria-label={t('composeLabel', { title: titleText })}
            data-testid={`sign-closed-recovery-compose-${row.envelopeId}`}
            onClick={() => setOpen((value) => !value)}
          >
            {open ? t('composeHide') : t('composeButton')}
          </Button>
        </div>
      </div>
      {open ? (
        <div className="space-y-2 rounded-md bg-muted/20 p-2" data-testid={`sign-closed-recovery-composer-${row.envelopeId}`}>
          <Label htmlFor={fieldId} className="text-xs font-medium">
            {t('messageLabel')}
          </Label>
          <Textarea
            ref={textRef}
            id={fieldId}
            rows={5}
            value={text}
            data-testid={`sign-closed-recovery-text-${row.envelopeId}`}
            onChange={(event) => {
              const value = event.target.value;
              // While the person has edits, keep the base they started from, so a newer base still asks first.
              setDraft({ base: dirty && draft ? draft.base : base, text: value });
            }}
          />
          <div aria-live="polite" data-testid={`sign-closed-recovery-replace-live-${row.envelopeId}`}>
            {staleBase ? (
              <div
                className="space-y-2 rounded-md border border-border p-2"
                data-testid={`sign-closed-recovery-replace-prompt-${row.envelopeId}`}
              >
                <p className="text-xs text-foreground">{t('replacePrompt')}</p>
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="min-h-11 text-xs"
                    data-testid={`sign-closed-recovery-replace-${row.envelopeId}`}
                    onClick={() => {
                      setDraft(null);
                      focusText();
                    }}
                  >
                    {t('replaceButton')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 text-xs"
                    data-testid={`sign-closed-recovery-keep-${row.envelopeId}`}
                    onClick={() => {
                      setDraft({ base, text });
                      focusText();
                    }}
                  >
                    {t('keepButton')}
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
          <div aria-live="polite">
            {vyNote ? (
              <p className="text-xs text-muted-foreground" data-testid={`sign-closed-recovery-vy-note-${row.envelopeId}`}>
                {vyNote}
              </p>
            ) : (
              <p className="text-xs text-muted-foreground">{t('templateNote')}</p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              className="min-h-11 text-xs"
              data-testid={`sign-closed-recovery-copy-${row.envelopeId}`}
              disabled={text.trim().length === 0}
              onClick={() => void copyTextSafe(text, t('copySuccess'), t('copyError'))}
            >
              {t('copyButton')}
            </Button>
            {vy ? (
              <AiActionButton
                type="button"
                size="sm"
                variant="secondary"
                aiModule="sign"
                className="min-h-11 text-xs"
                loading={vy.pendingId === row.envelopeId}
                disabled={vy.pendingId !== null}
                data-testid={`sign-closed-recovery-vy-${row.envelopeId}`}
                onClick={() => vy.onRequest(row)}
              >
                {t('vyButton')}
              </AiActionButton>
            ) : null}
          </div>
          {vy?.aiStatus === 'off' ? <p className="text-xs text-muted-foreground">{t('vyAiOffHint')}</p> : null}
          <p className="text-xs text-muted-foreground">{t('copyOnlyHint')}</p>
        </div>
      ) : null}
    </li>
  );
}

/** The queue content without data loading, so it renders in tests. */
export function SignClosedRecoveryView({
  queue,
  onWindowChange,
  isLoading = false,
  isError = false,
  partialError = false,
  truncated = false,
  shown = {},
  onShowMore,
  detailStates = {},
  onDuplicate,
  pendingDuplicateId = null,
  vy,
}: SignClosedRecoveryViewProps) {
  const t = useTranslations('sign.closedRecovery');
  const locale: ClosedRecoveryLocale = useLocale() === 'en' ? 'en' : 'vi';
  const groupTitle = (reason: ClosedRecoveryReason): string =>
    reason === 'declined' ? t('groupDeclined') : reason === 'expired' ? t('groupExpired') : t('groupVoided');

  return (
    <div className="min-w-0 space-y-3" data-testid="sign-closed-recovery-view">
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('windowLabel')}>
        {CLOSED_RECOVERY_WINDOWS.map((days) => (
          <Button
            key={days}
            type="button"
            size="sm"
            variant={queue.windowDays === days ? 'secondary' : 'outline'}
            className="min-h-11 text-xs"
            aria-pressed={queue.windowDays === days}
            data-testid={`sign-closed-recovery-window-${days}`}
            onClick={() => onWindowChange(days)}
          >
            {t('windowDays', { days: String(days) })}
          </Button>
        ))}
      </div>

      {isLoading ? (
        <div data-testid="sign-closed-recovery-loading">
          <TableSkeleton columns={3} rows={3} />
        </div>
      ) : isError ? (
        <ErrorText>
          <span data-testid="sign-closed-recovery-error">{t('loadError')}</span>
        </ErrorText>
      ) : (
        <>
          {partialError ? (
            <Alert data-testid="sign-closed-recovery-partial">
              <AlertDescription className="text-xs">{t('partialError')}</AlertDescription>
            </Alert>
          ) : null}
          {truncated ? (
            <Alert data-testid="sign-closed-recovery-truncated">
              <AlertDescription className="text-xs">{t('truncatedNote')}</AlertDescription>
            </Alert>
          ) : null}
          {queue.rowCount === 0 ? (
            <div data-testid="sign-closed-recovery-empty">
              <Empty compact title={t('emptyTitle', { days: String(queue.windowDays) })} hint={t('emptyHint')} />
            </div>
          ) : (
            <>
              <p className="text-xs text-muted-foreground" data-testid="sign-closed-recovery-summary">
                {t('summaryLine', { count: queue.rowCount, days: String(queue.windowDays) })}
              </p>
              {queue.groups
                .filter((group) => group.rows.length > 0)
                .map((group) => {
                  const limit = Math.max(1, shown[group.reason] ?? CLOSED_RECOVERY_PAGE_SIZE);
                  const visible = group.rows.slice(0, limit);
                  const { totals, missingAmountCount } = closedRecoveryTotals(visible);
                  const headingId = `sign-closed-recovery-group-${group.reason}`;
                  return (
                    <section
                      key={group.reason}
                      aria-labelledby={headingId}
                      className="min-w-0 space-y-2"
                      data-testid={`sign-closed-recovery-group-${group.reason}`}
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 id={headingId} className="text-sm font-semibold text-foreground">
                          {groupTitle(group.reason)}
                        </h3>
                        <Badge variant={group.reason === 'declined' ? 'warning' : 'secondary'}>{group.rows.length}</Badge>
                      </div>
                      <p className="text-xs text-muted-foreground" data-testid={`sign-closed-recovery-total-${group.reason}`}>
                        {t('totalsLabel', { total: formatCurrencyTotals(totals, locale, t('totalsNone')) })}
                        {missingAmountCount > 0 ? ` ${t('missingAmountNote', { count: missingAmountCount })}` : ''}
                      </p>
                      <ul className="space-y-2">
                        {visible.map((row) => (
                          <RecoveryRowItem
                            key={row.envelopeId}
                            row={row}
                            locale={locale}
                            detailState={detailStates[row.envelopeId]}
                            onDuplicate={onDuplicate}
                            duplicatePending={pendingDuplicateId === row.envelopeId}
                            duplicateBusy={pendingDuplicateId !== null}
                            vy={vy}
                          />
                        ))}
                      </ul>
                      {group.rows.length > visible.length && onShowMore ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="min-h-11 text-xs"
                          data-testid={`sign-closed-recovery-more-${group.reason}`}
                          onClick={() => onShowMore(group.reason)}
                        >
                          {t('showMore', { count: String(group.rows.length - visible.length) })}
                        </Button>
                      ) : null}
                    </section>
                  );
                })}
            </>
          )}
        </>
      )}
    </div>
  );
}

export interface SignClosedRecoveryPanelProps {
  slug?: string | undefined;
  canWriteSign?: boolean | undefined;
  /** Vy spends AI budget, so it follows `canAskVy = canWriteSign`: viewers get no Vy control. */
  canAskVy?: boolean | undefined;
  /** The route's existing duplicate flow (duplicates, then opens the new draft). */
  onDuplicate?: ((item: SignEnvelopeSummary) => void) | undefined;
  pendingDuplicateId?: string | null | undefined;
}

const DEFAULT_SHOWN: Record<ClosedRecoveryReason, number> = {
  declined: CLOSED_RECOVERY_PAGE_SIZE,
  expired: CLOSED_RECOVERY_PAGE_SIZE,
  voided: CLOSED_RECOVERY_PAGE_SIZE,
};

export function SignClosedRecoveryPanel({
  slug,
  canWriteSign = false,
  canAskVy = false,
  onDuplicate,
  pendingDuplicateId = null,
}: SignClosedRecoveryPanelProps) {
  const t = useTranslations('sign.closedRecovery');
  const locale: ClosedRecoveryLocale = useLocale() === 'en' ? 'en' : 'vi';
  const orgKey = slug ?? '';
  // Collapsed at first: the list and detail reads start on the first open (#8489).
  const [expanded, setExpanded] = useState(false);
  const [windowDays, setWindowDays] = useState<ClosedRecoveryWindowDays>(30);
  const [shown, setShown] = useState<Record<ClosedRecoveryReason, number>>(DEFAULT_SHOWN);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const bodyId = useId();

  const listsSupported = typeof signApi.listEnvelopes === 'function';
  // Under the ['sign', 'envelopes'] prefix, so the screen's refresh after a void or duplicate refreshes these too.
  const listQueries = useQueries({
    queries: CLOSED_RECOVERY_REASONS.map((status) => ({
      queryKey: ['sign', 'envelopes', 'closed-recovery', orgKey, status],
      queryFn: () => signApi.listEnvelopes({ status, limit: CLOSED_RECOVERY_SOURCE_LIMIT }),
      enabled: expanded && listsSupported,
      retry: false,
      staleTime: 60_000,
    })),
  });
  const [declinedList, expiredList, voidedList] = listQueries;
  const declinedItems = declinedList?.data?.items;
  const expiredItems = expiredList?.data?.items;
  const voidedItems = voidedList?.data?.items;

  const summaries = useMemo(() => {
    const map = new Map<string, SignEnvelopeSummary>();
    for (const items of [declinedItems, expiredItems, voidedItems]) {
      for (const item of items ?? []) map.set(item.id, item);
    }
    return map;
  }, [declinedItems, expiredItems, voidedItems]);

  // The rows and their order come from the lists alone, so the per-row reads below never reorder the queue.
  const baseQueue = useMemo(
    () =>
      buildClosedRecoveryQueue({
        declined: declinedItems,
        expired: expiredItems,
        voided: voidedItems,
        nowMs,
        windowDays,
      }),
    [declinedItems, expiredItems, voidedItems, nowMs, windowDays],
  );
  const visibleRows = useMemo(
    () => baseQueue.groups.flatMap((group) => group.rows.slice(0, shown[group.reason])),
    [baseQueue, shown],
  );

  const detailSupported = typeof signApi.getEnvelope === 'function';
  // Bounded reads: one envelope detail per shown row (decline reason and date, offered value), never per list row.
  const detailQueries = useQueries({
    queries: visibleRows.map((row) => ({
      queryKey: ['sign', 'closed-recovery', orgKey, 'detail', row.envelopeId],
      queryFn: () => signApi.getEnvelope(row.envelopeId),
      enabled: expanded && detailSupported,
      retry: false,
      staleTime: 5 * 60_000,
    })),
  });

  // Recomputed each render: at most a few dozen shown rows, and the per-row results arrive one by one.
  // useQueries matches each result to its own query key (not its position), so a result follows its row when "show
  // more" shifts the list; the envelope id check below is a guard so a row never takes another contract's details.
  const details: Record<string, ClosedRecoveryDetail> = {};
  const detailStates: Record<string, ClosedRecoveryDetailState> = {};
  visibleRows.forEach((row, index) => {
    const query = detailQueries[index];
    const data = query?.data?.envelope.id === row.envelopeId ? query.data : undefined;
    detailStates[row.envelopeId] =
      query?.status === 'error' || !detailSupported ? 'error' : data ? 'ready' : 'loading';
    if (data) details[row.envelopeId] = closedRecoveryDetailFromEnvelope(data);
  });

  const queue = buildClosedRecoveryQueue({
    declined: declinedItems,
    expired: expiredItems,
    voided: voidedItems,
    nowMs,
    windowDays,
    details,
  });

  const listErrors = listQueries.filter((query) => query.isError).length;
  const isLoading = listsSupported && listQueries.some((query) => query.isPending);
  const isError = !listsSupported || listErrors === listQueries.length;
  const truncated = closedRecoveryTruncated([declinedList?.data, expiredList?.data, voidedList?.data]);

  // Vy reuses the existing metered invite draft (no new AI feature or meter key). Only the title, the contact name,
  // the tone and the language are sent; the signer's decline reason stays out of the prompt.
  const aiAvailability = useAiAvailability('sign', { enabled: canAskVy && expanded });
  const draftOrpc = (
    orpc as { sign?: { ai?: { draft_invite?: typeof orpc.sign.ai.draft_invite } } } | undefined
  )?.sign?.ai?.draft_invite;
  const [vyResults, setVyResults] = useState<Readonly<Record<string, ClosedRecoveryVyResult>>>({});
  const [vyKey, setVyKey] = useState<string | null>(null);
  const vyMutation = useMutation(
    draftOrpc
      ? { ...draftOrpc.mutationOptions(), onError: (err) => toast(errorMessage(err), 'error') }
      : {
          mutationFn: async (_input: SignInviteDraftInput): Promise<SignInviteDraftResult> => {
            throw new Error('sign.ai.draft_invite unavailable');
          },
        },
  );
  const pendingKey = vyMutation.isPending ? vyKey : null;
  const keyPrefix = `${orgKey}:`;
  const vyResultsForOrg = useMemo(() => {
    const map: Record<string, ClosedRecoveryVyResult> = {};
    for (const [key, value] of Object.entries(vyResults)) {
      if (key.startsWith(keyPrefix)) map[key.slice(keyPrefix.length)] = value;
    }
    return map;
  }, [vyResults, keyPrefix]);
  const vy: ClosedRecoveryVy | undefined =
    canAskVy && draftOrpc
      ? {
          aiStatus: aiAvailability.status,
          pendingId: pendingKey !== null && pendingKey.startsWith(keyPrefix) ? pendingKey.slice(keyPrefix.length) : null,
          results: vyResultsForOrg,
          onRequest: (row) => {
            if (vyMutation.isPending) return;
            const docTitle = closedRecoveryVyDocTitle(row, locale);
            const resultKey = `${keyPrefix}${row.envelopeId}`;
            setVyKey(resultKey);
            vyMutation.mutate(
              {
                docTitle,
                ...(row.contactName ? { recipientName: row.contactName.slice(0, 200) } : {}),
                hasPasscode: false,
                tone: closedRecoveryTone(row.reason),
                language: locale,
                isReminder: false,
              },
              {
                onSuccess: (res) =>
                  setVyResults((prev) => ({ ...prev, [resultKey]: { ai: res.ai, message: res.message } })),
              },
            );
          },
        }
      : undefined;

  const handleDuplicate =
    canWriteSign && onDuplicate
      ? (envelopeId: string) => {
          const item = summaries.get(envelopeId);
          if (item) onDuplicate(item);
        }
      : undefined;

  return (
    <section
      className="mb-3 min-w-0 space-y-3 rounded-lg border border-border bg-muted/10 p-3"
      aria-labelledby={`${bodyId}-title`}
      data-testid="sign-closed-recovery-panel"
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <h2 id={`${bodyId}-title`} className="text-sm font-semibold text-foreground">
            {t('title')}
          </h2>
          <p className="text-xs text-muted-foreground">{t('description')}</p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="min-h-11 shrink-0 text-xs"
          aria-expanded={expanded}
          aria-controls={expanded ? bodyId : undefined}
          data-testid="sign-closed-recovery-toggle"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? t('toggleHide') : t('toggleShow')}
        </Button>
      </div>
      {expanded ? (
        <div id={bodyId}>
          <SignClosedRecoveryView
            queue={queue}
            onWindowChange={(days) => {
              setWindowDays(days);
              setShown(DEFAULT_SHOWN);
              setNowMs(Date.now());
            }}
            isLoading={isLoading}
            isError={isError}
            partialError={!isError && listErrors > 0}
            truncated={truncated}
            shown={shown}
            onShowMore={(reason) =>
              setShown((prev) => ({ ...prev, [reason]: prev[reason] + CLOSED_RECOVERY_PAGE_SIZE }))
            }
            detailStates={detailStates}
            onDuplicate={handleDuplicate}
            pendingDuplicateId={pendingDuplicateId}
            vy={vy}
          />
        </div>
      ) : null}
    </section>
  );
}
