// SPDX-License-Identifier: AGPL-3.0-only
// The campaign builder screen (W1c, issue #2295, plan docs/plan/ads-write.md section 10), the Campaigns item of the Quảng cáo group in Ludy Engage, with the
// ads module. A person drafts one campaign (one ad set, one ad with up to three texts), or starts from a Social post, or asks the AI coworker of marketing for
// a first version; every field is editable and the ones the AI coworker drafted are marked. Saving checks the plan against the dates and the spend caps, the
// largest amount it can spend is one sentence, and an owner or an admin asks for approval in the Inbox. Nothing here calls an ad platform: an approved plan is
// only marked approved until the launch step (W2). The server and the row policies decide each rule; the screen offers what can succeed and shows the reason otherwise.
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { adProviderDefaultObjective, adProviderRequiresFacebookPage, type AdsCampaignDraftView, type AdsCreativeAssetView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { cn } from '@ludy/ui/lib/utils';
import { AdsRunStatus } from '../components/ads-run-status.tsx';
import { AdsAutopilotDraftBuilder } from '../components/ads-autopilot-draft-builder.tsx';
import { AdsOptimizationPanel } from '../components/ads-optimization-panel.tsx';
import { BoostSuggestions } from '../components/ads-boost.tsx';
import { CampaignAsk, hasWaitingRequest } from '../components/ads-campaign-ask.tsx';
import { ManageSuggestions } from '../components/ads-manage.tsx';
import { CampaignBuilder, type PageChoice } from '../components/ads-campaign-builder.tsx';
import { AdsCreativeStudio } from '../components/ads-creative-studio.tsx';
import { PostPicker } from '../components/ads-post-picker.tsx';
import { CardSkeleton, Empty, ErrorText, Field, PageCanvas, PageHeader } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { adProviderName, isSandboxProvider } from '../lib/ads.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { formForDay, formFromCreative, formFromPost, launchStateBadge, objectiveText, type CampaignsSearch, type PostStart } from '../lib/ads-campaigns.ts';
import { getConfig } from '../lib/auth.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

// While the AI coworker has a request open, the requests and the drafts are asked for again every few seconds; the worker answers within a minute or so,
// and the server closes a request nobody answered after a quarter of an hour, so the screen stops asking for one that is older than that.
const REQUEST_POLL_MS = 4_000;
const REQUEST_POLL_WINDOW_MS = 20 * 60_000;
const polling = (requests: readonly { state: string; requestedAt: string }[] | undefined): boolean =>
  requests !== undefined && requests.some((r) => r.state === 'requested' && Date.now() - Date.parse(r.requestedAt) < REQUEST_POLL_WINDOW_MS);

export function AdsCampaignsPage() {
  const t = useTranslations('ads');
  const common = useTranslations('common');
  const root = useTranslations();
  const f = useFormat();
  const navigate = useNavigate();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const search: CampaignsSearch = useSearch({ strict: false });
  const config = getConfig();
  const me = useQuery(orpc.me.get.queryOptions());
  const role = me.data?.orgs.find((o) => o.slug === slug)?.role;
  const canManage = role === 'owner' || role === 'admin';
  // Owners, admins and members draft; the server refuses the rest, so the screen does not offer it.
  const canDraft = canManage || role === 'member';
  const accounts = useQuery(orpc.ads.accounts.queryOptions());
  // The draft open in the builder (?draft=), read on its own: its account decides the account shown.
  // A change of a running ad waits for the platform (W4): the screen reads again every few seconds while one is queued, so the result shows without a reload.
  const hasQueuedChange = (drafts: ReadonlyArray<{ launch: { manage?: { changes: ReadonlyArray<{ state: string }> } | undefined } | null } | undefined> | undefined) =>
    (drafts ?? []).some((d) => d?.launch?.manage?.changes.some((c) => c.state === 'queued') === true);
  const openDraft = useQuery({
    ...orpc.ads.campaignDraft.queryOptions({ input: { draftId: search.draft ?? '' } }),
    enabled: canDraft && Boolean(search.draft),
    refetchInterval: (query) => (hasQueuedChange([query.state.data]) ? REQUEST_POLL_MS : false),
  });
  const list = accounts.data ?? [];
  const account = list.find((a) => a.id === (openDraft.data?.adAccountId ?? search.account)) ?? list[0];
  const accountInput = account ? { adAccountId: account.id } : {};
  const requests = useQuery({
    ...orpc.ads.campaignRequests.queryOptions({ input: accountInput }),
    enabled: canDraft && Boolean(account),
    refetchInterval: (query) => (polling(query.state.data) ? REQUEST_POLL_MS : false),
  });
  const waiting = hasWaitingRequest(requests.data ?? []);
  const drafts = useQuery({
    ...orpc.ads.campaignDrafts.queryOptions({ input: accountInput }),
    enabled: canDraft && Boolean(account),
    refetchInterval: (query) => (polling(requests.data) || hasQueuedChange(query.state.data) ? REQUEST_POLL_MS : false),
  });
  // A request that has just been answered made a draft: the list is read once more at that moment.
  const wasWaiting = useRef(false);
  useEffect(() => {
    if (wasWaiting.current && !waiting) void queryClient.invalidateQueries({ queryKey: orpc.ads.campaignDrafts.key() });
    wasWaiting.current = waiting;
  }, [waiting]);
  // The Facebook Pages an ad can run as (only fetched when the active account uses a Facebook Page).
  const open = openDraft.data && openDraft.data.status !== 'discarded' ? openDraft.data : null;
  const builderAccount = list.find((a) => a.id === open?.adAccountId) ?? account;
  const needsFacebookPage = list.some((a) => adProviderRequiresFacebookPage(a.provider));
  const channels = useQuery({ ...orpc.channels.list.queryOptions({ input: {} }), enabled: canDraft && needsFacebookPage });
  const pages: PageChoice[] = (channels.data ?? []).filter((c) => c.provider === 'facebook_page' && c.status === 'active').map((c) => ({ id: c.id, name: c.displayName }));

  // A post the campaign starts from, and the words the AI coworker is asked with (the post's words go in first; the member edits them).
  // A day picked on the Social calendar (?start=, W5 slice 2, #6575) opens a new plan that starts that day; with ?ask=1 the words for the AI coworker start with it too.
  const [start, setStart] = useState<PostStart | null>(null);
  const [creativeSeed, setCreativeSeed] = useState<{ asset: AdsCreativeAssetView; variantIndex: number } | null>(null);
  const [brief, setBrief] = useState(() => (search.start && search.ask === true && !search.draft ? t('campaigns.askForDay', { date: f.date(search.start) }) : ''));
  const [fresh, setFresh] = useState(0);
  const [sheetOpen, setSheetOpen] = useState(() => Boolean(search.draft) || (Boolean(search.start) && search.ask !== true));
  const dayStart = search.draft ? null : (search.start ?? null);
  const activeAccount = builderAccount ?? account;
  const defaultObjective = adProviderDefaultObjective(activeAccount?.provider);
  const seed = useMemo(
    () =>
      creativeSeed
        ? formFromCreative(creativeSeed.asset, creativeSeed.variantIndex, defaultObjective, activeAccount?.provider)
        : start
          ? formFromPost(start, defaultObjective, activeAccount?.provider)
          : dayStart
            ? formForDay(dayStart, defaultObjective, activeAccount?.provider)
            : null,
    [creativeSeed, start, dayStart, defaultObjective, activeAccount?.provider],
  );

  useEffect(() => {
    if (search.draft || (search.start && search.ask !== true)) setSheetOpen(true);
  }, [search.draft, search.start, search.ask]);

  const go = (next: CampaignsSearch) => void navigate({ to: '/$slug/ads/campaigns', params: { slug }, search: next });
  const openThe = (draftId: string) => {
    setSheetOpen(true);
    go({ draft: draftId });
  };
  const startNew = () => {
    setStart(null);
    setCreativeSeed(null);
    setBrief('');
    setFresh((n) => n + 1);
    setSheetOpen(true);
    go(account ? { account: account.id } : {});
  };
  const closeSheet = () => {
    setSheetOpen(false);
    setStart(null);
    setCreativeSeed(null);
    if (search.draft || search.start) go(account ? { account: account.id } : {});
  };
  const picked = (next: PostStart) => {
    setStart(next);
    setCreativeSeed(null);
    setBrief(next.brief);
    setFresh((n) => n + 1);
    setSheetOpen(true);
    go(account ? { account: account.id } : {});
  };
  const attachCreative = (asset: AdsCreativeAssetView, variantIndex: number) => {
    setStart(null);
    setCreativeSeed({ asset, variantIndex });
    setFresh((n) => n + 1);
    setSheetOpen(true);
    go(account ? { account: account.id } : {});
  };
  const saved = (draft: AdsCampaignDraftView) => {
    setStart(null);
    setCreativeSeed(null);
    setSheetOpen(true);
    go({ draft: draft.id });
  };

  const aiOn = config.aiEnabled;
  useModulesVersion(); // the apps of the org can change while this screen is open
  const socialOn = installedModules().includes('social');
  const shown = (drafts.data ?? []).filter((d) => d.status !== 'discarded');

  return (
    <PageCanvas>
      <PageHeader
        title={t('campaigns.title')}
        subtitle={t('campaigns.subtitle')}
        info={t('campaigns.subtitleDetail')}
        infoLabel={t('campaigns.subtitleDetailTrigger')}
        actions={
          canDraft && account ? (
            <div className="flex flex-wrap items-center gap-2">
              {socialOn && <PostPicker onPick={picked} provider={account.provider} />}
              <Button type="button" size="lg" className={TOUCH_BUTTON} data-testid="campaign-create-button" onClick={startNew}>
                {t('campaigns.createButton')}
              </Button>
            </div>
          ) : undefined
        }
      />
      {/* When running ads is off, the page says so before the owner builds a plan, with the way to the setting (#3640), not only after a save. */}
      {list.length > 0 && <AdsRunStatus slug={slug} canManage={canManage} variant="campaigns" />}
      {accounts.error || me.error ? (
        <ErrorText>{errorMessage(accounts.error ?? me.error)}</ErrorText>
      ) : !accounts.data || me.isPending ? (
        // The role decides what the screen offers, so it waits for it.
        <div className="space-y-4">
          <CardSkeleton />
          <CardSkeleton />
        </div>
      ) : !canDraft ? (
        <Empty title={t('campaigns.membersOnly')} />
      ) : list.length === 0 || !account ? (
        <Empty
          title={t('campaigns.noAccount')}
          action={
            <Link to="/$slug/ads" params={{ slug }} className={cn(buttonVariants({ variant: 'outline', size: 'lg' }), TOUCH_BUTTON)}>
              {t('campaigns.openAds')}
            </Link>
          }
        />
      ) : (
        <div className="space-y-8">
          {list.length > 1 && (
            <Field label={t('campaigns.account')} className="max-w-sm">
              {(control) => (
                <NativeSelect {...control} className="w-full" value={account.id} onChange={(e) => go({ account: e.target.value })}>
                  {list.map((a) => (
                    <NativeSelectOption key={a.id} value={a.id}>
                      {a.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              )}
            </Field>
          )}
          <AdsAutopilotDraftBuilder
            key={`autopilot:${account.id}`}
            account={account}
            aiOn={aiOn}
            canManage={canManage}
            pages={pages}
            onOpenDraft={openThe}
          />
          <AdsOptimizationPanel
            key={`optimization:${account.id}`}
            account={account}
            aiOn={aiOn}
            canManage={canManage}
          />
          {aiOn && <CampaignAsk key={account.id} account={account} focusBrief={search.ask === true && !search.draft} brief={brief} onBrief={setBrief} sourcePostId={start?.sourcePostId ?? null} requests={requests.data ?? []} onOpenDraft={openThe} />}
          {/* The posts the marketing coworker suggests boosting (W3, #3834): a suggestion only. */}
          <BoostSuggestions slug={slug} />
          {canManage && <ManageSuggestions adAccountId={account.id} canManage={canManage} />}
          <AdsCreativeStudio account={account} aiOn={aiOn} onAttachToDraft={attachCreative} />
          <section className="space-y-3" aria-labelledby="campaign-drafts-title">
            <h2 id="campaign-drafts-title" className="text-base font-semibold text-foreground">
              {t('campaigns.draftsTitle')}
            </h2>
            {drafts.error ? (
              <ErrorText>{errorMessage(drafts.error)}</ErrorText>
            ) : !drafts.data ? (
              <CardSkeleton />
            ) : shown.length === 0 ? (
              <Empty compact title={aiOn ? t('campaigns.noDrafts') : t('campaigns.noDraftsPlain')} />
            ) : (
              <ul className="space-y-2" data-testid="campaign-drafts">
                {shown.map((d) => (
                  <li key={d.id}>
                    <Card className="flex flex-wrap items-center justify-between gap-3 p-3">
                      <div className="min-w-0 space-y-0.5">
                        <p className="truncate text-sm font-medium text-foreground">{d.plan.name}</p>
                        <p className="text-xs text-muted-foreground tabular-nums">
                          {t('campaigns.draftLine', { objective: objectiveText(d.plan.objective, root), revision: String(d.revision) })}
                          {d.maxSpend !== null && d.currency !== null && d.days !== null ? ` · ${t('campaigns.draftSpend', { amount: f.money(d.maxSpend, d.currency), days: d.days })}` : ''}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {d.origin === 'ai' && <Badge variant="proposal">{t('campaigns.drafted')}</Badge>}
                        <Badge variant={d.status === 'approved' ? 'success' : d.pendingProposalId !== null ? 'warning' : 'outline'}>
                          {d.status === 'approved' ? t('campaigns.status.approved') : d.pendingProposalId !== null ? t('campaigns.status.waiting') : t('campaigns.status.draft')}
                        </Badge>
                        {d.launch && (
                          <Badge variant={launchStateBadge(d.launch, root).variant} data-testid="campaign-launch-state">
                            {launchStateBadge(d.launch, root).label}
                          </Badge>
                        )}
                        <Button type="button" size="sm" variant="outline" className={TOUCH_BUTTON} aria-label={`${t('campaigns.open')}: ${d.plan.name}`} onClick={() => openThe(d.id)}>
                          {t('campaigns.open')}
                        </Button>
                      </div>
                    </Card>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <Sheet open={sheetOpen} onOpenChange={(next) => (next ? setSheetOpen(true) : closeSheet())}>
            <SheetContent closeLabel={common('close')} className="sm:max-w-2xl" data-testid="campaign-builder-sheet">
              <SheetHeader>
                <div className="flex flex-wrap items-center gap-2">
                  <SheetTitle>{open ? t('campaigns.builderTitle') : t('campaigns.builderNew')}</SheetTitle>
                  {open && (
                    <Badge variant={open.status === 'approved' ? 'success' : open.pendingProposalId !== null ? 'warning' : 'outline'}>
                      {open.status === 'approved' ? t('campaigns.status.approved') : open.pendingProposalId !== null ? t('campaigns.status.waiting') : t('campaigns.status.draft')}
                    </Badge>
                  )}
                  {builderAccount && !isSandboxProvider(builderAccount.provider) && (
                    <Badge variant="outline" data-testid="campaign-platform-badge">
                      {adProviderName(builderAccount.provider)}
                    </Badge>
                  )}
                  {open?.origin === 'ai' && <Badge variant="proposal">{t('campaigns.drafted')}</Badge>}
                </div>
                <SheetDescription>{builderAccount?.name ?? ''}</SheetDescription>
                {start && !open && (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <span className="text-xs text-muted-foreground" data-testid="campaign-post-based">
                      {t('campaigns.postBased', { title: start.name || t('campaigns.postUntitled') })}
                    </span>
                    <Button type="button" variant="ghost" size="sm" className={TOUCH_BUTTON} onClick={startNew}>
                      {t('campaigns.postClear')}
                    </Button>
                  </div>
                )}
              </SheetHeader>
              <SheetBody>
                {search.draft && !open ? (
                  openDraft.error ? (
                    <ErrorText>{errorMessage(openDraft.error)}</ErrorText>
                  ) : openDraft.isPending ? (
                    <CardSkeleton />
                  ) : (
                    <Empty title={t('campaigns.draftGone')} />
                  )
                ) : (
                  <CampaignBuilder
                    // The same builder follows its draft through saves (it keeps what the person typed); a draft that changes state, or another draft, is another builder.
                    key={open ? `${open.id}:${open.status}:${open.pendingProposalId ?? ''}` : `new:${account.id}:${fresh}:${dayStart ?? ''}`}
                    slug={slug}
                    account={builderAccount ?? account}
                    accounts={list}
                    draft={open}
                    seed={seed}
                    canManage={canManage}
                    pages={pages}
                    onSaved={saved}
                    onDiscarded={closeSheet}
                    inSheet
                  />
                )}
              </SheetBody>
            </SheetContent>
          </Sheet>
        </div>
      )}
    </PageCanvas>
  );
}
