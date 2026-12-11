// SPDX-License-Identifier: AGPL-3.0-only
// Unit, security, SSR component, and i18n parity tests for eSign Slice 55 (#8071):
// - filterCrmAutofillContacts (accent-tolerant Vietnamese search, MST search)
// - isValidVietnameseTaxCode (10-digit, 13-digit with hyphen, empty, invalid)
// - resolvePartyBFromCrmContact (company -> linked reps, person -> parent company, multi-rep selection)
// - resolvePartyAFromOrgProfile (org profile + caller/owner representative)
// - Neutralization of {{ and }} tags in tainted CRM/org text
// - CrmPartyAutofillBar & ContractDrafterDialog SSR rendering (CRM on, CRM off, MST badges, 44px mobile classes)
// - VI/EN i18n key parity, <= 140 char limit, zero em/en dashes
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  filterCrmAutofillContacts,
  isValidVietnameseTaxCode,
  resolvePartyAFromOrgProfile,
  resolvePartyBFromCrmContact,
  type SignCrmAutofillContact,
} from '../src/lib/sign-crm-autofill.ts';

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, className, ...rest }: { children?: ReactNode | undefined; className?: string } & Record<string, unknown>) =>
      createElement(
        tag,
        {
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      );
  return {
    Dialog: ({ open = true, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-slot': 'dialog' }, children) : null,
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: new QC(),
    client: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { CrmPartyAutofillBar } = await import('../src/components/sign/crm-party-autofill-bar.tsx');
const { ContractDrafterDialog } = await import('../src/components/sign/contract-drafter-dialog.tsx');

afterEach(() => {
  vi.clearAllMocks();
});

const SAMPLE_CONTACTS: readonly SignCrmAutofillContact[] = [
  {
    id: 'co-minh-anh',
    kind: 'company',
    name: 'Công ty TNHH Đầu tư Minh Anh',
    taxCode: '0312345678',
    address: '123 Nguyễn Huệ, Quận 1, TP. Hồ Chí Minh',
    email: 'contact@example.com',
    phone: '02838221111',
    jobTitle: null,
    company: null,
  },
  {
    id: 'person-lan',
    kind: 'person',
    name: 'Nguyễn Thị Lan',
    taxCode: null,
    address: null,
    email: 'lan@example.com',
    phone: '0909123456',
    jobTitle: 'Giám đốc',
    company: { id: 'co-minh-anh', name: 'Công ty TNHH Đầu tư Minh Anh' },
  },
  {
    id: 'person-hung',
    kind: 'person',
    name: 'Trần Văn Hùng',
    taxCode: null,
    address: null,
    email: 'hung@example.com',
    phone: '0909654321',
    jobTitle: 'Phó Giám đốc',
    company: { id: 'co-minh-anh', name: 'Công ty TNHH Đầu tư Minh Anh' },
  },
  {
    id: 'co-branch',
    kind: 'organization',
    name: 'Chi nhánh Công ty Đất Việt',
    taxCode: '0109876543-001',
    address: '45 Lý Thường Kiệt, Hoàn Kiếm, Hà Nội',
    email: 'hn@example.com',
    phone: null,
    jobTitle: null,
    company: null,
  },
  {
    id: 'person-freelancer',
    kind: 'person',
    name: 'Lê Hoàng Nam',
    taxCode: '079091001234',
    address: '88 Lê Lợi, Đà Nẵng',
    email: 'nam@example.com',
    phone: null,
    jobTitle: null,
    company: null,
  },
];

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi', qc = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('Slice 55 CRM autofill pure helpers (#8071)', () => {
  it('validates Vietnamese 10-digit and 13-digit hyphenated tax codes', () => {
    expect(isValidVietnameseTaxCode('')).toBeNull();
    expect(isValidVietnameseTaxCode('   ')).toBeNull();
    expect(isValidVietnameseTaxCode(null)).toBeNull();
    expect(isValidVietnameseTaxCode('0312345678')).toBe(true);
    expect(isValidVietnameseTaxCode('0109876543-001')).toBe(true);
    expect(isValidVietnameseTaxCode('0109876543-01')).toBe(false);
    expect(isValidVietnameseTaxCode('0109876543001')).toBe(false);
    expect(isValidVietnameseTaxCode('12345')).toBe(false);
    expect(isValidVietnameseTaxCode('MST0109876')).toBe(false);
  });

  it('filters CRM contacts case-insensitively and accent-tolerantly by name or MST', () => {
    expect(filterCrmAutofillContacts(SAMPLE_CONTACTS, '')).toHaveLength(SAMPLE_CONTACTS.length);
    const byAccentlessName = filterCrmAutofillContacts(SAMPLE_CONTACTS, 'dau tu minh anh');
    expect(byAccentlessName.map((c) => c.id)).toEqual(['co-minh-anh', 'person-lan', 'person-hung']);

    const byDStroke = filterCrmAutofillContacts(SAMPLE_CONTACTS, 'dat viet');
    expect(byDStroke.map((c) => c.id)).toEqual(['co-branch']);

    const byMst = filterCrmAutofillContacts(SAMPLE_CONTACTS, '0109876543-001');
    expect(byMst.map((c) => c.id)).toEqual(['co-branch']);

    const byCompactMst = filterCrmAutofillContacts(SAMPLE_CONTACTS, '0109876543001');
    expect(byCompactMst.map((c) => c.id)).toEqual(['co-branch']);
  });

  it('resolves company contact with linked legal reps and supports switching rep', () => {
    const company = SAMPLE_CONTACTS[0]!;
    const first = resolvePartyBFromCrmContact(company, SAMPLE_CONTACTS);
    expect(first.name).toBe('Công ty TNHH Đầu tư Minh Anh');
    expect(first.taxCode).toBe('0312345678');
    expect(first.address).toBe('123 Nguyễn Huệ, Quận 1, TP. Hồ Chí Minh');
    expect(first.representative).toBe('Nguyễn Thị Lan (Giám đốc)');
    expect(first.selectedRepId).toBe('person-lan');
    expect(first.linkedReps).toHaveLength(2);

    const switched = resolvePartyBFromCrmContact(company, SAMPLE_CONTACTS, 'person-hung');
    expect(switched.representative).toBe('Trần Văn Hùng (Phó Giám đốc)');
    expect(switched.selectedRepId).toBe('person-hung');
  });

  it('treats zPartyKind organization contacts identically to company contacts', () => {
    const org = SAMPLE_CONTACTS[3]!;
    const orgRep: SignCrmAutofillContact = {
      id: 'person-datviet',
      kind: 'person',
      name: 'Đỗ Quốc Bảo',
      jobTitle: 'Giám đốc chi nhánh',
      email: 'bao@example.com',
      company: { id: 'co-branch', name: org.name },
    };
    const pool = [...SAMPLE_CONTACTS, orgRep];

    const fromOrg = resolvePartyBFromCrmContact(org, pool);
    expect(fromOrg.name).toBe('Chi nhánh Công ty Đất Việt');
    expect(fromOrg.taxCode).toBe('0109876543-001');
    expect(fromOrg.representative).toBe('Đỗ Quốc Bảo (Giám đốc chi nhánh)');
    expect(fromOrg.linkedReps).toHaveLength(1);

    const fromPerson = resolvePartyBFromCrmContact(orgRep, pool);
    expect(fromPerson.name).toBe('Chi nhánh Công ty Đất Việt');
    expect(fromPerson.taxCode).toBe('0109876543-001');
    expect(fromPerson.representative).toBe('Đỗ Quốc Bảo (Giám đốc chi nhánh)');
  });

  it('resolves person contact to parent company details and sets person as representative', () => {
    const person = SAMPLE_CONTACTS[2]!;
    const resolved = resolvePartyBFromCrmContact(person, SAMPLE_CONTACTS);
    expect(resolved.name).toBe('Công ty TNHH Đầu tư Minh Anh');
    expect(resolved.taxCode).toBe('0312345678');
    expect(resolved.address).toBe('123 Nguyễn Huệ, Quận 1, TP. Hồ Chí Minh');
    expect(resolved.representative).toBe('Trần Văn Hùng (Phó Giám đốc)');
    expect(resolved.selectedRepId).toBe('person-hung');
    expect(resolved.linkedReps).toHaveLength(2);
  });

  it('resolves standalone person without parent company', () => {
    const freelancer = SAMPLE_CONTACTS[4]!;
    const resolved = resolvePartyBFromCrmContact(freelancer, SAMPLE_CONTACTS);
    expect(resolved.name).toBe('Lê Hoàng Nam');
    expect(resolved.taxCode).toBe('079091001234');
    expect(resolved.address).toBe('88 Lê Lợi, Đà Nẵng');
    expect(resolved.representative).toBe('Lê Hoàng Nam');
    expect(resolved.linkedReps).toHaveLength(0);
  });

  it('resolves Party A from org profile with explicit caller or owner fallback', () => {
    const withCaller = resolvePartyAFromOrgProfile(
      {
        name: 'Công ty Cổ phần Ludy',
        taxCode: '0108889999',
        address: '10 Phạm Ngọc Thạch, Quận 3, TP. HCM',
        members: [{ role: 'owner', displayName: 'Phạm Minh Tuấn' }],
      },
      'Võ Thị Mai',
    );
    expect(withCaller).toEqual({
      name: 'Công ty Cổ phần Ludy',
      taxCode: '0108889999',
      address: '10 Phạm Ngọc Thạch, Quận 3, TP. HCM',
      representative: 'Võ Thị Mai',
    });

    const withOwnerFallback = resolvePartyAFromOrgProfile({
      name: 'Công ty Cổ phần Ludy',
      taxCode: '0108889999',
      address: '10 Phạm Ngọc Thạch, Quận 3, TP. HCM',
      members: [{ role: 'owner', displayName: 'Phạm Minh Tuấn' }],
    });
    expect(withOwnerFallback.representative).toBe('Phạm Minh Tuấn');
  });

  it('neutralizes {{ and }} template tags in tainted CRM and org fields', () => {
    const taintedCompany: SignCrmAutofillContact = {
      id: 'co-evil',
      kind: 'company',
      name: 'Evil {{signature, r1}} Corp',
      taxCode: '0312345678{{date, r1}}',
      address: '12 {{text, r2}} Street',
      company: null,
    };
    const taintedRep: SignCrmAutofillContact = {
      id: 'person-evil',
      kind: 'person',
      name: 'Mallory {{signature, r2}}',
      jobTitle: 'CEO {{date, r2}}',
      company: { id: 'co-evil', name: taintedCompany.name },
    };

    const partyB = resolvePartyBFromCrmContact(taintedCompany, [taintedCompany, taintedRep]);
    for (const field of [partyB.name, partyB.taxCode, partyB.address, partyB.representative]) {
      expect(field).not.toContain('{{');
      expect(field).not.toContain('}}');
    }

    const partyA = resolvePartyAFromOrgProfile(
      {
        name: 'Org {{signature, r1}}',
        taxCode: '0101234567',
        address: 'Addr {{date, r1}}',
      },
      'Rep {{signature, r2}}',
    );
    for (const field of [partyA.name, partyA.taxCode, partyA.address, partyA.representative]) {
      expect(field).not.toContain('{{');
      expect(field).not.toContain('}}');
    }
  });
});

describe('Slice 55 CrmPartyAutofillBar & ContractDrafterDialog SSR (#8071)', () => {
  it('renders CRM search, contact picker, multi-rep selector, Party A org button, and valid MST badge', () => {
    const html = renderLocale(
      <CrmPartyAutofillBar
        open={true}
        crmEnabled={true}
        crmContacts={SAMPLE_CONTACTS}
        selectedCrmContactId="co-minh-anh"
        partyBTaxCode="0312345678"
        defaultPartyAName="Công ty Cổ phần Ludy"
        onSelectCrmContactId={() => {}}
        onFillPartyA={() => {}}
        onFillPartyB={() => {}}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="drafter-crm-autofill-bar"');
    expect(html).toContain('data-testid="drafter-fill-party-a-org-btn"');
    expect(html).toContain('Điền từ hồ sơ công ty (Bên A)');
    expect(html).toContain('data-testid="drafter-crm-autofill-search"');
    expect(html).toContain('data-testid="drafter-crm-autofill-select"');
    expect(html).toContain('data-testid="drafter-crm-rep-select"');
    expect(html).toContain('Nguyễn Thị Lan (Giám đốc)');
    expect(html).toContain('Trần Văn Hùng (Phó Giám đốc)');
    expect(html).toContain('data-testid="drafter-party-b-mst-valid"');
    expect(html).toContain('max-md:min-h-11');
  });

  it('renders invalid MST badge when Party B tax code is malformed', () => {
    const html = renderLocale(
      <CrmPartyAutofillBar
        open={true}
        crmEnabled={true}
        crmContacts={SAMPLE_CONTACTS}
        selectedCrmContactId=""
        partyBTaxCode="12345"
        defaultPartyAName="Acme"
        onSelectCrmContactId={() => {}}
        onFillPartyA={() => {}}
        onFillPartyB={() => {}}
      />,
      'en',
    );

    expect(html).toContain('data-testid="drafter-party-b-mst-invalid"');
    expect(html).not.toContain('data-testid="drafter-party-b-mst-valid"');
  });

  it('gracefully hides CRM picker when CRM is disabled while keeping Party A org autofill active', () => {
    const html = renderLocale(
      <CrmPartyAutofillBar
        open={true}
        crmEnabled={false}
        crmContacts={[]}
        selectedCrmContactId=""
        partyBTaxCode=""
        defaultPartyAName="Công ty Cổ phần Ludy"
        onSelectCrmContactId={() => {}}
        onFillPartyA={() => {}}
        onFillPartyB={() => {}}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="drafter-crm-disabled-hint"');
    expect(html).toContain('data-testid="drafter-fill-party-a-org-btn"');
    expect(html).not.toContain('data-testid="drafter-crm-autofill-search"');
    expect(html).not.toContain('data-testid="drafter-crm-autofill-select"');
  });

  it('mounts CrmPartyAutofillBar inside ContractDrafterDialog cleanly in SSR', () => {
    const html = renderLocale(
      <ContractDrafterDialog
        open={true}
        onOpenChange={() => {}}
        defaultPartyAName="Công ty Cổ phần Ludy"
        crmContacts={SAMPLE_CONTACTS}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="drafter-crm-autofill-bar"');
    expect(html).toContain('data-testid="drafter-crm-autofill-search"');
    expect(html).toContain('data-testid="drafter-fill-party-a-org-btn"');
  });
});

describe('Slice 55 VI/EN i18n parity and copy hygiene (#8071)', () => {
  it('keeps strict VI/EN key parity, <= 140 chars, and zero em/en dashes', () => {
    const viBlock = viCatalog.sign.drafter.crmAutofill;
    const enBlock = en.sign.drafter.crmAutofill;

    expect(Object.keys(viBlock).sort()).toEqual(Object.keys(enBlock).sort());
    for (const [key, value] of Object.entries(viBlock)) {
      expect(value.trim().length, `vi.${key} non-empty`).toBeGreaterThan(0);
      expect(value.length, `vi.${key} <= 140`).toBeLessThanOrEqual(140);
      expect(value, `vi.${key} no em/en dash`).not.toMatch(/[\u2013\u2014]/);
    }
    for (const [key, value] of Object.entries(enBlock)) {
      expect(value.trim().length, `en.${key} non-empty`).toBeGreaterThan(0);
      expect(value.length, `en.${key} <= 140`).toBeLessThanOrEqual(140);
      expect(value, `en.${key} no em/en dash`).not.toMatch(/[\u2013\u2014]/);
    }
  });
});
