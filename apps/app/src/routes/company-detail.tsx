// SPDX-License-Identifier: AGPL-3.0-only
// Dedicated 2-column Company Detail page (#10566):
// - Breadcrumb (Companies / Name), header with CompanyAvatar, MST badge, lifecycle/hygiene/AI badges, and quick actions
//   (Note, Add contact, Website, Create deal).
// - Left column (w-full lg:w-[360px] lg:shrink-0): strictly WCAG-valid properties <dl>, inline EditParty, HygieneRiskBanner,
//   ContactLifecycleEditor, CompanyPeople (bidirectional links to Contact Detail), CompanyDossierPanel, and ContactAttention.
// - Right column (min-w-0 flex-1): Apollo-style 6-tab PartyDetailWorkspace with keepMounted tab draft preservation.
// - Redirects cleanly to /$slug/contacts/$contactId if a person party is opened on this URL.
// - Zero coworker Q&A chat buttons (Vy is the single Q&A interface) and works deterministically with AI off.
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { isSafePartyWebsiteUrl, type CrmActivityKind } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { AddContactPanel } from '../components/add-contact-panel.tsx';
import { AiWrittenBadge } from '../components/ai-written-badge.tsx';
import { CompanyAvatar } from '../components/company-avatar.tsx';
import { CompanyDossierPanel } from '../components/company-dossier-panel.tsx';
import { CrmCustomFieldsSection } from '../components/crm-custom-fields-section.tsx';
import { CompanyPeople, PersonCompany } from '../components/company-link.tsx';
import { ContactAttention } from '../components/contact-attention.tsx';
import { ContactLifecycleBadges, ContactLifecycleEditor } from '../components/contact-lifecycle.tsx';
import { ContactProfileSuggestions } from '../components/contact-profile-suggestions.tsx';
import {
  ContactHygieneBadges,
  HygieneRiskBanner,
  isCrmAiEnabled,
  readPartyHygieneResult,
} from '../components/crm-hygiene-badge.tsx';
import { CreateDealDialog } from '../components/deal-create-dialog.tsx';
import { LoyaltyTierBadge, PartyLoyaltyCard } from '../components/loyalty-badge.tsx';
import { PartyServicePacksCard } from '../components/party-service-packs-card.tsx';
import { PartyPriceListCard } from '../components/party-price-list-card.tsx';
import { EditParty } from '../components/party-edit.tsx';
import { CrmMergePartySection, CrmPartyDuplicateHints, CrmPartyDuplicatesList } from '../components/crm-party-duplicates.tsx';
import {
  PartyDetailWorkspace,
  isPartyDetailTab,
  type PartyDetailTab,
} from '../components/party-detail-workspace.tsx';
import { Empty, LoadError, ScreenTitle } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const COMPANY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function NoteIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
      <line x1="16" y1="13" x2="8" y2="13" />
      <line x1="16" y1="17" x2="8" y2="17" />
    </svg>
  );
}

function UserPlusIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
      <circle cx="9" cy="7" r="4" />
      <line x1="19" y1="8" x2="19" y2="14" />
      <line x1="22" y1="11" x2="16" y2="11" />
    </svg>
  );
}

function GlobeIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <circle cx="12" cy="12" r="10" />
      <line x1="2" y1="12" x2="22" y2="12" />
      <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
    </svg>
  );
}

function DealPlusIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <line x1="12" y1="5" x2="12" y2="19" />
      <line x1="5" y1="12" x2="19" y2="12" />
    </svg>
  );
}

function CompanyDetailSkeleton() {
  return (
    <div className="space-y-6 px-4 py-4 md:px-6" data-testid="company-detail-loading">
      <Skeleton className="h-4 w-44" />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-2">
          <Skeleton className="h-8 w-64" />
          <Skeleton className="h-4 w-40" />
        </div>
        <div className="flex gap-2">
          <Skeleton className="h-9 w-24" />
          <Skeleton className="h-9 w-32" />
          <Skeleton className="h-9 w-24" />
        </div>
      </div>
      <div className="flex flex-col gap-6 lg:flex-row">
        <div className="w-full space-y-4 lg:w-[360px] lg:shrink-0">
          <Skeleton className="h-64 w-full rounded-xl" />
          <Skeleton className="h-32 w-full rounded-xl" />
        </div>
        <div className="min-w-0 flex-1 space-y-4">
          <Skeleton className="h-10 w-full rounded-lg" />
          <Skeleton className="h-64 w-full rounded-xl" />
        </div>
      </div>
    </div>
  );
}

export function CompanyDetailPage() {
  const { slug, companyId } = useParams({ strict: false }) as { slug: string; companyId: string };
  const routeSearch = useSearch({ strict: false }) as { tab?: string } | undefined;
  const navigate = useNavigate();
  const t = useTranslations('contacts');
  const f = useFormat();

  const normalizedId = typeof companyId === 'string' && COMPANY_UUID_RE.test(companyId) ? companyId.toLowerCase() : null;
  const urlTab: PartyDetailTab = isPartyDetailTab(routeSearch?.tab) ? routeSearch.tab : 'all';

  const [tab, setTab] = useState<PartyDetailTab>(urlTab);
  const [syncKey, setSyncKey] = useState({ id: normalizedId, urlTab });
  const [editing, setEditing] = useState(false);
  const [createDealOpen, setCreateDealOpen] = useState(false);
  const [addPersonOpen, setAddPersonOpen] = useState(false);
  const [composerRequest, setComposerRequest] = useState<{ kind: CrmActivityKind; seq: number } | null>(null);
  const composerSeqRef = useRef(0);

  if (syncKey.id !== normalizedId || syncKey.urlTab !== urlTab) {
    const idChanged = syncKey.id !== normalizedId;
    setSyncKey({ id: normalizedId, urlTab });
    setTab(urlTab);
    if (idChanged) {
      setEditing(false);
      setCreateDealOpen(false);
      setAddPersonOpen(false);
      setComposerRequest(null);
    } else {
      setComposerRequest((current) => {
        if (!current) return null;
        const expectedTab: PartyDetailTab = current.kind === 'note' ? 'notes' : current.kind === 'call' ? 'calls' : 'all';
        return expectedTab === urlTab ? current : null;
      });
    }
  }

  const org = useQuery(orpc.org.get.queryOptions());
  const orgMatchesSlug = Boolean(slug && org.data?.slug === slug);
  const canEdit = org.data?.role === 'owner' || org.data?.role === 'admin' || org.data?.role === 'member';
  const canManage = org.data?.role === 'owner' || org.data?.role === 'admin';
  const canManageParty = orgMatchesSlug && canManage;
  const stages = useQuery({ ...orpc.crm.pipeline.stages.queryOptions({ input: {} }), enabled: canEdit });

  const companyQuery = useQuery({
    ...orpc.crm.contacts.get.queryOptions({
      input: { partyId: normalizedId ?? '00000000-0000-0000-0000-000000000000' },
    }),
    enabled: normalizedId !== null,
    retry: false,
  });

  const company = normalizedId !== null ? (companyQuery.data ?? null) : null;

  // Redirect people opened via /companies/$companyId to the dedicated Contact Detail page (#10566).
  useEffect(() => {
    if (!company || company.kind !== 'person') return;
    void navigate({
      to: '/$slug/contacts/$contactId',
      params: { slug, contactId: company.id },
      search: urlTab === 'all' ? {} : { tab: urlTab },
      replace: true,
    }).catch(() => {});
  }, [company, navigate, slug, urlTab]);

  const hygieneQuery = useQuery({
    ...orpc.crm.contacts.hygiene.queryOptions({
      input: { partyId: company?.id ?? '00000000-0000-0000-0000-000000000000', checkMx: false },
    }),
    enabled: company !== null && company.kind === 'organization',
    retry: false,
    staleTime: 60_000,
  });
  const hygieneData = readPartyHygieneResult(hygieneQuery.data);

  const selectTab = (next: PartyDetailTab) => {
    setTab(next);
    setComposerRequest(null);
    if (!normalizedId) return;
    void navigate({
      to: '/$slug/companies/$companyId',
      params: { slug, companyId: normalizedId },
      search: next === 'all' ? {} : { tab: next },
      replace: true,
      resetScroll: false,
    }).catch(() => {});
  };

  const triggerQuickActivity = (kind: CrmActivityKind, targetTab: PartyDetailTab) => {
    const seq = ++composerSeqRef.current;
    setTab(targetTab);
    setComposerRequest({ kind, seq });
    if (!normalizedId) return;
    void navigate({
      to: '/$slug/companies/$companyId',
      params: { slug, companyId: normalizedId },
      search: targetTab === 'all' ? {} : { tab: targetTab },
      replace: true,
      resetScroll: false,
    }).catch(() => {});
  };

  if (normalizedId === null) {
    return (
      <div className="space-y-4 px-4 py-4 md:px-6" data-testid="company-detail-not-found">
        <ScreenTitle name={t('companiesTitle')} />
        <Empty title={t('companyDetail.notFoundTitle')} hint={t('companyDetail.notFoundHint')} />
        <div>
          <Link to="/$slug/companies" params={{ slug }} className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}>
            {t('companyDetail.backToList')}
          </Link>
        </div>
      </div>
    );
  }

  if (companyQuery.isLoading && !company) {
    return (
      <>
        <ScreenTitle name={t('companiesTitle')} />
        <CompanyDetailSkeleton />
      </>
    );
  }

  if (companyQuery.error && !company) {
    return (
      <div className="space-y-4 px-4 py-4 md:px-6" data-testid="company-detail-error">
        <ScreenTitle name={t('companiesTitle')} />
        <LoadError error={companyQuery.error} refetch={companyQuery.refetch} isFetching={companyQuery.isFetching} />
        <div>
          <Link to="/$slug/companies" params={{ slug }} className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}>
            {t('companyDetail.backToList')}
          </Link>
        </div>
      </div>
    );
  }

  if (!company) {
    return (
      <div className="space-y-4 px-4 py-4 md:px-6" data-testid="company-detail-not-found">
        <ScreenTitle name={t('companiesTitle')} />
        <Empty title={t('companyDetail.notFoundTitle')} hint={t('companyDetail.notFoundHint')} />
        <div>
          <Link to="/$slug/companies" params={{ slug }} className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}>
            {t('companyDetail.backToList')}
          </Link>
        </div>
      </div>
    );
  }

  const trimmedWebsite = company.website?.trim() ?? '';
  const safeWebsite = trimmedWebsite !== '' && isSafePartyWebsiteUrl(trimmedWebsite);
  const handlePartyMerged = (merged: { partyId: string; keepId: string }) => {
    toast(t('mergeSuccess'), 'success');
    if (merged.partyId !== company.id || merged.keepId === company.id) return;
    void navigate({
      to: '/$slug/companies/$companyId',
      params: { slug, companyId: merged.keepId },
      search: tab === 'all' ? {} : { tab },
      replace: true,
    }).catch(() => {});
  };
  const subtitleParts = [company.address, company.phone].filter((part): part is string => Boolean(part && part.trim() !== ''));

  return (
    <div className="px-4 py-4 md:px-6" data-testid="company-detail-page">
      <ScreenTitle name={company.name} />

      <nav aria-label={t('detail.breadcrumbLabel')} className="mb-3">
        <ol className="flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
          <li>
            <Link
              to="/$slug/companies"
              params={{ slug }}
              className={`inline-flex items-center text-muted-foreground hover:text-foreground hover:underline ${PHONE_TARGET}`}
              data-testid="company-detail-breadcrumb-list"
            >
              {t('companiesTitle')}
            </Link>
          </li>
          <li aria-hidden="true">/</li>
          <li aria-current="page" className="min-w-0 truncate font-medium text-foreground">
            {company.name}
          </li>
        </ol>
      </nav>

      <header className="mb-6 flex flex-wrap items-start justify-between gap-4 border-b border-border pb-4">
        <div className="flex min-w-0 items-start gap-3">
          <CompanyAvatar name={company.name} size="md" />
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate text-2xl font-semibold tracking-tight text-foreground" data-testid="company-detail-title">
                {company.name}
              </h1>
              {company.loyalty && (company.loyalty.orderCount > 0 || company.loyalty.isManualOverride) && (
                <LoyaltyTierBadge loyalty={company.loyalty} testId="company-detail-loyalty-badge" />
              )}
              {company.taxCode && (
                <Badge variant="outline" className="font-mono text-xs" data-testid="company-detail-mst-badge">
                  {company.taxCode}
                </Badge>
              )}
              <AiWrittenBadge actorOrigin={company.actorOrigin} tainted={company.tainted} />
              <ContactLifecycleBadges profile={company.profile} />
              {hygieneData && <ContactHygieneBadges emailRisk={hygieneData.emailRisk} mstRisk={hygieneData.mstRisk} />}
            </div>
            {subtitleParts.length > 0 && (
              <p className="text-sm text-muted-foreground" data-testid="company-detail-subtitle">
                {subtitleParts.join(' · ')}
              </p>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2" data-testid="company-detail-quick-actions">
          {canEdit && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={`gap-1.5 ${PHONE_TARGET}`}
              onClick={() => triggerQuickActivity('note', 'notes')}
              data-testid="company-quick-note"
            >
              <NoteIcon className="size-3.5" />
              <span>{t('detail.quickNote')}</span>
            </Button>
          )}
          {canEdit && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={`gap-1.5 ${PHONE_TARGET}`}
              onClick={() => setAddPersonOpen(true)}
              data-testid="company-quick-add-person"
            >
              <UserPlusIcon className="size-3.5" />
              <span>{t('companyDetail.quickAddPerson')}</span>
            </Button>
          )}
          {safeWebsite && (
            <a
              href={trimmedWebsite}
              target="_blank"
              rel="noopener noreferrer"
              className={buttonVariants({ variant: 'outline', size: 'sm', className: `gap-1.5 ${PHONE_TARGET}` })}
              data-testid="company-quick-website"
            >
              <GlobeIcon className="size-3.5" />
              <span>{t('companyDetail.quickWebsite')}</span>
            </a>
          )}
          {canEdit && (
            <Button
              type="button"
              size="sm"
              className={`gap-1.5 ${PHONE_TARGET}`}
              onClick={() => setCreateDealOpen(true)}
              data-testid="company-quick-deal"
            >
              <DealPlusIcon className="size-3.5" />
              <span>{t('detail.quickDeal')}</span>
            </Button>
          )}
        </div>
      </header>

      {canEdit && (
        <CrmPartyDuplicateHints
          partyId={company.id}
          canManage={canManageParty}
          enabled={orgMatchesSlug}
          onMerged={handlePartyMerged}
        />
      )}

      <div className="flex flex-col gap-6 lg:flex-row lg:items-start" data-testid="company-detail-columns">
        {/* Left structured column (360px on lg+): properties, hygiene, lifecycle, people, partner dossier, attention */}
        <aside className="w-full space-y-4 lg:w-[360px] lg:shrink-0" data-testid="company-detail-sidebar">
          <Card className="space-y-3 p-4" data-testid="company-properties-card">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-foreground">{t('companyDetail.propertiesTitle')}</h2>
              {canEdit && !editing && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={PHONE_TARGET}
                  onClick={() => setEditing(true)}
                  aria-label={t('editOf', { name: company.name })}
                  data-testid="company-detail-edit"
                >
                  {t('edit')}
                </Button>
              )}
            </div>

            {editing ? (
              <>
                <EditParty party={company} ns="contacts" kind={company.kind} onDone={() => setEditing(false)} />
                {canManageParty && (
                  <CrmMergePartySection contact={company} enabled={orgMatchesSlug} onMerged={handlePartyMerged} />
                )}
              </>
            ) : (
              <dl className="space-y-2.5 text-sm" data-testid="company-properties-list">
                <div className="grid grid-cols-[minmax(0,110px)_1fr] gap-2">
                  <dt className="text-subtle-foreground">{t('fields.taxCode')}</dt>
                  <dd className="min-w-0 font-mono text-xs text-foreground">{company.taxCode ?? t('none')}</dd>
                </div>
                <div className="grid grid-cols-[minmax(0,110px)_1fr] gap-2">
                  <dt className="text-subtle-foreground">{t('fields.website')}</dt>
                  <dd className="min-w-0 text-foreground">
                    {trimmedWebsite === '' ? (
                      t('none')
                    ) : safeWebsite ? (
                      <a
                        href={trimmedWebsite}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={`inline-flex items-center break-all text-link underline ${PHONE_TARGET}`}
                        data-testid="company-website-link"
                      >
                        {company.website}
                      </a>
                    ) : (
                      <span className="break-all" data-testid="company-website-text">
                        {company.website}
                      </span>
                    )}
                  </dd>
                </div>
                <div className="grid grid-cols-[minmax(0,110px)_1fr] gap-2">
                  <dt className="text-subtle-foreground">{t('fields.email')}</dt>
                  <dd className="min-w-0 break-all text-foreground">
                    {company.email ? (
                      <a href={`mailto:${company.email}`} className={`inline-flex items-center text-link underline-offset-4 hover:underline ${PHONE_TARGET}`}>
                        {company.email}
                      </a>
                    ) : (
                      t('none')
                    )}
                  </dd>
                </div>
                <div className="grid grid-cols-[minmax(0,110px)_1fr] gap-2">
                  <dt className="text-subtle-foreground">{t('fields.phone')}</dt>
                  <dd className="min-w-0 text-foreground">
                    {company.phone ? (
                      <a href={`tel:${company.phone.replace(/[^\d+]/g, '')}`} className={`inline-flex items-center text-link underline-offset-4 hover:underline ${PHONE_TARGET}`}>
                        {company.phone}
                      </a>
                    ) : (
                      t('none')
                    )}
                  </dd>
                </div>
                <div className="grid grid-cols-[minmax(0,110px)_1fr] gap-2">
                  <dt className="text-subtle-foreground">{t('fields.address')}</dt>
                  <dd className="min-w-0 text-foreground">{company.address ?? t('none')}</dd>
                </div>
                <div className="grid grid-cols-[minmax(0,110px)_1fr] gap-2" data-testid="company-referrals">
                  <dt className="text-subtle-foreground">{t('referrals.label')}</dt>
                  <dd className="min-w-0 text-foreground tabular-nums">
                    {t('referrals.summary', {
                      customers: f.number(company.referrals.customers),
                      won: f.number(company.referrals.won),
                    })}
                  </dd>
                </div>
              </dl>
            )}

            {!editing && (
              <CrmPartyDuplicatesList
                partyId={company.id}
                partyName={company.name}
                canManage={canManageParty}
                enabled={orgMatchesSlug}
              />
            )}

            {!editing && hygieneData && (
              <HygieneRiskBanner
                emailRisk={hygieneData.emailRisk}
                mstRisk={hygieneData.mstRisk}
                mxStatus={hygieneData.mxStatus}
                checkedEmail={hygieneData.checkedEmail}
                partyId={company.id}
                canEdit={canEdit}
                aiEnabled={isCrmAiEnabled()}
                onEditContact={() => setEditing(true)}
              />
            )}
          </Card>

          <PartyLoyaltyCard
            key={`loyalty-${company.id}`}
            partyId={company.id}
            canEdit={canEdit}
            canManage={canManage}
            initialLoyalty={company.loyalty ?? null}
          />

          <PartyServicePacksCard
            key={`service-packs-${company.id}`}
            partyId={company.id}
            partyName={company.name}
            canEdit={canEdit}
            canManage={canManage}
          />

          <PartyPriceListCard
            key={`pricelist-${company.id}`}
            partyId={company.id}
            initialPriceListId={company.profile?.priceListId ?? null}
            canManage={canManage}
          />

          {!editing && (
            <ContactLifecycleEditor
              key={`lc-${company.id}`}
              partyId={company.id}
              partyKind={company.kind}
              initialProfile={company.profile}
              canEdit={canEdit}
            />
          )}

          <CrmCustomFieldsSection
            key={`cf-${company.id}`}
            entityType={company.kind === 'organization' ? 'company' : 'contact'}
            entityId={company.id}
            canEdit={canEdit}
          />

          <Card className="p-4">
            {company.kind === 'organization' ? (
              <CompanyPeople company={company} canEdit={canEdit} />
            ) : (
              <PersonCompany person={company} canEdit={canEdit} />
            )}
          </Card>

          {company.kind === 'organization' && (
            <Card className="p-4">
              <CompanyDossierPanel
                key={`company-dossier-${company.id}`}
                partyId={company.id}
                canEdit={canEdit}
                headingId={`company-dossier-heading-${company.id}`}
              />
            </Card>
          )}

          {canEdit && !editing && (
            <ContactProfileSuggestions
              key={company.id}
              partyId={company.id}
              hasCompany={false}
              canEdit={canEdit}
            />
          )}

          <Card className="p-4">
            <ContactAttention partyId={company.id} canEdit={canEdit} />
          </Card>
        </aside>

        {/* Right Apollo 6-tab workspace */}
        <PartyDetailWorkspace
          contact={company}
          slug={slug}
          canEdit={canEdit}
          tab={tab}
          onTabChange={selectTab}
          composerRequest={composerRequest}
        />
      </div>

      {canEdit && (
        <CreateDealDialog
          open={createDealOpen}
          onOpenChange={setCreateDealOpen}
          members={org.data?.members ?? []}
          stages={stages.data}
          presetParty={{
            id: company.id,
            name: company.name,
            kind: company.kind,
            taxCode: company.taxCode,
          }}
        />
      )}

      {canEdit && (
        <AddContactPanel
          kind="person"
          open={addPersonOpen}
          presetCompany={company.kind === 'organization' ? { id: company.id, name: company.name } : null}
          onOpenChange={setAddPersonOpen}
          onSaved={(_added, another) => {
            if (!another) setAddPersonOpen(false);
          }}
          onOpenSaved={(added) => {
            setAddPersonOpen(false);
            void navigate({
              to: '/$slug/contacts/$contactId',
              params: { slug, contactId: added.partyId },
              search: {},
            }).catch(() => {});
          }}
          onOpenExisting={(hit) => {
            setAddPersonOpen(false);
            if (hit.kind === 'organization') {
              void navigate({
                to: '/$slug/companies/$companyId',
                params: { slug, companyId: hit.id },
                search: {},
              }).catch(() => {});
            } else {
              void navigate({
                to: '/$slug/contacts/$contactId',
                params: { slug, contactId: hit.id },
                search: {},
              }).catch(() => {});
            }
          }}
        />
      )}
    </div>
  );
}
