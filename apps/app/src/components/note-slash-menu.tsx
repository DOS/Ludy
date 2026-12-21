// SPDX-License-Identifier: AGPL-3.0-only
// Keyboard-navigable slash (/) block insert menu and live [[ wikilink picker
// for the Notes editor (Wave 14D Slice 2, #6954; caret-anchored floating popovers Wave 22 Slice 4, #9219).
import { useEffect, useMemo, type CSSProperties, type Ref } from 'react';
import { useTranslations } from 'use-intl';
import type { NoteSummary } from '@ludy/kernel-contract';
import { cn } from '@ludy/ui/lib/utils';
import type { FloatingCaretPopoverPosition } from '../lib/caret-coordinates.ts';
import {
  NOTE_SLASH_CATEGORIES,
  filterWikilinkNotes,
  type NoteSlashCommandCategory,
  type NoteSlashCommandId,
  type NoteSlashCommandItem,
} from '../lib/note-editor-commands.ts';
import { normalizeWikiTitle } from '../lib/notes.ts';
import { VisibilityBadge } from './notes-panel.tsx';

function buildAnchorStyle(
  anchorPosition: FloatingCaretPopoverPosition | null | undefined,
  constrainHeight = true,
): CSSProperties | undefined {
  if (!anchorPosition) return undefined;
  return {
    left: `${anchorPosition.left}px`,
    width: `${anchorPosition.maxWidth}px`,
    maxWidth: `${anchorPosition.maxWidth}px`,
    ...(constrainHeight ? { maxHeight: `${anchorPosition.maxHeight}px` } : {}),
    ...(anchorPosition.placement === 'top' && anchorPosition.bottomOffset !== undefined
      ? { bottom: `${anchorPosition.bottomOffset}px` }
      : anchorPosition.top !== undefined
        ? { top: `${anchorPosition.top}px` }
        : {}),
  };
}

function buildListMaxHeightStyle(
  anchorPosition: FloatingCaretPopoverPosition | null | undefined,
): CSSProperties | undefined {
  if (!anchorPosition) return undefined;
  return { maxHeight: `${Math.max(0, anchorPosition.maxHeight - 40)}px` };
}

export function NoteSlashMenu({
  listboxId,
  commands,
  activeIndex,
  onPick,
  anchorPosition,
  menuRef,
}: {
  listboxId: string;
  commands: readonly NoteSlashCommandItem[];
  activeIndex: number;
  onPick: (commandId: NoteSlashCommandId) => void;
  anchorPosition?: FloatingCaretPopoverPosition | null | undefined;
  menuRef?: Ref<HTMLDivElement> | undefined;
}) {
  const t = useTranslations('notes');

  useEffect(() => {
    if (typeof document === 'undefined' || commands.length === 0) return;
    const option = document.getElementById(`${listboxId}-opt-${activeIndex}`);
    if (option && typeof option.scrollIntoView === 'function') {
      option.scrollIntoView({ block: 'nearest' });
    }
  }, [listboxId, activeIndex, commands.length]);

  const grouped = useMemo(() => {
    const byCategory = new Map<NoteSlashCommandCategory, Array<{ cmd: NoteSlashCommandItem; idx: number }>>();
    for (let idx = 0; idx < commands.length; idx++) {
      const cmd = commands[idx]!;
      const bucket = byCategory.get(cmd.category);
      if (bucket) {
        bucket.push({ cmd, idx });
      } else {
        byCategory.set(cmd.category, [{ cmd, idx }]);
      }
    }
    const ordered: Array<{ category: NoteSlashCommandCategory; items: Array<{ cmd: NoteSlashCommandItem; idx: number }> }> = [];
    for (const category of NOTE_SLASH_CATEGORIES) {
      const items = byCategory.get(category);
      if (items && items.length > 0) {
        ordered.push({ category, items });
      }
    }
    return ordered;
  }, [commands]);

  return (
    <div
      ref={menuRef}
      data-testid="note-slash-menu-container"
      data-caret-anchored={anchorPosition ? 'true' : undefined}
      data-placement={anchorPosition?.placement}
      style={buildAnchorStyle(anchorPosition)}
      className={cn(
        'flex flex-col overflow-hidden rounded-md border border-border bg-popover p-1.5 text-xs text-popover-foreground shadow-sm [--tw-inset-shadow:var(--specular-top)]',
        'motion-safe:transition-opacity motion-safe:duration-(--dur-fast) motion-safe:ease-out',
        anchorPosition && 'fixed z-50 max-w-[calc(100vw-1.5rem)]',
      )}
    >
      <p className="shrink-0 px-2 py-0.5 text-xs text-subtle-foreground">{t('slashMenu.hint')}</p>
      {commands.length === 0 ? (
        <p role="status" className="px-2 py-1 text-subtle-foreground">
          {t('slashMenu.noMatches')}
        </p>
      ) : (
        <div
          id={listboxId}
          role="listbox"
          aria-label={t('slashMenu.label')}
          data-testid="note-slash-menu"
          style={buildListMaxHeightStyle(anchorPosition)}
          className="mt-1 min-h-0 max-h-72 flex-1 space-y-2 overflow-y-auto"
        >
          {grouped.map(({ category, items }) => {
            const headingId = `${listboxId}-cat-${category}`;
            return (
              <div key={category} role="group" aria-labelledby={headingId} className="space-y-0.5">
                <p
                  id={headingId}
                  data-testid={`note-slash-category-${category}`}
                  className="px-2 pt-1 text-xs font-medium tracking-wide text-subtle-foreground uppercase"
                >
                  {t(`slashMenu.categories.${category}`)}
                </p>
                {items.map(({ cmd, idx }) => {
                  const selected = idx === activeIndex;
                  return (
                    <button
                      key={cmd.id}
                      id={`${listboxId}-opt-${idx}`}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      aria-selected={selected}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => onPick(cmd.id)}
                      data-testid={`note-slash-option-${cmd.id}`}
                      className={
                        selected
                          ? 'flex w-full items-center justify-between gap-2 rounded bg-muted px-2 py-1.5 text-left font-medium text-foreground max-md:min-h-11'
                          : 'flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-foreground hover:bg-muted/50 max-md:min-h-11'
                      }
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{cmd.label}</span>
                        <span className="block truncate text-xs font-normal text-muted-foreground">
                          {cmd.description}
                        </span>
                      </span>
                      <code className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
                        {cmd.shortcut}
                      </code>
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function NoteWikilinkMenu({
  listboxId,
  query,
  candidates,
  activeIndex,
  onPick,
  anchorPosition,
  menuRef,
}: {
  listboxId?: string;
  query: string;
  candidates: readonly NoteSummary[];
  activeIndex: number;
  onPick: (target: NoteSummary, duplicateTitle: boolean) => void;
  anchorPosition?: FloatingCaretPopoverPosition | null | undefined;
  menuRef?: Ref<HTMLDivElement> | undefined;
}) {
  const t = useTranslations('notes');

  const titleCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of candidates) {
      const key = normalizeWikiTitle(c.title);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }, [candidates]);

  const filtered = useMemo(() => filterWikilinkNotes(candidates, query, 8), [candidates, query]);

  useEffect(() => {
    if (typeof document === 'undefined' || !listboxId || filtered.length === 0) return;
    const option = document.getElementById(`${listboxId}-opt-${activeIndex}`);
    if (option && typeof option.scrollIntoView === 'function') {
      option.scrollIntoView({ block: 'nearest' });
    }
  }, [listboxId, activeIndex, filtered.length]);

  return (
    <div
      ref={menuRef}
      data-testid="note-wikilink-menu"
      data-caret-anchored={anchorPosition ? 'true' : undefined}
      data-placement={anchorPosition?.placement}
      style={buildAnchorStyle(anchorPosition, false)}
      className={cn(
        'motion-safe:transition-opacity motion-safe:duration-(--dur-fast) motion-safe:ease-out',
        anchorPosition && 'fixed z-50 max-w-[calc(100vw-1.5rem)]',
      )}
    >
      <div
        data-testid="note-wiki-autocomplete"
        style={anchorPosition ? { maxHeight: `${anchorPosition.maxHeight}px` } : undefined}
        className="flex flex-col overflow-hidden rounded-md border border-border bg-popover p-1.5 text-xs text-popover-foreground shadow-sm [--tw-inset-shadow:var(--specular-top)]"
      >
        <p className="shrink-0 px-2 py-0.5 text-xs text-subtle-foreground">{t('wikiLinks.hint')}</p>
        {filtered.length === 0 ? (
          <p role="status" className="px-2 py-1 text-subtle-foreground">
            {t('wikiLinks.noMatches')}
          </p>
        ) : (
          <div
            id={listboxId}
            role="listbox"
            aria-label={t('wikiLinks.suggestionsLabel')}
            style={buildListMaxHeightStyle(anchorPosition)}
            className="mt-1 min-h-0 max-h-72 flex-1 overflow-y-auto"
          >
            <ul role="none" className="mt-1 space-y-0.5">
              {filtered.map((item, idx) => {
                const selected = idx === activeIndex;
                const duplicateTitle = (titleCounts.get(normalizeWikiTitle(item.title)) ?? 0) > 1;
                return (
                  <li key={item.id} role="none">
                    <button
                      id={listboxId ? `${listboxId}-opt-${idx}` : undefined}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      aria-selected={selected}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => onPick(item, duplicateTitle)}
                      data-testid="note-wiki-option"
                      className={
                        selected
                          ? 'flex w-full items-center justify-between gap-2 rounded bg-muted px-2 py-1 text-left font-medium text-foreground max-md:min-h-11'
                          : 'flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left text-foreground hover:bg-muted/50 max-md:min-h-11'
                      }
                    >
                      <span className="truncate">{item.title}</span>
                      <VisibilityBadge note={item} />
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
