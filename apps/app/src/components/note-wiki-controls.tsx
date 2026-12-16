// SPDX-License-Identifier: AGPL-3.0-only
// Collaborative Wiki controls for Notes (Wave 17A Slice 1, Refs #8343; Wave 19B Slice 1, Refs #8776):
// opt-in team Wiki toggle & badge, last-edited attribution, revision conflict reload banner,
// and recursive multi-level collapsible sub-page tree list (up to 5 levels).
import { Link } from '@tanstack/react-router';
import { useMemo, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { NOTE_MAX_DEPTH, type NoteSummary } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@ludy/ui/components/collapsible';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { buildNoteTree, countNoteTreeDescendants, type NoteTreeNode, type NotesSearch } from '../lib/notes.ts';

export function NoteWikiToggle({
  visibility,
  editableByOrg,
  canToggle,
  pending,
  disabled,
  onToggle,
}: {
  visibility: 'private' | 'org';
  editableByOrg: boolean;
  canToggle: boolean;
  pending?: boolean | undefined;
  disabled?: boolean | undefined;
  onToggle: (next: boolean) => void;
}) {
  const t = useTranslations('notes');
  if (visibility !== 'org') return null;

  if (!canToggle) {
    if (!editableByOrg) return null;
    return (
      <Badge variant="secondary" className="gap-1" data-testid="note-wiki-badge">
        <ProjectIcon name="users" className="size-3.5" />
        <span>{t('wiki.badge')}</span>
      </Badge>
    );
  }

  return (
    <div className="inline-flex items-center gap-2">
      <button
        type="button"
        role="switch"
        aria-checked={editableByOrg}
        disabled={disabled || pending}
        onClick={() => onToggle(!editableByOrg)}
        data-testid="note-wiki-editable-toggle"
        className={cn(
          'inline-flex min-h-11 items-center gap-2 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50 md:min-h-8',
          editableByOrg
            ? 'border-primary/40 bg-primary/10 text-foreground hover:bg-primary/15'
            : 'border-border bg-background text-muted-foreground hover:bg-muted/50 hover:text-foreground',
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            'inline-flex h-4 w-7 shrink-0 items-center rounded-full border transition-colors',
            editableByOrg ? 'border-primary bg-primary justify-end' : 'border-border bg-muted justify-start',
          )}
        >
          <span className="mx-0.5 size-2.5 rounded-full bg-background" />
        </span>
        <ProjectIcon name="users" className="size-3.5 shrink-0" />
        <span>{t('wiki.toggleLabel')}</span>
      </button>
    </div>
  );
}

export function NoteLastEditedAttribution({
  lastEditedBy,
  lastEditedByName,
}: {
  lastEditedBy?: string | null | undefined;
  lastEditedByName?: string | null | undefined;
}) {
  const t = useTranslations('notes');
  if (!lastEditedBy && !lastEditedByName) return null;
  return (
    <span className="text-xs text-subtle-foreground" data-testid="note-last-edited-by">
      {lastEditedByName ? t('wiki.lastEditedBy', { name: lastEditedByName }) : t('wiki.lastEditedByFormer')}
    </span>
  );
}

export function NoteRevisionConflictBanner({
  reloading,
  onReload,
}: {
  reloading?: boolean | undefined;
  onReload: () => void;
}) {
  const t = useTranslations('notes');
  return (
    <div
      role="alert"
      data-testid="note-revision-conflict-banner"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-sm text-foreground"
    >
      <div className="flex min-w-0 items-start gap-2">
        <ProjectIcon name="alertTriangle" className="mt-0.5 size-4 shrink-0 text-warning" />
        <div className="min-w-0 space-y-0.5">
          <p className="font-medium text-foreground">{t('wiki.conflictTitle')}</p>
          <p className="text-xs text-subtle-foreground">{t('wiki.conflictBody')}</p>
        </div>
      </div>
      <Button
        type="button"
        size="sm"
        variant="outline"
        loading={Boolean(reloading)}
        disabled={Boolean(reloading)}
        onClick={onReload}
        className="shrink-0 max-md:min-h-11"
        data-testid="note-reload-latest-btn"
      >
        {t('wiki.reloadLatest')}
      </Button>
    </div>
  );
}

function NoteSubpageTreeBranch({
  node,
  slug,
  back,
  activeNoteId,
  collapsedParents,
  onToggleParent,
  renderMeta,
  canCreateSubpage,
  creatingParentId,
  onCreateSubpage,
}: {
  node: NoteTreeNode<NoteSummary>;
  slug: string;
  back: NotesSearch;
  activeNoteId: string | undefined;
  collapsedParents: ReadonlySet<string>;
  onToggleParent: (parentId: string) => void;
  renderMeta: (note: NoteSummary) => ReactNode;
  canCreateSubpage?: ((note: NoteSummary) => boolean) | undefined;
  creatingParentId?: string | null | undefined;
  onCreateSubpage?: ((note: NoteSummary) => void) | undefined;
}) {
  const t = useTranslations('notes');
  const { note, depth, children } = node;
  const hasChildren = children.length > 0;
  const descendantCount = hasChildren ? countNoteTreeDescendants(node) : 0;
  const expanded = !collapsedParents.has(note.id);
  const subpagesId = `note-subpages-${note.id}`;
  const showAddSubpage = Boolean(
    onCreateSubpage && depth < NOTE_MAX_DEPTH && (canCreateSubpage ? canCreateSubpage(note) : true),
  );

  const rowBody = (
    <div className="flex min-w-0 items-stretch">
      {hasChildren && (
        <CollapsibleTrigger
          aria-expanded={expanded}
          aria-controls={expanded ? subpagesId : undefined}
          aria-label={
            expanded
              ? t('wiki.collapseSubpages', { title: note.title })
              : t('wiki.expandSubpages', { title: note.title })
          }
          data-testid={`note-subpages-toggle-${note.id}`}
          className="inline-flex min-w-8 shrink-0 items-center justify-center border-r border-border/50 px-1.5 text-muted-foreground hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:min-h-11 max-md:min-w-11"
        >
          <NavIcon
            name="chevronRight"
            className={cn(
              'size-3.5 motion-safe:transition-transform motion-safe:duration-(--dur-med) motion-safe:ease-(--ease-out-expo)',
              expanded && 'rotate-90',
            )}
          />
        </CollapsibleTrigger>
      )}
      <Link
        to="/$slug/notes"
        params={{ slug }}
        search={{ ...back, note: note.id }}
        className="block min-w-0 flex-1 px-2.5 py-2 text-sm hover:bg-muted/50 focus-visible:bg-muted/50 aria-[current=page]:bg-muted sm:px-3"
        aria-current={note.id === activeNoteId ? 'page' : undefined}
        data-testid="note-row"
        data-note-depth={depth}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          {depth > 1 && <ProjectIcon name="cornerDownRight" className="size-3.5 shrink-0 text-muted-foreground" />}
          <span className="truncate font-medium text-foreground">{note.title}</span>
          {hasChildren && (
            <Badge
              variant="outline"
              className="shrink-0 tabular-nums"
              data-testid={`note-subpages-count-${note.id}`}
            >
              {t('wiki.subpagesCount', { count: String(descendantCount) })}
            </Badge>
          )}
        </span>
        <span className="mt-1 flex flex-wrap items-center gap-1 text-xs text-subtle-foreground">
          {renderMeta(note)}
        </span>
      </Link>
      {showAddSubpage && (
        <button
          type="button"
          aria-label={t('wiki.addSubpageTo', { title: note.title })}
          disabled={Boolean(creatingParentId)}
          onClick={() => onCreateSubpage?.(note)}
          data-testid={`note-tree-add-subpage-${note.id}`}
          className="inline-flex min-w-8 shrink-0 items-center justify-center border-l border-border/50 px-1.5 text-muted-foreground hover:bg-muted/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:opacity-50 max-md:min-h-11 max-md:min-w-11"
        >
          <ProjectIcon name="plus" className="size-3.5" />
        </button>
      )}
    </div>
  );

  if (!hasChildren) {
    return <li data-note-depth={depth}>{rowBody}</li>;
  }

  return (
    <Collapsible
      open={expanded}
      onOpenChange={() => onToggleParent(note.id)}
      render={<li data-note-depth={depth} />}
    >
      {rowBody}
      <CollapsibleContent
        id={subpagesId}
        keepMounted={false}
        render={(renderProps, state) => (
          <ul
            {...renderProps}
            inert={!state.open ? true : undefined}
            data-testid={`note-subpages-list-${note.id}`}
            data-depth={depth + 1}
          />
        )}
        className={cn(
          'divide-y border-t border-border/60 border-l border-border/50 pl-2.5 sm:pl-3.5',
          depth % 2 === 1 ? 'bg-muted/20' : 'bg-background',
        )}
      >
        {children.map((childNode) => (
          <NoteSubpageTreeBranch
            key={childNode.note.id}
            node={childNode}
            slug={slug}
            back={back}
            activeNoteId={activeNoteId}
            collapsedParents={collapsedParents}
            onToggleParent={onToggleParent}
            renderMeta={renderMeta}
            canCreateSubpage={canCreateSubpage}
            creatingParentId={creatingParentId}
            onCreateSubpage={onCreateSubpage}
          />
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

export function NoteSubpageTreeList({
  notes,
  slug,
  back,
  activeNoteId,
  collapsedParents,
  onToggleParent,
  renderMeta,
  canCreateSubpage,
  creatingParentId,
  onCreateSubpage,
}: {
  notes: readonly NoteSummary[];
  slug: string;
  back: NotesSearch;
  activeNoteId: string | undefined;
  collapsedParents: ReadonlySet<string>;
  onToggleParent: (parentId: string) => void;
  renderMeta: (note: NoteSummary) => ReactNode;
  canCreateSubpage?: ((note: NoteSummary) => boolean) | undefined;
  creatingParentId?: string | null | undefined;
  onCreateSubpage?: ((note: NoteSummary) => void) | undefined;
}) {
  const tree = useMemo(() => buildNoteTree(notes), [notes]);

  return (
    <ul className="divide-y rounded-lg border" data-testid="note-subpage-tree">
      {tree.map((node) => (
        <NoteSubpageTreeBranch
          key={node.note.id}
          node={node}
          slug={slug}
          back={back}
          activeNoteId={activeNoteId}
          collapsedParents={collapsedParents}
          onToggleParent={onToggleParent}
          renderMeta={renderMeta}
          canCreateSubpage={canCreateSubpage}
          creatingParentId={creatingParentId}
          onCreateSubpage={onCreateSubpage}
        />
      ))}
    </ul>
  );
}
