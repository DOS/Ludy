// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 79 (#8501): signing links about to expire, on the Action needed tab. Lists sent or in progress contracts
// whose signers still have to sign and whose link expires within 72 hours (or 7 days), soonest first, with the pending
// signers and the time left. Per contract the person extends the deadline (+3 or +7 days, the existing extend command)
// or reminds now (the existing remind command), each after a confirmation; a batch runs only over an explicit
// selection and each contract runs its own command, with a result per contract. Vy drafts a nudge per signer through
// the existing metered invite draft; with AI off the deterministic template works. Copy only: a person sends it on
// Zalo. HR contracts and meeting minutes keep their own blocks: no Zalo text and no Vy draft for them.
// Reads stay bounded: one signer progress page, plus one envelope detail read per shown contract.
import { useMutation, useQuery, useQueries, useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { SignInviteDraftInput, SignInviteDraftResult } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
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
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { AiActionButton } from '../ai-action-button.tsx';
import { Empty, ErrorText, TableSkeleton } from '../ui.tsx';
import { useAiAvailability, type AiAvailabilityStatus } from '../../lib/ai-availability.ts';
import { errorMessage, orpc } from '../../lib/api.ts';
import { signApi } from '../../lib/sign-api.ts';
import {
  EXPIRING_LINKS_EXTEND_DAYS,
  EXPIRING_LINKS_PAGE_SIZE,
  EXPIRING_LINKS_SOURCE_LIMIT,
  EXPIRING_LINKS_WINDOWS,
  buildExpiringLinksQueue,
  buildExpiringNudge,
  composeVyExpiringNudge,
  expiringLinkErrorKey,
  expiringLinksTruncated,
  expiringConfirmTitles,
  expiringTimeLeft,
  extendedExpiryIso,
  expiringExpectedVersion,
  formatVnDeadline,
  isConfidentialAiDraftRefusal,
  isConfidentialExpiringSource,
  runPerEnvelope,
  selectedExpiringIds,
  toggleAllExpiringSelection,
  toggleExpiringSelection,
  type ExpiringAction,
  type ExpiringEnvelopeRow,
  type ExpiringLinksExtendDays,
  type ExpiringLinksLocale,
  type ExpiringLinksQueue,
  type ExpiringLinksWindowHours,
  type ExpiringSigner,
} from '../../lib/sign-expiring-links.ts';
import { toast } from '../../lib/toast.ts';

const MS_PER_DAY = 86_400_000;

// While a run is busy the row and batch buttons stay focusable (aria-disabled plus an early return, never the
// native disabled attribute), so the keyboard focus the closing confirmation returns to them is not dropped.
const ARIA_DISABLED_CLASS = 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50';

/** A Vy answer for one signer: the invite draft text and how it was made. */
export interface ExpiringLinksVyResult {
  ai: SignInviteDraftResult['ai'];
  message: string;
}

export interface ExpiringLinksVy {
  aiStatus: AiAvailabilityStatus;
  /** `${envelopeId}:${signerId}` of the draft in flight. */
  pendingKey: string | null;
  results: Readonly<Record<string, ExpiringLinksVyResult | undefined>>;
  onRequest: (row: ExpiringEnvelopeRow, signer: ExpiringSigner) => void;
}

/** Per shown contract: the detail read state and whether its source keeps its own block. */
export interface ExpiringRowDetail {
  state: 'loading' | 'ready' | 'error';
  confidential: boolean;
  /** Meeting minutes: only the creator, an owner or an admin may remind. */
  meetingMinutes?: boolean | undefined;
}

/** The outcome of one command on one contract, already turned into a message. */
export interface ExpiringRowResult {
  action: ExpiringAction;
  ok: boolean;
  message: string;
}

/** The last run (single or batch), kept after the contracts leave the list so the person sees every outcome. */
export interface ExpiringRunSummary {
  action: ExpiringAction;
  days?: number | undefined;
  entries: { envelopeId: string; title: string; ok: boolean; message: string }[];
}

export interface SignExpiringLinksViewProps {
  queue: ExpiringLinksQueue;
  onWindowChange: (hours: ExpiringLinksWindowHours) => void;
  isLoading?: boolean | undefined;
  isError?: boolean | undefined;
  /** The signer page or the 500-envelope active scan was cut off, so some expiring contracts may be missing. */
  truncated?: boolean | undefined;
  /** Contracts shown (defaults to one page). */
  shownCount?: number | undefined;
  onShowMore?: (() => void) | undefined;
  details?: Readonly<Record<string, ExpiringRowDetail | undefined>> | undefined;
  /** Whether the person may extend this contract (creator, owner or admin). */
  canExtendRow?: ((row: ExpiringEnvelopeRow) => boolean) | undefined;
  /** Whether the person may remind on this contract. */
  canRemindRow?: ((row: ExpiringEnvelopeRow) => boolean) | undefined;
  /** Left out (viewers), the rows show no extend button. */
  onExtend?: ((envelopeIds: string[], days: ExpiringLinksExtendDays) => void) | undefined;
  /** Left out (viewers), the rows show no remind button. */
  onRemind?: ((envelopeIds: string[]) => void) | undefined;
  pendingIds?: ReadonlySet<string> | undefined;
  results?: Readonly<Record<string, ExpiringRowResult | undefined>> | undefined;
  lastRun?: ExpiringRunSummary | null | undefined;
  selection?: ReadonlySet<string> | undefined;
  onToggleSelect?: ((envelopeId: string) => void) | undefined;
  onToggleAll?: ((shownIds: string[]) => void) | undefined;
  /** Left out (viewers, or the API missing), the composer shows no AI control. */
  vy?: ExpiringLinksVy | undefined;
  /** The time the confirmation previews the new deadline from (defaults to now). */
  nowMs?: number | undefined;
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

function SignerComposer({
  row,
  signer,
  locale,
  vy,
}: {
  row: ExpiringEnvelopeRow;
  signer: ExpiringSigner;
  locale: ExpiringLinksLocale;
  vy: ExpiringLinksVy | undefined;
}) {
  const t = useTranslations('sign.expiringLinks');
  const fieldId = useId();
  const [draft, setDraft] = useState<{ source: ExpiringLinksVyResult | null; text: string } | null>(null);
  const key = `${row.envelopeId}:${signer.signerId}`;
  const vyResult = vy?.results[key];
  // The person's edit is kept while the source stays the same (the template, or one Vy answer); the time left
  // ticking every minute does not throw it away. A new Vy answer replaces the text until the person edits it again.
  const source = vyResult ?? null;
  const base =
    vyResult && vyResult.ai === 'used'
      ? composeVyExpiringNudge(vyResult.message, row, signer, locale)
      : buildExpiringNudge(row, signer, locale);
  const text = draft !== null && draft.source === source ? draft.text : base;
  const vyNote = !vyResult
    ? null
    : vyResult.ai === 'used'
      ? t('vyDraftNote')
      : vyResult.ai === 'off'
        ? t('vyOffNote')
        : vyResult.ai === 'budget'
          ? t('vyBudgetNote')
          : t('vyFallbackNote');
  const signerName = signer.name || t('signerUnknown');

  return (
    <div className="space-y-2 rounded-md bg-muted/20 p-2" data-testid={`sign-expiring-composer-${key}`}>
      <Label htmlFor={fieldId} className="text-xs font-medium">
        {t('messageLabel', { name: signerName })}
      </Label>
      <Textarea
        id={fieldId}
        rows={5}
        value={text}
        data-testid={`sign-expiring-text-${key}`}
        onChange={(event) => setDraft({ source, text: event.target.value })}
      />
      <div aria-live="polite">
        <p className="text-xs text-muted-foreground" data-testid={`sign-expiring-vy-note-${key}`}>
          {vyNote ?? t('templateNote')}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          className="min-h-11 text-xs"
          aria-label={t('copyLabel', { name: signerName })}
          data-testid={`sign-expiring-copy-${key}`}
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
            loading={vy.pendingKey === key}
            disabled={vy.pendingKey !== null}
            data-testid={`sign-expiring-vy-${key}`}
            onClick={() => vy.onRequest(row, signer)}
          >
            {t('vyButton')}
          </AiActionButton>
        ) : null}
      </div>
      {vy?.aiStatus === 'off' ? <p className="text-xs text-muted-foreground">{t('vyAiOffHint')}</p> : null}
    </div>
  );
}

function ExpiringRowItem({
  row,
  locale,
  detail,
  canExtend,
  canRemind,
  onExtend,
  onRemind,
  pending,
  busy,
  result,
  selectable,
  selected,
  onToggleSelect,
  vy,
}: {
  row: ExpiringEnvelopeRow;
  locale: ExpiringLinksLocale;
  detail: ExpiringRowDetail | undefined;
  canExtend: boolean;
  canRemind: boolean;
  onExtend: ((days: ExpiringLinksExtendDays) => void) | undefined;
  onRemind: (() => void) | undefined;
  pending: boolean;
  busy: boolean;
  result: ExpiringRowResult | undefined;
  selectable: boolean;
  selected: boolean;
  onToggleSelect: (() => void) | undefined;
  vy: ExpiringLinksVy | undefined;
}) {
  const t = useTranslations('sign.expiringLinks');
  const checkboxId = useId();
  const [open, setOpen] = useState(false);
  const titleText = row.title || t('untitled');
  const left = expiringTimeLeft(row.msLeft);
  const leftLabel =
    left.unit === 'lessThanHour'
      ? t('timeLeftLessThanHour')
      : left.unit === 'hours'
        ? t('timeLeftHours', { hours: left.value })
        : t('timeLeftDays', { days: left.value });
  const signerStatusLabel = (status: string): string =>
    status === 'waiting' ? t('signerWaiting') : status === 'viewed' ? t('signerViewed') : t('signerPending');
  const composerAllowed = detail?.state === 'ready' && !detail.confidential;

  return (
    <li className="min-w-0 space-y-2 rounded-md border border-border p-3" data-testid={`sign-expiring-row-${row.envelopeId}`}>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 items-start gap-2">
          {selectable && onToggleSelect ? (
            <label htmlFor={checkboxId} className="flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center">
              <Checkbox
                id={checkboxId}
                checked={selected}
                aria-label={t('selectLabel', { title: titleText })}
                data-testid={`sign-expiring-select-${row.envelopeId}`}
                onCheckedChange={() => onToggleSelect()}
              />
            </label>
          ) : null}
          <div className="min-w-0 space-y-1 text-xs">
            <p className="break-words text-sm font-medium text-foreground">{titleText}</p>
            <p className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
              <Badge
                variant={row.msLeft < MS_PER_DAY ? 'destructive' : 'warning'}
                data-testid={`sign-expiring-left-${row.envelopeId}`}
              >
                {leftLabel}
              </Badge>
              <span data-testid={`sign-expiring-deadline-${row.envelopeId}`}>
                {t('expiresAtLabel', { deadline: formatVnDeadline(row.expiresAt) })}
              </span>
            </p>
            <div>
              <p className="text-muted-foreground">{t('pendingSignersLabel')}</p>
              <ul className="space-y-0.5" data-testid={`sign-expiring-signers-${row.envelopeId}`}>
                {row.signers.map((signer) => (
                  <li key={signer.signerId} className="break-words text-foreground">
                    {signer.name || t('signerUnknown')}
                    <span className="text-muted-foreground">
                      {' '}
                      ({signerStatusLabel(signer.status)}
                      {signer.hasEmail ? '' : `, ${t('signerNoEmail')}`})
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {onExtend && canExtend
            ? EXPIRING_LINKS_EXTEND_DAYS.map((days) => (
                <Button
                  key={days}
                  type="button"
                  size="sm"
                  variant="outline"
                  className={`min-h-11 text-xs ${ARIA_DISABLED_CLASS}`}
                  aria-label={t('extendLabel', { title: titleText, days })}
                  data-testid={`sign-expiring-extend-${days}-${row.envelopeId}`}
                  aria-disabled={busy || undefined}
                  aria-busy={pending || undefined}
                  onClick={() => {
                    if (busy) return;
                    onExtend(days);
                  }}
                >
                  {t('extendButton', { days })}
                </Button>
              ))
            : null}
          {onRemind && canRemind ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={`min-h-11 text-xs ${ARIA_DISABLED_CLASS}`}
              aria-label={t('remindLabel', { title: titleText })}
              data-testid={`sign-expiring-remind-${row.envelopeId}`}
              aria-disabled={busy || undefined}
              aria-busy={pending || undefined}
              onClick={() => {
                if (busy) return;
                onRemind();
              }}
            >
              {pending ? t('pending') : t('remindButton')}
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant={open ? 'secondary' : 'outline'}
            className="min-h-11 text-xs"
            aria-expanded={open}
            aria-label={t('composeLabel', { title: titleText })}
            data-testid={`sign-expiring-compose-${row.envelopeId}`}
            onClick={() => setOpen((value) => !value)}
          >
            {open ? t('composeHide') : t('composeButton')}
          </Button>
        </div>
      </div>
      {onExtend && !canExtend ? (
        <p className="text-xs text-muted-foreground" data-testid={`sign-expiring-extend-note-${row.envelopeId}`}>
          {t('extendNotAllowed')}
        </p>
      ) : null}
      {/* Announced once by the run summary (role=status), so this row result has no live region of its own. */}
      <div data-testid={`sign-expiring-result-${row.envelopeId}`}>
        {result ? (
          <p className={result.ok ? 'text-xs text-success' : 'text-xs text-destructive'}>{result.message}</p>
        ) : null}
      </div>
      {open ? (
        <div className="space-y-2" data-testid={`sign-expiring-compose-body-${row.envelopeId}`}>
          {!detail || detail.state === 'loading' ? (
            <p className="text-xs text-muted-foreground">{t('detailLoading')}</p>
          ) : detail.state === 'error' ? (
            <p className="text-xs text-destructive">{t('detailError')}</p>
          ) : !composerAllowed ? (
            <p className="text-xs text-muted-foreground" data-testid={`sign-expiring-confidential-${row.envelopeId}`}>
              {t('confidentialNote')}
            </p>
          ) : (
            <>
              {row.signers.map((signer) =>
                // A waiting signer has no invitation yet (not their turn), so there is nothing to nudge about.
                signer.status === 'waiting' ? (
                  <p
                    key={signer.signerId}
                    className="text-xs text-muted-foreground"
                    data-testid={`sign-expiring-waiting-${row.envelopeId}:${signer.signerId}`}
                  >
                    {t('composerWaitingNote', { name: signer.name || t('signerUnknown') })}
                  </p>
                ) : (
                  <SignerComposer key={signer.signerId} row={row} signer={signer} locale={locale} vy={vy} />
                ),
              )}
              <p className="text-xs text-muted-foreground">{t('copyOnlyHint')}</p>
            </>
          )}
        </div>
      ) : null}
    </li>
  );
}

type ConfirmState = { action: 'extend'; ids: string[]; days: ExpiringLinksExtendDays } | { action: 'remind'; ids: string[] };

/** The queue content without data loading, so it renders in tests. */
export function SignExpiringLinksView({
  queue,
  onWindowChange,
  isLoading = false,
  isError = false,
  truncated = false,
  shownCount = EXPIRING_LINKS_PAGE_SIZE,
  onShowMore,
  details = {},
  canExtendRow = () => true,
  canRemindRow = () => true,
  onExtend,
  onRemind,
  pendingIds = new Set<string>(),
  results = {},
  lastRun = null,
  selection = new Set<string>(),
  onToggleSelect,
  onToggleAll,
  vy,
  nowMs,
}: SignExpiringLinksViewProps) {
  const t = useTranslations('sign.expiringLinks');
  const common = useTranslations('common');
  const locale: ExpiringLinksLocale = useLocale() === 'en' ? 'en' : 'vi';
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const visible = queue.rows.slice(0, Math.max(1, shownCount));
  const shownIds = visible.map((row) => row.envelopeId);
  const rowById = new Map(queue.rows.map((row) => [row.envelopeId, row]));
  const busy = pendingIds.size > 0;
  const selectable = Boolean(onExtend || onRemind) && Boolean(onToggleSelect);
  const selectedIds = selectedExpiringIds(selection, visible);
  const extendIds = selectedIds.filter((id) => {
    const row = rowById.get(id);
    return row ? canExtendRow(row) : false;
  });
  const remindIds = selectedIds.filter((id) => {
    const row = rowById.get(id);
    return row ? canRemindRow(row) : false;
  });
  // "Select all" covers only the rows that show a checkbox (the person may extend or remind them).
  const selectableIds = shownIds.filter((id) => {
    const row = rowById.get(id);
    return row ? canExtendRow(row) || canRemindRow(row) : false;
  });
  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => selection.has(id));
  const windowLabel = (hours: ExpiringLinksWindowHours): string => (hours === 72 ? t('window72') : t('window168'));
  const previewNow = nowMs ?? Date.now();
  const rootRef = useRef<HTMLDivElement>(null);
  const summaryRef = useRef<HTMLDivElement>(null);
  const focusAfterRunRef = useRef(false);

  // After a run the button that started it may be gone (an extended contract leaves the 72 hour list once the list is
  // read again) or have nothing left to act on (a batch whose contracts all succeeded). Keyboard focus then falls to
  // the page body, so it moves to the run summary instead. Runs after every render: the row can leave a render later.
  useEffect(() => {
    if (busy) {
      focusAfterRunRef.current = true;
      return;
    }
    if (!focusAfterRunRef.current || !lastRun || typeof document === 'undefined') return;
    const active = document.activeElement;
    const lost =
      !active || active === document.body || !active.isConnected || active.getAttribute('aria-disabled') === 'true';
    if (lost) {
      focusAfterRunRef.current = false;
      summaryRef.current?.focus();
      return;
    }
    // Focus still on a live control in this view: keep watching, its row may leave after the refresh.
    if (rootRef.current?.contains(active)) return;
    focusAfterRunRef.current = false;
  });

  const confirmDescription = (state: ConfirmState): string => {
    if (state.ids.length === 1) {
      const row = rowById.get(state.ids[0] ?? '');
      const title = row?.title || t('untitled');
      if (state.action === 'extend') {
        const deadline = row ? formatVnDeadline(extendedExpiryIso(row.expiresAt, state.days, previewNow)) : '';
        return t('confirmExtendOne', { title, days: state.days, deadline });
      }
      return t('confirmRemindOne', { title });
    }
    return state.action === 'extend'
      ? t('confirmExtendMany', { count: state.ids.length, days: state.days })
      : t('confirmRemindMany', { count: state.ids.length });
  };

  return (
    <div ref={rootRef} className="min-w-0 space-y-3" data-testid="sign-expiring-view">
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('windowLabel')}>
        {EXPIRING_LINKS_WINDOWS.map((hours) => (
          <Button
            key={hours}
            type="button"
            size="sm"
            variant={queue.windowHours === hours ? 'secondary' : 'outline'}
            className="min-h-11 text-xs"
            aria-pressed={queue.windowHours === hours}
            data-testid={`sign-expiring-window-${hours}`}
            onClick={() => onWindowChange(hours)}
          >
            {windowLabel(hours)}
          </Button>
        ))}
      </div>

      <div
        ref={summaryRef}
        tabIndex={-1}
        role="status"
        aria-live="polite"
        className="rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="sign-expiring-run-summary"
      >
        {lastRun && lastRun.entries.length > 0 ? (
          <div className="space-y-1 rounded-md border border-border bg-card p-2 text-xs">
            <p className="font-medium text-foreground">
              {lastRun.action === 'extend'
                ? t('runSummaryExtend', {
                    ok: String(lastRun.entries.filter((entry) => entry.ok).length),
                    total: String(lastRun.entries.length),
                    days: lastRun.days ?? 0,
                  })
                : t('runSummaryRemind', {
                    ok: String(lastRun.entries.filter((entry) => entry.ok).length),
                    total: String(lastRun.entries.length),
                  })}
            </p>
            <ul className="space-y-0.5" aria-label={t('runSummaryListLabel')}>
              {lastRun.entries.map((entry) => (
                <li key={entry.envelopeId} className={entry.ok ? 'break-words text-success' : 'break-words text-destructive'}>
                  {`${entry.title || t('untitled')}: ${entry.message}`}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>

      {isLoading ? (
        <div data-testid="sign-expiring-loading">
          <TableSkeleton columns={3} rows={3} />
        </div>
      ) : isError ? (
        <ErrorText>
          <span data-testid="sign-expiring-error">{t('loadError')}</span>
        </ErrorText>
      ) : (
        <>
          {truncated ? (
            <Alert data-testid="sign-expiring-truncated">
              <AlertDescription className="text-xs">{t('truncatedNote')}</AlertDescription>
            </Alert>
          ) : null}
          {queue.rows.length === 0 ? (
            <div data-testid="sign-expiring-empty">
              <Empty compact title={t('emptyTitle', { window: windowLabel(queue.windowHours) })} hint={t('emptyHint')} />
            </div>
          ) : (
            <>
              <p className="text-xs text-muted-foreground" data-testid="sign-expiring-summary">
                {t('summaryLine', { count: queue.rows.length, window: windowLabel(queue.windowHours) })}
              </p>
              {selectable ? (
                <div
                  className="flex flex-wrap items-center gap-2 rounded-md border border-border p-2"
                  role="group"
                  aria-label={t('batchLabel')}
                  data-testid="sign-expiring-batch"
                >
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="min-h-11 text-xs"
                    data-testid="sign-expiring-select-all"
                    onClick={() => onToggleAll?.(selectableIds)}
                  >
                    {allSelected ? t('clearAll') : t('selectAll')}
                  </Button>
                  <span className="text-xs text-muted-foreground" data-testid="sign-expiring-selected-count">
                    {t('selectedCount', { count: selectedIds.length })}
                  </span>
                  {onExtend
                    ? EXPIRING_LINKS_EXTEND_DAYS.map((days) => (
                        <Button
                          key={days}
                          type="button"
                          size="sm"
                          variant="outline"
                          className={`min-h-11 text-xs ${ARIA_DISABLED_CLASS}`}
                          data-testid={`sign-expiring-batch-extend-${days}`}
                          aria-disabled={busy || extendIds.length === 0 || undefined}
                          onClick={() => {
                            if (busy || extendIds.length === 0) return;
                            setConfirm({ action: 'extend', ids: extendIds, days });
                          }}
                        >
                          {t('batchExtend', { days, count: extendIds.length })}
                        </Button>
                      ))
                    : null}
                  {onRemind ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={`min-h-11 text-xs ${ARIA_DISABLED_CLASS}`}
                      data-testid="sign-expiring-batch-remind"
                      aria-disabled={busy || remindIds.length === 0 || undefined}
                      onClick={() => {
                        if (busy || remindIds.length === 0) return;
                        setConfirm({ action: 'remind', ids: remindIds });
                      }}
                    >
                      {t('batchRemind', { count: remindIds.length })}
                    </Button>
                  ) : null}
                  <p className="w-full text-xs text-muted-foreground">{t('batchHint')}</p>
                </div>
              ) : null}
              <ul className="space-y-2">
                {visible.map((row) => {
                  const canExtend = canExtendRow(row);
                  const canRemind = canRemindRow(row);
                  return (
                    <ExpiringRowItem
                      key={row.envelopeId}
                      row={row}
                      locale={locale}
                      detail={details[row.envelopeId]}
                      canExtend={canExtend}
                      canRemind={canRemind}
                      onExtend={onExtend ? (days) => setConfirm({ action: 'extend', ids: [row.envelopeId], days }) : undefined}
                      onRemind={onRemind ? () => setConfirm({ action: 'remind', ids: [row.envelopeId] }) : undefined}
                      pending={pendingIds.has(row.envelopeId)}
                      busy={busy}
                      result={results[row.envelopeId]}
                      selectable={selectable && (canExtend || canRemind)}
                      selected={selection.has(row.envelopeId)}
                      onToggleSelect={onToggleSelect ? () => onToggleSelect(row.envelopeId) : undefined}
                      vy={vy}
                    />
                  );
                })}
              </ul>
              {queue.rows.length > visible.length && onShowMore ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="min-h-11 text-xs"
                  data-testid="sign-expiring-more"
                  onClick={() => onShowMore()}
                >
                  {t('showMore', { count: queue.rows.length - visible.length })}
                </Button>
              ) : null}
            </>
          )}
        </>
      )}

      <Dialog
        open={confirm !== null}
        onOpenChange={(open) => {
          if (!open) setConfirm(null);
        }}
      >
        <DialogContent className="sm:max-w-md" closeLabel={common('close')} data-testid="sign-expiring-confirm">
          {confirm ? (
            <>
              <DialogHeader>
                <DialogTitle className="[overflow-wrap:anywhere]">
                  {confirm.action === 'extend' ? t('confirmExtendTitle') : t('confirmRemindTitle')}
                </DialogTitle>
                <DialogDescription className="[overflow-wrap:anywhere]">{confirmDescription(confirm)}</DialogDescription>
              </DialogHeader>
              {confirm.ids.length > 1
                ? (() => {
                    // The explicit set, so the person checks which contracts the batch runs on before confirming.
                    const list = expiringConfirmTitles(confirm.ids, (id) => rowById.get(id)?.title, t('untitled'));
                    return (
                      <div className="space-y-1" data-testid="sign-expiring-confirm-list">
                        <ul
                          className="list-disc space-y-0.5 pl-5 text-xs text-foreground [overflow-wrap:anywhere]"
                          aria-label={t('confirmListLabel')}
                        >
                          {list.items.map((item) => (
                            <li key={item.envelopeId} data-testid={`sign-expiring-confirm-item-${item.envelopeId}`}>
                              {item.title}
                            </li>
                          ))}
                        </ul>
                        {list.more > 0 ? (
                          <p className="text-xs text-muted-foreground" data-testid="sign-expiring-confirm-more">
                            {t('confirmMoreTitles', { count: list.more })}
                          </p>
                        ) : null}
                      </div>
                    );
                  })()
                : null}
              {confirm.action === 'remind' ? <p className="text-xs text-muted-foreground">{t('remindHint')}</p> : null}
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  data-testid="sign-expiring-confirm-cancel"
                  onClick={() => setConfirm(null)}
                >
                  {t('cancelButton')}
                </Button>
                <Button
                  type="button"
                  className="min-h-11"
                  data-testid="sign-expiring-confirm-ok"
                  disabled={busy}
                  onClick={() => {
                    const state = confirm;
                    setConfirm(null);
                    if (state.action === 'extend') onExtend?.(state.ids, state.days);
                    else onRemind?.(state.ids);
                  }}
                >
                  {t('confirmButton')}
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}

export interface SignExpiringLinksPanelProps {
  slug?: string | undefined;
  canWriteSign?: boolean | undefined;
  /** Vy spends AI budget, so it follows `canAskVy = canWriteSign`: viewers get no Vy control. */
  canAskVy?: boolean | undefined;
  /** The route's rule for extending a contract (creator, owner or admin). */
  canManageEnvelope?: ((createdBy: string | null) => boolean) | undefined;
}

export function SignExpiringLinksPanel({
  slug,
  canWriteSign = false,
  canAskVy = false,
  canManageEnvelope,
}: SignExpiringLinksPanelProps) {
  const t = useTranslations('sign.expiringLinks');
  const locale: ExpiringLinksLocale = useLocale() === 'en' ? 'en' : 'vi';
  const queryClient = useQueryClient();
  const orgKey = slug ?? '';
  const bodyId = useId();
  const [expanded, setExpanded] = useState(true);
  const [windowHours, setWindowHours] = useState<ExpiringLinksWindowHours>(72);
  const [shownCount, setShownCount] = useState(EXPIRING_LINKS_PAGE_SIZE);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [selection, setSelection] = useState<ReadonlySet<string>>(new Set());
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(new Set());
  const [results, setResults] = useState<Readonly<Record<string, ExpiringRowResult>>>({});
  const [lastRun, setLastRun] = useState<ExpiringRunSummary | null>(null);

  const supported = typeof signApi.getSignerProgress === 'function';
  // Under the ['sign', 'envelopes'] prefix, so the screen's refresh after a send, void or remind refreshes this too.
  const progressQuery = useQuery({
    queryKey: ['sign', 'envelopes', 'expiring-links', orgKey, windowHours],
    queryFn: () =>
      signApi.getSignerProgress({
        bucket: 'expiring_soon',
        expiringWithinHours: windowHours,
        limit: EXPIRING_LINKS_SOURCE_LIMIT,
      }),
    enabled: expanded && supported,
    retry: false,
    staleTime: 60_000,
  });
  // The clock ticks every minute while the panel is open, so links that ran out leave the list and the time left
  // (also inside the copied Zalo text) stays right; a fresh list read moves it forward too.
  useEffect(() => {
    if (!expanded) return undefined;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [expanded]);
  const clockMs = Math.max(nowMs, progressQuery.dataUpdatedAt);
  const items = progressQuery.data?.items;
  const queue = useMemo(
    () => buildExpiringLinksQueue({ items, nowMs: clockMs, windowHours }),
    [items, clockMs, windowHours],
  );
  const visibleRows = queue.rows.slice(0, shownCount);

  const detailSupported = typeof signApi.getEnvelope === 'function';
  // Bounded reads: one envelope detail per shown contract (its source kind and version), never per list row.
  const detailQueries = useQueries({
    queries: visibleRows.map((row) => ({
      // Under ['sign', 'envelopes'] too, so any eSign change (send, void, remind, extend) refreshes the version.
      queryKey: ['sign', 'envelopes', 'expiring-links', orgKey, 'detail', row.envelopeId],
      queryFn: () => signApi.getEnvelope(row.envelopeId),
      enabled: expanded && detailSupported,
      retry: false,
      staleTime: 60_000,
    })),
  });
  // The version each extend returned, so a second extend before the detail read refreshes sends the new version.
  const extendedVersionsRef = useRef<Record<string, number>>({});
  const details: Record<string, ExpiringRowDetail> = {};
  const versions: Record<string, number> = {};
  visibleRows.forEach((row, index) => {
    const query = detailQueries[index];
    const envelope = query?.data?.envelope.id === row.envelopeId ? query.data.envelope : undefined;
    if (envelope) {
      details[row.envelopeId] = {
        state: 'ready',
        confidential: isConfidentialExpiringSource(envelope.sourceKind),
        meetingMinutes: envelope.sourceKind === 'meeting_minutes',
      };
      versions[row.envelopeId] = envelope.version;
    } else {
      details[row.envelopeId] = {
        state: query?.status === 'error' || !detailSupported ? 'error' : 'loading',
        confidential: false,
      };
    }
  });

  const canManage = (row: ExpiringEnvelopeRow): boolean =>
    canManageEnvelope ? canManageEnvelope(row.createdBy) : false;
  const canExtendRow = (row: ExpiringEnvelopeRow): boolean => canWriteSign && canManage(row);
  // Meeting minutes keep their block: only the creator, an owner or an admin may remind (the server checks too).
  // Until the detail is read the source kind is unknown, so only someone allowed on meeting minutes may remind.
  const canRemindRow = (row: ExpiringEnvelopeRow): boolean => {
    if (!canWriteSign) return false;
    const detail = details[row.envelopeId];
    if (!detail || detail.state !== 'ready') return canManage(row);
    return detail.meetingMinutes !== true || canManage(row);
  };

  const describeError = (err: unknown): string => {
    const key = expiringLinkErrorKey(err);
    switch (key) {
      case 'versionConflict':
        return t('errorVersionConflict');
      case 'notActive':
        return t('errorNotActive');
      case 'expired':
        return t('errorExpired');
      case 'invalidExpiry':
        return t('errorInvalidExpiry');
      case 'forbidden':
        return t('errorForbidden');
      case 'rateLimited':
        return t('errorRateLimited');
      case 'noPendingSigners':
        return t('errorNoPendingSigners');
      case 'notFound':
        return t('errorNotFound');
      default:
        return errorMessage(err);
    }
  };

  const run = async (action: ExpiringAction, ids: string[], days?: ExpiringLinksExtendDays): Promise<void> => {
    if (ids.length === 0 || pendingIds.size > 0) return;
    const titles = new Map(queue.rows.map((row) => [row.envelopeId, row.title]));
    const rowById = new Map(queue.rows.map((row) => [row.envelopeId, row]));
    setPendingIds(new Set(ids));
    setLastRun(null);
    const entries: ExpiringRunSummary['entries'] = [];
    const outcomes = await runPerEnvelope(
      ids,
      async (envelopeId) => {
        if (action === 'extend') {
          // Always send the version the person saw, so a change made meanwhile is refused (version conflict)
          // instead of overwritten. A version an earlier extend returned is newer than a detail read not yet
          // refreshed, so it is reused; only when neither is known is the detail read first.
          const version =
            expiringExpectedVersion(versions[envelopeId], extendedVersionsRef.current[envelopeId]) ??
            (await signApi.getEnvelope(envelopeId)).envelope.version;
          const result = await signApi.extendEnvelopeExpiry({
            envelopeId,
            addDays: days ?? 3,
            expectedVersion: version,
          });
          extendedVersionsRef.current = { ...extendedVersionsRef.current, [envelopeId]: result.version };
          return result;
        }
        return signApi.remindEnvelope(envelopeId);
      },
      (envelopeId, outcome) => {
        const message = outcome.ok
          ? action === 'extend'
            ? t('resultExtended', { days: days ?? 3 })
            : // A waiting signer (not their turn yet) gets no reminder email, so only invited signers count.
              (rowById.get(envelopeId)?.signers ?? []).some((signer) => signer.status !== 'waiting' && signer.hasEmail)
              ? t('resultReminded')
              : t('resultRemindedNoEmail')
          : t('resultFailed', { reason: describeError(outcome.error) });
        entries.push({ envelopeId, title: titles.get(envelopeId) ?? '', ok: outcome.ok, message });
        setResults((prev) => ({ ...prev, [envelopeId]: { action, ok: outcome.ok, message } }));
        setPendingIds((prev) => {
          const next = new Set(prev);
          next.delete(envelopeId);
          return next;
        });
      },
    );
    setPendingIds(new Set());
    setLastRun({ action, ...(days !== undefined ? { days } : {}), entries });
    // Succeeded contracts leave the selection; failed ones stay selected so the person can retry them.
    setSelection((prev) => {
      const next = new Set(prev);
      for (const [id, outcome] of Object.entries(outcomes)) if (outcome.ok) next.delete(id);
      return next;
    });
    setNowMs(Date.now());
    void queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
  };

  // Vy reuses the existing metered invite draft (no new AI feature or meter key). The server reads the contract
  // title itself, with its own access checks; the signer name goes in as recipientName (the server does not read
  // it). HR contracts and meeting minutes never get here.
  const aiAvailability = useAiAvailability('sign', { enabled: canAskVy && expanded });
  const draftOrpc = (
    orpc as { sign?: { ai?: { draft_invite?: typeof orpc.sign.ai.draft_invite } } } | undefined
  )?.sign?.ai?.draft_invite;
  const [vyResults, setVyResults] = useState<Readonly<Record<string, ExpiringLinksVyResult>>>({});
  const [vyKey, setVyKey] = useState<string | null>(null);
  const vyMutation = useMutation(
    draftOrpc
      ? {
          ...draftOrpc.mutationOptions(),
          // The server refuses Vy drafts on HR contracts and meeting minutes; say why in the panel's own words.
          onError: (err) =>
            toast(isConfidentialAiDraftRefusal(err) ? t('confidentialNote') : errorMessage(err), 'error'),
        }
      : {
          mutationFn: async (_input: SignInviteDraftInput): Promise<SignInviteDraftResult> => {
            throw new Error('sign.ai.draft_invite unavailable');
          },
        },
  );
  const keyPrefix = `${orgKey}:`;
  const pendingKey = vyMutation.isPending ? vyKey : null;
  const vyResultsForOrg = useMemo(() => {
    const map: Record<string, ExpiringLinksVyResult> = {};
    for (const [key, value] of Object.entries(vyResults)) {
      if (key.startsWith(keyPrefix)) map[key.slice(keyPrefix.length)] = value;
    }
    return map;
  }, [vyResults, keyPrefix]);
  const vy: ExpiringLinksVy | undefined =
    canAskVy && draftOrpc
      ? {
          aiStatus: aiAvailability.status,
          pendingKey: pendingKey !== null && pendingKey.startsWith(keyPrefix) ? pendingKey.slice(keyPrefix.length) : null,
          results: vyResultsForOrg,
          onRequest: (row, signer) => {
            if (vyMutation.isPending) return;
            const detail = details[row.envelopeId];
            if (!detail || detail.state !== 'ready' || detail.confidential) return;
            const resultKey = `${keyPrefix}${row.envelopeId}:${signer.signerId}`;
            setVyKey(resultKey);
            vyMutation.mutate(
              {
                envelopeId: row.envelopeId,
                signerId: signer.signerId,
                // The nudge is copied text with no signing link or PIN in it (the link sentences are stripped), so it
                // never mentions a passcode, whether or not the contract has one.
                hasPasscode: false,
                tone: 'friendly',
                language: locale,
                isReminder: true,
                ...(signer.name ? { recipientName: signer.name.slice(0, 200) } : {}),
              },
              {
                onSuccess: (res) =>
                  setVyResults((prev) => ({ ...prev, [resultKey]: { ai: res.ai, message: res.message } })),
              },
            );
          },
        }
      : undefined;

  return (
    <section
      className="mb-3 min-w-0 space-y-3 rounded-lg border border-border bg-muted/10 p-3"
      aria-labelledby={`${bodyId}-title`}
      data-testid="sign-expiring-panel"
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
          data-testid="sign-expiring-toggle"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? t('toggleHide') : t('toggleShow')}
        </Button>
      </div>
      {expanded ? (
        <div id={bodyId}>
          <SignExpiringLinksView
            queue={queue}
            onWindowChange={(hours) => {
              setWindowHours(hours);
              setShownCount(EXPIRING_LINKS_PAGE_SIZE);
              setSelection(new Set());
              setNowMs(Date.now());
            }}
            isLoading={supported && progressQuery.isPending}
            isError={!supported || progressQuery.isError}
            // True when either counts.expiring_soon > items.length (100-signer page cap) or scanTruncated (500 active envelopes).
            truncated={expiringLinksTruncated(progressQuery.data)}
            shownCount={shownCount}
            onShowMore={() => setShownCount((count) => count + EXPIRING_LINKS_PAGE_SIZE)}
            details={details}
            canExtendRow={canExtendRow}
            canRemindRow={canRemindRow}
            onExtend={canWriteSign ? (ids, days) => void run('extend', ids, days) : undefined}
            onRemind={canWriteSign ? (ids) => void run('remind', ids) : undefined}
            pendingIds={pendingIds}
            results={results}
            lastRun={lastRun}
            selection={selection}
            onToggleSelect={canWriteSign ? (id) => setSelection((prev) => toggleExpiringSelection(prev, id)) : undefined}
            onToggleAll={canWriteSign ? (ids) => setSelection((prev) => toggleAllExpiringSelection(prev, ids)) : undefined}
            vy={vy}
            nowMs={clockMs}
          />
        </div>
      ) : null}
    </section>
  );
}
