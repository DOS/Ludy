// SPDX-License-Identifier: AGPL-3.0-only
// Dedicated 2-column Contact Detail page (#10565):
// - Breadcrumb (Contacts > Name), header with lifecycle/hygiene/AI badges and quick actions (Note, Call, Email, Create deal).
// - Left column (w-full lg:w-[360px] lg:shrink-0): strictly WCAG-valid properties <dl>, inline EditParty, HygieneRiskBanner,
//   ContactLifecycleEditor, PersonCompany (or CompanyPeople + CompanyDossierPanel when an organization is opened via legacy
//   /contacts?c=<orgId> link), ContactProfileSuggestions, and ContactAttention.
// - Right column (min-w-0 flex-1): Apollo-style 6-tab PartyDetailWorkspace.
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
import { AiWrittenBadge } from '../components/ai-written-badge.tsx';
import { CompanyAvatar } from '../components/company-avatar.tsx';
import { CompanyDossierPanel } from '../components/company-dossier-panel.tsx';
import { CrmCustomFieldsSection } from '../components/crm-custom-fields-section.tsx';
import { CompanyPeople, PersonCompany } from '../components/company-link.tsx';
import { ContactAttention } from '../components/contact-attention.tsx';
import { ContactPortalCard } from '../components/contact-portal-card.tsx';
import { PartyReferralCard } from '../components/party-referral-card.tsx';
import { ContactLifecycleBadges, ContactLifecycleEditor } from '../components/contact-lifecycle.tsx';
import { ContactProfileSuggestions } from '../components/contact-profile-suggestions.tsx';
import {
  ContactHygieneBadges,
  HygieneRiskBanner,
  isCrmAiEnabled,
  readPartyHygieneResult,
} from '../components/crm-hygiene-badge.tsx';
import { CreateDealDialog } from '../components/deal-create-dialog.tsx';
import { PartyConversionConsentCard } from '../components/party-conversion-consent-card.tsx';
import { LoyaltyTierBadge, PartyLoyaltyCard } from '../components/loyalty-badge.tsx';
import { PartyLeadScoreCard } from '../components/lead-score-pill.tsx';
import { MeetingMemoryTimelineCard } from '../components/meeting-memory-timeline-card.tsx';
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

const CONTACT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

function PhoneIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
    </svg>
  );
}

function MailIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <rect x="2" y="4" width="20" height="16" rx="2" />
      <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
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

function ContactDetailSkeleton() {
  return (
    <div className="space-y-6 px-4 py-4 md:px-6" data-testid="contact-detail-loading">
      <Skeleton className="h-4 w-44" />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-2">
          <Skeleton className="h-8 w-64" />
          <Skeleton className="h-4 w-40" />
        </div>
        <div className="flex gap-2">
          <Skeleton className="h-9 w-24" />
          <Skeleton className="h-9 w-24" />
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

export function ContactDetailPage() {
  const { slug, contactId } = useParams({ strict: false }) as { slug: string; contactId: string };
  const routeSearch = useSearch({ strict: false }) as { tab?: string } | undefined;
  const navigate = useNavigate();
  const t = useTranslations('contacts');
  const f = useFormat();

  const normalizedId = typeof contactId === 'string' && CONTACT_UUID_RE.test(contactId) ? contactId.toLowerCase() : null;
  const urlTab: PartyDetailTab = isPartyDetailTab(routeSearch?.tab) ? routeSearch.tab : 'all';

  const [tab, setTab] = useState<PartyDetailTab>(urlTab);
  const [syncKey, setSyncKey] = useState({ id: normalizedId, urlTab });
  const [editing, setEditing] = useState(false);
  const [createDealOpen, setCreateDealOpen] = useState(false);
  const [composerRequest, setComposerRequest] = useState<{ kind: CrmActivityKind; seq: number } | null>(null);
  const composerSeqRef = useRef(0);

  if (syncKey.id !== normalizedId || syncKey.urlTab !== urlTab) {
    const idChanged = syncKey.id !== normalizedId;
    setSyncKey({ id: normalizedId, urlTab });
    setTab(urlTab);
    if (idChanged) {
      setEditing(false);
      setCreateDealOpen(false);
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

  const contactQuery = useQuery({
    ...orpc.crm.contacts.get.queryOptions({
      input: { partyId: normalizedId ?? '00000000-0000-0000-0000-000000000000' },
    }),
    enabled: normalizedId !== null,
    retry: false,
  });

  const contact = normalizedId !== null ? (contactQuery.data ?? null) : null;

  // Redirect organizations opened via /contacts/$contactId (e.g. legacy /contacts?c=<orgId>) to the dedicated Company Detail page (#10566).
  useEffect(() => {
    if (!contact || contact.kind !== 'organization') return;
    void navigate({
      to: '/$slug/companies/$companyId',
      params: { slug, companyId: contact.id },
      search: urlTab === 'all' ? {} : { tab: urlTab },
      replace: true,
    }).catch(() => {});
  }, [contact, navigate, slug, urlTab]);

  const hygieneQuery = useQuery({
    ...orpc.crm.contacts.hygiene.queryOptions({
      input: { partyId: contact?.id ?? '00000000-0000-0000-0000-000000000000', checkMx: false },
    }),
    enabled: contact !== null,
    retry: false,
    staleTime: 60_000,
  });
  const hygieneData = readPartyHygieneResult(hygieneQuery.data);

  const selectTab = (next: PartyDetailTab) => {
    setTab(next);
    setComposerRequest(null);
    if (!normalizedId) return;
    void navigate({
      to: '/$slug/contacts/$contactId',
      params: { slug, contactId: normalizedId },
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
      to: '/$slug/contacts/$contactId',
      params: { slug, contactId: normalizedId },
      search: targetTab === 'all' ? {} : { tab: targetTab },
      replace: true,
      resetScroll: false,
    }).catch(() => {});
  };

  if (normalizedId === null) {
    return (
      <div className="space-y-4 px-4 py-4 md:px-6" data-testid="contact-detail-not-found">
        <ScreenTitle name={t('title')} />
        <Empty title={t('detail.notFoundTitle')} hint={t('detail.notFoundHint')} />
        <div>
          <Link to="/$slug/contacts" params={{ slug }} className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}>
            {t('detail.backToList')}
          </Link>
        </div>
      </div>
    );
  }

  if (contactQuery.isLoading && !contact) {
    return (
      <>
        <ScreenTitle name={t('title')} />
        <ContactDetailSkeleton />
      </>
    );
  }

  if (contactQuery.error && !contact) {
    return (
      <div className="space-y-4 px-4 py-4 md:px-6" data-testid="contact-detail-error">
        <ScreenTitle name={t('title')} />
        <LoadError error={contactQuery.error} refetch={contactQuery.refetch} isFetching={contactQuery.isFetching} />
        <div>
          <Link to="/$slug/contacts" params={{ slug }} className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}>
            {t('detail.backToList')}
          </Link>
        </div>
      </div>
    );
  }

  if (!contact) {
    return (
      <div className="space-y-4 px-4 py-4 md:px-6" data-testid="contact-detail-not-found">
        <ScreenTitle name={t('title')} />
        <Empty title={t('detail.notFoundTitle')} hint={t('detail.notFoundHint')} />
        <div>
          <Link to="/$slug/contacts" params={{ slug }} className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}>
            {t('detail.backToList')}
          </Link>
        </div>
      </div>
    );
  }

  const trimmedWebsite = contact.website?.trim() ?? '';
  const safeWebsite = trimmedWebsite !== '' && isSafePartyWebsiteUrl(trimmedWebsite);
  const handlePartyMerged = (merged: { partyId: string; keepId: string }) => {
    toast(t('mergeSuccess'), 'success');
    if (merged.partyId !== contact.id || merged.keepId === contact.id) return;
    void navigate({
      to: '/$slug/contacts/$contactId',
      params: { slug, contactId: merged.keepId },
      search: tab === 'all' ? {} : { tab },
      replace: true,
    }).catch(() => {});
  };
  const subtitleParts = [
    contact.kind === 'person' ? contact.jobTitle : null,
    contact.kind === 'person' ? contact.company?.name : null,
  ].filter((part): part is string => Boolean(part && part.trim() !== ''));

  return (
    <div className="px-4 py-4 md:px-6" data-testid="contact-detail-page">
      <ScreenTitle name={contact.name} />

      <nav aria-label={t('detail.breadcrumbLabel')} className="mb-3">
        <ol className="flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
          <li>
            <Link
              to="/$slug/contacts"
              params={{ slug }}
              className={`inline-flex items-center text-muted-foreground hover:text-foreground hover:underline ${PHONE_TARGET}`}
              data-testid="contact-detail-breadcrumb-list"
            >
              {t('title')}
            </Link>
          </li>
          <li aria-hidden="true">/</li>
          <li aria-current="page" className="min-w-0 truncate font-medium text-foreground">
            {contact.name}
          </li>
        </ol>
      </nav>

      <header className="mb-6 flex flex-wrap items-start justify-between gap-4 border-b border-border pb-4">
        <div className="flex min-w-0 items-start gap-3">
          {(contact.kind === 'organization' || contact.company) && (
            <CompanyAvatar name={contact.kind === 'organization' ? contact.name : contact.company!.name} size="md" />
          )}
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate text-2xl font-semibold tracking-tight text-foreground" data-testid="contact-detail-title">
                {contact.name}
              </h1>
              {contact.loyalty && (contact.loyalty.orderCount > 0 || contact.loyalty.isManualOverride) && (
                <LoyaltyTierBadge loyalty={contact.loyalty} testId="contact-detail-loyalty-badge" />
              )}
              {contact.kind === 'organization' && (
                <Badge variant="outline" data-testid="contact-detail-kind-badge">
                  {t('kind.organization')}
                </Badge>
              )}
              <AiWrittenBadge actorOrigin={contact.actorOrigin} tainted={contact.tainted} />
              <ContactLifecycleBadges profile={contact.profile} />
              {hygieneData && <ContactHygieneBadges emailRisk={hygieneData.emailRisk} mstRisk={hygieneData.mstRisk} />}
            </div>
            {subtitleParts.length > 0 && (
              <p className="text-sm text-muted-foreground" data-testid="contact-detail-subtitle">
                {subtitleParts.join(' · ')}
              </p>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2" data-testid="contact-detail-quick-actions">
          {canEdit && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={`gap-1.5 ${PHONE_TARGET}`}
              onClick={() => triggerQuickActivity('note', 'notes')}
              data-testid="contact-quick-note"
            >
              <NoteIcon className="size-3.5" />
              <span>{t('detail.quickNote')}</span>
            </Button>
          )}
          {canEdit ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={`gap-1.5 ${PHONE_TARGET}`}
              onClick={() => triggerQuickActivity('call', 'calls')}
              data-testid="contact-quick-call"
            >
              <PhoneIcon className="size-3.5" />
              <span>{t('detail.quickCall')}</span>
            </Button>
          ) : contact.phone ? (
            <a
              href={`tel:${contact.phone.replace(/[^\d+]/g, '')}`}
              className={buttonVariants({ variant: 'outline', size: 'sm', className: `gap-1.5 ${PHONE_TARGET}` })}
              data-testid="contact-quick-call"
            >
              <PhoneIcon className="size-3.5" />
              <span>{t('detail.quickCall')}</span>
            </a>
          ) : null}
          {contact.email ? (
            <a
              href={`mailto:${contact.email}`}
              className={buttonVariants({ variant: 'outline', size: 'sm', className: `gap-1.5 ${PHONE_TARGET}` })}
              data-testid="contact-quick-email"
            >
              <MailIcon className="size-3.5" />
              <span>{t('detail.quickEmail')}</span>
            </a>
          ) : (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={`gap-1.5 ${PHONE_TARGET}`}
              onClick={() => selectTab('email')}
              data-testid="contact-quick-email"
            >
              <MailIcon className="size-3.5" />
              <span>{t('detail.quickEmail')}</span>
            </Button>
          )}
          {canEdit && (
            <Button
              type="button"
              size="sm"
              className={`gap-1.5 ${PHONE_TARGET}`}
              onClick={() => setCreateDealOpen(true)}
              data-testid="contact-quick-deal"
            >
              <DealPlusIcon className="size-3.5" />
              <span>{t('detail.quickDeal')}</span>
            </Button>
          )}
        </div>
      </header>

      {canEdit && (
        <CrmPartyDuplicateHints
          partyId={contact.id}
          canManage={canManageParty}
          enabled={orgMatchesSlug}
          onMerged={handlePartyMerged}
        />
      )}

      <div className="flex flex-col gap-6 lg:flex-row lg:items-start" data-testid="contact-detail-columns">
        {/* Left structured column (360px on lg+): properties, hygiene, lifecycle, company/people, profile suggestions, attention */}
        <aside className="w-full space-y-4 lg:w-[360px] lg:shrink-0" data-testid="contact-detail-sidebar">
          <Card className="space-y-3 p-4" data-testid="contact-properties-card">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-foreground">{t('detail.propertiesTitle')}</h2>
              {canEdit && !editing && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className={PHONE_TARGET}
                  onClick={() => setEditing(true)}
                  aria-label={t('editOf', { name: contact.name })}
                  data-testid="contact-detail-edit"
                >
                  {t('edit')}
                </Button>
              )}
            </div>

            {editing ? (
              <>
                <EditParty party={contact} ns="contacts" kind={contact.kind} onDone={() => setEditing(false)} />
                {canManageParty && (
                  <CrmMergePartySection contact={contact} enabled={orgMatchesSlug} onMerged={handlePartyMerged} />
                )}
              </>
            ) : (
              <dl className="space-y-2.5 text-sm" data-testid="contact-properties-list">
                <div className="grid grid-cols-[minmax(0,110px)_1fr] gap-2">
                  <dt className="text-subtle-foreground">{t('fields.email')}</dt>
                  <dd className="min-w-0 break-all text-foreground">
                    {contact.email ? (
                      <a href={`mailto:${contact.email}`} className="text-link underline-offset-4 hover:underline">
                        {contact.email}
                      </a>
                    ) : (
                      t('none')
                    )}
                  </dd>
                </div>
                <div className="grid grid-cols-[minmax(0,110px)_1fr] gap-2">
                  <dt className="text-subtle-foreground">{t('fields.phone')}</dt>
                  <dd className="min-w-0 text-foreground">
                    {contact.phone ? (
                      <a href={`tel:${contact.phone.replace(/[^\d+]/g, '')}`} className="text-link underline-offset-4 hover:underline">
                        {contact.phone}
                      </a>
                    ) : (
                      t('none')
                    )}
                  </dd>
                </div>
                {(contact.kind === 'person' || contact.jobTitle) && (
                  <div className="grid grid-cols-[minmax(0,110px)_1fr] gap-2">
                    <dt className="text-subtle-foreground">{t('fields.jobTitle')}</dt>
                    <dd className="min-w-0 text-foreground">{contact.jobTitle ?? t('none')}</dd>
                  </div>
                )}
                {contact.kind === 'person' && (
                  <div className="grid grid-cols-[minmax(0,110px)_1fr] gap-2">
                    <dt className="text-subtle-foreground">{t('company.label')}</dt>
                    <dd className="min-w-0 text-foreground">
                      {contact.company ? (
                        <Link
                          to="/$slug/companies/$companyId"
                          params={{ slug, companyId: contact.company.id }}
                          search={{}}
                          className={`inline-flex items-center text-link underline-offset-4 hover:underline ${PHONE_TARGET}`}
                          data-testid="contact-detail-company-link"
                        >
                          {contact.company.name}
                        </Link>
                      ) : (
                        t('company.none')
                      )}
                    </dd>
                  </div>
                )}
                {(contact.kind === 'organization' || contact.taxCode) && (
                  <div className="grid grid-cols-[minmax(0,110px)_1fr] gap-2">
                    <dt className="text-subtle-foreground">{t('fields.taxCode')}</dt>
                    <dd className="min-w-0 font-mono text-xs text-foreground">{contact.taxCode ?? t('none')}</dd>
                  </div>
                )}
                {(contact.kind === 'organization' || trimmedWebsite !== '') && (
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
                          className="break-all text-link underline"
                          data-testid="contact-website-link"
                        >
                          {contact.website}
                        </a>
                      ) : (
                        <span className="break-all" data-testid="contact-website-text">
                          {contact.website}
                        </span>
                      )}
                    </dd>
                  </div>
                )}
                <div className="grid grid-cols-[minmax(0,110px)_1fr] gap-2">
                  <dt className="text-subtle-foreground">{t('fields.address')}</dt>
                  <dd className="min-w-0 text-foreground">{contact.address ?? t('none')}</dd>
                </div>
                <div className="grid grid-cols-[minmax(0,110px)_1fr] gap-2" data-testid="contact-referrals">
                  <dt className="text-subtle-foreground">{t('referrals.label')}</dt>
                  <dd className="min-w-0 text-foreground tabular-nums">
                    {t('referrals.summary', {
                      customers: f.number(contact.referrals.customers),
                      won: f.number(contact.referrals.won),
                    })}
                  </dd>
                </div>
              </dl>
            )}

            {!editing && (
              <CrmPartyDuplicatesList
                partyId={contact.id}
                partyName={contact.name}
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
                partyId={contact.id}
                canEdit={canEdit}
                aiEnabled={isCrmAiEnabled()}
                onEditContact={() => setEditing(true)}
              />
            )}
          </Card>

          <PartyLeadScoreCard
            key={`lead-score-${contact.id}`}
            partyId={contact.id}
            canEdit={canEdit}
            canManage={canManage}
          />

          <MeetingMemoryTimelineCard
            key={`contact-memory-${contact.id}`}
            slug={slug}
            orgId={org.data?.orgId}
            orgRole={org.data?.role}
            orgMembers={org.data?.members}
            kind="party"
            targetId={contact.id}
          />

          <PartyLoyaltyCard
            key={`loyalty-${contact.id}`}
            partyId={contact.id}
            canEdit={canEdit}
            canManage={canManage}
            initialLoyalty={contact.loyalty ?? null}
          />

          <PartyServicePacksCard
            key={`service-packs-${contact.id}`}
            partyId={contact.id}
            partyName={contact.name}
            canEdit={canEdit}
            canManage={canManage}
          />

          <PartyPriceListCard
            key={`pricelist-${contact.id}`}
            partyId={contact.id}
            initialPriceListId={contact.profile?.priceListId ?? null}
            canManage={canManage}
          />

          {contact.kind === 'person' && (
            <PartyConversionConsentCard
              key={`capi-consent-${contact.id}`}
              partyId={contact.id}
              canEdit={canEdit}
            />
          )}

          {!editing && (
            <ContactLifecycleEditor
              key={`lc-${contact.id}`}
              partyId={contact.id}
              partyKind={contact.kind}
              initialProfile={contact.profile}
              canEdit={canEdit}
            />
          )}

          <CrmCustomFieldsSection
            key={`cf-${contact.id}`}
            entityType={contact.kind === 'organization' ? 'company' : 'contact'}
            entityId={contact.id}
            canEdit={canEdit}
          />

          <Card className="p-4">
            {contact.kind === 'person' ? (
              <PersonCompany person={contact} canEdit={canEdit} />
            ) : (
              <CompanyPeople company={contact} canEdit={canEdit} />
            )}
          </Card>

          {contact.kind === 'organization' && (
            <Card className="p-4">
              <CompanyDossierPanel
                key={`company-dossier-${contact.id}`}
                partyId={contact.id}
                canEdit={canEdit}
                headingId={`company-dossier-heading-${contact.id}`}
              />
            </Card>
          )}

          {canEdit && !editing && (
            <ContactProfileSuggestions
              key={contact.id}
              partyId={contact.id}
              hasCompany={contact.company !== null}
              canEdit={canEdit}
            />
          )}

          <ContactPortalCard
            key={`portal-${contact.id}`}
            slug={slug}
            partyId={contact.id}
            canEdit={canEdit}
          />

          <PartyReferralCard
            key={`referral-${contact.id}`}
            partyId={contact.id}
            canEdit={canEdit}
            canManage={canManage}
          />

          <Card className="p-4">
            <ContactAttention partyId={contact.id} canEdit={canEdit} />
          </Card>
        </aside>

        {/* Right Apollo 6-tab workspace */}
        <PartyDetailWorkspace
          contact={contact}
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
            id: contact.id,
            name: contact.name,
            kind: contact.kind,
            taxCode: contact.taxCode,
          }}
        />
      )}
    </div>
  );
}
