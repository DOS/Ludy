// SPDX-License-Identifier: AGPL-3.0-only
// The deal's side sheet (#3648, the owner's rule of 2026-11-17, DESIGN.md 4.5): adding a deal, and everything about one (its details to edit, its quotes with the orders, its bookings
// and meetings) in one panel at the right edge, in place of forms and panels that opened above the whole board or under a table row. Focus moves into the sheet, Tab stays inside,
// Escape or the close button closes it and focus returns to the card or the row that opened it. A stray click on the dimmed page does not close it: a form or a quote may be half typed.
import { Suspense, lazy, useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import type { Deal, PartyChoice } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { DealBookings } from './booking-deal.tsx';
import { DealActivityTimeline } from './deal-activity-timeline.tsx';
import { DyActionBundleSection } from './dy-action-bundle-card.tsx';
import { DyDealFollowupCard } from './deal-dy-stale-followup.tsx';
import { PreMeetingBriefSection } from './pre-meeting-brief-card.tsx';
import { HygieneRiskBanner, isCrmAiEnabled, readPartyHygieneResult } from './crm-hygiene-badge.tsx';
import { DealForm, type Member } from './deal-form.tsx';
import { DealQuotes } from './deal-quotes.tsx';
import { LinkedMeetings, meetingsInstalled } from './linked-meetings.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { useProjectsAppEnabled } from '../lib/cross-app-modules.ts';
import { newerDeal } from '../lib/deal-form-values.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import { installedModules } from '../lib/org-modules.ts';
import { activeStagesOf, normalizePipelines } from '../lib/pipelines.ts';
import { AiWrittenBadge } from './ai-written-badge.tsx';
import { CompanyDossierPanel } from './company-dossier-panel.tsx';
import { DealProjectKickoffModal } from './deal-project-kickoff-modal.tsx';
import { DealSettlementSummary } from './order-settlement-chip.tsx';
import { RoadmapSignalModal } from './roadmap-signal-modal.tsx';
import { MoneyText } from './ui.tsx';

const LazyQuoteProjectKickoffDialog = lazy(() =>
  import('./projects/quote-project-kickoff-dialog.tsx').then((m) => ({
    default: m.QuoteProjectKickoffDialog,
  })),
);

// What the sheet shows: a new deal (for a customer already chosen, from a contact's panel, or pre-selected to a board stage), or a deal that exists.
export type DealSheetTarget =
  | { kind: 'new'; presetParty?: PartyChoice | null; initialStageId?: string | null }
  | { kind: 'deal'; deal: Deal; focusQuotes?: boolean };

export type DealSheetTab = 'details' | 'quotes' | 'activity';

function Section({ id, title, children }: { id: string; title: string; children: React.ReactNode }) {
  return (
    <section aria-labelledby={id} className="space-y-3">
      <h3 id={id} className="text-sm font-semibold text-foreground">
        {title}
      </h3>
      {children}
    </section>
  );
}

export function DealSheet({ target, members, canEdit, onClose }: { target: DealSheetTarget; members: readonly Member[]; canEdit: boolean; onClose: () => void }) {
  const t = useTranslations('deals');
  const tQuoteKickoff = useTranslations('quotes.projectKickoff');
  const tRoadmap = useTranslations('projects.roadmap.admin');
  const common = useTranslations('common');
  const { locale } = useLocaleSetting();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const [roadmapSignalOpen, setRoadmapSignalOpen] = useState(false);
  const [kickoffOpen, setKickoffOpen] = useState(false);
  // The deal as it is now: a quote's offer or a move made in the sheet changes it, and a stale version would refuse the next edit. The row or card it was opened from is the first answer, and a cached read older than it never replaces it (#5015).
  const opened = target.kind === 'deal' ? target.deal : null;
  const fresh = useQuery({ ...orpc.crm.deals.get.queryOptions({ input: { dealId: opened?.id ?? '00000000-0000-0000-0000-000000000000' } }), enabled: opened !== null, ...(opened ? { placeholderData: opened } : {}) });
  const deal = opened === null ? null : newerDeal(opened, fresh.data);
  const stages = useQuery(orpc.crm.pipeline.stages.queryOptions({ input: {} }));
  const pipelinesQuery = useQuery(orpc.crm.pipeline.list.queryOptions({ input: {} }));
  const activeCreateStages = stages.data ? activeStagesOf(stages.data, normalizePipelines(pipelinesQuery.data)) : undefined;
  const stage = deal ? stages.data?.find((s) => s.id === deal.stageId) : undefined;
  const stageName = stage?.name;
  const isWonDeal = deal !== null && (deal.stageKind === 'won' || stage?.kind === 'won');
  const projectsEnabled = useProjectsAppEnabled(isWonDeal);
  const dealLinkedProjects = useQuery({
    ...orpc.projects.byCrmSource.queryOptions({
      input: { dealIds: [deal?.id ?? '00000000-0000-0000-0000-000000000000'] },
    }),
    enabled: projectsEnabled && deal !== null,
    retry: false,
  });
  const dealQuotesForKickoff = useQuery({
    ...orpc.crm.quotes.byDeal.queryOptions({
      input: { dealId: deal?.id ?? '00000000-0000-0000-0000-000000000000' },
    }),
    enabled: projectsEnabled && deal !== null,
    retry: false,
  });
  const linkedDealProject = dealLinkedProjects.data?.projects[0] ?? null;
  const acceptedDealQuote = (dealQuotesForKickoff.data ?? []).find((q) => q.status === 'accepted') ?? null;
  const focusQuotes = target.kind === 'deal' && target.focusQuotes === true;
  const [tab, setTab] = useState<DealSheetTab>(() => (focusQuotes ? 'quotes' : 'details'));
  useEffect(() => {
    setTab(focusQuotes ? 'quotes' : 'details');
    setKickoffOpen(false);
  }, [deal?.id, focusQuotes]);
  const hasMeetings = meetingsInstalled();
  const hygiene = useQuery({
    ...orpc.crm.contacts.hygiene.queryOptions({
      input: {
        partyId: deal?.partyId ?? '00000000-0000-0000-0000-000000000000',
        checkMx: false,
      },
    }),
    enabled: deal !== null,
    retry: false,
    staleTime: 60_000,
  });
  const hygieneData = readPartyHygieneResult(hygiene.data);

  return (
    <Sheet open disablePointerDismissal onOpenChange={(open) => !open && onClose()}>
      <SheetContent closeLabel={common('close')} className="sm:max-w-2xl" data-testid="deal-sheet">
        <SheetHeader>
          <SheetTitle>{deal ? deal.title : t('form.newTitle')}</SheetTitle>
          {deal && <AiWrittenBadge actorOrigin={deal.actorOrigin} tainted={deal.tainted} showHint />}
          <SheetDescription>
            {deal ? [deal.partyName, stageName, formatMoney(deal.amount, locale, deal.currency)].filter(Boolean).join(' · ') : t('sheet.newHint')}
          </SheetDescription>
          {deal && <DealSettlementSummary dealId={deal.id} />}
        </SheetHeader>
        <SheetBody className="space-y-4">
          {deal === null ? (
            <DealForm
              key={target.kind === 'new' ? `new-${target.initialStageId ?? 'default'}-${target.presetParty?.id ?? ''}` : 'new'}
              plain
              deal={null}
              members={members}
              presetParty={target.kind === 'new' ? (target.presetParty ?? null) : null}
              initialStageId={target.kind === 'new' ? (target.initialStageId ?? null) : null}
              stages={activeCreateStages}
              onDone={onClose}
            />
          ) : (
            <Tabs value={tab} onValueChange={(v) => setTab(v as DealSheetTab)}>
              <TabsList aria-label={t('sheet.tabsLabel')} className="scroll-fade-x w-full justify-start overflow-x-auto">
                <TabsTrigger value="details" data-testid="deal-tab-details">
                  {t('sheet.tabDetails')}
                </TabsTrigger>
                <TabsTrigger value="quotes" data-testid="deal-tab-quotes">
                  {t('sheet.tabQuotes')}
                </TabsTrigger>
                <TabsTrigger value="activity" data-testid="deal-tab-activity">
                  {t('sheet.tabActivity')}
                </TabsTrigger>
              </TabsList>

              <TabsContent value="details" keepMounted className="space-y-6 pt-3">
                <PreMeetingBriefSection slug={slug} dealId={deal.id} canEdit={canEdit} />
                <DyActionBundleSection dealId={deal.id} canEdit={canEdit} />
                <DyDealFollowupCard
                  key={`dy-deal-followup-sheet-${deal.id}`}
                  dealId={deal.id}
                  stageKind={deal.stageKind}
                  canEdit={canEdit}
                />
                {hygieneData && (
                  <HygieneRiskBanner
                    emailRisk={hygieneData.emailRisk}
                    mstRisk={hygieneData.mstRisk}
                    mxStatus={hygieneData.mxStatus}
                    checkedEmail={hygieneData.checkedEmail}
                    partyId={deal.partyId}
                    dealId={deal.id}
                    canEdit={canEdit}
                    aiEnabled={isCrmAiEnabled()}
                  />
                )}
                <Section id="deal-sheet-details" title={t('sheet.details')}>
                  {canEdit ? (
                    <DealForm key={deal.id} plain deal={deal} members={members} onDone={onClose} />
                  ) : (
                    <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
                      <div>
                        <dt className="text-subtle-foreground">{t('form.party')}</dt>
                        <dd className="text-foreground">{deal.partyName}</dd>
                      </div>
                      {deal.referredByPartyName && (
                        <div data-testid="deal-sheet-referrer">
                          <dt className="text-subtle-foreground">{t('form.referrer')}</dt>
                          <dd className="flex flex-wrap items-center gap-1.5 text-foreground">
                            <span>{deal.referredByPartyName}</span>
                            {deal.referredByOrigin === 'mcp' && <Badge variant="outline">{t('form.referrerByAi')}</Badge>}
                          </dd>
                        </div>
                      )}
                      <div>
                        <dt className="text-subtle-foreground">{t('form.amount')}</dt>
                        <dd className="text-foreground">
                          <MoneyText>{formatMoney(deal.amount, locale, deal.currency)}</MoneyText>
                        </dd>
                      </div>
                      {deal.expectedClose && (
                        <div>
                          <dt className="text-subtle-foreground">{t('form.expectedClose')}</dt>
                          <dd className="text-foreground">{formatDate(deal.expectedClose, locale)}</dd>
                        </div>
                      )}
                    </dl>
                  )}
                </Section>
                <CompanyDossierPanel
                  key={`deal-dossier-${deal.id}`}
                  dealId={deal.id}
                  canEdit={canEdit}
                  headingId={`deal-dossier-heading-${deal.id}`}
                />
                {projectsEnabled && isWonDeal && (linkedDealProject !== null || canEdit) && (
                  <Section id="deal-sheet-project-kickoff" title={t('kickoff.sectionTitle')}>
                    <p className="text-xs text-muted-foreground">{t('kickoff.sectionHint')}</p>
                    {linkedDealProject ? (
                      <Link
                        to="/$slug/projects/$id"
                        params={{ slug: slug ?? '', id: linkedDealProject.id }}
                        className="inline-flex min-h-11 items-center justify-center rounded-md border border-border bg-background px-4 py-2 text-sm font-medium text-foreground hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                        data-testid="deal-sheet-open-project"
                      >
                        {tQuoteKickoff('openProject')}
                      </Link>
                    ) : (
                      <>
                        <Button
                          type="button"
                          className="min-h-11"
                          disabled={dealLinkedProjects.isPending || dealQuotesForKickoff.isPending}
                          onClick={() => setKickoffOpen(true)}
                          data-testid="deal-sheet-kickoff-project"
                        >
                          {acceptedDealQuote ? tQuoteKickoff('createProject') : t('kickoff.openBtn')}
                        </Button>
                        {kickoffOpen &&
                          (acceptedDealQuote ? (
                            <Suspense fallback={null}>
                              <LazyQuoteProjectKickoffDialog
                                open={kickoffOpen}
                                onOpenChange={setKickoffOpen}
                                quote={acceptedDealQuote}
                                slug={slug ?? ''}
                                onCreated={onClose}
                              />
                            </Suspense>
                          ) : (
                            <DealProjectKickoffModal
                              open={kickoffOpen}
                              onOpenChange={setKickoffOpen}
                              deal={deal}
                              slug={slug ?? ''}
                              onCreated={onClose}
                            />
                          ))}
                      </>
                    )}
                  </Section>
                )}
                {canEdit && installedModules().includes('projects') && (
                  <Section id="deal-sheet-roadmap" title={tRoadmap('signalModalFromSourceTitle')}>
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11"
                      onClick={() => setRoadmapSignalOpen(true)}
                      data-testid="deal-sheet-link-roadmap"
                    >
                      {tRoadmap('linkToRoadmapBtn')}
                    </Button>
                    <RoadmapSignalModal
                      open={roadmapSignalOpen}
                      onOpenChange={setRoadmapSignalOpen}
                      prefillSource={{
                        sourceType: 'crm.deal',
                        sourceId: deal.id,
                        sourceLabel: deal.title,
                        accountLabel: deal.partyName,
                        dealValue: deal.amount,
                        dealCurrency: deal.currency,
                      }}
                    />
                  </Section>
                )}
              </TabsContent>

              <TabsContent value="quotes" keepMounted className="space-y-4 pt-3">
                {hygieneData && (
                  <HygieneRiskBanner
                    emailRisk={hygieneData.emailRisk}
                    mstRisk={hygieneData.mstRisk}
                    mxStatus={hygieneData.mxStatus}
                    checkedEmail={hygieneData.checkedEmail}
                    partyId={deal.partyId}
                    dealId={deal.id}
                    canEdit={canEdit}
                    aiEnabled={isCrmAiEnabled()}
                    compact
                  />
                )}
                <div id="deal-sheet-quotes">
                  <DealQuotes key={deal.id} deal={deal} canEdit={canEdit} />
                </div>
              </TabsContent>

              <TabsContent value="activity" keepMounted className="space-y-6 pt-3">
                <DealActivityTimeline
                  key={`deal-timeline-${deal.id}`}
                  mode="deal"
                  dealId={deal.id}
                  partyId={deal.partyId}
                  partyName={deal.partyName}
                  canEdit={canEdit}
                />
                {canEdit && (
                  <Section id="deal-sheet-bookings" title={t('bookings')}>
                    <DealBookings key={deal.id} deal={deal} canEdit={canEdit} />
                  </Section>
                )}
                {hasMeetings && (
                  <Section id="deal-sheet-meetings" title={t('meetings')}>
                    <LinkedMeetings kind="deal" targetId={deal.id} partyId={deal.partyId} />
                  </Section>
                )}
              </TabsContent>
            </Tabs>
          )}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
