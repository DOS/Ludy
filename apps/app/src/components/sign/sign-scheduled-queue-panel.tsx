// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 82 (#8586): collapsible scheduled-send dispatch queue on the Action needed tab.
// Starts collapsed so opening Action needed makes zero extra requests; once expanded, reads one bounded
// draft page (limit 100, zero per-row detail queries), sorts scheduled drafts chronologically in Vietnam
// time (UTC+7), and lets writers reschedule (with Vy's deterministic next business-hours slot), cancel back
// to draft, or send immediately per contract or across an explicit batch (with confirmation listing up to 5
// titles + "+N"). Includes an optional copy-only Zalo heads-up composer powered by metered sign.ai.draft_invite
// (link/URL sentences stripped, deterministic fallback when AI is off, and disabled on confidential
// hr_contract and meeting_minutes envelopes).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  SIGN_SCHEDULE_MIN_LEAD_MINUTES,
  type SignInviteDraftInput,
  type SignInviteDraftResult,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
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
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { AiActionButton } from '../ai-action-button.tsx';
import { Empty, ErrorText, TableSkeleton } from '../ui.tsx';
import { useAiAvailability, type AiAvailabilityStatus } from '../../lib/ai-availability.ts';
import { errorMessage, orpc } from '../../lib/api.ts';
import {
  formatIctDateInput,
  formatIctDateTime,
  formatIctTimeInput,
} from '../../lib/sign-business-hours.ts';
import { signApi } from '../../lib/sign-api.ts';
import type { SendLaterSlotError } from '../../lib/sign-send-later.ts';
import {
  SCHEDULED_QUEUE_PAGE_SIZE,
  SCHEDULED_QUEUE_SOURCE_LIMIT,
  buildScheduledHeadsUp,
  buildScheduledQueue,
  composeVyScheduledHeadsUp,
  formatScheduledVnExpiry,
  isConfidentialScheduledAiRefusal,
  runPerScheduledEnvelope,
  scheduledConfirmTitles,
  scheduledExpectedVersion,
  scheduledQueueErrorKey,
  scheduledQueueTruncated,
  scheduledTimeUntil,
  selectedScheduledIds,
  suggestNextBusinessHoursSlot,
  toggleAllScheduledSelection,
  toggleScheduledSelection,
  validateScheduledRescheduleSlot,
  type ScheduledQueue,
  type ScheduledQueueAction,
  type ScheduledQueueLocale,
  type ScheduledQueueRow,
} from '../../lib/sign-scheduled-queue.ts';
import { toast } from '../../lib/toast.ts';

const MINUTE_MS = 60_000;

// Busy triggers use aria-disabled + click guard instead of native disabled so closing a confirmation
// dialog never drops keyboard focus to document.body.
const ARIA_DISABLED_CLASS = 'aria-disabled:cursor-not-allowed aria-disabled:opacity-50';

export interface ScheduledQueueVyResult {
  ai: SignInviteDraftResult['ai'];
  message: string;
}

export interface ScheduledQueueVy {
  aiStatus: AiAvailabilityStatus;
  /** Envelope id of the heads-up draft currently in flight. */
  pendingId: string | null;
  results: Readonly<Record<string, ScheduledQueueVyResult | undefined>>;
  onRequest: (row: ScheduledQueueRow) => void;
}

export interface ScheduledRowResult {
  action: ScheduledQueueAction;
  ok: boolean;
  message: string;
}

export interface ScheduledRunSummary {
  action: ScheduledQueueAction;
  rescheduledTime?: string | undefined;
  entries: { envelopeId: string; title: string; ok: boolean; message: string }[];
}

export interface ScheduledConfirmTarget {
  readonly envelopeId: string;
  readonly title: string;
  readonly recipientCount: number;
  readonly expiresAt: string | null;
  readonly expectedVersion?: number | undefined;
  readonly expectedScheduledSendAt?: string | undefined;
}

export interface SignScheduledQueueViewProps {
  queue: ScheduledQueue;
  slug?: string | undefined;
  isLoading?: boolean | undefined;
  isError?: boolean | undefined;
  truncated?: boolean | undefined;
  shownCount?: number | undefined;
  onShowMore?: (() => void) | undefined;
  /** Whether the writer may manage this envelope (creator, owner, or admin). */
  canManageRow?: ((row: ScheduledQueueRow) => boolean) | undefined;
  /** Left out for viewers: rows render read-only with zero action buttons. */
  onReschedule?:
    | ((targets: readonly ScheduledConfirmTarget[], sendAtIso: string, sendAtMs: number) => void)
    | undefined;
  onCancelSchedule?: ((targets: readonly ScheduledConfirmTarget[]) => void) | undefined;
  onSendNow?: ((targets: readonly ScheduledConfirmTarget[]) => void) | undefined;
  pendingIds?: ReadonlySet<string> | undefined;
  results?: Readonly<Record<string, ScheduledRowResult | undefined>> | undefined;
  lastRun?: ScheduledRunSummary | null | undefined;
  selection?: ReadonlySet<string> | undefined;
  onToggleSelect?: ((envelopeId: string) => void) | undefined;
  onToggleAll?: ((shownIds: string[]) => void) | undefined;
  vy?: ScheduledQueueVy | undefined;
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

function ScheduledHeadsUpComposer({
  row,
  locale,
  vy,
}: {
  row: ScheduledQueueRow;
  locale: ScheduledQueueLocale;
  vy: ScheduledQueueVy | undefined;
}) {
  const t = useTranslations('sign.scheduledQueue');
  const fieldId = useId();
  const [draft, setDraft] = useState<{ sourceKey: string; text: string } | null>(null);
  const vyResult = vy?.results[row.envelopeId];
  const sourceKey = `${row.scheduledSendAt}::${vyResult ? `${vyResult.ai}:${vyResult.message}` : 'template'}`;
  const base =
    vyResult && vyResult.ai === 'used'
      ? composeVyScheduledHeadsUp(vyResult.message, row, locale)
      : buildScheduledHeadsUp(row, locale);
  const text = draft !== null && draft.sourceKey === sourceKey ? draft.text : base;
  const vyNote = !vyResult
    ? null
    : vyResult.ai === 'used'
      ? t('vyDraftNote')
      : vyResult.ai === 'off'
        ? t('vyOffNote')
        : vyResult.ai === 'budget'
          ? t('vyBudgetNote')
          : t('vyFallbackNote');
  const recipientLabel =
    row.recipients.length > 0
      ? row.recipients
          .slice(0, 2)
          .map((r) => r.name)
          .join(', ')
      : t('signerFallback');
  const titleText = row.title || t('untitled');
  const copyEmpty = text.trim().length === 0;
  const vyBusy = vy ? vy.pendingId !== null : false;
  const vyPendingThis = vy ? vy.pendingId === row.envelopeId : false;
  const vyButtonLabel = t('vyButton');

  return (
    <div className="space-y-2 rounded-md bg-muted/20 p-2" data-testid={`sign-scheduled-composer-${row.envelopeId}`}>
      <Label htmlFor={fieldId} className="text-xs font-medium">
        {t('messageLabel', { name: recipientLabel })}
      </Label>
      <Textarea
        id={fieldId}
        rows={5}
        value={text}
        data-testid={`sign-scheduled-text-${row.envelopeId}`}
        onChange={(event) => setDraft({ sourceKey, text: event.target.value })}
      />
      {!vyNote ? (
        <p className="text-xs text-muted-foreground" data-testid={`sign-scheduled-template-note-${row.envelopeId}`}>
          {t('templateNote')}
        </p>
      ) : null}
      <div role="status" aria-live="polite" data-testid={`sign-scheduled-vy-live-${row.envelopeId}`}>
        {vyNote ? (
          <p className="text-xs text-muted-foreground" data-testid={`sign-scheduled-vy-note-${row.envelopeId}`}>
            {vyNote}
          </p>
        ) : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          className={`min-h-11 text-xs ${ARIA_DISABLED_CLASS}`}
          aria-label={t('copyLabel', { title: titleText })}
          aria-disabled={copyEmpty || undefined}
          data-testid={`sign-scheduled-copy-${row.envelopeId}`}
          onClick={() => {
            if (copyEmpty) return;
            void copyTextSafe(text, t('copySuccess'), t('copyError'));
          }}
        >
          {t('copyButton')}
        </Button>
        {vy ? (
          <AiActionButton
            type="button"
            size="sm"
            variant="secondary"
            aiModule="sign"
            className={`min-h-11 text-xs ${ARIA_DISABLED_CLASS}`}
            aria-disabled={vyBusy || undefined}
            aria-busy={vyPendingThis || undefined}
            data-testid={`sign-scheduled-vy-${row.envelopeId}`}
            onClick={() => {
              if (vyBusy) return;
              vy.onRequest(row);
            }}
          >
            {vyButtonLabel}
          </AiActionButton>
        ) : null}
      </div>
      {vy?.aiStatus === 'off' ? <p className="text-xs text-muted-foreground">{t('vyAiOffHint')}</p> : null}
      <p className="text-xs text-muted-foreground">{t('copyOnlyHint')}</p>
    </div>
  );
}

function ScheduledRowItem({
  row,
  slug,
  locale,
  writerView,
  canManage,
  onReschedule,
  onCancelSchedule,
  onSendNow,
  pending,
  busy,
  result,
  selectable,
  selected,
  onToggleSelect,
  vy,
  itemRef,
}: {
  row: ScheduledQueueRow;
  slug: string | undefined;
  locale: ScheduledQueueLocale;
  writerView: boolean;
  canManage: boolean;
  onReschedule: (() => void) | undefined;
  onCancelSchedule: (() => void) | undefined;
  onSendNow: (() => void) | undefined;
  pending: boolean;
  busy: boolean;
  result: ScheduledRowResult | undefined;
  selectable: boolean;
  selected: boolean;
  onToggleSelect: (() => void) | undefined;
  vy: ScheduledQueueVy | undefined;
  itemRef?: ((node: HTMLLIElement | null) => void) | undefined;
}) {
  const t = useTranslations('sign.scheduledQueue');
  const checkboxId = useId();
  const [open, setOpen] = useState(false);
  const titleText = row.title || t('untitled');
  const scheduledText = formatIctDateTime(row.scheduledAtMs, locale);
  const until = scheduledTimeUntil(row.msUntilSend);
  const untilLabel =
    until.unit === 'dueNow'
      ? t('dueNowBadge')
      : until.unit === 'minutes'
        ? t('timeUntilMinutes', { minutes: until.value })
        : until.unit === 'hours'
          ? t('timeUntilHours', { hours: until.value })
          : t('timeUntilDays', { days: until.value });
  const recipientNames = row.recipients.map((r) => r.name).join(', ');
  const recipientsSummary =
    row.recipientCount === 0
      ? t('recipientsNone')
      : recipientNames
        ? t('recipientsLine', { count: row.recipientCount, names: recipientNames })
        : t('recipientsCountOnly', { count: row.recipientCount });

  return (
    <li
      ref={itemRef}
      tabIndex={-1}
      className="min-w-0 space-y-2 rounded-md border border-border p-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      data-testid={`sign-scheduled-row-${row.envelopeId}`}
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 items-start gap-2">
          {selectable && onToggleSelect ? (
            <label htmlFor={checkboxId} className="flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center">
              <Checkbox
                id={checkboxId}
                checked={selected}
                aria-label={t('selectLabel', { title: titleText })}
                data-testid={`sign-scheduled-select-${row.envelopeId}`}
                onCheckedChange={() => onToggleSelect()}
              />
            </label>
          ) : null}
          <div className="min-w-0 space-y-1 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              {slug ? (
                <Link
                  to="/o/$slug/sign/envelopes/$id"
                  params={{ slug, id: row.envelopeId }}
                  aria-label={t('openContractLabel', { title: titleText })}
                  className={cn(
                    buttonVariants({ variant: 'link', size: 'sm' }),
                    'h-auto min-h-11 justify-start px-0 text-left text-sm font-medium whitespace-normal break-words text-foreground',
                  )}
                  data-testid={`sign-scheduled-link-${row.envelopeId}`}
                >
                  {titleText}
                </Link>
              ) : (
                <p className="break-words text-sm font-medium text-foreground">{titleText}</p>
              )}
            </div>
            <p className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
              <Badge
                variant={until.unit === 'dueNow' || until.unit === 'minutes' ? 'warning' : 'secondary'}
                data-testid={`sign-scheduled-until-${row.envelopeId}`}
              >
                {untilLabel}
              </Badge>
              <span className="font-medium text-foreground" data-testid={`sign-scheduled-time-${row.envelopeId}`}>
                {t('scheduledForLabel', { time: scheduledText })}
              </span>
              {row.expiresAt ? (
                <span data-testid={`sign-scheduled-expiry-${row.envelopeId}`}>
                  {`· ${t('expiresAtLabel', { deadline: formatScheduledVnExpiry(row.expiresAt) })}`}
                </span>
              ) : null}
            </p>
            <p className="break-words text-muted-foreground" data-testid={`sign-scheduled-recipients-${row.envelopeId}`}>
              {recipientsSummary}
            </p>
          </div>
        </div>
        {writerView && canManage ? (
          <div className="flex shrink-0 flex-wrap gap-2">
            {onReschedule ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={`min-h-11 text-xs ${ARIA_DISABLED_CLASS}`}
                aria-label={t('rescheduleLabel', { title: titleText })}
                data-testid={`sign-scheduled-reschedule-${row.envelopeId}`}
                aria-disabled={busy || undefined}
                aria-busy={pending || undefined}
                onClick={() => {
                  if (busy) return;
                  onReschedule();
                }}
              >
                {t('rescheduleButton')}
              </Button>
            ) : null}
            {onCancelSchedule ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={`min-h-11 text-xs ${ARIA_DISABLED_CLASS}`}
                aria-label={t('cancelScheduleLabel', { title: titleText })}
                data-testid={`sign-scheduled-cancel-${row.envelopeId}`}
                aria-disabled={busy || undefined}
                aria-busy={pending || undefined}
                onClick={() => {
                  if (busy) return;
                  onCancelSchedule();
                }}
              >
                {t('cancelScheduleButton')}
              </Button>
            ) : null}
            {onSendNow ? (
              <Button
                type="button"
                size="sm"
                className={`min-h-11 text-xs ${ARIA_DISABLED_CLASS}`}
                aria-label={t('sendNowLabel', { title: titleText })}
                data-testid={`sign-scheduled-send-now-${row.envelopeId}`}
                aria-disabled={busy || undefined}
                aria-busy={pending || undefined}
                onClick={() => {
                  if (busy) return;
                  onSendNow();
                }}
              >
                {t('sendNowButton')}
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              variant={open ? 'secondary' : 'outline'}
              className="min-h-11 text-xs"
              aria-expanded={open}
              aria-label={open ? t('composeHideLabel', { title: titleText }) : t('composeLabel', { title: titleText })}
              data-testid={`sign-scheduled-compose-${row.envelopeId}`}
              onClick={() => setOpen((value) => !value)}
            >
              {open ? t('composeHide') : t('composeButton')}
            </Button>
          </div>
        ) : null}
      </div>
      {writerView && !canManage ? (
        <p className="text-xs text-muted-foreground" data-testid={`sign-scheduled-manage-note-${row.envelopeId}`}>
          {t('manageNotAllowed')}
        </p>
      ) : null}
      {/* Announced once via the persistent run summary live region, so row outcome avoids duplicate live speech. */}
      <div data-testid={`sign-scheduled-result-${row.envelopeId}`}>
        {result ? (
          <p className={result.ok ? 'text-xs text-success' : 'text-xs text-destructive'}>{result.message}</p>
        ) : null}
      </div>
      {writerView && canManage && open ? (
        <div className="space-y-2" data-testid={`sign-scheduled-compose-body-${row.envelopeId}`}>
          {row.confidential ? (
            <p className="text-xs text-muted-foreground" data-testid={`sign-scheduled-confidential-${row.envelopeId}`}>
              {t('confidentialNote')}
            </p>
          ) : (
            <ScheduledHeadsUpComposer row={row} locale={locale} vy={vy} />
          )}
        </div>
      ) : null}
    </li>
  );
}

type ConfirmState =
  | { action: 'reschedule'; targets: readonly ScheduledConfirmTarget[] }
  | { action: 'cancel'; targets: readonly ScheduledConfirmTarget[] }
  | { action: 'sendNow'; targets: readonly ScheduledConfirmTarget[] };

function slotErrorMessageKey(error: SendLaterSlotError):
  | 'slotErrorInvalidFormat'
  | 'slotErrorTooSoon'
  | 'slotErrorTooFar'
  | 'slotErrorAfterExpiry' {
  switch (error) {
    case 'invalid_format':
      return 'slotErrorInvalidFormat';
    case 'too_soon':
      return 'slotErrorTooSoon';
    case 'too_far':
      return 'slotErrorTooFar';
    case 'after_expiry':
      return 'slotErrorAfterExpiry';
  }
}

/** Presentational scheduled-send dispatch queue (renders cleanly in SSR and mounted DOM focus tests). */
export function SignScheduledQueueView({
  queue,
  slug,
  isLoading = false,
  isError = false,
  truncated = false,
  shownCount = SCHEDULED_QUEUE_PAGE_SIZE,
  onShowMore,
  canManageRow = () => true,
  onReschedule,
  onCancelSchedule,
  onSendNow,
  pendingIds = new Set<string>(),
  results = {},
  lastRun = null,
  selection = new Set<string>(),
  onToggleSelect,
  onToggleAll,
  vy,
  nowMs,
}: SignScheduledQueueViewProps) {
  const t = useTranslations('sign.scheduledQueue');
  const common = useTranslations('common');
  const locale: ScheduledQueueLocale = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();
  const dateId = `${idPrefix}-date`;
  const timeId = `${idPrefix}-time`;
  const hintId = `${idPrefix}-hint`;
  const errorId = `${idPrefix}-error`;

  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [dateInput, setDateInput] = useState('');
  const [timeInput, setTimeInput] = useState('');
  const [slotError, setSlotError] = useState<SendLaterSlotError | null>(null);
  const [confirmSlug, setConfirmSlug] = useState(slug ?? '');

  if (confirmSlug !== (slug ?? '')) {
    setConfirmSlug(slug ?? '');
    if (confirm !== null) setConfirm(null);
    if (slotError !== null) setSlotError(null);
  }

  const visible = queue.rows.slice(0, Math.max(1, shownCount));
  const shownIds = visible.map((row) => row.envelopeId);
  const rowById = new Map(queue.rows.map((row) => [row.envelopeId, row]));
  const busy = pendingIds.size > 0;
  const writerView = Boolean(onReschedule || onCancelSchedule || onSendNow);
  const selectable = writerView && Boolean(onToggleSelect);
  const selectedIds = selectedScheduledIds(selection, visible);
  const actionableSelectedIds = selectedIds.filter((id) => {
    const row = rowById.get(id);
    return row ? canManageRow(row) : false;
  });
  const selectableIds = shownIds.filter((id) => {
    const row = rowById.get(id);
    return row ? canManageRow(row) : false;
  });
  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => selection.has(id));
  const previewNow = nowMs ?? Date.now();
  const suggestion = useMemo(() => suggestNextBusinessHoursSlot(previewNow), [previewNow]);
  const suggestionLabel = suggestion ? formatIctDateTime(suggestion.plannedAtMs, locale) : null;

  const rootRef = useRef<HTMLDivElement>(null);
  const summaryRef = useRef<HTMLDivElement>(null);
  const dateInputRef = useRef<HTMLInputElement>(null);
  const focusAfterRunRef = useRef(false);
  const focusRowIdAfterMoreRef = useRef<string | null>(null);
  const submittingConfirmRef = useRef(false);
  const rowRefs = useRef<Record<string, HTMLLIElement | null>>({});

  useEffect(() => {
    submittingConfirmRef.current = false;
  }, [confirm]);

  // When a cancelled or sent-now draft leaves the queue (or a completed batch clears selection and
  // aria-disables the batch button), move keyboard focus to the persistent run summary so it never drops
  // to document.body.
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
    if (rootRef.current?.contains(active)) return;
    focusAfterRunRef.current = false;
  });

  useEffect(() => {
    const targetId = focusRowIdAfterMoreRef.current;
    if (!targetId) return;
    const node = rowRefs.current[targetId];
    if (node) {
      focusRowIdAfterMoreRef.current = null;
      node.focus();
    }
  }, [visible.length]);

  const captureConfirmTargets = (ids: readonly string[]): ScheduledConfirmTarget[] => {
    const targets: ScheduledConfirmTarget[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) continue;
      const row = rowById.get(id);
      if (!row) continue;
      seen.add(id);
      const rawScheduledAt = row.scheduleCleared ? '' : row.scheduledSendAt.trim();
      const expectedScheduledSendAt =
        rawScheduledAt.length > 0 && Number.isFinite(Date.parse(rawScheduledAt)) ? rawScheduledAt : undefined;
      targets.push({
        envelopeId: row.envelopeId,
        title: row.title,
        recipientCount: row.recipientCount,
        expiresAt: row.expiresAt,
        expectedVersion: Number.isInteger(row.version) && row.version >= 1 ? row.version : undefined,
        expectedScheduledSendAt,
      });
    }
    return targets;
  };

  const openRescheduleConfirm = (ids: string[]) => {
    const targets = captureConfirmTargets(ids);
    if (targets.length === 0 || busy) return;
    const currentNow = nowMs ?? Date.now();
    const minLeadMs = currentNow + SIGN_SCHEDULE_MIN_LEAD_MINUTES * MINUTE_MS;
    const singleTarget = targets.length === 1 ? targets[0] : undefined;
    const singleScheduledMs = singleTarget?.expectedScheduledSendAt
      ? Date.parse(singleTarget.expectedScheduledSendAt)
      : Number.NaN;
    const fallbackMs = suggestNextBusinessHoursSlot(currentNow)?.plannedAtMs ?? minLeadMs;
    const startMs =
      Number.isFinite(singleScheduledMs) && singleScheduledMs >= minLeadMs ? singleScheduledMs : fallbackMs;
    setDateInput(formatIctDateInput(startMs));
    setTimeInput(formatIctTimeInput(startMs));
    setSlotError(null);
    setConfirm({ action: 'reschedule', targets });
  };

  const openActionConfirm = (action: 'cancel' | 'sendNow', ids: string[]) => {
    const targets = captureConfirmTargets(ids);
    if (targets.length === 0 || busy) return;
    setSlotError(null);
    setConfirm({ action, targets });
  };

  const applyVySlot = () => {
    if (!suggestion) return;
    setDateInput(suggestion.ictDateInput);
    setTimeInput(suggestion.ictTimeInput);
    setSlotError(null);
  };

  const confirmDescription = (state: ConfirmState): string => {
    if (state.targets.length === 1) {
      const target = state.targets[0];
      const title = target?.title || t('untitled');
      if (state.action === 'reschedule') return t('confirmRescheduleOne', { title });
      if (state.action === 'cancel') {
        const scheduledMs = target?.expectedScheduledSendAt
          ? Date.parse(target.expectedScheduledSendAt)
          : Number.NaN;
        const time = Number.isFinite(scheduledMs) ? formatIctDateTime(scheduledMs, locale) : '';
        return t('confirmCancelOne', { title, time });
      }
      return t('confirmSendNowOne', { title, recipients: Math.max(1, target?.recipientCount ?? 1) });
    }
    if (state.action === 'reschedule') return t('confirmRescheduleMany', { count: state.targets.length });
    if (state.action === 'cancel') return t('confirmCancelMany', { count: state.targets.length });
    return t('confirmSendNowMany', { count: state.targets.length });
  };

  const handleConfirmSubmit = () => {
    if (!confirm || busy || submittingConfirmRef.current) return;
    if (confirm.action === 'reschedule') {
      const checked = validateScheduledRescheduleSlot(
        dateInput,
        timeInput,
        nowMs ?? Date.now(),
        confirm.targets,
      );
      if (!checked.ok) {
        setSlotError(checked.error);
        dateInputRef.current?.focus();
        return;
      }
      submittingConfirmRef.current = true;
      const targets = confirm.targets;
      setSlotError(null);
      setConfirm(null);
      onReschedule?.(targets, checked.sendAtIso, checked.sendAtMs);
      return;
    }
    submittingConfirmRef.current = true;
    const state = confirm;
    setConfirm(null);
    if (state.action === 'cancel') onCancelSchedule?.(state.targets);
    else onSendNow?.(state.targets);
  };

  const runSummaryHeadline = (summary: ScheduledRunSummary): string => {
    const ok = String(summary.entries.filter((entry) => entry.ok).length);
    const total = String(summary.entries.length);
    if (summary.action === 'reschedule') {
      return t('runSummaryReschedule', { time: summary.rescheduledTime ?? '', ok, total });
    }
    if (summary.action === 'cancel') {
      return t('runSummaryCancel', { ok, total });
    }
    return t('runSummarySendNow', { ok, total });
  };

  return (
    <div ref={rootRef} className="min-w-0 space-y-3" data-testid="sign-scheduled-view">
      {/* Persistent live summary: mounts empty so page/panel load never announces static text. */}
      <div
        ref={summaryRef}
        tabIndex={-1}
        role="status"
        aria-live="polite"
        className="rounded-md focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="sign-scheduled-run-summary"
      >
        {lastRun && lastRun.entries.length > 0 ? (
          <div className="space-y-1 rounded-md border border-border bg-card p-2 text-xs">
            <p className="font-medium text-foreground">{runSummaryHeadline(lastRun)}</p>
            <ul className="space-y-0.5" aria-label={t('runSummaryListLabel')}>
              {lastRun.entries.map((entry) => (
                <li
                  key={entry.envelopeId}
                  className={entry.ok ? 'break-words text-success' : 'break-words text-destructive'}
                >
                  {`${entry.title || t('untitled')}: ${entry.message}`}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>

      {isLoading ? (
        <div data-testid="sign-scheduled-loading">
          <TableSkeleton columns={3} rows={3} />
        </div>
      ) : isError ? (
        <ErrorText>
          <span data-testid="sign-scheduled-error">{t('loadError')}</span>
        </ErrorText>
      ) : (
        <>
          {truncated ? (
            <Alert data-testid="sign-scheduled-truncated">
              <AlertDescription className="text-xs">{t('truncatedNote')}</AlertDescription>
            </Alert>
          ) : null}
          {queue.rows.length === 0 ? (
            <div data-testid="sign-scheduled-empty">
              <Empty compact title={t('emptyTitle')} hint={t('emptyHint')} />
            </div>
          ) : (
            <>
              <p className="text-xs text-muted-foreground" data-testid="sign-scheduled-summary">
                {t('summaryLine', { count: queue.rows.length })}
              </p>
              {selectable && selectableIds.length > 0 ? (
                <div
                  className="flex flex-wrap items-center gap-2 rounded-md border border-border p-2"
                  role="group"
                  aria-label={t('batchLabel')}
                  data-testid="sign-scheduled-batch"
                >
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className={`min-h-11 text-xs ${ARIA_DISABLED_CLASS}`}
                    aria-disabled={busy || undefined}
                    data-testid="sign-scheduled-select-all"
                    onClick={() => {
                      if (busy) return;
                      onToggleAll?.(selectableIds);
                    }}
                  >
                    {allSelected ? t('clearAll') : t('selectAll')}
                  </Button>
                  <span className="text-xs text-muted-foreground" data-testid="sign-scheduled-selected-count">
                    {t('selectedCount', { count: actionableSelectedIds.length })}
                  </span>
                  {onReschedule ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={`min-h-11 text-xs ${ARIA_DISABLED_CLASS}`}
                      data-testid="sign-scheduled-batch-reschedule"
                      aria-disabled={busy || actionableSelectedIds.length === 0 || undefined}
                      onClick={() => {
                        if (busy || actionableSelectedIds.length === 0) return;
                        openRescheduleConfirm(actionableSelectedIds);
                      }}
                    >
                      {t('batchReschedule', { count: actionableSelectedIds.length })}
                    </Button>
                  ) : null}
                  {onCancelSchedule ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={`min-h-11 text-xs ${ARIA_DISABLED_CLASS}`}
                      data-testid="sign-scheduled-batch-cancel"
                      aria-disabled={busy || actionableSelectedIds.length === 0 || undefined}
                      onClick={() => {
                        if (busy || actionableSelectedIds.length === 0) return;
                        openActionConfirm('cancel', actionableSelectedIds);
                      }}
                    >
                      {t('batchCancel', { count: actionableSelectedIds.length })}
                    </Button>
                  ) : null}
                  {onSendNow ? (
                    <Button
                      type="button"
                      size="sm"
                      className={`min-h-11 text-xs ${ARIA_DISABLED_CLASS}`}
                      data-testid="sign-scheduled-batch-send-now"
                      aria-disabled={busy || actionableSelectedIds.length === 0 || undefined}
                      onClick={() => {
                        if (busy || actionableSelectedIds.length === 0) return;
                        openActionConfirm('sendNow', actionableSelectedIds);
                      }}
                    >
                      {t('batchSendNow', { count: actionableSelectedIds.length })}
                    </Button>
                  ) : null}
                  <p className="w-full text-xs text-muted-foreground">{t('batchHint')}</p>
                </div>
              ) : null}
              <ul className="space-y-2">
                {visible.map((row) => {
                  const canManage = canManageRow(row);
                  return (
                    <ScheduledRowItem
                      key={row.envelopeId}
                      row={row}
                      slug={slug}
                      locale={locale}
                      writerView={writerView}
                      canManage={canManage}
                      onReschedule={onReschedule ? () => openRescheduleConfirm([row.envelopeId]) : undefined}
                      onCancelSchedule={
                        onCancelSchedule ? () => openActionConfirm('cancel', [row.envelopeId]) : undefined
                      }
                      onSendNow={onSendNow ? () => openActionConfirm('sendNow', [row.envelopeId]) : undefined}
                      pending={pendingIds.has(row.envelopeId)}
                      busy={busy}
                      result={results[row.envelopeId]}
                      selectable={selectable && canManage}
                      selected={selection.has(row.envelopeId)}
                      onToggleSelect={onToggleSelect ? () => onToggleSelect(row.envelopeId) : undefined}
                      vy={vy}
                      itemRef={(node) => {
                        rowRefs.current[row.envelopeId] = node;
                      }}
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
                  data-testid="sign-scheduled-more"
                  onClick={() => {
                    const nextRow = queue.rows[visible.length];
                    if (nextRow) focusRowIdAfterMoreRef.current = nextRow.envelopeId;
                    onShowMore();
                  }}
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
          if (!open) {
            setConfirm(null);
            setSlotError(null);
          }
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-md" closeLabel={common('close')} data-testid="sign-scheduled-confirm">
          {confirm ? (
            <>
              <DialogHeader>
                <DialogTitle className="[overflow-wrap:anywhere]">
                  {confirm.action === 'reschedule'
                    ? t('confirmRescheduleTitle')
                    : confirm.action === 'cancel'
                      ? t('confirmCancelTitle')
                      : t('confirmSendNowTitle')}
                </DialogTitle>
                <DialogDescription className="[overflow-wrap:anywhere]">{confirmDescription(confirm)}</DialogDescription>
              </DialogHeader>

              {confirm.targets.length > 1
                ? (() => {
                    const confirmTitleById = new Map(confirm.targets.map((item) => [item.envelopeId, item.title]));
                    const list = scheduledConfirmTitles(
                      confirm.targets.map((item) => item.envelopeId),
                      (id) => confirmTitleById.get(id),
                      t('untitled'),
                    );
                    return (
                      <div className="space-y-1" data-testid="sign-scheduled-confirm-list">
                        <ul
                          className="list-disc space-y-0.5 pl-5 text-xs text-foreground [overflow-wrap:anywhere]"
                          aria-label={t('confirmListLabel')}
                        >
                          {list.items.map((item) => (
                            <li key={item.envelopeId} data-testid={`sign-scheduled-confirm-item-${item.envelopeId}`}>
                              {item.title}
                            </li>
                          ))}
                        </ul>
                        {list.more > 0 ? (
                          <p className="text-xs text-muted-foreground" data-testid="sign-scheduled-confirm-more">
                            {t('confirmMoreTitles', { count: list.more })}
                          </p>
                        ) : null}
                      </div>
                    );
                  })()
                : null}

              {confirm.action === 'reschedule' ? (
                <div className="space-y-3 text-sm" data-testid="sign-scheduled-reschedule-fields">
                  {suggestion && suggestionLabel ? (
                    <div className="space-y-1">
                      <p className="text-xs font-medium text-muted-foreground">{t('vySlotLabel')}</p>
                      <Button
                        type="button"
                        variant="outline"
                        className="min-h-11 text-xs"
                        aria-label={t('vySlotAria', { time: suggestionLabel })}
                        data-testid="sign-scheduled-vy-slot"
                        onClick={applyVySlot}
                      >
                        {t('vySlotChip', { time: suggestionLabel })}
                      </Button>
                      <p className="text-xs text-muted-foreground">{t('vySlotHint')}</p>
                    </div>
                  ) : null}
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label htmlFor={dateId}>{t('dateLabel')}</Label>
                      <Input
                        ref={dateInputRef}
                        id={dateId}
                        type="date"
                        className="min-h-11"
                        value={dateInput}
                        onChange={(event) => {
                          setDateInput(event.target.value);
                          setSlotError(null);
                        }}
                        aria-describedby={slotError ? `${hintId} ${errorId}` : hintId}
                        aria-invalid={slotError ? true : undefined}
                        required
                        data-testid="sign-scheduled-date"
                      />
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor={timeId}>{t('timeLabel')}</Label>
                      <Input
                        id={timeId}
                        type="time"
                        className="min-h-11"
                        value={timeInput}
                        onChange={(event) => {
                          setTimeInput(event.target.value);
                          setSlotError(null);
                        }}
                        aria-describedby={slotError ? `${hintId} ${errorId}` : hintId}
                        aria-invalid={slotError ? true : undefined}
                        required
                        data-testid="sign-scheduled-time-input"
                      />
                    </div>
                  </div>
                  <p id={hintId} className="text-xs text-muted-foreground">
                    {t('timezoneHint')}
                  </p>
                  {slotError ? (
                    <div id={errorId} data-testid="sign-scheduled-slot-error">
                      <ErrorText>{t(slotErrorMessageKey(slotError))}</ErrorText>
                    </div>
                  ) : null}
                  <p className="text-xs text-muted-foreground">{t('rescheduleApprovalNote')}</p>
                </div>
              ) : confirm.action === 'cancel' ? (
                <p className="text-xs text-muted-foreground">{t('cancelHint')}</p>
              ) : (
                <p className="text-xs text-muted-foreground">{t('sendNowHint')}</p>
              )}

              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  data-testid="sign-scheduled-confirm-cancel"
                  onClick={() => {
                    setConfirm(null);
                    setSlotError(null);
                  }}
                >
                  {t('dialogCancelButton')}
                </Button>
                <Button
                  type="button"
                  className={`min-h-11 ${ARIA_DISABLED_CLASS}`}
                  aria-disabled={busy || undefined}
                  data-testid="sign-scheduled-confirm-ok"
                  onClick={handleConfirmSubmit}
                >
                  {confirm.action === 'reschedule'
                    ? t('confirmRescheduleButton')
                    : confirm.action === 'cancel'
                      ? t('confirmCancelButton')
                      : t('confirmSendNowButton')}
                </Button>
              </DialogFooter>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}

export interface SignScheduledQueuePanelProps {
  slug?: string | undefined;
  canWriteSign?: boolean | undefined;
  /** Vy spends AI budget, so it follows `canAskVy = canWriteSign`: viewers get no Vy control. */
  canAskVy?: boolean | undefined;
  /** Creator, owner, or admin rule from the parent route. */
  canManageEnvelope?: ((createdBy: string | null) => boolean) | undefined;
  /** Collapsed by default so landing on Action needed runs zero extra queries until expanded. */
  defaultExpanded?: boolean | undefined;
}

export function SignScheduledQueuePanel({
  slug,
  canWriteSign = false,
  canAskVy = false,
  canManageEnvelope,
  defaultExpanded = false,
}: SignScheduledQueuePanelProps) {
  const t = useTranslations('sign.scheduledQueue');
  const locale: ScheduledQueueLocale = useLocale() === 'en' ? 'en' : 'vi';
  const queryClient = useQueryClient();
  const orgKey = slug ?? '';
  const bodyId = useId();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [shownCount, setShownCount] = useState(SCHEDULED_QUEUE_PAGE_SIZE);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [selection, setSelection] = useState<ReadonlySet<string>>(new Set());
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(new Set());
  const [results, setResults] = useState<Readonly<Record<string, ScheduledRowResult>>>({});
  const [lastRun, setLastRun] = useState<ScheduledRunSummary | null>(null);
  const [updatedMeta, setUpdatedMeta] = useState<
    Readonly<
      Record<
        string,
        {
          version: number;
          recordedAtRowVersion?: number | undefined;
          scheduledSendAt?: string | undefined;
          cancelledSchedule?: boolean | undefined;
        }
      >
    >
  >({});
  const runningOrgRef = useRef<string | null>(null);
  const vyRunningOrgRef = useRef<string | null>(null);
  const activeOrgRef = useRef(orgKey);
  const mountedRef = useRef(true);
  const [stateOrgKey, setStateOrgKey] = useState(orgKey);

  activeOrgRef.current = orgKey;
  if (stateOrgKey !== orgKey) {
    setStateOrgKey(orgKey);
    setShownCount(SCHEDULED_QUEUE_PAGE_SIZE);
    setSelection(new Set());
    setPendingIds(new Set());
    setResults({});
    setLastRun(null);
    setUpdatedMeta({});
    runningOrgRef.current = null;
    vyRunningOrgRef.current = null;
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const supported = typeof signApi.listEnvelopes === 'function';
  // Under ['sign', 'envelopes'] so any schedule, cancel, or send invalidation refreshes this list too.
  const draftsQuery = useQuery({
    queryKey: ['sign', 'envelopes', 'scheduled-queue', orgKey],
    queryFn: () => signApi.listEnvelopes({ status: 'draft', limit: SCHEDULED_QUEUE_SOURCE_LIMIT }),
    enabled: expanded && supported,
    retry: false,
    staleTime: 60_000,
  });

  useEffect(() => {
    if (!expanded) return undefined;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [expanded]);

  const clockMs = Math.max(nowMs, draftsQuery.dataUpdatedAt);
  const items = draftsQuery.data?.items;
  const queue = useMemo(() => {
    const built = buildScheduledQueue({ items, nowMs: clockMs });
    let changed = false;
    const nextRows = built.rows.map((row) => {
      const meta = updatedMeta[row.envelopeId];
      if (!meta || row.version > meta.version) return row;
      const listStillAtPreMutationVersion =
        meta.recordedAtRowVersion !== undefined && row.version === meta.recordedAtRowVersion;
      if (row.version === meta.version && !listStillAtPreMutationVersion) return row;
      const nextVersion = scheduledExpectedVersion(row.version, meta.version) ?? row.version;
      const nextScheduledSendAt = meta.scheduledSendAt ?? row.scheduledSendAt;
      const nextScheduleCleared = meta.cancelledSchedule === true ? true : row.scheduleCleared;
      if (
        nextVersion === row.version &&
        nextScheduledSendAt === row.scheduledSendAt &&
        nextScheduleCleared === row.scheduleCleared
      ) {
        return row;
      }
      changed = true;
      const parsedMs = Date.parse(nextScheduledSendAt);
      const scheduledAtMs = Number.isFinite(parsedMs) ? parsedMs : row.scheduledAtMs;
      return {
        ...row,
        version: nextVersion,
        scheduledSendAt: nextScheduledSendAt,
        scheduledAtMs,
        msUntilSend: scheduledAtMs - clockMs,
        ...(nextScheduleCleared ? { scheduleCleared: true } : {}),
      };
    });
    if (!changed) return built;
    nextRows.sort((a, b) => {
      const diff = a.scheduledAtMs - b.scheduledAtMs;
      return diff !== 0 ? diff : a.envelopeId.localeCompare(b.envelopeId);
    });
    return { rows: nextRows };
  }, [items, clockMs, updatedMeta]);

  const canManageRow = (row: ScheduledQueueRow): boolean =>
    canWriteSign && (canManageEnvelope ? canManageEnvelope(row.createdBy) : false);

  const describeError = (err: unknown): string => {
    const key = scheduledQueueErrorKey(err);
    switch (key) {
      case 'versionConflict':
        return t('errorVersionConflict');
      case 'notDraft':
        return t('errorNotDraft');
      case 'notFound':
        return t('errorNotFound');
      case 'forbidden':
        return t('errorForbidden');
      case 'scheduleTooSoon':
        return t('errorScheduleTooSoon');
      case 'scheduleTooFar':
        return t('errorScheduleTooFar');
      case 'scheduleAfterExpiry':
        return t('errorScheduleAfterExpiry');
      case 'unsupportedSource':
        return t('errorUnsupportedSource');
      case 'notInspected':
        return t('errorNotInspected');
      case 'noSigners':
        return t('errorNoSigners');
      case 'signatureFieldRequired':
        return t('errorSignatureFieldRequired');
      case 'approvalNotApproved':
        return t('errorApprovalNotApproved');
      case 'approvalStale':
        return t('errorApprovalStale');
      case 'approvalThresholdRequired':
        return t('errorApprovalThresholdRequired');
      case 'expired':
        return t('errorExpired');
      default:
        return errorMessage(err);
    }
  };

  const isStillActiveOrg = (runOrg: string): boolean =>
    mountedRef.current && activeOrgRef.current === runOrg;

  const finishRun = (
    runOrg: string,
    summary: ScheduledRunSummary,
    outcomes: Record<string, { ok: boolean }>,
  ) => {
    if (!isStillActiveOrg(runOrg)) return;
    setPendingIds(new Set());
    setLastRun(summary);
    setSelection((prev) => {
      const next = new Set(prev);
      for (const [id, outcome] of Object.entries(outcomes)) {
        if (outcome.ok) next.delete(id);
      }
      return next;
    });
    setNowMs(Date.now());
    void queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
    for (const id of Object.keys(outcomes)) {
      void queryClient.invalidateQueries({ queryKey: ['sign', 'envelope', id] });
      if (runOrg) {
        void queryClient.invalidateQueries({ queryKey: ['sign', 'envelope', runOrg, id] });
      }
      void queryClient.invalidateQueries({ queryKey: ['sign', 'events', id] });
    }
    if (summary.action === 'sendNow' && Object.values(outcomes).some((outcome) => outcome.ok)) {
      void queryClient.invalidateQueries({ queryKey: ['sign', 'pulse'] });
    }
  };

  const clearUpdatedMetaFor = (envelopeId: string) => {
    setUpdatedMeta((prev) => {
      if (!(envelopeId in prev)) return prev;
      const next = { ...prev };
      delete next[envelopeId];
      return next;
    });
  };

  const runReschedule = async (
    targets: readonly ScheduledConfirmTarget[],
    sendAtIso: string,
    sendAtMs: number,
  ): Promise<void> => {
    if (targets.length === 0 || pendingIds.size > 0 || runningOrgRef.current !== null) return;
    const runOrg = orgKey;
    runningOrgRef.current = runOrg;
    try {
      const targetById = new Map(targets.map((target) => [target.envelopeId, target]));
      const ids = Array.from(targetById.keys());
      const timeLabel = formatIctDateTime(sendAtMs, locale);
      setPendingIds(new Set(ids));
      setLastRun(null);
      const entries: ScheduledRunSummary['entries'] = [];
      const outcomes = await runPerScheduledEnvelope(
        ids,
        async (envelopeId) => {
          if (!isStillActiveOrg(runOrg)) throw new Error('ORG_SWITCHED');
          const target = targetById.get(envelopeId);
          const res = await signApi.scheduleEnvelopeSend({
            envelopeId,
            sendAt: sendAtIso,
            ...(target?.expectedVersion !== undefined ? { expectedVersion: target.expectedVersion } : {}),
          });
          if (isStillActiveOrg(runOrg)) {
            setUpdatedMeta((prev) => ({
              ...prev,
              [envelopeId]: {
                version: res.version,
                recordedAtRowVersion: target?.expectedVersion,
                scheduledSendAt: res.scheduledSendAt,
              },
            }));
          }
          return res;
        },
        (envelopeId, outcome) => {
          if (!isStillActiveOrg(runOrg)) return;
          if (!outcome.ok && scheduledQueueErrorKey(outcome.error) === 'versionConflict') {
            clearUpdatedMetaFor(envelopeId);
          }
          const message = outcome.ok
            ? t('resultRescheduled', { time: timeLabel })
            : t('resultFailed', { reason: describeError(outcome.error) });
          entries.push({
            envelopeId,
            title: targetById.get(envelopeId)?.title ?? '',
            ok: outcome.ok,
            message,
          });
          setResults((prev) => ({ ...prev, [envelopeId]: { action: 'reschedule', ok: outcome.ok, message } }));
          setPendingIds((prev) => {
            const next = new Set(prev);
            next.delete(envelopeId);
            return next;
          });
        },
      );
      finishRun(runOrg, { action: 'reschedule', rescheduledTime: timeLabel, entries }, outcomes);
    } finally {
      if (runningOrgRef.current === runOrg) runningOrgRef.current = null;
    }
  };

  const runCancel = async (targets: readonly ScheduledConfirmTarget[]): Promise<void> => {
    if (targets.length === 0 || pendingIds.size > 0 || runningOrgRef.current !== null) return;
    const runOrg = orgKey;
    runningOrgRef.current = runOrg;
    try {
      const targetById = new Map(targets.map((target) => [target.envelopeId, target]));
      const ids = Array.from(targetById.keys());
      setPendingIds(new Set(ids));
      setLastRun(null);
      const entries: ScheduledRunSummary['entries'] = [];
      const outcomes = await runPerScheduledEnvelope(
        ids,
        async (envelopeId) => {
          if (!isStillActiveOrg(runOrg)) throw new Error('ORG_SWITCHED');
          const target = targetById.get(envelopeId);
          const res = await signApi.cancelEnvelopeScheduledSend({
            envelopeId,
            ...(target?.expectedVersion !== undefined ? { expectedVersion: target.expectedVersion } : {}),
          });
          if (isStillActiveOrg(runOrg)) {
            setUpdatedMeta((prev) => ({
              ...prev,
              [envelopeId]: {
                version: res.version,
                recordedAtRowVersion: target?.expectedVersion,
                cancelledSchedule: true,
              },
            }));
          }
          return res;
        },
        (envelopeId, outcome) => {
          if (!isStillActiveOrg(runOrg)) return;
          if (!outcome.ok && scheduledQueueErrorKey(outcome.error) === 'versionConflict') {
            clearUpdatedMetaFor(envelopeId);
          }
          const message = outcome.ok
            ? outcome.value.cancelled
              ? t('resultCancelled')
              : t('resultAlreadyUnscheduled')
            : t('resultFailed', { reason: describeError(outcome.error) });
          entries.push({
            envelopeId,
            title: targetById.get(envelopeId)?.title ?? '',
            ok: outcome.ok,
            message,
          });
          setResults((prev) => ({ ...prev, [envelopeId]: { action: 'cancel', ok: outcome.ok, message } }));
          setPendingIds((prev) => {
            const next = new Set(prev);
            next.delete(envelopeId);
            return next;
          });
        },
      );
      finishRun(runOrg, { action: 'cancel', entries }, outcomes);
    } finally {
      if (runningOrgRef.current === runOrg) runningOrgRef.current = null;
    }
  };

  const runSendNow = async (targets: readonly ScheduledConfirmTarget[]): Promise<void> => {
    if (targets.length === 0 || pendingIds.size > 0 || runningOrgRef.current !== null) return;
    const runOrg = orgKey;
    runningOrgRef.current = runOrg;
    try {
      const targetById = new Map(targets.map((target) => [target.envelopeId, target]));
      const ids = Array.from(targetById.keys());
      setPendingIds(new Set(ids));
      setLastRun(null);
      const entries: ScheduledRunSummary['entries'] = [];
      const outcomes = await runPerScheduledEnvelope(
        ids,
        async (envelopeId) => {
          if (!isStillActiveOrg(runOrg)) throw new Error('ORG_SWITCHED');
          const target = targetById.get(envelopeId);
          const hasConfirmedSchedule = target?.expectedScheduledSendAt !== undefined;
          const res = await signApi.sendEnvelope(envelopeId, {
            ...(target?.expectedVersion !== undefined ? { expectedVersion: target.expectedVersion } : {}),
            ...(hasConfirmedSchedule
              ? {
                  expectedScheduledSendAt: target.expectedScheduledSendAt,
                  requireScheduledSend: true,
                }
              : {}),
          });
          if (isStillActiveOrg(runOrg)) {
            clearUpdatedMetaFor(envelopeId);
          }
          return res;
        },
        (envelopeId, outcome) => {
          if (!isStillActiveOrg(runOrg)) return;
          if (!outcome.ok && scheduledQueueErrorKey(outcome.error) === 'versionConflict') {
            clearUpdatedMetaFor(envelopeId);
          }
          const linkCount = outcome.ok ? outcome.value.links.length : 0;
          const message = outcome.ok
            ? linkCount > 0
              ? t('resultSentWithLinks', { count: linkCount })
              : t('resultSent')
            : t('resultFailed', { reason: describeError(outcome.error) });
          entries.push({
            envelopeId,
            title: targetById.get(envelopeId)?.title ?? '',
            ok: outcome.ok,
            message,
          });
          setResults((prev) => ({ ...prev, [envelopeId]: { action: 'sendNow', ok: outcome.ok, message } }));
          setPendingIds((prev) => {
            const next = new Set(prev);
            next.delete(envelopeId);
            return next;
          });
        },
      );
      finishRun(runOrg, { action: 'sendNow', entries }, outcomes);
    } finally {
      if (runningOrgRef.current === runOrg) runningOrgRef.current = null;
    }
  };

  const aiAvailability = useAiAvailability('sign', { enabled: canAskVy && expanded });
  const draftOrpc = (
    orpc as { sign?: { ai?: { draft_invite?: typeof orpc.sign.ai.draft_invite } } } | undefined
  )?.sign?.ai?.draft_invite;
  const [vyResults, setVyResults] = useState<Readonly<Record<string, ScheduledQueueVyResult>>>({});
  const [vyKey, setVyKey] = useState<string | null>(null);
  const vyMutation = useMutation(
    draftOrpc
      ? { ...draftOrpc.mutationOptions() }
      : {
          mutationFn: async (_input: SignInviteDraftInput): Promise<SignInviteDraftResult> => {
            throw new Error('sign.ai.draft_invite unavailable');
          },
        },
  );
  const keyPrefix = `${orgKey}:`;
  const pendingKey = vyMutation.isPending ? vyKey : null;
  const vyResultsForOrg = useMemo(() => {
    const map: Record<string, ScheduledQueueVyResult> = {};
    for (const [key, value] of Object.entries(vyResults)) {
      if (key.startsWith(keyPrefix)) map[key.slice(keyPrefix.length)] = value;
    }
    return map;
  }, [vyResults, keyPrefix]);
  const vy: ScheduledQueueVy | undefined =
    canAskVy && draftOrpc
      ? {
          aiStatus: aiAvailability.status,
          pendingId: pendingKey !== null && pendingKey.startsWith(keyPrefix) ? pendingKey.slice(keyPrefix.length) : null,
          results: vyResultsForOrg,
          onRequest: (row) => {
            if (vyMutation.isPending || vyRunningOrgRef.current !== null || row.confidential || !canManageRow(row)) {
              return;
            }
            const requestOrg = orgKey;
            vyRunningOrgRef.current = requestOrg;
            const primaryName = row.recipients[0]?.name;
            const resultKey = `${requestOrg}:${row.envelopeId}`;
            setVyKey(resultKey);
            vyMutation.mutate(
              {
                envelopeId: row.envelopeId,
                ...(!row.title.trim() ? { docTitle: t('untitled') } : {}),
                ...(primaryName ? { recipientName: primaryName.slice(0, 200) } : {}),
                hasPasscode: false,
                tone: 'friendly',
                language: locale,
                isReminder: false,
              },
              {
                onSuccess: (res) => {
                  if (!isStillActiveOrg(requestOrg)) return;
                  setVyResults((prev) => ({ ...prev, [resultKey]: { ai: res.ai, message: res.message } }));
                },
                onError: (err) => {
                  if (!isStillActiveOrg(requestOrg)) return;
                  toast(isConfidentialScheduledAiRefusal(err) ? t('confidentialNote') : errorMessage(err), 'error');
                },
                onSettled: () => {
                  if (vyRunningOrgRef.current === requestOrg) vyRunningOrgRef.current = null;
                },
              },
            );
          },
        }
      : undefined;

  return (
    <section
      className="mb-3 min-w-0 space-y-3 rounded-lg border border-border bg-muted/10 p-3"
      aria-labelledby={`${bodyId}-title`}
      data-testid="sign-scheduled-panel"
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
          data-testid="sign-scheduled-toggle"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? t('toggleHide') : t('toggleShow')}
        </Button>
      </div>
      {expanded ? (
        <div id={bodyId}>
          <SignScheduledQueueView
            queue={queue}
            slug={slug}
            isLoading={supported && draftsQuery.isPending}
            isError={!supported || draftsQuery.isError}
            truncated={scheduledQueueTruncated(draftsQuery.data)}
            shownCount={shownCount}
            onShowMore={() => setShownCount((count) => count + SCHEDULED_QUEUE_PAGE_SIZE)}
            canManageRow={canManageRow}
            onReschedule={
              canWriteSign
                ? (targets, sendAtIso, sendAtMs) => void runReschedule(targets, sendAtIso, sendAtMs)
                : undefined
            }
            onCancelSchedule={canWriteSign ? (targets) => void runCancel(targets) : undefined}
            onSendNow={canWriteSign ? (targets) => void runSendNow(targets) : undefined}
            pendingIds={pendingIds}
            results={results}
            lastRun={lastRun}
            selection={selection}
            onToggleSelect={
              canWriteSign ? (id) => setSelection((prev) => toggleScheduledSelection(prev, id)) : undefined
            }
            onToggleAll={
              canWriteSign ? (ids) => setSelection((prev) => toggleAllScheduledSelection(prev, ids)) : undefined
            }
            vy={vy}
            nowMs={clockMs}
          />
        </div>
      ) : null}
    </section>
  );
}
