// SPDX-License-Identifier: AGPL-3.0-only
// SOP Status Lifecycle & Review-Due Tracking controls for Notes (Wave 18A Slice 1, Refs #8532, Refs #8531;
// Wave 20 Slice 3, Refs #9020: progressive disclosure slim pill strip + Manage popover).
import { lazy, Suspense, useId, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import {
  NOTE_SOP_REVIEW_CYCLE_DAYS,
  NOTE_SOP_SIGNOFF_NOTE_MAX,
  NOTE_SOP_STATUSES,
  type NoteDocKind,
  type NoteSopStatus,
  type NoteSummary,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage } from '../../lib/api.ts';
import { formatShortSha256, needsSopReapproval } from '../../lib/note-governance.ts';
import { addDaysIsoDate } from '../../lib/note-toc.ts';
import { ErrorText } from '../ui.tsx';

const LazySopPlaybookConverterDialog = lazy(() =>
  import('./sop-playbook-converter-dialog.tsx').then((m) => ({
    default: m.SopPlaybookConverterDialog,
  })),
);

export type NoteSopUpdatePayload = {
  docKind: NoteDocKind;
  sopStatus?: NoteSopStatus | null;
  reviewDueOn?: string | null;
  signoffNote?: string | null;
};

export function NoteSopSignoffStamp({
  note,
  compact = false,
}: {
  note: Pick<NoteSummary, 'verifiedAt' | 'verifiedRevision' | 'verifiedContentSha256'>;
  compact?: boolean | undefined;
}) {
  const t = useTranslations('notes');
  const shortSha = formatShortSha256(note.verifiedContentSha256);
  if (!note.verifiedAt || note.verifiedRevision == null || shortSha === null) {
    return null;
  }

  return (
    <Badge
      variant="outline"
      data-testid="note-sop-signoff-stamp"
      data-verified-revision={String(note.verifiedRevision)}
      className={cn(
        'h-auto max-w-full gap-1 border-success/35 bg-success/10 py-0.5 font-mono text-xs whitespace-normal break-words text-success tabular-nums',
        compact && 'px-1.5 py-0',
      )}
    >
      <ProjectIcon name="check" className="size-3 shrink-0" />
      <span className="min-w-0">{t('sop.signoffStamp', { rev: String(note.verifiedRevision), sha: shortSha })}</span>
      <span className="sr-only"> ({t('sop.signoffStampTitle', { sha: note.verifiedContentSha256 ?? shortSha })})</span>
    </Badge>
  );
}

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

export function NoteSopManagePanel({
  note,
  pending,
  disabled,
  todayIso,
  onUpdateSop,
}: {
  note: Pick<NoteSummary, 'sopStatus' | 'reviewDueOn' | 'reviewOverdue'> &
    Partial<Pick<NoteSummary, 'revision' | 'verifiedAt' | 'verifiedRevision' | 'verifiedSignoffNote'>>;
  pending: boolean;
  disabled: boolean;
  todayIso: string;
  onUpdateSop: (payload: NoteSopUpdatePayload) => void;
}) {
  const t = useTranslations('notes');
  const fieldId = useId();
  const [signoffNote, setSignoffNote] = useState('');
  const [lastVerifiedAt, setLastVerifiedAt] = useState(note.verifiedAt ?? null);
  const currentVerifiedAt = note.verifiedAt ?? null;
  if (currentVerifiedAt !== lastVerifiedAt) {
    setLastVerifiedAt(currentVerifiedAt);
    if (currentVerifiedAt !== null) {
      setSignoffNote('');
    }
  }
  const busy = disabled || pending;
  const status = note.sopStatus ?? 'draft';
  const nextVerifyReviewDate =
    note.reviewDueOn && note.reviewDueOn >= todayIso ? note.reviewDueOn : addDaysIsoDate(todayIso, 180);
  const currentRevision = note.revision ?? 1;

  return (
    <div className="space-y-3 text-xs">
      <div className="space-y-1.5">
        <label htmlFor={`${fieldId}-status`} className="block font-medium text-muted-foreground">
          {t('sop.statusLabel')}
        </label>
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
          className="w-full text-xs text-foreground max-md:min-h-11"
        >
          {NOTE_SOP_STATUSES.map((st) => (
            <NativeSelectOption key={st} value={st}>
              {t(`sop.status.${st}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>

      <div className="space-y-1.5">
        <span className="block font-medium text-muted-foreground">{t('sop.reviewCycleLabel')}</span>
        <div className="flex flex-wrap items-center gap-1" role="group" aria-label={t('sop.cyclePresetsLabel')}>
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
      </div>

      <div className="space-y-1.5">
        <label htmlFor={`${fieldId}-due`} className="block font-medium text-muted-foreground">
          {t('sop.reviewDateLabel')}
        </label>
        <div className="flex flex-wrap items-center gap-1.5">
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
            className="h-7 w-auto flex-1 text-xs max-md:min-h-11"
          />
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
      </div>

      <div className="space-y-1.5 border-t border-border pt-2.5">
        <label htmlFor={`${fieldId}-signoff-note`} className="block font-medium text-muted-foreground">
          {t('sop.signoffNoteLabel')}
        </label>
        <Input
          id={`${fieldId}-signoff-note`}
          type="text"
          value={signoffNote}
          maxLength={NOTE_SOP_SIGNOFF_NOTE_MAX}
          disabled={busy}
          placeholder={t('sop.signoffNotePlaceholder')}
          aria-describedby={`${fieldId}-signoff-hint`}
          onChange={(e) => setSignoffNote(e.target.value)}
          data-testid="note-sop-signoff-note-input"
          className="h-8 text-xs max-md:min-h-11"
        />
        <p id={`${fieldId}-signoff-hint`} className="text-xs text-muted-foreground">
          {t('sop.signoffNoteHint', { rev: String(currentRevision) })}
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-border pt-2.5">
        <Button
          type="button"
          size="sm"
          variant={status !== 'active' || note.reviewOverdue ? 'default' : 'outline'}
          loading={pending}
          disabled={busy}
          onClick={() => {
            const trimmed = signoffNote.trim();
            onUpdateSop({
              docKind: 'sop',
              sopStatus: 'active',
              reviewDueOn: nextVerifyReviewDate,
              signoffNote: trimmed.length > 0 ? trimmed : null,
            });
          }}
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
    </div>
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
  defaultManageOpen = false,
  noteId,
  noteTitle,
  slug,
  projectsEnabled = false,
  canConvertToPlaybook = false,
  isOrgManager = false,
}: {
  note: Pick<
    NoteSummary,
    'docKind' | 'sopStatus' | 'reviewDueOn' | 'verifiedBy' | 'verifiedByName' | 'verifiedAt' | 'reviewOverdue'
  > &
    Partial<Pick<NoteSummary, 'revision' | 'verifiedRevision' | 'verifiedContentSha256' | 'verifiedSignoffNote' | 'deletedAt'>>;
  canManageSop: boolean;
  pending: boolean;
  disabled: boolean;
  error?: unknown;
  todayIso: string;
  onUpdateSop: (payload: NoteSopUpdatePayload) => void;
  readReceiptSlot?: ReactNode | undefined;
  defaultManageOpen?: boolean | undefined;
  noteId?: string | undefined;
  noteTitle?: string | undefined;
  slug?: string | undefined;
  projectsEnabled?: boolean | undefined;
  canConvertToPlaybook?: boolean | undefined;
  isOrgManager?: boolean | undefined;
}) {
  const t = useTranslations('notes');
  const f = useFormat();
  const [manageOpen, setManageOpen] = useState(defaultManageOpen);
  const [converterOpen, setConverterOpen] = useState(false);
  const busy = disabled || pending;
  const showConvertCta = Boolean(canConvertToPlaybook && projectsEnabled && noteId && slug);
  const reapprovalNeeded = needsSopReapproval({
    docKind: note.docKind,
    sopStatus: note.sopStatus,
    verifiedAt: note.verifiedAt,
    deletedAt: note.deletedAt ?? null,
  });
  const currentRevision = note.revision ?? 1;
  const nextVerifyReviewDate =
    note.reviewDueOn && note.reviewDueOn >= todayIso ? note.reviewDueOn : addDaysIsoDate(todayIso, 180);
  const showQuickSignoffCta =
    canManageSop &&
    note.sopStatus !== 'archived' &&
    (reapprovalNeeded || note.sopStatus !== 'active' || Boolean(note.reviewOverdue) || !note.verifiedAt);

  if (note.docKind !== 'sop') {
    return null;
  }

  return (
    <section
      aria-label={t('sop.barLabel')}
      data-testid="note-sop-control-bar"
      className={cn(
        'flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-1.5 text-xs',
        note.reviewOverdue
          ? 'border-warning/40 bg-warning/10'
          : reapprovalNeeded
            ? 'border-warning/50 bg-muted/25'
            : 'border-border/80 bg-muted/25',
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5">
        <NoteSopBadge note={note} />
        {reapprovalNeeded && (
          <Badge
            variant="outline"
            className="gap-1 border-warning/50 bg-background text-foreground"
            data-testid="note-sop-needs-reapproval-badge"
          >
            <ProjectIcon name="alertTriangle" className="size-3 shrink-0 text-warning" />
            <span>{t('sop.needsReapproval')}</span>
          </Badge>
        )}
        <NoteSopSignoffStamp note={note} />
        {note.verifiedAt && (
          <span className="text-subtle-foreground" data-testid="note-sop-verified-meta">
            {note.verifiedByName
              ? t('sop.verifiedBy', { name: note.verifiedByName, date: f.date(note.verifiedAt) })
              : t('sop.verifiedOn', { date: f.date(note.verifiedAt) })}
          </span>
        )}
        {note.verifiedAt && note.verifiedSignoffNote && (
          <span
            className="max-w-xs truncate text-muted-foreground"
            data-testid="note-sop-signoff-note"
          >
            {note.verifiedSignoffNote}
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
        {readReceiptSlot}
      </div>

      {(showQuickSignoffCta || showConvertCta || canManageSop) && (
        <div className="flex flex-wrap items-center gap-1.5">
          {showQuickSignoffCta && (
            <Button
              type="button"
              size="xs"
              variant={reapprovalNeeded || note.reviewOverdue ? 'default' : 'outline'}
              loading={pending}
              disabled={busy}
              onClick={() =>
                onUpdateSop({
                  docKind: 'sop',
                  sopStatus: 'active',
                  reviewDueOn: nextVerifyReviewDate,
                })
              }
              className="shrink-0 gap-1 rounded-full max-md:min-h-11"
              data-testid="note-sop-quick-signoff-btn"
            >
              <ProjectIcon name="check" className="size-3.5" />
              <span>{t('sop.signoffRevButton', { rev: String(currentRevision) })}</span>
            </Button>
          )}
          {showConvertCta && (
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => setConverterOpen(true)}
              className="shrink-0 gap-1 rounded-full max-md:min-h-11"
              data-testid="note-sop-convert-playbook-btn"
            >
              <ProjectIcon name="checklist" className="size-3.5" />
              <span>{t('sop.convertToPlaybookButton')}</span>
            </Button>
          )}

          {canManageSop && (
            <Popover open={manageOpen} onOpenChange={setManageOpen}>
              <PopoverTrigger
                render={
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    className="shrink-0 gap-1 rounded-full max-md:min-h-11"
                    data-testid="note-sop-manage-trigger"
                  />
                }
              >
                <span>{t('sop.manageButton')}</span>
                <ProjectIcon name="arrowDown" className="size-3" />
              </PopoverTrigger>
              <PopoverContent align="end" className="w-80 space-y-2.5 p-3" data-testid="note-sop-manage-popover">
                <PopoverTitle className="text-xs font-semibold text-foreground">{t('sop.manageLabel')}</PopoverTitle>
                <NoteSopManagePanel
                  note={note}
                  pending={pending}
                  disabled={disabled}
                  todayIso={todayIso}
                  onUpdateSop={onUpdateSop}
                />
              </PopoverContent>
            </Popover>
          )}
        </div>
      )}

      {converterOpen && showConvertCta && noteId && slug && (
        <Suspense fallback={null}>
          <LazySopPlaybookConverterDialog
            open={converterOpen}
            onOpenChange={setConverterOpen}
            slug={slug}
            noteId={noteId}
            noteTitle={noteTitle ?? ''}
            todayIso={todayIso}
            isOrgManager={isOrgManager}
          />
        </Suspense>
      )}

      {error ? (
        <div className="w-full">
          <ErrorText>{errorMessage(error)}</ErrorText>
        </div>
      ) : null}
    </section>
  );
}
