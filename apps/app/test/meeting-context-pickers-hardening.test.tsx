// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for MeetingContextPickers (#10967): invisible-char UUID scrubbing, party/deal reconciliation,
// prefilled single-item MODULE_OFF hiding, and useId()-scoped hint aria-describedby linkage.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useState, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const PARTY_A = '00000000-0000-4000-8000-00000000a001';
const PARTY_B = '00000000-0000-4000-8000-00000000b002';
const DEAL_A = '00000000-0000-4000-8000-00000000d001';
const DEAL_PREFILL = '00000000-0000-4000-8000-00000000d009';
const PROJECT = '00000000-0000-4000-8000-00000000c001';
const PROJECT_PREFILL = '00000000-0000-4000-8000-00000000c009';

const state = vi.hoisted(() => ({
  modules: ['kernel', 'meetings', 'projects', 'crm'] as string[],
  projects: [] as unknown[],
  contacts: [] as unknown[],
  deals: [] as unknown[],
  prefilledProject: null as unknown,
  prefilledProjectError: null as unknown,
  prefilledParty: null as unknown,
  prefilledPartyError: null as unknown,
  prefilledDeal: null as unknown,
  prefilledDealError: null as unknown,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules, aiEnabled: false }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: async () => {
                if (route === 'projects.list') return { projects: state.projects };
                if (route === 'crm.contacts.list') return { items: state.contacts };
                if (route === 'crm.deals.list') return { items: state.deals };
                if (route === 'projects.get') {
                  if (state.prefilledProjectError) throw state.prefilledProjectError;
                  return state.prefilledProject ?? { id: opts?.input?.id ?? '', name: '' };
                }
                if (route === 'crm.contacts.get') {
                  if (state.prefilledPartyError) throw state.prefilledPartyError;
                  return state.prefilledParty ?? { id: opts?.input?.partyId ?? '', name: '' };
                }
                if (route === 'crm.deals.get') {
                  if (state.prefilledDealError) throw state.prefilledDealError;
                  return state.prefilledDeal ?? { id: opts?.input?.dealId ?? '', title: '' };
                }
                return {};
              },
            };
          };
        }
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    errorMessage: (error: unknown) => describeError(error, translator(), activeLocale()),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  MeetingContextPickers,
  meetingContextPayload,
  normalizePrefillId,
  reconcilePartyChange,
  useMeetingContextData,
} = await import('../src/components/meeting-context-pickers.tsx');
const { setOrgModules } = await import('../src/lib/org-modules.ts');

type Value = import('../src/components/meeting-context-pickers.tsx').MeetingContextValue;
type Option = import('../src/components/meeting-context-pickers.tsx').MeetingContextOption;

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  for (const opt of node.querySelectorAll('option')) opt.selected = opt.value === nextValue;
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

describe('normalizePrefillId invisible-char scrubbing (#10967)', () => {
  it('strips zero-width, BOM, BiDi and control characters and lowercases a valid UUID', () => {
    expect(normalizePrefillId(`\u200B${PROJECT.toUpperCase()}\uFEFF`)).toBe(PROJECT);
    expect(normalizePrefillId(`\u202E${PROJECT}\n`)).toBe(PROJECT);
    expect(normalizePrefillId(`  ${PROJECT}\t`)).toBe(PROJECT);
  });

  it('rejects invisible-only strings and space-split malformed UUIDs', () => {
    expect(normalizePrefillId('\u200B\uFEFF\u202E')).toBe('');
    expect(normalizePrefillId('00000000-0000- 4000-8000-00000000c001')).toBe('');
  });

  it('canonicalizes invisible-char UUIDs in meetingContextPayload', () => {
    expect(
      meetingContextPayload(
        { projectId: `\u200B${PROJECT.toUpperCase()}\uFEFF`, partyId: `\u202E${PARTY_A}\n`, dealId: 'bad' },
        { projectsVisible: true, partiesVisible: true, dealsVisible: true },
      ),
    ).toEqual({ projectId: PROJECT, partyId: PARTY_A });
  });
});

describe('reconcilePartyChange (#10967)', () => {
  const deals: Option[] = [{ id: DEAL_A.toUpperCase(), label: 'Deal A', partyId: PARTY_A.toUpperCase() }];
  const prev: Value = { projectId: PROJECT, partyId: PARTY_A, dealId: DEAL_A };

  it('clears a deal known to belong to another customer', () => {
    expect(reconcilePartyChange(prev, PARTY_B, deals)).toEqual({
      projectId: PROJECT,
      partyId: PARTY_B,
      dealId: '',
    });
  });

  it('keeps the deal when customer matches case-insensitively, customer is cleared, or deal party is unknown', () => {
    expect(reconcilePartyChange(prev, `\u200B${PARTY_A.toUpperCase()}`, deals)).toEqual({
      projectId: PROJECT,
      partyId: PARTY_A,
      dealId: DEAL_A,
    });
    expect(reconcilePartyChange(prev, '', deals)).toEqual({
      projectId: PROJECT,
      partyId: '',
      dealId: DEAL_A,
    });
    expect(reconcilePartyChange(prev, PARTY_B, [{ id: DEAL_A, label: 'Deal A' }])).toEqual({
      projectId: PROJECT,
      partyId: PARTY_B,
      dealId: DEAL_A,
    });
  });
});

describe('MeetingContextPickers mounted hardening (#10967)', () => {
  const domHarness = createScopedDomHarness();
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } },
    });
    state.modules = ['kernel', 'meetings', 'projects', 'crm'];
    setOrgModules(['kernel', 'meetings', 'projects', 'crm']);
    setCurrentOrg('org-10967');
    state.projects = [{ id: PROJECT, name: 'Dự án X' }];
    state.contacts = [
      { id: PARTY_A, name: 'Khách A' },
      { id: PARTY_B, name: 'Khách B' },
    ];
    state.deals = [{ id: DEAL_A, title: 'Deal A', partyId: PARTY_A, partyName: 'Khách A' }];
    state.prefilledProject = null;
    state.prefilledProjectError = null;
    state.prefilledParty = null;
    state.prefilledPartyError = null;
    state.prefilledDeal = null;
    state.prefilledDealError = null;
    setActiveLocale('vi');
  });

  afterEach(async () => {
    setActiveLocale('vi');
    setCurrentOrg(null);
    setOrgModules(null);
    await domHarness.teardownScopedDom();
    qc.clear();
  });

  async function mountNode(node: ReactNode) {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi')}>
            {node}
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    return container;
  }

  it('clears an incompatible deal when Customer changes, including deals resolved via prefill lookup', async () => {
    state.deals = [];
    state.prefilledDeal = { id: DEAL_PREFILL, title: 'Deal Prefill', partyId: PARTY_A, partyName: 'Khách A' };
    let latest: Value = { projectId: '', partyId: PARTY_A, dealId: DEAL_PREFILL };

    function Harness() {
      const [value, setValue] = useState<Value>(latest);
      latest = value;
      const data = useMeetingContextData(value);
      return <MeetingContextPickers value={value} onChange={setValue} data={data} idPrefix="record-context" />;
    }

    const container = await mountNode(<Harness />);
    await waitUntil(() => container.textContent.includes('Deal Prefill'), 'prefilled deal resolved');

    const partySelect = container.querySelector('[data-testid="record-context-party"]')!;
    await act(async () => {
      setSelectValue(partySelect, PARTY_B);
    });
    expect(latest).toEqual({ projectId: '', partyId: PARTY_B, dealId: '' });
  });

  it('hides a picker when its prefilled single-item lookup fails with MODULE_OFF', async () => {
    state.prefilledProjectError = Object.assign(new Error('module off'), {
      cause: { code: 'MODULE_OFF', data: { module: 'projects' } },
    });

    function Harness() {
      const [value, setValue] = useState<Value>({ projectId: PROJECT_PREFILL, partyId: '', dealId: '' });
      const data = useMeetingContextData(value);
      return <MeetingContextPickers value={value} onChange={setValue} data={data} idPrefix="record-context" />;
    }

    const container = await mountNode(<Harness />);
    await waitUntil(
      () =>
        container.querySelector('[data-testid="record-context-project"]') === null &&
        container.querySelector('[data-testid="record-context-party"]') !== null,
      'project picker hidden after prefill MODULE_OFF',
    );
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it('wires lockedHint via a useId()-scoped aria-describedby id and keeps 44px phone targets', async () => {
    const data = {
      projectsVisible: true,
      partiesVisible: true,
      dealsVisible: true,
      projects: [{ id: PROJECT, label: 'Dự án X' }],
      parties: [{ id: PARTY_A, label: 'Khách A' }],
      deals: [{ id: DEAL_A, label: 'Deal A', partyId: PARTY_A }],
    };

    const container = await mountNode(
      <>
        <MeetingContextPickers
          value={{ projectId: `\u200B${PROJECT.toUpperCase()}`, partyId: '', dealId: '' }}
          onChange={() => undefined}
          data={data}
          idPrefix="record-context"
          lockedHint="Đang khóa ngữ cảnh"
          disabled
        />
        <MeetingContextPickers
          value={{ projectId: '', partyId: '', dealId: '' }}
          onChange={() => undefined}
          data={data}
          idPrefix="record-context"
          lockedHint="Bản thứ hai"
          disabled
        />
      </>,
    );

    const selects = container.querySelectorAll('[data-testid="record-context-project"]');
    expect(selects).toHaveLength(2);
    expect(selects[0]!.value).toBe(PROJECT);
    expect(selects[0]!.className).toContain('max-md:min-h-11');

    const hintId1 = selects[0]!.getAttribute('aria-describedby') ?? '';
    const hintId2 = selects[1]!.getAttribute('aria-describedby') ?? '';
    expect(hintId1).toMatch(/^record-context-hint-/);
    expect(hintId2).toMatch(/^record-context-hint-/);
    expect(hintId1).not.toBe(hintId2);
    expect(container.querySelector(`#${hintId1}`)?.textContent).toBe('Đang khóa ngữ cảnh');
    expect(container.querySelector(`#${hintId2}`)?.textContent).toBe('Bản thứ hai');
  });
});
