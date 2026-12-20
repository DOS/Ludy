// SPDX-License-Identifier: AGPL-3.0-only
// Public read-only multi-page Wiki viewer (/-/wiki#<token> and /-/wiki/:token, Wave 34D Slice 2, Refs #10692).
// Zero internal workspace chrome, zero /$slug/* links, token sent strictly in x-ludy-wiki-token header,
// optional 2-step 6-digit email OTP, 5-level collapsible sidebar tree, Auto-ToC, Vietnamese diacritic-folded
// client-side search, prev/next navigation, safe React Markdown rendering (zero raw HTML), and print-in-light.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  NOTEBOOK_SHARE_PAGE_PREFIX,
  NOTEBOOK_SHARE_TOKEN_PATTERN,
  vietnamToday,
  type NotebookSharePublicPage,
  type NotebookSharePublicView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { cn } from '@ludy/ui/lib/utils';
import { NotePublicRedactedEmbedCard } from '../components/notes/note-embed-cards.tsx';
import { ErrorText, Logo, PageSkeleton, ScreenTitle } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { Markdown, type WikiLinkResolver } from '../lib/markdown.tsx';
import { addNoindexMeta } from '../lib/minutes-link.ts';
import { extractMarkdownHeadings, type NoteTocHeading } from '../lib/note-toc.ts';
import {
  buildWikiPageTree,
  foldVietnameseText,
  loadPublicWikiShareView,
  requestPublicWikiShareOtp,
  resolveWikiPageNeighbors,
  searchWikiPages,
  subscribeToWikiShareHash,
  verifyPublicWikiShareOtp,
  wikiShareTokenOfHash,
  type WikiTreeNode,
} from '../lib/note-wiki-share.ts';
import { usePrintInLight } from '../lib/print.ts';
import { publicErrorMessage } from '../lib/public-errors.ts';

export type PublicWikiState =
  | { kind: 'loading' }
  | { kind: 'ok'; view: NotebookSharePublicView }
  | { kind: 'invalid' }
  | { kind: 'rateLimited' }
  | { kind: 'error' };

const TREE_INDENT_CLASS: Record<number, string> = {
  0: 'pl-2',
  1: 'pl-5',
  2: 'pl-8',
  3: 'pl-11',
  4: 'pl-14',
};

const TOC_INDENT_CLASS: Record<1 | 2 | 3, string> = {
  1: 'pl-1.5 font-medium',
  2: 'pl-4',
  3: 'pl-6 text-muted-foreground',
};

function jumpToHeadingElement(heading: NoteTocHeading): void {
  if (typeof document === 'undefined') return;
  document.getElementById(heading.id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

export function PublicWikiView({
  state,
  token = '',
  onRetry,
  onOtpVerified,
}: {
  state: PublicWikiState;
  token?: string | undefined;
  onRetry?: (() => void) | undefined;
  onOtpVerified?: (() => void) | undefined;
}) {
  const t = useTranslations('publicWiki');
  const f = useFormat();
  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));
  const view = state.kind === 'ok' ? state.view : null;
  const openView = view && !view.requiresEmailOtp ? view : null;

  const [otpStep, setOtpStep] = useState<'email' | 'code'>('email');
  const [otpEmail, setOtpEmail] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [otpBusy, setOtpBusy] = useState(false);
  const [otpNotice, setOtpNotice] = useState<string | null>(null);
  const [otpError, setOtpError] = useState<string | null>(null);

  const [selectedPageId, setSelectedPageId] = useState<string | null>(null);
  const [collapsedNodes, setCollapsedNodes] = useState<Record<string, boolean>>({});
  const [searchQuery, setSearchQuery] = useState('');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const mobileMenuTriggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setOtpStep('email');
    setOtpEmail('');
    setOtpCode('');
    setOtpNotice(null);
    setOtpError(null);
    setSelectedPageId(null);
    setCollapsedNodes({});
    setSearchQuery('');
    setMobileMenuOpen(false);
  }, [token]);

  const tree = useMemo(
    () => buildWikiPageTree<NotebookSharePublicPage>(openView?.pages ?? []),
    [openView?.pages],
  );

  const visibleOrder = useMemo<NotebookSharePublicPage[]>(() => {
    const out: NotebookSharePublicPage[] = [];
    const walk = (nodes: readonly WikiTreeNode<NotebookSharePublicPage>[]) => {
      for (const node of nodes) {
        out.push(node.page);
        if (node.children.length > 0 && collapsedNodes[node.page.id] !== true) {
          walk(node.children);
        }
      }
    };
    walk(tree.roots);
    return out;
  }, [tree.roots, collapsedNodes]);

  const activePage = useMemo<NotebookSharePublicPage | null>(() => {
    if (tree.flatOrder.length === 0) return null;
    if (selectedPageId && tree.byId.has(selectedPageId)) {
      return tree.byId.get(selectedPageId) ?? null;
    }
    return tree.flatOrder[0] ?? null;
  }, [selectedPageId, tree]);

  const activeAncestors = useMemo(
    () => (activePage ? (tree.ancestorsById.get(activePage.id) ?? []) : []),
    [activePage, tree.ancestorsById],
  );

  const neighbors = useMemo(
    () => resolveWikiPageNeighbors(tree.flatOrder, activePage?.id ?? null),
    [tree.flatOrder, activePage?.id],
  );

  const searchMatches = useMemo(
    () => searchWikiPages(tree.flatOrder, searchQuery),
    [tree.flatOrder, searchQuery],
  );
  const isSearching = searchQuery.trim().length > 0;

  const headingPrefix = activePage ? `wiki-heading-${activePage.id}` : 'wiki-heading';
  const tocHeadings = useMemo(
    () => (activePage ? extractMarkdownHeadings(activePage.body, headingPrefix) : []),
    [activePage, headingPrefix],
  );

  const intraWikiLinkResolver = useMemo<WikiLinkResolver>(() => {
    const byFoldedTitle = new Map<string, NotebookSharePublicPage>();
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
        label: matched.title.trim() || t('untitled'),
        available: true,
        onClick: () => {
          setSelectedPageId(matched.id);
          setMobileMenuOpen(false);
        },
      };
    };
  }, [tree.byId, tree.flatOrder, t]);

  const selectPage = (pageId: string) => {
    setSelectedPageId(pageId);
    setMobileMenuOpen(false);
  };

  const toggleNodeExpanded = (pageId: string) => {
    setCollapsedNodes((prev) => ({ ...prev, [pageId]: !prev[pageId] }));
  };

  const handleTreeKeyDown = (
    e: KeyboardEvent<HTMLButtonElement>,
    node: WikiTreeNode<NotebookSharePublicPage>,
    isCollapsed: boolean,
  ) => {
    if (e.key === 'ArrowRight' && node.children.length > 0 && isCollapsed) {
      e.preventDefault();
      toggleNodeExpanded(node.page.id);
    } else if (e.key === 'ArrowLeft' && node.children.length > 0 && !isCollapsed) {
      e.preventDefault();
      toggleNodeExpanded(node.page.id);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const currentIdx = visibleOrder.findIndex((p) => p.id === node.page.id);
      if (currentIdx < 0) return;
      const nextIdx = e.key === 'ArrowDown' ? currentIdx + 1 : currentIdx - 1;
      const targetPage = visibleOrder[nextIdx];
      if (!targetPage) return;
      e.preventDefault();
      const navScope = e.currentTarget.closest('nav');
      const targetEl = navScope?.querySelector<HTMLButtonElement>(
        `[data-wiki-tree-page="${targetPage.id}"]`,
      );
      targetEl?.focus();
    }
  };

  const handleOtpRequest = async (e: FormEvent) => {
    e.preventDefault();
    if (!token.trim()) return;
    setOtpBusy(true);
    setOtpError(null);
    setOtpNotice(null);
    try {
      const res = await requestPublicWikiShareOtp(token, otpEmail);
      if (res.kind === 'sent') {
        setOtpStep('code');
        setOtpNotice(t('otpSent'));
      } else if (res.kind === 'rateLimited') {
        setOtpError(t('rateLimited'));
      } else if (res.kind === 'invalidLink') {
        setOtpError(t('invalid'));
      } else {
        setOtpError(publicErrorMessage(res, t('otpEmailInvalid')));
      }
    } catch (error) {
      setOtpError(publicErrorMessage(error, t('error')));
    } finally {
      setOtpBusy(false);
    }
  };

  const handleOtpVerify = async (e: FormEvent) => {
    e.preventDefault();
    if (!token.trim()) return;
    setOtpBusy(true);
    setOtpError(null);
    try {
      const res = await verifyPublicWikiShareOtp(token, otpEmail, otpCode);
      if (res.kind === 'verified') {
        setOtpNotice(null);
        setOtpError(null);
        onOtpVerified?.();
      } else if (res.kind === 'invalidCode') {
        setOtpError(t('otpInvalid'));
      } else if (res.kind === 'rateLimited') {
        setOtpError(t('rateLimited'));
      } else if (res.kind === 'invalidLink') {
        setOtpError(t('invalid'));
      } else {
        setOtpError(publicErrorMessage(res, t('otpInvalid')));
      }
    } catch (error) {
      setOtpError(publicErrorMessage(error, t('error')));
    } finally {
      setOtpBusy(false);
    }
  };

  const renderTreeNodes = (
    nodes: readonly WikiTreeNode<NotebookSharePublicPage>[],
    instancePrefix: 'mobile' | 'desktop',
  ) => (
    <ul className="space-y-0.5">
      {nodes.map((node) => {
        const hasChildren = node.children.length > 0;
        const isCollapsed = collapsedNodes[node.page.id] === true;
        const isActive = activePage?.id === node.page.id;
        const label = node.page.title.trim() || t('untitled');
        const indentClass = TREE_INDENT_CLASS[node.effectiveDepth] ?? TREE_INDENT_CLASS[4];
        const subtreeId = `${instancePrefix}-wiki-subtree-${node.page.id}`;

        return (
          <li key={node.page.id} data-testid={`public-wiki-tree-item-${node.page.id}`} data-depth={node.effectiveDepth}>
            <div className={cn('flex items-center gap-1', indentClass)}>
              {hasChildren ? (
                <button
                  type="button"
                  onClick={() => toggleNodeExpanded(node.page.id)}
                  aria-expanded={!isCollapsed}
                  aria-controls={subtreeId}
                  aria-label={t('expandPageAria', { title: label })}
                  data-testid={`public-wiki-tree-toggle-${node.page.id}`}
                  className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded text-xs text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7 md:min-w-7"
                >
                  <span aria-hidden="true">{isCollapsed ? '▸' : '▾'}</span>
                </button>
              ) : (
                <span aria-hidden="true" className="inline-block w-7 shrink-0" />
              )}
              <button
                type="button"
                onClick={() => selectPage(node.page.id)}
                onKeyDown={(e) => handleTreeKeyDown(e, node, isCollapsed)}
                aria-current={isActive ? 'page' : undefined}
                data-wiki-tree-page={node.page.id}
                data-testid={`public-wiki-page-btn-${node.page.id}`}
                className={cn(
                  'flex min-h-11 min-w-0 flex-1 items-center rounded-md px-2 py-1.5 text-left text-sm transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8 md:text-xs',
                  isActive
                    ? 'bg-primary/10 font-semibold text-foreground'
                    : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                )}
              >
                <span className="truncate">{label}</span>
              </button>
            </div>
            {hasChildren && !isCollapsed && (
              <div id={subtreeId}>{renderTreeNodes(node.children, instancePrefix)}</div>
            )}
          </li>
        );
      })}
    </ul>
  );

  const renderSidebarBody = (instancePrefix: 'mobile' | 'desktop') => {
    const searchInputId = `${instancePrefix}-public-wiki-search`;
    return (
      <div className="space-y-3">
        <div className="space-y-1.5">
          <Label htmlFor={searchInputId} className="sr-only">
            {t('searchLabel')}
          </Label>
          <div className="flex items-center gap-1.5">
            <Input
              id={searchInputId}
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={t('searchPlaceholder')}
              className="min-h-11 flex-1 text-sm md:min-h-9 md:text-xs"
              data-testid="public-wiki-search-input"
            />
            {isSearching && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setSearchQuery('')}
                className="min-h-11 shrink-0 md:min-h-9"
                data-testid="public-wiki-search-clear"
              >
                {t('searchClear')}
              </Button>
            )}
          </div>
        </div>

        {isSearching ? (
          <div className="space-y-2" data-testid="public-wiki-search-results">
            <p className="text-xs font-medium text-muted-foreground">
              {searchMatches.length === 0
                ? t('searchEmpty')
                : t('searchResultsCount', { count: searchMatches.length })}
            </p>
            {searchMatches.length > 0 && (
              <ul className="space-y-1.5">
                {searchMatches.map(({ page, snippet }) => (
                  <li key={page.id}>
                    <button
                      type="button"
                      onClick={() => selectPage(page.id)}
                      data-testid={`public-wiki-search-hit-${page.id}`}
                      className="flex min-h-11 w-full flex-col gap-0.5 rounded-md border border-border bg-card px-2.5 py-2 text-left transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                    >
                      <span className="truncate text-xs font-semibold text-foreground">
                        {page.title.trim() || t('untitled')}
                      </span>
                      {snippet && (
                        <span className="line-clamp-2 text-xs text-muted-foreground">{snippet}</span>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <nav aria-label={t('sidebarTitle', { count: tree.flatOrder.length })} data-testid="public-wiki-tree">
            <p className="mb-1.5 text-xs font-semibold text-muted-foreground">
              {t('sidebarTitle', { count: tree.flatOrder.length })}
            </p>
            {renderTreeNodes(tree.roots, instancePrefix)}
          </nav>
        )}
      </div>
    );
  };

  const pageTitle = openView
    ? activePage
      ? `${activePage.title.trim() || t('untitled')} | ${openView.notebookName}`
      : openView.notebookName
    : t('heading');

  return (
    <div
      className="mx-auto max-w-7xl space-y-6 px-4 py-6 print:max-w-none print:p-0"
      data-testid="public-wiki-page"
    >
      <ScreenTitle name={pageTitle} />

      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4 print:hidden">
        <div className="flex min-w-0 items-center gap-2.5">
          <Logo />
          <div className="min-w-0">
            {openView && (
              <p className="truncate text-sm font-semibold text-foreground" data-testid="public-wiki-notebook-name">
                {openView.notebookName}
              </p>
            )}
            {view && (
              <p className="truncate text-xs text-muted-foreground" data-testid="public-wiki-org">
                {t('sharedBy', { org: view.org })}
              </p>
            )}
          </div>
        </div>
        {openView && (
          <div className="flex items-center gap-2">
            {tree.flatOrder.length > 0 && (
              <Button
                ref={mobileMenuTriggerRef}
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 lg:hidden"
                aria-expanded={mobileMenuOpen}
                onClick={() => setMobileMenuOpen((prev) => !prev)}
                data-testid="public-wiki-mobile-menu-btn"
              >
                {mobileMenuOpen ? t('closeMenuButton') : t('openMenuButton')}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 md:min-h-9"
              onClick={() => window.print()}
              data-testid="public-wiki-print"
            >
              {t('print')}
            </Button>
          </div>
        )}
      </header>

      <main>
        {state.kind === 'loading' && <PageSkeleton />}

        {state.kind === 'invalid' && (
          <div
            className="mx-auto max-w-xl space-y-1.5 rounded-lg border border-border bg-card p-6 text-sm text-muted-foreground"
            role="alert"
            data-testid="public-wiki-invalid"
          >
            <h1 className="text-base font-semibold text-foreground">{t('invalidTitle')}</h1>
            <p>{t('invalid')}</p>
            <p className="text-foreground">{t('invalidNext')}</p>
          </div>
        )}

        {state.kind === 'rateLimited' && (
          <div className="mx-auto max-w-xl space-y-3" role="alert" data-testid="public-wiki-rate-limited">
            <ErrorText>{t('rateLimited')}</ErrorText>
            {onRetry && (
              <Button type="button" variant="outline" className="min-h-11" onClick={onRetry}>
                {t('retry')}
              </Button>
            )}
          </div>
        )}

        {state.kind === 'error' && (
          <div className="mx-auto max-w-xl space-y-3" role="alert" data-testid="public-wiki-error">
            <ErrorText>{t('error')}</ErrorText>
            {onRetry && (
              <Button type="button" variant="outline" className="min-h-11" onClick={onRetry}>
                {t('retry')}
              </Button>
            )}
          </div>
        )}

        {view && view.requiresEmailOtp && (
          <div className="mx-auto max-w-lg">
            <Card data-testid="public-wiki-otp-gate">
              <CardHeader>
                <CardTitle className="text-lg">{t('otpTitle')}</CardTitle>
                <CardDescription>{t('otpDescription', { org: view.org })}</CardDescription>
              </CardHeader>
              <CardContent className="space-y-4">
                {otpStep === 'email' ? (
                  <form
                    className="space-y-3"
                    onSubmit={(e) => void handleOtpRequest(e)}
                    data-testid="public-wiki-otp-email-form"
                  >
                    <div className="space-y-1.5">
                      <Label htmlFor="public-wiki-otp-email">{t('otpEmailLabel')}</Label>
                      <Input
                        id="public-wiki-otp-email"
                        type="email"
                        required
                        autoComplete="email"
                        value={otpEmail}
                        onChange={(e) => setOtpEmail(e.target.value)}
                        placeholder={t('otpEmailPlaceholder')}
                        className="min-h-11"
                        data-testid="public-wiki-otp-email-input"
                      />
                    </div>
                    {otpError && <ErrorText>{otpError}</ErrorText>}
                    <Button
                      type="submit"
                      loading={otpBusy}
                      disabled={otpBusy || !otpEmail.trim()}
                      className="min-h-11"
                      data-testid="public-wiki-otp-request-btn"
                    >
                      {t('otpSendButton')}
                    </Button>
                  </form>
                ) : (
                  <form
                    className="space-y-3"
                    onSubmit={(e) => void handleOtpVerify(e)}
                    data-testid="public-wiki-otp-code-form"
                  >
                    {otpNotice && (
                      <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground" role="status">
                        {otpNotice}
                      </p>
                    )}
                    <div className="space-y-1.5">
                      <Label htmlFor="public-wiki-otp-code">{t('otpCodeLabel')}</Label>
                      <Input
                        id="public-wiki-otp-code"
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]{6}"
                        maxLength={6}
                        required
                        autoComplete="one-time-code"
                        value={otpCode}
                        onChange={(e) => setOtpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        placeholder="000000"
                        className="min-h-11 font-mono tracking-widest"
                        data-testid="public-wiki-otp-code-input"
                      />
                    </div>
                    {otpError && <ErrorText>{otpError}</ErrorText>}
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="submit"
                        loading={otpBusy}
                        disabled={otpBusy || otpCode.length !== 6}
                        className="min-h-11"
                        data-testid="public-wiki-otp-verify-btn"
                      >
                        {t('otpVerifyButton')}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={otpBusy}
                        onClick={() => {
                          setOtpStep('email');
                          setOtpCode('');
                          setOtpError(null);
                          setOtpNotice(null);
                        }}
                        className="min-h-11"
                        data-testid="public-wiki-otp-change-email"
                      >
                        {t('otpChangeEmail')}
                      </Button>
                    </div>
                  </form>
                )}
              </CardContent>
            </Card>
          </div>
        )}

        {openView && tree.flatOrder.length === 0 && (
          <div
            className="mx-auto max-w-xl rounded-lg border border-border bg-card p-6 text-sm text-muted-foreground"
            data-testid="public-wiki-empty"
          >
            {t('emptyWiki')}
          </div>
        )}

        {openView && activePage && (
          <div className="space-y-4">
            {mobileMenuOpen && (
              <aside
                className="rounded-lg border border-border bg-card p-4 lg:hidden print:hidden"
                data-testid="public-wiki-mobile-drawer"
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    setMobileMenuOpen(false);
                    mobileMenuTriggerRef.current?.focus();
                  }
                }}
              >
                {renderSidebarBody('mobile')}
              </aside>
            )}

            <div className="grid gap-6 lg:grid-cols-[260px_minmax(0,1fr)] xl:grid-cols-[260px_minmax(0,1fr)_220px]">
              <aside className="hidden lg:block print:hidden" data-testid="public-wiki-sidebar">
                <div className="sticky top-6 rounded-lg border border-border bg-card p-3.5">
                  {renderSidebarBody('desktop')}
                </div>
              </aside>

              <article
                className="min-w-0 space-y-5"
                aria-labelledby="public-wiki-page-title"
                data-testid="public-wiki-content"
              >
                {activeAncestors.length > 0 && (
                  <nav aria-label={t('breadcrumbsAria')} data-testid="public-wiki-breadcrumbs">
                    <ol className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                      {activeAncestors.map((ancestor) => (
                        <li key={ancestor.id} className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => selectPage(ancestor.id)}
                            className="min-h-11 rounded px-1 hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-0"
                          >
                            {ancestor.title.trim() || t('untitled')}
                          </button>
                          <span aria-hidden="true">/</span>
                        </li>
                      ))}
                      <li className="font-medium text-foreground">
                        {activePage.title.trim() || t('untitled')}
                      </li>
                    </ol>
                  </nav>
                )}

                <div className="space-y-2">
                  <h1
                    id="public-wiki-page-title"
                    className="break-words text-2xl font-semibold tracking-tight text-foreground"
                  >
                    {activePage.title.trim() || t('untitled')}
                  </h1>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span>{t('updatedOn', { date: formatDay(activePage.updatedAt) })}</span>
                    {openView.expiresAt && (
                      <span>{t('expiresOn', { date: formatDay(openView.expiresAt) })}</span>
                    )}
                  </div>
                  {activePage.tags.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-1" data-testid="public-wiki-tags">
                      {activePage.tags.map((tag) => (
                        <Badge key={tag} variant="secondary">
                          #{tag}
                        </Badge>
                      ))}
                    </div>
                  )}
                  <p
                    className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground print:hidden"
                    data-testid="public-wiki-read-only"
                  >
                    {t('readOnlyBanner')}
                  </p>
                </div>

                {tocHeadings.length > 0 && (
                  <nav
                    aria-label={t('tocHeading')}
                    className="rounded-lg border border-border bg-muted/25 p-3 xl:hidden print:hidden"
                    data-testid="public-wiki-toc-inline"
                  >
                    <p className="mb-1.5 text-xs font-semibold text-foreground">{t('tocHeading')}</p>
                    <ul className="space-y-0.5">
                      {tocHeadings.map((item) => (
                        <li key={item.id}>
                          <button
                            type="button"
                            onClick={() => jumpToHeadingElement(item)}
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

                <section
                  className="rounded-lg border border-border bg-card p-5 text-sm leading-relaxed text-foreground sm:p-6"
                  data-testid="public-wiki-article-body"
                >
                  {activePage.body.trim() ? (
                    <Markdown
                      text={activePage.body}
                      headingIdPrefix={headingPrefix}
                      resolveWikiLink={intraWikiLinkResolver}
                      renderEmbed={() => <NotePublicRedactedEmbedCard />}
                    />
                  ) : (
                    <p className="text-muted-foreground">{t('emptyBody')}</p>
                  )}
                </section>

                {(neighbors.prev || neighbors.next) && (
                  <nav
                    aria-label={t('heading')}
                    className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4 print:hidden"
                    data-testid="public-wiki-pagination"
                  >
                    {neighbors.prev ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 max-w-full"
                        onClick={() => selectPage(neighbors.prev!.id)}
                        data-testid="public-wiki-prev-btn"
                      >
                        <span className="truncate">
                          {t('prevPage', { title: neighbors.prev.title.trim() || t('untitled') })}
                        </span>
                      </Button>
                    ) : (
                      <span />
                    )}
                    {neighbors.next && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="ml-auto min-h-11 max-w-full"
                        onClick={() => selectPage(neighbors.next!.id)}
                        data-testid="public-wiki-next-btn"
                      >
                        <span className="truncate">
                          {t('nextPage', { title: neighbors.next.title.trim() || t('untitled') })}
                        </span>
                      </Button>
                    )}
                  </nav>
                )}
              </article>

              <aside className="hidden xl:block print:hidden" data-testid="public-wiki-toc">
                {tocHeadings.length > 0 && (
                  <nav
                    aria-label={t('tocHeading')}
                    className="sticky top-6 space-y-2 rounded-lg border border-border bg-card p-3.5"
                  >
                    <p className="text-xs font-semibold text-foreground">{t('tocHeading')}</p>
                    <ul className="space-y-0.5">
                      {tocHeadings.map((item) => (
                        <li key={item.id}>
                          <button
                            type="button"
                            onClick={() => jumpToHeadingElement(item)}
                            data-testid="public-wiki-toc-item"
                            className={cn(
                              'flex w-full items-center rounded px-1.5 py-1 text-left text-xs text-foreground transition-colors hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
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
              </aside>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

export function PublicWikiPage({ token }: { token: string }) {
  usePrintInLight();
  useEffect(() => addNoindexMeta(document), []);
  useEffect(() => {
    const trimmed = token.trim();
    if (
      typeof window === 'undefined' ||
      !NOTEBOOK_SHARE_TOKEN_PATTERN.test(trimmed) ||
      !window.location.pathname.startsWith(`${NOTEBOOK_SHARE_PAGE_PREFIX}/`)
    ) {
      return;
    }
    try {
      window.history.replaceState(null, '', `${NOTEBOOK_SHARE_PAGE_PREFIX}#${trimmed}`);
    } catch {
      // Ignore History API restrictions in sandboxed frames.
    }
  }, [token]);
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: ['public-wiki-share', token],
    queryFn: () => loadPublicWikiShareView(token),
    retry: false,
    staleTime: 0,
  });

  let state: PublicWikiState;
  if (query.isPending) {
    state = { kind: 'loading' };
  } else if (query.isError) {
    state = { kind: 'error' };
  } else if (query.data.kind === 'ok') {
    state = { kind: 'ok', view: query.data.view };
  } else if (query.data.kind === 'rateLimited') {
    state = { kind: 'rateLimited' };
  } else {
    state = { kind: 'invalid' };
  }

  return (
    <PublicWikiView
      state={state}
      token={token}
      onRetry={() => void query.refetch()}
      onOtpVerified={() => void qc.invalidateQueries({ queryKey: ['public-wiki-share', token] })}
    />
  );
}

function getWikiShareHashSnapshot(): string {
  return typeof window === 'undefined' ? '' : window.location.hash;
}

function getWikiShareHashServerSnapshot(): string {
  return '';
}

export function PublicWikiHashPage() {
  const hash = useSyncExternalStore(
    subscribeToWikiShareHash,
    getWikiShareHashSnapshot,
    getWikiShareHashServerSnapshot,
  );
  const token = wikiShareTokenOfHash(hash) ?? '';
  return <PublicWikiPage token={token} />;
}
