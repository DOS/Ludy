// SPDX-License-Identifier: AGPL-3.0-only
// Collapsible Right Inspector pane for Notes (Wave 14D Slice 1, #6953, DESIGN.md §3.8):
// Houses secondary metadata (Notebook, Tags, Linked records, Backlinks, Version History, Templates, and Vy AI tools)
// cleanly outside the Bear/Craft-style writing canvas while preserving all existing test selectors and RLS guards.
import { useTranslations } from 'use-intl';
import type { Note, NoteLinkTargetInput, NoteListView, NotebookSummary } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { errorMessage } from '../lib/api.ts';
import type { NoteTocHeading } from '../lib/note-toc.ts';
import { parseTags } from '../lib/notes.ts';
import { projectsInstalled } from '../lib/projects.ts';
import { NoteLinks, RecordLinkAdder } from './note-links.tsx';
import { NoteBacklinks, NoteNotebookPicker } from './note-notebooks.tsx';
import { NoteCommentsPanel } from './notes/note-comments-panel.tsx';
import { NoteTocPanel } from './notes/note-toc-panel.tsx';
import { NoteTaskProposals } from './note-task-proposals.tsx';
import { NoteVersionHistoryButton, SaveAsTemplateButton } from './note-templates-history.tsx';
import { NoteVyPanel } from './note-vy-panel.tsx';
import { ErrorText } from './ui.tsx';

export interface NoteInspectorPaneProps {
  note: Note;
  slug: string;
  role: string | undefined;
  currentUserId?: string | undefined;
  currentList: NoteListView | undefined;
  notebooks: readonly NotebookSummary[];
  editable: boolean;
  mayManage: boolean;
  writer: boolean;
  inTrash: boolean;
  locked: boolean;
  blocked: boolean;
  saveConflictOrError: boolean;
  summarySyncError: boolean;
  titleValue: string;
  bodyValue: string;
  tagsValue: string;
  onChangeTags: (nextTags: string) => void;
  onClickTag: (tag: string) => void;
  onChangeNotebook: (nextNotebookId: string | null) => void;
  notebookAssignPending: boolean;
  notebookAssignError: unknown;
  onAddLink: (target: NoteLinkTargetInput) => Promise<unknown>;
  linkAddPending: boolean;
  linkAddError: unknown;
  onClearLinkAddError: () => void;
  onRemoveLink: (linkId: string) => void;
  removingLinkId: string | undefined;
  linkRemoveError: unknown;
  currentRevision?: (() => number) | undefined;
  beforeAction?: (() => Promise<boolean>) | undefined;
  beforeOpenHistory?: (() => Promise<void>) | undefined;
  onRestored: () => Promise<void>;
  onSummaryApplyingChange: (applying: boolean) => void;
  onSummaryAccepted: () => Promise<void>;
  onTaskProposalCreated: () => void;
  headingIdPrefix?: string | undefined;
  onJumpToHeading?: ((heading: NoteTocHeading) => void) | undefined;
  onClose?: (() => void) | undefined;
}

export function NoteInspectorPaneEmpty({ onClose }: { onClose?: (() => void) | undefined }) {
  const t = useTranslations('notes');
  return (
    <aside
      data-testid="notes-right-inspector"
      aria-label={t('inspector.label')}
      className="w-full shrink-0 border-t border-border bg-muted/20 p-4 xl:w-80 xl:border-t-0 xl:border-l"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border pb-2.5">
        <h2 className="text-xs font-semibold tracking-wide text-foreground uppercase">{t('inspector.title')}</h2>
        {onClose && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onClose}
            aria-label={t('inspector.close')}
            className="size-7 p-0 max-md:min-h-11 max-md:min-w-11"
          >
            <ProjectIcon name="remove" className="size-3.5" />
          </Button>
        )}
      </div>
      <p className="mt-3 text-xs text-muted-foreground">{t('inspector.emptyHint')}</p>
    </aside>
  );
}

export function NoteInspectorPane({
  note,
  slug,
  role,
  currentUserId,
  currentList,
  notebooks,
  editable,
  mayManage,
  writer,
  inTrash,
  locked,
  blocked,
  saveConflictOrError,
  summarySyncError,
  titleValue,
  bodyValue,
  tagsValue,
  onChangeTags,
  onClickTag,
  onChangeNotebook,
  notebookAssignPending,
  notebookAssignError,
  onAddLink,
  linkAddPending,
  linkAddError,
  onClearLinkAddError,
  onRemoveLink,
  removingLinkId,
  linkRemoveError,
  currentRevision,
  beforeAction,
  beforeOpenHistory,
  onRestored,
  onSummaryApplyingChange,
  onSummaryAccepted,
  onTaskProposalCreated,
  headingIdPrefix,
  onJumpToHeading,
  onClose,
}: NoteInspectorPaneProps) {
  const t = useTranslations('notes');
  const effectiveTitle = editable ? titleValue : note.title;
  const effectiveBody = editable ? bodyValue : note.body;
  const effectiveTags = editable ? parseTags(tagsValue) : note.tags;
  const saveBlocked = editable && (saveConflictOrError || summarySyncError);

  return (
    <aside
      data-testid="notes-right-inspector"
      aria-label={t('inspector.label')}
      className="w-full min-w-0 shrink-0 space-y-5 border-t border-border bg-muted/20 p-4 xl:w-80 xl:border-t-0 xl:border-l"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border pb-2.5">
        <h2 className="text-xs font-semibold tracking-wide text-foreground uppercase">{t('inspector.title')}</h2>
        {onClose && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onClose}
            aria-label={t('inspector.close')}
            className="size-7 p-0 max-md:min-h-11 max-md:min-w-11"
          >
            <ProjectIcon name="remove" className="size-3.5" />
          </Button>
        )}
      </div>

      <section aria-label={t('inspector.organizationHeading')} className="space-y-3">
        <NoteNotebookPicker
          noteVisibility={note.visibility}
          notebookId={note.notebookId}
          notebooks={notebooks}
          editable={mayManage && !inTrash}
          disabled={blocked || notebookAssignPending || saveConflictOrError}
          onChangeNotebook={onChangeNotebook}
        />
        {notebookAssignError ? <ErrorText>{errorMessage(notebookAssignError)}</ErrorText> : null}

        {editable ? (
          <div className="space-y-1.5">
            <label htmlFor="note-tags" className="text-xs font-medium text-muted-foreground">
              {t('tagsLabel')}
            </label>
            <Input
              id="note-tags"
              value={tagsValue}
              disabled={locked}
              onChange={(e) => onChangeTags(e.target.value)}
              placeholder={t('tagsHint')}
            />
            {note.tags.length > 0 && (
              <p className="flex flex-wrap gap-1 pt-0.5">
                {note.tags.map((tag) => (
                  <Button
                    key={tag}
                    variant="outline"
                    size="sm"
                    className="h-auto rounded-full px-2 py-0.5 text-xs"
                    onClick={() => onClickTag(tag)}
                    aria-label={t('tagShow', { tag })}
                  >
                    {tag}
                  </Button>
                ))}
              </p>
            )}
          </div>
        ) : note.tags.length > 0 ? (
          <div className="space-y-1.5">
            <p className="text-xs font-medium text-muted-foreground">{t('tagsLabel')}</p>
            <p className="flex flex-wrap gap-1">
              {note.tags.map((tag) => (
                <Button
                  key={tag}
                  variant="outline"
                  size="sm"
                  className="h-auto rounded-full px-2 py-0.5 text-xs"
                  onClick={() => onClickTag(tag)}
                  aria-label={t('tagShow', { tag })}
                >
                  {tag}
                </Button>
              ))}
            </p>
          </div>
        ) : null}
      </section>

      <section aria-label={t('inspector.linksHeading')} className="space-y-2 border-t border-border pt-4">
        <NoteLinks
          links={note.links}
          slug={slug}
          onRemove={note.mine && editable && !locked ? onRemoveLink : undefined}
          removingId={removingLinkId}
        />
        {linkRemoveError ? <ErrorText>{errorMessage(linkRemoveError)}</ErrorText> : null}
        {note.mine && editable && !locked && (
          <RecordLinkAdder
            existingLinks={note.links}
            onAdd={onAddLink}
            adding={linkAddPending}
            error={linkAddError}
            onClearError={onClearLinkAddError}
          />
        )}
      </section>

      {!inTrash && (
        <div className="border-t border-border pt-4">
          <NoteTocPanel body={effectiveBody} headingIdPrefix={headingIdPrefix} onJumpToHeading={onJumpToHeading} />
        </div>
      )}

      {!inTrash && note.visibility === 'org' && writer && (
        <div className="border-t border-border pt-4">
          <NoteCommentsPanel
            note={note}
            slug={slug}
            role={role}
            currentUserId={currentUserId}
            bodyValue={effectiveBody}
            headingIdPrefix={headingIdPrefix}
            onJumpToHeading={onJumpToHeading}
          />
        </div>
      )}

      {!inTrash && (
        <section aria-label={t('inspector.backlinksHeading')} className="border-t border-border pt-4">
          <NoteBacklinks noteId={note.id} slug={slug} currentList={currentList} />
        </section>
      )}

      {!inTrash && (role !== undefined || writer) && (
        <section aria-label={t('inspector.historyHeading')} className="space-y-2 border-t border-border pt-4">
          <h3 className="text-xs font-medium text-muted-foreground">{t('inspector.historyHeading')}</h3>
          <div className="flex flex-wrap gap-2">
            {role !== undefined && (
              <NoteVersionHistoryButton
                slug={slug}
                note={note}
                currentTitle={effectiveTitle}
                currentBody={effectiveBody}
                currentTags={effectiveTags}
                canRestore={note.mine && editable && !locked && !saveConflictOrError}
                disabled={blocked}
                beforeOpen={beforeOpenHistory}
                prepareRestore={beforeAction}
                getCurrentRevision={currentRevision}
                onRestored={onRestored}
              />
            )}
            {writer && (
              <SaveAsTemplateButton
                slug={slug}
                title={effectiveTitle}
                body={effectiveBody}
                tags={effectiveTags}
                defaultVisibility={note.visibility}
                disabled={blocked || note.tainted}
                disabledHint={note.tainted ? t('templates.taintedBlocked') : undefined}
                beforeOpen={beforeOpenHistory}
              />
            )}
          </div>
        </section>
      )}

      {role !== undefined && !inTrash && (
        <section aria-label={t('inspector.vyHeading')} className="space-y-3 border-t border-border pt-4">
          <NoteVyPanel
            key={note.id}
            slug={slug}
            note={editable ? { ...note, title: titleValue, body: bodyValue } : note}
            canWrite={writer}
            currentRevision={currentRevision}
            beforeRun={beforeAction}
            saveBlocked={saveBlocked}
            onSummaryApplyingChange={onSummaryApplyingChange}
            onSummaryAccepted={onSummaryAccepted}
          />
          {projectsInstalled() && writer && (
            <NoteTaskProposals
              slug={slug}
              note={editable ? { ...note, title: titleValue, body: bodyValue } : note}
              beforePropose={beforeAction}
              saveBlocked={saveBlocked}
              onCreated={onTaskProposalCreated}
            />
          )}
        </section>
      )}
    </aside>
  );
}
