// SPDX-License-Identifier: AGPL-3.0-only
// Wiki & SOP Governance Table View, inline SOP verification, sub-page creation, and CSV export
// for Notes (Wave 19B Slice 3, Refs #8780, Refs #8774).
import { useMutation, useQuery } from '@tanstack/react-query';
import { type ReactNode, useId, useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { NoteInstallSopPackResult, NoteListView, NoteSopGovernanceItem, NoteSummary } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { StatCard } from '@ludy/ui/components/stat-card';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { clientForOrg, errorMessage, orpc } from '../../lib/api.ts';
import {
  GOVERNANCE_STATUS_FILTERS,
  buildGovernanceCsv,
  buildGovernanceRows,
  canAddGovernanceSubpage,
  canManageGovernanceSop,
  computeGovernanceStats,
  filterAndSortGovernanceNotes,
  governanceCsvFilename,
  isGovernanceEligibleNote,
  lookupNoteMeta,
  needsSopReapproval,
  type GovernanceRow,
  type GovernanceStatusFilter,
  type NoteAckSummary,
  type NoteLookup,
} from '../../lib/note-governance.ts';
import { addDaysIsoDate } from '../../lib/note-toc.ts';
import { listOfNote } from '../../lib/notes.ts';
import { saveText } from '../../lib/notes-export.ts';
import { toast } from '../../lib/toast.ts';
import { refreshNotes } from '../notes-panel.tsx';
import { Empty, ErrorText, ListSkeleton, LoadError } from '../ui.tsx';
import { NoteSopBadge, NoteSopSignoffStamp } from './note-sop-controls.tsx';
import { SopOnboardingPacksPanel } from './sop-onboarding-packs-panel.tsx';
import { SopPackInstallerDialog } from './sop-pack-installer-dialog.tsx';

export interface NoteGovernanceTableProps {
  slug: string;
  notes: readonly NoteSummary[];
  role: string | undefined;
  todayIso: string;
  isLoading?: boolean | undefined;
  error?: unknown;
  onRetry?: (() => void) | undefined;
  isFetching?: boolean | undefined;
  actionError?: unknown;
  verifyingNoteId?: string | null | undefined;
  creatingSubpageForId?: string | null | undefined;
  onOpenNote: (note: NoteSummary) => void;
  onVerifySop?: ((note: NoteSummary) => void) | undefined;
  onCreateSubpage?: ((note: NoteSummary) => void) | undefined;
  onCreateNote?: (() => void) | undefined;
  onSopPackInstalled?: ((result: NoteInstallSopPackResult) => void) | undefined;
  onSwitchToDocuments?: (() => void) | undefined;
  onExportCsv?: ((csv: string, filename: string, rowCount: number) => void) | undefined;
  ackSummaryByNoteId?: NoteLookup<NoteAckSummary> | undefined;
  openCommentCountByNoteId?: NoteLookup<number> | undefined;
}

/** Maps batched `notes.sop.governance_list` items into lookup maps consumed by `NoteGovernanceTable`. */
export function mapGovernanceListToLookups(items: readonly NoteSopGovernanceItem[]): {
  ackSummaryByNoteId: Map<string, NoteAckSummary>;
  openCommentCountByNoteId: Map<string, number>;
} {
  const ackSummaryByNoteId = new Map<string, NoteAckSummary>();
  const openCommentCountByNoteId = new Map<string, number>();

  for (const item of items) {
    openCommentCountByNoteId.set(item.noteId, item.openCommentCount);
    if (
      item.ackTotalMembers > 0 &&
      (item.myAckStatus !== 'na' || item.ackCurrentCount > 0 || item.ackOutdatedCount > 0)
    ) {
      ackSummaryByNoteId.set(item.noteId, {
        ackedCount: item.ackCurrentCount,
        targetCount: item.ackTotalMembers,
        needsMyAck: item.myAckStatus === 'pending' || item.myAckStatus === 'outdated',
      });
    }
  }

  return { ackSummaryByNoteId, openCommentCountByNoteId };
}

function ackProgressPercent(ack: NoteAckSummary): number {
  if (ack.targetCount <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((ack.ackedCount / ack.targetCount) * 100)));
}

function buildNoteDocumentHref(slug: string, note: NoteSummary): string {
  const targetList: NoteListView = listOfNote(note, undefined);
  return `/${encodeURIComponent(slug)}/notes?list=${encodeURIComponent(targetList)}&note=${encodeURIComponent(note.id)}`;
}

function shouldShowVerifyButton(row: GovernanceRow, role: string | undefined): boolean {
  if (row.note.docKind !== 'sop') return false;
  if (!canManageGovernanceSop(row.note, role)) return false;
  const status = row.note.sopStatus ?? 'draft';
  return status !== 'active' || row.isOverdue || !row.note.verifiedAt;
}

export function NoteGovernanceTable({
  slug,
  notes,
  role,
  todayIso,
  isLoading = false,
  error,
  onRetry,
  isFetching = false,
  actionError,
  verifyingNoteId = null,
  creatingSubpageForId = null,
  onOpenNote,
  onVerifySop,
  onCreateSubpage,
  onCreateNote,
  onSopPackInstalled,
  onSwitchToDocuments,
  onExportCsv,
  ackSummaryByNoteId,
  openCommentCountByNoteId,
}: NoteGovernanceTableProps) {
  const t = useTranslations('notes');
  const locale = useLocale();
  const f = useFormat();
  const searchInputId = useId();
  const rootOnlyId = useId();

  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<GovernanceStatusFilter>('all');
  const [rootOnly, setRootOnly] = useState(false);
  const [needsMyAckOnly, setNeedsMyAckOnly] = useState(false);
  const [packDialogOpen, setPackDialogOpen] = useState(false);

  const showAckColumn = ackSummaryByNoteId !== undefined;
  const showCommentsColumn = openCommentCountByNoteId !== undefined;
  const writer = role !== undefined && role !== 'viewer';

  const stats = useMemo(() => computeGovernanceStats(notes, todayIso), [notes, todayIso]);
  const totalEligibleCount = useMemo(
    () => notes.reduce((acc, note) => acc + (isGovernanceEligibleNote(note) ? 1 : 0), 0),
    [notes],
  );
  const needsMyAckCount = useMemo(() => {
    if (!ackSummaryByNoteId) return 0;
    let count = 0;
    for (const note of notes) {
      if (!isGovernanceEligibleNote(note)) continue;
      if (lookupNoteMeta(ackSummaryByNoteId, note.id)?.needsMyAck) {
        count += 1;
      }
    }
    return count;
  }, [notes, ackSummaryByNoteId]);

  const filteredNotes = useMemo(
    () =>
      filterAndSortGovernanceNotes(notes, {
        query,
        status: statusFilter,
        rootOnly,
        needsMyAckOnly: showAckColumn ? needsMyAckOnly : false,
        ackSummaryByNoteId,
        todayIso,
      }),
    [notes, query, statusFilter, rootOnly, showAckColumn, needsMyAckOnly, ackSummaryByNoteId, todayIso],
  );

  const rows = useMemo(
    () =>
      buildGovernanceRows(filteredNotes, notes, {
        todayIso,
        ackSummaryByNoteId,
        openCommentCountByNoteId,
      }),
    [filteredNotes, notes, todayIso, ackSummaryByNoteId, openCommentCountByNoteId],
  );

  const hasActiveFilters =
    query.trim() !== '' || statusFilter !== 'all' || rootOnly || (showAckColumn && needsMyAckOnly);

  const handleResetFilters = () => {
    setQuery('');
    setStatusFilter('all');
    setRootOnly(false);
    setNeedsMyAckOnly(false);
  };

  const handleToggleKpi = (target: GovernanceStatusFilter) => {
    if (target === 'all') {
      setStatusFilter('all');
      return;
    }
    setStatusFilter((prev) => (prev === target ? 'all' : target));
  };

  const handleExportCsv = () => {
    if (rows.length === 0) return;
    const csv = buildGovernanceCsv(rows, locale);
    const filename = governanceCsvFilename(slug, todayIso);
    if (onExportCsv) {
      onExportCsv(csv, filename, rows.length);
    } else {
      saveText(filename, csv, 'text/csv;charset=utf-8');
    }
    toast(t('governance.exportCsvDone', { count: String(rows.length) }), 'success');
  };

  const handleOpenLinkClick = (event: React.MouseEvent<HTMLAnchorElement>, note: NoteSummary) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
    event.preventDefault();
    onOpenNote(note);
  };

  return (
    <section
      aria-label={t('governance.sectionLabel')}
      data-testid="notes-governance-view"
      className="mx-auto w-full max-w-7xl space-y-4 px-4 py-5 md:px-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <h2 className="text-base font-semibold tracking-tight text-foreground">{t('governance.heading')}</h2>
          <p className="text-xs text-muted-foreground">{t('governance.subtitle')}</p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={rows.length === 0}
          onClick={handleExportCsv}
          data-testid="governance-export-csv-btn"
          className="shrink-0 max-md:min-h-11"
        >
          <ProjectIcon name="download" className="size-3.5" />
          <span>{t('governance.exportCsv')}</span>
        </Button>
      </div>

      <div
        role="group"
        aria-label={t('governance.kpisLabel')}
        data-testid="notes-governance-kpis"
        className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-5"
      >
        <StatCard
          density="compact"
          label={t('governance.kpi.total')}
          value={stats.totalSops}
          active={statusFilter === 'all'}
          onClick={() => handleToggleKpi('all')}
          data-testid="governance-kpi-total"
        />
        <StatCard
          density="compact"
          label={t('governance.kpi.active')}
          value={stats.activeSops}
          active={statusFilter === 'active'}
          onClick={() => handleToggleKpi('active')}
          data-testid="governance-kpi-active"
        />
        <StatCard
          density="compact"
          label={t('governance.kpi.overdue')}
          value={
            <span className={stats.overdueReviewCount > 0 ? 'text-warning' : undefined}>
              {stats.overdueReviewCount}
            </span>
          }
          active={statusFilter === 'review_due'}
          onClick={() => handleToggleKpi('review_due')}
          className={stats.overdueReviewCount > 0 ? 'border-warning/40' : undefined}
          data-testid="governance-kpi-overdue"
        />
        <StatCard
          density="compact"
          label={t('governance.kpi.draft')}
          value={stats.draftSops}
          active={statusFilter === 'draft'}
          onClick={() => handleToggleKpi('draft')}
          data-testid="governance-kpi-draft"
        />
        <StatCard
          density="compact"
          label={t('governance.kpi.wiki')}
          value={stats.wikiCount}
          active={statusFilter === 'wiki'}
          onClick={() => handleToggleKpi('wiki')}
          data-testid="governance-kpi-wiki"
        />
      </div>

      <div
        data-testid="notes-governance-filters"
        className="flex flex-col gap-3 rounded-xl border border-border bg-card p-3"
      >
        <div className="flex flex-col gap-2.5 md:flex-row md:items-center md:justify-between">
          <div className="w-full md:max-w-xs">
            <label htmlFor={searchInputId} className="sr-only">
              {t('governance.searchLabel')}
            </label>
            <Input
              id={searchInputId}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('governance.searchPlaceholder')}
              data-testid="governance-search-input"
              className="max-md:min-h-11"
            />
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <label
              htmlFor={rootOnlyId}
              className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs font-medium text-foreground md:min-h-8"
            >
              <Checkbox
                id={rootOnlyId}
                checked={rootOnly}
                onCheckedChange={(checked) => setRootOnly(checked === true)}
                data-testid="governance-root-only"
              />
              <span>{t('governance.rootOnly')}</span>
            </label>
          </div>
        </div>

        <div
          role="group"
          aria-label={t('governance.filterGroupLabel')}
          className="flex flex-wrap items-center gap-1.5"
        >
          {GOVERNANCE_STATUS_FILTERS.map((key) => {
            const active = statusFilter === key;
            return (
              <Button
                key={key}
                type="button"
                size="xs"
                variant={active ? 'default' : 'outline'}
                aria-pressed={active}
                onClick={() => setStatusFilter(key)}
                data-testid={`governance-filter-${key}`}
                className="rounded-full max-md:min-h-11"
              >
                {t(`governance.filters.${key}`)}
              </Button>
            );
          })}
          {showAckColumn && (
            <Button
              type="button"
              size="xs"
              variant={needsMyAckOnly ? 'default' : 'outline'}
              aria-pressed={needsMyAckOnly}
              onClick={() => setNeedsMyAckOnly((prev) => !prev)}
              data-testid="governance-needs-ack-only"
              className="gap-1 rounded-full max-md:min-h-11"
            >
              <span>{t('governance.needsMyAckOnly')}</span>
              {needsMyAckCount > 0 && (
                <span className="tabular-nums opacity-85">({needsMyAckCount})</span>
              )}
            </Button>
          )}
          {hasActiveFilters && (
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={handleResetFilters}
              data-testid="governance-reset-filters-btn"
              className="max-md:min-h-11"
            >
              {t('governance.resetFilters')}
            </Button>
          )}
        </div>
      </div>

      {actionError ? <ErrorText>{errorMessage(actionError)}</ErrorText> : null}

      {error ? (
        <LoadError error={error} refetch={onRetry ?? (() => undefined)} isFetching={isFetching} />
      ) : isLoading && notes.length === 0 ? (
        <ListSkeleton />
      ) : totalEligibleCount === 0 ? (
        <div data-testid="governance-empty-state">
          <Empty
            title={t('governance.empty.title')}
            hint={t('governance.empty.hint')}
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                {writer && (
                  <Button
                    type="button"
                    size="sm"
                    onClick={() => setPackDialogOpen(true)}
                    data-testid="governance-empty-install-sop-pack-btn"
                    className="max-md:min-h-11"
                  >
                    {t('governance.empty.installSopPack')}
                  </Button>
                )}
                {onSwitchToDocuments && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={onSwitchToDocuments}
                    data-testid="governance-empty-open-docs-btn"
                    className="max-md:min-h-11"
                  >
                    {t('governance.empty.openDocuments')}
                  </Button>
                )}
                {writer && onCreateNote && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={onCreateNote}
                    data-testid="governance-empty-create-note-btn"
                    className="max-md:min-h-11"
                  >
                    {t('governance.empty.createNote')}
                  </Button>
                )}
              </div>
            }
          />
        </div>
      ) : rows.length === 0 ? (
        <div data-testid="governance-filter-empty">
          <Empty
            compact
            title={t('governance.filterEmpty.title')}
            hint={t('governance.filterEmpty.hint')}
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={handleResetFilters}
                data-testid="governance-filter-empty-reset-btn"
                className="max-md:min-h-11"
              >
                {t('governance.resetFilters')}
              </Button>
            }
          />
        </div>
      ) : (
        <>
          <div className="hidden overflow-hidden rounded-xl border border-border bg-card md:block" data-testid="governance-table">
            <Table>
              <TableCaption className="sr-only">{t('governance.tableCaption')}</TableCaption>
              <TableHeader className="bg-muted/40">
                <TableRow>
                  <TableHead>{t('governance.columns.title')}</TableHead>
                  <TableHead>{t('governance.columns.status')}</TableHead>
                  <TableHead>{t('governance.columns.reviewDue')}</TableHead>
                  <TableHead>{t('governance.columns.verifiedBy')}</TableHead>
                  <TableHead>{t('governance.columns.updatedAt')}</TableHead>
                  {showAckColumn && <TableHead>{t('governance.columns.readReceipts')}</TableHead>}
                  {showCommentsColumn && <TableHead>{t('governance.columns.openComments')}</TableHead>}
                  <TableHead className="text-right">{t('governance.columns.actions')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((row) => {
                  const { note } = row;
                  const canVerify = Boolean(onVerifySop) && shouldShowVerifyButton(row, role);
                  const canSubpage = Boolean(onCreateSubpage) && canAddGovernanceSubpage(note, role);
                  const isVerifying = verifyingNoteId === note.id;
                  const isCreatingSub = creatingSubpageForId === note.id;
                  const openHref = buildNoteDocumentHref(slug, note);

                  return (
                    <TableRow
                      key={note.id}
                      data-testid={`governance-row-${note.id}`}
                      data-overdue={row.isOverdue ? 'true' : 'false'}
                      className={cn(row.isOverdue && 'bg-warning/5 hover:bg-warning/10')}
                    >
                      <TableCell className="max-w-xs whitespace-normal">
                        <div className="min-w-0 space-y-1">
                          {row.parentPath && (
                            <p
                              className="truncate text-xs text-muted-foreground"
                              data-testid={`governance-parent-path-${note.id}`}
                            >
                              {row.parentPath}
                            </p>
                          )}
                          <div className="flex flex-wrap items-center gap-1.5">
                            <a
                              href={openHref}
                              onClick={(e) => handleOpenLinkClick(e, note)}
                              className="font-medium text-foreground hover:text-link hover:underline focus-visible:rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                            >
                              {note.title}
                            </a>
                            {row.subpageCount > 0 && (
                              <Badge
                                variant="outline"
                                className="tabular-nums"
                                data-testid={`governance-subpages-badge-${note.id}`}
                              >
                                {t('wiki.subpagesCount', { count: String(row.subpageCount) })}
                              </Badge>
                            )}
                            {row.isWiki && (
                              <Badge variant="secondary" data-testid={`governance-wiki-badge-${note.id}`}>
                                {t('governance.wikiKindBadge')}
                              </Badge>
                            )}
                          </div>
                        </div>
                      </TableCell>

                      <TableCell>
                        {note.docKind === 'sop' ? (
                          <NoteSopBadge note={{ ...note, reviewOverdue: row.isOverdue }} />
                        ) : (
                          <Badge variant="outline">{t('governance.wikiKindBadge')}</Badge>
                        )}
                      </TableCell>

                      <TableCell className="tabular-nums">
                        {note.reviewDueOn ? (
                          <span
                            className={cn(
                              'inline-flex items-center gap-1 text-xs',
                              row.isOverdue ? 'font-medium text-warning' : 'text-foreground',
                            )}
                            data-testid={`governance-review-due-${note.id}`}
                          >
                            {row.isOverdue && <ProjectIcon name="alertTriangle" className="size-3.5 shrink-0" />}
                            <span>{f.date(note.reviewDueOn)}</span>
                          </span>
                        ) : (
                          <span className="text-xs text-muted-foreground">{t('governance.noReviewDue')}</span>
                        )}
                      </TableCell>

                      <TableCell className="whitespace-normal">
                        {note.verifiedAt ? (
                          <div className="space-y-1 text-xs">
                            {note.verifiedByName && <p className="font-medium text-foreground">{note.verifiedByName}</p>}
                            <p className="text-muted-foreground tabular-nums">{f.date(note.verifiedAt)}</p>
                            <NoteSopSignoffStamp note={note} compact />
                            {note.verifiedSignoffNote && (
                              <p
                                className="line-clamp-2 max-w-[220px] text-xs text-muted-foreground"
                                data-testid={`governance-signoff-note-${note.id}`}
                              >
                                {note.verifiedSignoffNote}
                              </p>
                            )}
                          </div>
                        ) : needsSopReapproval(note) ? (
                          <Badge
                            variant="outline"
                            className="gap-1 border-warning/50 bg-background text-foreground"
                            data-testid={`governance-needs-reapproval-${note.id}`}
                          >
                            <ProjectIcon name="alertTriangle" className="size-3 shrink-0 text-warning" />
                            <span>{t('sop.needsReapproval')}</span>
                          </Badge>
                        ) : (
                          <span className="text-xs text-muted-foreground">{t('governance.unverified')}</span>
                        )}
                      </TableCell>

                      <TableCell className="whitespace-normal">
                        <div className="space-y-0.5 text-xs">
                          <p className="text-foreground tabular-nums">{f.date(note.updatedAt)}</p>
                          {note.lastEditedByName && (
                            <p className="truncate text-muted-foreground">{note.lastEditedByName}</p>
                          )}
                        </div>
                      </TableCell>

                      {showAckColumn && (
                        <TableCell className="tabular-nums" data-testid={`governance-ack-${note.id}`}>
                          {row.ackSummary ? (
                            <div className="space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="text-xs font-medium text-foreground">
                                  {t('governance.ackCount', {
                                    acked: String(row.ackSummary.ackedCount),
                                    total: String(row.ackSummary.targetCount),
                                  })}
                                </span>
                                {row.ackSummary.needsMyAck && (
                                  <Badge variant="warning">{t('governance.ackPendingBadge')}</Badge>
                                )}
                              </div>
                              <div className="h-1.5 w-20 overflow-hidden rounded-full bg-muted" aria-hidden="true">
                                <div
                                  className={
                                    ackProgressPercent(row.ackSummary) === 100
                                      ? 'h-full bg-success'
                                      : 'h-full bg-primary'
                                  }
                                  style={{ width: `${ackProgressPercent(row.ackSummary)}%` }}
                                />
                              </div>
                            </div>
                          ) : (
                            <span className="text-xs text-muted-foreground">-</span>
                          )}
                        </TableCell>
                      )}

                      {showCommentsColumn && (
                        <TableCell className="tabular-nums" data-testid={`governance-comments-${note.id}`}>
                          {row.openCommentCount && row.openCommentCount > 0 ? (
                            <Badge variant="brand" className="tabular-nums">
                              {t('governance.openCommentsCount', { count: String(row.openCommentCount) })}
                            </Badge>
                          ) : (
                            <span className="text-xs text-muted-foreground">{t('governance.noOpenComments')}</span>
                          )}
                        </TableCell>
                      )}

                      <TableCell className="text-right">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                          {canVerify && onVerifySop && (
                            <Button
                              type="button"
                              size="xs"
                              variant={row.isOverdue ? 'default' : 'outline'}
                              loading={isVerifying}
                              disabled={verifyingNoteId !== null || creatingSubpageForId !== null}
                              aria-label={t('governance.actions.signoffRevAria', {
                                rev: String(note.revision),
                                title: note.title,
                              })}
                              onClick={() => onVerifySop(note)}
                              data-testid={`governance-verify-${note.id}`}
                            >
                              <ProjectIcon name="check" className="size-3" />
                              <span>{t('sop.signoffRevButton', { rev: String(note.revision) })}</span>
                            </Button>
                          )}
                          <a
                            href={openHref}
                            onClick={(e) => handleOpenLinkClick(e, note)}
                            aria-label={t('governance.actions.openAria', { title: note.title })}
                            data-testid={`governance-open-${note.id}`}
                            className={buttonVariants({ variant: 'outline', size: 'xs' })}
                          >
                            {t('governance.actions.open')}
                          </a>
                          {canSubpage && onCreateSubpage && (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              loading={isCreatingSub}
                              disabled={verifyingNoteId !== null || creatingSubpageForId !== null}
                              aria-label={t('governance.actions.addSubpageAria', { title: note.title })}
                              onClick={() => onCreateSubpage(note)}
                              data-testid={`governance-subpage-${note.id}`}
                            >
                              {t('governance.actions.addSubpage')}
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>

          <div className="space-y-3 md:hidden" data-testid="governance-mobile-list">
            {rows.map((row) => {
              const { note } = row;
              const canVerify = Boolean(onVerifySop) && shouldShowVerifyButton(row, role);
              const canSubpage = Boolean(onCreateSubpage) && canAddGovernanceSubpage(note, role);
              const isVerifying = verifyingNoteId === note.id;
              const isCreatingSub = creatingSubpageForId === note.id;
              const openHref = buildNoteDocumentHref(slug, note);

              return (
                <article
                  key={note.id}
                  data-testid={`governance-card-${note.id}`}
                  data-overdue={row.isOverdue ? 'true' : 'false'}
                  className={cn(
                    'space-y-3 rounded-xl border bg-card p-3.5 text-card-foreground',
                    row.isOverdue ? 'border-warning/40 bg-warning/5' : 'border-border',
                  )}
                >
                  <div className="space-y-1">
                    {row.parentPath && (
                      <p className="truncate text-xs text-muted-foreground">{row.parentPath}</p>
                    )}
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h3 className="text-sm font-semibold text-foreground">{note.title}</h3>
                      {row.subpageCount > 0 && (
                        <Badge variant="outline" className="tabular-nums">
                          {t('wiki.subpagesCount', { count: String(row.subpageCount) })}
                        </Badge>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {note.docKind === 'sop' ? (
                        <NoteSopBadge note={{ ...note, reviewOverdue: row.isOverdue }} />
                      ) : (
                        <Badge variant="outline">{t('governance.wikiKindBadge')}</Badge>
                      )}
                      {note.docKind === 'sop' && row.isWiki && (
                        <Badge variant="secondary">{t('governance.wikiKindBadge')}</Badge>
                      )}
                    </div>
                  </div>

                  <dl className="grid grid-cols-2 gap-x-3 gap-y-2 border-t border-border/60 pt-2.5 text-xs">
                    <div className="min-w-0">
                      <dt className="text-muted-foreground">{t('governance.columns.reviewDue')}</dt>
                      <dd
                        className={cn(
                          'mt-0.5 tabular-nums',
                          row.isOverdue ? 'font-medium text-warning' : 'text-foreground',
                        )}
                      >
                        {note.reviewDueOn ? f.date(note.reviewDueOn) : t('governance.noReviewDue')}
                      </dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="text-muted-foreground">{t('governance.columns.updatedAt')}</dt>
                      <dd className="mt-0.5 text-foreground tabular-nums">{f.date(note.updatedAt)}</dd>
                    </div>
                    <div className="col-span-2 min-w-0">
                      <dt className="text-muted-foreground">{t('governance.columns.verifiedBy')}</dt>
                      <dd className="mt-0.5 space-y-1 text-foreground">
                        {note.verifiedAt ? (
                          <>
                            <p className="truncate">{note.verifiedByName ?? f.date(note.verifiedAt)}</p>
                            <NoteSopSignoffStamp note={note} compact />
                            {note.verifiedSignoffNote && (
                              <p
                                className="line-clamp-2 text-xs text-muted-foreground"
                                data-testid={`governance-mobile-signoff-note-${note.id}`}
                              >
                                {note.verifiedSignoffNote}
                              </p>
                            )}
                          </>
                        ) : needsSopReapproval(note) ? (
                          <Badge
                            variant="outline"
                            className="gap-1 border-warning/50 bg-background text-foreground"
                            data-testid={`governance-mobile-needs-reapproval-${note.id}`}
                          >
                            <ProjectIcon name="alertTriangle" className="size-3 shrink-0 text-warning" />
                            <span>{t('sop.needsReapproval')}</span>
                          </Badge>
                        ) : (
                          <span>{t('governance.unverified')}</span>
                        )}
                      </dd>
                    </div>
                    {showAckColumn && row.ackSummary && (
                      <div data-testid={`governance-mobile-ack-${note.id}`}>
                        <dt className="text-muted-foreground">{t('governance.columns.readReceipts')}</dt>
                        <dd className="mt-0.5 space-y-1 text-foreground tabular-nums">
                          <div className="flex flex-wrap items-center gap-1">
                            <span>
                              {t('governance.ackCount', {
                                acked: String(row.ackSummary.ackedCount),
                                total: String(row.ackSummary.targetCount),
                              })}
                            </span>
                            {row.ackSummary.needsMyAck && (
                              <Badge variant="warning">{t('governance.ackPendingBadge')}</Badge>
                            )}
                          </div>
                          <div className="h-1.5 w-24 overflow-hidden rounded-full bg-muted" aria-hidden="true">
                            <div
                              className={
                                ackProgressPercent(row.ackSummary) === 100
                                  ? 'h-full bg-success'
                                  : 'h-full bg-primary'
                              }
                              style={{ width: `${ackProgressPercent(row.ackSummary)}%` }}
                            />
                          </div>
                        </dd>
                      </div>
                    )}
                    {showCommentsColumn && (
                      <div data-testid={`governance-mobile-comments-${note.id}`}>
                        <dt className="text-muted-foreground">{t('governance.columns.openComments')}</dt>
                        <dd className="mt-0.5 text-foreground tabular-nums">
                          {row.openCommentCount && row.openCommentCount > 0 ? (
                            <Badge variant="brand" className="tabular-nums">
                              {t('governance.openCommentsCount', { count: String(row.openCommentCount) })}
                            </Badge>
                          ) : (
                            <span className="text-muted-foreground">{t('governance.noOpenComments')}</span>
                          )}
                        </dd>
                      </div>
                    )}
                  </dl>

                  <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2.5">
                    {canVerify && onVerifySop && (
                      <Button
                        type="button"
                        size="sm"
                        variant={row.isOverdue ? 'default' : 'outline'}
                        loading={isVerifying}
                        disabled={verifyingNoteId !== null || creatingSubpageForId !== null}
                        aria-label={t('governance.actions.signoffRevAria', {
                          rev: String(note.revision),
                          title: note.title,
                        })}
                        onClick={() => onVerifySop(note)}
                        data-testid={`governance-mobile-verify-${note.id}`}
                        className="min-h-11 flex-1"
                      >
                        <ProjectIcon name="check" className="size-3.5" />
                        <span>{t('sop.signoffRevButton', { rev: String(note.revision) })}</span>
                      </Button>
                    )}
                    <a
                      href={openHref}
                      onClick={(e) => handleOpenLinkClick(e, note)}
                      aria-label={t('governance.actions.openAria', { title: note.title })}
                      data-testid={`governance-mobile-open-${note.id}`}
                      className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11 flex-1')}
                    >
                      {t('governance.actions.open')}
                    </a>
                    {canSubpage && onCreateSubpage && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        loading={isCreatingSub}
                        disabled={verifyingNoteId !== null || creatingSubpageForId !== null}
                        aria-label={t('governance.actions.addSubpageAria', { title: note.title })}
                        onClick={() => onCreateSubpage(note)}
                        data-testid={`governance-mobile-subpage-${note.id}`}
                        className="min-h-11"
                      >
                        {t('governance.actions.addSubpage')}
                      </Button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        </>
      )}

      {writer && packDialogOpen && (
        <SopPackInstallerDialog
          open={packDialogOpen}
          onOpenChange={setPackDialogOpen}
          slug={slug}
          role={role}
          onInstalled={onSopPackInstalled}
        />
      )}
    </section>
  );
}

export interface NotesGovernancePanelProps {
  slug: string;
  role: string | undefined;
  todayIso: string;
  onOpenNote: (note: NoteSummary) => void;
  onSubpageCreated: (noteId: string, targetList: NoteListView) => void;
  onCreateNote?: (() => void) | undefined;
  onSwitchToDocuments: () => void;
  ackSummaryByNoteId?: NoteLookup<NoteAckSummary> | undefined;
  openCommentCountByNoteId?: NoteLookup<number> | undefined;
  /** Optional extension slot forwarded to Onboarding SOP Packs for Wave 34D Slice 3. */
  onboardingAdvisorSlot?: ReactNode | undefined;
}

/** Connected Governance Table view mounted by `apps/app/src/routes/notes.tsx` when `?view=governance`. */
export function NotesGovernancePanel({
  slug,
  role,
  todayIso,
  onOpenNote,
  onSubpageCreated,
  onCreateNote,
  onSwitchToDocuments,
  ackSummaryByNoteId,
  openCommentCountByNoteId,
  onboardingAdvisorSlot,
}: NotesGovernancePanelProps) {
  const t = useTranslations('notes');
  const api = useMemo(() => clientForOrg(slug), [slug]);
  const writer = role !== undefined && role !== 'viewer';

  const sharedQuery = useQuery({
    ...orpc.notes.list.queryOptions({ input: { view: 'shared', limit: 200 } }),
    enabled: role !== undefined,
  });
  const mineQuery = useQuery({
    ...orpc.notes.list.queryOptions({ input: { view: 'mine', limit: 200 } }),
    enabled: role !== undefined,
  });
  const archivedQuery = useQuery({
    ...orpc.notes.list.queryOptions({ input: { view: 'archived', limit: 200 } }),
    enabled: role !== undefined,
  });
  const governanceQuery = useQuery({
    ...orpc.notes.sop.governanceList.queryOptions({ input: {} }),
    enabled: writer && (ackSummaryByNoteId === undefined || openCommentCountByNoteId === undefined),
  });

  const liveLookups = useMemo(
    () => (governanceQuery.data ? mapGovernanceListToLookups(governanceQuery.data) : null),
    [governanceQuery.data],
  );
  const resolvedAckSummary = ackSummaryByNoteId ?? liveLookups?.ackSummaryByNoteId;
  const resolvedOpenComments = openCommentCountByNoteId ?? liveLookups?.openCommentCountByNoteId;

  const combinedNotes = useMemo(() => {
    const byId = new Map<string, NoteSummary>();
    const upsert = (items: readonly NoteSummary[] | undefined) => {
      if (!items) return;
      for (const item of items) {
        const prev = byId.get(item.id);
        if (!prev || item.revision > prev.revision || item.updatedAt > prev.updatedAt) {
          byId.set(item.id, item);
        }
      }
    };
    upsert(sharedQuery.data);
    upsert(mineQuery.data);
    upsert(archivedQuery.data);
    return [...byId.values()];
  }, [sharedQuery.data, mineQuery.data, archivedQuery.data]);

  const verifyMutation = useMutation({
    mutationFn: async (note: NoteSummary) => {
      const nextReviewDueOn =
        note.reviewDueOn && note.reviewDueOn >= todayIso ? note.reviewDueOn : addDaysIsoDate(todayIso, 180);
      await api.notes.setSopStatus({
        noteId: note.id,
        expectedRevision: note.revision,
        docKind: 'sop',
        sopStatus: 'active',
        reviewDueOn: nextReviewDueOn,
      });
      return note;
    },
    onSuccess: (note) => {
      void refreshNotes();
      toast(t('governance.verifiedToast', { title: note.title }), 'success');
    },
  });

  const subpageMutation = useMutation({
    mutationFn: async (parent: NoteSummary) => {
      const created = await api.notes.create({
        title: t('wiki.subpageDefaultTitle'),
        visibility: parent.visibility,
        ...(parent.visibility === 'org' && parent.editableByOrg === true ? { editableByOrg: true } : {}),
        parentNoteId: parent.id,
        ...(parent.notebookId ? { notebookId: parent.notebookId } : {}),
      });
      return { noteId: created.noteId, targetList: (parent.visibility === 'org' ? 'shared' : 'mine') as NoteListView };
    },
    onSuccess: ({ noteId, targetList }) => {
      void refreshNotes();
      toast(t('wiki.subpageCreatedToast'), 'success');
      onSubpageCreated(noteId, targetList);
    },
  });

  const queryError = sharedQuery.error ?? mineQuery.error ?? archivedQuery.error;
  const isLoading =
    (sharedQuery.isPending || mineQuery.isPending || archivedQuery.isPending) && combinedNotes.length === 0;
  const isFetching =
    sharedQuery.isFetching || mineQuery.isFetching || archivedQuery.isFetching || governanceQuery.isFetching;

  const handleRetry = () => {
    void sharedQuery.refetch();
    void mineQuery.refetch();
    void archivedQuery.refetch();
    if (writer) void governanceQuery.refetch();
  };

  return (
    <div className="space-y-4">
      <NoteGovernanceTable
        slug={slug}
        notes={combinedNotes}
        role={role}
        todayIso={todayIso}
        isLoading={isLoading}
        error={queryError}
        onRetry={handleRetry}
        isFetching={isFetching}
        actionError={verifyMutation.error ?? subpageMutation.error ?? governanceQuery.error}
        verifyingNoteId={verifyMutation.isPending ? (verifyMutation.variables?.id ?? null) : null}
        creatingSubpageForId={subpageMutation.isPending ? (subpageMutation.variables?.id ?? null) : null}
        onOpenNote={onOpenNote}
        onVerifySop={(note) => verifyMutation.mutate(note)}
        onCreateSubpage={(note) => subpageMutation.mutate(note)}
        onCreateNote={onCreateNote}
        onSwitchToDocuments={onSwitchToDocuments}
        ackSummaryByNoteId={resolvedAckSummary}
        openCommentCountByNoteId={resolvedOpenComments}
      />
      <SopOnboardingPacksPanel
        slug={slug}
        role={role}
        activeOrgSops={combinedNotes}
        advisorSlot={onboardingAdvisorSlot}
      />
    </div>
  );
}
