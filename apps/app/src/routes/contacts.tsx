// SPDX-License-Identifier: AGPL-3.0-only
// Contacts (CRM plan 6, step K4, #2228): the people and companies of the org, which are its parties, as two lists (#2438: Người liên hệ and Công ty, the same
// screen with the kind fixed) to search, filter and save views of; a person shows the company they work at and a company its people and open deals. Search ignores Vietnamese marks and finds a phone number written any way ("nguyen" finds
// "Nguyễn"); the tabs above the filter bar open the member's own views and the org's shared ones. Owners, admins and
// members add a contact in a side panel (components/add-contact-panel.tsx) and edit one on its row (a tax code can be added, never changed); viewers read. A row opens a panel with the
// contact's details, its notes (with the notes module) and its timeline.
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  PARTY_LIFECYCLE_STAGES,
  TARGET_ACCOUNT_TIERS,
  isSafePartyWebsiteUrl,
  type Contact,
  type CrmHygieneBatchItem,
  type FilterAst,
  type PartyLifecycleStage,
  type SavedViewSort,
  type TargetAccountTier,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { AddContactPanel } from '../components/add-contact-panel.tsx';
import { CompanyAvatar } from '../components/company-avatar.tsx';
import { CompanyPeople, PersonCompany } from '../components/company-link.tsx';
import { ContactAttention } from '../components/contact-attention.tsx';
import { CompanyDossierPanel } from '../components/company-dossier-panel.tsx';
import { ContactDeals } from '../components/contact-deals.tsx';
import { ContactProjectsStrip } from '../components/projects/contact-projects-strip.tsx';
import { ContactHygieneBadges, HygieneRiskBanner, indexHygieneBatch, isCrmAiEnabled, readPartyHygieneResult } from '../components/crm-hygiene-badge.tsx';
import { ContactLifecycleBadges, ContactLifecycleEditor } from '../components/contact-lifecycle.tsx';
import { ContactProfileSuggestions } from '../components/contact-profile-suggestions.tsx';
import { CrmEnrichmentPanel } from '../components/crm-enrichment-panel.tsx';
import { DealActivityTimeline } from '../components/deal-activity-timeline.tsx';
import { LinkedMeetings, meetingsInstalled } from '../components/linked-meetings.tsx';
import { RecordNotesPanel, notesInstalled } from '../components/notes-panel.tsx';
import { EditParty } from '../components/party-edit.tsx';
import { DataTable, Empty, ErrorText, LoadError, PageHeader, RowsSkeleton, TableSkeleton } from '../components/ui.tsx';
import { ConditionChips } from '../components/condition-chips.tsx';
import { ViewTabs, type ViewState } from '../components/view-tabs.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { isModuleDeployed } from '../lib/cross-app-modules.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useDebounced } from '../lib/use-debounced.ts';
import {
  CONTACT_SORT_OPTIONS,
  EMPTY_CONTACT_FILTER,
  astToContactFilter,
  contactFilterToAst,
  sortOfValue,
  sortValue,
  type ContactFilterState,
  type Tri,
} from '../lib/contact-filter.ts';
import { AiWrittenBadge } from '../components/ai-written-badge.tsx';

const SCOPE = 'crm.party';
// The search waits for a pause in typing, so one request goes out per word and not per key.
const SEARCH_PAUSE_MS = 300;
// The words of each sort option, by its `field:dir` value.
const SORT_LABELS: Record<string, 'sort.name_asc' | 'sort.name_desc' | 'sort.created_asc' | 'sort.created_desc' | 'sort.updated_asc' | 'sort.updated_desc'> = {
  'name:asc': 'sort.name_asc',
  'name:desc': 'sort.name_desc',
  'created:asc': 'sort.created_asc',
  'created:desc': 'sort.created_desc',
  'updated:asc': 'sort.updated_asc',
  'updated:desc': 'sort.updated_desc',
};

// The conversations linked to this contact (#2333): the channel, kind, status and last message time, with a link to the
// Inbox thread. Message bodies stay in the Inbox and are never read or copied here.
function ContactConversations({ partyId }: { partyId: string }) {
  const t = useTranslations('contacts');
  const tc = useTranslations('conversations');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const conversations = useQuery(orpc.crm.contacts.conversations.queryOptions({ input: { partyId } }));
  return (
    <div data-testid="contact-conversations" className="mt-3">
      <p className="mb-2 text-sm font-medium text-muted-foreground">{t('conversations.title')}</p>
      {conversations.isLoading ? (
        <RowsSkeleton rows={2} />
      ) : conversations.error ? (
        <LoadError error={conversations.error} refetch={conversations.refetch} isFetching={conversations.isFetching} />
      ) : (conversations.data?.length ?? 0) === 0 ? (
        <Empty compact title={t('conversations.empty')} />
      ) : (
        <ul className="space-y-1 text-sm">
          {conversations.data?.map((c) => (
            <li key={c.id} className="flex flex-wrap items-center gap-x-2">
              <Link to="/$slug/social/inbox" params={{ slug }} search={{ c: c.id }} className="font-medium text-link underline">
                {c.channel.displayName}
              </Link>
              <span className="text-xs text-muted-foreground">{tc(`kind.${c.kind}`)}</span>
              <Badge variant="outline">{tc(`status.${c.status}`)}</Badge>
              {c.lastMessageAt && (
                <time dateTime={c.lastMessageAt} className="text-xs text-subtle-foreground">
                  {f.dateTime(c.lastMessageAt)}
                </time>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// A contact's own timeline: what happened to it, oldest first, in fixed words.
function ContactTimeline({ partyId }: { partyId: string }) {
  const t = useTranslations('contacts');
  const f = useFormat();
  const timeline = useQuery(orpc.parties.timeline.queryOptions({ input: { partyId } }));
  return (
    <div data-testid="contact-timeline">
      <p className="mb-2 text-sm font-medium text-muted-foreground">{t('timeline')}</p>
      {timeline.isLoading ? (
        <RowsSkeleton rows={3} />
      ) : timeline.error ? (
        <LoadError error={timeline.error} refetch={timeline.refetch} isFetching={timeline.isFetching} />
      ) : (timeline.data?.items.length ?? 0) === 0 ? (
        <Empty compact title={t('timelineEmpty')} />
      ) : (
        <ol className="space-y-1 text-sm">
          {timeline.data?.items.map((e) => (
            <li key={e.id} className="flex flex-wrap gap-x-2">
              <time dateTime={e.at} className="text-xs text-subtle-foreground">
                {f.dateTime(e.at)}
              </time>
              <span className="text-foreground">{e.summary}</span>
              {e.actorName && <span className="text-xs text-subtle-foreground">{e.actorName}</span>}
              <AiWrittenBadge actorOrigin={e.actorOrigin} />
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

// The right-side Sheet for a contact (#7072, matching DealSheet): 3 tabs for Overview, Deals & Conversations, Notes & History.
function ContactSheet({ contact, canEdit, onClose }: { contact: Contact; canEdit: boolean; onClose: () => void }) {
  const t = useTranslations('contacts');
  const tn = useTranslations('notes');
  const common = useTranslations('common');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const [editing, setEditing] = useState(false);
  const [tab, setTab] = useState<'overview' | 'deals' | 'notes'>('overview');
  const hygiene = useQuery({
    ...orpc.crm.contacts.hygiene.queryOptions({ input: { partyId: contact.id, checkMx: false } }),
    retry: false,
  });
  const hygieneData = readPartyHygieneResult(hygiene.data);
  const summary = [
    contact.kind === 'person' ? contact.company?.name : contact.taxCode,
    contact.phone,
    contact.email,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <Sheet open disablePointerDismissal={editing} onOpenChange={(open) => !open && onClose()}>
      <SheetContent closeLabel={common('close')} className="sm:max-w-2xl" data-testid="contact-sheet">
        <SheetHeader>
          <div className="flex items-center gap-2.5">
            {contact.kind === 'organization' && <CompanyAvatar name={contact.name} size="md" />}
            <SheetTitle>{contact.name}</SheetTitle>
          </div>
          <AiWrittenBadge actorOrigin={contact.actorOrigin} tainted={contact.tainted} showHint />
          {summary && <SheetDescription>{summary}</SheetDescription>}
        </SheetHeader>
        <SheetBody className="space-y-4">
          <Tabs value={tab} onValueChange={(v) => setTab(v as 'overview' | 'deals' | 'notes')}>
            <TabsList aria-label={t('sheet.tabsLabel')} className="scroll-fade-x w-full justify-start overflow-x-auto">
              <TabsTrigger value="overview" data-testid="contact-tab-overview">
                {t('sheet.overview')}
              </TabsTrigger>
              <TabsTrigger value="deals" data-testid="contact-tab-deals">
                {t('sheet.dealsAndConversations')}
              </TabsTrigger>
              <TabsTrigger value="notes" data-testid="contact-tab-notes">
                {t('sheet.notesAndHistory')}
              </TabsTrigger>
            </TabsList>

            <TabsContent value="overview" keepMounted className="space-y-4 pt-3">
              {editing ? (
                <EditParty party={contact} ns="contacts" kind={contact.kind} onDone={() => setEditing(false)} />
              ) : (
                <>
                  <dl className="grid gap-x-6 gap-y-1.5 text-sm sm:grid-cols-2">
                    {(['address', 'email', 'phone', 'taxCode'] as const).map((key) => (
                      <div key={key} className="flex gap-2">
                        <dt className="text-subtle-foreground">{t(`fields.${key}`)}</dt>
                        <dd className="text-foreground">{contact[key] ?? t('none')}</dd>
                      </div>
                    ))}
                    {contact.jobTitle && (
                      <div className="flex gap-2">
                        <dt className="text-subtle-foreground">{t('fields.jobTitle')}</dt>
                        <dd className="text-foreground">{contact.jobTitle}</dd>
                      </div>
                    )}
                    {contact.website && (
                      <div className="flex gap-2">
                        <dt className="text-subtle-foreground">{t('fields.website')}</dt>
                        <dd className="text-foreground">
                          {isSafePartyWebsiteUrl(contact.website.trim()) ? (
                            <a href={contact.website.trim()} target="_blank" rel="noopener noreferrer" className="break-all text-link underline">
                              {contact.website}
                            </a>
                          ) : (
                            <span className="break-all">{contact.website}</span>
                          )}
                        </dd>
                      </div>
                    )}
                    <div className="flex gap-2 sm:col-span-2" data-testid="contact-referrals">
                      <dt className="text-subtle-foreground">{t('referrals.label')}</dt>
                      <dd className="text-foreground tabular-nums">
                        {t('referrals.summary', { customers: f.number(contact.referrals.customers), won: f.number(contact.referrals.won) })}
                      </dd>
                    </div>
                  </dl>
                  {canEdit && (
                    <Button variant="outline" size="sm" className={PHONE_TARGET} onClick={() => setEditing(true)} aria-label={t('editOf', { name: contact.name })}>
                      {t('edit')}
                    </Button>
                  )}
                  {hygieneData && (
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
                </>
              )}
              {canEdit && !editing && <ContactProfileSuggestions key={contact.id} partyId={contact.id} hasCompany={contact.company !== null} canEdit={canEdit} />}
              {!editing && <ContactLifecycleEditor key={`lc-${contact.id}`} partyId={contact.id} initialProfile={contact.profile} canEdit={canEdit} />}
              {contact.kind === 'person' ? <PersonCompany person={contact} canEdit={canEdit} /> : <CompanyPeople company={contact} canEdit={canEdit} />}
              {contact.kind === 'organization' && (
                <CompanyDossierPanel
                  key={`company-dossier-${contact.id}`}
                  partyId={contact.id}
                  canEdit={canEdit}
                  headingId={`company-dossier-heading-${contact.id}`}
                />
              )}
              <ContactAttention partyId={contact.id} canEdit={canEdit} />
            </TabsContent>

            <TabsContent value="deals" keepMounted className="space-y-4 pt-3">
              <ContactDeals contact={contact} canEdit={canEdit} />
              {isModuleDeployed('projects') && (
                <ContactProjectsStrip
                  key={`projects:${slug}:${contact.id}`}
                  partyId={contact.id}
                  slug={slug}
                  canWrite={canEdit}
                />
              )}
              <ContactConversations partyId={contact.id} />
              {meetingsInstalled() && <LinkedMeetings kind="party" targetId={contact.id} />}
            </TabsContent>

            <TabsContent value="notes" keepMounted className="space-y-4 pt-3">
              <DealActivityTimeline
                key={`party-activity-${contact.id}`}
                mode="party"
                partyId={contact.id}
                partyName={contact.name}
                canEdit={canEdit}
              />
              {notesInstalled() && <RecordNotesPanel slug={slug} target={{ targetType: 'kernel.party', targetId: contact.id }} headingId={`notes-${contact.id}`} label={tn('panel.toggleOf', { name: contact.name })} />}
              <ContactTimeline partyId={contact.id} />
            </TabsContent>
          </Tabs>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

const TRI: Tri[] = ['', 'yes', 'no'];

const CONTACT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readContactTarget(search: string): string | null {
  const raw = new URLSearchParams(search).get('c');
  return raw && CONTACT_UUID_RE.test(raw) ? raw.toLowerCase() : null;
}

// mode: the people (the default) or the companies (#2438): the kind of party the list holds, set by the screen and not by the filter bar.
export function ContactsPage({ mode = 'people' }: { mode?: 'people' | 'companies' }) {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const navigate = useNavigate();
  const routeSearch = useSearch({ strict: false }) as { c?: string } | undefined;
  const fallbackContactId = (() => {
    try {
      return readContactTarget(window.location.search);
    } catch {
      return null;
    }
  })();
  const deepContactId = routeSearch?.c ?? fallbackContactId ?? null;
  const [dismissedDeepId, setDismissedDeepId] = useState<string | null>(null);
  useEffect(() => {
    if (deepContactId === null) setDismissedDeepId(null);
  }, [deepContactId]);
  const deepContactQuery = useQuery({
    ...orpc.crm.contacts.get.queryOptions({
      input: { partyId: deepContactId ?? '00000000-0000-0000-0000-000000000000' },
    }),
    enabled: deepContactId !== null && dismissedDeepId !== deepContactId,
    retry: false,
  });
  const deepContact =
    deepContactQuery.data && deepContactId !== null && dismissedDeepId !== deepContactId
      ? deepContactQuery.data
      : null;
  const kind = mode === 'companies' ? ('organization' as const) : ('person' as const);
  const t = useTranslations('contacts');
  const f = useFormat();
  const org = useQuery(orpc.org.get.queryOptions());
  const canEdit = org.data?.role === 'owner' || org.data?.role === 'admin' || org.data?.role === 'member';
  const canManageConnectors = org.data?.role === 'owner' || org.data?.role === 'admin';
  // The screen's filter and sort: what the bar shows, and what a picked view sets. The server answers for the filter below.
  const [bar, setBar] = useState<ContactFilterState>(EMPTY_CONTACT_FILTER);
  const [sort, setSort] = useState<SavedViewSort | null>(null);
  const [adding, setAdding] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [section, setSection] = useState<'list' | 'enrichment'>('list');
  const [enrichmentMounted, setEnrichmentMounted] = useState(false);
  // Bumped when a KPI card sets the filter programmatically so ViewTabs drops any selected saved view (#3489).
  const [viewClear, setViewClear] = useState(0);
  const filters: FilterAst = contactFilterToAst(bar);
  // The search waits for a pause in typing; the rest of the bar applies at once.
  const searchTerm = useDebounced(bar.search.trim(), SEARCH_PAUSE_MS);
  const applied: FilterAst = contactFilterToAst({ ...bar, search: searchTerm });
  // What is asked of the server: the bar's conditions and the screen's kind, which a picked view cannot change.
  const asked: FilterAst = { ...applied, all: [...applied.all, { field: 'kind', op: 'is', value: kind }] };
  const listOptions = orpc.crm.contacts.list.infiniteOptions({
    input: (cursor: string | undefined) => ({ filters: asked, ...(sort ? { sort } : {}), ...(cursor ? { cursor } : {}) }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.next ?? undefined,
  });
  const contacts = useInfiniteQuery({
    ...listOptions,
    queryKey: [...listOptions.queryKey, slug],
    // Keep the current org's list mounted while a debounced search or filter refetches so an open ContactSheet does not unmount and remount mid-interaction, without leaking rows across org switches (#9125).
    placeholderData: (previousData, previousQuery) =>
      typeof slug === 'string' && slug.length > 0 && previousQuery?.queryKey.at(-1) === slug ? previousData : undefined,
  });
  const rows = contacts.data?.pages.flatMap((p) => p.items) ?? [];
  const displayRows = deepContact && !rows.some((r) => r.id === deepContact.id) ? [deepContact, ...rows] : rows;
  const rowPartyIds = useMemo(() => [...new Set(displayRows.map((c) => c.id))].slice(0, 100), [displayRows]);
  const hygieneBatch = useQuery({
    ...orpc.crm.contacts.hygieneBatch.queryOptions({ input: { partyIds: rowPartyIds } }),
    enabled: section === 'list' && rowPartyIds.length > 0,
    retry: false,
    staleTime: 60_000,
  });
  const hygieneByParty = useMemo(() => indexHygieneBatch(hygieneBatch.data), [hygieneBatch.data]);
  const activeOpenId = openId ?? (deepContact ? deepContact.id : null);
  const openContact = activeOpenId ? (displayRows.find((c) => c.id === activeOpenId) ?? (deepContact?.id === activeOpenId ? deepContact : null)) : null;
  const clearDeepContact = () => {
    if (deepContactId === null) return;
    setDismissedDeepId(deepContactId);
    const navOpts = { params: { slug }, search: {}, replace: true, resetScroll: false } as const;
    void (
      mode === 'companies'
        ? navigate({ to: '/$slug/companies', ...navOpts })
        : navigate({ to: '/$slug/contacts', ...navOpts })
    ).catch(() => {});
  };
  const closeContact = () => {
    setOpenId(null);
    if (deepContactId !== null) clearDeepContact();
  };
  const popoverFilterCount =
    (mode === 'people' && bar.email !== '' ? 1 : 0) +
    (mode === 'people' && bar.phone !== '' ? 1 : 0) +
    (mode === 'companies' && bar.taxCode !== '' ? 1 : 0) +
    (bar.lifecycleStage !== '' ? 1 : 0) +
    (bar.targetTier !== '' ? 1 : 0) +
    (sort !== null ? 1 : 0);
  const toggleContact = (id: string) => {
    const next = activeOpenId === id ? null : id;
    setOpenId(next);
    if (deepContactId !== null) clearDeepContact();
  };
  const filtered = filters.all.length > 0;
  // Snapshot unfiltered rows so clicking a KPI filter card keeps the 4 KPI numbers stable without extra network queries.
  const [unfilteredSnapshot, setUnfilteredSnapshot] = useState<{ kind: typeof kind; items: Contact[]; hasMore: boolean } | null>(null);
  useEffect(() => {
    if (!filtered && applied.all.length === 0 && !contacts.isPlaceholderData && contacts.data) {
      const items = contacts.data.pages.flatMap((p) => p.items);
      setUnfilteredSnapshot({ kind, items, hasMore: Boolean(contacts.hasNextPage) });
    }
  }, [filtered, applied.all.length, kind, contacts.data, contacts.hasNextPage, contacts.isPlaceholderData]);
  const kpiSource = unfilteredSnapshot?.kind === kind ? unfilteredSnapshot.items : rows;
  const kpiHasMore = unfilteredSnapshot?.kind === kind ? unfilteredSnapshot.hasMore : Boolean(contacts.hasNextPage);
  const kpi = useMemo(() => {
    let withOpenDeals = 0;
    let withPhone = 0;
    let withEmail = 0;
    let withTaxCode = 0;
    let missingTaxCode = 0;
    for (const c of kpiSource) {
      if (c.openDeals > 0) withOpenDeals += 1;
      if (c.phone) withPhone += 1;
      if (c.email) withEmail += 1;
      if (c.taxCode) withTaxCode += 1;
      else missingTaxCode += 1;
    }
    return { total: kpiSource.length, withOpenDeals, withPhone, withEmail, withTaxCode, missingTaxCode };
  }, [kpiSource]);
  const hasOpenDealFilter = bar.rest.some((c) => c.field === 'has_open_deal' && c.op === 'is' && c.value === true);
  const toggleOpenDealsKpi = () => {
    setBar((prev) => ({
      ...EMPTY_CONTACT_FILTER,
      rest: prev.rest.some((c) => c.field === 'has_open_deal' && c.op === 'is' && c.value === true)
        ? []
        : [{ field: 'has_open_deal', op: 'is', value: true }],
    }));
    setViewClear((n) => n + 1);
  };
  const toggleTriKpi = (key: 'email' | 'phone' | 'taxCode', value: 'yes' | 'no') => {
    setBar((prev) => ({
      ...EMPTY_CONTACT_FILTER,
      [key]: prev[key] === value && prev.rest.length === 0 ? '' : value,
    }));
    setViewClear((n) => n + 1);
  };
  const clearKpiFilter = () => {
    setBar(EMPTY_CONTACT_FILTER);
    setViewClear((n) => n + 1);
  };
  // The name is the open control (#3649), so there is no column of "Mở" buttons; a person's row also says how many deals are open.
  const head = mode === 'companies' ? [t('columns.name'), t('columns.taxCode'), t('columns.people'), t('columns.openDeals')] : [t('columns.name'), t('columns.company'), t('columns.phone'), t('columns.email'), t('columns.openDeals')];
  // The list narrowed to one contact, which opens: the one just added, or the one an add found already there.
  const reveal = (id: string, search: string) => {
    // The search takes at most 100 characters.
    setBar({ ...EMPTY_CONTACT_FILTER, search: search.slice(0, 100) });
    setSort(null);
    setOpenId(id);
    clearDeepContact();
  };
  const saved = (added: { partyId: string; name: string }, another: boolean) => {
    if (another) return;
    setAdding(false);
    reveal(added.partyId, added.name);
  };
  const showContact = (hit: { id: string; name: string }) => {
    setAdding(false);
    reveal(hit.id, hit.name);
  };
  const apply = ({ filters: next, sort: nextSort }: ViewState) => {
    // A view saved on the other screen may carry a kind: the screen's own kind stays.
    // Nor does it keep a condition whose control this screen does not show (a company has no email filter, a person no tax code one), which would filter with nothing to say so (#3649).
    const applied = astToContactFilter(next);
    setBar({ ...applied, kind: '', ...(mode === 'companies' ? { email: '', phone: '' } : { taxCode: '' }) });
    setSort(nextSort);
    setOpenId(null);
    clearDeepContact();
  };
  const triSelect = (key: 'email' | 'phone' | 'taxCode', label: string) => (
    <div className="flex flex-col gap-1">
      <Label htmlFor={`contact-has-${key}`} className="text-xs text-subtle-foreground">
        {label}
      </Label>
      <NativeSelect id={`contact-has-${key}`} size="sm" value={bar[key]} onChange={(e) => setBar({ ...bar, [key]: TRI.find((v) => v === e.target.value) ?? '' })}>
        <NativeSelectOption value="">{t('filters.any')}</NativeSelectOption>
        <NativeSelectOption value="yes">{t('filters.yes')}</NativeSelectOption>
        <NativeSelectOption value="no">{t('filters.no')}</NativeSelectOption>
      </NativeSelect>
    </div>
  );

  return (
    <>
      <PageHeader
        title={mode === 'companies' ? t('companiesTitle') : t('title')}
        subtitle={mode === 'companies' ? t('companiesSubtitle') : t('subtitle')}
        actions={
          canEdit ? (
            <Link to="/$slug/contacts/import" params={{ slug }} className={`inline-flex items-center text-sm text-link underline ${PHONE_TARGET}`}>
              {t('importFile')}
            </Link>
          ) : undefined
        }
      />
      {canEdit && <AddContactPanel kind={kind} open={adding} onOpenChange={setAdding} onSaved={saved} onOpenExisting={showContact} />}
      <Tabs
        value={section}
        onValueChange={(v) => {
          const next = v as 'list' | 'enrichment';
          setSection(next);
          if (next === 'enrichment') setEnrichmentMounted(true);
        }}
      >
        <TabsList aria-label={t('views.tabsLabel')} className="mb-3 w-fit">
          <TabsTrigger value="list" data-testid="contacts-view-list">
            {t('views.list')}
          </TabsTrigger>
          <TabsTrigger value="enrichment" data-testid="contacts-view-enrichment">
            {t('views.enrichment')}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="enrichment" keepMounted>
          {(enrichmentMounted || section === 'enrichment') && (
            <CrmEnrichmentPanel
              key={`${slug}:${mode}`}
              canEdit={canEdit}
              canManageConnectors={canManageConnectors}
              defaultScope={mode === 'companies' ? 'companies' : 'contacts'}
            />
          )}
        </TabsContent>
        <TabsContent value="list" keepMounted>
      {kpi.total > 0 && (
        <StatStrip columns={4} className="mb-4" data-testid={mode === 'companies' ? 'companies-stat-strip' : 'contacts-stat-strip'}>
          <StatCard
            density="compact"
            data-testid={mode === 'companies' ? 'companies-stat-all' : 'contacts-stat-all'}
            label={mode === 'companies' ? t('stats.allCompanies') : t('stats.allPeople')}
            value={kpiHasMore ? `${f.number(kpi.total)}+` : f.number(kpi.total)}
            active={!filtered}
            onClick={clearKpiFilter}
          />
          <StatCard
            density="compact"
            data-testid={mode === 'companies' ? 'companies-stat-open-deals' : 'contacts-stat-open-deals'}
            label={t('stats.withOpenDeals')}
            value={f.number(kpi.withOpenDeals)}
            active={hasOpenDealFilter}
            onClick={toggleOpenDealsKpi}
          />
          {mode === 'companies' ? (
            <>
              <StatCard
                density="compact"
                data-testid="companies-stat-with-tax-code"
                label={t('stats.withTaxCode')}
                value={f.number(kpi.withTaxCode)}
                active={bar.taxCode === 'yes' && !hasOpenDealFilter}
                onClick={() => toggleTriKpi('taxCode', 'yes')}
              />
              <StatCard
                density="compact"
                data-testid="companies-stat-missing-tax-code"
                label={t('stats.missingTaxCode')}
                value={f.number(kpi.missingTaxCode)}
                active={bar.taxCode === 'no' && !hasOpenDealFilter}
                onClick={() => toggleTriKpi('taxCode', 'no')}
              />
            </>
          ) : (
            <>
              <StatCard
                density="compact"
                data-testid="contacts-stat-with-phone"
                label={t('stats.withPhone')}
                value={f.number(kpi.withPhone)}
                active={bar.phone === 'yes' && !hasOpenDealFilter}
                onClick={() => toggleTriKpi('phone', 'yes')}
              />
              <StatCard
                density="compact"
                data-testid="contacts-stat-with-email"
                label={t('stats.withEmail')}
                value={f.number(kpi.withEmail)}
                active={bar.email === 'yes' && !hasOpenDealFilter}
                onClick={() => toggleTriKpi('email', 'yes')}
              />
            </>
          )}
        </StatStrip>
      )}
      <FilterBar
        variant="embedded"
        className="mb-4 rounded-xl border border-border"
        role="search"
        aria-label={t('filters.label')}
        hasActiveFilters={filtered}
        onClearAll={() => setBar(EMPTY_CONTACT_FILTER)}
        clearLabel={t('filters.clear')}
        search={
          <>
            <div className="[&>div]:mb-0">
              <ViewTabs scope={SCOPE} filters={filters} sort={sort} onApply={apply} clearKey={viewClear} />
            </div>
            <div className="min-w-44 flex-1 sm:max-w-xs">
              <Input id="contact-search" type="search" aria-label={t('filters.search')} placeholder={t('search')} maxLength={100} value={bar.search} onChange={(e) => setBar({ ...bar, search: e.target.value })} />
            </div>
          </>
        }
        filters={
          <Popover>
            <PopoverTrigger
              data-testid="contact-filter-button"
              aria-label={popoverFilterCount > 0 ? t('filters.buttonCount', { count: String(popoverFilterCount) }) : t('filters.button')}
              render={<Button type="button" variant="outline" size="sm" className={`shrink-0 ${PHONE_TARGET}`} />}
            >
              <ProjectIcon name="filters" className="size-3.5 shrink-0" />
              {t('filters.button')}
              {popoverFilterCount > 0 && (
                <Badge variant="secondary" className="ml-1 tabular-nums" data-testid="contact-filter-count">
                  {popoverFilterCount}
                </Badge>
              )}
            </PopoverTrigger>
            <PopoverContent data-testid="contact-filter-popover">
              <PopoverTitle>{t('filters.button')}</PopoverTitle>
              <div className="mt-3 flex flex-col gap-3">
                {/* Only the filters that fit the kind: a company has a tax code, a person has an email and a phone (#3649). */}
                {mode === 'people' && triSelect('email', t('filters.hasEmail'))}
                {mode === 'people' && triSelect('phone', t('filters.hasPhone'))}
                {mode === 'companies' && triSelect('taxCode', t('filters.hasTaxCode'))}
                <div className="flex flex-col gap-1">
                  <Label htmlFor="contact-lifecycle-filter" className="text-xs text-subtle-foreground">
                    {t('lifecycle.stageLabel')}
                  </Label>
                  <NativeSelect
                    id="contact-lifecycle-filter"
                    size="sm"
                    value={bar.lifecycleStage}
                    onChange={(e) => setBar({ ...bar, lifecycleStage: e.target.value as '' | PartyLifecycleStage })}
                  >
                    <NativeSelectOption value="">{t('filters.any')}</NativeSelectOption>
                    {PARTY_LIFECYCLE_STAGES.map((stage) => (
                      <NativeSelectOption key={stage} value={stage}>
                        {t(`lifecycle.stage.${stage}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
                <div className="flex flex-col gap-1">
                  <Label htmlFor="contact-target-tier-filter" className="text-xs text-subtle-foreground">
                    {t('lifecycle.tierLabel')}
                  </Label>
                  <NativeSelect
                    id="contact-target-tier-filter"
                    size="sm"
                    value={bar.targetTier}
                    onChange={(e) => setBar({ ...bar, targetTier: e.target.value as '' | TargetAccountTier })}
                  >
                    <NativeSelectOption value="">{t('filters.any')}</NativeSelectOption>
                    {TARGET_ACCOUNT_TIERS.map((tier) => (
                      <NativeSelectOption key={tier} value={tier}>
                        {t(`lifecycle.tier.${tier}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
                <div className="flex flex-col gap-1">
                  <Label htmlFor="contact-sort" className="text-xs text-subtle-foreground">
                    {t('filters.sort')}
                  </Label>
                  <NativeSelect id="contact-sort" size="sm" value={sortValue(sort)} onChange={(e) => setSort(sortOfValue(e.target.value))}>
                    <NativeSelectOption value="">{t('sort.default')}</NativeSelectOption>
                    {CONTACT_SORT_OPTIONS.map((value) => (
                      <NativeSelectOption key={value} value={value}>
                        {t(SORT_LABELS[value] ?? 'sort.default')}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
                {popoverFilterCount > 0 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={PHONE_TARGET}
                    onClick={() => {
                      setBar({ ...EMPTY_CONTACT_FILTER, search: bar.search });
                      setSort(null);
                    }}
                  >
                    {t('filters.clear')}
                  </Button>
                )}
              </div>
            </PopoverContent>
          </Popover>
        }
        actions={
          canEdit ? (
            <Button size="sm" className={`shrink-0 ${PHONE_TARGET}`} onClick={() => setAdding(true)}>
              {mode === 'companies' ? t('addCompany') : t('add')}
            </Button>
          ) : undefined
        }
        activeChips={
          bar.rest.length > 0 ? (
            <ConditionChips scope="party" rest={bar.rest} onChange={(rest) => setBar({ ...bar, rest })} listLabel={t('filters.other')} removeLabel={(condition) => t('filters.remove', { condition })} />
          ) : undefined
        }
      />
      <div className="mb-3 flex flex-wrap items-center gap-1.5" role="group" aria-label={t('lifecycle.quickFiltersLabel')} data-testid="contact-lifecycle-chips">
        {PARTY_LIFECYCLE_STAGES.map((stage) => {
          const active = bar.lifecycleStage === stage;
          return (
            <Button
              key={stage}
              type="button"
              size="sm"
              variant={active ? 'default' : 'outline'}
              aria-pressed={active}
              className={PHONE_TARGET}
              onClick={() => setBar({ ...bar, lifecycleStage: active ? '' : stage })}
              data-testid={`contact-chip-stage-${stage}`}
            >
              {t(`lifecycle.stage.${stage}`)}
            </Button>
          );
        })}
        {TARGET_ACCOUNT_TIERS.map((tier) => {
          const active = bar.targetTier === tier;
          return (
            <Button
              key={tier}
              type="button"
              size="sm"
              variant={active ? 'default' : 'outline'}
              aria-pressed={active}
              className={PHONE_TARGET}
              onClick={() => setBar({ ...bar, targetTier: active ? '' : tier })}
              data-testid={`contact-chip-tier-${tier}`}
            >
              {t(`lifecycle.tier.${tier}`)}
            </Button>
          );
        })}
      </div>
      {deepContactId !== null && dismissedDeepId !== deepContactId && deepContactQuery.isError && (
        <div className="mb-3">
          <ErrorText>{errorMessage(deepContactQuery.error)}</ErrorText>
        </div>
      )}
      {contacts.isPending && displayRows.length === 0 ? (
        <TableSkeleton columns={head.length} />
      ) : contacts.error && displayRows.length === 0 ? (
        <LoadError error={contacts.error} refetch={contacts.refetch} isFetching={contacts.isFetching} />
      ) : displayRows.length === 0 ? (
        <Empty title={filtered ? (mode === 'companies' ? t('companiesNoMatch') : t('noMatch')) : mode === 'companies' ? t('companiesEmpty') : t('empty')} hint={filtered ? undefined : mode === 'companies' ? t('companiesEmptyHint') : t('emptyHint')} />
      ) : (
        <>
          <DataTable head={head} stacked>
            {displayRows.map((c) => (
              <ContactRows
                key={c.id}
                mode={mode}
                contact={c}
                hygiene={hygieneByParty.get(c.id) ?? null}
                open={activeOpenId === c.id}
                onToggle={() => toggleContact(c.id)}
              />
            ))}
          </DataTable>
          {contacts.error && (
            <div className="mt-3">
              <LoadError error={contacts.error} refetch={contacts.refetch} isFetching={contacts.isFetching} />
            </div>
          )}
          {contacts.hasNextPage && (
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <p className="text-xs text-muted-foreground">{t(mode === 'companies' ? 'companiesMore' : 'more', { count: rows.length })}</p>
              <Button variant="outline" size="sm" disabled={contacts.isFetchingNextPage || contacts.isPlaceholderData} onClick={() => void contacts.fetchNextPage()}>
                {t('loadMore')}
              </Button>
            </div>
          )}
        </>
      )}
      {openContact && <ContactSheet key={openContact.id} contact={openContact} canEdit={canEdit} onClose={closeContact} />}
        </TabsContent>
      </Tabs>
    </>
  );
}

// The Companies screen (#2438): the same list with the kind fixed to the companies.
export function CompaniesPage() {
  return <ContactsPage mode="companies" />;
}

export function ContactRows({ mode, contact, hygiene, open, onToggle }: { mode: 'people' | 'companies'; contact: Contact; hygiene?: CrmHygieneBatchItem | null; open: boolean; onToggle: () => void }) {
  const t = useTranslations('contacts');
  const f = useFormat();
  return (
    <TableRow
      className="cursor-pointer [content-visibility:auto] [contain-intrinsic-size:auto_none_auto_48px] max-sm:[contain-intrinsic-size:auto_none_auto_160px] not-supports-[content-visibility:auto]:[contain:layout_style_paint]"
      onClick={(e) => {
        if ((e.target as HTMLElement).closest('a,button,input,select,textarea')) return;
        onToggle();
      }}
    >
      <TableCell className="min-w-48">
        {/* The name opens the contact in the right-side Sheet (#3649, #7072). */}
        {mode === 'companies' ? (
          <div className="flex flex-wrap items-center gap-2">
            <CompanyAvatar name={contact.name} size="sm" />
            <button type="button" onClick={onToggle} aria-expanded={open} aria-label={t('openOf', { name: contact.name })} className={`rounded-sm text-left font-medium text-foreground outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 ${PHONE_TARGET}`}>
              {contact.name}
            </button>
            <AiWrittenBadge actorOrigin={contact.actorOrigin} tainted={contact.tainted} />
            <ContactLifecycleBadges profile={contact.profile} />
            {hygiene && <ContactHygieneBadges emailRisk={hygiene.emailRisk} mstRisk={hygiene.mstRisk} />}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-1.5">
            <button type="button" onClick={onToggle} aria-expanded={open} aria-label={t('openOf', { name: contact.name })} className={`rounded-sm text-left font-medium text-foreground outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 ${PHONE_TARGET}`}>
              {contact.name}
            </button>
            <AiWrittenBadge actorOrigin={contact.actorOrigin} tainted={contact.tainted} />
            <ContactLifecycleBadges profile={contact.profile} />
            {hygiene && <ContactHygieneBadges emailRisk={hygiene.emailRisk} mstRisk={hygiene.mstRisk} />}
          </div>
        )}
      </TableCell>
      {mode === 'companies' ? (
        <>
          <TableCell data-label={t('columns.taxCode')} className="font-mono text-xs text-muted-foreground">
            {contact.taxCode ?? ''}
          </TableCell>
          <TableCell data-label={t('columns.people')} className="text-muted-foreground tabular-nums">
            {f.number(contact.peopleCount)}
          </TableCell>
          <TableCell data-label={t('columns.openDeals')} className="text-muted-foreground tabular-nums">
            {f.number(contact.openDeals)}
          </TableCell>
        </>
      ) : (
        <>
          <TableCell data-label={t('columns.company')} className="text-muted-foreground">
            {contact.company ? (
              <span className="inline-flex items-center gap-1.5">
                <CompanyAvatar name={contact.company.name} size="xs" />
                <span>{contact.company.name}</span>
              </span>
            ) : (
              ''
            )}
          </TableCell>
          <TableCell className="text-muted-foreground">
            {contact.phone && (
              <a href={`tel:${contact.phone.replace(/[^\d+]/g, '')}`} className="text-link underline-offset-4 hover:underline">
                {contact.phone}
              </a>
            )}
          </TableCell>
          <TableCell className="text-muted-foreground">
            {contact.email && (
              <a href={`mailto:${contact.email}`} className="break-all text-link underline-offset-4 hover:underline">
                {contact.email}
              </a>
            )}
          </TableCell>
          <TableCell data-label={t('columns.openDeals')} className="text-muted-foreground tabular-nums">
            {f.number(contact.openDeals)}
          </TableCell>
        </>
      )}
    </TableRow>
  );
}

