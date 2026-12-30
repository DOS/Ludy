// SPDX-License-Identifier: AGPL-3.0-only
// Track 2 Slice 1 (#10565): Contacts list modernization, Clarify 2-column AddContactPanel dialog,
// DealActivityTimeline party-mode Apollo pills, PartyDetailWorkspace (6 tabs + ContactQuotes),
// and dedicated 2-column ContactDetailPage.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Contact, CrmActivityItem, QuoteSummary } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { detailSectionKeyForPath } from '../src/lib/palette-recents.ts';
import { isFullBleedWorkspacePath } from '../src/lib/project-nav-prefs.ts';

const qcState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));
const paramsState = vi.hoisted(() => ({ current: { slug: 'acme', contactId: '' } as { slug: string; contactId?: string } }));
const searchState = vi.hoisted(() => ({ current: {} as { c?: string; contact?: string; tab?: string } }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  qcState.current = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched in unit test')),
          });
        }
        if (prop === 'infiniteOptions') {
          return (args?: { input?: (cursor: string | undefined) => unknown }) => ({
            queryKey: [...path, 'infinite', args?.input?.(undefined) ?? {}],
            initialPageParam: undefined as string | undefined,
            getNextPageParam: () => undefined,
            queryFn: () => Promise.resolve({ items: [], next: null }),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: node([]), queryClient: qcState.current, errorMessage: (e: unknown) => String(e) };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    aiEnabled: false,
    modules: ['crm', 'notes', 'meetings', 'projects'],
    channels: { oauth: [], sandbox: false },
  }),
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['crm', 'notes', 'meetings', 'projects'],
  useModulesVersion: () => 0,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => paramsState.current,
    useSearch: () => searchState.current,
    useNavigate: () => () => Promise.resolve(),
    Link: ({
      children,
      to,
      params,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: { slug?: string; contactId?: string; companyId?: string; dealId?: string };
      className?: string;
      [k: string]: unknown;
    }) => {
      const href = to
        .replace('$slug', params?.slug ?? 'acme')
        .replace('$contactId', params?.contactId ?? '')
        .replace('$companyId', params?.companyId ?? '')
        .replace('$dealId', params?.dealId ?? '');
      const { search: _search, ...domRest } = rest;
      return createElement('a', { href, className, ...domRest }, children);
    },
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  return {
    Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? h('div', { 'data-slot': 'dialog' }, children) : null,
    DialogContent: ({ children, closeLabel, className, ...rest }: { children?: ReactNode; closeLabel?: string; className?: string; [k: string]: unknown }) =>
      h('section', { role: 'dialog', 'data-slot': 'dialog-content', 'data-close-label': closeLabel, className, ...rest }, children),
    DialogHeader: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('header', { 'data-slot': 'dialog-header', className }, children),
    DialogTitle: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('h2', { 'data-slot': 'dialog-title', className }, children),
    DialogDescription: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('p', { 'data-slot': 'dialog-description', className }, children),
    DialogFooter: ({ children, className }: { children?: ReactNode; className?: string }) =>
      h('footer', { 'data-slot': 'dialog-footer', className }, children),
    DialogClose: ({ children }: { children?: ReactNode }) => children ?? null,
    DialogTrigger: ({ children }: { children?: ReactNode }) => children ?? null,
  };
});

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement: h } = await import('react');
  return {
    Sheet: ({ open, children }: { open: boolean; children?: ReactNode }) =>
      open ? h('div', { 'data-slot': 'sheet' }, children) : null,
    SheetContent: ({ children, closeLabel, ...rest }: { children?: ReactNode; closeLabel: string; [k: string]: unknown }) =>
      h('section', { role: 'dialog', 'data-slot': 'sheet-content', 'data-close-label': closeLabel, ...rest }, children),
    SheetHeader: ({ children, className }: { children?: ReactNode; className?: string }) => h('header', { className }, children),
    SheetTitle: ({ children, className }: { children?: ReactNode; className?: string }) => h('h2', { className }, children),
    SheetDescription: ({ children, className }: { children?: ReactNode; className?: string }) => h('p', { className }, children),
    SheetBody: ({ children, className }: { children?: ReactNode; className?: string }) => h('div', { className }, children),
  };
});

vi.mock('../src/components/view-tabs.tsx', () => ({ ViewTabs: () => null }));
vi.mock('../src/components/company-link.tsx', () => ({
  CompanyPeople: ({ company }: { company: Contact }) => <div data-testid="company-people-stub" data-company={company.id} />,
  PersonCompany: ({ person }: { person: Contact }) => <div data-testid="person-company-stub" data-person={person.id} />,
}));
vi.mock('../src/components/company-dossier-panel.tsx', () => ({
  CompanyDossierPanel: ({ partyId }: { partyId: string }) => <div data-testid="company-dossier-stub" data-party={partyId} />,
}));
vi.mock('../src/components/contact-attention.tsx', () => ({
  ContactAttention: ({ partyId }: { partyId: string }) => <div data-testid="contact-attention-stub" data-party={partyId} />,
}));
vi.mock('../src/components/contact-profile-suggestions.tsx', () => ({
  ContactProfileSuggestions: ({ partyId }: { partyId: string }) => <div data-testid="contact-suggestions-stub" data-party={partyId} />,
}));
vi.mock('../src/components/deal-create-dialog.tsx', () => ({ CreateDealDialog: () => null }));
vi.mock('../src/components/linked-meetings.tsx', () => ({
  LinkedMeetings: ({ targetId }: { targetId: string }) => <div data-testid="linked-meetings-stub" data-target={targetId} />,
  meetingsInstalled: () => true,
}));
vi.mock('../src/components/notes-panel.tsx', () => ({
  RecordNotesPanel: ({ target }: { target: { targetId: string } }) => <div data-testid="notes-panel-stub" data-target={target.targetId} />,
  notesInstalled: () => true,
}));
vi.mock('../src/components/projects/contact-projects-strip.tsx', () => ({
  ContactProjectsStrip: ({ partyId, canWrite }: { partyId: string; canWrite?: boolean }) => (
    <div data-testid="projects-strip-stub" data-party={partyId} data-can-write={String(Boolean(canWrite))} />
  ),
}));
vi.mock('../src/components/party-edit.tsx', () => ({
  DuplicateHints: () => null,
  EditParty: () => <div data-testid="edit-party-stub" />,
  MergeParty: () => null,
  PartyDuplicates: () => null,
  refreshParties: () => undefined,
}));

const { AddContactPanel } = await import('../src/components/add-contact-panel.tsx');
const { ContactsPage, CompaniesPage } = await import('../src/routes/contacts.tsx');
const { ContactDetailPage } = await import('../src/routes/contact-detail.tsx');
const { DealActivityTimeline, PARTY_TIMELINE_FILTER_PILLS, isTaskPartyActivityItem } = await import(
  '../src/components/deal-activity-timeline.tsx'
);

const PERSON_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const DEAL_ID = '33333333-3333-4333-8333-333333333333';
const QUOTE_ID = '44444444-4444-4444-8444-444444444444';

function mkContact(over: Partial<Contact> = {}): Contact {
  return {
    id: PERSON_ID,
    kind: 'person',
    name: 'Nguyễn Minh Khoa',
    taxCode: null,
    address: '12 Nguyễn Huệ, Q1, TP.HCM',
    email: 'khoa@example.test',
    phone: '0909 123 456',
    jobTitle: 'Giám đốc kinh doanh',
    website: 'https://example.test',
    version: 1,
    createdAt: '2026-12-01T08:00:00.000Z',
    company: { id: ORG_ID, name: 'Công ty Cổ phần Sao Việt' },
    peopleCount: 0,
    openDeals: 2,
    referrals: { customers: 3, won: 1 },
    actorOrigin: 'ui',
    tainted: false,
    ...over,
  };
}

function wrap(ui: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={qcState.current}>
        <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
          {ui}
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

function collectStrings(obj: unknown): string[] {
  if (typeof obj === 'string') return [obj];
  if (obj && typeof obj === 'object') {
    return Object.values(obj as Record<string, unknown>).flatMap(collectStrings);
  }
  return [];
}

beforeEach(() => {
  qcState.current.clear();
  paramsState.current = { slug: 'acme', contactId: PERSON_ID };
  searchState.current = {};
});

describe('Track 2 Slice 1 (#10565): routing, full-bleed, recents and i18n', () => {
  it('enables full-bleed for /contacts, /contacts/$id, /companies, and /companies/$id while excluding /contacts/import', () => {
    expect(isFullBleedWorkspacePath('/acme/contacts')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/contacts/')).toBe(true);
    expect(isFullBleedWorkspacePath(`/acme/contacts/${PERSON_ID}`)).toBe(true);
    expect(isFullBleedWorkspacePath('/o/acme/contacts')).toBe(true);
    expect(isFullBleedWorkspacePath(`/o/acme/contacts/${PERSON_ID}`)).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/contacts/import')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/contacts/import/')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/companies')).toBe(true);
    expect(isFullBleedWorkspacePath(`/acme/companies/${ORG_ID}`)).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/contacts-legacy')).toBe(false);
  });

  it('maps /contacts/$id to contacts recents section while excluding /contacts/import', () => {
    expect(detailSectionKeyForPath(`/contacts/${PERSON_ID}`)).toBe('contacts');
    expect(detailSectionKeyForPath('/contacts/import')).toBeNull();
    expect(detailSectionKeyForPath('/contacts')).toBeNull();
  });

  it('keeps vi and en i18n keys in parity with zero em/en dashes', () => {
    expect(Object.keys(viMessages.contacts.detail).sort()).toEqual(Object.keys(en.contacts.detail).sort());
    expect(Object.keys(viMessages.contacts.workspace).sort()).toEqual(Object.keys(en.contacts.workspace).sort());
    expect(Object.keys(viMessages.contacts.workspace.tabs).sort()).toEqual(Object.keys(en.contacts.workspace.tabs).sort());
    expect(Object.keys(viMessages.contacts.quotes).sort()).toEqual(Object.keys(en.contacts.quotes).sort());
    expect(Object.keys(viMessages.contacts.panel.placeholder).sort()).toEqual(Object.keys(en.contacts.panel.placeholder).sort());

    const allNewStrings = [
      ...collectStrings(viMessages.contacts.detail),
      ...collectStrings(en.contacts.detail),
      ...collectStrings(viMessages.contacts.workspace),
      ...collectStrings(en.contacts.workspace),
      ...collectStrings(viMessages.contacts.quotes),
      ...collectStrings(en.contacts.quotes),
      ...collectStrings(viMessages.contacts.panel.placeholder),
      ...collectStrings(en.contacts.panel.placeholder),
    ];
    for (const value of allNewStrings) {
      expect(value).not.toContain('—');
      expect(value).not.toContain('–');
    }
  });
});

describe('Track 2 Slice 1 (#10565): Clarify 2-column AddContactPanel dialog', () => {
  it('renders person create modal as centered 2-column Dialog exposing jobTitle, Apollo save-another, and 44px phone targets', () => {
    const html = wrap(
      <AddContactPanel
        kind="person"
        open
        onOpenChange={() => undefined}
        onSaved={() => undefined}
        onOpenExisting={() => undefined}
      />,
    );
    expect(html).toContain('data-slot="dialog"');
    expect(html).toContain('data-testid="add-contact-panel"');
    expect(html).toContain('sm:max-w-2xl');
    expect(html).toContain('data-testid="add-contact-grid"');
    expect(html).toContain('sm:grid-cols-2');
    expect(html).toContain('id="add-contact-email"');
    expect(html).toContain('id="add-contact-name"');
    expect(html).toContain('id="add-contact-phone"');
    expect(html).toContain('id="add-contact-jobTitle"');
    expect(html).toContain('id="add-contact-company"');
    expect(html).not.toContain('id="add-contact-website"');
    expect(html).not.toContain('id="add-contact-taxCode"');
    expect(html).toContain('Lưu và thêm người khác');
    expect(html).toContain('max-md:min-h-11');
    expect(html).not.toContain('Hỏi Dy');
  });

  it('renders company create modal as centered 2-column Dialog exposing website and taxCode', () => {
    const html = wrap(
      <AddContactPanel
        kind="organization"
        open
        onOpenChange={() => undefined}
        onSaved={() => undefined}
        onOpenExisting={() => undefined}
      />,
    );
    expect(html).toContain('data-slot="dialog"');
    expect(html).toContain('data-testid="add-contact-grid"');
    expect(html).toContain('id="add-contact-name"');
    expect(html).toContain('id="add-contact-taxCode"');
    expect(html).toContain('id="add-contact-website"');
    expect(html).not.toContain('id="add-contact-jobTitle"');
    expect(html).toContain('Lưu và thêm công ty khác');
  });
});

describe('Track 2 Slice 1 (#10565) & Slice 2 (#10566): Contacts and Companies list modernization', () => {
  it('omits StatStrip on both /contacts and /companies, rendering full-bleed workspaces and detail row links', () => {
    const person = mkContact();
    const company = mkContact({ id: ORG_ID, kind: 'organization', name: 'Công ty Cổ phần Sao Việt', taxCode: '0301234567', company: null, peopleCount: 2 });
    qcState.current.setQueryData(['org', 'get', {}], { role: 'owner', members: [] });
    qcState.current.setQueryData(
      ['crm', 'contacts', 'list', 'infinite', { filters: { v: 1, all: [{ field: 'kind', op: 'is', value: 'person' }] } }, 'acme'],
      { pages: [{ items: [person], next: null }], pageParams: [undefined] },
    );
    qcState.current.setQueryData(
      ['crm', 'contacts', 'list', 'infinite', { filters: { v: 1, all: [{ field: 'kind', op: 'is', value: 'organization' }] } }, 'acme'],
      { pages: [{ items: [company], next: null }], pageParams: [undefined] },
    );

    const contactsHtml = wrap(<ContactsPage />);
    expect(contactsHtml).toContain('data-testid="contacts-workspace"');
    expect(contactsHtml).not.toContain('data-testid="contacts-stat-strip"');
    expect(contactsHtml).toContain('data-testid="contact-row-open"');
    expect(contactsHtml).toContain(`href="/acme/contacts/${PERSON_ID}"`);

    const companiesHtml = wrap(<CompaniesPage />);
    expect(companiesHtml).toContain('data-testid="companies-workspace"');
    expect(companiesHtml).not.toContain('data-testid="companies-stat-strip"');
    expect(companiesHtml).toContain('data-testid="company-row-open"');
    expect(companiesHtml).toContain(`href="/acme/companies/${ORG_ID}"`);
  });
});

describe('Track 2 Slice 1 (#10565): 2-column ContactDetailPage, WCAG <dl>, and Apollo 6-tab workspace', () => {
  function seedContactDetail(contact: Contact, role: 'owner' | 'viewer' = 'owner') {
    qcState.current.setQueryData(['org', 'get', {}], { role, members: [] });
    qcState.current.setQueryData(['crm', 'contacts', 'get', { partyId: contact.id }], contact);
    qcState.current.setQueryData(['crm', 'pipeline', 'stages', {}], []);
    qcState.current.setQueryData(['crm', 'contacts', 'conversations', { partyId: contact.id }], [
      {
        id: 'conv-email-1',
        kind: 'email',
        status: 'open',
        channel: { connectionId: 'conn-1', provider: 'email', displayName: 'Email Hỗ trợ' },
        lastMessageAt: '2026-12-10T09:00:00.000Z',
      },
      {
        id: 'conv-chat-1',
        kind: 'direct',
        status: 'open',
        channel: { connectionId: 'conn-2', provider: 'zalo', displayName: 'Zalo OA Ludy' },
        lastMessageAt: '2026-12-10T10:00:00.000Z',
      },
    ]);
    qcState.current.setQueryData(['crm', 'deals', 'byParty', { partyId: contact.id }], [
      {
        id: DEAL_ID,
        partyId: contact.id,
        partyName: contact.name,
        title: 'Gói triển khai Q1',
        stageId: 'stage-1',
        stageKind: 'open',
        amount: '45000000',
        currency: 'VND',
        expectedClose: '2026-12-30',
        ownerUserId: null,
        version: 1,
        actorOrigin: 'ui',
        tainted: false,
      },
    ]);
    const quote: QuoteSummary = {
      id: QUOTE_ID,
      dealId: DEAL_ID,
      dealTitle: 'Gói triển khai Q1',
      partyId: contact.id,
      partyName: contact.name,
      number: 'BG-2026-01',
      revision: 2,
      revisesId: null,
      status: 'sent',
      expired: false,
      validUntil: '2026-12-28',
      subtotal: '45000000',
      vatAmount: '0',
      total: '45000000',
      lineCount: 2,
      sentAt: '2026-12-10T09:00:00.000Z',
      sentVia: 'email',
      firstViewedAt: null,
      version: 1,
      createdBy: '00000000-0000-4000-8000-000000000099',
      createdAt: '2026-12-10T08:00:00.000Z',
      updatedAt: '2026-12-10T09:00:00.000Z',
      actorOrigin: 'ui',
      tainted: false,
    };
    qcState.current.setQueryData(['crm', 'quotes', 'list', { partyId: contact.id, limit: 50 }], {
      items: [quote],
      next: null,
    });
    const activity: CrmActivityItem = {
      id: 'act-1',
      dealId: DEAL_ID,
      dealTitle: 'Gói triển khai Q1',
      partyId: contact.id,
      partyName: contact.name,
      kind: 'call',
      channel: 'phone',
      title: 'Gọi xác nhận phạm vi',
      summary: 'Khách đồng ý tiến độ tuần tới',
      occurredAt: '2026-12-11T08:00:00.000Z',
      durationMin: 20,
      outcome: 'completed',
      attendees: [],
      nextStepText: 'Gửi hợp đồng mẫu',
      nextStepDueOn: null,
      linkedTaskId: null,
      createdByUserId: '00000000-0000-4000-8000-000000000099',
      createdByName: 'Lan',
      createdAt: '2026-12-11T08:30:00.000Z',
      updatedAt: '2026-12-11T08:30:00.000Z',
      canEdit: true,
      canDelete: true,
    };
    qcState.current.setQueryData(['crm', 'activities', 'byParty', { partyId: contact.id, limit: 20 }], {
      items: [activity],
      nextCursor: null,
    });
    qcState.current.setQueryData(['parties', 'timeline', { partyId: contact.id }], {
      items: [{ id: 'ev-1', at: '2026-12-01T08:00:00.000Z', summary: 'Tạo liên hệ', actorName: 'Lan', actorOrigin: 'ui' }],
    });
  }

  it('renders 2-column layout, WCAG-valid <dl>, breadcrumb, quick actions, and Apollo pills with zero coworker chat triggers', () => {
    const person = mkContact();
    seedContactDetail(person, 'owner');
    paramsState.current = { slug: 'acme', contactId: PERSON_ID };
    searchState.current = {};

    const html = wrap(<ContactDetailPage />);
    expect(html).toContain('data-testid="contact-detail-page"');
    expect(html).toContain('data-testid="contact-detail-breadcrumb-list"');
    expect(html).toContain('href="/acme/contacts"');
    expect(html).toContain('data-testid="contact-detail-columns"');
    expect(html).toContain('lg:w-[360px]');
    expect(html).toContain('data-testid="contact-quick-note"');
    expect(html).toContain('data-testid="contact-quick-call"');
    expect(html).toContain('data-testid="contact-quick-email"');
    expect(html).toContain('data-testid="contact-quick-deal"');
    expect(html).toContain('data-testid="person-company-stub"');
    expect(html).toContain('data-testid="contact-suggestions-stub"');
    expect(html).toContain('data-testid="contact-attention-stub"');
    expect(html).toContain('data-testid="party-detail-workspace"');
    expect(html).toContain('data-testid="party-timeline-filters"');
    for (const pill of PARTY_TIMELINE_FILTER_PILLS) {
      expect(html).toContain(`data-testid="party-timeline-filter-${pill}"`);
    }
    expect(html).not.toContain('Hỏi Dy');

    // Strict WCAG <dl> validity: every direct child inside contact-properties-list must be <div><dt>...</dt><dd>...</dd></div>.
    const dlMatch = html.match(/<dl[^>]*data-testid="contact-properties-list"[^>]*>([\s\S]*?)<\/dl>/);
    expect(dlMatch).not.toBeNull();
    const dlInner = dlMatch?.[1] ?? '';
    expect(dlInner).not.toMatch(/^<(?!div[\s>])/);
    expect(dlInner).not.toMatch(/<\/div><(?!div[\s>])/);
    expect(dlInner).toContain('<dt');
    expect(dlInner).toContain('<dd');
  });

  it('splits Email vs non-email conversations and renders ContactQuotes and ProjectsStrip with canWrite on Deals tab', () => {
    const person = mkContact();
    seedContactDetail(person, 'owner');
    paramsState.current = { slug: 'acme', contactId: PERSON_ID };

    searchState.current = { tab: 'email' };
    const emailHtml = wrap(<ContactDetailPage />);
    expect(emailHtml).toContain('data-testid="contact-email-conversations"');
    expect(emailHtml).toContain('Email Hỗ trợ');
    expect(emailHtml).not.toContain('Zalo OA Ludy');

    searchState.current = { tab: 'calls' };
    const callsHtml = wrap(<ContactDetailPage />);
    expect(callsHtml).toContain('data-testid="contact-conversations"');
    expect(callsHtml).toContain('Zalo OA Ludy');
    expect(callsHtml).not.toContain('Email Hỗ trợ');
    expect(callsHtml).toContain('data-testid="linked-meetings-stub"');

    searchState.current = { tab: 'deals' };
    const dealsHtml = wrap(<ContactDetailPage />);
    expect(dealsHtml).toContain('data-testid="contact-deals"');
    expect(dealsHtml).toContain('data-testid="contact-quotes"');
    expect(dealsHtml).toContain('BG-2026-01');
    expect(dealsHtml).toContain(`href="/acme/deals/${DEAL_ID}"`);
    expect(dealsHtml).toContain('data-testid="projects-strip-stub"');
    expect(dealsHtml).toContain('data-can-write="true"');
  });

  it('hides edit and create actions for read-only viewers and renders organizations gracefully', () => {
    const org = mkContact({
      id: ORG_ID,
      kind: 'organization',
      name: 'Công ty Cổ phần Sao Việt',
      taxCode: '0301234567',
      jobTitle: null,
      company: null,
      website: 'javascript:alert(1)',
    });
    seedContactDetail(org, 'viewer');
    paramsState.current = { slug: 'acme', contactId: ORG_ID };
    searchState.current = { tab: 'deals' };

    const html = wrap(<ContactDetailPage />);
    expect(html).toContain('data-testid="contact-detail-kind-badge"');
    expect(html).toContain('data-testid="company-people-stub"');
    expect(html).toContain('data-testid="company-dossier-stub"');
    expect(html).not.toContain('data-testid="contact-detail-edit"');
    expect(html).not.toContain('data-testid="contact-quick-note"');
    expect(html).not.toContain('data-testid="contact-quick-deal"');
    expect(html).toContain('data-can-write="false"');
    expect(html).toContain('data-testid="contact-website-text"');
    expect(html).not.toContain('href="javascript:alert(1)"');
  });

  it('identifies task-bearing party activity items accurately', () => {
    const withNextStep = { linkedTaskId: null, nextStepText: 'Gửi hợp đồng' } as CrmActivityItem;
    const withTask = { linkedTaskId: 'task-1', nextStepText: null } as CrmActivityItem;
    const plain = { linkedTaskId: null, nextStepText: null } as CrmActivityItem;
    expect(isTaskPartyActivityItem(withNextStep)).toBe(true);
    expect(isTaskPartyActivityItem(withTask)).toBe(true);
    expect(isTaskPartyActivityItem(plain)).toBe(false);

    qcState.current.setQueryData(['crm', 'activities', 'byParty', { partyId: PERSON_ID, limit: 20 }], {
      items: [],
      nextCursor: null,
    });
    const timelineHtml = wrap(
      <DealActivityTimeline mode="party" partyId={PERSON_ID} partyName="Khoa" canEdit />,
    );
    expect(timelineHtml).toContain('data-testid="party-timeline-filter-tasks"');
  });
});
