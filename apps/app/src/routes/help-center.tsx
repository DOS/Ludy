// SPDX-License-Identifier: AGPL-3.0-only
// Admin Customer Support Help Center workspace (/$slug/help-center, #13306).
// - Works 100% deterministically with AI off: enable/disable public FAQ portal, seed 4 VN starter FAQs in 1 click,
//   manage collections and Markdown articles with live safe <Markdown /> preview, and copy public links.
// - Zero coworker chat drawers or separate coworker ask buttons (Vy is the single Q&A interface across Ludy).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  HELP_CENTER_ARTICLE_BODY_MAX,
  HELP_CENTER_ARTICLE_SLUG_MAX,
  HELP_CENTER_ARTICLE_SUMMARY_MAX,
  HELP_CENTER_ARTICLE_TITLE_MAX,
  HELP_CENTER_COLLECTION_DESC_MAX,
  HELP_CENTER_COLLECTION_SLUG_MAX,
  HELP_CENTER_SEARCH_QUERY_MAX,
  HELP_CENTER_SUBTITLE_MAX,
  HELP_CENTER_SUPPORT_EMAIL_MAX,
  HELP_CENTER_TITLE_MAX,
  type HelpArticleItem,
  type HelpArticleStatus,
  type HelpCollectionItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Switch } from '@ludy/ui/components/switch';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { StepUpPrompt } from '../components/two-factor.tsx';
import { Empty, ErrorText, LoadError, PageHeader, ScreenTitle, TableSkeleton } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import {
  buildHelpCenterEmbedSnippet,
  parseHelpCenterEmbedOriginsText,
  publicHelpArticleUrl,
  publicHelpCenterUrl,
  slugifyHelpTitle,
} from '../lib/help-center-public.ts';
import { Markdown } from '../lib/markdown.tsx';
import { copyTextToClipboard } from '../lib/sign-hash.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

type StatusFilter = 'all' | HelpArticleStatus;
type CollectionFilter = 'all' | 'uncategorized' | string;

export function HelpCenterPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const { article: initialArticleId, source: initialArticleSource } = useSearch({ strict: false }) as {
    article?: string;
    source?: 'faq_draft';
  };
  const navigate = useNavigate();
  const t = useTranslations('helpCenter');
  const tc = useTranslations('common');
  const f = useFormat();

  const meQuery = useQuery(orpc.me.get.queryOptions());
  const role = meQuery.data?.orgs.find((o) => o.slug === slug)?.role ?? 'viewer';
  const isAdmin = role === 'owner' || role === 'admin';
  const canEdit = role === 'owner' || role === 'admin' || role === 'member';

  const [collectionFilter, setCollectionFilter] = useState<CollectionFilter>('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(searchInput.trim()), 200);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  // Dialog states
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTitle, setSettingsTitle] = useState('');
  const [settingsSubtitle, setSettingsSubtitle] = useState('');
  const [settingsEmail, setSettingsEmail] = useState('');
  const [settingsBookingId, setSettingsBookingId] = useState('');
  const [settingsEmbedEnabled, setSettingsEmbedEnabled] = useState(false);
  const [settingsEmbedOriginsText, setSettingsEmbedOriginsText] = useState('');
  const [settingsEmbedError, setSettingsEmbedError] = useState<string | null>(null);

  const [collectionDialog, setCollectionDialog] = useState<{ mode: 'create' | 'edit'; item?: HelpCollectionItem } | null>(null);
  const [colTitle, setColTitle] = useState('');
  const [colSlug, setColSlug] = useState('');
  const [colSlugTouched, setColSlugTouched] = useState(false);
  const [colDesc, setColDesc] = useState('');
  const [colPosition, setColPosition] = useState('0');

  const [articleDialog, setArticleDialog] = useState<{
    mode: 'create' | 'edit';
    item?: HelpArticleItem;
    fromConversationDraft?: boolean;
  } | null>(null);
  const openedArticleParamRef = useRef<string | null>(null);
  const [artTitle, setArtTitle] = useState('');
  const [artSlug, setArtSlug] = useState('');
  const [artSlugTouched, setArtSlugTouched] = useState(false);
  const [artCollectionId, setArtCollectionId] = useState<string>('');
  const [artStatus, setArtStatus] = useState<HelpArticleStatus>('draft');
  const [artSummary, setArtSummary] = useState('');
  const [artBodyMd, setArtBodyMd] = useState('');
  const [artTab, setArtTab] = useState<'write' | 'preview'>('write');

  const [deleteTarget, setDeleteTarget] = useState<HelpArticleItem | null>(null);

  const settingsQuery = useQuery(orpc.crm.helpCenter.settingsGet.queryOptions({ input: {} }));
  const collectionsQuery = useQuery(
    orpc.crm.helpCenter.collectionList.queryOptions({ input: { includeArchived: true } }),
  );
  const articlesQuery = useQuery(
    orpc.crm.helpCenter.articleList.queryOptions({
      input: {
        limit: 100,
        ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
        ...(collectionFilter === 'uncategorized'
          ? { collectionId: null }
          : collectionFilter !== 'all'
            ? { collectionId: collectionFilter }
            : {}),
        ...(debouncedQuery ? { q: debouncedQuery } : {}),
      },
    }),
  );

  const hasArticleFilter = statusFilter !== 'all' || collectionFilter !== 'all' || debouncedQuery !== '';
  const summaryArticlesQuery = useQuery({
    ...orpc.crm.helpCenter.articleList.queryOptions({ input: { limit: 100 } }),
    enabled: hasArticleFilter,
  });
  const initialArticleQuery = useQuery({
    ...orpc.crm.helpCenter.articleGet.queryOptions({ input: { id: initialArticleId ?? '' } }),
    enabled: Boolean(initialArticleId) && meQuery.isSuccess && canEdit,
    retry: false,
  });
  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.helpCenter.key() });
  };

  const togglePortalMutation = useMutation({
    mutationFn: (enabled: boolean) => client.crm.helpCenter.settingsUpdate({ enabled }),
    onSuccess: () => {
      toast(t('settingsSaved'), 'success');
      invalidateAll();
    },
  });

  const saveSettingsMutation = useMutation({
    mutationFn: (input: {
      title: string;
      subtitle: string;
      supportEmail: string | null;
      bookingEventTypeId: string | null;
      embedEnabled: boolean;
      embedAllowedOrigins: string[];
    }) => client.crm.helpCenter.settingsUpdate(input),
    onSuccess: () => {
      setSettingsOpen(false);
      toast(t('settingsSaved'), 'success');
      invalidateAll();
    },
  });

  const seedStarterMutation = useMutation({
    mutationFn: (publish: boolean) => client.crm.helpCenter.starterSeed({ publish }),
    onSuccess: (res, publish) => {
      if (res.createdArticles === 0) {
        toast(t('seedStarterAllExists'), 'success');
      } else {
        toast(
          t(publish ? 'seedStarterDone' : 'seedStarterDoneDraft', {
            count: String(res.createdArticles),
            skipped: String(res.skippedArticles),
          }),
          'success',
        );
      }
      invalidateAll();
    },
  });

  const saveCollectionMutation = useMutation({
    mutationFn: async () => {
      const slugVal = colSlug.trim();
      const parsedPos = Number.parseInt(colPosition, 10);
      const positionVal = Number.isFinite(parsedPos) ? Math.max(0, Math.min(10000, parsedPos)) : 0;
      if (collectionDialog?.mode === 'edit' && collectionDialog.item) {
        return client.crm.helpCenter.collectionUpdate({
          id: collectionDialog.item.id,
          title: colTitle.trim(),
          ...(slugVal ? { slug: slugVal } : {}),
          description: colDesc.trim(),
          position: positionVal,
        });
      }
      return client.crm.helpCenter.collectionCreate({
        title: colTitle.trim(),
        ...(slugVal ? { slug: slugVal } : {}),
        description: colDesc.trim(),
        position: positionVal,
      });
    },
    onSuccess: () => {
      const isEdit = collectionDialog?.mode === 'edit';
      setCollectionDialog(null);
      toast(isEdit ? t('collectionUpdated') : t('collectionCreated'), 'success');
      invalidateAll();
    },
  });

  const archiveCollectionMutation = useMutation({
    mutationFn: ({ id, archived }: { id: string; archived: boolean }) =>
      client.crm.helpCenter.collectionArchive({ id, archived }),
    onSuccess: (_res, vars) => {
      toast(vars.archived ? t('collectionArchived') : t('collectionRestored'), 'success');
      invalidateAll();
    },
  });

  const saveArticleMutation = useMutation({
    mutationFn: async () => {
      const slugVal = artSlug.trim();
      const collectionIdVal = artCollectionId === '' ? null : artCollectionId;
      if (articleDialog?.mode === 'edit' && articleDialog.item) {
        return client.crm.helpCenter.articleUpdate({
          id: articleDialog.item.id,
          collectionId: collectionIdVal,
          title: artTitle.trim(),
          ...(slugVal ? { slug: slugVal } : {}),
          summary: artSummary.trim(),
          bodyMd: artBodyMd,
          status: artStatus,
        });
      }
      return client.crm.helpCenter.articleCreate({
        collectionId: collectionIdVal,
        title: artTitle.trim(),
        ...(slugVal ? { slug: slugVal } : {}),
        summary: artSummary.trim(),
        bodyMd: artBodyMd,
        status: artStatus,
      });
    },
    onSuccess: () => {
      const isEdit = articleDialog?.mode === 'edit';
      setArticleDialog(null);
      toast(isEdit ? t('articleUpdated') : t('articleCreated'), 'success');
      invalidateAll();
    },
  });

  const quickStatusMutation = useMutation({
    mutationFn: ({ id, status }: { id: string; status: HelpArticleStatus }) =>
      client.crm.helpCenter.articleUpdate({ id, status }),
    onSuccess: (_res, vars) => {
      toast(vars.status === 'published' ? t('articlePublished') : t('articleUnpublished'), 'success');
      invalidateAll();
    },
  });

  const deleteArticleMutation = useMutation({
    mutationFn: (id: string) => client.crm.helpCenter.articleDelete({ id }),
    onSuccess: () => {
      setDeleteTarget(null);
      toast(t('articleDeleted'), 'success');
      invalidateAll();
    },
  });

  const settings = settingsQuery.data;
  const collections = collectionsQuery.data?.items ?? [];
  const allArticles = articlesQuery.data?.items ?? [];
  const summaryArticles = hasArticleFilter ? (summaryArticlesQuery.data?.items ?? allArticles) : allArticles;

  const activeCollections = useMemo(
    () => collections.filter((c) => c.archivedAt === null),
    [collections],
  );

  const selectedArchivedCollection = useMemo(() => {
    if (!artCollectionId) return null;
    return collections.find((c) => c.id === artCollectionId && c.archivedAt !== null) ?? null;
  }, [collections, artCollectionId]);

  const stats = useMemo(() => {
    let published = 0;
    let draft = 0;
    let helpfulYes = 0;
    for (const art of summaryArticles) {
      if (art.status === 'published') published += 1;
      else if (art.status === 'draft') draft += 1;
      helpfulYes += art.helpfulYes;
    }
    return { published, draft, helpfulYes };
  }, [summaryArticles]);

  const uncategorizedCount = useMemo(
    () => summaryArticles.filter((a) => a.collectionId === null).length,
    [summaryArticles],
  );

  const filteredArticles = allArticles;

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const orgSlug = settings?.orgSlug || slug;
  const portalUrl = publicHelpCenterUrl(origin, orgSlug);
  const embedReady = Boolean(settings?.enabled && settings?.embedEnabled && settings.embedAllowedOrigins.length > 0);
  const embedSnippet = buildHelpCenterEmbedSnippet(origin, orgSlug, settings?.title);

  const openSettingsModal = () => {
    if (!settings) return;
    setSettingsTitle(settings.title);
    setSettingsSubtitle(settings.subtitle);
    setSettingsEmail(settings.supportEmail ?? '');
    setSettingsBookingId(settings.bookingEventTypeId ?? '');
    setSettingsEmbedEnabled(settings.embedEnabled);
    setSettingsEmbedOriginsText(settings.embedAllowedOrigins.join('\n'));
    setSettingsEmbedError(null);
    saveSettingsMutation.reset();
    setSettingsOpen(true);
  };

  const openCreateCollection = () => {
    setColTitle('');
    setColSlug('');
    setColSlugTouched(false);
    setColDesc('');
    setColPosition(String(activeCollections.length));
    saveCollectionMutation.reset();
    setCollectionDialog({ mode: 'create' });
  };

  const openEditCollection = (item: HelpCollectionItem) => {
    setColTitle(item.title);
    setColSlug(item.slug);
    setColSlugTouched(true);
    setColDesc(item.description);
    setColPosition(String(item.position));
    saveCollectionMutation.reset();
    setCollectionDialog({ mode: 'edit', item });
  };

  const openCreateArticle = () => {
    setArtTitle('');
    setArtSlug('');
    setArtSlugTouched(false);
    const defaultColId =
      collectionFilter !== 'all' &&
      collectionFilter !== 'uncategorized' &&
      activeCollections.some((c) => c.id === collectionFilter)
        ? collectionFilter
        : '';
    setArtCollectionId(defaultColId);
    setArtStatus('published');
    setArtSummary('');
    setArtBodyMd('');
    setArtTab('write');
    saveArticleMutation.reset();
    setArticleDialog({ mode: 'create' });
  };

  const openEditArticle = (item: HelpArticleItem, options?: { fromConversationDraft?: boolean }) => {
    setArtTitle(item.title);
    setArtSlug(item.slug);
    setArtSlugTouched(true);
    setArtCollectionId(item.collectionId ?? '');
    setArtStatus(item.status);
    setArtSummary(item.summary);
    setArtBodyMd(item.bodyMd);
    setArtTab('write');
    saveArticleMutation.reset();
    setArticleDialog({
      mode: 'edit',
      item,
      ...(options?.fromConversationDraft ? { fromConversationDraft: true } : {}),
    });
  };

  useEffect(() => {
    if (!initialArticleId || !meQuery.isSuccess || !canEdit || openedArticleParamRef.current === initialArticleId) return;
    if (!initialArticleQuery.data) return;
    openedArticleParamRef.current = initialArticleId;
    openEditArticle(initialArticleQuery.data, {
      fromConversationDraft: initialArticleSource === 'faq_draft' && initialArticleQuery.data.status === 'draft',
    });
    void navigate({ to: '/$slug/help-center', params: { slug }, search: {}, replace: true });
  }, [canEdit, initialArticleId, initialArticleQuery.data, initialArticleSource, meQuery.isSuccess, navigate, slug]);

  const handleCopy = async (text: string, okMsg: string) => {
    const ok = await copyTextToClipboard(text);
    toast(ok ? okMsg : t('copyFailed'), ok ? 'success' : 'error');
  };

  const handleSettingsSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!settingsTitle.trim()) return;
    const parsedOrigins = parseHelpCenterEmbedOriginsText(settingsEmbedOriginsText);
    if (parsedOrigins.tooMany) {
      setSettingsEmbedError(t('embedOriginsTooMany'));
      return;
    }
    if (parsedOrigins.invalid.length > 0) {
      setSettingsEmbedError(t('embedOriginInvalid', { origin: parsedOrigins.invalid[0]! }));
      return;
    }
    setSettingsEmbedError(null);
    saveSettingsMutation.mutate({
      title: settingsTitle.trim(),
      subtitle: settingsSubtitle.trim(),
      supportEmail: settingsEmail.trim() === '' ? null : settingsEmail.trim(),
      bookingEventTypeId: settingsBookingId === '' ? null : settingsBookingId,
      embedEnabled: settingsEmbedEnabled,
      embedAllowedOrigins: parsedOrigins.origins,
    });
  };

  const handleCollectionSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!colTitle.trim()) return;
    saveCollectionMutation.mutate();
  };

  const handleArticleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!artTitle.trim()) return;
    saveArticleMutation.mutate();
  };

  if (settingsQuery.error) {
    return (
      <LoadError
        error={settingsQuery.error}
        isFetching={settingsQuery.isFetching}
        refetch={() => {
          void settingsQuery.refetch();
          void collectionsQuery.refetch();
          void articlesQuery.refetch();
        }}
      />
    );
  }

  return (
    <div className="space-y-5" data-testid="help-center-admin-page">
      <ScreenTitle name={t('pageTitle')} />
      <PageHeader
        title={t('pageTitle')}
        subtitle={t('subtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {isAdmin && (
              <Button
                type="button"
                variant="outline"
                className={PHONE_TARGET}
                loading={seedStarterMutation.isPending}
                onClick={() => seedStarterMutation.mutate(!(settings?.enabled ?? false))}
                data-testid="help-center-seed-starter"
              >
                {t('seedStarterButton')}
              </Button>
            )}
            {canEdit && (
              <Button
                type="button"
                className={PHONE_TARGET}
                onClick={openCreateArticle}
                data-testid="help-center-new-article"
              >
                {t('articleAdd')}
              </Button>
            )}
          </div>
        }
      />

      {!canEdit && (
        <p className="rounded-lg border border-border bg-muted/30 px-4 py-2.5 text-xs text-muted-foreground">
          {t('viewerReadOnlyHint')}
        </p>
      )}

      {settings && (
        <Card className="p-4" data-testid="help-center-portal-card">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="text-sm font-semibold text-foreground">{t('publicPortalCardTitle')}</h2>
                <Badge variant={settings.enabled ? 'success' : 'outline'}>
                  {settings.enabled ? t('publicPortalEnabled') : t('publicPortalDisabled')}
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground">{t('enableToggleHint')}</p>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <span className="text-xs font-medium text-muted-foreground">{t('publicLinkLabel')}:</span>
                <code
                  className="break-all rounded bg-muted px-2 py-0.5 font-mono text-xs text-foreground"
                  data-testid="help-center-public-url"
                >
                  {portalUrl}
                </code>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {isAdmin && (
                <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-lg border border-border px-3 text-xs font-medium text-foreground md:min-h-9">
                  <Switch
                    checked={settings.enabled}
                    disabled={togglePortalMutation.isPending}
                    onCheckedChange={(checked) => togglePortalMutation.mutate(checked)}
                    aria-label={t('enableToggleLabel')}
                    data-testid="help-center-enable-toggle"
                  />
                  <span>{t('enableToggleLabel')}</span>
                </label>
              )}
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => void handleCopy(portalUrl, t('copiedLink'))}
                data-testid="help-center-copy-portal-url"
              >
                {t('copyLink')}
              </Button>
              {settings.enabled && (
                <a
                  href={portalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex min-h-11 items-center rounded-md border border-border px-3 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8"
                  data-testid="help-center-open-public-portal"
                >
                  {t('openPublicPortal')}
                </a>
              )}
              {isAdmin && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={openSettingsModal}
                  data-testid="help-center-settings-btn"
                >
                  {t('settingsButton')}
                </Button>
              )}
            </div>
          </div>
          {(togglePortalMutation.error || seedStarterMutation.error) && (
            <div className="mt-2">
              <ErrorText>{errorMessage(togglePortalMutation.error ?? seedStarterMutation.error)}</ErrorText>
            </div>
          )}
          <div
            className="mt-4 space-y-2.5 border-t border-border pt-4"
            data-testid="help-center-embed-bar"
          >
            <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-xs font-semibold text-foreground">{t('embedSectionTitle')}</h3>
                  <Badge variant={embedReady ? 'success' : 'outline'}>
                    {embedReady
                      ? t('embedStatusReady', { count: String(settings.embedAllowedOrigins.length) })
                      : t('embedStatusOff')}
                  </Badge>
                </div>
                <p className="text-xs text-muted-foreground">{t('embedSectionHint')}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {embedReady && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    onClick={() => void handleCopy(embedSnippet, t('embedSnippetCopied'))}
                    data-testid="help-center-copy-embed-snippet"
                  >
                    {t('embedCopySnippet')}
                  </Button>
                )}
              </div>
            </div>
            {embedReady && (
              <pre
                className="overflow-x-auto rounded-md border border-border bg-muted/50 px-3 py-2 font-mono text-xs text-foreground"
                data-testid="help-center-embed-snippet"
              >
                <code>{embedSnippet}</code>
              </pre>
            )}
          </div>
        </Card>
      )}

      <StatStrip>
        <StatCard label={t('statsPublished')} value={f.number(stats.published)} />
        <StatCard label={t('statsDraft')} value={f.number(stats.draft)} />
        <StatCard label={t('statsHelpful')} value={f.number(stats.helpfulYes)} />
      </StatStrip>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[260px_minmax(0,1fr)]">
        {/* Collections Sidebar */}
        <aside className="space-y-3" aria-label={t('collectionsHeading')}>
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-foreground">{t('collectionsHeading')}</h2>
            {canEdit && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={openCreateCollection}
                data-testid="help-center-new-collection"
              >
                {t('collectionAdd')}
              </Button>
            )}
          </div>

          <Card className="p-2" data-testid="help-center-collections-list">
            <ul className="space-y-1">
              <li>
                <button
                  type="button"
                  onClick={() => setCollectionFilter('all')}
                  className={cn(
                    'flex min-h-11 w-full items-center justify-between rounded-md px-2.5 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-9',
                    collectionFilter === 'all'
                      ? 'bg-primary/10 font-medium text-primary'
                      : 'text-foreground hover:bg-muted/60',
                  )}
                  data-testid="help-center-filter-all"
                >
                  <span>{t('collectionAll')}</span>
                  <span className="text-xs tabular-nums text-muted-foreground">{summaryArticles.length}</span>
                </button>
              </li>
              <li>
                <button
                  type="button"
                  onClick={() => setCollectionFilter('uncategorized')}
                  className={cn(
                    'flex min-h-11 w-full items-center justify-between rounded-md px-2.5 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-9',
                    collectionFilter === 'uncategorized'
                      ? 'bg-primary/10 font-medium text-primary'
                      : 'text-foreground hover:bg-muted/60',
                  )}
                  data-testid="help-center-filter-uncategorized"
                >
                  <span>{t('collectionUncategorized')}</span>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {uncategorizedCount}
                  </span>
                </button>
              </li>
              {collections.map((col) => (
                <li key={col.id} className="space-y-1 rounded-md p-0.5">
                  <button
                    type="button"
                    onClick={() => setCollectionFilter(col.id)}
                    className={cn(
                      'flex min-h-11 w-full items-center justify-between gap-2 rounded-md px-2.5 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-9',
                      collectionFilter === col.id
                        ? 'bg-primary/10 font-medium text-primary'
                        : 'text-foreground hover:bg-muted/60',
                    )}
                    data-testid={`help-center-collection-${col.slug}`}
                  >
                    <span className="min-w-0 truncate">{col.title}</span>
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{col.articleCount}</span>
                  </button>
                  {col.archivedAt && (
                    <div className="px-2.5">
                      <Badge variant="outline" className="text-xs">
                        {t('collectionArchivedBadge')}
                      </Badge>
                    </div>
                  )}
                  {canEdit && (
                    <div className="flex flex-wrap items-center gap-1 px-2">
                      <button
                        type="button"
                        onClick={() => openEditCollection(col)}
                        className="min-h-11 rounded px-1.5 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-7"
                      >
                        {t('collectionEdit')}
                      </button>
                      <button
                        type="button"
                        disabled={archiveCollectionMutation.isPending}
                        onClick={() =>
                          archiveCollectionMutation.mutate({
                            id: col.id,
                            archived: col.archivedAt === null,
                          })
                        }
                        className="min-h-11 rounded px-1.5 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-7"
                      >
                        {col.archivedAt ? t('collectionRestore') : t('collectionArchive')}
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </Card>
          {archiveCollectionMutation.error && (
            <ErrorText>{errorMessage(archiveCollectionMutation.error)}</ErrorText>
          )}
        </aside>

        {/* Articles Area */}
        <section className="space-y-4" aria-label={t('articlesHeading')}>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <Input
              type="search"
              aria-label={t('articleSearchLabel')}
              placeholder={t('articleSearchPlaceholder')}
              maxLength={HELP_CENTER_SEARCH_QUERY_MAX}
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              className="min-h-11 sm:max-w-xs"
              data-testid="help-center-article-search"
            />
            <Tabs value={statusFilter} onValueChange={(v) => setStatusFilter(v as StatusFilter)}>
              <TabsList>
                <TabsTrigger value="all">{t('statusAll')}</TabsTrigger>
                <TabsTrigger value="published">{t('statusPublished')}</TabsTrigger>
                <TabsTrigger value="draft">{t('statusDraft')}</TabsTrigger>
                <TabsTrigger value="archived">{t('statusArchived')}</TabsTrigger>
              </TabsList>
            </Tabs>
          </div>

          {(quickStatusMutation.error || articlesQuery.error) && (
            <ErrorText>{errorMessage(quickStatusMutation.error ?? articlesQuery.error)}</ErrorText>
          )}

          {articlesQuery.isPending ? (
            <TableSkeleton rows={4} />
          ) : filteredArticles.length === 0 ? (
            <Empty
              title={debouncedQuery || statusFilter !== 'all' || collectionFilter !== 'all' ? t('emptySearch') : t('emptyTitle')}
              hint={debouncedQuery || statusFilter !== 'all' || collectionFilter !== 'all' ? undefined : t('emptyDescription')}
            />
          ) : (
            <div className="space-y-3" data-testid="help-center-articles-list">
              {filteredArticles.map((article) => {
                const articleUrl = publicHelpArticleUrl(origin, orgSlug, article.slug);
                return (
                  <Card
                    key={article.id}
                    className="space-y-3 p-4"
                    data-testid={`help-center-article-${article.slug}`}
                  >
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge
                            variant={
                              article.status === 'published'
                                ? 'success'
                                : article.status === 'archived'
                                  ? 'outline'
                                  : 'secondary'
                            }
                          >
                            {article.status === 'published'
                              ? t('statusPublished')
                              : article.status === 'archived'
                                ? t('statusArchived')
                                : t('statusDraft')}
                          </Badge>
                          {article.collectionTitle && (
                            <Badge variant="outline">{article.collectionTitle}</Badge>
                          )}
                        </div>
                        <h3 className="text-base font-semibold text-foreground">{article.title}</h3>
                        {article.summary && (
                          <p className="line-clamp-2 text-sm text-muted-foreground">{article.summary}</p>
                        )}
                        <p className="text-xs text-muted-foreground">
                          <span className="font-mono">/{article.slug}</span>
                          {' · '}
                          {t('helpfulStats', {
                            yes: String(article.helpfulYes),
                            no: String(article.helpfulNo),
                          })}
                          {' · '}
                          {f.dateTime(article.updatedAt)}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {article.status === 'published' && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className={PHONE_TARGET}
                            onClick={() => void handleCopy(articleUrl, t('copiedArticleUrl'))}
                          >
                            {t('copyArticleUrl')}
                          </Button>
                        )}
                        {canEdit && (
                          <>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className={PHONE_TARGET}
                              disabled={quickStatusMutation.isPending}
                              onClick={() =>
                                quickStatusMutation.mutate({
                                  id: article.id,
                                  status: article.status === 'published' ? 'draft' : 'published',
                                })
                              }
                            >
                              {article.status === 'published' ? t('unpublishButton') : t('publishButton')}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className={PHONE_TARGET}
                              onClick={() => openEditArticle(article)}
                            >
                              {t('articleEdit')}
                            </Button>
                          </>
                        )}
                        {isAdmin && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className={cn('text-destructive hover:text-destructive', PHONE_TARGET)}
                            onClick={() => setDeleteTarget(article)}
                          >
                            {t('articleDelete')}
                          </Button>
                        )}
                      </div>
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* Portal Settings Dialog */}
      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
        <DialogContent closeLabel={tc('close')} className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('settingsTitle')}</DialogTitle>
            <DialogDescription>{t('settingsDescription')}</DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={handleSettingsSubmit}>
            <div className="space-y-1.5">
              <Label htmlFor="hc-settings-title">{t('settingsTitleLabel')}</Label>
              <Input
                id="hc-settings-title"
                required
                maxLength={HELP_CENTER_TITLE_MAX}
                value={settingsTitle}
                onChange={(e) => setSettingsTitle(e.target.value)}
                placeholder={t('settingsTitlePlaceholder')}
                className="min-h-11"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="hc-settings-subtitle">{t('settingsSubtitleLabel')}</Label>
              <Textarea
                id="hc-settings-subtitle"
                rows={2}
                maxLength={HELP_CENTER_SUBTITLE_MAX}
                value={settingsSubtitle}
                onChange={(e) => setSettingsSubtitle(e.target.value)}
                placeholder={t('settingsSubtitlePlaceholder')}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="hc-settings-email">{t('settingsSupportEmailLabel')}</Label>
              <Input
                id="hc-settings-email"
                type="email"
                maxLength={HELP_CENTER_SUPPORT_EMAIL_MAX}
                value={settingsEmail}
                onChange={(e) => setSettingsEmail(e.target.value)}
                placeholder={t('settingsSupportEmailPlaceholder')}
                className="min-h-11"
              />
            </div>
            {(settings?.bookingOptions.length ?? 0) > 0 && (
              <div className="space-y-1.5">
                <Label htmlFor="hc-settings-booking">{t('settingsBookingLabel')}</Label>
                <NativeSelect
                  id="hc-settings-booking"
                  value={settingsBookingId}
                  onChange={(e) => setSettingsBookingId(e.target.value)}
                  className="min-h-11"
                >
                  <NativeSelectOption value="">{t('settingsBookingNone')}</NativeSelectOption>
                  {(settings?.bookingOptions ?? []).map((opt) => (
                    <NativeSelectOption key={opt.id} value={opt.id}>
                      {opt.title}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}
            <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3.5">
              <label className="flex min-h-11 cursor-pointer items-center justify-between gap-3">
                <span className="text-sm font-medium text-foreground">{t('embedToggleLabel')}</span>
                <Switch
                  checked={settingsEmbedEnabled}
                  onCheckedChange={(checked) => {
                    setSettingsEmbedEnabled(checked);
                    setSettingsEmbedError(null);
                  }}
                  aria-label={t('embedToggleLabel')}
                  data-testid="hc-settings-embed-toggle"
                />
              </label>
              <div className="space-y-1.5">
                <Label htmlFor="hc-settings-embed-origins">{t('embedOriginsLabel')}</Label>
                <Textarea
                  id="hc-settings-embed-origins"
                  rows={3}
                  value={settingsEmbedOriginsText}
                  onChange={(e) => {
                    setSettingsEmbedOriginsText(e.target.value);
                    setSettingsEmbedError(null);
                  }}
                  placeholder={t('embedOriginsPlaceholder')}
                  className="font-mono text-xs"
                  data-testid="hc-settings-embed-origins"
                />
                <p className="text-xs text-muted-foreground">{t('embedOriginsHint')}</p>
              </div>
              {settingsEmbedError && <ErrorText>{settingsEmbedError}</ErrorText>}
            </div>
            {saveSettingsMutation.error && <ErrorText>{errorMessage(saveSettingsMutation.error)}</ErrorText>}
            <DialogFooter>
              <Button type="button" variant="outline" className="min-h-11" onClick={() => setSettingsOpen(false)}>
                {tc('cancel')}
              </Button>
              <Button
                type="submit"
                className="min-h-11"
                loading={saveSettingsMutation.isPending}
                disabled={!settingsTitle.trim()}
              >
                {t('settingsSave')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Collection Create/Edit Dialog */}
      <Dialog open={collectionDialog !== null} onOpenChange={(open) => !open && setCollectionDialog(null)}>
        <DialogContent closeLabel={tc('close')} className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>
              {collectionDialog?.mode === 'edit' ? t('collectionEdit') : t('collectionAdd')}
            </DialogTitle>
          </DialogHeader>
          <form className="space-y-4" onSubmit={handleCollectionSubmit}>
            <div className="space-y-1.5">
              <Label htmlFor="hc-col-title">{t('collectionTitleLabel')}</Label>
              <Input
                id="hc-col-title"
                required
                maxLength={HELP_CENTER_TITLE_MAX}
                value={colTitle}
                onChange={(e) => {
                  const next = e.target.value;
                  setColTitle(next);
                  if (!colSlugTouched) setColSlug(slugifyHelpTitle(next, HELP_CENTER_COLLECTION_SLUG_MAX));
                }}
                placeholder={t('collectionTitlePlaceholder')}
                className="min-h-11"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="hc-col-slug">{t('collectionSlugLabel')}</Label>
              <Input
                id="hc-col-slug"
                maxLength={HELP_CENTER_COLLECTION_SLUG_MAX}
                value={colSlug}
                onChange={(e) => {
                  setColSlugTouched(true);
                  setColSlug(e.target.value);
                }}
                placeholder={t('collectionSlugPlaceholder')}
                className="min-h-11 font-mono"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="hc-col-desc">{t('collectionDescriptionLabel')}</Label>
              <Textarea
                id="hc-col-desc"
                rows={2}
                maxLength={HELP_CENTER_COLLECTION_DESC_MAX}
                value={colDesc}
                onChange={(e) => setColDesc(e.target.value)}
                placeholder={t('collectionDescriptionPlaceholder')}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="hc-col-pos">{t('collectionPositionLabel')}</Label>
              <Input
                id="hc-col-pos"
                type="number"
                min={0}
                max={10000}
                value={colPosition}
                onChange={(e) => setColPosition(e.target.value)}
                className="min-h-11"
              />
            </div>
            {saveCollectionMutation.error && <ErrorText>{errorMessage(saveCollectionMutation.error)}</ErrorText>}
            <DialogFooter>
              <Button type="button" variant="outline" className="min-h-11" onClick={() => setCollectionDialog(null)}>
                {tc('cancel')}
              </Button>
              <Button
                type="submit"
                className="min-h-11"
                loading={saveCollectionMutation.isPending}
                disabled={!colTitle.trim()}
              >
                {t('collectionSave')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Article Create/Edit Dialog */}
      <Dialog open={articleDialog !== null} onOpenChange={(open) => !open && setArticleDialog(null)}>
        <DialogContent closeLabel={tc('close')} className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {articleDialog?.mode === 'edit' ? t('articleEdit') : t('articleAdd')}
            </DialogTitle>
          </DialogHeader>
          <form className="space-y-4" onSubmit={handleArticleSubmit}>
            {articleDialog?.fromConversationDraft && (
              <p
                className="rounded-lg border border-primary/30 bg-primary/5 px-3.5 py-2.5 text-xs text-foreground"
                role="status"
                data-testid="help-center-draft-review-banner"
              >
                {t('draftFromConversation.reviewBanner')}
              </p>
            )}
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="hc-art-title">{t('articleTitleLabel')}</Label>
                <Input
                  id="hc-art-title"
                  required
                  maxLength={HELP_CENTER_ARTICLE_TITLE_MAX}
                  value={artTitle}
                  onChange={(e) => {
                    const next = e.target.value;
                    setArtTitle(next);
                    if (!artSlugTouched) setArtSlug(slugifyHelpTitle(next, HELP_CENTER_ARTICLE_SLUG_MAX));
                  }}
                  placeholder={t('articleTitlePlaceholder')}
                  className="min-h-11"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="hc-art-slug">{t('articleSlugLabel')}</Label>
                <Input
                  id="hc-art-slug"
                  maxLength={HELP_CENTER_ARTICLE_SLUG_MAX}
                  value={artSlug}
                  onChange={(e) => {
                    setArtSlugTouched(true);
                    setArtSlug(e.target.value);
                  }}
                  placeholder={t('articleSlugPlaceholder')}
                  className="min-h-11 font-mono"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="hc-art-collection">{t('articleCollectionLabel')}</Label>
                <NativeSelect
                  id="hc-art-collection"
                  value={artCollectionId}
                  onChange={(e) => setArtCollectionId(e.target.value)}
                  className="min-h-11"
                >
                  <NativeSelectOption value="">{t('collectionUncategorized')}</NativeSelectOption>
                  {selectedArchivedCollection && (
                    <NativeSelectOption value={selectedArchivedCollection.id}>
                      {`${selectedArchivedCollection.title} (${t('collectionArchivedBadge')})`}
                    </NativeSelectOption>
                  )}
                  {activeCollections.map((col) => (
                    <NativeSelectOption key={col.id} value={col.id}>
                      {col.title}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="hc-art-status">{t('articleStatusLabel')}</Label>
                <NativeSelect
                  id="hc-art-status"
                  value={artStatus}
                  onChange={(e) => setArtStatus(e.target.value as HelpArticleStatus)}
                  className="min-h-11"
                >
                  <NativeSelectOption value="draft">{t('statusDraft')}</NativeSelectOption>
                  <NativeSelectOption value="published">{t('statusPublished')}</NativeSelectOption>
                  <NativeSelectOption value="archived">{t('statusArchived')}</NativeSelectOption>
                </NativeSelect>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="hc-art-summary">{t('articleSummaryLabel')}</Label>
              <Input
                id="hc-art-summary"
                maxLength={HELP_CENTER_ARTICLE_SUMMARY_MAX}
                value={artSummary}
                onChange={(e) => setArtSummary(e.target.value)}
                placeholder={t('articleSummaryPlaceholder')}
                className="min-h-11"
              />
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor="hc-art-body">{t('articleBodyLabel')}</Label>
                <Tabs value={artTab} onValueChange={(v) => setArtTab(v as 'write' | 'preview')}>
                  <TabsList>
                    <TabsTrigger value="write">{t('tabWrite')}</TabsTrigger>
                    <TabsTrigger value="preview">{t('tabPreview')}</TabsTrigger>
                  </TabsList>
                </Tabs>
              </div>
              {artTab === 'write' ? (
                <Textarea
                  id="hc-art-body"
                  rows={10}
                  maxLength={HELP_CENTER_ARTICLE_BODY_MAX}
                  value={artBodyMd}
                  onChange={(e) => setArtBodyMd(e.target.value)}
                  placeholder={t('articleBodyPlaceholder')}
                  className="font-mono text-xs"
                />
              ) : (
                <div className="min-h-48 rounded-lg border border-border bg-muted/20 p-4">
                  {artBodyMd.trim() ? (
                    <Markdown text={artBodyMd} />
                  ) : (
                    <p className="text-sm text-muted-foreground">{t('previewEmpty')}</p>
                  )}
                </div>
              )}
            </div>

            {saveArticleMutation.error && <ErrorText>{errorMessage(saveArticleMutation.error)}</ErrorText>}

            <DialogFooter>
              <Button type="button" variant="outline" className="min-h-11" onClick={() => setArticleDialog(null)}>
                {tc('cancel')}
              </Button>
              <Button
                type="submit"
                className="min-h-11"
                loading={saveArticleMutation.isPending}
                disabled={!artTitle.trim()}
              >
                {t('articleSave')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Article Confirm Dialog */}
      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteTarget(null);
            deleteArticleMutation.reset();
          }
        }}
      >
        <DialogContent variant="destructive" closeLabel={tc('close')}>
          <DialogHeader>
            <DialogTitle>{t('articleDeleteConfirmTitle')}</DialogTitle>
            <DialogDescription>
              {t('articleDeleteConfirmBody', { title: deleteTarget?.title ?? '' })}
            </DialogDescription>
          </DialogHeader>
          {deleteArticleMutation.error && isStepUpRequired(deleteArticleMutation.error) ? (
            <StepUpPrompt
              action={t('articleDeleteConfirmButton')}
              onVerified={() => {
                if (deleteTarget) deleteArticleMutation.mutate(deleteTarget.id);
              }}
              onCancel={() => deleteArticleMutation.reset()}
            />
          ) : (
            <>
              {deleteArticleMutation.error && <ErrorText>{errorMessage(deleteArticleMutation.error)}</ErrorText>}
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={() => {
                    setDeleteTarget(null);
                    deleteArticleMutation.reset();
                  }}
                >
                  {tc('cancel')}
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  className="min-h-11"
                  loading={deleteArticleMutation.isPending}
                  onClick={() => deleteTarget && deleteArticleMutation.mutate(deleteTarget.id)}
                >
                  {t('articleDeleteConfirmButton')}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
