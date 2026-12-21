// SPDX-License-Identifier: AGPL-3.0-only
// Component & Contacts/Companies list tests for bulk actions & CSV export (#11198):
// bounded select-all (PARTY_BULK_MAX = 100), viewer CSV-only guard, editor confirmation modals
// (Add Tags with 50-char validation, Remove Tags with quick-pick, Assign Owner, Lifecycle Stage on Contacts only,
// Safe Archive confirmation & Restore), org-pinned filtered CSV export pagination with baseCurrency,
// EN/VI i18n parity, and zero coworker chat buttons.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PARTY_BULK_MAX,
  PARTY_TAG_MAX_LENGTH,
  type Contact,
  type PartyBulkUpdate,
  type PartyBulkUpdateResult,
} from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const USER_OWNER = '01900000-0000-7000-8000-000000000040';
const USER_MEMBER = '01900000-0000-7000-8000-000000000041';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  slug: 'acme',
  role: 'owner' as 'owner' | 'admin' | 'member' | 'viewer',
  baseCurrency: 'VND',
  contacts: [] as Contact[],
  hasNextPage: false,
  listPages: [] as Array<{ items: Contact[]; next: string | null }>,
  listCalls: [] as unknown[],
  clientForOrgSlugs: [] as string[],
  bulkCalls: [] as PartyBulkUpdate[],
  bulkResponse: null as PartyBulkUpdateResult | null,
  downloadedCsv: [] as { filename: string; content: string }[],
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: state.slug }),
  useSearch: () => ({}),
  useNavigate: () => () => Promise.resolve(),
  Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) => (
    <a href={to ?? '#'} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: false, modules: ['kernel', 'crm'] }),
}));

vi.mock('../src/lib/contact-csv-export.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/contact-csv-export.ts')>();
  return {
    ...actual,
    downloadContactsCsv: (filename: string, content: string) => {
      state.downloadedCsv.push({ filename, content });
    },
  };
});

vi.mock('../src/components/view-tabs.tsx', () => ({
  ViewTabs: () => <div data-testid="stub-view-tabs" />,
}));

vi.mock('../src/components/add-contact-panel.tsx', () => ({
  AddContactPanel: () => null,
}));

vi.mock('../src/components/crm-enrichment-panel.tsx', () => ({
  CrmEnrichmentPanel: () => <div data-testid="stub-enrichment" />,
}));

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      checked,
      indeterminate,
      disabled,
      onCheckedChange,
      ...rest
    }: {
      checked?: boolean;
      indeterminate?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
      [k: string]: unknown;
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': indeterminate ? 'mixed' : Boolean(checked),
        disabled: Boolean(disabled),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? h('div', { 'data-slot': 'dialog' }, children) : null),
    DialogContent: ({ children, closeLabel, ...rest }: { children?: ReactNode; closeLabel?: string; [k: string]: unknown }) =>
      h('section', { role: 'dialog', 'data-close-label': closeLabel, ...rest }, children),
    DialogHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('header', rest, children),
    DialogTitle: ({ children }: { children?: ReactNode }) => h('h2', null, children),
    DialogDescription: ({ children }: { children?: ReactNode }) => h('p', null, children),
    DialogFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('footer', rest, children),
  };
});

vi.mock('@ludy/ui/components/popover', async () => {
  const { cloneElement, createElement: h, isValidElement } = await import('react');
  return {
    Popover: ({ children }: { children?: ReactNode }) => h('div', null, children),
    PopoverTrigger: ({ render: r, children, ...rest }: { render?: unknown; children?: ReactNode; [k: string]: unknown }) =>
      isValidElement(r)
        ? cloneElement(r as ReactElement<Record<string, unknown>>, rest, children)
        : h('button', { type: 'button', ...rest }, children),
    PopoverContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', rest, children),
    PopoverTitle: ({ children }: { children?: ReactNode }) => h('h3', null, children),
  };
});

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createElement: h } = await import('react');
  return {
    Tabs: ({ children }: { children?: ReactNode }) => h('div', null, children),
    TabsList: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', { role: 'tablist', ...rest }, children),
    TabsTrigger: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('button', { type: 'button', role: 'tab', ...rest }, children),
    TabsContent: ({ value, children }: { value: string; children?: ReactNode }) => (value === 'list' ? h('div', null, children) : null),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(
      (...args: unknown[]) => {
        if (path.join('.') === 'crm.contacts.list') {
          state.listCalls.push(args[0]);
          const pageIndex = state.listCalls.length - 1;
          return Promise.resolve(state.listPages[pageIndex] ?? { items: state.contacts, next: null });
        }
        return Promise.resolve({});
      },
      {
        get: (_t, prop: string) => {
          const full = [...path, prop].join('.');
          if (prop === 'queryOptions') {
            return (args?: { input?: unknown }) => ({
              queryKey: [...path, args?.input ?? {}],
              queryFn: () => {
                if (path.join('.') === 'org.get') {
                  return Promise.resolve({
                    role: state.role,
                    baseCurrency: state.baseCurrency,
                    members: [
                      { userId: USER_OWNER, displayName: 'Nguyễn Chủ Doanh Nghiệp', email: 'owner@example.test' },
                      { userId: USER_MEMBER, displayName: 'Trần Nhân Viên', email: 'member@example.test' },
                    ],
                  });
                }
                if (path.join('.') === 'crm.contacts.hygieneBatch') {
                  return Promise.resolve([]);
                }
                return Promise.resolve([]);
              },
            });
          }
          if (prop === 'infiniteOptions') {
            return (args?: { input?: (cursor: string | undefined) => unknown }) => ({
              queryKey: [...path, 'infinite', args?.input?.(undefined) ?? {}],
              initialPageParam: undefined as string | undefined,
              getNextPageParam: (p: { next: string | null }) => p.next ?? undefined,
              queryFn: () =>
                Promise.resolve({
                  items: state.contacts,
                  next: state.hasNextPage ? 'cursor-next' : null,
                }),
            });
          }
          if (prop === 'mutationOptions') {
            return (opts?: { onSuccess?: (result: PartyBulkUpdateResult) => void }) => ({
              mutationFn: async (input: PartyBulkUpdate) => {
                state.bulkCalls.push(input);
                const result: PartyBulkUpdateResult = state.bulkResponse ?? {
                  updatedIds: input.partyIds,
                  skippedIds: [],
                };
                return result;
              },
              onSuccess: opts?.onSuccess,
            });
          }
          if (prop === 'key' || prop === 'queryKey') return () => path;
          if (full === 'crm.contacts.list') return node([...path, prop]);
          return node([...path, prop]);
        },
      },
    );
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: (slug: string) => {
      state.clientForOrgSlugs.push(slug);
      return node([]);
    },
    queryClient: state.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

// Install scoped DOM before loading react-dom/client so React 19 binds handlers cleanly on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ContactsPage, CompaniesPage } = await import('../src/routes/contacts.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function makeContact(index: number, kind: 'person' | 'organization' = 'person', overrides: Partial<Contact> = {}): Contact {
  const id = `01900000-0000-7000-8000-${String(index).padStart(12, '0')}`;
  return {
    id,
    kind,
    name: kind === 'organization' ? `Công ty ${index}` : `Liên hệ ${index}`,
    taxCode: kind === 'organization' ? `030000${String(index).padStart(4, '0')}` : null,
    address: '10 Lê Lợi, Q.1',
    email: kind === 'person' ? `contact${index}@example.test` : null,
    phone: kind === 'person' ? `0901000${String(index).padStart(3, '0')}` : null,
    jobTitle: kind === 'person' ? 'Trưởng phòng' : null,
    website: kind === 'organization' ? `https://company${index}.example` : null,
    version: 1,
    createdAt: '2026-12-01T08:00:00.000Z',
    company: kind === 'person' ? { id: 'comp-1', name: 'Công ty Ánh Dương' } : null,
    peopleCount: kind === 'organization' ? 2 : 0,
    openDeals: 1,
    referrals: { customers: 0, won: 0 },
    actorOrigin: 'ui',
    tainted: false,
    profile: {
      id: `prof-${index}`,
      partyId: id,
      lifecycleStage: 'lead',
      targetTier: null,
      targetOwnerUserId: null,
      targetNotes: null,
      tags: index === 1 ? ['vip', 'q2-2026'] : ['vip'],
      archivedAt: null,
      updatedAt: '2026-12-05T08:00:00.000Z',
    },
    ...overrides,
  };
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return root.querySelector(`[data-testid="${testId}"]`);
}

function clickNode(node: FakeDomNode | null): void {
  expect(node).not.toBeNull();
  node!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function typeInput(node: FakeDomNode | null, nextValue: string): void {
  expect(node).not.toBeNull();
  if (node!.tagName === 'INPUT' && node!.type === '') node!.type = 'text';
  valueSetter.call(node!, nextValue);
  node!.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode | null, nextValue: string): void {
  expect(node).not.toBeNull();
  valueSetter.call(node!, nextValue);
  for (const opt of node!.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  node!.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function submitForm(container: FakeDomNode | null): void {
  expect(container).not.toBeNull();
  const form = container!.querySelector('form');
  if (!form) throw new Error('Form not found');
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
  });
}

describe('ContactBulkBar & Contacts/Companies list bulk actions (#11198)', () => {
  const harness = createScopedDomHarness();
  let container: FakeDomNode;
  let root: ReturnType<typeof createRoot> | null = null;

  beforeEach(() => {
    setActiveLocale('vi');
    harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    state.slug = 'acme';
    state.role = 'owner';
    state.baseCurrency = 'VND';
    state.contacts = [makeContact(1), makeContact(2)];
    state.hasNextPage = false;
    state.listPages = [];
    state.listCalls = [];
    state.clientForOrgSlugs = [];
    state.bulkCalls = [];
    state.bulkResponse = null;
    state.downloadedCsv = [];
    state.client.clear();
    container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
  });

  afterEach(async () => {
    root = null;
    await harness.teardownScopedDom();
  });

  async function mountPage(element: ReactElement): Promise<void> {
    await act(async () => {
      root!.render(
        <I18nProvider>
          <QueryClientProvider client={state.client}>{element}</QueryClientProvider>
        </I18nProvider>,
      );
    });
    await flush();
  }

  it('bounds select-all at PARTY_BULK_MAX (100), validates over-length tags, and confirms add_tags and archive on Contacts', async () => {
    state.contacts = Array.from({ length: PARTY_BULK_MAX + 5 }, (_, i) => makeContact(i + 1));
    await mountPage(<ContactsPage />);

    await act(async () => {
      clickNode(findByTestId(container, 'contacts-select-all-checkbox'));
    });

    expect(findByTestId(container, 'contact-bulk-bar')).not.toBeNull();
    expect(findByTestId(container, 'contact-bulk-selected-count')?.textContent).toContain('100');
    expect(findByTestId(container, 'contact-bulk-cap-indicator')).not.toBeNull();
    expect(findByTestId(container, 'contact-bulk-lifecycle-btn')).not.toBeNull();

    // No coworker chat buttons anywhere in Contacts bulk UI.
    expect(container.textContent).not.toMatch(/Hỏi\s+(Dy|Vy|Ly|Uy|My|Ty)/i);

    // Open Add Tags modal and test 51-char tag validation keeps confirm disabled without crashing.
    await act(async () => {
      clickNode(findByTestId(container, 'contact-bulk-add-tags-btn'));
    });
    const dialog = findByTestId(container, 'contact-bulk-confirm-dialog');
    expect(dialog).not.toBeNull();
    await act(async () => {
      typeInput(findByTestId(container, 'contact-bulk-tags-input'), 'a'.repeat(PARTY_TAG_MAX_LENGTH + 1));
    });
    expect(findByTestId(container, 'contact-bulk-confirm-btn')?.disabled).toBe(true);
    expect(dialog?.textContent).toContain(String(PARTY_TAG_MAX_LENGTH));

    // Type valid tags and confirm (deduplicated & sorted deterministically).
    await act(async () => {
      typeInput(findByTestId(container, 'contact-bulk-tags-input'), 'vip, q3-2026, VIP');
    });
    expect(findByTestId(container, 'contact-bulk-confirm-btn')?.disabled).toBe(false);
    await act(async () => {
      submitForm(dialog);
    });
    await flush();

    expect(state.bulkCalls).toHaveLength(1);
    expect(state.bulkCalls[0]).toMatchObject({
      action: 'add_tags',
      tags: ['q3-2026', 'vip'],
    });
    expect(state.bulkCalls[0]?.partyIds).toHaveLength(PARTY_BULK_MAX);
    expect(findByTestId(container, 'contact-bulk-notice')).not.toBeNull();

    // Select first contact and open Archive confirmation modal (verify safe-archive description).
    await act(async () => {
      clickNode(findByTestId(container, `contact-select-${state.contacts[0]!.id}`));
    });
    await act(async () => {
      clickNode(findByTestId(container, 'contact-bulk-archive-btn'));
    });
    const archiveDialog = findByTestId(container, 'contact-bulk-confirm-dialog');
    expect(archiveDialog?.textContent).toContain('Lưu trữ mềm');
    await act(async () => {
      submitForm(archiveDialog);
    });
    await flush();
    expect(state.bulkCalls.at(-1)).toEqual({
      action: 'archive',
      partyIds: [state.contacts[0]!.id],
    });
  });

  it('hides lifecycle stage bulk button on Companies list while supporting tags, owner, archive, and CSV export', async () => {
    state.contacts = [makeContact(1, 'organization'), makeContact(2, 'organization')];
    await mountPage(<CompaniesPage />);

    await act(async () => {
      clickNode(findByTestId(container, 'contacts-select-all-checkbox'));
    });

    expect(findByTestId(container, 'contact-bulk-bar')).not.toBeNull();
    expect(findByTestId(container, 'contact-bulk-add-tags-btn')).not.toBeNull();
    expect(findByTestId(container, 'contact-bulk-remove-tags-btn')).not.toBeNull();
    expect(findByTestId(container, 'contact-bulk-assign-owner-btn')).not.toBeNull();
    expect(findByTestId(container, 'contact-bulk-archive-btn')).not.toBeNull();
    expect(findByTestId(container, 'contact-bulk-lifecycle-btn')).toBeNull();

    // Assign owner on Companies.
    await act(async () => {
      clickNode(findByTestId(container, 'contact-bulk-assign-owner-btn'));
    });
    const dialog = findByTestId(container, 'contact-bulk-confirm-dialog');
    await act(async () => {
      setSelectValue(findByTestId(container, 'contact-bulk-owner-select'), USER_MEMBER);
    });
    await act(async () => {
      submitForm(dialog);
    });
    await flush();
    expect(state.bulkCalls.at(-1)).toEqual({
      action: 'assign_owner',
      partyIds: state.contacts.map((c) => c.id),
      ownerUserId: USER_MEMBER,
    });
  });

  it('restricts viewer to CSV export (selected and org-pinned filtered pagination) with org baseCurrency and hides all edit actions', async () => {
    state.role = 'viewer';
    state.baseCurrency = 'USD';
    const c1 = makeContact(1, 'person', { name: '=CMD("calc")' });
    const c2 = makeContact(2, 'person', { name: 'Nguyễn Văn B' });
    state.contacts = [c1];
    state.listPages = [
      { items: [c1], next: 'page-2' },
      { items: [c2], next: null },
    ];
    await mountPage(<ContactsPage />);

    // Viewer can select and export selected CSV, but sees no mutation buttons.
    await act(async () => {
      clickNode(findByTestId(container, `contact-select-${c1.id}`));
    });
    expect(findByTestId(container, 'contact-bulk-add-tags-btn')).toBeNull();
    expect(findByTestId(container, 'contact-bulk-assign-owner-btn')).toBeNull();
    expect(findByTestId(container, 'contact-bulk-archive-btn')).toBeNull();
    expect(findByTestId(container, 'contact-bulk-export-csv-btn')).not.toBeNull();

    await act(async () => {
      clickNode(findByTestId(container, 'contact-bulk-export-csv-btn'));
    });
    expect(state.downloadedCsv).toHaveLength(1);
    expect(state.downloadedCsv[0]?.content).toContain(`"'=CMD(""calc"")"`);
    expect(state.downloadedCsv[0]?.content).toContain('"USD"');

    // Viewer can also export ALL filtered rows across paginated org-pinned list responses.
    await act(async () => {
      clickNode(findByTestId(container, 'contacts-export-filtered-csv-btn'));
    });
    await flush();
    expect(state.clientForOrgSlugs).toEqual(['acme']);
    expect(state.listCalls).toHaveLength(2);
    expect(state.downloadedCsv).toHaveLength(2);
    expect(state.downloadedCsv[1]?.content).toContain('"Nguyễn Văn B"');
    expect(state.downloadedCsv[1]?.content).toContain('"USD"');
  });

  it('switches Archive button to Restore when archived filter is enabled', async () => {
    state.contacts = [
      makeContact(1, 'person', {
        profile: {
          id: 'prof-arch',
          partyId: '01900000-0000-7000-8000-000000000001',
          lifecycleStage: 'lead',
          targetTier: null,
          targetOwnerUserId: null,
          targetNotes: null,
          tags: [],
          archivedAt: '2026-12-10T00:00:00.000Z',
          updatedAt: '2026-12-10T00:00:00.000Z',
        },
      }),
    ];
    await mountPage(<ContactsPage />);

    await act(async () => {
      clickNode(findByTestId(container, 'contact-archived-filter-checkbox'));
    });
    await flush();
    await act(async () => {
      clickNode(findByTestId(container, `contact-select-${state.contacts[0]!.id}`));
    });
    expect(findByTestId(container, 'contact-bulk-archive-btn')).toBeNull();
    expect(findByTestId(container, 'contact-bulk-unarchive-btn')).not.toBeNull();
  });

  it('excludes PDPL-erased contacts from select-all and disables their row checkboxes', async () => {
    const activeContact = makeContact(1, 'person');
    const erasedContact = makeContact(2, 'person', { erasedAt: '2026-12-12T00:00:00.000Z' });
    state.contacts = [activeContact, erasedContact];
    await mountPage(<ContactsPage />);

    expect(findByTestId(container, `contact-select-${erasedContact.id}`)?.disabled).toBe(true);
    await act(async () => {
      clickNode(findByTestId(container, 'contacts-select-all-checkbox'));
    });
    expect(findByTestId(container, 'contact-bulk-selected-count')?.textContent).toContain('1');
  });

  it('has complete VI and EN i18n key parity for bulk actions, tag/archived filters, and filter chips', () => {
    const collectKeys = (obj: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(obj)
        .flatMap(([k, v]) => {
          const path = prefix ? `${prefix}.${k}` : k;
          return v !== null && typeof v === 'object' && !Array.isArray(v)
            ? collectKeys(v as Record<string, unknown>, path)
            : [path];
        })
        .sort();

    expect(collectKeys(viMessages.contacts.bulk as Record<string, unknown>)).toEqual(
      collectKeys(en.contacts.bulk as Record<string, unknown>),
    );
    expect(collectKeys(viMessages.contacts.filters as Record<string, unknown>)).toEqual(
      collectKeys(en.contacts.filters as Record<string, unknown>),
    );
    expect(collectKeys(viMessages.filterChips.field as Record<string, unknown>)).toEqual(
      collectKeys(en.filterChips.field as Record<string, unknown>),
    );
  });
});
