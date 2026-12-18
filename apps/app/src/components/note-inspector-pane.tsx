// SPDX-License-Identifier: AGPL-3.0-only
// Collapsible Right Inspector slide-over pane for Notes (Wave 14D Slice 1, #6953; Wave 20 Slice 3, Refs #9020):
// Organizes TOC (Outline), Discussion Comments, Details (Notebook, Tags, Links, Backlinks, History, Templates),
// and @Vy tools into 4 clean tabs while preserving all existing test selectors and RLS guards.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { useTranslations } from 'use-intl';
import type { Note, NoteLinkTargetInput, NoteListView, NotebookSummary } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import type { NoteTocHeading } from '../lib/note-toc.ts';
import { parseTags } from '../lib/notes.ts';
import { projectsInstalled } from '../lib/projects.ts';
import { NoteLinks, RecordLinkAdder } from './note-links.tsx';
import { NoteBacklinks, NoteNotebookPicker } from './note-notebooks.tsx';
import { NoteCommentsPanel } from './notes/note-comments-panel.tsx';
import { NoteTocPanel } from './notes/note-toc-panel.tsx';
import { NoteTaskProposals } from './note-task-proposals.tsx';
import { canRestoreNoteVersion, NoteVersionHistoryButton, SaveAsTemplateButton } from './note-templates-history.tsx';
import { NoteVyPanel } from './note-vy-panel.tsx';
import { NoteLastEditedAttribution } from './note-wiki-controls.tsx';
import { ErrorText } from './ui.tsx';

export const NOTE_INSPECTOR_TABS = ['outline', 'comments', 'details', 'vy'] as const;
export type NoteInspectorTab = (typeof NOTE_INSPECTOR_TABS)[number];

export function resolveEffectiveInspectorTab(
  requestedTab: NoteInspectorTab,
  opts: { canShowOutline: boolean; canShowComments: boolean; canShowVy: boolean },
): NoteInspectorTab {
  if (requestedTab === 'outline' && !opts.canShowOutline) return 'details';
  if (requestedTab === 'comments' && !opts.canShowComments) return opts.canShowOutline ? 'outline' : 'details';
  if (requestedTab === 'vy' && !opts.canShowVy) return opts.canShowOutline ? 'outline' : 'details';
  return requestedTab;
}

const INSPECTOR_SHELL_CLASS =
  'relative z-10 flex h-full w-full max-w-sm flex-col overflow-hidden border-l border-border bg-background shadow-sm motion-safe:transition-[margin-right,translate,transform,opacity] motion-safe:duration-(--dur-med) motion-safe:ease-(--ease-out-expo) lg:static lg:z-auto lg:h-auto lg:w-80 lg:max-w-none lg:shrink-0 lg:bg-muted/20 lg:shadow-none';

function InspectorShellFrame({
  panelRef,
  entering = false,
  closing = false,
  hiddenBelowLg = false,
  onClose,
  children,
}: {
  panelRef?: Ref<HTMLElement> | undefined;
  entering?: boolean | undefined;
  closing?: boolean | undefined;
  hiddenBelowLg?: boolean | undefined;
  onClose?: (() => void) | undefined;
  children: ReactNode;
}) {
  const t = useTranslations('notes');
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const hasOnClose = Boolean(onClose);

  useEffect(() => {
    if (!hasOnClose || typeof window === 'undefined') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.key !== 'Escape') return;
      onCloseRef.current?.();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [hasOnClose]);

  const hiddenVisual = entering || closing;

  return (
    <div
      className={cn(
        'pointer-events-none fixed inset-0 z-40 flex justify-end overflow-hidden lg:contents',
        hiddenBelowLg && 'hidden lg:contents',
      )}
    >
      {onClose && !hiddenBelowLg && (
        <div
          aria-hidden="true"
          onClick={closing ? undefined : onClose}
          className={cn(
            'fixed inset-0 bg-foreground/20 motion-safe:transition-opacity motion-safe:duration-(--dur-med) motion-safe:ease-out lg:hidden',
            hiddenVisual ? 'pointer-events-none opacity-0' : 'pointer-events-auto opacity-100',
          )}
        />
      )}
      <aside
        ref={panelRef}
        data-testid="notes-right-inspector"
        data-state={closing ? 'closing' : entering ? 'opening' : 'open'}
        inert={closing ? true : undefined}
        aria-label={t('inspector.label')}
        className={cn(
          INSPECTOR_SHELL_CLASS,
          hiddenVisual
            ? 'opacity-0 max-lg:translate-x-6 lg:-mr-80 lg:translate-x-4'
            : 'opacity-100 max-lg:translate-x-0 lg:mr-0 lg:translate-x-0',
          closing ? 'pointer-events-none' : 'pointer-events-auto',
          hiddenBelowLg && 'hidden lg:flex',
        )}
      >
        <div className="flex min-h-0 w-full flex-1 flex-col overflow-y-auto p-4">
          <div className="flex items-center justify-between gap-2 border-b border-border pb-2.5">
            <h2 className="text-xs font-semibold tracking-wide text-foreground uppercase">{t('inspector.title')}</h2>
            {onClose && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={onClose}
                aria-label={t('inspector.close')}
                data-testid="note-inspector-close-btn"
                className="size-7 p-0 max-md:min-h-11 max-md:min-w-11"
              >
                <ProjectIcon name="remove" className="size-3.5" />
              </Button>
            )}
          </div>
          {children}
        </div>
      </aside>
    </div>
  );
}

export interface NoteInspectorPaneProps {
  note: Note;
  slug: string;
  role: string | undefined;
  wholeOrgScope?: boolean | undefined;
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
  activeTab?: NoteInspectorTab | undefined;
  onTabChange?: ((tab: NoteInspectorTab) => void) | undefined;
  openCommentCount?: number | undefined;
  onOpenHistory?: (() => void) | undefined;
  onOpenSaveTemplate?: (() => void) | undefined;
  onOpenStandardizeSop?: (() => void) | undefined;
  onOpenProjectKickoff?: (() => void) | undefined;
  panelRef?: Ref<HTMLElement> | undefined;
  entering?: boolean | undefined;
  closing?: boolean | undefined;
}

export function NoteInspectorPaneEmpty({
  onClose,
  hiddenBelowLg = false,
  panelRef,
  entering = false,
  closing = false,
}: {
  onClose?: (() => void) | undefined;
  hiddenBelowLg?: boolean | undefined;
  panelRef?: Ref<HTMLElement> | undefined;
  entering?: boolean | undefined;
  closing?: boolean | undefined;
}) {
  const t = useTranslations('notes');

  return (
    <InspectorShellFrame
      panelRef={panelRef}
      entering={entering}
      closing={closing}
      hiddenBelowLg={hiddenBelowLg}
      onClose={onClose}
    >
      <p className="mt-3 text-xs text-muted-foreground">{t('inspector.emptyHint')}</p>
    </InspectorShellFrame>
  );
}

export function NoteInspectorPane({
  note,
  slug,
  role,
  wholeOrgScope,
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
  activeTab: controlledTab,
  onTabChange,
  openCommentCount = 0,
  onOpenHistory,
  onOpenSaveTemplate,
  onOpenStandardizeSop,
  onOpenProjectKickoff,
  panelRef,
  entering = false,
  closing = false,
}: NoteInspectorPaneProps) {
  const t = useTranslations('notes');
  const f = useFormat();
  const [internalTab, setInternalTab] = useState<NoteInspectorTab>('outline');
  const requestedTab = controlledTab ?? internalTab;
  const setTab = (next: NoteInspectorTab) => {
    if (controlledTab === undefined) setInternalTab(next);
    onTabChange?.(next);
  };

  const canShowOutline = !inTrash;
  const canShowComments = !inTrash && note.visibility === 'org' && writer;
  const canShowVy = role !== undefined && !inTrash;

  const effectiveTab = resolveEffectiveInspectorTab(requestedTab, {
    canShowOutline,
    canShowComments,
    canShowVy,
  });

  const orgDetail = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: wholeOrgScope === undefined && !onOpenHistory && !inTrash && role !== undefined,
  });
  const effectiveWholeOrgScope = wholeOrgScope ?? orgDetail.data?.wholeOrgScope;
  const canRestoreHistory = canRestoreNoteVersion({
    note,
    role,
    wholeOrgScope: effectiveWholeOrgScope,
    editable,
    locked,
    saveConflictOrError,
  });

  const effectiveTitle = editable ? titleValue : note.title;
  const effectiveBody = editable ? bodyValue : note.body;
  const effectiveTags = editable ? parseTags(tagsValue) : note.tags;
  const saveBlocked = editable && (saveConflictOrError || summarySyncError);

  return (
    <InspectorShellFrame panelRef={panelRef} entering={entering} closing={closing} onClose={onClose}>
        <Tabs
          value={effectiveTab}
          onValueChange={(next) => setTab(next as NoteInspectorTab)}
          className="mt-3 min-w-0 flex-1"
        >
          <TabsList aria-label={t('inspector.tabs.label')} className="grid w-full grid-flow-col auto-cols-fr">
            {canShowOutline && (
              <TabsTrigger
                value="outline"
                data-testid="note-inspector-tab-outline"
                className="min-w-0 px-1.5 text-xs max-md:min-h-11"
              >
                <span className="truncate">{t('inspector.tabs.outline')}</span>
              </TabsTrigger>
            )}
            {canShowComments && (
              <TabsTrigger
                value="comments"
                data-testid="note-inspector-tab-comments"
                className="min-w-0 gap-1 px-1.5 text-xs max-md:min-h-11"
              >
                <span className="truncate">{t('inspector.tabs.comments')}</span>
                {openCommentCount > 0 && <span className="tabular-nums opacity-80">({openCommentCount})</span>}
              </TabsTrigger>
            )}
            <TabsTrigger
              value="details"
              data-testid="note-inspector-tab-details"
              className="min-w-0 px-1.5 text-xs max-md:min-h-11"
            >
              <span className="truncate">{t('inspector.tabs.details')}</span>
            </TabsTrigger>
            {canShowVy && (
              <TabsTrigger
                value="vy"
                data-testid="note-inspector-tab-vy"
                className="min-w-0 px-1.5 text-xs max-md:min-h-11"
              >
                <span className="truncate">{t('inspector.tabs.vy')}</span>
              </TabsTrigger>
            )}
          </TabsList>

          {canShowOutline && (
            <TabsContent value="outline" className="pt-3">
              <NoteTocPanel body={effectiveBody} headingIdPrefix={headingIdPrefix} onJumpToHeading={onJumpToHeading} />
            </TabsContent>
          )}

          {canShowComments && (
            <TabsContent value="comments" className="pt-3">
              <NoteCommentsPanel
                note={note}
                slug={slug}
                role={role}
                currentUserId={currentUserId}
                bodyValue={effectiveBody}
                headingIdPrefix={headingIdPrefix}
                onJumpToHeading={onJumpToHeading}
              />
            </TabsContent>
          )}

          <TabsContent value="details" className="space-y-4 pt-3">
            <section aria-label={t('inspector.metaHeading')} className="space-y-1 text-xs text-subtle-foreground">
              <h3 className="font-medium text-muted-foreground">{t('inspector.metaHeading')}</h3>
              <p>{note.mine ? t('byMe') : t('byOther')}</p>
              <NoteLastEditedAttribution lastEditedBy={note.lastEditedBy} lastEditedByName={note.lastEditedByName} />
              <p>{t('updated', { when: f.dateTime(note.updatedAt) })}</p>
            </section>

            <section aria-label={t('inspector.organizationHeading')} className="space-y-3 border-t border-border pt-4">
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
                          className="h-auto rounded-full px-2 py-0.5 text-xs max-md:min-h-11"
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
                        className="h-auto rounded-full px-2 py-0.5 text-xs max-md:min-h-11"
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
              <section aria-label={t('inspector.backlinksHeading')} className="border-t border-border pt-4">
                <NoteBacklinks noteId={note.id} slug={slug} currentList={currentList} />
              </section>
            )}

            {!inTrash && (role !== undefined || writer) && (
              <section aria-label={t('inspector.historyHeading')} className="space-y-2 border-t border-border pt-4">
                <h3 className="text-xs font-medium text-muted-foreground">{t('inspector.historyHeading')}</h3>
                <div className="flex flex-wrap gap-2">
                  {role !== undefined &&
                    (onOpenHistory ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={blocked}
                        onClick={onOpenHistory}
                        className="max-md:min-h-11"
                        data-testid="note-version-history-open"
                      >
                        {t('versions.openBtn')}
                      </Button>
                    ) : (
                      <NoteVersionHistoryButton
                        slug={slug}
                        note={note}
                        currentTitle={effectiveTitle}
                        currentBody={effectiveBody}
                        currentTags={effectiveTags}
                        canRestore={canRestoreHistory}
                        disabled={blocked}
                        beforeOpen={beforeOpenHistory}
                        prepareRestore={beforeAction}
                        getCurrentRevision={currentRevision}
                        onRestored={onRestored}
                      />
                    ))}
                  {writer &&
                    (onOpenSaveTemplate ? (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={blocked || note.tainted}
                          aria-describedby={note.tainted ? `note-inspector-tainted-hint-${note.id}` : undefined}
                          onClick={onOpenSaveTemplate}
                          className="max-md:min-h-11"
                          data-testid="note-save-as-template"
                        >
                          {t('templates.saveAsTemplateBtn')}
                        </Button>
                        {note.tainted && (
                          <p id={`note-inspector-tainted-hint-${note.id}`} className="w-full text-xs text-subtle-foreground">
                            {t('templates.taintedBlocked')}
                          </p>
                        )}
                      </>
                    ) : (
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
                    ))}
                </div>
              </section>
            )}
          </TabsContent>

          {canShowVy && (
            <TabsContent value="vy" className="space-y-4 pt-3">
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
              {editable && onOpenStandardizeSop && (
                <div className="space-y-1.5 rounded-lg border border-border bg-card/60 p-3">
                  <p className="text-xs text-muted-foreground">{t('inspector.standardizeSopHint')}</p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={blocked || saveConflictOrError}
                    onClick={onOpenStandardizeSop}
                    className="w-full justify-start gap-1.5 max-md:min-h-11"
                    data-testid="note-standardize-sop-btn"
                  >
                    <ProjectIcon name="sparkles" className="size-3.5" />
                    <span>{t('sopVy.triggerButton')}</span>
                  </Button>
                </div>
              )}
              {projectsInstalled() && writer && onOpenProjectKickoff && (
                <section
                  className="space-y-2 rounded-lg border border-border bg-card p-3.5"
                  aria-labelledby={`note-inspector-kickoff-heading-${note.id}`}
                  data-testid="note-inspector-kickoff-project-card"
                >
                  <div className="space-y-1">
                    <h3
                      id={`note-inspector-kickoff-heading-${note.id}`}
                      className="text-sm font-medium text-foreground"
                    >
                      {t('projectKickoff.inspectorTitle')}
                    </h3>
                    <p className="text-xs text-muted-foreground">{t('projectKickoff.inspectorHint')}</p>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={locked}
                    onClick={onOpenProjectKickoff}
                    className="w-full justify-start gap-1.5 max-md:min-h-11"
                    data-testid="note-inspector-kickoff-project-btn"
                  >
                    <ProjectIcon name="board" className="size-3.5" />
                    <span>{t('projectKickoff.triggerAction')}</span>
                  </Button>
                </section>
              )}
              {projectsInstalled() && writer && (
                <NoteTaskProposals
                  slug={slug}
                  note={editable ? { ...note, title: titleValue, body: bodyValue } : note}
                  beforePropose={beforeAction}
                  saveBlocked={saveBlocked}
                  onCreated={onTaskProposalCreated}
                />
              )}
            </TabsContent>
          )}
        </Tabs>
    </InspectorShellFrame>
  );
}
