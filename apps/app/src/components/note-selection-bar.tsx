// SPDX-License-Identifier: AGPL-3.0-only
// Contextual selection action bar rendered above the Notes editor textarea when text is highlighted
// (Wave 16A Slice 1, #7872). Provides inline formatting, 1-click personal to-do creation, and an
// extensible slot (`extraActions`) for Slice 2 (@Vy) and Slice 3 (Share to Comms).
import type { ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { StickyActionBar } from '@ludy/ui/components/sticky-action-bar';
import type { MarkdownFormat } from '../lib/markdown-edit.ts';

export interface SelectionStats {
  chars: number;
  words: number;
}

export function computeSelectionStats(text: string): SelectionStats {
  const trimmed = text.trim();
  return {
    chars: text.length,
    words: trimmed === '' ? 0 : trimmed.split(/\s+/).length,
  };
}

const SELECTION_FORMATS: ReadonlyArray<Extract<MarkdownFormat, 'bold' | 'italic' | 'code' | 'quote'>> = [
  'bold',
  'italic',
  'code',
  'quote',
];

export interface NoteSelectionBarProps {
  selectedText: string;
  disabled?: boolean | undefined;
  canMakeTodo?: boolean | undefined;
  makeTodoPending?: boolean | undefined;
  onFormat: (format: MarkdownFormat) => void;
  onMakeTodo?: (() => void) | undefined;
  extraActions?: ReactNode | undefined;
}

export function NoteSelectionBar({
  selectedText,
  disabled = false,
  canMakeTodo = false,
  makeTodoPending = false,
  onFormat,
  onMakeTodo,
  extraActions,
}: NoteSelectionBarProps) {
  const t = useTranslations('notes');

  if (selectedText.length === 0) return null;

  const { words, chars } = computeSelectionStats(selectedText);

  return (
    <StickyActionBar
      placement="card-footer"
      role="toolbar"
      aria-label={t('selectionBar.label')}
      data-testid="note-selection-bar"
      className="gap-1.5 rounded-md border border-border bg-muted/40 px-2.5 py-1.5"
      status={
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary" data-testid="note-selection-count" className="tabular-nums">
            {t('selectionBar.count', { words: String(words), chars: String(chars) })}
          </Badge>
          <div className="flex flex-wrap items-center gap-1">
            {SELECTION_FORMATS.map((kind) => (
              <Button
                key={kind}
                type="button"
                variant="ghost"
                size="sm"
                disabled={disabled}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onFormat(kind)}
                aria-label={t(`selectionBar.actions.${kind}`)}
                data-testid={`note-selection-format-${kind}`}
                className="max-md:min-h-11"
              >
                {t(`toolbar.${kind}`)}
              </Button>
            ))}
          </div>
        </div>
      }
      actions={
        <>
          {extraActions}
          {canMakeTodo && onMakeTodo && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              loading={makeTodoPending}
              disabled={disabled || makeTodoPending}
              onMouseDown={(e) => e.preventDefault()}
              onClick={onMakeTodo}
              aria-label={t('selectionBar.makeTodo')}
              data-testid="note-selection-make-todo"
              className="max-md:min-h-11"
            >
              {t('selectionBar.makeTodo')}
            </Button>
          )}
        </>
      }
    />
  );
}
