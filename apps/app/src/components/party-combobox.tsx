// SPDX-License-Identifier: AGPL-3.0-only
// The party picker of the voucher forms (#8167): a searchable combobox on the server's `q` filter (finance.parties.pick: name and tax code, customers too), so a party after the first 500 names can still be chosen.
// It shows its own notice whenever the list was cut (`truncated`), keeps the chosen party on screen with its name even when it is outside the first 500 (the server adds the chosen id back), and works from the
// keyboard: arrow keys open and move, Enter picks, Escape closes the list without closing the panel it sits in; focus alone does not open it, so a form that focuses its first field is not covered by a list. It replaces a plain select that listed the first 500 parties and said nothing.
import { useQuery } from '@tanstack/react-query';
import { useId, useState, type ComponentProps, type KeyboardEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { cn } from '@ludy/ui/lib/utils';
import { errorMessage, orpc } from '../lib/api.ts';
import { useDebounced } from '../lib/use-debounced.ts';
import { ErrorText } from './ui.tsx';

type Option = { kind: 'none'; id: string; label: string } | { kind: 'party'; id: string; partyId: string; name: string; taxCode: string | null };

type InputProps = Omit<ComponentProps<typeof Input>, 'value' | 'onChange' | 'role' | 'type'>;

export function PartyCombobox({
  value,
  onChange,
  noneLabel,
  inputProps,
  testId,
  enabled = true,
}: {
  // The chosen party id, '' for none.
  value: string;
  onChange: (partyId: string) => void;
  // The words of the "no party" choice, listed first while nothing is typed.
  noneLabel: string;
  // The id, aria-label and describedby of the field this sits in.
  inputProps?: InputProps | undefined;
  testId?: string | undefined;
  enabled?: boolean | undefined;
}) {
  const t = useTranslations('partyPicker');
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  // What is typed; null while the box shows the chosen party.
  const [typed, setTyped] = useState<string | null>(null);
  const term = (typed ?? '').trim().slice(0, 100);
  const debounced = useDebounced(term, 250);
  const settling = term !== debounced;
  // The first 500 parties (or the ones matching what was typed), and whether more matched than that.
  const page = useQuery({ ...orpc.parties.pick.queryOptions({ input: { all: true, ...(debounced !== '' ? { q: debounced } : {}) } }), enabled, retry: false });
  const known = page.data?.items.find((p) => p.id === value);
  // A chosen party outside the page the box shows: asked for by id, so its name stays on screen.
  const needsName = enabled && value !== '' && !known && page.data !== undefined;
  const chosen = useQuery({ ...orpc.parties.pick.queryOptions({ input: { all: true, include: [value] } }), enabled: needsName, retry: false });
  const chosenParty = known ?? chosen.data?.items.find((p) => p.id === value);
  const options: Option[] = [
    ...(term === '' ? [{ kind: 'none' as const, id: `${listId}-none`, label: noneLabel }] : []),
    ...(page.data?.items ?? []).map((p) => ({ kind: 'party' as const, id: `${listId}-p-${p.id}`, partyId: p.id, name: p.name, taxCode: p.taxCode })),
  ];
  const active = options.length === 0 ? -1 : Math.min(activeIndex, options.length - 1);
  const listMounted = open && !page.error && options.length > 0;
  const shown = typed ?? chosenParty?.name ?? '';
  const truncated = page.data?.truncated === true;

  const pick = (option: Option) => {
    onChange(option.kind === 'none' ? '' : option.partyId);
    setTyped(null);
    setOpen(false);
    setActiveIndex(0);
  };
  const move = (delta: number) => {
    if (!open) {
      setOpen(true);
      setActiveIndex(delta > 0 ? 0 : Math.max(0, options.length - 1));
      return;
    }
    if (options.length === 0) return;
    const next = (active + delta + options.length) % options.length;
    setActiveIndex(next);
    const id = options[next]?.id;
    if (id) document.getElementById(id)?.scrollIntoView({ block: 'nearest' });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      move(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      move(-1);
    } else if (event.key === 'Enter' && !event.nativeEvent.isComposing && event.keyCode !== 229 && open && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      const option = options[active];
      if (option) pick(option);
    } else if (event.key === 'Escape' && open) {
      // Close the list without closing the panel the picker sits in.
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent.stopPropagation();
      setOpen(false);
      setTyped(null);
    }
  };

  return (
    <div
      className="relative"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setOpen(false);
          setTyped(null);
        }
      }}
    >
      <div className="flex items-center gap-1.5">
        <Input
          {...inputProps}
          type="text"
          role="combobox"
          maxLength={100}
          autoComplete="off"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={listMounted ? listId : undefined}
          aria-activedescendant={listMounted && options[active] ? options[active].id : undefined}
          className={cn('mt-1 w-full', inputProps?.className)}
          placeholder={t('placeholder')}
          value={shown}
          data-testid={testId}
          onClick={() => setOpen(true)}
          onChange={(event) => {
            setTyped(event.target.value);
            setOpen(true);
            setActiveIndex(0);
          }}
          onKeyDown={onKeyDown}
        />
        {value !== '' && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="mt-1 shrink-0 max-md:min-h-11"
            aria-label={t('clearAria')}
            onClick={() => {
              onChange('');
              setTyped(null);
              setOpen(false);
            }}
          >
            {t('clear')}
          </Button>
        )}
      </div>
      {open && (
        <div className="absolute z-20 mt-1 max-h-56 w-full overflow-y-auto rounded-md border border-border bg-popover p-1 text-sm shadow-md">
          {page.error ? (
            <ErrorText>{errorMessage(page.error)}</ErrorText>
          ) : (
            <>
              {options.length > 0 ? (
                <ul id={listId} role="listbox" aria-label={t('results')}>
                  {options.map((option, index) => (
                    <li
                      key={option.id}
                      id={option.id}
                      role="option"
                      aria-selected={index === active}
                      className={cn('flex cursor-pointer items-center justify-between gap-2 rounded px-2.5 py-1.5 max-md:min-h-11', index === active ? 'bg-accent text-accent-foreground' : 'text-foreground hover:bg-muted')}
                      onMouseEnter={() => setActiveIndex(index)}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => pick(option)}
                    >
                      {option.kind === 'none' ? (
                        <span className="truncate font-medium">{option.label}</span>
                      ) : (
                        <>
                          <span className="min-w-0 truncate">{option.name}</span>
                          {option.taxCode && <span className="shrink-0 font-mono text-xs text-muted-foreground">{option.taxCode}</span>}
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              ) : !page.isPending && !settling ? (
                <p className="px-2.5 py-1.5 text-xs text-muted-foreground">{t('noMatch')}</p>
              ) : null}
              {(page.isPending || settling) && (
                <p className="px-2.5 py-1.5 text-xs text-muted-foreground" role="status">
                  {t('loading')}
                </p>
              )}
            </>
          )}
        </div>
      )}
      {truncated && (
        <p className="mt-1 text-xs text-warning" role="status" data-testid="party-picker-truncated">
          {t('truncated')}
        </p>
      )}
    </div>
  );
}
