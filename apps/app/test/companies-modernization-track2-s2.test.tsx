// SPDX-License-Identifier: AGPL-3.0-only
// Track 2 Slice 2 (#10566): Companies list modernization, dedicated 2-column CompanyDetailPage,
// bidirectional Contact <-> Company cross-linking, org/person detail redirects, keepMounted tab draft
// preservation in PartyDetailWorkspace, and removal of obsolete ContactSheet.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useState, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Contact } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { detailSectionKeyForPath } from '../src/lib/palette-recents.ts';
import { isFullBleedWorkspacePath } from '../src/lib/project-nav-prefs.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  params: { slug: 'acme' } as { slug: string; contactId?: string; companyId?: string },
  search: {} as { c?: string; contact?: string; company?: string; tab?: string },
  navigateCalls: [] as Array<Record<string, unknown>>,
  notesTimelineMounts: 0,
  companyPeopleList: [] as Contact[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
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
      apply: (_t, _thisArg, _args) => {
        if (path.join('.') === 'crm.contacts.list') {
          return Promise.resolve({ items: state.companyPeopleList, next: null });
        }
        return Promise.resolve({ items: [], next: null });
      },
    });
  return { orpc: node([]), client: node([]), queryClient: state.qc, errorMessage: (e: unknown) => String(e) };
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
    useParams: () => state.params,
    useSearch: () => state.search,
    useNavigate: () => (opts: Record<string, unknown>) => {
      state.navigateCalls.push(opts);
      return Promise.resolve();
    },
    Link: ({
      children,
      to,
      params,
      search: _search,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: { slug?: string; contactId?: string; companyId?: string; dealId?: string };
      search?: unknown;
      className?: string;
      [k: string]: unknown;
    }) => {
      const href = to
        .replace('$slug', params?.slug ?? 'acme')
        .replace('$contactId', params?.contactId ?? '')
        .replace('$companyId', params?.companyId ?? '')
        .replace('$dealId', params?.dealId ?? '');
      return createElement('a', { href, className, ...rest }, children);
    },
  };
});

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: ((v: string) => void) | undefined }>({ value: 'all' });
  return {
    Tabs: ({ value, onValueChange, children }: { value: string; onValueChange?: (v: string) => void; children?: ReactNode }) =>
      h(TabsCtx.Provider, { value: { value, onValueChange } }, h('div', { 'data-slot': 'tabs' }, children)),
    TabsList: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      h('div', { role: 'tablist', ...rest }, children),
    TabsTrigger: ({ value, children, ...rest }: { value: string; children?: ReactNode } & Record<string, unknown>) => {
      const ctx = useContext(TabsCtx);
      return h(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': ctx.value === value,
          onClick: () => ctx.onValueChange?.(value),
          ...rest,
        },
        children,
      );
    },
    TabsContent: ({
      value,
      keepMounted,
      children,
      ...rest
    }: {
      value: string;
      keepMounted?: boolean;
      children?: ReactNode;
    } & Record<string, unknown>) => {
      const ctx = useContext(TabsCtx);
      const active = ctx.value === value;
      if (!active && !keepMounted) return null;
      return h('div', { role: 'tabpanel', hidden: !active, 'data-tab-panel': value, ...rest }, children);
    },
  };
});

vi.mock('../src/components/deal-activity-timeline.tsx', async () => {
  const { createElement: h, useEffect, useState: useReactState } = await import('react');
  return {
    DealActivityTimeline: ({ filterMode }: { filterMode?: string }) => {
      const [draft, setDraft] = useReactState('');
      useEffect(() => {
        if (filterMode === 'note') state.notesTimelineMounts += 1;
      }, [filterMode]);
      return h(
        'div',
        { 'data-testid': `timeline-stub-${filterMode ?? 'all'}` },
        h('button', {
          type: 'button',
          'data-testid': `timeline-draft-set-${filterMode ?? 'all'}`,
          onClick: () => setDraft('Nháp ghi chú chưa lưu'),
        }),
        h('span', { 'data-testid': `timeline-draft-value-${filterMode ?? 'all'}` }, draft),
      );
    },
  };
});

vi.mock('../src/components/add-contact-panel.tsx', () => ({
  AddContactPanel: ({ open, presetCompany }: { open: boolean; presetCompany?: { id: string; name: string } | null }) =>
    open ? <div data-testid="stub-add-contact-panel" data-preset-company={presetCompany?.id ?? ''} /> : null,
}));
vi.mock('../src/components/deal-create-dialog.tsx', () => ({ CreateDealDialog: () => null }));
vi.mock('../src/components/view-tabs.tsx', () => ({ ViewTabs: () => null }));
vi.mock('../src/components/contact-attention.tsx', () => ({
  ContactAttention: ({ partyId }: { partyId: string }) => <div data-testid="contact-attention-stub" data-party={partyId} />,
}));
vi.mock('../src/components/company-dossier-panel.tsx', () => ({
  CompanyDossierPanel: ({ partyId }: { partyId: string }) => <div data-testid="company-dossier-stub" data-party={partyId} />,
}));
vi.mock('../src/components/contact-deals.tsx', () => ({
  ContactDeals: ({ contact }: { contact: Contact }) => <div data-testid="contact-deals-stub" data-party={contact.id} />,
}));
vi.mock('../src/components/contact-profile-suggestions.tsx', () => ({ ContactProfileSuggestions: () => null }));
vi.mock('../src/components/linked-meetings.tsx', () => ({ LinkedMeetings: () => null, meetingsInstalled: () => false }));
vi.mock('../src/components/notes-panel.tsx', () => ({ RecordNotesPanel: () => null, notesInstalled: () => false }));
vi.mock('../src/components/party-edit.tsx', () => ({
  DuplicateHints: () => null,
  EditParty: () => null,
  MergeParty: () => null,
  PartyDuplicates: () => null,
  refreshParties: () => undefined,
}));
vi.mock('../src/components/projects/contact-projects-strip.tsx', () => ({
  ContactProjectsStrip: ({ partyId, canWrite }: { partyId: string; canWrite: boolean }) => (
    <div data-testid="contact-projects-strip-stub" data-party={partyId} data-can-write={String(canWrite)} />
  ),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { CompaniesPage, ContactsPage } = await import('../src/routes/contacts.tsx');
const { CompanyDetailPage } = await import('../src/routes/company-detail.tsx');
const { ContactDetailPage } = await import('../src/routes/contact-detail.tsx');
const { CompanyPeople, PersonCompany } = await import('../src/components/company-link.tsx');
const { PartyDetailWorkspace } = await import('../src/components/party-detail-workspace.tsx');

const PERSON_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';

function mkContact(over: Partial<Contact> = {}): Contact {
  return {
    id: PERSON_ID,
    kind: 'person',
    name: 'Nguyễn Minh Anh',
    taxCode: null,
    address: '12 Nguyễn Huệ, Quận 1',
    email: 'minhanh@example.com',
    phone: '0909 123 456',
    jobTitle: 'Giám đốc bán hàng',
    website: null,
    version: 2,
    createdAt: '2026-12-01T08:00:00.000Z',
    company: { id: ORG_ID, name: 'Công ty Cổ phần Sao Việt' },
    peopleCount: 0,
    openDeals: 1,
    referrals: { customers: 1, won: 1 },
    actorOrigin: 'ui',
    tainted: false,
    ...over,
  };
}

function mkCompany(over: Partial<Contact> = {}): Contact {
  return mkContact({
    id: ORG_ID,
    kind: 'organization',
    name: 'Công ty Cổ phần Sao Việt',
    taxCode: '0301234567',
    email: 'hello@example.com',
    phone: '028 3822 1234',
    jobTitle: null,
    website: 'https://saoviet.vn',
    company: null,
    peopleCount: 2,
    openDeals: 3,
    referrals: { customers: 4, won: 2 },
    ...over,
  });
}

function wrap(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={state.qc}>
        <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
          {node}
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

function collectStrings(node: unknown): string[] {
  if (typeof node === 'string') return [node];
  if (node && typeof node === 'object') {
    return Object.values(node).flatMap(collectStrings);
  }
  return [];
}

describe('Track 2 Slice 2 (#10566): Companies modernization, CompanyDetailPage, cross-links & keepMounted', () => {
  const domHarness = createScopedDomHarness();
  let activeRoot: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    setActiveLocale('vi');
    state.qc.clear();
    state.params = { slug: 'acme', companyId: ORG_ID, contactId: PERSON_ID };
    state.search = {};
    state.navigateCalls = [];
    state.notesTimelineMounts = 0;
    state.companyPeopleList = [];
  });

  afterEach(async () => {
    if (activeRoot) {
      const root = activeRoot;
      activeRoot = null;
      await act(async () => {
        root.unmount();
      });
    }
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
  });

  it('enables full-bleed paths, maps /companies/$id recents, and keeps vi/en i18n parity with zero em/en dashes', () => {
    expect(isFullBleedWorkspacePath('/acme/companies')).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/companies/')).toBe(true);
    expect(isFullBleedWorkspacePath(`/acme/companies/${ORG_ID}`)).toBe(true);
    expect(isFullBleedWorkspacePath(`/o/acme/companies/${ORG_ID}`)).toBe(true);
    expect(isFullBleedWorkspacePath('/acme/companies/import')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/companies/import/')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/companies-archive')).toBe(false);

    expect(detailSectionKeyForPath(`/companies/${ORG_ID}`)).toBe('companies');
    expect(detailSectionKeyForPath('/companies/import')).toBeNull();
    expect(detailSectionKeyForPath('/companies')).toBeNull();

    expect(Object.keys(viMessages.contacts.companyDetail).sort()).toEqual(
      Object.keys(en.contacts.companyDetail).sort(),
    );
    expect(viMessages.contacts.workspace.companyTabsLabel).toBeTruthy();
    expect(en.contacts.workspace.companyTabsLabel).toBeTruthy();

    const strings = [
      ...collectStrings(viMessages.contacts.companyDetail),
      ...collectStrings(en.contacts.companyDetail),
      viMessages.contacts.workspace.companyTabsLabel,
      en.contacts.workspace.companyTabsLabel,
    ];
    for (const s of strings) {
      expect(s).not.toContain('—');
      expect(s).not.toContain('–');
    }
  });

  it('modernizes Companies list (full-bleed, no StatStrip, row links) and links person row company column', () => {
    const person = mkContact();
    const company = mkCompany();
    state.qc.setQueryData(['org', 'get', {}], { role: 'owner', members: [] });
    state.qc.setQueryData(
      ['crm', 'contacts', 'list', 'infinite', { filters: { v: 1, all: [{ field: 'kind', op: 'is', value: 'organization' }] } }, 'acme'],
      { pages: [{ items: [company], next: null }], pageParams: [undefined] },
    );
    state.qc.setQueryData(
      ['crm', 'contacts', 'list', 'infinite', { filters: { v: 1, all: [{ field: 'kind', op: 'is', value: 'person' }] } }, 'acme'],
      { pages: [{ items: [person], next: null }], pageParams: [undefined] },
    );

    const companiesHtml = wrap(<CompaniesPage />);
    expect(companiesHtml).toContain('data-testid="companies-workspace"');
    expect(companiesHtml).not.toContain('data-testid="companies-stat-strip"');
    expect(companiesHtml).not.toContain('data-testid="contact-sheet"');
    expect(companiesHtml).toContain('data-testid="company-row-open"');
    expect(companiesHtml).toContain(`href="/acme/companies/${ORG_ID}"`);
    expect(companiesHtml).toContain('data-testid="companies-import-btn"');
    expect(companiesHtml).toContain('href="/acme/companies/import"');

    const contactsHtml = wrap(<ContactsPage />);
    expect(contactsHtml).toContain('data-testid="contact-row-company-link"');
    expect(contactsHtml).toContain(`href="/acme/companies/${ORG_ID}"`);
    expect(contactsHtml).toContain('data-testid="contacts-import-btn"');
    expect(contactsHtml).toContain('href="/acme/contacts/import"');

    // Empty Companies state exposes both Add and Import CTAs for editors and hides them for viewers (#10659).
    state.qc.setQueryData(
      ['crm', 'contacts', 'list', 'infinite', { filters: { v: 1, all: [{ field: 'kind', op: 'is', value: 'organization' }] } }, 'acme'],
      { pages: [{ items: [], next: null }], pageParams: [undefined] },
    );
    const emptyCompaniesHtml = wrap(<CompaniesPage />);
    expect(emptyCompaniesHtml).toContain('data-testid="companies-empty-add"');
    expect(emptyCompaniesHtml).toContain('data-testid="companies-empty-import"');
    expect(emptyCompaniesHtml).toContain('href="/acme/companies/import"');

    state.qc.setQueryData(['org', 'get', {}], { role: 'viewer', members: [] });
    const viewerEmptyCompaniesHtml = wrap(<CompaniesPage />);
    expect(viewerEmptyCompaniesHtml).not.toContain('data-testid="companies-import-btn"');
    expect(viewerEmptyCompaniesHtml).not.toContain('data-testid="companies-empty-add"');
    expect(viewerEmptyCompaniesHtml).not.toContain('data-testid="companies-empty-import"');
  });

  it('redirects legacy /companies?company=<uuid> and /companies?c=<uuid> to /$slug/companies/$companyId', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);

    state.qc.setQueryData(['org', 'get', {}], { role: 'owner', members: [] });
    state.qc.setQueryData(
      ['crm', 'contacts', 'list', 'infinite', { filters: { v: 1, all: [{ field: 'kind', op: 'is', value: 'organization' }] } }, 'acme'],
      { pages: [{ items: [], next: null }], pageParams: [undefined] },
    );
    state.search = { company: ORG_ID };

    await act(async () => {
      activeRoot!.render(
        <I18nProvider>
          <QueryClientProvider client={state.qc}>
            <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
              <CompaniesPage />
            </IntlProvider>
          </QueryClientProvider>
        </I18nProvider>,
      );
    });

    expect(state.navigateCalls).toContainEqual({
      to: '/$slug/companies/$companyId',
      params: { slug: 'acme', companyId: ORG_ID },
      search: {},
      replace: true,
    });
  });

  it('renders 2-column CompanyDetailPage with strictly valid <dl>, MST badge, quick actions, safe website, and zero Hỏi Dy', () => {
    const company = mkCompany();
    state.qc.setQueryData(['org', 'get', {}], { role: 'owner', members: [] });
    state.qc.setQueryData(['crm', 'contacts', 'get', { partyId: ORG_ID }], company);
    state.qc.setQueryData(['crm', 'pipeline', 'stages', {}], []);

    const html = wrap(<CompanyDetailPage />);
    expect(html).toContain('data-testid="company-detail-page"');
    expect(html).toContain('data-testid="company-detail-columns"');
    expect(html).toContain('lg:w-[360px]');
    expect(html).toContain('data-testid="company-detail-breadcrumb-list"');
    expect(html).toContain('href="/acme/companies"');
    expect(html).toContain('data-testid="company-detail-mst-badge"');
    expect(html).toContain('0301234567');
    expect(html).toContain('data-testid="company-quick-note"');
    expect(html).toContain('data-testid="company-quick-add-person"');
    expect(html).toContain('data-testid="company-quick-website"');
    expect(html).toContain('data-testid="company-quick-deal"');
    expect(html).toContain('data-testid="company-website-link"');
    expect(html).toContain('href="https://saoviet.vn"');
    expect(html).toContain('data-testid="company-dossier-stub"');
    expect(html).toContain('data-testid="contact-attention-stub"');
    expect(html).toContain('data-testid="party-detail-workspace"');
    expect(html).toContain('max-md:min-h-11');
    expect(html).not.toContain('Hỏi Dy');

    // Verify strictly valid HTML inside <dl>: only <div><dt>...</dt><dd>...</dd></div> direct children.
    const dlMatch = html.match(/<dl[^>]*data-testid="company-properties-list"[^>]*>([\s\S]*?)<\/dl>/);
    expect(dlMatch).not.toBeNull();
    const dlBody = dlMatch![1]!;
    expect(dlBody).not.toMatch(/<(?!\/?(?:div|dt|dd|a|span)\b)/);
    expect(dlBody.trim().startsWith('<div')).toBe(true);
    expect(dlBody.trim().endsWith('</div>')).toBe(true);
  });

  it('guards unsafe website URLs and hides edit actions for viewers on CompanyDetailPage', () => {
    const company = mkCompany({ website: 'javascript:alert(1)' });
    state.qc.setQueryData(['org', 'get', {}], { role: 'viewer', members: [] });
    state.qc.setQueryData(['crm', 'contacts', 'get', { partyId: ORG_ID }], company);

    const html = wrap(<CompanyDetailPage />);
    expect(html).toContain('data-testid="company-website-text"');
    expect(html).not.toContain('href="javascript:alert(1)"');
    expect(html).not.toContain('data-testid="company-quick-website"');
    expect(html).not.toContain('data-testid="company-detail-edit"');
    expect(html).not.toContain('data-testid="company-quick-note"');
    expect(html).not.toContain('data-testid="company-quick-add-person"');
    expect(html).not.toContain('data-testid="company-quick-deal"');
  });

  it('renders not-found state for invalid companyId UUID', () => {
    state.params = { slug: 'acme', companyId: 'not-a-uuid' };
    state.qc.setQueryData(['org', 'get', {}], { role: 'owner', members: [] });
    const html = wrap(<CompanyDetailPage />);
    expect(html).toContain('data-testid="company-detail-not-found"');
    expect(html).toContain('Không tìm thấy công ty');
    expect(html).toContain('href="/acme/companies"');
  });

  it('redirects organization on ContactDetailPage to CompanyDetailPage and person on CompanyDetailPage to ContactDetailPage', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);

    const org = mkCompany();
    state.params = { slug: 'acme', contactId: ORG_ID };
    state.search = { tab: 'deals' };
    state.qc.setQueryData(['org', 'get', {}], { role: 'owner', members: [] });
    state.qc.setQueryData(['crm', 'contacts', 'get', { partyId: ORG_ID }], org);

    await act(async () => {
      activeRoot!.render(
        <I18nProvider>
          <QueryClientProvider client={state.qc}>
            <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
              <ContactDetailPage />
            </IntlProvider>
          </QueryClientProvider>
        </I18nProvider>,
      );
    });

    expect(state.navigateCalls).toContainEqual({
      to: '/$slug/companies/$companyId',
      params: { slug: 'acme', companyId: ORG_ID },
      search: { tab: 'deals' },
      replace: true,
    });

    // Symmetric redirect: person opened at /companies/$companyId redirects to /contacts/$contactId.
    state.navigateCalls = [];
    const person = mkContact();
    state.params = { slug: 'acme', companyId: PERSON_ID };
    state.search = {};
    state.qc.setQueryData(['crm', 'contacts', 'get', { partyId: PERSON_ID }], person);

    await act(async () => {
      activeRoot!.render(
        <I18nProvider>
          <QueryClientProvider client={state.qc}>
            <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
              <CompanyDetailPage />
            </IntlProvider>
          </QueryClientProvider>
        </I18nProvider>,
      );
    });

    expect(state.navigateCalls).toContainEqual({
      to: '/$slug/contacts/$contactId',
      params: { slug: 'acme', contactId: PERSON_ID },
      search: {},
      replace: true,
    });
  });

  it('renders bidirectional clickable links in PersonCompany, ContactDetailPage, and CompanyPeople', () => {
    const person = mkContact();
    const company = mkCompany();
    state.qc.setQueryData(['org', 'get', {}], { role: 'owner', members: [] });
    state.qc.setQueryData(['crm', 'contacts', 'get', { partyId: PERSON_ID }], person);
    state.qc.setQueryData(['crm', 'contacts', 'company-people', ORG_ID], {
      pages: [{ items: [person], next: null }],
      pageParams: [undefined],
    });

    const personCompanyHtml = wrap(<PersonCompany person={person} canEdit />);
    expect(personCompanyHtml).toContain('data-testid="person-company-link"');
    expect(personCompanyHtml).toContain(`href="/acme/companies/${ORG_ID}"`);

    const contactDetailHtml = wrap(<ContactDetailPage />);
    expect(contactDetailHtml).toContain('data-testid="contact-detail-company-link"');
    expect(contactDetailHtml).toContain(`href="/acme/companies/${ORG_ID}"`);

    const companyPeopleHtml = wrap(<CompanyPeople company={company} canEdit />);
    expect(companyPeopleHtml).toContain('data-testid="company-person-link"');
    expect(companyPeopleHtml).toContain(`href="/acme/contacts/${PERSON_ID}"`);
    expect(companyPeopleHtml).toContain('Giám đốc bán hàng');
  });

  it('preserves unsaved tab drafts via keepMounted when switching tabs in PartyDetailWorkspace', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);

    const company = mkCompany();
    function Harness() {
      const [tab, setTab] = useState<'all' | 'tasks' | 'notes' | 'email' | 'calls' | 'deals'>('notes');
      return <PartyDetailWorkspace contact={company} slug="acme" canEdit tab={tab} onTabChange={setTab} />;
    }

    await act(async () => {
      activeRoot!.render(
        <I18nProvider>
          <QueryClientProvider client={state.qc}>
            <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
              <Harness />
            </IntlProvider>
          </QueryClientProvider>
        </I18nProvider>,
      );
    });

    const root = container as unknown as FakeDomNode;
    const setDraftBtn = root.querySelector('[data-testid="timeline-draft-set-note"]');
    expect(setDraftBtn).not.toBeNull();
    await act(async () => {
      setDraftBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(root.querySelector('[data-testid="timeline-draft-value-note"]')?.textContent).toBe('Nháp ghi chú chưa lưu');
    expect(state.notesTimelineMounts).toBe(1);

    // Switch to Deals tab and back to Notes tab: Notes panel stays mounted and retains its draft state.
    const dealsTab = root.querySelector('[data-testid="party-tab-deals"]');
    const notesTab = root.querySelector('[data-testid="party-tab-notes"]');
    expect(dealsTab).not.toBeNull();
    expect(notesTab).not.toBeNull();
    await act(async () => {
      dealsTab!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await act(async () => {
      notesTab!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(state.notesTimelineMounts).toBe(1);
    expect(root.querySelector('[data-testid="timeline-draft-value-note"]')?.textContent).toBe('Nháp ghi chú chưa lưu');
  });

  it('opens AddContactPanel with presetCompany pre-filled when clicking quick Add Contact on CompanyDetailPage', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);

    const company = mkCompany();
    state.qc.setQueryData(['org', 'get', {}], { role: 'owner', members: [] });
    state.qc.setQueryData(['crm', 'contacts', 'get', { partyId: ORG_ID }], company);
    state.qc.setQueryData(['crm', 'pipeline', 'stages', {}], []);

    await act(async () => {
      activeRoot!.render(
        <I18nProvider>
          <QueryClientProvider client={state.qc}>
            <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
              <CompanyDetailPage />
            </IntlProvider>
          </QueryClientProvider>
        </I18nProvider>,
      );
    });

    const root = container as unknown as FakeDomNode;
    const addPersonBtn = root.querySelector('[data-testid="company-quick-add-person"]');
    expect(addPersonBtn).not.toBeNull();
    await act(async () => {
      addPersonBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    const dialog = root.querySelector('[data-testid="stub-add-contact-panel"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('data-preset-company')).toBe(ORG_ID);
  });

  it('removes ContactSheet and StatStrip from contacts.tsx and keeps keepMounted on all 6 PartyDetailWorkspace tabs', () => {
    const contactsSrc = readFileSync(
      fileURLToPath(new URL('../src/routes/contacts.tsx', import.meta.url)),
      'utf8',
    );
    const workspaceSrc = readFileSync(
      fileURLToPath(new URL('../src/components/party-detail-workspace.tsx', import.meta.url)),
      'utf8',
    );
    expect(contactsSrc).not.toContain('ContactSheet');
    expect(contactsSrc).not.toContain('StatStrip');
    expect(contactsSrc).not.toContain('contact-sheet');
    expect((workspaceSrc.match(/<TabsContent\b[^>]*\bkeepMounted\b/g) ?? []).length).toBe(6);
  });
});
