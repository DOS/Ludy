// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for MeetingContextPickers hardening (#11691):
// org+epoch query fencing, nested MODULE_OFF detection, strict UUID normalization across
// payloads/queries/NativeSelects, Unicode label hygiene, malformed/duplicate row resilience,
// visible role="alert" error state, ref-locked 44px Retry recovery, and WCAG 2.2 AA scoped IDs.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useState, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { getCurrentOrg, setCurrentOrg } from '../src/lib/http-fetch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void };

function makeDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const PROJECT_A1 = '00000000-0000-4000-8000-000000011601';
const PROJECT_B1 = '00000000-0000-4000-8000-000000011602';
const PROJECT_MISSING = '00000000-0000-4000-8000-000000011609';
const PARTY_A1 = '00000000-0000-4000-8000-000000011611';
const PARTY_B1 = '00000000-0000-4000-8000-000000011612';
const PARTY_MISSING = '00000000-0000-4000-8000-000000011619';
const DEAL_A1 = '00000000-0000-4000-8000-000000011621';
const DEAL_B1 = '00000000-0000-4000-8000-000000011622';
const DEAL_MISSING = '00000000-0000-4000-8000-000000011629';

type MockResult<T> = { value: T } | { error: unknown } | { deferred: Deferred<T> };

const state = vi.hoisted(() => ({
  modules: ['kernel', 'meetings', 'projects', 'crm'] as string[],
  aiCalls: 0,
  calls: {
    projectsList: [] as Array<{ org: string | null; input: unknown }>,
    contactsList: [] as Array<{ org: string | null; input: unknown }>,
    dealsList: [] as Array<{ org: string | null; input: unknown }>,
    projectsGet: [] as Array<{ org: string | null; input: unknown }>,
    contactsGet: [] as Array<{ org: string | null; input: unknown }>,
    dealsGet: [] as Array<{ org: string | null; input: unknown }>,
  },
  projectsByOrg: {} as Record<string, unknown[]>,
  contactsByOrg: {} as Record<string, unknown[]>,
  dealsByOrg: {} as Record<string, unknown[]>,
  prefilledProjectByOrg: {} as Record<string, Record<string, unknown>>,
  prefilledPartyByOrg: {} as Record<string, Record<string, unknown>>,
  prefilledDealByOrg: {} as Record<string, Record<string, unknown>>,
  projectsListQueue: [] as Array<MockResult<{ projects: unknown[] }>>,
  contactsListQueue: [] as Array<MockResult<{ items: unknown[] }>>,
  dealsListQueue: [] as Array<MockResult<{ items: unknown[] }>>,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules, aiEnabled: false }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');

  const settleQueued = <T,>(queue: Array<MockResult<T>>): Promise<T> | null => {
    const next = queue.shift();
    if (!next) return null;
    if ('deferred' in next) return next.deferred.promise;
    if ('error' in next) return Promise.reject(next.error);
    return Promise.resolve(next.value);
  };

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: async () => {
                if (route.startsWith('ai.')) state.aiCalls += 1;
                const org = getCurrentOrg();
                const orgKey = org ?? 'default';

                if (route === 'projects.list') {
                  state.calls.projectsList.push({ org, input: opts?.input });
                  const queued = settleQueued(state.projectsListQueue);
                  if (queued) return queued;
                  return { projects: state.projectsByOrg[orgKey] ?? [] };
                }
                if (route === 'crm.contacts.list') {
                  state.calls.contactsList.push({ org, input: opts?.input });
                  const queued = settleQueued(state.contactsListQueue);
                  if (queued) return queued;
                  return { items: state.contactsByOrg[orgKey] ?? [] };
                }
                if (route === 'crm.deals.list') {
                  state.calls.dealsList.push({ org, input: opts?.input });
                  const queued = settleQueued(state.dealsListQueue);
                  if (queued) return queued;
                  const items = state.dealsByOrg[orgKey] ?? [];
                  const filterParty = opts?.input?.partyId;
                  if (typeof filterParty === 'string' && filterParty !== '') {
                    return {
                      items: items.filter(
                        (d) =>
                          d &&
                          typeof d === 'object' &&
                          (d as { partyId?: unknown }).partyId === filterParty,
                      ),
                    };
                  }
                  return { items };
                }
                if (route === 'projects.get') {
                  state.calls.projectsGet.push({ org, input: opts?.input });
                  const id = typeof opts?.input?.id === 'string' ? opts.input.id : '';
                  return state.prefilledProjectByOrg[orgKey]?.[id] ?? { id, name: '' };
                }
                if (route === 'crm.contacts.get') {
                  state.calls.contactsGet.push({ org, input: opts?.input });
                  const id = typeof opts?.input?.partyId === 'string' ? opts.input.partyId : '';
                  return state.prefilledPartyByOrg[orgKey]?.[id] ?? { id, name: '' };
                }
                if (route === 'crm.deals.get') {
                  state.calls.dealsGet.push({ org, input: opts?.input });
                  const id = typeof opts?.input?.dealId === 'string' ? opts.input.dealId : '';
                  return state.prefilledDealByOrg[orgKey]?.[id] ?? { id, title: '' };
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

// Install scoped DOM before loading react-dom/client so React 19 binds handlers cleanly on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  MeetingContextPickers,
  isModuleOffError,
  meetingContextPayload,
  normalizePrefillId,
  sanitizeContextText,
  sanitizeIdPrefix,
  useMeetingContextData,
} = await import('../src/components/meeting-context-pickers.tsx');
const { setOrgModules } = await import('../src/lib/org-modules.ts');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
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

function PickerHarness({
  initialValue,
  idPrefix = 'record-context',
  lockedHint = null,
  disabled = false,
}: {
  initialValue: { projectId: string; partyId: string; dealId: string };
  idPrefix?: string;
  lockedHint?: string | null;
  disabled?: boolean;
}) {
  const [value, setValue] = useState(initialValue);
  const data = useMeetingContextData(value);
  return (
    <MeetingContextPickers
      value={value}
      onChange={setValue}
      data={data}
      idPrefix={idPrefix}
      lockedHint={lockedHint}
      disabled={disabled}
    />
  );
}

describe('MeetingContextPickers pure helpers (#11691)', () => {
  it('normalizes valid UUIDs to lowercase and rejects non-strings and malformed values', () => {
    expect(normalizePrefillId(`  ${PROJECT_A1.toUpperCase()}  `)).toBe(PROJECT_A1);
    expect(normalizePrefillId(PROJECT_A1)).toBe(PROJECT_A1);
    expect(normalizePrefillId('')).toBe('');
    expect(normalizePrefillId('   ')).toBe('');
    expect(normalizePrefillId('not-a-uuid')).toBe('');
    expect(normalizePrefillId(undefined)).toBe('');
    expect(normalizePrefillId(null)).toBe('');
    expect(normalizePrefillId(12345)).toBe('');
    expect(normalizePrefillId({ id: PROJECT_A1 })).toBe('');
  });

  it('canonicalizes meetingContextPayload UUIDs, drops malformed values, and omits hidden modules', () => {
    expect(
      meetingContextPayload(
        {
          projectId: ` ${PROJECT_A1.toUpperCase()} `,
          partyId: 'not-a-uuid',
          dealId: DEAL_A1.toUpperCase(),
        },
        { projectsVisible: true, partiesVisible: true, dealsVisible: true },
      ),
    ).toEqual({
      projectId: PROJECT_A1,
      dealId: DEAL_A1,
    });

    expect(
      meetingContextPayload(
        {
          projectId: PROJECT_A1.toUpperCase(),
          partyId: PARTY_A1.toUpperCase(),
          dealId: DEAL_A1.toUpperCase(),
        },
        { projectsVisible: false, partiesVisible: true, dealsVisible: false },
      ),
    ).toEqual({
      partyId: PARTY_A1,
    });
  });

  it('detects direct and nested MODULE_OFF errors safely across cause/data chains, cycles, and throwing getters', () => {
    expect(isModuleOffError({ code: 'MODULE_OFF' })).toBe(true);
    expect(isModuleOffError({ cause: { code: 'MODULE_OFF', data: { module: 'projects' } } })).toBe(true);
    expect(isModuleOffError({ data: { code: 'MODULE_OFF' } })).toBe(true);
    expect(isModuleOffError({ cause: { data: { code: 'MODULE_OFF' } } })).toBe(true);
    expect(isModuleOffError(new Error('network error'))).toBe(false);
    expect(isModuleOffError({ code: 'INTERNAL_SERVER_ERROR', cause: { code: 'TIMEOUT' } })).toBe(false);
    expect(isModuleOffError(null)).toBe(false);
    expect(isModuleOffError('MODULE_OFF')).toBe(false);

    const cyclic: Record<string, unknown> = { code: 'OTHER' };
    cyclic.cause = cyclic;
    expect(isModuleOffError(cyclic)).toBe(false);

    const hostile = {};
    Object.defineProperty(hostile, 'code', {
      get() {
        throw new Error('getter failed');
      },
    });
    Object.defineProperty(hostile, 'cause', {
      get() {
        throw new Error('cause getter failed');
      },
    });
    expect(isModuleOffError(hostile)).toBe(false);
  });

  it('sanitizes control chars, BiDi overrides, invisible marks, fillers, lone surrogates, and selector-only strings', () => {
    expect(sanitizeContextText('\u202EProject\u0000\n\tAlpha\u200B')).toBe('Project Alpha');
    expect(sanitizeContextText('\u2066\u2069\u200E\u200F\u061C\uFEFF\u00AD\u034F')).toBe('');
    expect(sanitizeContextText('\uFE0F\uFE00\u{E0100}')).toBe('');
    expect(sanitizeContextText('\u115F\u1160\u3164\uFFA0\u2800')).toBe('');
    expect(sanitizeContextText('A\uD800B\uDFFFC')).toBe('ABC');
    expect(sanitizeContextText('\uDFFF\uD800')).toBe('');
    expect(sanitizeContextText('A\u200DB')).toBe('AB');
    expect(sanitizeContextText('Tie\u0302\u0301ng   Vie\u0323\u0302t')).toBe('Tiếng Việt');
    expect(sanitizeContextText('Launch 🚀 ❤️')).toBe('Launch 🚀 ❤️');
    expect(sanitizeContextText(null)).toBe('');
    expect(sanitizeContextText(42)).toBe('');
  });

  it('sanitizes unsafe idPrefix characters while keeping valid prefixes intact', () => {
    expect(sanitizeIdPrefix('record-context', 'fallback')).toBe('record-context');
    expect(sanitizeIdPrefix('new-meeting-context', 'fallback')).toBe('new-meeting-context');
    expect(sanitizeIdPrefix('bad "prefix" <x>', 'fallback')).toBe('bad-prefix-x');
    expect(sanitizeIdPrefix('   !!!   ', 'fallback')).toBe('fallback');
    expect(sanitizeIdPrefix(null, 'fallback')).toBe('fallback');
  });
});

describe('MeetingContextPickers mounted hardening (#11691)', () => {
  const domHarness = createScopedDomHarness();
  let qc: QueryClient;

  beforeEach(() => {
    qc = new QueryClient({
      defaultOptions: { queries: { retryOnMount: false, retryDelay: 0 }, mutations: { retry: false } },
    });
    state.modules = ['kernel', 'meetings', 'projects', 'crm'];
    setOrgModules(['kernel', 'meetings', 'projects', 'crm']);
    setCurrentOrg('org-alpha');
    state.aiCalls = 0;
    state.calls.projectsList = [];
    state.calls.contactsList = [];
    state.calls.dealsList = [];
    state.calls.projectsGet = [];
    state.calls.contactsGet = [];
    state.calls.dealsGet = [];
    state.projectsListQueue = [];
    state.contactsListQueue = [];
    state.dealsListQueue = [];
    state.projectsByOrg = {
      'org-alpha': [{ id: PROJECT_A1, name: 'Alpha ERP' }],
      'org-beta': [{ id: PROJECT_B1, name: 'Beta Mobile' }],
    };
    state.contactsByOrg = {
      'org-alpha': [{ id: PARTY_A1, name: 'Alpha Customer' }],
      'org-beta': [{ id: PARTY_B1, name: 'Beta Customer' }],
    };
    state.dealsByOrg = {
      'org-alpha': [{ id: DEAL_A1, title: 'Alpha Annual', partyId: PARTY_A1, partyName: 'Alpha Customer' }],
      'org-beta': [{ id: DEAL_B1, title: 'Beta Growth', partyId: PARTY_B1, partyName: 'Beta Customer' }],
    };
    state.prefilledProjectByOrg = {
      'org-alpha': { [PROJECT_MISSING]: { id: PROJECT_MISSING, name: 'Alpha Hidden Project' } },
      'org-beta': { [PROJECT_MISSING]: { id: PROJECT_MISSING, name: 'Beta Hidden Project' } },
    };
    state.prefilledPartyByOrg = {
      'org-alpha': { [PARTY_MISSING]: { id: PARTY_MISSING, name: 'Alpha Hidden Party' } },
      'org-beta': { [PARTY_MISSING]: { id: PARTY_MISSING, name: 'Beta Hidden Party' } },
    };
    state.prefilledDealByOrg = {
      'org-alpha': { [DEAL_MISSING]: { id: DEAL_MISSING, title: 'Alpha Hidden Deal', partyName: 'Alpha Customer' } },
      'org-beta': { [DEAL_MISSING]: { id: DEAL_MISSING, title: 'Beta Hidden Deal', partyName: 'Beta Customer' } },
    };
    setActiveLocale('vi');
  });

  afterEach(async () => {
    setActiveLocale('vi');
    setCurrentOrg(null);
    setOrgModules(null);
    await domHarness.teardownScopedDom();
    qc.clear();
  });

  async function mountNode(element: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const wrap = (node: ReactNode) => (
      <QueryClientProvider client={qc}>
        <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
          {node}
        </IntlProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(wrap(element));
    });
    return {
      container,
      rerender: async (nextElement: ReactNode) => {
        await act(async () => {
          root.render(wrap(nextElement));
        });
      },
    };
  }

  it('fences all list and prefill queries by active org slug and cache epoch without cross-org stale cache bleed', async () => {
    const { container, rerender } = await mountNode(
      <PickerHarness
        initialValue={{ projectId: PROJECT_MISSING, partyId: PARTY_MISSING, dealId: DEAL_MISSING }}
      />,
    );

    await waitUntil(() => {
      const text = container.textContent;
      return (
        text.includes('Alpha ERP') &&
        text.includes('Alpha Hidden Project') &&
        text.includes('Alpha Hidden Party') &&
        text.includes('Alpha Hidden Deal')
      );
    }, 'org-alpha options and prefills loaded');

    // Every cached query key includes active org slug and cache epoch 0.
    const alphaKeys = qc.getQueryCache().getAll().map((q) => q.queryKey);
    expect(alphaKeys.length).toBeGreaterThanOrEqual(6);
    for (const key of alphaKeys) {
      expect(key.slice(-2)).toEqual(['org-alpha', 0]);
    }

    // Switch org WITHOUT clearing QueryClient cache: staleTime (5 min) must NOT serve org-alpha data to org-beta.
    setCurrentOrg('org-beta');
    await rerender(
      <PickerHarness
        initialValue={{ projectId: PROJECT_MISSING, partyId: PARTY_MISSING, dealId: DEAL_MISSING }}
      />,
    );

    await waitUntil(() => {
      const text = container.textContent;
      return (
        text.includes('Beta Mobile') &&
        text.includes('Beta Hidden Project') &&
        text.includes('Beta Hidden Party') &&
        text.includes('Beta Hidden Deal')
      );
    }, 'org-beta options and prefills loaded');

    expect(container.textContent).not.toContain('Alpha ERP');
    expect(container.textContent).not.toContain('Alpha Hidden Project');
    expect(container.textContent).not.toContain('Alpha Customer');

    // Bumping cache epoch under the same org forces fresh epoch-scoped query keys.
    const projectsCallsBeforeBump = state.calls.projectsList.length;
    bumpCacheEpoch(qc);
    await rerender(
      <PickerHarness
        initialValue={{ projectId: PROJECT_MISSING, partyId: PARTY_MISSING, dealId: DEAL_MISSING }}
      />,
    );

    await waitUntil(() => state.calls.projectsList.length > projectsCallsBeforeBump, 'epoch bump refetched projects');
    const epochOneKeys = qc
      .getQueryCache()
      .getAll()
      .map((q) => q.queryKey)
      .filter((key) => key[key.length - 1] === 1 && key[key.length - 2] === 'org-beta');
    expect(epochOneKeys.length).toBeGreaterThanOrEqual(3);
    expect(state.aiCalls).toBe(0);
  });

  it('normalizes uppercase prefill UUIDs for deals party filter, prefill .get queries, and NativeSelect matching', async () => {
    const { container } = await mountNode(
      <PickerHarness
        initialValue={{
          projectId: PROJECT_A1.toUpperCase(),
          partyId: PARTY_A1.toUpperCase(),
          dealId: DEAL_MISSING.toUpperCase(),
        }}
      />,
    );

    await waitUntil(() => container.textContent.includes('Alpha Hidden Deal'), 'uppercase prefill resolved');

    // deals.list received canonical lowercase partyId filter; deals.get received lowercase dealId.
    expect(state.calls.dealsList[0]?.input).toMatchObject({ partyId: PARTY_A1 });
    expect(state.calls.dealsGet[0]?.input).toEqual({ dealId: DEAL_MISSING });
    // Existing project and party matched loaded lowercase rows without extra .get calls.
    expect(state.calls.projectsGet).toHaveLength(0);
    expect(state.calls.contactsGet).toHaveLength(0);

    expect(container.querySelector('[data-testid="record-context-project"]')?.value).toBe(PROJECT_A1);
    expect(container.querySelector('[data-testid="record-context-party"]')?.value).toBe(PARTY_A1);
    expect(container.querySelector('[data-testid="record-context-deal"]')?.value).toBe(DEAL_MISSING);
  });

  it('sanitizes option labels and lockedHint, deduplicates mixed-case UUIDs, and ignores malformed rows safely', async () => {
    state.projectsByOrg['org-alpha'] = [
      null,
      'invalid-row',
      { id: 'not-a-uuid', name: 'Bad ID' },
      { id: 123, name: 'Numeric ID' },
      { id: PROJECT_A1.toUpperCase(), name: '\u202ETie\u0302\u0301ng\u0000\tVie\u0323\u0302t\u200B' },
      { id: PROJECT_A1, name: 'Duplicate should be ignored' },
      { id: PROJECT_B1, name: '\u202E\u200B\uFE0F\u2800\u3164' },
    ];
    state.contactsByOrg['org-alpha'] = [
      undefined,
      { id: PARTY_A1, name: 'Minh\uD800 Khang\u2066' },
      { id: PARTY_A1.toUpperCase(), name: 'Duplicate party' },
    ];
    state.dealsByOrg['org-alpha'] = [
      { id: DEAL_A1, title: 'Gói\u0007 năm', partyName: '\u200B\u202E' },
      { id: DEAL_B1, title: '\uFE0F\u1160', partyName: 'Ignored party when title empty' },
    ];

    const { container } = await mountNode(
      <PickerHarness
        initialValue={{ projectId: '', partyId: '', dealId: '' }}
        lockedHint={'\u202ELocked\u0000 hint\u200B'}
        disabled
      />,
      'en',
    );

    await waitUntil(() => container.textContent.includes('Tiếng Việt'), 'sanitized projects loaded');

    const projectOptions = container
      .querySelector('[data-testid="record-context-project"]')!
      .querySelectorAll('option')
      .map((o) => ({ value: o.value, text: o.textContent }));
    expect(projectOptions).toEqual([
      { value: '', text: en.meetings.record.context.projectNone },
      { value: PROJECT_A1, text: 'Tiếng Việt' },
      { value: PROJECT_B1, text: en.meetings.record.context.selectedFallback },
    ]);

    const partyOptions = container
      .querySelector('[data-testid="record-context-party"]')!
      .querySelectorAll('option')
      .map((o) => ({ value: o.value, text: o.textContent }));
    expect(partyOptions).toEqual([
      { value: '', text: en.meetings.record.context.partyNone },
      { value: PARTY_A1, text: 'Minh Khang' },
    ]);

    const dealOptions = container
      .querySelector('[data-testid="record-context-deal"]')!
      .querySelectorAll('option')
      .map((o) => ({ value: o.value, text: o.textContent }));
    expect(dealOptions).toEqual([
      { value: '', text: en.meetings.record.context.dealNone },
      { value: DEAL_A1, text: 'Gói năm' },
      { value: DEAL_B1, text: en.meetings.record.context.selectedFallback },
    ]);

    expect(container.textContent).toContain('Locked hint');
    expect(container.textContent).not.toContain('\u202E');
    expect(container.textContent).not.toContain('\u200B');
  });

  it('hides modules silently without retrying or rendering alerts on nested MODULE_OFF refusals', async () => {
    state.projectsListQueue.push({
      error: Object.assign(new Error('wrapped'), { cause: { code: 'MODULE_OFF', data: { module: 'projects' } } }),
    });
    state.dealsListQueue.push({
      error: Object.assign(new Error('wrapped data'), { data: { code: 'MODULE_OFF' } }),
    });

    const { container } = await mountNode(
      <PickerHarness initialValue={{ projectId: '', partyId: '', dealId: '' }} />,
    );

    await waitUntil(
      () =>
        container.querySelector('[data-testid="record-context-project"]') === null &&
        container.querySelector('[data-testid="record-context-deal"]') === null &&
        container.querySelector('[data-testid="record-context-party"]') !== null,
      'nested MODULE_OFF pickers hidden',
    );

    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(state.calls.projectsList).toHaveLength(1);
    expect(state.calls.dealsList).toHaveLength(1);
  });

  it('surfaces non-MODULE_OFF failures in role="alert" with ref-locked 44px Retry recovery and scoped a11y IDs', async () => {
    // Queue 2 failures so TanStack Query's single retry (count < 1) settles into isError.
    state.projectsListQueue.push(
      { error: new Error('Projects store unavailable') },
      { error: new Error('Projects store unavailable') },
    );

    const { container } = await mountNode(
      <PickerHarness initialValue={{ projectId: '', partyId: '', dealId: '' }} idPrefix={'bad "ctx" <1>'} />,
      'vi',
    );

    await waitUntil(() => container.querySelector('[role="alert"]') !== null, 'error alert visible');

    const alert = container.querySelector('[role="alert"]')!;
    const alertId = alert.getAttribute('id');
    expect(alertId).toBeTruthy();
    expect(alertId).toMatch(/^bad-ctx-1-error-/);
    expect(alert.textContent).toContain('Projects store unavailable');

    // Sanitized idPrefix is applied cleanly on section, heading, label, and select without unsafe chars.
    const section = container.querySelector('[data-testid="bad-ctx-1-section"]')!;
    expect(section.getAttribute('aria-labelledby')).toBe('bad-ctx-1-heading');
    expect(section.getAttribute('aria-describedby')).toBe(alertId);
    expect(container.querySelector('label[for="bad-ctx-1-project"]')).not.toBeNull();
    const projectSelect = container.querySelector('select#bad-ctx-1-project')!;
    const projectDescribedBy = (projectSelect.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean);
    expect(projectDescribedBy).toContain(alertId);
    expect(projectDescribedBy.some((id) => id.startsWith('bad-ctx-1-hint-'))).toBe(true);

    const retryBtn = container.querySelector('[data-testid="bad-ctx-1-retry"]')!;
    expect(retryBtn.textContent.trim()).toBe(viMessages.common.retry);
    expect(retryBtn.className).toContain('min-h-11');
    expect(retryBtn.className).toContain('max-md:min-h-11');

    // Hold the retry refetch on a deferred promise and fire two synchronous clicks: retryingRef blocks duplicate refetch.
    const callsBeforeRetry = state.calls.projectsList.length;
    expect(callsBeforeRetry).toBe(2);
    const failedRetryDeferred = makeDeferred<{ projects: unknown[] }>();
    state.projectsListQueue.push(
      { deferred: failedRetryDeferred },
      { error: new Error('Still unavailable') },
    );

    await act(async () => {
      clickNode(retryBtn);
      clickNode(retryBtn);
    });
    expect(state.calls.projectsList.length).toBe(callsBeforeRetry + 1);

    // Alert and busy Retry button remain mounted while retrying a never-loaded failed query.
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    const busyRetryBtn = container.querySelector('[data-testid="bad-ctx-1-retry"]')!;
    expect(busyRetryBtn).not.toBeNull();
    expect(busyRetryBtn.disabled).toBe(true);
    expect(busyRetryBtn.getAttribute('aria-busy')).toBe('true');

    // A failed retry re-enables the Retry button so the user can recover on the next click.
    await act(async () => {
      failedRetryDeferred.reject(new Error('Still unavailable'));
      await Promise.resolve();
    });
    await waitUntil(() => {
      const btn = container.querySelector('[data-testid="bad-ctx-1-retry"]');
      return btn !== null && btn.disabled === false;
    }, 'retry button re-enabled after failed retry');

    const okRetryDeferred = makeDeferred<{ projects: unknown[] }>();
    state.projectsListQueue.push({ deferred: okRetryDeferred });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="bad-ctx-1-retry"]')!);
    });
    await act(async () => {
      okRetryDeferred.resolve({ projects: [{ id: PROJECT_A1, name: 'Alpha ERP' }] });
      await Promise.resolve();
    });

    await waitUntil(
      () => container.querySelector('[role="alert"]') === null && container.textContent.includes('Alpha ERP'),
      'retry recovered projects and cleared alert',
    );
    expect(state.aiCalls).toBe(0);
  });

  it('derives inline alert from per-field error without loadError and releases lock when custom retry rejects', async () => {
    const rejectDeferred = makeDeferred<void>();
    const retrySpy = vi.fn(() => rejectDeferred.promise);
    const { container } = await mountNode(
      <MeetingContextPickers
        value={{ projectId: '', partyId: '', dealId: '' }}
        onChange={() => undefined}
        data={{
          projectsVisible: true,
          partiesVisible: false,
          dealsVisible: false,
          projects: [],
          parties: [],
          deals: [],
          projectsError: new Error('Direct field error'),
          retry: retrySpy,
        }}
        idPrefix="direct-context"
      />,
      'en',
    );

    const alert = container.querySelector('[role="alert"]')!;
    expect(alert).not.toBeNull();
    expect(alert.textContent).toContain('Direct field error');
    const alertId = alert.getAttribute('id');
    expect(alertId).toBeTruthy();
    const directDescribedBy = (container.querySelector('select#direct-context-project')?.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .filter(Boolean);
    expect(directDescribedBy).toContain(alertId);
    expect(directDescribedBy.some((id) => id.startsWith('direct-context-hint-'))).toBe(true);

    const retryBtn = container.querySelector('[data-testid="direct-context-retry"]')!;
    await act(async () => {
      clickNode(retryBtn);
      clickNode(retryBtn);
    });
    expect(retrySpy).toHaveBeenCalledTimes(1);
    expect(retryBtn.disabled).toBe(true);

    await act(async () => {
      rejectDeferred.reject(new Error('retry boom'));
      await Promise.resolve();
    });
    await waitUntil(
      () => container.querySelector('[data-testid="direct-context-retry"]')?.disabled === false,
      'custom retry lock released after rejection',
    );
  });
});
