// Ludy Social home: what goes out next (an agenda by day), what waits for review, drafts, and what went out.
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { Link, Navigate, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { DropdownMenu, DropdownMenuContent, DropdownMenuLinkItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@ludy/ui/components/dropdown-menu';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { StickyActionBar } from '@ludy/ui/components/sticky-action-bar';
import { Tooltip, TooltipContent, TooltipTrigger } from '@ludy/ui/components/tooltip';
import { SOCIAL_IMAGE_TYPES, SOCIAL_VIDEO_TYPES } from '@ludy/kernel-contract';
import { AGENDA_STATUSES } from '@ludy/mod-social/contract';
import { cn } from '@ludy/ui/lib/utils';
import { DateInput } from '../components/date-input.tsx';
import { MediaTagEditor, TagFilter, Thumb, UploadProgressPanel, useLibrary, type LibraryItem } from '../components/social-media.tsx';
import { isUploadAborted, resolveSocialVideoMaxMb, type UploadProgress } from '../lib/social-upload.ts';
import { PEXELS_URL, StockCredit, StockPhotoSearch, pexelsHref, useStockPhotosEnabled } from '../components/social-stock-photos.tsx';
import { SocialBoard } from '../components/social-board.tsx';
import { OpenComments } from '../components/social-activity.tsx';
import { PostCommentInboxLinks, UnansweredComments, UnansweredProvider } from '../components/social-unanswered.tsx';
import { PostPerformanceProvider, SocialPostPerformancePreview } from '../components/social-post-performance-preview.tsx';
import { useChannelScope } from '../components/social-channel-access.tsx';
import { SocialCalendar } from '../components/social-calendar.tsx';
import { SavedViews } from '../components/social-saved-views.tsx';
import { InstagramGrid } from '../components/social-instagram-grid.tsx';
import { CampaignAndTagFilters, PostLabels, QuickTagPopover, useLabels, type SocialLabel } from '../components/social-labels.tsx';
import { isOverdue } from '../lib/social-assign.ts';
import { BulkBar } from '../components/social-bulk.tsx';
import { DraftsFromMediaPanel } from '../components/social-bulk-drafts.tsx';
import { DraftFromPhotoLink, useAiPhotos } from '../components/social-ai-photos.tsx';
import { DRAFTS_FROM_MEDIA_MAX, togglePick } from '../lib/social-bulk-drafts.ts';
import { PlanFromPosts } from '../components/social-plan-review.tsx';
import type { BulkAction } from '../lib/social-bulk.ts';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Empty, ErrorText, ListSkeleton, LoadError, PageHeader, RowsSkeleton } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient, uploadFiles } from '../lib/api.ts';
import { getConfig } from '../lib/auth.ts';
import { activeLabelIds, dayKey, dayRange, defaultSocialTab, isSocialScreen, parseSocialSearch, providerName, rememberSocialList, SOCIAL_STATUS_TABS, SOCIAL_VIEWS, tabOfView, variantStatusKey, variantTone, viewOfTab, type SocialSearch, type SocialTab, type SocialView } from '../lib/social.ts';
import { pollEvery, SAFETY_POLL_MS, useStreamLive } from '../lib/stream-hook.ts';

type Tab = SocialTab;
// Posts a list page shows; Load more asks for the next ones.
const PAGE = 50;
type ListTab = 'review' | 'attention' | 'drafts' | 'done' | 'archived';
type PostCursor = { updatedAt: string; postId: string };
const DAY = 86_400_000;
// The agenda lists what goes out in the next year, day by day.
const AGENDA_DAYS = 366;

type Post = Awaited<ReturnType<typeof orpc.social.posts.list.call>>[number];
type Variant = Post['variants'][number];

function excerpt(text: string, max = 160): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function ChannelChips({ post, names }: { post: Post; names: Map<string, string> }) {
  const t = useTranslations('social');
  return (
    <div className="flex flex-wrap gap-1.5">
      {post.variants
        .filter((v) => v.status !== 'cancelled')
        .map((v) => {
          // The channel's own name is on the chip (#3655): on a phone a title shows nothing, and two Pages of one network look alike.
          const channelName = names.get(v.connectionId);
          const badgeContent = (
            <span className="truncate">
              {channelName ? `${providerName(v.provider)} (${channelName})` : providerName(v.provider)} · {t(`status.${variantStatusKey(v)}`)}
            </span>
          );
          if (!channelName) {
            return (
              <Badge key={v.id} variant={variantTone(v)} className="max-w-full">
                {badgeContent}
              </Badge>
            );
          }
          return (
            <Tooltip key={v.id}>
              <TooltipTrigger render={<Badge variant={variantTone(v)} className="max-w-full" />}>
                {badgeContent}
              </TooltipTrigger>
              <TooltipContent>{channelName}</TooltipContent>
            </Tooltip>
          );
        })}
    </div>
  );
}

export function PostRow({
  post,
  slug,
  names,
  labels,
  right,
  canWrite = false,
}: {
  post: Post;
  slug: string;
  names: Map<string, string>;
  labels: readonly SocialLabel[];
  right?: string;
  canWrite?: boolean;
}) {
  const t = useTranslations('social');
  const label = excerpt(post.body, 60) || t('emptyText');
  return (
    <div className="flex flex-col gap-2 rounded-xl border bg-card px-4 py-3 transition-colors hover:border-ring/60 sm:flex-row sm:items-center sm:justify-between">
      <Link
        to="/$slug/social/$id"
        params={{ slug, id: post.id }}
        className="block min-w-0 flex-1 space-y-1.5 rounded-sm focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        <p className="line-clamp-2 text-sm [overflow-wrap:anywhere] text-foreground">{excerpt(post.body) || <span className="text-subtle-foreground">{t('emptyText')}</span>}</p>
        <ChannelChips post={post} names={names} />
        <PostLabels ids={post.labelIds} labels={labels} />
      </Link>
      <div className="flex min-w-0 max-w-full shrink-0 flex-wrap items-center gap-2 sm:justify-end">
        <SocialPostPerformancePreview post={post} slug={slug} names={names} mode="default" />
        <OpenComments count={post.openComments} />
        <UnansweredComments postId={post.id} />
        <PostCommentInboxLinks postId={post.id} slug={slug} names={names} />
        {isOverdue(post, Date.now()) && <Badge variant="destructive">{t('assign.overdue')}</Badge>}
        {right && <span className="text-xs text-subtle-foreground tabular-nums">{right}</span>}
        {canWrite && <QuickTagPopover postId={post.id} postLabel={label} labelIds={post.labelIds} labels={labels} canWrite={canWrite} />}
      </div>
    </div>
  );
}

// The posts that show an image.
function Usage({ fileId, slug }: { fileId: string; slug: string }) {
  const t = useTranslations('social');
  const f = useFormat();
  const usage = useQuery(orpc.social.media.usage.queryOptions({ input: { fileId } }));
  if (usage.isLoading) return <RowsSkeleton rows={2} />;
  if (usage.error) return <LoadError error={usage.error} refetch={usage.refetch} isFetching={usage.isFetching} />;
  if ((usage.data ?? []).length === 0) return <p className="text-xs text-subtle-foreground">{t('libraryUsageNone')}</p>;
  return (
    <ul className="space-y-2">
      {(usage.data ?? []).map((u) => (
        <li key={u.postId}>
          <Link to="/$slug/social/$id" params={{ slug, id: u.postId }} className="block rounded-lg border px-3 py-2 text-sm hover:border-ring/60">
            <span className="line-clamp-2 [overflow-wrap:anywhere] text-foreground">{u.excerpt || t('emptyText')}</span>
            <span className="text-xs text-subtle-foreground">{f.dateTime(u.updatedAt)}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

// The media library (S9): the org's post images, searchable by name and filtered by tag (#904), each with the posts
// that show it and its tags. Members archive files picked or opened, and restore them from the archived view (#1302).
function Library({ slug, canWrite }: { slug: string; canWrite: boolean }) {
  const t = useTranslations('social');
  const f = useFormat();
  const [search, setSearch] = useState('');
  const [tag, setTag] = useState<string | null>(null);
  const [archived, setArchived] = useState(false);
  const [archiveDone, setArchiveDone] = useState<string | null>(null);
  const [chosen, setOpen] = useState<LibraryItem | null>(null);
  // Files picked for drafts (#1080), in the order picked; the panel keeps the files it was opened with.
  const [picked, setPicked] = useState<LibraryItem[]>([]);
  const [drafting, setDrafting] = useState<{ key: number; files: LibraryItem[] } | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const uploadButton = useRef<HTMLButtonElement>(null);
  const draftsButton = useRef<HTMLButtonElement>(null);
  // Free photos from Pexels (#1106), for those who may add to the library, when the server offers them.
  const stockEnabled = useStockPhotosEnabled();
  // *Soạn bài từ ảnh này* (#1191) where the server's model reads images (#1196).
  const aiPhotos = useAiPhotos(canWrite && getConfig().aiEnabled === true);
  const [stock, setStock] = useState(false);
  const library = useLibrary(search, tag, true, false, archived);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => uploadAbortRef.current?.abort(), []);
  const upload = useMutation({
    mutationFn: async (files: File[]) => {
      const controller = new AbortController();
      uploadAbortRef.current = controller;
      try {
        return await uploadFiles(files, 'social', undefined, {
          onProgress: setUploadProgress,
          signal: controller.signal,
        });
      } finally {
        if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
        setUploadProgress(null);
      }
    },
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['social-library'] }),
  });
  const cancelUpload = () => {
    uploadAbortRef.current?.abort();
    setUploadProgress(null);
  };
  const maxVideoMb = resolveSocialVideoMaxMb(getConfig().socialVideoMaxBytes);
  // Archive the files picked or opened, or restore them in the archived view (#1302).
  const archiveFiles = useMutation({
    // restore travels with the call, so a view switched meanwhile cannot change what it does or what it reports.
    mutationFn: async ({ fileIds, restore }: { fileIds: string[]; restore: boolean }) =>
      restore ? (await client.social.media.restore({ fileIds })).restored.length : (await client.social.media.archive({ fileIds })).archived.length,
    onSuccess: (count, { restore }) => {
      setArchiveDone(t(restore ? 'libraryRestored' : 'libraryArchived', { count }));
      setPicked([]);
      setOpen(null);
      void queryClient.invalidateQueries({ queryKey: ['social-library'] });
    },
  });
  const showView = (next: boolean) => {
    setArchived(next);
    setPicked([]);
    setOpen(null);
    setDrafting(null);
    setArchiveDone(null);
    archiveFiles.reset();
  };
  const items = library.data?.pages.flatMap((p) => p.items) ?? [];
  // The chosen file as the list has it now (its tags may have changed), or as it was when it left the list.
  const open = chosen ? (items.find((i) => i.fileId === chosen.fileId) ?? chosen) : null;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t('librarySearch')} aria-label={t('librarySearch')} className="max-w-xs" />
        <NativeSelect aria-label={t('libraryView.label')} className="w-44" value={archived ? 'archived' : 'active'} onChange={(e) => showView(e.target.value === 'archived')}>
          <NativeSelectOption value="active">{t('libraryView.active')}</NativeSelectOption>
          <NativeSelectOption value="archived">{t('libraryView.archived')}</NativeSelectOption>
        </NativeSelect>
        {canWrite && !archived && (
          <>
            <input
              ref={picker}
              type="file"
              multiple
              accept={[...SOCIAL_IMAGE_TYPES, ...SOCIAL_VIDEO_TYPES].join(',')}
              className="hidden"
              onChange={(e) => {
                const files = [...(e.target.files ?? [])];
                e.target.value = '';
                if (files.length > 0) upload.mutate(files);
              }}
            />
            <Button ref={uploadButton} variant="outline" className="max-md:min-h-11" loading={upload.isPending} disabled={upload.isPending} onClick={() => picker.current?.click()}>
              {t('libraryUpload')}
            </Button>
            {stockEnabled && (
              <Button variant="ghost" className="max-md:min-h-11" aria-expanded={stock} onClick={() => setStock(!stock)}>
                {t(stock ? 'stock.close' : 'stock.open')}
              </Button>
            )}
          </>
        )}
      </div>
      {uploadProgress && <UploadProgressPanel progress={uploadProgress} onCancel={cancelUpload} />}
      {canWrite && !archived && stockEnabled && stock && <StockPhotoSearch />}
      <TagFilter value={tag} onChange={setTag} />
      <p className="text-xs text-subtle-foreground">
        {archived ? t('libraryArchivedHint') : `${t('libraryHint')} ${t('imagesHint', { max: String(maxVideoMb) })}`}
      </p>
      {canWrite && picked.length > 0 && (
        <StickyActionBar
          role="region"
          aria-label={t('bulkDrafts.picked', { count: picked.length })}
          className="rounded-xl border"
          status={
            <span className="flex flex-wrap items-center gap-2 text-foreground">
              <span className="tabular-nums">{t('bulkDrafts.picked', { count: picked.length })}</span>
              {!archived && picked.length >= DRAFTS_FROM_MEDIA_MAX && <span className="text-xs text-warning">{t('bulkDrafts.max', { max: DRAFTS_FROM_MEDIA_MAX })}</span>}
            </span>
          }
          actions={
            <>
              {!archived && (
                <Button ref={draftsButton} size="sm" aria-haspopup="dialog" onClick={() => setDrafting({ key: Date.now(), files: picked })}>
                  {t('bulkDrafts.open')}
                </Button>
              )}
              <Button size="sm" variant={archived ? 'default' : 'outline'} loading={archiveFiles.isPending} onClick={() => archiveFiles.mutate({ fileIds: picked.map((p) => p.fileId), restore: archived })}>
                {t(archived ? 'libraryRestorePicked' : 'libraryArchivePicked', { count: picked.length })}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setPicked([])}>
                {t('bulkDrafts.clear')}
              </Button>
            </>
          }
        />
      )}
      {archiveDone && (
        <p className="text-sm text-muted-foreground" role="status">
          {archiveDone}
        </p>
      )}
      {archiveFiles.error && <ErrorText>{errorMessage(archiveFiles.error)}</ErrorText>}
      {drafting && (
        <DraftsFromMediaPanel
          key={drafting.key}
          slug={slug}
          files={drafting.files}
          onClose={() => setDrafting(null)}
          onCreated={() => setPicked([])}
          returnTo={() => draftsButton.current ?? uploadButton.current}
        />
      )}
      {upload.error && !isUploadAborted(upload.error) && <ErrorText>{errorMessage(upload.error)}</ErrorText>}
      {library.isLoading ? (
        <ListSkeleton rows={3} />
      ) : library.error ? (
        <LoadError error={library.error} refetch={library.refetch} isFetching={library.isFetching} />
      ) : items.length === 0 ? (
        <Empty
          title={tag ? t('libraryNoTagMatch') : search.trim() ? t('libraryNoMatch') : archived ? t('libraryArchivedEmpty') : t('libraryEmpty')}
          action={
            canWrite && !archived && !tag && !search.trim() ? (
              <Button size="lg" loading={upload.isPending} onClick={() => picker.current?.click()}>
                {t('libraryAdd')}
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:grid-cols-5">
            {items.map((item, idx) => {
              const order = picked.findIndex((p) => p.fileId === item.fileId);
              return (
              <li key={item.fileId} className={cn('relative', idx >= 10 && '[content-visibility:auto] [contain-intrinsic-size:auto_14rem]')}>
                {canWrite && (
                  <span className="absolute top-3 left-3 z-10 flex items-center gap-1 rounded-md bg-card/90 px-1 py-0.5">
                    <Checkbox
                      checked={order >= 0}
                      disabled={order < 0 && picked.length >= DRAFTS_FROM_MEDIA_MAX}
                      aria-label={order >= 0 ? t('bulkDrafts.unpick', { name: item.filename }) : t('bulkDrafts.pick', { name: item.filename })}
                      onCheckedChange={() => {
                        const ids = togglePick(picked.map((p) => p.fileId), item.fileId);
                        setPicked(ids.map((id) => picked.find((p) => p.fileId === id) ?? item));
                      }}
                    />
                    {order >= 0 && <span className="text-xs font-medium text-foreground tabular-nums">{order + 1}</span>}
                  </span>
                )}
                <button
                  type="button"
                  aria-pressed={open?.fileId === item.fileId}
                  onClick={() => setOpen(open?.fileId === item.fileId ? null : item)}
                  className={cn(
                    'block w-full space-y-1.5 rounded-xl border bg-card p-2 text-left transition-colors hover:border-ring/60 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
                    (open?.fileId === item.fileId || order >= 0) && 'border-primary/60',
                  )}
                >
                  <Thumb fileId={item.fileId} alt={item.filename} mime={item.mime} durationMs={item.durationMs} className="aspect-square" />
                  <Tooltip>
                    <TooltipTrigger render={<span className="block truncate text-xs text-foreground" />}>
                      {item.filename}
                    </TooltipTrigger>
                    <TooltipContent>{item.filename}</TooltipContent>
                  </Tooltip>
                  <span className="block text-xs text-subtle-foreground tabular-nums">
                    {f.fileSize(item.sizeBytes)} · {item.usedIn > 0 ? t('libraryUsedIn', { count: String(item.usedIn) }) : t('libraryUnused')}
                  </span>
                  {item.tags.length > 0 && (
                    <Tooltip>
                      <TooltipTrigger render={<span className="block truncate text-xs text-muted-foreground" />}>
                        {item.tags.join(' · ')}
                      </TooltipTrigger>
                      <TooltipContent>{item.tags.join(', ')}</TooltipContent>
                    </Tooltip>
                  )}
                  {item.credit && (
                    <Tooltip>
                      <TooltipTrigger render={<span className="block truncate text-xs text-subtle-foreground" />}>
                        Pexels · {item.credit.photographer}
                      </TooltipTrigger>
                      <TooltipContent>{item.credit.photographer}</TooltipContent>
                    </Tooltip>
                  )}
                </button>
              </li>
              );
            })}
          </ul>
          {open && (
            <Card className="block h-fit space-y-3 p-4">
              <Thumb fileId={open.fileId} alt={open.filename} mime={open.mime} durationMs={open.durationMs} className="aspect-[4/3]" />
              <p className="text-sm font-medium [overflow-wrap:anywhere] text-foreground">{open.filename}</p>
              <p className="text-xs text-subtle-foreground">{f.dateTime(open.createdAt)}</p>
              {open.archivedAt && <p className="text-xs text-subtle-foreground">{t('libraryArchivedAt', { when: f.dateTime(open.archivedAt) })}</p>}
              {open.credit && (
                <div className="space-y-1">
                  <StockCredit photographer={open.credit.photographer} photographerUrl={open.credit.photographerUrl} className="text-sm text-muted-foreground" />
                  <a href={pexelsHref(open.credit.sourceUrl) ?? PEXELS_URL} target="_blank" rel="noopener noreferrer" className="text-xs text-link hover:underline">
                    {t('stock.viewOnPexels')}
                  </a>
                </div>
              )}
              {canWrite && aiPhotos && !open.archivedAt && <DraftFromPhotoLink slug={slug} item={open} />}
              {canWrite && (
                <div className="space-y-1">
                  <Button size="sm" variant="outline" loading={archiveFiles.isPending} onClick={() => archiveFiles.mutate({ fileIds: [open.fileId], restore: open.archivedAt !== null })}>
                    {t(open.archivedAt ? 'libraryRestore' : 'libraryArchive')}
                  </Button>
                  {!open.archivedAt && <p className="text-xs text-subtle-foreground">{t('libraryArchiveHint')}</p>}
                </div>
              )}
              <MediaTagEditor key={`${open.fileId}:${open.tags.join('\n')}`} fileId={open.fileId} tags={open.tags} canWrite={canWrite} />
              <p className="text-sm font-medium text-muted-foreground">{t('libraryUsageTitle')}</p>
              <Usage fileId={open.fileId} slug={slug} />

            </Card>
          )}
        </div>
      )}
      {library.hasNextPage && (
        <Button variant="ghost" size="sm" loading={library.isFetchingNextPage} onClick={() => void library.fetchNextPage()}>
          {t('libraryMore')}
        </Button>
      )}
    </div>
  );
}

export function Agenda({
  posts,
  slug,
  names,
  labels,
  picked,
  onPick,
  action,
  canWrite = false,
}: {
  posts: Post[];
  // The one action of an empty agenda (#3654).
  action?: ReactNode;
  slug: string;
  names: Map<string, string>;
  labels: readonly SocialLabel[];
  // The posts picked for a bulk move (#945), or null when the viewer may not move them; a line picks its whole post.
  picked: Set<string> | null;
  onPick: (next: Set<string>) => void;
  canWrite?: boolean;
}) {
  const t = useTranslations('social');
  const f = useFormat();
  // One line per variant going out, grouped by local day.
  const items = posts
    .flatMap((post) => post.variants.filter((v) => (AGENDA_STATUSES as readonly string[]).includes(v.status) && v.effectiveAt).map((v) => ({ post, v })))
    .sort((a, b) => Date.parse(a.v.effectiveAt as string) - Date.parse(b.v.effectiveAt as string));
  if (items.length === 0) return <Empty title={t('agendaEmpty')} hint={t('agendaEmptyHint')} action={action} />;
  const days = new Map<string, Array<{ post: Post; v: Variant }>>();
  for (const item of items) {
    const key = dayKey(item.v.effectiveAt as string);
    days.set(key, [...(days.get(key) ?? []), item]);
  }
  const shown = [...new Set(items.map((i) => i.post.id))];
  const toggle = (id: string) => {
    if (!picked) return;
    const next = new Set(picked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onPick(next);
  };
  return (
    <div className="space-y-6">
      {picked && (
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <Checkbox checked={shown.every((id) => picked.has(id))} onCheckedChange={(on) => onPick(on === true ? new Set(shown) : new Set())} />
          {t('bulk.selectAll')}
        </label>
      )}
      {[...days.entries()].map(([key, list]) => (
        <section key={key}>
          <h3 className="mb-2 text-sm font-medium text-muted-foreground">{f.date(key)}</h3>
          <div className="space-y-2">
            {list.map(({ post, v }) => (
              <div key={v.id} className="flex items-center gap-2">
                {picked && <Checkbox checked={picked.has(post.id)} onCheckedChange={() => toggle(post.id)} aria-label={t('bulk.select', { text: excerpt(post.body, 40) || t('emptyText') })} />}
                <div className="flex min-w-0 flex-1 items-start gap-2 rounded-xl border bg-card px-4 py-3 transition-colors hover:border-ring/60">
                  <Link
                    to="/$slug/social/$id"
                    params={{ slug, id: post.id }}
                    className="flex min-w-0 flex-1 items-start gap-4 outline-none focus-visible:underline"
                  >
                    <span className="w-14 shrink-0 pt-0.5 font-mono text-sm text-foreground tabular-nums">
                      {f.time(v.effectiveAt)}
                    </span>
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <p className="line-clamp-2 text-sm [overflow-wrap:anywhere] text-foreground">{excerpt(v.effective.body) || t('emptyText')}</p>
                      <div className="flex flex-wrap items-center gap-1.5 text-xs text-subtle-foreground">
                        <Badge variant="outline">{providerName(v.provider)}</Badge>
                        <span className="truncate">{names.get(v.connectionId)}</span>
                        {v.queueSlotAt && <span>· {t('fromQueue')}</span>}
                        {v.status !== 'scheduled' && <Badge variant={variantTone(v)}>{t(`status.${variantStatusKey(v)}`)}</Badge>}
                      </div>
                      <PostLabels ids={post.labelIds} labels={labels} />
                    </div>
                  </Link>
                  {canWrite && (
                    <QuickTagPopover
                      postId={post.id}
                      postLabel={excerpt(v.effective.body, 60) || t('emptyText')}
                      labelIds={post.labelIds}
                      labels={labels}
                      canWrite={canWrite}
                    />
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

// One line of the post figures, with the way to the report (#3658): the figures themselves are in Reports > Bài đăng.
function ReportLine({ slug }: { slug: string }) {
  const t = useTranslations('social');
  const totals = useQuery(orpc.social.metrics.totals.queryOptions({ input: { days: 30 } }));
  const data = totals.data;
  if (!data || data.posts === 0) return null;
  return (
    <p className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground" data-testid="report-line">
      <span>{t('reportLine', { days: 30, posts: data.posts, reach: data.metrics.reach ?? 0, reactions: data.metrics.reactions ?? 0 })}</span>
      <Link to="/$slug/reports" params={{ slug }} search={{ area: 'posts' }} className="text-link hover:underline">
        {t('reportOpen')}
      </Link>
    </p>
  );
}

// Clean Hootsuite-style onboarding card when 0 channels & 0 posts exist (#6957): one clear CTA, zero empty tabs or filters.
function SocialOnboardingCard({ slug, canConnect, showMemberNote }: { slug: string; canConnect: boolean; showMemberNote: boolean }) {
  const t = useTranslations('social');
  const steps = [
    {
      title: t('onboarding.stepComposeTitle'),
      hint: t('onboarding.stepComposeHint'),
      icon: <ProjectIcon name="edit" className="text-primary" />,
    },
    {
      title: t('onboarding.stepScheduleTitle'),
      hint: t('onboarding.stepScheduleHint'),
      icon: <ProjectIcon name="calendar" className="text-primary" />,
    },
    {
      title: t('onboarding.stepPublishTitle'),
      hint: t('onboarding.stepPublishHint'),
      icon: <NavIcon name="appSocial" className="text-primary" />,
    },
  ];
  const checkIcon = <ProjectIcon name="check" className="shrink-0 text-primary" />;
  return (
    <Card className="block space-y-6 p-6 sm:p-8" data-testid="social-onboarding-card">
      <div className="max-w-xl space-y-3">
        <h2 className="text-xl font-semibold tracking-tight text-foreground">{t('onboarding.headline')}</h2>
        <ul className="space-y-1.5 text-sm text-muted-foreground">
          <li className="flex items-center gap-2">
            {checkIcon}
            <span>{t('onboarding.trustApprove')}</span>
          </li>
          <li className="flex items-center gap-2">
            {checkIcon}
            <span>{t('onboarding.trustPlatforms')}</span>
          </li>
        </ul>
        <div className="pt-2">
          {canConnect ? (
            <Link to="/$slug/social/channels" params={{ slug }} className={cn(buttonVariants({ size: 'lg' }), 'max-md:min-h-11')}>
              {t('connectFirst')}
            </Link>
          ) : showMemberNote ? (
            <p className="text-sm text-muted-foreground">{t('noChannelsMember')}</p>
          ) : null}
        </div>
      </div>
      <div className="grid grid-cols-1 gap-3 border-t border-border pt-6 sm:grid-cols-3">
        {steps.map(({ icon, title, hint }) => (
          <div key={title} className="space-y-1.5 rounded-xl border border-border bg-muted/40 p-4">
            {icon}
            <p className="text-sm font-medium text-foreground">{title}</p>
            <p className="text-xs text-muted-foreground">{hint}</p>
          </div>
        ))}
      </div>
    </Card>
  );
}

// Drops empty filters, so the address shows only what is set.
const clean = (s: { [K in keyof SocialSearch]?: SocialSearch[K] | undefined }): SocialSearch =>
  Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && v.length === 0))) as SocialSearch;

export function SocialPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const t = useTranslations('social');
  const f = useFormat();
  const live = useStreamLive();
  const rawSearch = useSearch({ strict: false }) as Record<string, unknown>;
  const search: SocialSearch = useMemo(() => parseSocialSearch(rawSearch), [rawSearch]);
  const navigate = useNavigate();
  // The Review tab's count, whatever list is open.
  const review = useQuery({ ...orpc.social.posts.list.queryOptions({ input: { stage: 'review', limit: 200 } }), refetchInterval: pollEvery(live, 30_000, SAFETY_POLL_MS) });
  // Posts with a channel that failed, needs a person or waits on its channel (#579): their count on the tab.
  const attention = useQuery({ ...orpc.social.posts.list.queryOptions({ input: { stage: 'attention', limit: 200 } }), refetchInterval: pollEvery(live, 30_000, SAFETY_POLL_MS) });
  // With no tab in the address the page opens on what waits for a person (#3654): the posts in review, else the posts that
  // failed or need someone, else the schedule. Read once the two counts are in, then kept for the visit, so approving
  // the last post does not move the screen under the reviewer; the schedule tab is asked for by name in the address.
  const [landed, setLanded] = useState<Tab | null>(null);
  useEffect(() => {
    // Not while either count is still being read: a cached count from an earlier visit may be stale (a post just sent to review).
    if (landed !== null || review.isPending || attention.isPending || review.isFetching || attention.isFetching) return;
    setLanded(defaultSocialTab({ review: review.data?.length ?? 0, attention: attention.data?.length ?? 0 }));
  }, [landed, review.isPending, attention.isPending, review.isFetching, attention.isFetching, review.data, attention.data]);
  const resolving = !search.tab && landed === null;
  const tab: Tab = search.tab ?? landed ?? 'upcoming';
  // The posts' views (#3655): the status lists are one, the calendar and the board the others; the figures and the photo
  // library are screens of their own with a way back to the status list the visit came from.
  const screen = isSocialScreen(tab);
  const view: SocialView = viewOfTab(tab) ?? 'list';
  // The list, calendar or board the visit came from: the way back from a screen (#3655).
  const [lastStatus, setLastStatus] = useState<SocialTab>('upcoming');
  useEffect(() => {
    if (!isSocialScreen(tab)) setLastStatus(tab);
  }, [tab]);
  // Changes the address, so the back button and a shared link keep the list; replaces rather than piles up history.
  const setSearch = useCallback(
    (next: { [K in keyof SocialSearch]?: SocialSearch[K] | undefined }) => void navigate({ to: '/$slug/social', params: { slug }, search: (prev) => clean({ ...parseSocialSearch(prev as Record<string, unknown>), ...next }), replace: true }),
    [navigate, slug],
  );
  const setTab = (next: Tab) => setSearch({ tab: next });
  // The search box writes the address a moment after typing stops.
  const [text, setText] = useState(search.q ?? '');
  // The address changed from outside (back, a link, Clear): the box follows, unless it already says the same.
  useEffect(() => setText((now) => (now.trim() === (search.q ?? '') ? now : (search.q ?? ''))), [search.q]);
  useEffect(() => {
    const q = text.trim() || undefined;
    if (q === search.q) return;
    const timer = setTimeout(() => setSearch({ q }), 300);
    return () => clearTimeout(timer);
  }, [text, search.q, setSearch]);
  const activeLabels = activeLabelIds(search);
  const filters = {
    ...(search.channel ? { connectionId: search.channel } : {}),
    ...(activeLabels.length > 0 ? { labelIds: activeLabels } : {}),
    ...(search.q ? { search: search.q } : {}),
    ...(search.assignee ? { assignee: search.assignee } : {}),
    ...(search.author ? { author: search.author } : {}),
  };
  // The agenda window starts now; a new day does not need a reload to move it, a refetch does.
  const range = useMemo(() => {
    const from = new Date(Date.now() - DAY);
    return { from: from.toISOString(), to: new Date(from.getTime() + (AGENDA_DAYS + 1) * DAY).toISOString() };
  }, []);
  const channels = useQuery(orpc.channels.list.queryOptions({ input: {} }));
  // The channel filter offers a member limited to some channels (#1081) those only.
  const scope = useChannelScope();
  const labels = useLabels();
  const labelList = labels.data ?? [];
  const me = useQuery(orpc.me.get.queryOptions());
  const role = me.data?.orgs.find((o) => o.slug === slug)?.role;
  const canWrite = role === 'owner' || role === 'admin' || role === 'member';
  // Only owners and admins connect channels (#3651): a member is told whom to ask, with no button they cannot use.
  const canConnect = role === 'owner' || role === 'admin';
  const upcoming = useQuery({ ...orpc.social.posts.list.queryOptions({ input: { ...range, ...filters, limit: 200 } }), enabled: tab === 'upcoming' && !resolving, refetchInterval: pollEvery(live, 30_000, SAFETY_POLL_MS) });
  const listTab: ListTab | null = tab === 'review' || tab === 'attention' || tab === 'drafts' || tab === 'done' || tab === 'archived' ? tab : null;
  // The server filters and pages (#574); a page at a time, newest change first.
  const list = useInfiniteQuery({
    ...orpc.social.posts.list.infiniteOptions({
      // The board (#1022) is the same list without a stage: every post, in a column per status.
      // The Archived tab (#1299) lists the archived posts, whatever their stage; every other list leaves them out.
      input: (before: PostCursor | undefined) => ({
        ...(listTab === 'archived' ? { archived: true as const } : listTab ? { stage: listTab } : {}),
        ...filters,
        ...dayRange(search.from, search.to),
        limit: PAGE,
        ...(before ? { before } : {}),
      }),
      initialPageParam: undefined as PostCursor | undefined,
      getNextPageParam: (page: Post[]) => {
        const last = page.at(-1);
        return page.length === PAGE && last ? { updatedAt: last.updatedAt, postId: last.id } : undefined;
      },
    }),
    enabled: listTab !== null || tab === 'board',
    refetchInterval: pollEvery(live, 30_000, SAFETY_POLL_MS),
  });
  const names = new Map((channels.data ?? []).map((c) => [c.id, c.displayName]));
  const noChannels = channels.isSuccess && channels.data.length === 0;
  // Lightweight existence checks when 0 channels are connected (#6957): never hide existing drafts, done, or archived posts behind onboarding.
  const anyPosts = useQuery({ ...orpc.social.posts.list.queryOptions({ input: { limit: 1 } }), enabled: noChannels });
  const anyArchived = useQuery({ ...orpc.social.posts.list.queryOptions({ input: { archived: true as const, limit: 1 } }), enabled: noChannels });

  const rows = list.data?.pages.flat() ?? [];
  const reviewCount = review.data?.length ?? 0;
  const attentionCount = attention.data?.length ?? 0;
  const filtered = Boolean(search.channel || activeLabels.length > 0 || search.q || search.from || search.to || search.assignee || search.author);
  // The post filters (campaign, content tags, channel, search, mine) are the same in the lists, the board and the calendar (#1022, #10271): one
  // state, in the address. The metrics take the label only; the calendar's own month or week is its date range.
  const postFilters = tab === 'upcoming' || listTab !== null || tab === 'board' || tab === 'calendar';
  const labelFilter = postFilters && (labelList.length > 0 || activeLabels.length > 0);
  // Posts picked for a bulk action (#635), in the list on screen; a new tab or filter starts afresh.
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const tagsKey = search.tags?.join(',') ?? '';
  useEffect(() => setPicked(new Set()), [tab, search.channel, search.label, search.campaign, tagsKey, search.q, search.from, search.to, search.assignee, search.author]);
  const canDecide = role === 'owner' || role === 'admin';
  // Kept for the way back from a post (#3656): the tab and filters on screen, once the tab is settled.
  const addressNow = JSON.stringify({ ...search, tab });
  useEffect(() => {
    if (!resolving) rememberSocialList(slug, JSON.parse(addressNow) as SocialSearch);
  }, [addressNow, resolving, slug]);
  // The one action of an empty list (#3654, #6957): write a post when channels exist; never repeat a second
  // Connect button below when the top notice bar already offers it.
  const postAction = (first: boolean): ReactNode =>
    !canWrite || noChannels ? undefined : (
      <Link to="/$slug/social/new" params={{ slug }} className={cn(buttonVariants({ size: 'lg' }), 'max-md:min-h-11')}>
        {t(first ? 'composeFirst' : 'compose')}
      </Link>
    );
  const clearFilters = () => {
    setText('');
    setSearch({ channel: undefined, label: undefined, campaign: undefined, tags: undefined, q: undefined, from: undefined, to: undefined, assignee: undefined, author: undefined });
  };
  // Moving by days or hours (#945) is for owners and admins, like a single reschedule; the agenda offers only that.
  // Members and above send drafts to review in bulk on the Drafts and Attention lists (#1178); owners and admins publish
  // the failed channels there again (#1456).
  const bulkActions: readonly BulkAction[] = !canWrite
    ? []
    : listTab === 'review'
      ? canDecide ? ['approve', 'move', 'cancel', 'archive'] : ['cancel', 'archive']
      : listTab === 'drafts'
        ? canDecide ? ['submit', 'queue', 'move', 'cancel', 'archive'] : ['submit', 'cancel', 'archive']
        : listTab === 'attention'
          ? canDecide ? ['retry', 'submit', 'move', 'cancel', 'archive'] : ['submit', 'cancel', 'archive']
          : [];
  // Labels and the assignee on many posts at once (#1057), find and replace (#1144) and a channel added (#1178), for
  // members and above, in the lists, the board and the calendar. So are copies moved by days or weeks (#1192), which the
  // Done list offers too: last week's published set is what gets copied.
  const editActions: readonly BulkAction[] = canWrite ? ['labels', 'assign', 'replace', 'addChannel', 'duplicate'] : [];
  // The channels a member may add to posts: live, and theirs (#1081).
  const channelOptions = (channels.data ?? []).filter((c) => c.status !== 'revoked' && scope.allows(c.id)).map((c) => ({ id: c.id, name: `${c.displayName} · ${providerName(c.provider)}` }));
  // Archived posts (#1299) are only brought back from their tab; a member's own posts, an owner's or admin's any (the
  // server leaves the others out and says why).
  const listActions: readonly BulkAction[] = !canWrite
    ? []
    : listTab === 'archived'
      ? ['restore']
      : bulkActions.length > 0
        ? [...bulkActions, ...editActions]
        : listTab === 'done'
          ? ['labels', 'duplicate', 'archive']
          : [];
  const boardActions: readonly BulkAction[] = editActions.length > 0 ? [...editActions, 'archive'] : [];
  const agendaActions: readonly BulkAction[] = [...(canDecide ? (['move'] as const) : []), ...editActions];
  // The members, for the bulk bar's assignee and the whose-posts filters (#1300), which every role may use.
  const org = useQuery({ ...orpc.org.get.queryOptions(), enabled: role !== undefined });
  const members = (org.data?.members ?? []).map((m) => ({ userId: m.userId, name: m.displayName ?? m.email }));
  const myId = me.data?.userId;
  // A whose-posts filter: anyone, the viewer, or a member; a link naming someone not in the list still shows it.
  const memberFilter = (key: 'assignee' | 'author') => {
    // The viewer's own id (a link someone else sent) is "me", never a former member.
    const value = search[key] !== undefined && search[key] === myId ? 'me' : search[key];
    const others = members.filter((m) => m.userId !== myId);
    return (
      <label className="text-xs">
        <span className="text-subtle-foreground">{t(`filters.${key}`)}</span>
        <NativeSelect className="mt-1 w-48" value={value ?? ''} onChange={(e) => setSearch({ [key]: e.target.value || undefined })}>
          <NativeSelectOption value="">{t('filters.anyone')}</NativeSelectOption>
          <NativeSelectOption value="me">{t('filters.me')}</NativeSelectOption>
          {others.map((m) => (
            <NativeSelectOption key={m.userId} value={m.userId}>
              {m.name}
            </NativeSelectOption>
          ))}
          {value && value !== 'me' && !others.some((m) => m.userId === value) && <NativeSelectOption value={value}>{t('filters.formerMember')}</NativeSelectOption>}
        </NativeSelect>
      </label>
    );
  };
  const toggle = (id: string) => setPicked((now) => { const next = new Set(now); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const excerptOf = (postId: string) => excerpt((rows.find((p) => p.id === postId) ?? upcoming.data?.find((p) => p.id === postId))?.body ?? '', 60) || t('emptyText');
  const channelName = (connectionId: string) => names.get(connectionId) ?? t('bulk.move.channelGone');

  const checkingOnboarding = noChannels && !search.tab && !filtered && (anyPosts.isLoading || anyArchived.isLoading);
  const showOnboarding =
    noChannels &&
    !search.tab &&
    !resolving &&
    !filtered &&
    !screen &&
    !upcoming.isLoading &&
    !upcoming.error &&
    !list.isLoading &&
    !list.error &&
    !anyPosts.isLoading &&
    !anyPosts.error &&
    !anyArchived.isLoading &&
    !anyArchived.error &&
    (anyPosts.data?.length ?? 0) === 0 &&
    (anyArchived.data?.length ?? 0) === 0 &&
    (upcoming.data?.length ?? 0) === 0 &&
    reviewCount === 0 &&
    attentionCount === 0 &&
    rows.length === 0;

  // The figures are in Reports > Bài đăng (#3658); an old link to the Số liệu screen opens there, with its label.
  const metricsLabel = search.label ?? search.campaign ?? search.tags?.[0];
  if (tab === 'metrics') return <Navigate to="/$slug/reports" params={{ slug }} search={{ area: 'posts', ...(metricsLabel ? { label: metricsLabel } : {}) }} replace />;

  return (
    <>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <>
            {/* One main action and one menu (#3655): the tools and settings are not equal to writing a post. */}
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button variant="outline" size="lg" className="max-md:min-h-11" />}>
                {t('tools.open')}
                <NavIcon name="expand" className="text-muted-foreground" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                {canWrite && !noChannels && (
                  <DropdownMenuLinkItem render={<Link to="/$slug/social/import" params={{ slug }} />}>{t('import.open')}</DropdownMenuLinkItem>
                )}
                <DropdownMenuLinkItem render={<Link to="/$slug/social" params={{ slug }} search={(prev) => clean({ ...parseSocialSearch(prev as Record<string, unknown>), tab: 'library' })} />}>{t('tabs.library')}</DropdownMenuLinkItem>
                <DropdownMenuLinkItem render={<Link to="/$slug/social/listening" params={{ slug }} />}>{t('listening.navLabel')}</DropdownMenuLinkItem>
                {canWrite && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuLinkItem render={<Link to="/$slug/social/snippets" params={{ slug }} />}>{t('snippets.title')}</DropdownMenuLinkItem>
                    <DropdownMenuLinkItem render={<Link to="/$slug/social/labels" params={{ slug }} />}>{t('labels.title')}</DropdownMenuLinkItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            {canWrite && !noChannels && (
              <Link to="/$slug/social/new" params={{ slug }} className={cn(buttonVariants({ size: 'lg' }), 'max-md:min-h-11')}>
                {t('compose')}
              </Link>
            )}
          </>
        }
      />
      {noChannels && !showOnboarding && !checkingOnboarding && (
        <Card className="mb-6 flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="text-sm font-medium text-foreground">{t('noChannelsTitle')}</p>
            <p className="mt-0.5 text-sm text-muted-foreground">{t(role !== undefined && !canConnect ? 'noChannelsMember' : 'noChannelsHint')}</p>
          </div>
          {canConnect && (
            <Link to="/$slug/social/channels" params={{ slug }} className={cn(buttonVariants({ size: 'lg' }), 'shrink-0 max-md:min-h-11')}>
              {t('connectFirst')}
            </Link>
          )}
        </Card>
      )}
      {!resolving && !noChannels && tab !== 'library' && <ReportLine slug={slug} />}
      {resolving || checkingOnboarding ? (
        <ListSkeleton rows={3} />
      ) : showOnboarding ? (
        <SocialOnboardingCard slug={slug} canConnect={canConnect} showMemberNote={role !== undefined && !canConnect} />
      ) : (
      <Tabs className="gap-4" value={tab} onValueChange={(value) => setTab(value as Tab)}>
        {screen ? (
          // The figures and the photo library are screens of their own (#3655): a way back, then the screen.
          <div className="flex flex-wrap items-center gap-3">
            <Link to="/$slug/social" params={{ slug }} search={(prev) => clean({ ...parseSocialSearch(prev as Record<string, unknown>), tab: lastStatus })} className={buttonVariants({ variant: 'ghost' })}>
              {t('screenBack')}
            </Link>
            <h2 className="text-base font-semibold text-foreground">{t(`tabs.${tab}`)}</h2>
          </div>
        ) : (
          <>
            {/* The status lists, and beside them how to look at the posts: a list, the calendar or the board (#3655). Six
                tabs and three views, not ten tabs. The tabs wrap at phone width so the page never scrolls sideways (#1043);
                the active tab's underline sits at the foot of its own tab (#1230). */}
            <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2 border-b">
              <div className="max-md:w-full md:scroll-fade-x md:min-w-0 md:flex-1 md:overflow-x-auto md:[scroll-padding-inline:0.75rem]">
                <TabsList variant="line" className="flex-wrap justify-start gap-y-2 md:min-w-max md:flex-nowrap md:gap-y-0 group-data-horizontal/tabs:h-auto">
                  {SOCIAL_STATUS_TABS.map((id) => (
                    <TabsTrigger key={id} value={id} className="h-8 flex-none px-3 whitespace-nowrap max-md:min-h-11 group-data-horizontal/tabs:after:bottom-0">
                      {t(`tabs.${id}`)}
                      {id === 'review' && reviewCount > 0 && <span className="ml-1.5 rounded-full bg-primary px-1.5 text-xs text-primary-foreground tabular-nums">{reviewCount}</span>}
                      {id === 'attention' && attentionCount > 0 && <span className="ml-1.5 rounded-full bg-destructive px-1.5 text-xs text-primary-foreground tabular-nums">{attentionCount}</span>}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </div>
              <SegmentedControl value={view} onValueChange={(next) => setTab(tabOfView(next as SocialView, lastStatus))} size="sm" className="mb-1 shrink-0" aria-label={t('postViews.label')}>
                {SOCIAL_VIEWS.map((v) => (
                  <SegmentedControlItem key={v} value={v}>
                    {t(`postViews.${v}`)}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            </div>
          </>
        )}
        {(postFilters || labelFilter) && (
          <FilterBar
            search={
              postFilters ? (
                <label className="min-w-48 flex-1 text-xs sm:max-w-80">
                  <span className="text-subtle-foreground">{t('filters.search')}</span>
                  <Input type="search" className="mt-1" value={text} placeholder={t('filters.searchPlaceholder')} onChange={(e) => setText(e.target.value)} />
                </label>
              ) : undefined
            }
            filters={
              <>
                {labelFilter && (
                  <CampaignAndTagFilters
                    labels={labelList}
                    campaign={search.campaign}
                    tags={search.tags}
                    legacyLabel={search.label}
                    onChange={setSearch}
                  />
                )}
                {postFilters && (
                  <>
                    <label className="text-xs">
                      <span className="text-subtle-foreground">{t('filters.channel')}</span>
                      <NativeSelect className="mt-1 w-56" value={search.channel ?? ''} onChange={(e) => setSearch({ channel: e.target.value || undefined })}>
                        <NativeSelectOption value="">{t('filters.allChannels')}</NativeSelectOption>
                        {(channels.data ?? []).filter((c) => scope.allows(c.id)).map((c) => (
                          <NativeSelectOption key={c.id} value={c.id}>
                            {c.displayName} · {providerName(c.provider)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </label>
                    {(listTab === 'review' || listTab === 'done' || tab === 'board') && (
                      <>
                        <label className="text-xs">
                          <span className="text-subtle-foreground">{t('filters.from')}</span>
                          <DateInput aria-label={t('filters.from')} className="mt-1 w-44" value={search.from ?? ''} onChange={(from) => setSearch({ from: from || undefined })} />
                        </label>
                        <label className="text-xs">
                          <span className="text-subtle-foreground">{t('filters.to')}</span>
                          <DateInput aria-label={t('filters.to')} className="mt-1 w-44" value={search.to ?? ''} onChange={(to) => setSearch({ to: to || undefined })} />
                        </label>
                      </>
                    )}
                    {/* Whose posts matters from two members on (#3655); a link that names someone still shows the filter. */}
                    {(members.length >= 2 || Boolean(search.assignee || search.author)) && (
                      <>
                        {memberFilter('assignee')}
                        {memberFilter('author')}
                      </>
                    )}
                  </>
                )}
              </>
            }
            hasActiveFilters={postFilters ? filtered : activeLabels.length > 0}
            onClearAll={clearFilters}
            clearLabel={t('filters.clear')}
          />
        )}
        {/* Named filters, private or shared with the team (#1300), applied in one click, the address takes them. Offered after
            the filters, and "save" only while one is set (#3655). */}
        {postFilters && (
          <SavedViews
            // The tab on screen, which the address may not name (#3654): a view saved here keeps it.
            search={{ ...search, tab }}
            members={members}
            canShare={canWrite}
            canSave={filtered || (tab === 'calendar' && Boolean(search.view))}
            onApply={(next) => void navigate({ to: '/$slug/social', params: { slug }, search: { tab: 'upcoming' as const, ...next }, replace: true })}
          />
        )}
        <TabsContent value="upcoming">
          {upcoming.isLoading ? (
            <RowsSkeleton rows={4} />
          ) : upcoming.error ? (
            <LoadError error={upcoming.error} refetch={upcoming.refetch} isFetching={upcoming.isFetching} />
          ) : (
            <Agenda posts={upcoming.data ?? []} slug={slug} names={names} labels={labelList} picked={agendaActions.length > 0 ? picked : null} onPick={setPicked} action={postAction(false)} canWrite={canWrite} />
          )}
          {agendaActions.length > 0 && (
            <BulkBar
              posts={(upcoming.data ?? []).filter((p) => picked.has(p.id))}
              actions={agendaActions}
              canDecide={canDecide}
              excerptOf={excerptOf}
              channelName={channelName}
              labelOptions={labelList}
              members={members}
              channelOptions={channelOptions}
              findHint={search.q}
              onClear={() => setPicked(new Set())}
            />
          )}
        </TabsContent>
        <TabsContent value="calendar">
          {tab === 'calendar' && (
            <div className="space-y-4">
              <SocialCalendar
                slug={slug}
                names={names}
                canDecide={role === 'owner' || role === 'admin'}
                canWrite={canWrite}
                filters={filters}
                period={{ view: search.view, date: search.date }}
                onPeriod={(next) => setSearch(next)}
                bulk={
                  editActions.length > 0
                    ? (selected, clear) => (
                        <BulkBar
                          posts={selected}
                          actions={editActions}
                          canDecide={canDecide}
                          excerptOf={(postId) => excerpt(selected.find((p) => p.id === postId)?.body ?? '', 60) || t('emptyText')}
                          channelName={channelName}
                          labelOptions={labelList}
                          members={members}
                          channelOptions={channelOptions}
                          findHint={search.q}
                          onClear={clear}
                        />
                      )
                    : undefined
                }
              />
              <InstagramGrid slug={slug} channels={(channels.data ?? []).filter((c) => c.provider === 'instagram' && c.status !== 'revoked')} canDecide={role === 'owner' || role === 'admin'} />
            </div>
          )}
        </TabsContent>
        <TabsContent value="board">
          {tab === 'board' && (
            <>
              {list.isLoading ? (
                <ListSkeleton rows={3} />
              ) : list.error && rows.length === 0 ? (
                <LoadError error={list.error} refetch={list.refetch} isFetching={list.isFetching} />
              ) : (
                <>
                  <SocialBoard
                    posts={rows}
                    slug={slug}
                    names={names}
                    labels={labelList}
                    canWrite={canWrite}
                    canDecide={canDecide}
                    picked={editActions.length > 0 ? picked : null}
                    onPick={setPicked}
                    connectionId={filters.connectionId}
                  />
                  {boardActions.length > 0 && (
                    <BulkBar
                      posts={rows.filter((p) => picked.has(p.id))}
                      actions={boardActions}
                      canDecide={canDecide}
                      excerptOf={excerptOf}
                      channelName={channelName}
                      labelOptions={labelList}
                      members={members}
                      channelOptions={channelOptions}
                      findHint={search.q}
                      onClear={() => setPicked(new Set())}
                    />
                  )}
                </>
              )}
              {list.hasNextPage && (
                <div className="mt-4 flex justify-center">
                  <Button variant="outline" onClick={() => void list.fetchNextPage()} loading={list.isFetchingNextPage}>
                    {t('filters.loadMore')}
                  </Button>
                </div>
              )}
            </>
          )}
        </TabsContent>
        <TabsContent value="library">{tab === 'library' && <Library slug={slug} canWrite={canWrite} />}</TabsContent>
        {(['review', 'attention', 'drafts', 'done', 'archived'] as const).map((id) => (
          <TabsContent key={id} value={id}>
            {tab === id && (
              <>
                {listActions.length > 0 && canDecide && (id === 'review' || id === 'drafts') && (
                  <div className="mb-2">
                    {/* One client review link for the posts selected (#902). */}
                    <PlanFromPosts postIds={rows.filter((p) => picked.has(p.id)).map((p) => p.id)} />
                  </div>
                )}
                {list.isLoading ? (
                  <RowsSkeleton rows={4} />
                ) : list.error && rows.length === 0 ? (
                  <LoadError error={list.error} refetch={list.refetch} isFetching={list.isFetching} />
                ) : rows.length === 0 ? (
                  <Empty
                    title={filtered ? t('filters.noMatch') : t(`empty.${id}`)}
                    action={
                      filtered ? (
                        <Button size="lg" onClick={clearFilters}>
                          {t('filters.clear')}
                        </Button>
                      ) : id === 'attention' ? (
                        <Button size="lg" onClick={() => setTab('upcoming')}>
                          {t('seeSchedule')}
                        </Button>
                      ) : id === 'archived' ? (
                        <Button size="lg" onClick={() => setTab('done')}>
                          {t('seePublished')}
                        </Button>
                      ) : (
                        postAction(id === 'done')
                      )
                    }
                  />
                ) : (
                  <UnansweredProvider posts={rows} includeTotal>
                  <PostPerformanceProvider slug={slug} posts={rows}>
                  <div className="space-y-2">
                    {listActions.length > 0 && (
                      <>
                        <label className="flex items-center gap-2 text-xs text-muted-foreground">
                          <Checkbox
                            checked={rows.length > 0 && rows.every((p) => picked.has(p.id))}
                            onCheckedChange={(on) => setPicked(on === true ? new Set(rows.map((p) => p.id)) : new Set())}
                          />
                          {t('bulk.selectAll')}
                        </label>
                      </>
                    )}
                    {rows.map((post) => (
                      <div key={post.id} className="flex items-center gap-2">
                        {listActions.length > 0 && <Checkbox checked={picked.has(post.id)} onCheckedChange={() => toggle(post.id)} aria-label={t('bulk.select', { text: excerpt(post.body, 40) || t('emptyText') })} />}
                        <div className="min-w-0 flex-1">
                          <PostRow post={post} slug={slug} names={names} labels={labelList} canWrite={canWrite} right={id === 'archived' && post.archivedAt ? t('archivedAt', { when: f.dateTime(post.archivedAt) }) : f.dateTime(post.updatedAt)} />
                        </div>
                      </div>
                    ))}
                  </div>
                  </PostPerformanceProvider>
                  </UnansweredProvider>
                )}
                {list.hasNextPage && (
                  <div className="mt-4 flex justify-center">
                    <Button variant="outline" onClick={() => void list.fetchNextPage()} loading={list.isFetchingNextPage}>
                      {t('filters.loadMore')}
                    </Button>
                  </div>
                )}
                {listActions.length > 0 && (
                  <BulkBar
                    posts={rows.filter((p) => picked.has(p.id))}
                    actions={listActions}
                    canDecide={canDecide}
                    excerptOf={excerptOf}
                    channelName={channelName}
                    labelOptions={labelList}
                    members={members}
                    channelOptions={channelOptions}
                    findHint={search.q}
                    onClear={() => setPicked(new Set())}
                  />
                )}
              </>
            )}
          </TabsContent>
        ))}
      </Tabs>
      )}
    </>
  );
}
