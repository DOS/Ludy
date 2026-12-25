// SPDX-License-Identifier: AGPL-3.0-only
// Compact Prepare Studio Field Alignment Toolbar & Keyboard Shortcuts Popover (Wave 49D, Slice 167, #12813).
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { STUDIO_ALIGNMENT_SHORTCUT_HINTS } from '../../features/sign/studio-field-alignment.ts';

export interface StudioAlignmentToolbarProps {
  readonly selectedCount: number;
  readonly samePageCount: number;
  readonly canAlign: boolean;
  readonly canDuplicate: boolean;
  readonly canCopyToNextPage?: boolean | undefined;
  readonly onSelectAllOnPage: () => void;
  readonly onAlignLeft: () => void;
  readonly onAlignTop: () => void;
  readonly onMatchWidth: () => void;
  readonly onDuplicate: () => void;
  readonly onCopyToNextPage?: (() => void) | undefined;
  readonly onDelete: () => void;
  readonly shortcutsOpen?: boolean | undefined;
  readonly onShortcutsOpenChange?: ((open: boolean) => void) | undefined;
  readonly nestedDialogOpen?: boolean | undefined;
}

export function StudioAlignmentToolbar({
  selectedCount,
  samePageCount,
  canAlign,
  canDuplicate,
  canCopyToNextPage = false,
  onSelectAllOnPage,
  onAlignLeft,
  onAlignTop,
  onMatchWidth,
  onDuplicate,
  onCopyToNextPage,
  onDelete,
  shortcutsOpen: controlledShortcutsOpen,
  onShortcutsOpenChange,
  nestedDialogOpen = false,
}: StudioAlignmentToolbarProps) {
  const t = useTranslations('sign.prepareStudio.selectionBar');
  const popoverId = useId();
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);

  const isControlled = controlledShortcutsOpen !== undefined;
  const shortcutsOpen = isControlled ? controlledShortcutsOpen : uncontrolledOpen;

  const setShortcutsOpen = useCallback(
    (next: boolean) => {
      if (!isControlled) {
        setUncontrolledOpen(next);
      }
      onShortcutsOpenChange?.(next);
    },
    [isControlled, onShortcutsOpenChange],
  );

  useEffect(() => {
    if (
      !shortcutsOpen ||
      nestedDialogOpen ||
      typeof document === 'undefined' ||
      typeof document.addEventListener !== 'function'
    ) {
      return;
    }
    const handleOutsidePointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (wrapperRef.current && target && !wrapperRef.current.contains(target)) {
        setShortcutsOpen(false);
      }
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setShortcutsOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('mousedown', handleOutsidePointerDown);
    document.addEventListener('keydown', handleEscape, true);
    return () => {
      document.removeEventListener('mousedown', handleOutsidePointerDown);
      document.removeEventListener('keydown', handleEscape, true);
    };
  }, [nestedDialogOpen, setShortcutsOpen, shortcutsOpen]);

  return (
    <div
      role="toolbar"
      aria-label={t('toolbarLabel')}
      data-testid="studio-field-align-bar"
      className="relative mb-3 flex flex-wrap items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5 shadow-xs [overflow-wrap:anywhere]"
    >
      <Badge
        variant="secondary"
        className="shrink-0 text-xs tabular-nums"
        data-testid="studio-selected-count-badge"
      >
        {t('selectedCount', { count: String(selectedCount) })}
      </Badge>

      {samePageCount >= 2 && selectedCount < samePageCount ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 shrink-0 text-xs"
          aria-label={t('selectAllOnPageTitle')}
          onClick={onSelectAllOnPage}
          data-testid="studio-select-page-fields-btn"
        >
          {t('selectAllOnPageButton')}
        </Button>
      ) : null}

      <div
        role="group"
        aria-label={t('alignmentGroupLabel')}
        className="flex flex-wrap items-center gap-1"
      >
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 shrink-0 text-xs aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          aria-disabled={!canAlign || undefined}
          aria-label={
            canAlign
              ? t('alignLeftTitle')
              : `${t('alignLeftButton')}: ${t('multiSelectHint')}`
          }
          onClick={() => {
            if (!canAlign) return;
            onAlignLeft();
          }}
          data-testid="studio-align-left-btn"
        >
          {t('alignLeftButton')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 shrink-0 text-xs aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          aria-disabled={!canAlign || undefined}
          aria-label={
            canAlign
              ? t('alignTopTitle')
              : `${t('alignTopButton')}: ${t('multiSelectHint')}`
          }
          onClick={() => {
            if (!canAlign) return;
            onAlignTop();
          }}
          data-testid="studio-align-top-btn"
        >
          {t('alignTopButton')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 shrink-0 text-xs aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          aria-disabled={!canAlign || undefined}
          aria-label={
            canAlign
              ? t('matchWidthTitle')
              : `${t('matchWidthButton')}: ${t('multiSelectHint')}`
          }
          onClick={() => {
            if (!canAlign) return;
            onMatchWidth();
          }}
          data-testid="studio-match-width-btn"
        >
          {t('matchWidthButton')}
        </Button>
      </div>

      <span
        role="separator"
        aria-orientation="vertical"
        className="hidden h-5 border-l border-border sm:inline-block"
      />

      <div
        role="group"
        aria-label={t('editGroupLabel')}
        className="flex flex-wrap items-center gap-1"
      >
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="min-h-11 shrink-0 text-xs aria-disabled:cursor-not-allowed aria-disabled:opacity-50 [overflow-wrap:anywhere]"
          aria-disabled={!canDuplicate || undefined}
          aria-label={t('duplicateTitle')}
          onClick={() => {
            if (!canDuplicate) return;
            onDuplicate();
          }}
          data-testid="studio-duplicate-field-btn"
        >
          {t('duplicateButton')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 shrink-0 text-xs aria-disabled:cursor-not-allowed aria-disabled:opacity-50 [overflow-wrap:anywhere]"
          aria-disabled={!canCopyToNextPage || !onCopyToNextPage || undefined}
          aria-label={
            canCopyToNextPage && onCopyToNextPage
              ? t('copyNextPageTitle')
              : canDuplicate
                ? `${t('copyNextPageButton')}: ${t('copyNextPageLastPageHint')}`
                : t('copyNextPageTitle')
          }
          onClick={() => {
            if (!canCopyToNextPage || !onCopyToNextPage) return;
            onCopyToNextPage();
          }}
          data-testid="studio-copy-next-page-btn"
        >
          {t('copyNextPageButton')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="min-h-11 shrink-0 text-xs text-destructive hover:text-destructive"
          aria-label={t('deleteTitle')}
          onClick={onDelete}
          data-testid="studio-delete-field-btn"
        >
          {t('deleteButton')}
        </Button>
      </div>

      <div
        ref={wrapperRef}
        className="relative ml-auto flex items-center"
        data-testid="studio-shortcuts-popover-wrapper"
      >
        <Button
          ref={triggerRef}
          type="button"
          size="sm"
          variant={shortcutsOpen ? 'secondary' : 'outline'}
          className="min-h-11 shrink-0 gap-1.5 text-xs"
          aria-expanded={shortcutsOpen}
          aria-controls={shortcutsOpen ? popoverId : undefined}
          aria-haspopup="dialog"
          aria-label={t('shortcutsButtonAria')}
          onClick={() => setShortcutsOpen(!shortcutsOpen)}
          data-testid="studio-shortcuts-popover-trigger"
        >
          <span aria-hidden="true" className="font-mono text-xs font-semibold">
            ?
          </span>
          <span>{t('shortcutsButton')}</span>
        </Button>

        {shortcutsOpen ? (
          <div
            id={popoverId}
            role="dialog"
            aria-label={t('shortcutsPopoverTitle')}
            data-testid="studio-shortcuts-popover"
            className="absolute right-0 top-full z-50 mt-1.5 w-72 max-w-[calc(100vw-2rem)] rounded-lg border border-border bg-popover p-3 text-popover-foreground shadow-sm [overflow-wrap:anywhere]"
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-foreground [overflow-wrap:anywhere]">
                {t('shortcutsPopoverTitle')}
              </h3>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="min-h-11 min-w-11 shrink-0 px-2 text-xs"
                aria-label={t('shortcutsCloseLabel')}
                onClick={() => {
                  setShortcutsOpen(false);
                  triggerRef.current?.focus();
                }}
                data-testid="studio-shortcuts-popover-close"
              >
                ×
              </Button>
            </div>
            <ul className="divide-y divide-border/60 rounded-md border border-border bg-muted/20">
              {STUDIO_ALIGNMENT_SHORTCUT_HINTS.map((hint) => (
                <li
                  key={hint.id}
                  className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-1.5 text-xs [overflow-wrap:anywhere]"
                  data-testid={`studio-shortcut-hint-${hint.id}`}
                >
                  <span className="min-w-0 text-foreground [overflow-wrap:anywhere]">
                    {t(hint.messageKey)}
                  </span>
                  <span className="flex shrink-0 items-center gap-1">
                    {hint.keys.map((keyLabel) => (
                      <kbd
                        key={`${hint.id}-${keyLabel}`}
                        className="inline-flex min-w-6 items-center justify-center rounded border border-border bg-background px-1.5 py-0.5 font-mono text-xs font-medium text-foreground"
                      >
                        {keyLabel}
                      </kbd>
                    ))}
                  </span>
                </li>
              ))}
            </ul>
            <p
              className="mt-2 text-xs text-muted-foreground [overflow-wrap:anywhere]"
              data-testid="studio-shortcuts-safety-note"
            >
              {t('shortcutsSafetyNote')}
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
}
