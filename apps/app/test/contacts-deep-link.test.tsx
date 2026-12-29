// SPDX-License-Identifier: AGPL-3.0-only
// SSR deep-link tests for /contacts/$contactId (redirected from /contacts?c=<partyId>) and /companies/$companyId
// (redirected from /companies?c=<partyId> or ?company=<partyId>) (#4994 SG2, #10565, #10566).
// Verifies ContactDetailPage and CompanyDetailPage open cleanly via crm.contacts.get, handle error states cleanly,
// guard unsafe website URLs, keep >= 44 px phone targets, and no obsolete ContactSheet remains on CompaniesPage.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Contact } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';

const qcState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));
const searchState = vi.hoisted(() => ({ current: {} as { c?: string; contact?: string; company?: string; tab?: string } }));
const paramsState = vi.hoisted(() => ({ current: { slug: 'acme' } as { slug: string; contactId?: string; companyId?: string } }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  qcState.current = new QC({ defaultOptions: { queries: { retryOnMount: false } } });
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
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: {}, queryClient: qcState.current, errorMessage: (e: unknown) => String(e) };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => paramsState.current,
    useSearch: () => searchState.current,
    useNavigate: () => () => Promise.resolve(),
    Link: ({ children, to, params, className }: { children?: ReactNode; to: string; params?: { slug: string; contactId?: string; companyId?: string }; className?: string }) =>
      createElement(
        'a',
        {
          href: to
            .replace('$slug', params?.slug ?? 'acme')
            .replace('$contactId', params?.contactId ?? '')
            .replace('$companyId', params?.companyId ?? ''),
          className,
        },
        children,
      ),
  };
});

vi.mock('../src/components/add-contact-panel.tsx', () => ({ AddContactPanel: () => null }));
vi.mock('../src/components/deal-create-dialog.tsx', () => ({ CreateDealDialog: () => null }));
vi.mock('../src/components/view-tabs.tsx', () => ({ ViewTabs: () => null }));
vi.mock('../src/components/company-link.tsx', () => ({ CompanyPeople: () => null, PersonCompany: () => null }));
vi.mock('../src/components/contact-attention.tsx', () => ({
  ContactAttention: ({ partyId }: { partyId: string }) => <div data-testid="contact-attention-stub" data-party={partyId} />,
}));
vi.mock('../src/components/contact-deals.tsx', () => ({ ContactDeals: () => null }));
vi.mock('../src/components/linked-meetings.tsx', () => ({ LinkedMeetings: () => null, meetingsInstalled: () => false }));
vi.mock('../src/components/notes-panel.tsx', () => ({ RecordNotesPanel: () => null, notesInstalled: () => false }));
vi.mock('../src/components/party-edit.tsx', () => ({
  DuplicateHints: () => null,
  EditParty: () => null,
  MergeParty: () => null,
  PartyDuplicates: () => null,
}));

const { ContactsPage, CompaniesPage } = await import('../src/routes/contacts.tsx');
const { ContactDetailPage } = await import('../src/routes/contact-detail.tsx');
const { CompanyDetailPage } = await import('../src/routes/company-detail.tsx');

const PERSON_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const mkContact = (over: Partial<Contact> = {}): Contact => ({
  id: PERSON_ID,
  kind: 'person',
  name: 'Nguyễn Văn A',
  taxCode: null,
  address: null,
  email: 'a@example.test',
  phone: '0901234567',
  jobTitle: null,
  website: null,
  version: 1,
  createdAt: '2026-11-20T09:00:00.000Z',
  company: null,
  peopleCount: 0,
  openDeals: 1,
  referrals: { customers: 0, won: 0 },
  actorOrigin: 'ui',
  tainted: false,
  ...over,
});

async function renderContacts(opts: { mode?: 'people' | 'companies'; target?: Contact; listItems?: Contact[]; errorTargetId?: string }): Promise<string> {
  const qc = qcState.current;
  qc.clear();
  qc.setQueryData(['org', 'get', {}], { role: 'member' });
  paramsState.current = { slug: 'acme' };
  const askedKind = opts.mode === 'companies' ? 'organization' : 'person';
  qc.setQueryData(
    ['crm', 'contacts', 'list', 'infinite', { filters: { v: 1, all: [{ field: 'kind', op: 'is', value: askedKind }] } }, 'acme'],
    { pages: [{ items: opts.listItems ?? [], next: null }], pageParams: [undefined] },
  );
  if (opts.target) {
    searchState.current = { c: opts.target.id };
    qc.setQueryData(['crm', 'contacts', 'get', { partyId: opts.target.id }], opts.target);
  } else if (opts.errorTargetId) {
    searchState.current = { c: opts.errorTargetId };
    await qc
      .fetchQuery({
        queryKey: ['crm', 'contacts', 'get', { partyId: opts.errorTargetId }],
        queryFn: () => Promise.reject(new Error('Không tìm thấy liên hệ')),
        retry: false,
      })
      .catch(() => undefined);
  } else {
    searchState.current = {};
  }
  setActiveLocale('vi');
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
          {opts.mode === 'companies' ? <CompaniesPage /> : <ContactsPage />}
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

async function renderContactDetail(opts: { target?: Contact; errorTargetId?: string; tab?: string }): Promise<string> {
  const qc = qcState.current;
  qc.clear();
  qc.setQueryData(['org', 'get', {}], { role: 'member', members: [] });
  searchState.current = opts.tab ? { tab: opts.tab } : {};
  if (opts.target) {
    paramsState.current = { slug: 'acme', contactId: opts.target.id };
    qc.setQueryData(['crm', 'contacts', 'get', { partyId: opts.target.id }], opts.target);
  } else if (opts.errorTargetId) {
    paramsState.current = { slug: 'acme', contactId: opts.errorTargetId };
    await qc
      .fetchQuery({
        queryKey: ['crm', 'contacts', 'get', { partyId: opts.errorTargetId }],
        queryFn: () => Promise.reject(new Error('Không tìm thấy liên hệ')),
        retry: false,
      })
      .catch(() => undefined);
  } else {
    paramsState.current = { slug: 'acme', contactId: PERSON_ID };
  }
  setActiveLocale('vi');
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
          <ContactDetailPage />
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

async function renderCompanyDetail(opts: { target?: Contact; errorTargetId?: string; tab?: string }): Promise<string> {
  const qc = qcState.current;
  qc.clear();
  qc.setQueryData(['org', 'get', {}], { role: 'member', members: [] });
  searchState.current = opts.tab ? { tab: opts.tab } : {};
  if (opts.target) {
    paramsState.current = { slug: 'acme', companyId: opts.target.id };
    qc.setQueryData(['crm', 'contacts', 'get', { partyId: opts.target.id }], opts.target);
  } else if (opts.errorTargetId) {
    paramsState.current = { slug: 'acme', companyId: opts.errorTargetId };
    await qc
      .fetchQuery({
        queryKey: ['crm', 'contacts', 'get', { partyId: opts.errorTargetId }],
        queryFn: () => Promise.reject(new Error('Không tìm thấy liên hệ')),
        retry: false,
      })
      .catch(() => undefined);
  } else {
    paramsState.current = { slug: 'acme', companyId: ORG_ID };
  }
  setActiveLocale('vi');
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={qc}>
        <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
          <CompanyDetailPage />
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

beforeEach(() => {
  searchState.current = {};
  paramsState.current = { slug: 'acme' };
  qcState.current.clear();
});

describe('Contacts & Companies detail routes (#4994 SG2, #10565, #10566)', () => {
  it('opens a person on dedicated /contacts/$contactId with Apollo 6 tabs and 44 px phone targets, while /contacts keeps enrichment lazy', async () => {
    const person = mkContact({ id: PERSON_ID, name: 'Trần Thị B' });
    const detailHtml = await renderContactDetail({ target: person });
    expect(detailHtml).toContain('Trần Thị B');
    expect(detailHtml).toContain('data-testid="contact-detail-page"');
    expect(detailHtml).toContain('data-testid="party-tab-all"');
    expect(detailHtml).toContain('data-testid="party-tab-tasks"');
    expect(detailHtml).toContain('data-testid="party-tab-notes"');
    expect(detailHtml).toContain('data-testid="party-tab-email"');
    expect(detailHtml).toContain('data-testid="party-tab-calls"');
    expect(detailHtml).toContain('data-testid="party-tab-deals"');
    expect(detailHtml).toContain(`data-testid="contact-attention-stub" data-party="${PERSON_ID}"`);
    expect(detailHtml).toContain('max-md:min-h-11');
    expect(detailHtml).toContain('scroll-fade-x');
    expect(detailHtml).toContain('data-testid="contact-timeline"');

    const listHtml = await renderContacts({ mode: 'people', listItems: [person] });
    expect(listHtml).toContain('data-testid="contacts-view-list"');
    expect(listHtml).toContain('data-testid="contacts-view-enrichment"');
    expect(listHtml).not.toContain('data-testid="crm-enrichment-panel"');
    expect(listHtml).not.toContain('data-testid="contacts-stat-strip"');
  });

  it('opens an organization on dedicated /companies/$companyId and drops ContactSheet from /companies list', async () => {
    const org = mkContact({ id: ORG_ID, kind: 'organization', name: 'Công ty Ánh Dương', taxCode: '0301234567', peopleCount: 3 });
    const onCompanyDetail = await renderCompanyDetail({ target: org });
    expect(onCompanyDetail).toContain('data-testid="company-detail-page"');
    expect(onCompanyDetail).toContain('Công ty Ánh Dương');
    expect(onCompanyDetail).toContain(`data-party="${ORG_ID}"`);
    expect(onCompanyDetail).toContain('0301234567');
    expect(onCompanyDetail).toContain('data-testid="party-tab-all"');
    expect(onCompanyDetail).toContain('data-testid="party-tab-deals"');

    const onCompanies = await renderContacts({ mode: 'companies', listItems: [org] });
    expect(onCompanies).toContain('data-testid="companies-workspace"');
    expect(onCompanies).toContain('Công ty Ánh Dương');
    expect(onCompanies).toContain('0301234567');
    expect(onCompanies).toContain(`href="/acme/companies/${ORG_ID}"`);
    expect(onCompanies).not.toContain('data-testid="contact-sheet"');
    expect(onCompanies).not.toContain('data-testid="companies-stat-strip"');
  });

  it('shows lookup error without crashing when contact or company does not exist on detail routes', async () => {
    const missingId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const detailErr = await renderContactDetail({ errorTargetId: missingId });
    expect(detailErr).toContain('Không tìm thấy liên hệ');
    expect(detailErr).toContain('data-testid="contact-detail-error"');

    const companyErr = await renderCompanyDetail({ errorTargetId: missingId });
    expect(companyErr).toContain('Không tìm thấy liên hệ');
    expect(companyErr).toContain('data-testid="company-detail-error"');
  });

  it('renders jobTitle and safe https website link on ContactDetailPage, falling back to plain text for unsafe URLs (#6495, #10565)', async () => {
    const safeContact = mkContact({
      id: PERSON_ID,
      jobTitle: 'Giám đốc điều hành',
      website: 'https://congty.vn/gioi-thieu',
    });
    const safeHtml = await renderContactDetail({ target: safeContact });
    expect(safeHtml).toContain('Giám đốc điều hành');
    expect(safeHtml).toContain('href="https://congty.vn/gioi-thieu"');
    expect(safeHtml).toContain('rel="noopener noreferrer"');

    const unsafeContact = mkContact({
      id: PERSON_ID,
      jobTitle: 'Trưởng phòng',
      website: 'javascript:alert(1)',
    });
    const unsafeHtml = await renderContactDetail({ target: unsafeContact });
    expect(unsafeHtml).toContain('Trưởng phòng');
    expect(unsafeHtml).toContain('javascript:alert(1)');
    expect(unsafeHtml).not.toContain('href="javascript:alert(1)"');
  });
});
