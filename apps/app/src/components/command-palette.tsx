// SPDX-License-Identifier: AGPL-3.0-only
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Dialog, DialogContent } from '@ludy/ui/components/dialog';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
import { findSubmenuEntry, moveActive, PALETTE_GROUPS, resolvePaletteResults, type PaletteEntry } from '../lib/palette.ts';

export type { PaletteEntry };

export interface CommandPalettePanelProps {
  entries: readonly PaletteEntry[];
  found?: readonly PaletteEntry[];
  search?: 'idle' | 'searching' | 'failed';
  query: string;
  onQueryChange: (query: string) => void;
  active: number;
  onActiveChange: (index: number) => void;
  activeSubmenu: PaletteEntry | null;
  onExitSubmenu: () => void;
  onRun: (entry: PaletteEntry | undefined) => void;
  inputRef?: RefObject<HTMLInputElement | null>;
}

// Exported separately so SSR unit tests can inspect the combobox/listbox contents without a browser portal.
export function CommandPalettePanel({
  entries,
  found = [],
  search = 'idle',
  query,
  onQueryChange,
  active,
  onActiveChange,
  activeSubmenu,
  onExitSubmenu,
  onRun,
  inputRef,
}: CommandPalettePanelProps) {
  const t = useTranslations('palette');
  const listId = useId();
  const results = useMemo(() => resolvePaletteResults(entries, query, found, activeSubmenu), [entries, query, found, activeSubmenu]);
  const isComposingRef = useRef(false);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // Enter and the arrows pick a candidate while an input method is composing; leave them to it.
    if (event.nativeEvent.isComposing || isComposingRef.current) return;
    if (event.key === 'Escape' && activeSubmenu) {
      event.preventDefault();
      event.stopPropagation();
      onExitSubmenu();
      return;
    }
    if (event.key === 'Backspace' && activeSubmenu && query === '') {
      event.preventDefault();
      onExitSubmenu();
      return;
    }
    const next = moveActive(event.key, active, results.length);
    if (next !== null) {
      event.preventDefault();
      onActiveChange(next);
      // Only keyboard moves scroll the list; a pointer hovering an option must not make it jump.
      document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter') {
      event.preventDefault();
      onRun(results[active]);
    }
  };

  return (
    <>
      <div className="flex items-center gap-2 border-b px-4 py-3 max-md:py-1.5">
        {activeSubmenu && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={onExitSubmenu}
            aria-label={`${t('back')}: ${activeSubmenu.label}`}
            title={`${t('back')}: ${activeSubmenu.label}`}
            data-testid="palette-back"
            className="shrink-0"
          >
            <span aria-hidden="true">←</span>
            <span>{activeSubmenu.label}</span>
          </Button>
        )}
        <input
          ref={inputRef}
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={results.length > 0 ? `${listId}-${active}` : undefined}
          aria-label={activeSubmenu ? activeSubmenu.label : t('label')}
          placeholder={activeSubmenu ? activeSubmenu.label : t('placeholder')}
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onCompositionStart={() => { isComposingRef.current = true; }}
          onCompositionEnd={() => { isComposingRef.current = false; }}
          onBlur={() => { isComposingRef.current = false; }}
          onKeyDown={onKeyDown}
          className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-subtle-foreground max-md:min-h-11"
        />
      </div>
      <ul id={listId} role="listbox" aria-label={activeSubmenu ? activeSubmenu.label : t('label')} className="max-h-[min(24rem,60vh)] overflow-y-auto p-1.5">
        {results.length === 0 && (activeSubmenu || search === 'idle') && <li className="px-3 py-6 text-center text-sm text-subtle-foreground">{t('empty')}</li>}
        {PALETTE_GROUPS.map((group) => {
          const inGroup = results.filter((r) => r.group === group);
          if (inGroup.length === 0) return null;
          return (
            <li key={group} role="presentation">
              <div className="px-3 pt-2 pb-1 text-xs text-subtle-foreground" aria-hidden="true">
                {t(`groups.${group}`)}
              </div>
              <ul role="group" aria-label={t(`groups.${group}`)}>
                {inGroup.map((entry) => {
                  const index = results.indexOf(entry);
                  const selected = index === active;
                  const hasChildren = Boolean(entry.children && entry.children.length > 0);
                  return (
                    <li
                      key={entry.id}
                      id={`${listId}-${index}`}
                      role="option"
                      aria-selected={selected}
                      onMouseMove={() => onActiveChange(index)}
                      onClick={() => onRun(entry)}
                      className={`flex cursor-pointer items-center justify-between gap-3 rounded-lg px-3 py-2 text-sm max-md:min-h-11 ${selected ? 'bg-primary/15 text-foreground' : 'text-muted-foreground'}`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium text-foreground">{entry.label}</div>
                        {entry.detail && <div className="truncate text-xs text-muted-foreground">{entry.detail}</div>}
                      </div>
                      {(entry.badge || hasChildren) && (
                        <div className="flex shrink-0 items-center gap-1.5">
                          {entry.badge && (
                            <Badge variant="secondary" className="max-w-44 font-normal">
                              <span className="truncate">{entry.badge}</span>
                            </Badge>
                          )}
                          {hasChildren && (
                            <span aria-hidden="true" className="text-xs text-subtle-foreground">
                              ›
                            </span>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </li>
          );
        })}
      </ul>
      {!activeSubmenu && search !== 'idle' && (
        <p role="status" className="border-t px-4 py-2 text-xs text-subtle-foreground">
          {t(search === 'searching' ? 'searching' : 'searchFailed')}
        </p>
      )}
      <p className="border-t bg-muted/50 px-4 py-2 text-xs text-muted-foreground">{t(activeSubmenu ? 'submenuHint' : 'hint')}</p>
    </>
  );
}

// The command palette (issue #439, #4525, #7771): a Base UI modal Dialog holding an editable combobox.
// The dialog traps focus, closes on Esc (or exits an active inline submenu) and restores focus on close;
// the input keeps focus while arrow keys move the active option (aria-activedescendant) and Enter runs it.
export function CommandPalette({
  entries,
  open,
  onOpenChange,
  found = [],
  search = 'idle',
  onQueryChange,
}: {
  entries: readonly PaletteEntry[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  found?: readonly PaletteEntry[];
  search?: 'idle' | 'searching' | 'failed';
  onQueryChange?: (query: string) => void;
}) {
  const t = useTranslations('palette');
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [submenuId, setSubmenuId] = useState<string | null>(null);
  const activeSubmenu = useMemo(() => findSubmenuEntry(entries, submenuId), [entries, submenuId]);
  const activeSubmenuId = activeSubmenu?.id ?? null;
  const results = useMemo(() => resolvePaletteResults(entries, query, found, activeSubmenu), [entries, query, found, activeSubmenu]);

  useEffect(() => {
    if (open) {
      setSubmenuId(null);
      setQuery('');
      setActive(0);
    } else {
      setSubmenuId(null);
    }
  }, [open]);

  useEffect(() => {
    setActive(0);
    onQueryChange?.(activeSubmenuId ? '' : query);
  }, [query, activeSubmenuId, onQueryChange]);
  // A refresh of the pending proposals can shorten the results under the same query: keep the active one in range.
  useEffect(() => setActive((current) => Math.min(current, Math.max(results.length - 1, 0))), [results]);

  const exitSubmenu = () => {
    setSubmenuId(null);
    setQuery('');
    setActive(0);
    input.current?.focus();
  };

  const run = (entry: PaletteEntry | undefined) => {
    if (!entry) return;
    if (entry.children && entry.children.length > 0) {
      setSubmenuId(entry.id);
      setQuery('');
      setActive(0);
      input.current?.focus();
      return;
    }
    setSubmenuId(null);
    onOpenChange(false);
    entry.run();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next, details) => {
        if (!next && activeSubmenu && details.reason === 'escape-key') {
          exitSubmenu();
          return;
        }
        if (!next) setSubmenuId(null);
        onOpenChange(next);
      }}
    >
      <DialogContent
        showCloseButton={false}
        initialFocus={input}
        aria-label={t('label')}
        className="top-[12vh] block max-w-[calc(100%-2rem)] translate-y-0 gap-0 overflow-hidden rounded-xl border bg-popover p-0 text-popover-foreground ring-0 sm:max-w-[36rem]"
      >
        <CommandPalettePanel
          entries={entries}
          found={found}
          search={search}
          query={query}
          onQueryChange={setQuery}
          active={active}
          onActiveChange={setActive}
          activeSubmenu={activeSubmenu}
          onExitSubmenu={exitSubmenu}
          onRun={run}
          inputRef={input}
        />
      </DialogContent>
    </Dialog>
  );
}
