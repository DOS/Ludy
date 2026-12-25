// The org's link-in-bio page (#707): one page at PUBLIC_URL/b/<slug> for an Instagram or TikTok bio, with a title, an
// about, an avatar from the media library, up to 12 buttons and the recent image posts. Owners and admins edit it with
// a preview beside the form; everyone sees its address and the clicks of the last 30 days.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Textarea } from '@ludy/ui/components/textarea';
import { MediaField, Thumb, type MediaItem } from '../components/social-media.tsx';
import { ErrorText, PageHeader, Spinner } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { bioUrl, slugFrom } from '../lib/social-bio.ts';
import { landingPageUrl } from '../lib/social-landing-pages.ts';

type Page = NonNullable<Awaited<ReturnType<typeof client.social.bio.get>>>;
type Draft = { slug: string; title: string; about: string; avatar: MediaItem[]; buttons: { label: string; url: string }[]; showPosts: boolean; published: boolean; inquiryEnabled: boolean; webChatEnabled: boolean };

const draftOf = (p: Page | null, orgName: string): Draft =>
  p
    ? { slug: p.slug, title: p.title, about: p.about ?? '', avatar: p.avatarFileId ? [{ fileId: p.avatarFileId, altText: '', mime: 'image/jpeg', sizeBytes: 0 }] : [], buttons: p.buttons, showPosts: p.showPosts, published: p.published, inquiryEnabled: p.inquiryEnabled, webChatEnabled: p.webChatEnabled }
    : { slug: slugFrom(orgName), title: orgName, about: '', avatar: [], buttons: [{ label: '', url: '' }], showPosts: true, published: false, inquiryEnabled: false, webChatEnabled: true };

function Preview({ d }: { d: Draft }) {
  const t = useTranslations('social.bio');
  return (
    <div className="mx-auto w-full max-w-xs space-y-2 rounded-xl border bg-background p-4 text-center" aria-label={t('preview')}>
      {d.avatar[0] && <Thumb fileId={d.avatar[0].fileId} alt="" className="mx-auto size-16 rounded-full" />}
      <p className="text-base font-semibold text-foreground">{d.title || t('titlePlaceholder')}</p>
      {d.about && <p className="text-xs whitespace-pre-line text-muted-foreground">{d.about}</p>}
      {d.buttons
        .filter((b) => b.label.trim())
        .map((b, i) => (
          <span key={i} className="block rounded-xl border px-3 py-2 text-sm font-medium text-foreground">
            {b.label}
          </span>
        ))}
      {d.showPosts && <p className="text-xs text-subtle-foreground">{t('postsPreview')}</p>}
      {d.inquiryEnabled && <p className="rounded-lg border px-3 py-2 text-xs text-muted-foreground">{t('inquiryPreview')}</p>}
    </div>
  );
}

function Clicks({ page }: { page: Page }) {
  const t = useTranslations('social.bio');
  const f = useFormat();
  const buttons = page.buttons.map((b, i) => ({ label: b.label, clicks: page.clicks[`button:${i}`] ?? 0 }));
  const posts = Object.entries(page.clicks)
    .filter(([k]) => k.startsWith('post:'))
    .reduce((sum, [, n]) => sum + n, 0);
  return (
    <div className="space-y-2 border-t border-border pt-3" data-testid="bio-clicks">
      <p className="text-sm font-medium text-foreground">{t('clicksTitle')}</p>
      <ul className="space-y-1 text-sm">
        {buttons.map((b, i) => (
          <li key={i} className="flex justify-between gap-2">
            <span className="truncate text-foreground">{b.label}</span>
            <span className="text-subtle-foreground tabular-nums">{f.number(b.clicks)}</span>
          </li>
        ))}
        <li className="flex justify-between gap-2">
          <span className="text-foreground">{t('postClicks')}</span>
          <span className="text-subtle-foreground tabular-nums">{f.number(posts)}</span>
        </li>
      </ul>
    </div>
  );
}

function Editor({
  page,
  orgName,
  orgMatchesSlug,
  canManage,
  tab,
  onTabChange,
}: {
  page: Page | null;
  orgName: string;
  orgMatchesSlug: boolean;
  canManage: boolean;
  tab: 'content' | 'settings';
  onTabChange: (tab: 'content' | 'settings') => void;
}) {
  const t = useTranslations('social.bio');
  const [d, setD] = useState<Draft>(() => draftOf(page, orgName));
  const [selectedLandingSlug, setSelectedLandingSlug] = useState('');
  const landingPagesQuery = useQuery({
    ...orpc.social.landingPages.list.queryOptions({ input: {} }),
    enabled: canManage && orgMatchesSlug,
    retry: false,
  });
  const publishedLandingPages = (landingPagesQuery.data?.pages ?? []).filter((p) => p.status === 'published');
  const save = useMutation({
    mutationFn: () =>
      client.social.bio.save({
        slug: d.slug.trim().toLowerCase(),
        title: d.title.trim(),
        about: d.about.trim() || null,
        avatarFileId: d.avatar[0]?.fileId ?? null,
        buttons: d.buttons.filter((b) => b.label.trim() || b.url.trim()).map((b) => ({ label: b.label.trim(), url: b.url.trim() })),
        showPosts: d.showPosts,
        published: d.published,
        inquiryEnabled: d.inquiryEnabled,
        webChatEnabled: d.webChatEnabled,
      }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: orpc.social.bio.key() }),
  });
  const setButton = (i: number, next: Partial<Draft['buttons'][number]>) => setD({ ...d, buttons: d.buttons.map((b, j) => (j === i ? { ...b, ...next } : b)) });
  const off = !canManage || save.isPending;
  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_20rem]">
      <Card className="block space-y-4 p-4">
        <Tabs value={tab} onValueChange={(v) => onTabChange(v as 'content' | 'settings')} className="gap-4">
          <TabsList variant="line" className="w-full justify-start border-b border-border">
            <TabsTrigger value="content" className="flex-none px-3 max-md:min-h-11">
              {t('tabContent')}
            </TabsTrigger>
            <TabsTrigger value="settings" className="flex-none px-3 max-md:min-h-11">
              {t('tabSettings')}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="content" keepMounted className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="bio-title">{t('title')}</Label>
              <Input id="bio-title" value={d.title} maxLength={100} disabled={off} placeholder={t('titlePlaceholder')} onChange={(e) => setD({ ...d, title: e.target.value })} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="bio-about">{t('about')}</Label>
              <Textarea id="bio-about" value={d.about} maxLength={300} rows={2} disabled={off} onChange={(e) => setD({ ...d, about: e.target.value })} />
            </div>
            <div className="space-y-1.5">
              <p className="text-sm font-medium text-foreground">{t('avatar')}</p>
              <MediaField media={d.avatar} disabled={off} onChange={(media) => setD({ ...d, avatar: media.filter((m) => m.mime.startsWith('image/')).slice(-1) })} />
            </div>
            <div className="space-y-2">
              <p className="text-sm font-medium text-foreground">{t('buttons')}</p>
              {d.buttons.map((b, i) => (
                <div key={i} className="flex flex-wrap gap-1.5">
                  <Input aria-label={t('buttonLabel', { n: String(i + 1) })} placeholder={t('buttonLabel', { n: String(i + 1) })} value={b.label} maxLength={60} disabled={off} className="w-40" onChange={(e) => setButton(i, { label: e.target.value })} />
                  <Input aria-label={t('buttonUrl', { n: String(i + 1) })} placeholder="https://" type="url" value={b.url} maxLength={2000} disabled={off} className="min-w-48 flex-1" onChange={(e) => setButton(i, { url: e.target.value })} />
                  <Button type="button" size="sm" variant="ghost" className="max-md:min-h-11" disabled={off} onClick={() => setD({ ...d, buttons: d.buttons.filter((_, j) => j !== i) })}>
                    {t('remove')}
                  </Button>
                </div>
              ))}
              {d.buttons.length < 12 && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" disabled={off} onClick={() => setD({ ...d, buttons: [...d.buttons, { label: '', url: '' }] })}>
                    {t('addButton')}
                  </Button>
                  {canManage && publishedLandingPages.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5" data-testid="bio-landing-page-picker">
                      <NativeSelect
                        size="sm"
                        className="max-md:min-h-11"
                        aria-label={t('landingPagePickerLabel')}
                        disabled={off}
                        value={selectedLandingSlug}
                        onChange={(e) => setSelectedLandingSlug(e.target.value)}
                      >
                        <NativeSelectOption value="">{t('landingPagePickerPlaceholder')}</NativeSelectOption>
                        {publishedLandingPages.map((lp) => (
                          <NativeSelectOption key={lp.id} value={lp.slug}>
                            {lp.title} (/p/{lp.slug})
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="max-md:min-h-11"
                        disabled={off || !selectedLandingSlug}
                        data-testid="bio-add-landing-page-btn"
                        onClick={() => {
                          const target = publishedLandingPages.find((lp) => lp.slug === selectedLandingSlug);
                          if (!target) return;
                          const nextBtn = { label: target.title.slice(0, 60), url: landingPageUrl(target.slug) };
                          setD((prev) => {
                            const onlyEmpty = prev.buttons.length === 1 && !prev.buttons[0]?.label.trim() && !prev.buttons[0]?.url.trim();
                            const nextButtons = onlyEmpty ? [nextBtn] : [...prev.buttons, nextBtn].slice(0, 12);
                            return { ...prev, buttons: nextButtons };
                          });
                          setSelectedLandingSlug('');
                        }}
                      >
                        {t('addLandingPageButton')}
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </TabsContent>

          <TabsContent value="settings" keepMounted className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="bio-slug">{t('slug')}</Label>
              <div className="flex items-center gap-1 text-sm text-subtle-foreground">
                <span className="shrink-0">{bioUrl('')}</span>
                <Input id="bio-slug" value={d.slug} maxLength={40} disabled={off} onChange={(e) => setD({ ...d, slug: e.target.value.toLowerCase() })} />
              </div>
              <p className="text-xs text-subtle-foreground">{t('slugHint')}</p>
            </div>
            <label className="flex min-h-11 items-center gap-2 text-sm text-muted-foreground">
              <Checkbox checked={d.showPosts} disabled={off} onCheckedChange={(checked) => setD({ ...d, showPosts: checked === true })} />
              {t('showPosts')}
            </label>
            <div className="space-y-1">
              <label className="flex min-h-11 items-center gap-2 text-sm text-muted-foreground">
                <Checkbox checked={d.inquiryEnabled} disabled={off} onCheckedChange={(checked) => setD({ ...d, inquiryEnabled: checked === true })} />
                {t('inquiryEnabled')}
              </label>
              <p className="text-xs text-subtle-foreground">{t('inquiryHint')}</p>
            </div>
            <div className="space-y-1">
              <label className="flex min-h-11 items-center gap-2 text-sm text-muted-foreground">
                <Checkbox checked={d.webChatEnabled} disabled={off} onCheckedChange={(checked) => setD({ ...d, webChatEnabled: checked === true })} />
                {t('webChatEnabled')}
              </label>
              <p className="text-xs text-subtle-foreground">{t('webChatHint')}</p>
            </div>
            <label className="flex min-h-11 items-center gap-2 text-sm text-muted-foreground">
              <Checkbox checked={d.published} disabled={off} onCheckedChange={(checked) => setD({ ...d, published: checked === true })} />
              {t('published')}
            </label>
            {page && <Clicks page={page} />}
          </TabsContent>
        </Tabs>

        <div className="space-y-2 border-t border-border pt-3">
          {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
          {canManage ? (
            <Button className="max-md:min-h-11" loading={save.isPending} disabled={off || !d.title.trim() || d.slug.length < 3} onClick={() => save.mutate()}>
              {t('save')}
            </Button>
          ) : (
            <p className="text-xs text-subtle-foreground">{t('adminsOnly')}</p>
          )}
        </div>
      </Card>
      <div className="lg:sticky lg:top-4 lg:self-start">
        <Preview d={d} />
      </div>
    </div>
  );
}

export function SocialBioPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const t = useTranslations('social.bio');
  const [tab, setTab] = useState<'content' | 'settings'>('content');
  const me = useQuery(orpc.me.get.queryOptions());
  const org = me.data?.orgs.find((o) => o.slug === slug);
  const orgMatchesSlug = Boolean(org && org.slug === slug);
  const canManage = org?.role === 'owner' || org?.role === 'admin';
  const page = useQuery(orpc.social.bio.get.queryOptions({ input: {} }));
  return (
    <div className="space-y-4">
      <PageHeader
        title={t('pageTitle')}
        subtitle={t('subtitle')}
        actions={
          <Link to="/$slug/social" params={{ slug }} className="inline-flex h-9 items-center px-2.5 text-sm text-muted-foreground hover:text-foreground max-md:min-h-11">
            {t('back')}
          </Link>
        }
      />
      {page.isLoading || me.isLoading ? (
        <Spinner />
      ) : page.error ? (
        <ErrorText>{errorMessage(page.error)}</ErrorText>
      ) : (
        <>
          {page.data && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Badge variant={page.data.published ? 'secondary' : 'warning'}>{t(page.data.published ? 'live' : 'draft')}</Badge>
              {page.data.published && (
                <a href={bioUrl(page.data.slug)} target="_blank" rel="noreferrer noopener" className="text-link hover:underline">
                  {bioUrl(page.data.slug)}
                </a>
              )}
            </div>
          )}
          <Editor key={`${slug}-${page.data?.updatedAt ?? 'new'}`} page={page.data ?? null} orgName={org?.name ?? ''} orgMatchesSlug={orgMatchesSlug} canManage={canManage} tab={tab} onTabChange={setTab} />
        </>
      )}
    </div>
  );
}
