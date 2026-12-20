// SPDX-License-Identifier: AGPL-3.0-only
// Read-only collapsible Wiki / Reference Guide section inside the public Client Portal
// (Wave 34D Slice 2, Refs #10692). Zero internal /$slug/* links, zero raw HTML, safe React Markdown,
// 5-level page switcher, Auto-ToC, Vietnamese diacritic-folded client-side search, and prev/next navigation.
import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import type {
  ProjectPortalPublicWikiGuide,
  ProjectPortalPublicWikiGuidePage,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@ludy/ui/components/collapsible';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { cn } from '@ludy/ui/lib/utils';
import { Markdown, type WikiLinkResolver } from '../../lib/markdown.tsx';
import { extractMarkdownHeadings, type NoteTocHeading } from '../../lib/note-toc.ts';
import {
  buildWikiPageTree,
  foldVietnameseText,
  isSafePublicWikiUrl,
  resolveWikiPageNeighbors,
  searchWikiPages,
  type WikiTreeNode,
} from '../../lib/note-wiki-share.ts';
import { NotePublicRedactedEmbedCard } from '../notes/note-embed-cards.tsx';

const TREE_INDENT_CLASS: Record<number, string> = {
  0: 'pl-1.5',
  1: 'pl-4',
  2: 'pl-7',
  3: 'pl-10',
  4: 'pl-12',
};

const TOC_INDENT_CLASS: Record<1 | 2 | 3, string> = {
  1: 'pl-1.5 font-medium',
  2: 'pl-4',
  3: 'pl-6 text-muted-foreground',
};

function jumpToGuideHeading(heading: NoteTocHeading): void {
  if (typeof document === 'undefined') return;
  document.getElementById(heading.id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

export interface PortalWikiGuideCardProps {
  wikiGuide: ProjectPortalPublicWikiGuide | null | undefined;
  /** Optional validated standalone /-/wiki/<token> or /-/wiki#<token> URL (strictly validated; never /$slug/*). */
  publicWikiUrl?: string | null | undefined;
  defaultOpen?: boolean | undefined;
}

export function PortalWikiGuideCard({
  wikiGuide,
  publicWikiUrl,
  defaultOpen = true,
}: PortalWikiGuideCardProps) {
  const t = useTranslations('projects.portal.public');
  const [open, setOpen] = useState(defaultOpen);
  const [selectedPageId, setSelectedPageId] = useState<string | null>(null);
  const [collapsedNodes, setCollapsedNodes] = useState<Record<string, boolean>>({});
  const [searchQuery, setSearchQuery] = useState('');

  useEffect(() => {
    setSelectedPageId(null);
    setCollapsedNodes({});
    setSearchQuery('');
  }, [wikiGuide?.notebookId]);

  const tree = useMemo(
    () => buildWikiPageTree<ProjectPortalPublicWikiGuidePage>(wikiGuide?.pages ?? []),
    [wikiGuide?.pages],
  );

  const activePage = useMemo<ProjectPortalPublicWikiGuidePage | null>(() => {
    if (tree.flatOrder.length === 0) return null;
    if (selectedPageId && tree.byId.has(selectedPageId)) {
      return tree.byId.get(selectedPageId) ?? null;
    }
    return tree.flatOrder[0] ?? null;
  }, [selectedPageId, tree]);

  const neighbors = useMemo(
    () => resolveWikiPageNeighbors(tree.flatOrder, activePage?.id ?? null),
    [tree.flatOrder, activePage?.id],
  );

  const searchMatches = useMemo(
    () => searchWikiPages(tree.flatOrder, searchQuery),
    [tree.flatOrder, searchQuery],
  );
  const isSearching = searchQuery.trim().length > 0;

  const headingPrefix = activePage ? `portal-wiki-heading-${activePage.id}` : 'portal-wiki-heading';
  const tocHeadings = useMemo(
    () => (activePage ? extractMarkdownHeadings(activePage.body, headingPrefix) : []),
    [activePage, headingPrefix],
  );

  const intraGuideLinkResolver = useMemo<WikiLinkResolver>(() => {
    const byFoldedTitle = new Map<string, ProjectPortalPublicWikiGuidePage>();
    for (const page of tree.flatOrder) {
      const folded = foldVietnameseText(page.title);
      if (folded && !byFoldedTitle.has(folded)) {
        byFoldedTitle.set(folded, page);
      }
    }
    return (target) => {
      const matched =
        (target.noteId ? tree.byId.get(target.noteId) : undefined) ??
        byFoldedTitle.get(foldVietnameseText(target.title));
      if (!matched) return null;
      return {
        label: matched.title.trim() || wikiGuide?.notebookName || t('wikiGuideTitle'),
        available: true,
        onClick: () => setSelectedPageId(matched.id),
      };
    };
  }, [tree.byId, tree.flatOrder, wikiGuide?.notebookName, t]);

  if (!wikiGuide || tree.flatOrder.length === 0) {
    return null;
  }

  const safeExternalWikiUrl =
    typeof publicWikiUrl === 'string' && isSafePublicWikiUrl(publicWikiUrl) ? publicWikiUrl.trim() : null;

  const toggleNodeExpanded = (pageId: string) => {
    setCollapsedNodes((prev) => ({ ...prev, [pageId]: !prev[pageId] }));
  };

  const renderTreeNodes = (nodes: readonly WikiTreeNode<ProjectPortalPublicWikiGuidePage>[]) => (
    <ul className="space-y-0.5">
      {nodes.map((node) => {
        const hasChildren = node.children.length > 0;
        const isCollapsed = collapsedNodes[node.page.id] === true;
        const isActive = activePage?.id === node.page.id;
        const indentClass = TREE_INDENT_CLASS[node.effectiveDepth] ?? TREE_INDENT_CLASS[4];
        const subtreeId = `portal-wiki-subtree-${node.page.id}`;

        return (
          <li key={node.page.id} data-testid={`portal-wiki-page-item-${node.page.id}`}>
            <div className={cn('flex items-center gap-1', indentClass)}>
              {hasChildren ? (
                <button
                  type="button"
                  onClick={() => toggleNodeExpanded(node.page.id)}
                  aria-expanded={!isCollapsed}
                  aria-controls={subtreeId}
                  aria-label={t('wikiGuideExpandPageAria', { title: node.page.title })}
                  className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7 md:min-w-7"
                >
                  <span aria-hidden="true">{isCollapsed ? '▸' : '▾'}</span>
                </button>
              ) : (
                <span aria-hidden="true" className="inline-block w-6 shrink-0" />
              )}
              <button
                type="button"
                onClick={() => setSelectedPageId(node.page.id)}
                aria-current={isActive ? 'page' : undefined}
                data-testid={`portal-wiki-page-btn-${node.page.id}`}
                className={cn(
                  'flex min-h-11 min-w-0 flex-1 items-center rounded-md px-2 py-1.5 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                  isActive
                    ? 'bg-primary/10 font-semibold text-foreground'
                    : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                )}
              >
                <span className="truncate">{node.page.title}</span>
              </button>
            </div>
            {hasChildren && !isCollapsed && <div id={subtreeId}>{renderTreeNodes(node.children)}</div>}
          </li>
        );
      })}
    </ul>
  );

  return (
    <section
      aria-label={t('wikiGuideSection')}
      data-testid="client-portal-wiki-guide-section"
    >
      <Collapsible open={open} onOpenChange={setOpen}>
        <Card>
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-3">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle className="text-base" data-testid="portal-wiki-guide-title">
                  {t('wikiGuideTitle')}
                </CardTitle>
                <Badge variant="secondary" data-testid="portal-wiki-guide-notebook-name">
                  {wikiGuide.notebookName}
                </Badge>
                <Badge variant="outline">
                  {t('wikiGuidePagesCount', { count: tree.flatOrder.length })}
                </Badge>
              </div>
            </div>
            <div className="flex items-center gap-2">
              {safeExternalWikiUrl && (
                <a
                  href={safeExternalWikiUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  referrerPolicy="no-referrer"
                  className="inline-flex min-h-11 items-center rounded-md border border-border px-3 text-xs font-medium text-foreground hover:bg-muted md:min-h-8"
                  data-testid="portal-wiki-guide-external-link"
                >
                  {t('wikiGuideTitle')}
                </a>
              )}
              <CollapsibleTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 md:min-h-8"
                    data-testid="portal-wiki-guide-toggle"
                  />
                }
              >
                {open ? t('wikiGuideToggleCollapse') : t('wikiGuideToggleExpand')}
              </CollapsibleTrigger>
            </div>
          </CardHeader>

          <CollapsibleContent>
            <CardContent className="space-y-4 border-t border-border pt-4">
              <div className="grid gap-4 md:grid-cols-[220px_minmax(0,1fr)]">
                <aside className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
                  <div className="space-y-1">
                    <Label htmlFor="portal-wiki-guide-search" className="sr-only">
                      {t('wikiGuideSearchLabel')}
                    </Label>
                    <div className="flex items-center gap-1">
                      <Input
                        id="portal-wiki-guide-search"
                        type="search"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder={t('wikiGuideSearchPlaceholder')}
                        className="min-h-11 flex-1 text-xs md:min-h-8"
                        data-testid="portal-wiki-guide-search"
                      />
                      {isSearching && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="xs"
                          onClick={() => setSearchQuery('')}
                          className="min-h-11 md:min-h-8"
                        >
                          {t('wikiGuideSearchClear')}
                        </Button>
                      )}
                    </div>
                  </div>

                  {isSearching ? (
                    <div className="space-y-1.5" data-testid="portal-wiki-guide-search-results">
                      {searchMatches.length === 0 ? (
                        <p className="text-xs text-muted-foreground">{t('wikiGuideSearchEmpty')}</p>
                      ) : (
                        <ul className="space-y-1">
                          {searchMatches.map(({ page, snippet }) => (
                            <li key={page.id}>
                              <button
                                type="button"
                                onClick={() => setSelectedPageId(page.id)}
                                data-testid={`portal-wiki-search-hit-${page.id}`}
                                className="flex min-h-11 w-full flex-col gap-0.5 rounded-md border border-border bg-card px-2 py-1.5 text-left text-xs hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                              >
                                <span className="truncate font-semibold text-foreground">{page.title}</span>
                                {snippet && (
                                  <span className="line-clamp-2 text-muted-foreground">{snippet}</span>
                                )}
                              </button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ) : (
                    <nav aria-label={t('wikiGuideSection')} data-testid="portal-wiki-guide-tree">
                      {renderTreeNodes(tree.roots)}
                    </nav>
                  )}
                </aside>

                {activePage && (
                  <div className="min-w-0 space-y-3" data-testid="portal-wiki-guide-active-page">
                    <div className="space-y-1.5">
                      <h3 className="break-words text-lg font-semibold text-foreground" data-testid="portal-wiki-guide-page-title">
                        {activePage.title}
                      </h3>
                      {activePage.tags.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {activePage.tags.map((tag) => (
                            <Badge key={tag} variant="secondary">
                              #{tag}
                            </Badge>
                          ))}
                        </div>
                      )}
                    </div>

                    {tocHeadings.length > 0 && (
                      <nav
                        aria-label={t('wikiGuideTocHeading')}
                        className="rounded-md border border-border bg-muted/25 p-2.5"
                        data-testid="portal-wiki-guide-toc"
                      >
                        <p className="mb-1 text-xs font-semibold text-foreground">{t('wikiGuideTocHeading')}</p>
                        <ul className="space-y-0.5">
                          {tocHeadings.map((item) => (
                            <li key={item.id}>
                              <button
                                type="button"
                                onClick={() => jumpToGuideHeading(item)}
                                className={cn(
                                  'flex min-h-11 w-full items-center rounded px-1.5 py-1 text-left text-xs text-foreground hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7',
                                  TOC_INDENT_CLASS[item.level],
                                )}
                              >
                                <span className="truncate">{item.text}</span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      </nav>
                    )}

                    <div
                      className="rounded-md border border-border bg-card p-4 text-sm leading-relaxed text-foreground"
                      data-testid="portal-wiki-guide-body"
                    >
                      {activePage.body.trim() ? (
                        <Markdown
                          text={activePage.body}
                          headingIdPrefix={headingPrefix}
                          resolveWikiLink={intraGuideLinkResolver}
                          renderEmbed={() => <NotePublicRedactedEmbedCard />}
                        />
                      ) : (
                        <p className="text-muted-foreground">{t('wikiGuideEmptyBody')}</p>
                      )}
                    </div>

                    {(neighbors.prev || neighbors.next) && (
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        {neighbors.prev ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11 md:min-h-8"
                            onClick={() => setSelectedPageId(neighbors.prev!.id)}
                            data-testid="portal-wiki-prev-btn"
                          >
                            {t('wikiGuidePrevPage', { title: neighbors.prev.title })}
                          </Button>
                        ) : (
                          <span />
                        )}
                        {neighbors.next && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="ml-auto min-h-11 md:min-h-8"
                            onClick={() => setSelectedPageId(neighbors.next!.id)}
                            data-testid="portal-wiki-next-btn"
                          >
                            {t('wikiGuideNextPage', { title: neighbors.next.title })}
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </CardContent>
          </CollapsibleContent>
        </Card>
      </Collapsible>
    </section>
  );
}
