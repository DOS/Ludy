// SPDX-License-Identifier: AGPL-3.0-only
// CRM duplicate detection and merge UI tests (#13855):
// - Shared DuplicateHints, MergeParty, and PartyDuplicates reuse with `ns="contacts"`.
// - RBAC (members view hints without merge/unmerge buttons; owners/admins confirm via ConfirmDialog).
// - Post-merge invalidation (parties, crm.contacts, crm.deals, crm.enrichment, crm.parties) and onMerged redirect callback.
// - Finance module gating on CrmPartyDuplicatesList so CRM-only orgs never call inFinance `parties.pick`.
// - Mobile >= 44px touch targets, responsive width classes, zero native title= tooltips, and EN/VI key parity.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Contact } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

interface Asked {
  title: string;
  description: string;
  confirm: string;
  disabled?: boolean;
  open?: boolean;
  render?: ReactElement<{ className?: string; disabled?: boolean; 'data-testid'?: string }>;
  onConfirm: () => void;
}

const state = vi.hoisted(() => ({
  asked: [] as Asked[],
  calls: [] as Array<{ path: string; variables: unknown }>,
  invalidated: [] as unknown[],
  queryInputs: [] as Array<{ path: string; input: unknown; enabled: boolean }>,
  data: {} as Record<string, unknown>,
  modules: ['crm', 'finance'] as string[],
  mutationCallbacks: new Map<string, (res: unknown, variables: unknown) => void>(),
}));

vi.mock('../src/components/confirm-dialog.tsx', () => ({
  ConfirmDialog: (props: Asked & { children?: ReactNode }) => {
    state.asked.push(props);
    return (
      <span
        data-confirm-stub={props.title}
        data-confirm-disabled={props.disabled ? 'true' : 'false'}
      >
        {props.children}
      </span>
    );
  },
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => state.modules,
  useModulesVersion: () => 0,
}));

vi.mock('../src/lib/api.ts', () => {
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            __path: path.join('.'),
            __input: options?.input,
            queryKey: [path.join('.')],
          });
        }
        if (prop === 'mutationOptions') {
          return (options?: { onSuccess?: (res: unknown, variables: unknown) => void }) => ({
            __path: path.join('.'),
            __onSuccess: options?.onSuccess,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: {
      invalidateQueries: (arg: { queryKey: unknown }) => {
        state.invalidated.push(arg.queryKey);
        return Promise.resolve();
      },
    },
    errorMessage: String,
  };
});

vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: { __path?: string; __input?: unknown; enabled?: boolean }) => {
    const path = options.__path ?? '';
    const enabled = options.enabled !== false;
    state.queryInputs.push({ path, input: options.__input, enabled });
    return {
      data: enabled ? state.data[path] : undefined,
      error: null,
      isPending: false,
      isLoading: false,
      isFetching: false,
    };
  },
  useMutation: (options: { __path?: string; __onSuccess?: (res: unknown, variables: unknown) => void }) => {
    const path = options.__path ?? '';
    if (options.__onSuccess) state.mutationCallbacks.set(path, options.__onSuccess);
    return {
      mutate: (variables?: unknown) => {
        state.calls.push({ path, variables });
        options.__onSuccess?.(variables, variables);
      },
      isPending: false,
      error: null,
      variables: undefined,
    };
  },
}));

const { DuplicateHints, MergeParty, PartyDuplicates } = await import('../src/components/party-edit.tsx');
const { CrmMergePartySection, CrmPartyDuplicateHints, CrmPartyDuplicatesList } = await import(
  '../src/components/crm-party-duplicates.tsx'
);

const SRC = join(import.meta.dirname, '..', 'src');

const render = (node: ReactNode, locale: 'en' | 'vi' = 'en'): string =>
  renderToStaticMarkup(
    <IntlProvider locale={locale} timeZone="UTC" messages={catalog(locale)}>
      {node}
    </IntlProvider>,
  );

const mkContact = (over: Partial<Contact> = {}): Contact => ({
  id: '11111111-1111-4111-8111-111111111111',
  kind: 'person',
  name: 'Alex Morgan',
  taxCode: null,
  address: '123 Main St',
  email: 'alex@example.com',
  phone: '+1 555 0100',
  jobTitle: 'Founder',
  website: null,
  version: 2,
  createdAt: '2026-01-01T00:00:00Z',
  company: null,
  peopleCount: 0,
  openDeals: 1,
  referrals: { customers: 0, won: 0 },
  actorOrigin: 'ui',
  tainted: false,
  ...over,
});

const DUP_ID = '22222222-2222-4222-8222-222222222222';
const KEEP_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_ID = '44444444-4444-4444-8444-444444444444';

describe('CRM duplicate detection and merge (#13855)', () => {
  beforeEach(() => {
    state.asked.length = 0;
    state.calls.length = 0;
    state.invalidated.length = 0;
    state.queryInputs.length = 0;
    state.mutationCallbacks.clear();
    state.modules = ['crm', 'finance'];
    for (const k of Object.keys(state.data)) delete state.data[k];
  });

  it('shows DuplicateHints for members without merge buttons, and guards merge with ConfirmDialog for managers', () => {
    state.data['parties.duplicateHints'] = [
      {
        keep: { id: KEEP_ID, kind: 'organization', name: 'Acme Corp', taxCode: '99-1234567' },
        duplicate: { id: DUP_ID, kind: 'organization', name: 'Acme Corporation', taxCode: null },
        reasons: ['name', 'phone'],
      },
      {
        keep: { id: KEEP_ID, kind: 'organization', name: 'Acme Corp', taxCode: null },
        duplicate: { id: OTHER_ID, kind: 'person', name: 'Alex Acme', taxCode: null },
        reasons: ['phone'],
      },
      {
        keep: { id: OTHER_ID, kind: 'person', name: 'Beta LLC', taxCode: null },
        duplicate: { id: '55555555-5555-4555-8555-555555555555', kind: 'person', name: 'Beta', taxCode: null },
        reasons: ['tax_code'],
      },
    ];

    const memberHtml = render(<DuplicateHints canManage={false} enabled ns="contacts" sameKindOnly testId="contact-duplicate-merge" />);
    expect(memberHtml).toContain('data-testid="contact-duplicate-hints"');
    expect(memberHtml).toContain('Acme Corporation');
    expect(memberHtml).toContain('Acme Corp (99-1234567)');
    expect(memberHtml).toContain('similar name, same phone');
    expect(memberHtml).toContain('same organization by tax ID');
    expect(memberHtml).not.toContain('Alex Acme');
    expect(state.asked).toHaveLength(0);

    const mergedEvents: Array<{ partyId: string; keepId: string }> = [];
    render(
      <DuplicateHints
        canManage
        enabled
        ns="contacts"
        partyId={DUP_ID}
        sameKindOnly
        testId="contact-duplicate-merge"
        onMerged={(evt) => mergedEvents.push(evt)}
      />,
    );
    expect(state.asked).toHaveLength(1);
    expect(state.asked[0]?.description).toContain('Acme Corporation');
    expect(state.asked[0]?.description).toContain('Acme Corp (99-1234567)');
    expect(state.asked[0]?.render?.props.className).toContain('min-h-11');
    expect(state.asked[0]?.render?.props.className).toContain('max-w-full');
    expect(state.asked[0]?.render?.props.className).toContain('whitespace-normal');

    state.asked[0]?.onConfirm();
    expect(state.calls).toEqual([{ path: 'parties.markDuplicate', variables: { partyId: DUP_ID, keepId: KEEP_ID } }]);
    expect(mergedEvents).toEqual([{ partyId: DUP_ID, keepId: KEEP_ID }]);
    expect(state.invalidated).toEqual([
      ['parties'],
      ['crm', 'contacts'],
      ['crm', 'deals'],
      ['crm', 'activities'],
      ['crm', 'loyalty'],
      ['crm', 'enrichment'],
      ['crm', 'parties'],
      ['vouchers', 'printPayload'],
    ]);
  });

  it('renders MergeParty with responsive >= 44px controls, excludes self, and blocks merging when children exist', () => {
    const dup = {
      id: DUP_ID,
      name: 'Old Contact',
      taxCode: null,
      address: null,
      email: null,
      phone: null,
      version: 1,
      duplicates: [],
    };
    const keep = { id: KEEP_ID, name: 'Kept Contact', taxCode: 'TAX-1' };
    const html = render(<MergeParty party={dup} others={[dup, keep]} ns="contacts" />);

    expect(html).toContain('w-full max-w-full sm:w-72');
    expect(html).toContain('min-h-11');
    expect(html).toContain('Kept Contact · TAX-1');
    expect(html).not.toContain(`value="${DUP_ID}"`);
    expect(state.asked).toHaveLength(1);
    expect(state.asked[0]?.open).toBe(false);

    const hasChildrenHtml = render(
      <MergeParty
        party={{ ...dup, duplicates: [{ id: OTHER_ID, name: 'Merged Child', taxCode: null }] }}
        others={[keep]}
        ns="contacts"
      />,
    );
    expect(hasChildrenHtml).toContain(enMessages.contacts.mergeHasDuplicates);
    expect(hasChildrenHtml).not.toContain('data-testid="party-merge-submit"');
  });

  it('renders PartyDuplicates with >= 44px Separate button only for owners/admins', () => {
    const party = { duplicates: [{ id: DUP_ID, name: 'Dup Entry', taxCode: 'TAX-9' }] };

    const managerHtml = render(<PartyDuplicates party={party} canManage ns="contacts" />);
    expect(managerHtml).toContain('data-testid="contact-party-duplicates"');
    expect(managerHtml).toContain('Merged: Dup Entry · TAX-9');
    expect(managerHtml).toContain('min-h-11');
    expect(managerHtml).toContain('Separate');

    const memberHtml = render(<PartyDuplicates party={party} canManage={false} ns="contacts" />);
    expect(memberHtml).toContain('Merged: Dup Entry · TAX-9');
    expect(memberHtml).not.toContain('Separate');
  });

  it('gates parties.pick behind installed Finance module and filters CrmMergePartySection candidates by kind and erasure', () => {
    state.data['parties.pick'] = {
      items: [
        {
          id: KEEP_ID,
          name: 'Acme Corp',
          duplicates: [{ id: DUP_ID, name: 'Acme Duplicate', taxCode: null }],
        },
      ],
      truncated: false,
    };

    const withFinanceHtml = render(
      <CrmPartyDuplicatesList partyId={KEEP_ID} partyName="Acme Corp" canManage enabled />,
    );
    expect(withFinanceHtml).toContain('Acme Duplicate');
    expect(state.queryInputs.some((q) => q.path === 'parties.pick' && q.enabled)).toBe(true);

    state.queryInputs.length = 0;
    state.asked.length = 0;
    state.modules = ['crm'];
    const crmOnlyHtml = render(
      <CrmPartyDuplicatesList partyId={KEEP_ID} partyName="Acme Corp" canManage enabled />,
    );
    expect(crmOnlyHtml).toBe('');
    expect(state.queryInputs.some((q) => q.path === 'parties.pick' && q.enabled)).toBe(false);

    // Without Finance, CRM merge actions are hidden so users are never offered a merge without a UI path to separate it.
    const current = mkContact({ id: KEEP_ID, kind: 'organization', name: 'Acme Corp' });
    const crmOnlyMergeHtml = render(<CrmMergePartySection contact={current} enabled />);
    expect(crmOnlyMergeHtml).toBe('');
    expect(state.queryInputs.some((q) => q.path === 'crm.contacts.list' && q.enabled)).toBe(false);

    state.data['parties.duplicateHints'] = [
      {
        keep: { id: KEEP_ID, kind: 'organization', name: 'Acme Corp', taxCode: null },
        duplicate: { id: DUP_ID, kind: 'organization', name: 'Acme Duplicate', taxCode: null },
        reasons: ['name'],
      },
      {
        keep: { id: KEEP_ID, kind: 'organization', name: 'Acme Corp', taxCode: null },
        duplicate: { id: OTHER_ID, kind: 'person', name: 'Alex Mixed', taxCode: null },
        reasons: ['phone'],
      },
    ];
    const crmOnlyHintsHtml = render(<CrmPartyDuplicateHints partyId={KEEP_ID} canManage enabled />);
    expect(crmOnlyHintsHtml).toContain('Acme Duplicate');
    expect(crmOnlyHintsHtml).not.toContain('Alex Mixed');
    expect(state.queryInputs.find((q) => q.path === 'parties.duplicateHints')?.input).toEqual({
      partyId: KEEP_ID,
      sameKindOnly: true,
    });
    expect(state.asked).toHaveLength(0);

    state.modules = ['crm', 'finance'];
    state.queryInputs.length = 0;
    delete state.data['parties.pick'];
    state.data['crm.contacts.list'] = {
      items: [
        current,
        mkContact({ id: DUP_ID, kind: 'organization', name: 'Acme Duplicate' }),
        mkContact({ id: OTHER_ID, kind: 'organization', name: 'Erased Org', erasedAt: '2026-02-01T00:00:00Z' }),
      ],
      next: 'cursor-page-2',
    };
    const mergeSectionHtml = render(<CrmMergePartySection contact={current} enabled />);
    expect(mergeSectionHtml).toContain('data-testid="crm-merge-party-section"');
    expect(mergeSectionHtml).toContain('data-testid="crm-merge-search-input"');
    expect(mergeSectionHtml).toContain('data-testid="crm-merge-search-truncated"');
    expect(mergeSectionHtml).toContain(enMessages.contacts.mergeSearchTruncated);
    expect(mergeSectionHtml).toContain('Acme Duplicate');
    expect(mergeSectionHtml).not.toContain('Erased Org');
    const listQuery = state.queryInputs.find((q) => q.path === 'crm.contacts.list');
    expect(listQuery?.input).toEqual({
      filters: { v: 1, all: [{ field: 'kind', op: 'is', value: 'organization' }] },
      limit: 100,
    });

    state.asked.length = 0;
    const detailHintsHtml = render(<CrmPartyDuplicateHints partyId={KEEP_ID} canManage enabled />);
    expect(detailHintsHtml).toContain('Acme Duplicate');
    expect(state.asked).toHaveLength(1);

    // Non-BMP emoji near the 100-code-unit boundary must never exceed parties.pick's UTF-16 max(100) limit.
    const longEmojiName = `${'A'.repeat(99)}😀`;
    state.queryInputs.length = 0;
    render(<CrmPartyDuplicatesList partyId={KEEP_ID} partyName={longEmojiName} canManage enabled />);
    const pickInput = state.queryInputs.find((q) => q.path === 'parties.pick')?.input as { q?: string } | undefined;
    expect(pickInput?.q).toBe('A'.repeat(99));
    expect((pickInput?.q ?? '').length).toBeLessThanOrEqual(100);
  });

  it('wires DuplicateHints and CRM duplicate helpers cleanly across contacts, contact-detail, company-detail, and vendors with no title= tooltips', () => {
    const contactsSrc = readFileSync(join(SRC, 'routes/contacts.tsx'), 'utf8');
    const contactDetailSrc = readFileSync(join(SRC, 'routes/contact-detail.tsx'), 'utf8');
    const companyDetailSrc = readFileSync(join(SRC, 'routes/company-detail.tsx'), 'utf8');
    const vendorsSrc = readFileSync(join(SRC, 'routes/vendors.tsx'), 'utf8');
    const helperSrc = readFileSync(join(SRC, 'components/crm-party-duplicates.tsx'), 'utf8');

    expect(contactsSrc).toContain('<DuplicateHints');
    expect(contactsSrc).toContain('ns="contacts"');
    expect(contactsSrc).toContain('kind={kind}');
    expect(contactsSrc).toContain('sameKindOnly');
    expect(contactsSrc).toContain('enabled={orgMatchesSlug}');

    expect(contactDetailSrc).toContain('<CrmPartyDuplicateHints');
    expect(contactDetailSrc).toContain('<CrmPartyDuplicatesList');
    expect(contactDetailSrc).toContain('<CrmMergePartySection');

    expect(companyDetailSrc).toContain('<CrmPartyDuplicateHints');
    expect(companyDetailSrc).toContain('<CrmPartyDuplicatesList');
    expect(companyDetailSrc).toContain('<CrmMergePartySection');

    expect(vendorsSrc).toContain("import { DuplicateHints, EditParty, MergeParty, PartyDuplicates } from '../components/party-edit.tsx';");
    expect(vendorsSrc).not.toContain('function DuplicateHints(');

    expect(helperSrc).not.toMatch(/\btitle=/);
  });

  it('keeps EN/VI parity for all contacts duplicate and merge keys with no em dashes', () => {
    const keys = [
      'mergeInto',
      'mergeChoose',
      'mergeSearchLabel',
      'mergeSearchPlaceholder',
      'mergeSearchTruncated',
      'merge',
      'mergeConfirmTitle',
      'mergeConfirmDescription',
      'mergeConfirmAction',
      'mergeHasDuplicates',
      'merged',
      'mergeSuccess',
      'unmerge',
      'unmergeOf',
      'hintsTitle',
      'hintsIntro',
      'hint',
      'mergeHint',
    ] as const;

    for (const key of keys) {
      const enVal = enMessages.contacts[key];
      const viVal = viMessages.contacts[key];
      expect(typeof enVal).toBe('string');
      expect(typeof viVal).toBe('string');
      expect(enVal.length).toBeGreaterThan(0);
      expect(viVal.length).toBeGreaterThan(0);
      expect(enVal).not.toContain('—');
      expect(viVal).not.toContain('—');
    }
    expect(Object.keys(viMessages.contacts.reasons).sort()).toEqual(
      Object.keys(enMessages.contacts.reasons).sort(),
    );
    expect(enMessages.contacts.mergeConfirmDescription).not.toContain('Deals, activities');
    expect(enMessages.contacts.mergeConfirmDescription).toContain('stay on the merged record');
    expect(viMessages.contacts.mergeConfirmDescription).toContain('vẫn ở bản ghi cũ');
    expect(enMessages.contacts.hintsIntro).toContain('stay on the merged record');
    expect(viMessages.contacts.hintsIntro).toContain('vẫn ở bản ghi cũ');
    expect(viMessages.contacts.hintsIntro.length).toBeLessThanOrEqual(140);
    expect(viMessages.contacts.mergeConfirmDescription.length).toBeLessThanOrEqual(140);
  });
});
