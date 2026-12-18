// SPDX-License-Identifier: AGPL-3.0-only
// The owner's compliance deletion of meetings (#2703, ADR-0047), on the personal-data screen: every meeting of the org, the attendees-only
// ones the owner cannot read included, as metadata only (date, recorder, visibility, status, retention dates; never a title or any
// text), a page at a time, with a delete per row behind a confirmation. Listing is a command that leaves an audit row per call, so the
// page is asked once (no refetch on focus); a delete refreshes it.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { MeetingOwnerListItem } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import {
  OWNER_DELETION_VISIBILITY_FILTERS,
  type OwnerDeletionVisibilityFilter,
  countOwnerDeletionVisibility,
  filterOwnerDeletionItems,
  getOwnerDeletionPageNumber,
  isOwnerDeletionEmptiedLaterPage,
  popOwnerDeletionPage,
} from '../lib/meeting-governance-handoffs-workbench.ts';
import { toast } from '../lib/toast.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { StepUpPrompt } from './two-factor.tsx';
import { DataTable, Empty, ErrorText, TableSkeleton } from './ui.tsx';

type Cursor = { afterStartedAt: string; afterId: string };

export function MeetingOwnerDeletion({ nameOf }: { nameOf: (userId: string) => string }) {
  const t = useTranslations('personalData.meetingDeletion');
  const f = useFormat();
  // The cursors of the pages opened after the first: the last one is the page shown.
  const [pages, setPages] = useState<Cursor[]>([]);
  const cursor = pages[pages.length - 1];
  const list = useQuery({
    ...orpc.meetings.ownerList.queryOptions({ input: cursor ?? {} }),
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const [confirming, setConfirming] = useState<MeetingOwnerListItem | null>(null);
  // The meeting a delete was asked for, kept for the repeat after a fresh second factor.
  const [deleting, setDeleting] = useState<{ meetingId: string; epoch: number } | null>(null);
  const [visibilityFilter, setVisibilityFilter] = useState<OwnerDeletionVisibilityFilter>('all');
  const mountedRef = useRef(true);
  const deleteEpochRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      deleteEpochRef.current += 1;
    };
  }, []);

  const remove = useMutation({
    mutationFn: ({ meetingId }: { meetingId: string; epoch: number }) =>
      orpc.meetings.ownerDelete.call({ meetingId }),
    onSuccess: (_res, vars) => {
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.key() });
      if (!mountedRef.current || deleteEpochRef.current !== vars.epoch) return;
      setDeleting(null);
      toast(t('deleted'), 'success');
    },
    onError: (err, vars) => {
      if (!mountedRef.current || deleteEpochRef.current !== vars.epoch) return;
      // A fresh second factor is asked for below, and the same delete is repeated once it is verified.
      if (!isStepUpRequired(err)) {
        setDeleting(null);
        toast(errorMessage(err), 'error');
      }
    },
  });

  const goToPages = (nextPages: Cursor[]) => {
    deleteEpochRef.current += 1;
    remove.reset();
    setDeleting(null);
    setConfirming(null);
    setVisibilityFilter('all');
    setPages(nextPages);
  };

  const items = list.data?.items ?? [];
  const next = list.data?.next ?? null;
  const pageNumber = getOwnerDeletionPageNumber(pages);
  const visibilityCounts = countOwnerDeletionVisibility(items);
  const visibleItems = filterOwnerDeletionItems(items, visibilityFilter);
  const showStepUp = Boolean(
    remove.error &&
      isStepUpRequired(remove.error) &&
      deleting &&
      remove.variables?.meetingId === deleting.meetingId &&
      remove.variables?.epoch === deleting.epoch,
  );

  return (
    <section className="mt-10 max-w-5xl border-t pt-6" aria-labelledby="meeting-owner-deletion" data-testid="meeting-owner-deletion">
      <h2 id="meeting-owner-deletion" className="text-lg font-semibold text-foreground">
        {t('title')}
      </h2>
      <p className="mb-4 mt-1 max-w-3xl text-xs text-muted-foreground">{t('hint')}</p>
      {showStepUp && deleting && (
        <div className="mb-4" data-testid="meeting-owner-step-up">
          <StepUpPrompt
            key={`${deleting.meetingId}:${deleting.epoch}`}
            action={t('stepUp')}
            onVerified={() => remove.mutate({ meetingId: deleting.meetingId, epoch: deleting.epoch })}
            onCancel={() => {
              deleteEpochRef.current += 1;
              remove.reset();
              setDeleting(null);
            }}
          />
        </div>
      )}
      {list.isFetching && !list.data ? (
        <TableSkeleton columns={6} />
      ) : list.error ? (
        <ErrorText>{errorMessage(list.error)}</ErrorText>
      ) : items.length === 0 ? (
        // An emptied later page is not an empty organization: explain politely and offer Previous / First controls.
        isOwnerDeletionEmptiedLaterPage(pages, items.length) ? (
          <p
            role="status"
            aria-live="polite"
            className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
            data-testid="meeting-owner-emptied-page"
          >
            {t('workbench.emptiedPage', { page: String(pageNumber) })}
          </p>
        ) : (
          <Empty title={t('empty')} />
        )
      ) : (
        <>
          <div
            className="mb-3 flex flex-wrap items-center gap-2"
            role="group"
            aria-label={t('workbench.visibilityFilterLabel')}
            data-testid="meeting-owner-visibility-filters"
          >
            {OWNER_DELETION_VISIBILITY_FILTERS.map((filter) => {
              const active = visibilityFilter === filter;
              return (
                <Button
                  key={filter}
                  type="button"
                  size="sm"
                  variant={active ? 'secondary' : 'outline'}
                  aria-pressed={active}
                  className="max-md:min-h-11"
                  onClick={() => setVisibilityFilter(filter)}
                  data-testid={`meeting-owner-filter-${filter}`}
                >
                  {t(`workbench.filter.${filter}`, { count: String(visibilityCounts[filter]) })}
                </Button>
              );
            })}
          </div>
          {visibleItems.length === 0 ? (
            <p
              role="status"
              className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
              data-testid="meeting-owner-filter-empty"
            >
              {t('workbench.filterEmpty')}
            </p>
          ) : (
            <DataTable head={[t('columns.startedAt'), t('columns.recorder'), t('columns.visibility'), t('columns.status'), t('columns.retention'), t('columns.actions')]}>
              {visibleItems.map((m) => (
                <TableRow key={m.id} data-testid="meeting-owner-row">
                  <TableCell className="text-sm text-foreground tabular-nums">{f.dateTime(m.startedAt)}</TableCell>
                  <TableCell className="text-sm text-foreground">{nameOf(m.recorderUserId)}</TableCell>
                  <TableCell>
                    <Badge variant={m.visibility === 'attendees' ? 'secondary' : 'outline'}>{t(`visibility.${m.visibility}`)}</Badge>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">{t(`status.${m.status}`)}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    <span className="block">{t('retentionAudio', { date: f.date(m.audioRetentionDate) })}</span>
                    {m.videoRetentionDate && <span className="block">{t('retentionVideo', { date: f.date(m.videoRetentionDate) })}</span>}
                    <span className="block">{m.textRetentionDate ? t('retentionText', { date: f.date(m.textRetentionDate) }) : t('retentionTextKept')}</span>
                  </TableCell>
                  <TableCell>
                    <Button
                      variant="destructive"
                      size="sm"
                      className="max-md:min-h-11"
                      loading={remove.isPending && deleting?.meetingId === m.id}
                      disabled={remove.isPending}
                      onClick={() => {
                        if (deleting && deleting.meetingId !== m.id) {
                          deleteEpochRef.current += 1;
                          remove.reset();
                          setDeleting(null);
                        }
                        setConfirming(m);
                      }}
                    >
                      {t('delete')}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </DataTable>
          )}
        </>
      )}
      {(next || pages.length > 0) && (
        <div className="mt-3 flex flex-wrap items-center gap-2" data-testid="meeting-owner-pagination">
          <span className="text-xs tabular-nums text-muted-foreground" data-testid="meeting-owner-page-indicator">
            {t('workbench.pageIndicator', { page: String(pageNumber) })}
          </span>
          {pages.length > 0 && (
            <Button variant="outline" size="sm" className="max-md:min-h-11" onClick={() => goToPages([])} data-testid="meeting-owner-first">
              {t('first')}
            </Button>
          )}
          {pages.length > 0 && (
            <Button
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              onClick={() => goToPages(popOwnerDeletionPage(pages))}
              data-testid="meeting-owner-prev"
            >
              {t('workbench.previous')}
            </Button>
          )}
          {next && (
            <Button
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              onClick={() => goToPages([...pages, next])}
              data-testid="meeting-owner-next"
            >
              {t('next')}
            </Button>
          )}
        </div>
      )}
      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => {
          if (!open) setConfirming(null);
        }}
        title={t('confirmTitle')}
        description={confirming ? t('confirmBody', { date: f.dateTime(confirming.startedAt), recorder: nameOf(confirming.recorderUserId) }) : ''}
        confirm={t('confirm')}
        destructive
        onConfirm={() => {
          if (!confirming) return;
          const nextEpoch = deleteEpochRef.current + 1;
          deleteEpochRef.current = nextEpoch;
          remove.reset();
          setDeleting({ meetingId: confirming.id, epoch: nextEpoch });
          remove.mutate({ meetingId: confirming.id, epoch: nextEpoch });
          setConfirming(null);
        }}
      />
    </section>
  );
}
