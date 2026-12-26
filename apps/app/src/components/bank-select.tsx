// SPDX-License-Identifier: AGPL-3.0-only
// A bank chosen from the list kept as data in @ludy/l10n-vn (#2897): a search box that narrows the list (code, short name or full name, any case, no diacritics needed) and the select the person picks
// from. The value is the bank's code or '' for none. The bank already chosen stays in the select while the search hides it, so a search never changes the value by itself.
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslations } from 'use-intl';
import { VN_BANKS, bankByCode, searchBanks, type VnBank } from '@ludy/l10n-vn';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { cn } from '@ludy/ui/lib/utils';
import { PHONE_TARGET } from '../lib/touch-target.ts';

/** The text a bank shows in the select and in a record: its short name, then its full name. */
export const bankLabel = (bank: VnBank): string => (bank.shortName === bank.name ? bank.name : `${bank.shortName} - ${bank.name}`);

// `emptyLabel` is the words of the empty choice where it means something other than "not chosen yet" (the bank of a recorded account number, where it says no bank is kept, #6732).
export function BankSelect({
  id,
  value,
  disabled,
  emptyLabel,
  variant = 'stacked',
  onChange,
}: {
  id: string;
  value: string;
  disabled?: boolean;
  emptyLabel?: string;
  variant?: 'stacked' | 'combobox';
  onChange: (code: string) => void;
}) {
  const t = useTranslations('hrEmployees');
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const optionRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const hits = searchBanks(query);
  const chosen = value === '' ? undefined : (bankByCode(value) ?? undefined);
  const placeholderLabel = emptyLabel ?? t('bankChoose');
  const clampedIndex = hits.length === 0 || activeIndex < 0 ? -1 : Math.min(activeIndex, hits.length - 1);
  const activeBankCode = clampedIndex >= 0 ? hits[clampedIndex]?.code : undefined;

  useEffect(() => {
    if (variant !== 'combobox' || !open || !activeBankCode) return;
    optionRefs.current.get(activeBankCode)?.scrollIntoView?.({ block: 'nearest' });
  }, [variant, open, activeBankCode]);

  if (variant === 'combobox') {
    const listboxId = `${id}-listbox`;
    const initialActiveIndexFor = (searchText: string): number => {
      const list = searchBanks(searchText);
      if (searchText.trim() !== '') return list.length > 0 ? 0 : -1;
      return value ? list.findIndex((bank) => bank.code === value) : -1;
    };
    const closePopover = () => {
      setOpen(false);
      setQuery('');
      setActiveIndex(-1);
    };
    const selectCode = (code: string) => {
      onChange(code);
      closePopover();
    };
    const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closePopover();
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (hits.length > 0) setActiveIndex((idx) => (idx < 0 ? 0 : Math.min(idx + 1, hits.length - 1)));
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        if (hits.length > 0) setActiveIndex((idx) => (idx < 0 ? hits.length - 1 : Math.max(idx - 1, 0)));
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        if (clampedIndex >= 0 && hits[clampedIndex]) {
          selectCode(hits[clampedIndex].code);
        }
      }
    };

    return (
      <Popover
        open={open}
        onOpenChange={(next) => {
          if (next) {
            setOpen(true);
            setQuery('');
            setActiveIndex(initialActiveIndexFor(''));
          } else {
            closePopover();
          }
        }}
      >
        <PopoverTrigger
          id={id}
          type="button"
          disabled={disabled}
          role="combobox"
          aria-expanded={open}
          aria-haspopup="listbox"
          aria-controls={open ? listboxId : undefined}
          className={cn(
            'flex h-8 w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-field-border bg-transparent px-2.5 py-1 text-left text-sm transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 dark:bg-input/30',
            PHONE_TARGET,
          )}
          data-testid="hr-bank-combobox-trigger"
        >
          <span className={cn('truncate', !chosen && 'text-muted-foreground')}>
            {chosen ? bankLabel(chosen) : placeholderLabel}
          </span>
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            className={cn('size-4 shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')}
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-80 p-2" data-testid="hr-bank-combobox-popover">
          <div className="space-y-2">
            <div>
              <Label htmlFor={`${id}-search`} className="sr-only">
                {t('bankSearch')}
              </Label>
              <Input
                id={`${id}-search`}
                className={PHONE_TARGET}
                value={query}
                placeholder={t('bankSearch')}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                autoFocus
                aria-controls={listboxId}
                aria-activedescendant={
                  clampedIndex >= 0 && hits[clampedIndex] ? `${id}-opt-${hits[clampedIndex].code}` : undefined
                }
                onChange={(e) => {
                  const nextQuery = e.target.value;
                  setQuery(nextQuery);
                  setActiveIndex(initialActiveIndexFor(nextQuery));
                }}
                onKeyDown={handleSearchKeyDown}
                data-testid="hr-bank-search"
              />
            </div>
            <div
              id={listboxId}
              role="listbox"
              aria-label={t('bankName')}
              className="max-h-60 space-y-0.5 overflow-y-auto"
              data-testid="hr-bank-listbox"
            >
              <button
                type="button"
                role="option"
                aria-selected={value === ''}
                onClick={() => selectCode('')}
                className={cn(
                  'flex w-full items-center justify-between rounded-md px-2 py-1.5 text-left text-sm text-muted-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring',
                  PHONE_TARGET,
                  value === '' && 'bg-primary/10 font-medium text-primary',
                )}
                data-testid="hr-bank-option-empty"
              >
                <span className="truncate">{placeholderLabel}</span>
              </button>
              {hits.map((bank, index) => {
                const selected = value === bank.code;
                const active = index === clampedIndex;
                return (
                  <button
                    key={bank.code}
                    id={`${id}-opt-${bank.code}`}
                    ref={(node) => {
                      if (node) optionRefs.current.set(bank.code, node);
                      else optionRefs.current.delete(bank.code);
                    }}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={() => selectCode(bank.code)}
                    className={cn(
                      'flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring',
                      PHONE_TARGET,
                      active && !selected && 'bg-muted/70',
                      selected && 'bg-primary/10 font-medium text-primary',
                    )}
                    data-testid={`hr-bank-option-${bank.code}`}
                  >
                    <span className="truncate">{bankLabel(bank)}</span>
                  </button>
                );
              })}
              {hits.length === 0 && query.trim() !== '' && (
                <p className="px-2 py-2 text-xs text-muted-foreground" data-testid="hr-bank-no-results">
                  {t('bankNone', { total: String(VN_BANKS.length) })}
                </p>
              )}
            </div>
          </div>
        </PopoverContent>
      </Popover>
    );
  }

  const options: readonly VnBank[] = chosen && !hits.some((bank) => bank.code === chosen.code) ? [chosen, ...hits] : hits;
  return (
    <div className="space-y-1">
      <Label htmlFor={`${id}-search`} className="sr-only">
        {t('bankSearch')}
      </Label>
      <Input id={`${id}-search`} className={PHONE_TARGET} value={query} placeholder={t('bankSearch')} disabled={disabled} autoComplete="off" onChange={(e) => setQuery(e.target.value)} data-testid="hr-bank-search" />
      <NativeSelect id={id} className={`w-full max-w-full ${PHONE_TARGET}`} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} data-testid="hr-bank-select">
        <NativeSelectOption value="">{placeholderLabel}</NativeSelectOption>
        {options.map((bank) => (
          <NativeSelectOption key={bank.code} value={bank.code}>
            {bankLabel(bank)}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      {options.length === 0 && query.trim() !== '' && <p className="text-xs text-subtle-foreground">{t('bankNone', { total: String(VN_BANKS.length) })}</p>}
    </div>
  );
}
