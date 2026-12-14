// SPDX-License-Identifier: AGPL-3.0-only
// Open action items follow-up tab for /meetings (#8773):
// Live deterministic read (`meetings.action_item.open_list`) of still-open published action items across
// readable, non-expired meetings under caller RLS. Works 100% with AI off; optional human-clicked toggle
// opens the existing budget-metered `MeetingAsk` panel when AI is available.
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  OPEN_ACTIONS_PAGE_DEFAULT,
  OPEN_ACTIONS_WORDS_MAX,
  type OpenActionItemRow,
  type OpenActionItemsInput,
  type OpenActionOwnerScope,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { MeetingAsk } from './meeting-ask.tsx';
import { memberLabel } from './meeting-results.tsx';
import { Empty, ListSkeleton, LoadError } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { orpc } from '../lib/api.ts';
import { markMatches } from '../lib/search-fold.ts';

export interface OpenActionsFilters {
  ownerScope: OpenActionOwnerScope;
  overdueOnly: boolean;
  partyId: string;
  dealId: string;
  projectId: string;
  q: string;
}

export const EMPTY_OPEN_ACTIONS_FILTERS: OpenActionsFilters = {
  ownerScope: 'all',
  overdueOnly: false,
  partyId: '',
  dealId: '',
  projectId: '',
  q: '',
};

export function openActionsInput(filters: OpenActionsFilters, page: number): OpenActionItemsInput {
  const q = filters.q.trim();
  const offset = page * OPEN_ACTIONS_PAGE_DEFAULT;
  return {
    ...(filters.ownerScope !== 'all' ? { ownerScope: filters.ownerScope } : {}),
    ...(filters.overdueOnly ? { overdueOnly: true } : {}),
    ...(filters.partyId !== '' ? { partyId: filters.partyId } : {}),
    ...(filters.dealId !== '' ? { dealId: filters.dealId } : {}),
    ...(filters.projectId !== '' ? { projectId: filters.projectId } : {}),
    ...(q !== '' ? { q } : {}),
    limit: OPEN_ACTIONS_PAGE_DEFAULT,
    ...(offset > 0 ? { offset } : {}),
  };
}

interface MemberItem {
  userId: string;
  displayName: string | null;
  email: string;
}

function OpenActionCard({
  slug,
  row,
  typed,
  members,
}: {
  slug: string;
  row: OpenActionItemRow;
  typed: string;
  members: readonly MemberItem[];
}) {
  const t = useTranslations('meetings.openActions');
  const tFilters = useTranslations('meetings.filters');
  const tSeries = useTranslations('meetings.series');
  const f = useFormat();

  const whoDisplay = row.whoUserId
    ? memberLabel(members, row.whoUserId, row.who)
    : (row.assigneeSeat ?? row.who);
  const dueDisplay = row.whenDate !== null ? f.date(row.whenDate) : row.when.trim() !== '' ? row.when : null;

  return (
    <li
      className="space-y-2 p-4"
      data-testid="open-action-card"
      data-overdue={row.overdue ? 'true' : 'false'}
    >
      <div className="flex min-w-0 max-w-full flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 flex-1 whitespace-pre-wrap break-words text-sm font-medium text-foreground">
          {markMatches(row.title, typed).map((part, i) =>
            part.mark ? (
              <mark key={i} className="rounded bg-warning/25 px-0.5 text-foreground">
                {part.text}
              </mark>
            ) : (
              <span key={i}>{part.text}</span>
            ),
          )}
        </p>
        {row.overdue && (
          <Badge variant="destructive" className="shrink-0" data-testid="open-action-overdue-badge">
            {t('overdueBadge')}
          </Badge>
        )}
      </div>

      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 text-xs">
        {row.taskHidden === true ? (
          <Badge variant="outline" data-testid="open-action-status-hidden">
            {t('statusHidden')}
          </Badge>
        ) : row.assigned && row.taskStatus !== null ? (
          <Badge variant="outline" data-testid="open-action-task-status">
            {tSeries(`status.${row.taskStatus}`)}
          </Badge>
        ) : !row.assigned ? (
          <Badge variant="secondary" data-testid="open-action-unassigned">
            {tSeries('unassigned')}
          </Badge>
        ) : null}

        {whoDisplay !== '' && (
          <span className="min-w-0 break-words text-muted-foreground" data-testid="open-action-owner">
            {whoDisplay}
          </span>
        )}

        {dueDisplay !== null && (
          <span
            className={row.overdue ? 'font-medium text-destructive tabular-nums' : 'text-muted-foreground tabular-nums'}
            data-testid="open-action-due"
          >
            {t('dueDate', { date: dueDisplay })}
          </span>
        )}

        {row.links.map((link) => (
          <Badge
            key={`${link.kind}:${link.id}`}
            variant="outline"
            className="h-auto max-w-full whitespace-normal break-words py-0.5"
            data-testid="open-action-entity-badge"
            data-link-kind={link.kind}
          >
            <span className="sr-only">{tFilters(`kind.${link.kind}`)}: </span>
            {link.name}
          </Badge>
        ))}
      </div>

      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <time dateTime={row.heldAt} className="tabular-nums">
          {f.date(row.heldAt)}
        </time>
        <Link
          to="/o/$slug/meetings/$id"
          params={{ slug, id: row.meetingId }}
          className="inline-flex max-md:min-h-11 items-center break-words font-medium text-foreground underline-offset-2 hover:underline focus-visible:underline"
          data-testid="open-action-meeting-link"
        >
          {t('openMeeting', { title: row.meetingTitle })}
        </Link>
      </div>
    </li>
  );
}

export function MeetingOpenActions({ slug }: { slug: string }) {
  const t = useTranslations('meetings.openActions');
  const f = useFormat();
  const [filters, setFilters] = useState<OpenActionsFilters>(EMPTY_OPEN_ACTIONS_FILTERS);
  const [typed, setTyped] = useState('');
  const [page, setPage] = useState(0);
  const [askOpen, setAskOpen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const ai = useAiAvailability('meetings');
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const members = orgQuery.data?.members ?? [];

  const query = useQuery({
    ...orpc.meetings.actionItems.openList.queryOptions({ input: openActionsInput(filters, page) }),
    placeholderData: keepPreviousData,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });

  const data = query.data;
  const partyOptions = data?.partyOptions ?? [];
  const dealOptions = data?.dealOptions ?? [];
  const projectOptions = data?.projectOptions ?? [];
  const wordsTyped = new Set(typed.split(/\s+/u).filter((w) => w !== '')).size;

  const change = (patch: Partial<OpenActionsFilters>) => {
    setFilters((current) => ({ ...current, ...patch }));
    setPage(0);
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    change({ q: typed });
  };

  const clear = () => {
    setFilters(EMPTY_OPEN_ACTIONS_FILTERS);
    setTyped('');
    setPage(0);
  };

  const filtered =
    filters.ownerScope !== 'all' ||
    filters.overdueOnly ||
    filters.partyId !== '' ||
    filters.dealId !== '' ||
    filters.projectId !== '' ||
    filters.q.trim() !== '';

  const turn = (delta: -1 | 1) => {
    setPage((p) => Math.max(0, p + delta));
    listRef.current?.focus();
  };

  const showAiToggle = ai.status !== 'off';

  return (
    <section className="space-y-4" aria-labelledby="open-actions-title" data-testid="meeting-open-actions">
      <div className="flex min-w-0 max-w-full flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 id="open-actions-title" className="text-base font-semibold text-foreground">
            {t('title')}
          </h2>
          <p className="text-sm text-muted-foreground">{t('hint')}</p>
        </div>
        {showAiToggle && (
          <Button
            type="button"
            variant={askOpen ? 'secondary' : 'outline'}
            size="sm"
            className="shrink-0 max-md:min-h-11"
            aria-expanded={askOpen}
            aria-controls="open-actions-ask-panel"
            data-testid="open-actions-ask-toggle"
            onClick={() => setAskOpen((open) => !open)}
          >
            {askOpen ? t('askHide') : t('askToggle')}
          </Button>
        )}
      </div>

      {data && !query.error && (
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2" data-testid="open-actions-summary">
          <Badge variant="secondary" className="tabular-nums" data-testid="open-actions-total-badge">
            {t('totalOpen', { count: data.totalOpen })}
          </Badge>
          {data.overdueCount > 0 && (
            <Badge variant="destructive" className="tabular-nums" data-testid="open-actions-overdue-summary">
              {t('overdueCount', { count: data.overdueCount })}
            </Badge>
          )}
        </div>
      )}

      {showAiToggle && askOpen && (
        <div id="open-actions-ask-panel" className="rounded-lg border border-border bg-card p-4" data-testid="open-actions-ask-panel">
          <MeetingAsk slug={slug} />
        </div>
      )}

      <form className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3" onSubmit={submit} role="search">
        <div className="space-y-1 sm:col-span-2 lg:col-span-3">
          <Label htmlFor="open-actions-q">{t('searchLabel')}</Label>
          <div className="flex min-w-0 gap-2">
            <Input
              id="open-actions-q"
              type="search"
              maxLength={200}
              placeholder={t('searchPlaceholder')}
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              className="min-w-0 flex-1 max-md:min-h-11"
            />
            <Button type="submit" className="shrink-0 max-md:min-h-11">
              {t('searchSubmit')}
            </Button>
          </div>
          {wordsTyped > OPEN_ACTIONS_WORDS_MAX && (
            <p className="text-xs text-muted-foreground" data-testid="open-actions-words-max">
              {t('wordsMax', { count: String(OPEN_ACTIONS_WORDS_MAX) })}
            </p>
          )}
        </div>

        <div className="space-y-1">
          <Label htmlFor="open-actions-owner">{t('ownerLabel')}</Label>
          <NativeSelect
            id="open-actions-owner"
            value={filters.ownerScope}
            onChange={(e) => change({ ownerScope: e.target.value as OpenActionOwnerScope })}
            className="w-full [&_select]:max-md:min-h-11"
          >
            <NativeSelectOption value="all">{t('ownerAll')}</NativeSelectOption>
            <NativeSelectOption value="mine">{t('ownerMine')}</NativeSelectOption>
            <NativeSelectOption value="unassigned">{t('ownerUnassigned')}</NativeSelectOption>
          </NativeSelect>
        </div>

        {(partyOptions.length > 0 || filters.partyId !== '') && (
          <div className="space-y-1">
            <Label htmlFor="open-actions-party">{t('party')}</Label>
            <NativeSelect
              id="open-actions-party"
              value={filters.partyId}
              onChange={(e) => change({ partyId: e.target.value })}
              className="w-full [&_select]:max-md:min-h-11"
            >
              <NativeSelectOption value="">{t('anyParty')}</NativeSelectOption>
              {filters.partyId !== '' && !partyOptions.some((p) => p.id === filters.partyId) && (
                <NativeSelectOption value={filters.partyId}>{filters.partyId}</NativeSelectOption>
              )}
              {partyOptions.map((p) => (
                <NativeSelectOption key={p.id} value={p.id}>
                  {p.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}

        {(dealOptions.length > 0 || filters.dealId !== '') && (
          <div className="space-y-1">
            <Label htmlFor="open-actions-deal">{t('deal')}</Label>
            <NativeSelect
              id="open-actions-deal"
              value={filters.dealId}
              onChange={(e) => change({ dealId: e.target.value })}
              className="w-full [&_select]:max-md:min-h-11"
            >
              <NativeSelectOption value="">{t('anyDeal')}</NativeSelectOption>
              {filters.dealId !== '' && !dealOptions.some((d) => d.id === filters.dealId) && (
                <NativeSelectOption value={filters.dealId}>{filters.dealId}</NativeSelectOption>
              )}
              {dealOptions.map((d) => (
                <NativeSelectOption key={d.id} value={d.id}>
                  {d.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}

        {(projectOptions.length > 0 || filters.projectId !== '') && (
          <div className="space-y-1">
            <Label htmlFor="open-actions-project">{t('project')}</Label>
            <NativeSelect
              id="open-actions-project"
              value={filters.projectId}
              onChange={(e) => change({ projectId: e.target.value })}
              className="w-full [&_select]:max-md:min-h-11"
            >
              <NativeSelectOption value="">{t('anyProject')}</NativeSelectOption>
              {filters.projectId !== '' && !projectOptions.some((p) => p.id === filters.projectId) && (
                <NativeSelectOption value={filters.projectId}>{filters.projectId}</NativeSelectOption>
              )}
              {projectOptions.map((p) => (
                <NativeSelectOption key={p.id} value={p.id}>
                  {p.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}

        <div className="flex max-md:min-h-11 items-center gap-2 self-end">
          <Checkbox
            id="open-actions-overdue"
            checked={filters.overdueOnly}
            onCheckedChange={(checked) => change({ overdueOnly: Boolean(checked) })}
          />
          <Label htmlFor="open-actions-overdue" className="cursor-pointer max-md:min-h-11">
            {t('overdueOnly')}
          </Label>
        </div>

        {filtered && (
          <div className="flex items-end">
            <Button type="button" variant="ghost" onClick={clear} className="max-md:min-h-11" data-testid="open-actions-clear">
              {t('clear')}
            </Button>
          </div>
        )}
      </form>

      <p role="status" className="sr-only">
        {!query.error && data ? t('status', { count: f.number(data.rows.length) }) : ''}
      </p>

      <div ref={listRef} tabIndex={-1} className="space-y-3 outline-none" data-testid="open-actions-region">
        {query.error ? (
          <LoadError error={query.error} refetch={query.refetch} isFetching={query.isFetching} />
        ) : !data ? (
          <ListSkeleton rows={3} />
        ) : data.rows.length === 0 ? (
          <Empty
            compact
            title={filtered ? t('noneFiltered') : t('none')}
            hint={filtered ? undefined : t('noneHint')}
          />
        ) : (
          <ul className="divide-y rounded-lg border border-border bg-card" data-testid="open-actions-list">
            {data.rows.map((row) => (
              <OpenActionCard key={row.id} slug={slug} row={row} typed={filters.q} members={members} />
            ))}
          </ul>
        )}

        {!query.error && data && (page > 0 || data.hasMore) && (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={page === 0}
              onClick={() => turn(-1)}
              className="max-md:min-h-11"
            >
              {t('previous')}
            </Button>
            <span className="text-xs text-muted-foreground tabular-nums">{t('page', { page: String(page + 1) })}</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!data.hasMore}
              onClick={() => turn(1)}
              className="max-md:min-h-11"
            >
              {t('next')}
            </Button>
          </div>
        )}
      </div>
    </section>
  );
}
