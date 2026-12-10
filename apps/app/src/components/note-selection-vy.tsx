// SPDX-License-Identifier: AGPL-3.0-only
// Inline Selection Vy controls, preview card, and 1-click undo bar for the Notes editor
// (Wave 16A Slice 2, #7873). Never auto-mutates note content; requires explicit user confirmation.
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  NOTE_SELECTION_TRANSFORM_MODES,
  type NoteSelectionTransformMode,
  type NoteSelectionTransformResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';

export interface NoteSelectionVyTriggersProps {
  disabled?: boolean | undefined;
  pendingMode?: NoteSelectionTransformMode | null | undefined;
  defaultOpen?: boolean | undefined;
  onSelectMode: (mode: NoteSelectionTransformMode) => void;
}

export function NoteSelectionVyTriggers({
  disabled = false,
  pendingMode = null,
  defaultOpen = false,
  onSelectMode,
}: NoteSelectionVyTriggersProps) {
  const t = useTranslations('notes');
  const [open, setOpen] = useState(defaultOpen);
  const busy = pendingMode !== null;

  return (
    <div className="flex flex-wrap items-center gap-1" data-testid="note-selection-vy-group">
      <Button
        type="button"
        variant={open ? 'secondary' : 'outline'}
        size="sm"
        disabled={disabled || busy}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-label={t('selectionVy.triggerAria')}
        data-testid="note-selection-vy-trigger"
        className="max-md:min-h-11"
      >
        {t('selectionVy.trigger')}
      </Button>
      {open &&
        NOTE_SELECTION_TRANSFORM_MODES.map((mode) => (
          <Button
            key={mode}
            type="button"
            variant="ghost"
            size="sm"
            loading={pendingMode === mode}
            disabled={disabled || busy}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onSelectMode(mode)}
            aria-label={t(`selectionVy.modes.${mode}`)}
            data-testid={`note-selection-vy-mode-${mode}`}
            className="max-md:min-h-11"
          >
            {t(`selectionVy.modes.${mode}`)}
          </Button>
        ))}
    </div>
  );
}

export interface NoteSelectionVyPanelProps {
  result: NoteSelectionTransformResult | null;
  pending?: boolean | undefined;
  pendingMode?: NoteSelectionTransformMode | null | undefined;
  canCreateTodos?: boolean | undefined;
  creatingTodos?: boolean | undefined;
  disabled?: boolean | undefined;
  onReplace: () => void;
  onInsert: () => void;
  onCreateTodos?: (() => void) | undefined;
  onDismiss: () => void;
}

export function NoteSelectionVyPanel({
  result,
  pending = false,
  pendingMode = null,
  canCreateTodos = false,
  creatingTodos = false,
  disabled = false,
  onReplace,
  onInsert,
  onCreateTodos,
  onDismiss,
}: NoteSelectionVyPanelProps) {
  const t = useTranslations('notes');

  if (!pending && !result) return null;

  return (
    <section
      aria-label={t('selectionVy.panelLabel')}
      data-testid="note-selection-vy-panel"
      className="space-y-2.5 rounded-md border border-border bg-card p-3"
    >
      {pending ? (
        <div className="flex items-center justify-between gap-2">
          <p className="text-sm text-subtle-foreground" role="status">
            {pendingMode
              ? t('selectionVy.runningMode', { mode: t(`selectionVy.modes.${pendingMode}`) })
              : t('selectionVy.running')}
          </p>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onDismiss}
            data-testid="note-selection-vy-dismiss"
            className="max-md:min-h-11"
          >
            {t('selectionVy.dismiss')}
          </Button>
        </div>
      ) : result ? (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-foreground">
              {t(`selectionVy.modes.${result.mode}`)}
            </span>
            <Badge
              variant={result.tainted ? 'proposal' : 'secondary'}
              data-testid="note-selection-vy-badge"
            >
              {result.tainted ? t('selectionVy.badgeSuggested') : t('selectionVy.badgeLocal')}
            </Badge>
            {result.ai !== 'used' && (
              <span className="text-xs text-subtle-foreground" data-testid="note-selection-vy-fallback-note">
                {t(`selectionVy.fallback.${result.ai}`)}
              </span>
            )}
          </div>
          <div
            data-testid="note-selection-vy-output"
            className="max-h-60 overflow-y-auto whitespace-pre-wrap rounded-md border border-border bg-muted/30 px-3 py-2 text-sm text-foreground"
          >
            {result.outputText}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="default"
              size="sm"
              disabled={disabled || result.outputText.trim().length === 0}
              onClick={onReplace}
              data-testid="note-selection-vy-replace"
              className="max-md:min-h-11"
            >
              {t('selectionVy.replace')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled || result.outputText.trim().length === 0}
              onClick={onInsert}
              data-testid="note-selection-vy-insert"
              className="max-md:min-h-11"
            >
              {t('selectionVy.insert')}
            </Button>
            {canCreateTodos && onCreateTodos && result.actionItems.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                loading={creatingTodos}
                disabled={disabled || creatingTodos}
                onClick={onCreateTodos}
                data-testid="note-selection-vy-create-todos"
                className="max-md:min-h-11"
              >
                {t('selectionVy.createTodos', { count: String(result.actionItems.length) })}
              </Button>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onDismiss}
              data-testid="note-selection-vy-dismiss"
              className="ml-auto max-md:min-h-11"
            >
              {t('selectionVy.dismiss')}
            </Button>
          </div>
        </>
      ) : null}
    </section>
  );
}

export interface NoteSelectionVyUndoBarProps {
  visible: boolean;
  disabled?: boolean | undefined;
  onUndo: () => void;
  onDismiss: () => void;
}

export function NoteSelectionVyUndoBar({
  visible,
  disabled = false,
  onUndo,
  onDismiss,
}: NoteSelectionVyUndoBarProps) {
  const t = useTranslations('notes');

  if (!visible) return null;

  return (
    <div
      role="status"
      data-testid="note-selection-vy-undo-bar"
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-1.5"
    >
      <span className="text-xs text-subtle-foreground">{t('selectionVy.appliedNotice')}</span>
      <div className="flex items-center gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled}
          onClick={onUndo}
          data-testid="note-selection-vy-undo"
          className="max-md:min-h-11"
        >
          {t('selectionVy.undo')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onDismiss}
          aria-label={t('selectionVy.dismiss')}
          className="max-md:min-h-11"
        >
          {t('selectionVy.dismiss')}
        </Button>
      </div>
    </div>
  );
}
