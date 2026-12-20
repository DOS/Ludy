// SPDX-License-Identifier: AGPL-3.0-only
// The filter bar of the Deals screen (CRM K3, #2227): search, stage, status, owner, expected close, an amount range and the
// sort, as the controls of a Filter AST of the `crm.deal` scope (lib/deal-filter.ts). One bar for the list and the board; a
// stored view's other conditions show as chips that can be removed. Search and the owner are always there; the rest sit
// behind "Bộ lọc khác" with the count of those in use (#3647). On the board the stage, the status and the sort are what the
// columns already say, so they show there only while a view has set one.
import { useMemo, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import type { PipelineStage, SavedViewSort } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import {
  DEAL_SORT_OPTIONS,
  EMPTY_DEAL_FILTER,
  dealFilterToAst,
  dealSortOfValue,
  dealSortValue,
  isAmount,
  type DealCloseFilter,
  type DealFilterState,
  type DealStatusFilter,
} from '../lib/deal-filter.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { normalizeAmount } from '../lib/vouchers.ts';
import { ConditionChips } from './condition-chips.tsx';

// The words of each sort option, by its `field:dir` value.
const SORT_LABELS: Record<string, 'sort.created_asc' | 'sort.created_desc' | 'sort.name_asc' | 'sort.name_desc' | 'sort.amount_asc' | 'sort.amount_desc' | 'sort.expected_close_asc' | 'sort.expected_close_desc' | 'sort.updated_asc' | 'sort.updated_desc'> = {
  'created:asc': 'sort.created_asc',
  'created:desc': 'sort.created_desc',
  'name:asc': 'sort.name_asc',
  'name:desc': 'sort.name_desc',
  'amount:asc': 'sort.amount_asc',
  'amount:desc': 'sort.amount_desc',
  'expected_close:asc': 'sort.expected_close_asc',
  'expected_close:desc': 'sort.expected_close_desc',
  'updated:asc': 'sort.updated_asc',
  'updated:desc': 'sort.updated_desc',
};

// The unified toolbar strip for deals (list and board, #7072): ViewTabs + search + Filters popover with active count + trailing actions.
export function DealFilterBar({
  bar,
  setBar,
  sort,
  setSort,
  stages,
  members,
  view,
  leading,
  extra,
  onClearAll,
}: {
  bar: DealFilterState;
  setBar: (next: DealFilterState) => void;
  sort: SavedViewSort | null;
  setSort: (next: SavedViewSort | null) => void;
  stages: readonly PipelineStage[];
  members: readonly { userId: string; email: string; displayName?: string | null }[];
  view: 'board' | 'list';
  // Sits at the start of the unified toolbar strip (saved view tabs).
  leading?: ReactNode;
  // Sits at the end of the unified toolbar strip ("Sửa giai đoạn" link, primary Add button).
  extra?: ReactNode;
  // Optional override when clearing all filters should also reset sort and active saved view.
  onClearAll?: () => void;
}) {
  const t = useTranslations('deals');
  const filtered = dealFilterToAst(bar).all.length > 0;
  // The ids a stored view can name that this screen can say: its stages and its members.
  const chipNames = useMemo(() => new Map<string, string>([...stages.map((s) => [s.id, s.name] as const), ...members.map((m) => [m.userId, m.displayName || m.email] as const)]), [stages, members]);
  const board = view === 'board';
  const showStage = !board || bar.stage !== '';
  const showStatus = !board || bar.status !== '';
  const showSort = !board || sort !== null;
  // How many of the popover controls hold a value: shown as the badge count on the Filters button.
  const inUse =
    (bar.owner !== '' ? 1 : 0) +
    (showStage && bar.stage !== '' ? 1 : 0) +
    (showStatus && bar.status !== '' ? 1 : 0) +
    (bar.close !== '' ? 1 : 0) +
    (bar.amountMin.trim() !== '' ? 1 : 0) +
    (bar.amountMax.trim() !== '' ? 1 : 0) +
    (showSort && sort !== null ? 1 : 0);
  const select = (id: string, label: string, value: string, onChange: (value: string) => void, options: ReactNode) => (
    <div className="flex flex-col gap-1">
      <Label htmlFor={id} className="text-xs text-subtle-foreground">
        {label}
      </Label>
      <NativeSelect id={id} size="sm" value={value} onChange={(e) => onChange(e.target.value)}>
        {options}
      </NativeSelect>
    </div>
  );
  const amount = (key: 'amountMin' | 'amountMax', label: string) => {
    const invalid = bar[key].trim() !== '' && !isAmount(normalizeAmount(bar[key]));
    return (
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <Label htmlFor={`deal-${key}`} className="text-xs text-subtle-foreground">
          {label}
        </Label>
        <Input id={`deal-${key}`} inputMode="decimal" value={bar[key]} maxLength={19} aria-invalid={invalid} aria-describedby={invalid ? `deal-${key}-hint` : undefined} onChange={(e) => setBar({ ...bar, [key]: e.target.value })} />
        {invalid && (
          <p id={`deal-${key}-hint`} className="text-xs text-destructive">
            {t('filters.amountInvalid')}
          </p>
        )}
      </div>
    );
  };
  return (
    <FilterBar
      variant="embedded"
      className="mb-2.5 shrink-0 rounded-xl border border-border"
      role="search"
      aria-label={t('filters.label')}
      hasActiveFilters={filtered}
      onClearAll={onClearAll ?? (() => setBar(EMPTY_DEAL_FILTER))}
      clearLabel={t('filters.clear')}
      search={
        <>
          {leading}
          <div className="min-w-44 flex-1 sm:max-w-xs">
            <Input id="deal-search" type="search" aria-label={t('filters.search')} placeholder={t('filters.searchPlaceholder')} maxLength={100} value={bar.search} onChange={(e) => setBar({ ...bar, search: e.target.value })} />
          </div>
        </>
      }
      filters={
        <Popover>
          <PopoverTrigger
            data-testid="deal-filter-button"
            aria-label={inUse > 0 ? t('filters.buttonCount', { count: String(inUse) }) : t('filters.button')}
            render={<Button type="button" variant="outline" size="sm" className={`shrink-0 ${PHONE_TARGET}`} />}
          >
            <svg className="size-3.5 shrink-0" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
              <path d="M2.5 4h11M4.5 8h7M6.5 12h3" />
            </svg>
            {t('filters.button')}
            {inUse > 0 && (
              <Badge variant="secondary" className="ml-1 tabular-nums" data-testid="deal-filter-count">
                <span aria-hidden="true">{inUse}</span>
                <span className="sr-only">{t('filters.moreCount', { count: String(inUse) })}</span>
              </Badge>
            )}
          </PopoverTrigger>
          <PopoverContent data-testid="deal-filter-popover">
            <PopoverTitle>{t('filters.button')}</PopoverTitle>
            <div className="mt-3 flex flex-col gap-3">
              {select(
                'deal-owner',
                t('columns.owner'),
                bar.owner,
                (owner) => setBar({ ...bar, owner }),
                <>
                  <NativeSelectOption value="">{t('filters.any')}</NativeSelectOption>
                  <NativeSelectOption value="me">{t('filters.ownerMe')}</NativeSelectOption>
                  <NativeSelectOption value="none">{t('filters.ownerNone')}</NativeSelectOption>
                  {members.map((m) => (
                    <NativeSelectOption key={m.userId} value={m.userId}>
                      {m.displayName ?? m.email}
                    </NativeSelectOption>
                  ))}
                  {bar.owner !== '' && bar.owner !== 'me' && bar.owner !== 'none' && !members.some((m) => m.userId === bar.owner) && <NativeSelectOption value={bar.owner}>{t('filters.removed')}</NativeSelectOption>}
                </>,
              )}
              {showStage &&
                select(
                  'deal-stage',
                  t('columns.stage'),
                  bar.stage,
                  (stage) => setBar({ ...bar, stage }),
                  <>
                    <NativeSelectOption value="">{t('filters.any')}</NativeSelectOption>
                    {stages.map((s) => (
                      <NativeSelectOption key={s.id} value={s.id}>
                        {s.name}
                      </NativeSelectOption>
                    ))}
                    {bar.stage !== '' && !stages.some((s) => s.id === bar.stage) && <NativeSelectOption value={bar.stage}>{t('filters.removed')}</NativeSelectOption>}
                  </>,
                )}
              {showStatus &&
                select(
                  'deal-status',
                  t('filters.status'),
                  bar.status,
                  (status) => setBar({ ...bar, status: (['open', 'won', 'lost'] as const).find((s) => s === status) ?? ('' satisfies DealStatusFilter) }),
                  <>
                    <NativeSelectOption value="">{t('filters.any')}</NativeSelectOption>
                    <NativeSelectOption value="open">{t('filters.statusOpen')}</NativeSelectOption>
                    <NativeSelectOption value="won">{t('filters.statusWon')}</NativeSelectOption>
                    <NativeSelectOption value="lost">{t('filters.statusLost')}</NativeSelectOption>
                  </>,
                )}
              {select(
                'deal-close',
                t('columns.expectedClose'),
                bar.close,
                (close) => setBar({ ...bar, close: (['overdue', 'soon', 'empty'] as const).find((c) => c === close) ?? ('' satisfies DealCloseFilter) }),
                <>
                  <NativeSelectOption value="">{t('filters.any')}</NativeSelectOption>
                  <NativeSelectOption value="overdue">{t('filters.closeOverdue')}</NativeSelectOption>
                  <NativeSelectOption value="soon">{t('filters.closeSoon')}</NativeSelectOption>
                  <NativeSelectOption value="empty">{t('filters.closeEmpty')}</NativeSelectOption>
                </>,
              )}
              <div className="grid grid-cols-2 gap-2">
                {amount('amountMin', t('filters.amountMin'))}
                {amount('amountMax', t('filters.amountMax'))}
              </div>
              {showSort &&
                select(
                  'deal-sort',
                  t('filters.sort'),
                  dealSortValue(sort),
                  (value) => setSort(dealSortOfValue(value)),
                  <>
                    <NativeSelectOption value="">{t('sort.default')}</NativeSelectOption>
                    {DEAL_SORT_OPTIONS.map((value) => (
                      <NativeSelectOption key={value} value={value}>
                        {t(SORT_LABELS[value] ?? 'sort.default')}
                      </NativeSelectOption>
                    ))}
                  </>,
                )}
              {inUse > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={PHONE_TARGET}
                  onClick={() => {
                    setBar({ ...EMPTY_DEAL_FILTER, search: bar.search });
                    setSort(null);
                  }}
                >
                  {t('filters.clear')}
                </Button>
              )}
            </div>
          </PopoverContent>
        </Popover>
      }
      actions={extra}
      activeChips={
        bar.rest.length > 0 ? (
          <ConditionChips
            scope="deal"
            rest={bar.rest}
            onChange={(rest) => setBar({ ...bar, rest })}
            names={chipNames}
            listLabel={t('filters.other')}
            removeLabel={(condition) => t('filters.remove', { condition })}
          />
        ) : undefined
      }
    />
  );
}
