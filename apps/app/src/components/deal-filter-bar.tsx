// SPDX-License-Identifier: AGPL-3.0-only
// The Clarify-style filter toolbar of the Deals screen (#2227, #3647, #7072, #11028): inline 1-click quick-filter pills
// (My deals, Closing this month, No next step / Stale), compact Owner / Close date / Stage controls, More filters popover
// (Status, Follow-up, Amount range), top-level Sort by selector for both List and Board, and Board Card Fields popover.
import { useMemo, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import type { CrmCustomFieldDefinition, PipelineStage, SavedViewSort } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { cn } from '@ludy/ui/lib/utils';
import {
  DEAL_CARD_FIELD_KEYS,
  DEFAULT_DEAL_DISPLAY_PREFS,
  countVisibleDealCardFields,
  type DealCardField,
} from '../lib/deal-display-prefs.ts';
import {
  EMPTY_DEAL_FILTER,
  dealFilterToAst,
  dealSortOfValue,
  dealSortValue,
  isAmount,
  type DealCloseFilter,
  type DealFilterState,
  type DealFollowUpFilter,
  type DealStatusFilter,
} from '../lib/deal-filter.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { normalizeAmount } from '../lib/vouchers.ts';
import { ConditionChips } from './condition-chips.tsx';
import { buildCustomFieldNameMap, CrmCustomFieldFilterControls } from './crm-custom-field-filter-controls.tsx';

// Ordered sort options for the top-level Sort by selector (all valid in SAVED_VIEW_SCOPES['crm.deal'].sortable).
const ORDERED_SORT_OPTIONS = [
  'expected_close:asc',
  'expected_close:desc',
  'amount:desc',
  'amount:asc',
  'created:desc',
  'created:asc',
  'updated:desc',
  'updated:asc',
  'name:asc',
  'name:desc',
] as const;

const SORT_LABELS: Record<
  (typeof ORDERED_SORT_OPTIONS)[number],
  | 'sort.created_asc'
  | 'sort.created_desc'
  | 'sort.name_asc'
  | 'sort.name_desc'
  | 'sort.amount_asc'
  | 'sort.amount_desc'
  | 'sort.expected_close_asc'
  | 'sort.expected_close_desc'
  | 'sort.updated_asc'
  | 'sort.updated_desc'
> = {
  'expected_close:asc': 'sort.expected_close_asc',
  'expected_close:desc': 'sort.expected_close_desc',
  'amount:desc': 'sort.amount_desc',
  'amount:asc': 'sort.amount_asc',
  'created:desc': 'sort.created_desc',
  'created:asc': 'sort.created_asc',
  'updated:desc': 'sort.updated_desc',
  'updated:asc': 'sort.updated_asc',
  'name:asc': 'sort.name_asc',
  'name:desc': 'sort.name_desc',
};

const FIELD_LABELS: Record<
  DealCardField,
  'fields.party' | 'fields.amount' | 'fields.closeDate' | 'fields.owner' | 'fields.nextStep' | 'fields.hygiene'
> = {
  party: 'fields.party',
  amount: 'fields.amount',
  closeDate: 'fields.closeDate',
  owner: 'fields.owner',
  nextStep: 'fields.nextStep',
  hygiene: 'fields.hygiene',
};

// The unified toolbar strip for deals (list and board, #7072, #11028): ViewTabs + search + quick-filter pills + compact
// Owner/Close/Stage selects + More filters popover + top-level Sort by + Board Fields popover + trailing actions.
export function DealFilterBar({
  bar,
  setBar,
  sort,
  setSort,
  stages,
  members,
  view,
  cardFields,
  onToggleCardField,
  onResetCardFields,
  leading,
  extra,
  onClearAll,
  customFields = [],
}: {
  bar: DealFilterState;
  setBar: (next: DealFilterState) => void;
  sort: SavedViewSort | null;
  setSort: (next: SavedViewSort | null) => void;
  stages: readonly PipelineStage[];
  members: readonly { userId: string; email: string; displayName?: string | null }[];
  view: 'board' | 'list';
  // Board card field visibility prefs (defaults all visible when omitted).
  cardFields?: Readonly<Record<DealCardField, boolean>> | undefined;
  onToggleCardField?: ((field: DealCardField) => void) | undefined;
  onResetCardFields?: (() => void) | undefined;
  // Sits at the start of the unified toolbar strip (saved view tabs).
  leading?: ReactNode;
  // Sits at the end of the unified toolbar strip ("Sửa giai đoạn" link, primary Add button).
  extra?: ReactNode;
  // Optional override when clearing all filters should also reset sort and active saved view.
  onClearAll?: () => void;
  customFields?: readonly CrmCustomFieldDefinition[];
}) {
  const t = useTranslations('deals');
  const filtered = dealFilterToAst(bar).all.length > 0;
  // The ids a stored view can name that this screen can say: its stages, members, and active custom fields.
  const chipNames = useMemo(
    () =>
      buildCustomFieldNameMap(
        customFields,
        new Map<string, string>([
          ...stages.map((s) => [s.id, s.name] as const),
          ...members.map((m) => [m.userId, m.displayName || m.email] as const),
        ]),
      ),
    [stages, members, customFields],
  );
  const board = view === 'board';
  const activeCardFields = cardFields ?? DEFAULT_DEAL_DISPLAY_PREFS.cardFields;
  const totalFields = DEAL_CARD_FIELD_KEYS.length;
  const visibleFields = countVisibleDealCardFields(activeCardFields);
  const hasHiddenFields = visibleFields < totalFields;

  // How many of the secondary popover controls hold a value: shown as the badge count on More filters.
  const customFieldFilterCount = bar.rest.filter((c) => c.field.startsWith('cf:')).length;
  const moreInUse =
    (bar.status !== '' ? 1 : 0) +
    (bar.needsFollowUp !== '' ? 1 : 0) +
    (bar.amountMin.trim() !== '' ? 1 : 0) +
    (bar.amountMax.trim() !== '' ? 1 : 0) +
    customFieldFilterCount;

  const isMyDeals = bar.owner === 'me';
  const isClosingThisMonth = bar.close === 'this_month';
  const isStale = bar.needsFollowUp === 'yes';

  const popoverSelect = (id: string, label: string, value: string, onChange: (value: string) => void, options: ReactNode) => (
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
        <Input
          id={`deal-${key}`}
          inputMode="decimal"
          value={bar[key]}
          maxLength={19}
          aria-invalid={invalid}
          aria-describedby={invalid ? `deal-${key}-hint` : undefined}
          onChange={(e) => setBar({ ...bar, [key]: e.target.value })}
        />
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
      hasActiveFilters={filtered || sort !== null}
      onClearAll={
        onClearAll ??
        (() => {
          setBar(EMPTY_DEAL_FILTER);
          setSort(null);
        })
      }
      clearLabel={t('filters.clear')}
      search={
        <>
          {leading}
          <div className="min-w-40 flex-1 sm:max-w-56">
            <Input
              id="deal-search"
              type="search"
              aria-label={t('filters.search')}
              placeholder={t('filters.searchPlaceholder')}
              maxLength={100}
              value={bar.search}
              onChange={(e) => setBar({ ...bar, search: e.target.value })}
            />
          </div>
        </>
      }
      filters={
        <>
          <div role="group" aria-label={t('filters.quickLabel')} className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant={isMyDeals ? 'secondary' : 'outline'}
              aria-pressed={isMyDeals}
              data-testid="deal-quick-mine"
              className={cn(
                'shrink-0 rounded-full',
                PHONE_TARGET,
                isMyDeals && 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/15',
              )}
              onClick={() => setBar({ ...bar, owner: isMyDeals ? '' : 'me' })}
            >
              {t('filters.quickMine')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={isClosingThisMonth ? 'secondary' : 'outline'}
              aria-pressed={isClosingThisMonth}
              data-testid="deal-quick-this-month"
              className={cn(
                'shrink-0 rounded-full',
                PHONE_TARGET,
                isClosingThisMonth && 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/15',
              )}
              onClick={() => setBar({ ...bar, close: isClosingThisMonth ? '' : 'this_month' })}
            >
              {t('filters.quickThisMonth')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={isStale ? 'secondary' : 'outline'}
              aria-pressed={isStale}
              data-testid="deal-quick-stale"
              className={cn(
                'shrink-0 rounded-full',
                PHONE_TARGET,
                isStale && 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/15',
              )}
              onClick={() => setBar({ ...bar, needsFollowUp: isStale ? '' : 'yes' })}
            >
              {t('filters.quickStale')}
            </Button>
          </div>

          <NativeSelect
            id="deal-owner"
            size="sm"
            aria-label={t('columns.owner')}
            value={bar.owner}
            className="max-w-40"
            onChange={(e) => setBar({ ...bar, owner: e.target.value })}
          >
            <NativeSelectOption value="">{t('filters.ownerLabel')}</NativeSelectOption>
            <NativeSelectOption value="me">{t('filters.ownerMe')}</NativeSelectOption>
            <NativeSelectOption value="none">{t('filters.ownerNone')}</NativeSelectOption>
            {members.map((m) => (
              <NativeSelectOption key={m.userId} value={m.userId}>
                {m.displayName ?? m.email}
              </NativeSelectOption>
            ))}
            {bar.owner !== '' &&
              bar.owner !== 'me' &&
              bar.owner !== 'none' &&
              !members.some((m) => m.userId === bar.owner) && (
                <NativeSelectOption value={bar.owner}>{t('filters.removed')}</NativeSelectOption>
              )}
          </NativeSelect>

          <NativeSelect
            id="deal-close"
            size="sm"
            aria-label={t('columns.expectedClose')}
            value={bar.close}
            className="max-w-44"
            onChange={(e) =>
              setBar({
                ...bar,
                close:
                  (['overdue', 'soon', 'this_month', 'empty'] as const).find((c) => c === e.target.value) ??
                  ('' satisfies DealCloseFilter),
              })
            }
          >
            <NativeSelectOption value="">{t('filters.closeLabel')}</NativeSelectOption>
            <NativeSelectOption value="overdue">{t('filters.closeOverdue')}</NativeSelectOption>
            <NativeSelectOption value="soon">{t('filters.closeSoon')}</NativeSelectOption>
            <NativeSelectOption value="this_month">{t('filters.closeThisMonth')}</NativeSelectOption>
            <NativeSelectOption value="empty">{t('filters.closeEmpty')}</NativeSelectOption>
          </NativeSelect>

          <NativeSelect
            id="deal-stage"
            size="sm"
            aria-label={t('columns.stage')}
            value={bar.stage}
            className="max-w-40"
            onChange={(e) => setBar({ ...bar, stage: e.target.value })}
          >
            <NativeSelectOption value="">{t('filters.stageLabel')}</NativeSelectOption>
            {stages.map((s) => (
              <NativeSelectOption key={s.id} value={s.id}>
                {s.name}
              </NativeSelectOption>
            ))}
            {bar.stage !== '' && !stages.some((s) => s.id === bar.stage) && (
              <NativeSelectOption value={bar.stage}>{t('filters.removed')}</NativeSelectOption>
            )}
          </NativeSelect>

          <Popover>
            <PopoverTrigger
              data-testid="deal-filter-button"
              aria-label={moreInUse > 0 ? t('filters.moreButtonCount', { count: String(moreInUse) }) : t('filters.moreButton')}
              render={<Button type="button" variant="outline" size="sm" className={`shrink-0 ${PHONE_TARGET}`} />}
            >
              <svg className="size-3.5 shrink-0" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                <path d="M2.5 4h11M4.5 8h7M6.5 12h3" />
              </svg>
              {t('filters.moreButton')}
              {moreInUse > 0 && (
                <Badge variant="secondary" className="ml-1 tabular-nums" data-testid="deal-filter-count">
                  <span aria-hidden="true">{moreInUse}</span>
                  <span className="sr-only">{t('filters.moreCount', { count: String(moreInUse) })}</span>
                </Badge>
              )}
            </PopoverTrigger>
            <PopoverContent data-testid="deal-filter-popover">
              <PopoverTitle>{t('filters.moreButton')}</PopoverTitle>
              <div className="mt-3 flex flex-col gap-3">
                {popoverSelect(
                  'deal-status',
                  t('filters.status'),
                  bar.status,
                  (status) =>
                    setBar({
                      ...bar,
                      status: (['open', 'won', 'lost'] as const).find((s) => s === status) ?? ('' satisfies DealStatusFilter),
                    }),
                  <>
                    <NativeSelectOption value="">{t('filters.any')}</NativeSelectOption>
                    <NativeSelectOption value="open">{t('filters.statusOpen')}</NativeSelectOption>
                    <NativeSelectOption value="won">{t('filters.statusWon')}</NativeSelectOption>
                    <NativeSelectOption value="lost">{t('filters.statusLost')}</NativeSelectOption>
                  </>,
                )}
                {popoverSelect(
                  'deal-followup',
                  t('filters.followUp'),
                  bar.needsFollowUp,
                  (needsFollowUp) =>
                    setBar({
                      ...bar,
                      needsFollowUp:
                        (['yes', 'no'] as const).find((v) => v === needsFollowUp) ?? ('' satisfies DealFollowUpFilter),
                    }),
                  <>
                    <NativeSelectOption value="">{t('filters.any')}</NativeSelectOption>
                    <NativeSelectOption value="yes">{t('filters.followUpYes')}</NativeSelectOption>
                    <NativeSelectOption value="no">{t('filters.followUpNo')}</NativeSelectOption>
                  </>,
                )}
                <div className="grid grid-cols-2 gap-2">
                  {amount('amountMin', t('filters.amountMin'))}
                  {amount('amountMax', t('filters.amountMax'))}
                </div>
                <CrmCustomFieldFilterControls
                  definitions={customFields}
                  rest={bar.rest}
                  onChange={(rest) => setBar({ ...bar, rest })}
                  idPrefix="deal"
                />
                {moreInUse > 0 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={PHONE_TARGET}
                    onClick={() =>
                      setBar({
                        ...bar,
                        status: '',
                        needsFollowUp: '',
                        amountMin: '',
                        amountMax: '',
                        rest: bar.rest.filter((c) => !c.field.startsWith('cf:')),
                      })
                    }
                  >
                    {t('filters.clear')}
                  </Button>
                )}
              </div>
            </PopoverContent>
          </Popover>

          <NativeSelect
            id="deal-sort"
            size="sm"
            aria-label={t('filters.sortLabel')}
            value={dealSortValue(sort)}
            className="max-w-48"
            onChange={(e) => setSort(dealSortOfValue(e.target.value))}
          >
            <NativeSelectOption value="">{`${t('filters.sortLabel')}: ${t('filters.sortDefault')}`}</NativeSelectOption>
            {ORDERED_SORT_OPTIONS.map((value) => (
              <NativeSelectOption key={value} value={value}>
                {t(SORT_LABELS[value])}
              </NativeSelectOption>
            ))}
          </NativeSelect>

          {board && (
            <Popover>
              <PopoverTrigger
                data-testid="deal-fields-button"
                aria-label={
                  hasHiddenFields
                    ? t('fields.buttonCount', { visible: String(visibleFields), total: String(totalFields) })
                    : t('fields.button')
                }
                render={<Button type="button" variant="outline" size="sm" className={`shrink-0 ${PHONE_TARGET}`} />}
              >
                <svg className="size-3.5 shrink-0" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
                  <path d="M2 6.5h12M6.5 6.5v7" />
                </svg>
                {t('fields.button')}
                {hasHiddenFields && (
                  <Badge variant="secondary" className="ml-1 tabular-nums" data-testid="deal-fields-count">
                    {visibleFields}/{totalFields}
                  </Badge>
                )}
              </PopoverTrigger>
              <PopoverContent data-testid="deal-fields-popover" className="w-60">
                <PopoverTitle>{t('fields.title')}</PopoverTitle>
                <div className="mt-2.5 flex flex-col gap-1">
                  {DEAL_CARD_FIELD_KEYS.map((field) => (
                    <label
                      key={field}
                      className="flex cursor-pointer items-center gap-2.5 rounded-md px-1.5 py-1 text-sm text-foreground hover:bg-muted/50 max-md:min-h-11"
                    >
                      <Checkbox
                        data-testid={`deal-field-toggle-${field}`}
                        checked={activeCardFields[field]}
                        onCheckedChange={() => onToggleCardField?.(field)}
                      />
                      <span>{t(FIELD_LABELS[field])}</span>
                    </label>
                  ))}
                </div>
                {hasHiddenFields && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="deal-fields-reset"
                    className={`mt-2 w-full ${PHONE_TARGET}`}
                    onClick={() => {
                      if (onResetCardFields) {
                        onResetCardFields();
                      } else if (onToggleCardField) {
                        for (const field of DEAL_CARD_FIELD_KEYS) {
                          if (!activeCardFields[field]) onToggleCardField(field);
                        }
                      }
                    }}
                  >
                    {t('fields.reset')}
                  </Button>
                )}
              </PopoverContent>
            </Popover>
          )}
        </>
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
