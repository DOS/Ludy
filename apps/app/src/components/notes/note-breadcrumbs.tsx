// SPDX-License-Identifier: AGPL-3.0-only
// Clickable multi-level breadcrumb trail and safe reparenting picker for Notes (Wave 19B Slice 1, Refs #8776, Refs #8774).
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { NOTE_MAX_DEPTH, type Note, type NoteSummary } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { errorMessage } from '../../lib/api.ts';
import {
  buildNoteBreadcrumbs,
  getNoteSubtreeHeight,
  getNoteSubtreeIds,
  type NotesSearch,
} from '../../lib/notes.ts';
import { ErrorText } from '../ui.tsx';

export interface ReparentTargetOption<T> {
  note: T;
  depth: number;
  pathLabel: string;
}

/**
 * Filters candidate parent notes for safe reparenting:
 * excludes self, all descendants (no cycles), trashed notes, private parents for org notes,
 * foreign-author parents for private notes, read-only foreign org notes for non-managers,
 * and any target where `targetDepth + 1 + subtreeHeight > maxDepth` (default 5).
 */
export function filterReparentTargets<
  T extends Pick<
    NoteSummary,
    'id' | 'title' | 'parentNoteId' | 'visibility' | 'authorUserId' | 'deletedAt' | 'mine' | 'editableByOrg'
  >,
>(
  note: Pick<Note, 'id' | 'parentNoteId' | 'visibility' | 'authorUserId'>,
  notes: readonly T[],
  options: { isOrgManager: boolean; maxDepth?: number },
): Array<ReparentTargetOption<T>> {
  const maxDepth = options.maxDepth ?? NOTE_MAX_DEPTH;
  const subtreeIds = getNoteSubtreeIds(note.id, notes);
  const subtreeHeight = getNoteSubtreeHeight(note.id, notes);
  const byId = new Map<string, T>();
  for (const item of notes) byId.set(item.id, item);

  const trailOf = (id: string): T[] => {
    const trail: T[] = [];
    const seen = new Set<string>();
    let cur: string | null = id;
    let hops = 0;
    while (cur !== null && hops < 10) {
      if (seen.has(cur)) break;
      const item = byId.get(cur);
      if (!item) break;
      seen.add(cur);
      trail.push(item);
      cur = item.parentNoteId ?? null;
      hops += 1;
    }
    trail.reverse();
    return trail;
  };

  const out: Array<ReparentTargetOption<T>> = [];

  for (const cand of notes) {
    if (subtreeIds.has(cand.id)) continue;
    if (cand.deletedAt !== null) continue;
    if (note.visibility === 'org' && cand.visibility === 'private') continue;
    if (note.visibility === 'private' && cand.authorUserId !== note.authorUserId) continue;

    const canAttachUnder =
      cand.mine || (cand.visibility === 'org' && (cand.editableByOrg === true || options.isOrgManager));
    if (!canAttachUnder) continue;

    const trail = trailOf(cand.id);
    const targetDepth = trail.length;
    if (targetDepth + 1 + subtreeHeight > maxDepth) continue;

    out.push({
      note: cand,
      depth: targetDepth,
      pathLabel: trail.map((item) => item.title).join(' / '),
    });
  }

  return out;
}

export interface NoteBreadcrumbsProps {
  note: Pick<Note, 'id' | 'title' | 'parentNoteId' | 'visibility' | 'authorUserId' | 'deletedAt'>;
  notes: readonly NoteSummary[];
  slug: string;
  back: NotesSearch;
  canReparent: boolean;
  isOrgManager: boolean;
  pending?: boolean | undefined;
  disabled?: boolean | undefined;
  error?: unknown;
  onReparent: (nextParentNoteId: string | null) => void;
}

export function NoteBreadcrumbs({
  note,
  notes,
  slug,
  back,
  canReparent,
  isOrgManager,
  pending,
  disabled,
  error,
  onReparent,
}: NoteBreadcrumbsProps) {
  const t = useTranslations('notes');
  const selectId = useId();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [selectedParentId, setSelectedParentId] = useState<string>(note.parentNoteId ?? '');
  const prevParentRef = useRef<string | null | undefined>(note.parentNoteId);

  useEffect(() => {
    setSelectedParentId(note.parentNoteId ?? '');
    if (prevParentRef.current !== note.parentNoteId) {
      prevParentRef.current = note.parentNoteId;
      setPickerOpen(false);
    }
  }, [note.id, note.parentNoteId]);

  const notePool = useMemo(() => {
    const exists = notes.some((item) => item.id === note.id);
    if (exists) {
      return notes.map((item) =>
        item.id === note.id
          ? { ...item, title: note.title, parentNoteId: note.parentNoteId ?? null }
          : item,
      );
    }
    return [
      ...notes,
      {
        id: note.id,
        title: note.title,
        parentNoteId: note.parentNoteId ?? null,
        visibility: note.visibility,
        authorUserId: note.authorUserId,
        deletedAt: note.deletedAt,
        mine: true,
        editableByOrg: false,
      },
    ];
  }, [notes, note.id, note.title, note.parentNoteId, note.visibility, note.authorUserId, note.deletedAt]);

  const trail = useMemo(() => buildNoteBreadcrumbs(note.id, notePool), [note.id, notePool]);
  const ancestors = trail.length > 1 ? trail.slice(0, -1) : [];
  const hasUnloadedParent = Boolean(note.parentNoteId) && ancestors.length === 0;

  const reparentTargets = useMemo(
    () => (canReparent ? filterReparentTargets(note, notes, { isOrgManager }) : []),
    [canReparent, note, notes, isOrgManager],
  );

  const currentParentValue = note.parentNoteId ?? '';
  const hasCurrentParentInTargets =
    currentParentValue === '' || reparentTargets.some((target) => target.note.id === currentParentValue);
  const currentParentFallbackLabel =
    ancestors.length > 0 ? ancestors[ancestors.length - 1]!.title : t('wiki.openParentPage');
  const hasChange = selectedParentId !== currentParentValue;

  const handleTogglePicker = () => {
    setSelectedParentId(currentParentValue);
    setPickerOpen((open) => !open);
  };

  const handleApply = () => {
    if (!hasChange || pending || disabled) return;
    onReparent(selectedParentId === '' ? null : selectedParentId);
  };

  return (
    <div className="space-y-2" data-testid="note-breadcrumbs">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <nav aria-label={t('wiki.breadcrumbsLabel')} className="min-w-0 flex-1">
          <ol className="flex min-w-0 flex-wrap items-center gap-1 text-xs text-subtle-foreground">
            <li className="inline-flex items-center gap-1">
              <ProjectIcon name="folderTree" className="size-3.5 shrink-0 text-muted-foreground" />
              <Link
                to="/o/$slug/notes"
                params={{ slug }}
                search={back}
                className="inline-flex min-h-11 items-center text-subtle-foreground hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:px-2 md:min-h-0"
                data-testid="note-breadcrumb-root"
              >
                {t('wiki.rootBreadcrumb')}
              </Link>
            </li>
            {note.parentNoteId && (
              <li
                className="inline-flex min-w-0 flex-wrap items-center gap-1"
                data-testid="note-parent-breadcrumb"
              >
                {ancestors.map((ancestor) => (
                  <span key={ancestor.id} className="inline-flex min-w-0 items-center gap-1">
                    <span aria-hidden="true" className="text-muted-foreground">
                      /
                    </span>
                    <Link
                      to="/o/$slug/notes"
                      params={{ slug }}
                      search={{ ...back, note: ancestor.id }}
                      data-testid={`note-breadcrumb-link-${ancestor.id}`}
                      className="inline-flex min-h-11 max-w-44 items-center font-medium text-link underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-0"
                    >
                      <span className="truncate">{ancestor.title}</span>
                    </Link>
                  </span>
                ))}
                {hasUnloadedParent && (
                  <span className="inline-flex min-w-0 items-center gap-1">
                    <span aria-hidden="true" className="text-muted-foreground">
                      /
                    </span>
                    <Link
                      to="/o/$slug/notes"
                      params={{ slug }}
                      search={{ ...back, note: note.parentNoteId }}
                      data-testid={`note-breadcrumb-link-${note.parentNoteId}`}
                      className="inline-flex min-h-11 max-w-44 items-center font-medium text-link underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-0"
                    >
                      <span className="truncate">{t('wiki.openParentPage')}</span>
                    </Link>
                  </span>
                )}
              </li>
            )}
            <li className="inline-flex min-w-0 items-center gap-1">
              <span aria-hidden="true" className="text-muted-foreground">
                /
              </span>
              <span
                aria-current="page"
                data-testid="note-breadcrumb-current"
                className="max-w-48 truncate font-medium text-foreground"
              >
                {note.title}
              </span>
            </li>
          </ol>
        </nav>

        {canReparent && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            aria-expanded={pickerOpen}
            disabled={Boolean(disabled || pending)}
            onClick={handleTogglePicker}
            className="h-8 shrink-0 gap-1 px-2 text-xs text-subtle-foreground hover:text-foreground max-md:min-h-11"
            data-testid="note-reparent-trigger"
          >
            <ProjectIcon name="cornerDownRight" className="size-3.5" />
            <span>{t('wiki.reparentButton')}</span>
          </Button>
        )}
      </div>

      {canReparent && pickerOpen && (
        <div
          role="group"
          aria-label={t('wiki.reparentPickerLabel')}
          data-testid="note-reparent-picker"
          className="flex min-w-0 flex-wrap items-center gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-2 text-xs"
        >
          <label htmlFor={selectId} className="shrink-0 font-medium text-foreground">
            {t('wiki.reparentSelectLabel')}
          </label>
          <NativeSelect
            id={selectId}
            size="sm"
            value={selectedParentId}
            disabled={Boolean(pending || disabled)}
            onChange={(e) => setSelectedParentId(e.target.value)}
            data-testid="note-reparent-select"
            className="min-w-0 flex-1 text-xs text-foreground max-md:min-h-11 sm:max-w-72"
          >
            <NativeSelectOption value="">{t('wiki.reparentRootOption')}</NativeSelectOption>
            {!hasCurrentParentInTargets && (
              <NativeSelectOption value={currentParentValue} disabled>
                {currentParentFallbackLabel}
              </NativeSelectOption>
            )}
            {reparentTargets.map((target) => (
              <NativeSelectOption key={target.note.id} value={target.note.id}>
                {target.pathLabel}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="default"
              loading={Boolean(pending)}
              disabled={!hasChange || Boolean(pending || disabled)}
              onClick={handleApply}
              className="max-md:min-h-11"
              data-testid="note-reparent-apply-btn"
            >
              {t('wiki.reparentApply')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={Boolean(pending)}
              onClick={() => setPickerOpen(false)}
              className="max-md:min-h-11"
              data-testid="note-reparent-cancel-btn"
            >
              {t('wiki.reparentCancel')}
            </Button>
          </div>
        </div>
      )}

      {error ? <ErrorText>{errorMessage(error)}</ErrorText> : null}
    </div>
  );
}
