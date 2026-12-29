// SPDX-License-Identifier: AGPL-3.0-only
// The time zone the public booking page shows its times in (#13817): it starts at the device's own, and a visitor who travels, uses a
// VPN or books for someone elsewhere picks another from a searchable list. A zone is named by place and offset, never its IANA name.
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Input } from '@ludy/ui/components/input';
import { Popover, PopoverContent, PopoverTrigger } from '@ludy/ui/components/popover';
import { cn } from '@ludy/ui/lib/utils';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { searchZones, zoneChoices, zoneSearchIndex } from '../lib/booking-zones.ts';
import { zoneLabel } from '../lib/calendar.ts';

export function BookingZonePicker({
  zone,
  detected,
  now,
  disabled = false,
  onChange,
}: {
  zone: string;
  detected: string;
  now: number;
  disabled?: boolean;
  onChange: (zone: string) => void;
}) {
  const t = useTranslations('booking');
  const id = useId();
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-1">
      <p id={`${id}-label`} className="text-sm font-medium text-foreground">
        {t('zonePicker.label')}
      </p>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          type="button"
          disabled={disabled}
          aria-labelledby={`${id}-label ${id}-value`}
          className="flex min-h-11 w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-field-border bg-transparent px-3 py-2 text-left text-sm text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50 sm:w-80 dark:bg-input/30"
          data-testid="booking-zone-trigger"
        >
          <span id={`${id}-value`} className="truncate">
            {zoneLabel(zone, t('zonePicker.vietnam'), now)}
          </span>
          <svg
            aria-hidden="true"
            viewBox="0 0 24 24"
            className="size-4 shrink-0 text-muted-foreground"
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="m6 9 6 6 6-6" />
          </svg>
        </PopoverTrigger>
        <PopoverContent align="start" className="p-2" aria-labelledby={`${id}-label`}>
          <ZoneList
            zone={zone}
            detected={detected}
            now={now}
            onPick={(next) => {
              onChange(next);
              setOpen(false);
            }}
          />
        </PopoverContent>
      </Popover>
    </div>
  );
}

// Mounted only while the panel is open, so a visitor who never opens it does not pay for the list, and each opening starts with no search.
function ZoneList({ zone, detected, now, onPick }: { zone: string; detected: string; now: number; onPick: (zone: string) => void }) {
  const t = useTranslations('booking');
  const { locale } = useLocaleSetting();
  const id = useId();
  const vietnam = t('zonePicker.vietnam');
  const [query, setQuery] = useState('');
  const searching = query.trim() !== '';
  const choices = useMemo(() => zoneChoices(detected, vietnam, now), [detected, vietnam, now]);
  const index = useMemo(() => (searching ? zoneSearchIndex(choices, locale, now) : null), [searching, choices, locale, now]);
  const hits = useMemo(() => (index ? searchZones(choices, index, query) : choices), [choices, index, query]);
  // The row the arrow keys are on: the zone in use when the list opens, the first match once a search is typed.
  const [active, setActive] = useState(() => choices.findIndex((c) => c.zone === zone));
  const activeZone = hits[active]?.zone;
  const activeRow = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    activeRow.current?.scrollIntoView?.({ block: 'nearest' });
  }, [activeZone]);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // Enter and the arrows belong to a Vietnamese input method while it composes a word.
    if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActive((i) => Math.min(i + 1, hits.length - 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((i) => Math.max(i - 1, 0));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (activeZone !== undefined) onPick(activeZone);
    }
  };

  return (
    <div className="space-y-2">
      <Input
        role="combobox"
        aria-expanded="true"
        aria-autocomplete="list"
        aria-controls={`${id}-list`}
        aria-activedescendant={activeZone === undefined ? undefined : `${id}-${active}`}
        aria-label={t('zonePicker.search')}
        placeholder={t('zonePicker.search')}
        className="h-11"
        value={query}
        maxLength={64}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(e.target.value.trim() === '' ? choices.findIndex((c) => c.zone === zone) : 0);
        }}
        onKeyDown={onKeyDown}
        data-testid="booking-zone-search"
      />
      <div id={`${id}-list`} role="listbox" aria-label={t('zonePicker.label')} className="max-h-60 overflow-y-auto">
        {hits.map((c, i) => (
          <button
            key={c.zone}
            id={`${id}-${i}`}
            ref={i === active ? activeRow : undefined}
            type="button"
            role="option"
            tabIndex={-1}
            aria-selected={c.zone === zone}
            className={cn(
              'flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-sm text-foreground hover:bg-muted',
              i === active && 'bg-muted',
              c.zone === zone && 'font-medium text-primary',
            )}
            onClick={() => onPick(c.zone)}
          >
            <span className="min-w-0 break-words">{c.label}</span>
            {c.zone === detected ? <span className="shrink-0 text-xs text-muted-foreground">{t('zonePicker.device')}</span> : null}
          </button>
        ))}
      </div>
      <p role="status" className={hits.length === 0 ? 'px-2 pb-1 text-sm text-muted-foreground' : 'sr-only'}>
        {hits.length === 0 ? t('zonePicker.none') : ''}
      </p>
    </div>
  );
}
