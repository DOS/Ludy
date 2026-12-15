// SPDX-License-Identifier: AGPL-3.0-only
// SOP Status Lifecycle & Review-Due Tracking controls for Notes (Wave 18A Slice 1, Refs #8532, Refs #8531).
import { useId, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import {
  NOTE_SOP_REVIEW_CYCLE_DAYS,
  NOTE_SOP_STATUSES,
  type NoteDocKind,
  type NoteSopStatus,
  type NoteSummary,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage } from '../../lib/api.ts';
import { addDaysIsoDate } from '../../lib/note-toc.ts';
import { ErrorText } from '../ui.tsx';

export type NoteSopUpdatePayload = {
  docKind: NoteDocKind;
  sopStatus?: NoteSopStatus | null;
  reviewDueOn?: string | null;
};

export function NoteSopBadge({
  note,
}: {
  note: Pick<NoteSummary, 'docKind' | 'sopStatus' | 'reviewOverdue'>;
}) {
  const t = useTranslations('notes');
  if (note.docKind !== 'sop') return null;

  if (note.reviewOverdue) {
    return (
      <Badge variant="warning" className="gap-1" data-testid="note-sop-status-badge" data-sop-state="review_due">
        <ProjectIcon name="alertTriangle" className="size-3" />
        <span>{t('sop.status.reviewDue')}</span>
      </Badge>
    );
  }

  const status = note.sopStatus ?? 'draft';
  const variant = status === 'active' ? 'default' : 'outline';
  return (
    <Badge variant={variant} className="gap-1" data-testid="note-sop-status-badge" data-sop-state={status}>
      <span>{t(`sop.badge.${status}`)}</span>
    </Badge>
  );
}

export function NoteSopControlBar({
  note,
  canManageSop,
  pending,
  disabled,
  error,
  todayIso,
  onUpdateSop,
  readReceiptSlot,
}: {
  note: Pick<
    NoteSummary,
    'docKind' | 'sopStatus' | 'reviewDueOn' | 'verifiedBy' | 'verifiedByName' | 'verifiedAt' | 'reviewOverdue'
  >;
  canManageSop: boolean;
  pending: boolean;
  disabled: boolean;
  error?: unknown;
  todayIso: string;
  onUpdateSop: (payload: NoteSopUpdatePayload) => void;
  readReceiptSlot?: ReactNode | undefined;
}) {
  const t = useTranslations('notes');
  const f = useFormat();
  const fieldId = useId();
  const isSop = note.docKind === 'sop';
  const busy = disabled || pending;

  if (!isSop) {
    if (!canManageSop) return null;
    return (
      <div className="flex flex-wrap items-center gap-2" data-testid="note-sop-promote-bar">
        <Button
          type="button"
          size="sm"
          variant="outline"
          loading={pending}
          disabled={busy}
          onClick={() => onUpdateSop({ docKind: 'sop', sopStatus: 'draft' })}
          className="max-md:min-h-11"
          data-testid="note-sop-promote-btn"
        >
          <ProjectIcon name="check" className="size-3.5" />
          <span>{t('sop.promoteButton')}</span>
        </Button>
        {error ? <ErrorText>{errorMessage(error)}</ErrorText> : null}
      </div>
    );
  }

  const status = note.sopStatus ?? 'draft';
  const nextVerifyReviewDate =
    note.reviewDueOn && note.reviewDueOn >= todayIso ? note.reviewDueOn : addDaysIsoDate(todayIso, 180);

  return (
    <section
      aria-label={t('sop.barLabel')}
      data-testid="note-sop-control-bar"
      className={
        note.reviewOverdue
          ? 'space-y-2.5 rounded-lg border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-xs'
          : 'space-y-2.5 rounded-lg border border-border bg-muted/30 px-3.5 py-2.5 text-xs'
      }
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <NoteSopBadge note={note} />
          {note.verifiedAt && (
            <span className="text-subtle-foreground" data-testid="note-sop-verified-meta">
              {note.verifiedByName
                ? t('sop.verifiedBy', { name: note.verifiedByName, date: f.date(note.verifiedAt) })
                : t('sop.verifiedOn', { date: f.date(note.verifiedAt) })}
            </span>
          )}
          {note.reviewDueOn && (
            <span
              className={note.reviewOverdue ? 'font-medium text-warning' : 'text-subtle-foreground'}
              data-testid="note-sop-review-due"
            >
              {note.reviewOverdue
                ? t('sop.reviewOverdueOn', { date: f.date(note.reviewDueOn) })
                : t('sop.reviewDueOn', { date: f.date(note.reviewDueOn) })}
            </span>
          )}
        </div>

        {canManageSop && (
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant={status !== 'active' || note.reviewOverdue ? 'default' : 'outline'}
              loading={pending}
              disabled={busy}
              onClick={() =>
                onUpdateSop({
                  docKind: 'sop',
                  sopStatus: 'active',
                  reviewDueOn: nextVerifyReviewDate,
                })
              }
              className="max-md:min-h-11"
              data-testid="note-sop-verify-btn"
            >
              <ProjectIcon name="check" className="size-3.5" />
              <span>{t('sop.verifyButton')}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => onUpdateSop({ docKind: 'note', sopStatus: null, reviewDueOn: null })}
              className="max-md:min-h-11"
              data-testid="note-sop-demote-btn"
            >
              {t('sop.demoteButton')}
            </Button>
          </div>
        )}
      </div>

      {canManageSop && (
        <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2">
          <label htmlFor={`${fieldId}-status`} className="inline-flex items-center gap-1.5 text-muted-foreground">
            <span>{t('sop.statusLabel')}</span>
            <NativeSelect
              id={`${fieldId}-status`}
              size="sm"
              value={status}
              disabled={busy}
              onChange={(e) =>
                onUpdateSop({
                  docKind: 'sop',
                  sopStatus: e.target.value as NoteSopStatus,
                })
              }
              data-testid="note-sop-status-select"
              className="text-xs text-foreground"
            >
              {NOTE_SOP_STATUSES.map((st) => (
                <NativeSelectOption key={st} value={st}>
                  {t(`sop.status.${st}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </label>

          <div className="flex flex-wrap items-center gap-1" role="group" aria-label={t('sop.cyclePresetsLabel')}>
            <span className="text-muted-foreground">{t('sop.reviewCycleLabel')}</span>
            {NOTE_SOP_REVIEW_CYCLE_DAYS.map((days) => (
              <Button
                key={days}
                type="button"
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  onUpdateSop({
                    docKind: 'sop',
                    reviewDueOn: addDaysIsoDate(todayIso, days),
                  })
                }
                className="max-md:min-h-11"
                data-testid={`note-sop-cycle-${days}`}
              >
                {t('sop.cycleDays', { days: String(days) })}
              </Button>
            ))}
          </div>

          <label htmlFor={`${fieldId}-due`} className="inline-flex items-center gap-1.5 text-muted-foreground">
            <span className="sr-only">{t('sop.reviewDateLabel')}</span>
            <Input
              id={`${fieldId}-due`}
              type="date"
              value={note.reviewDueOn ?? ''}
              disabled={busy}
              aria-label={t('sop.reviewDateLabel')}
              onChange={(e) =>
                onUpdateSop({
                  docKind: 'sop',
                  reviewDueOn: e.target.value ? e.target.value : null,
                })
              }
              data-testid="note-sop-review-date-input"
              className="h-7 w-auto text-xs max-md:min-h-11"
            />
          </label>

          {note.reviewDueOn && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => onUpdateSop({ docKind: 'sop', reviewDueOn: null })}
              className="max-md:min-h-11"
              data-testid="note-sop-clear-due-btn"
            >
              {t('sop.clearDate')}
            </Button>
          )}
        </div>
      )}

      {readReceiptSlot}

      {error ? <ErrorText>{errorMessage(error)}</ErrorText> : null}
    </section>
  );
}
