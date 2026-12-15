// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for /meetings/record Project, Customer, and Deal pre-tagging across live recording and file upload (#8913).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const PROJECT_1 = '00000000-0000-4000-8000-000000008901';
const PROJECT_2 = '00000000-0000-4000-8000-000000008902';
const PARTY_1 = '00000000-0000-4000-8000-000000008911';
const PARTY_2 = '00000000-0000-4000-8000-000000008912';
const DEAL_1 = '00000000-0000-4000-8000-000000008921';
const DEAL_2 = '00000000-0000-4000-8000-000000008922';
const CREATED_MEETING_ID = '00000000-0000-4000-8000-000000008999';

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  modules: ['kernel', 'meetings', 'projects', 'crm'] as string[],
  phase: 'idle' as 'idle' | 'starting' | 'recording' | 'paused' | 'uploading',
  meetingId: null as string | null,
  search: {} as { title?: string; projectId?: string; partyId?: string; dealId?: string; calendarEventId?: string; agendaId?: string },
  projectsError: null as unknown,
  contactsError: null as unknown,
  dealsError: null as unknown,
  createCalls: [] as Array<Record<string, unknown>>,
  startCalls: [] as Array<Record<string, unknown>>,
  uploadCalls: [] as Array<{ meetingId: string; kind: string; file: File }>,
  navigateCalls: [] as Array<Record<string, unknown>>,
  aiCalls: 0,
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: 'acme' }),
    useSearch: () => state.search,
    useNavigate: () => (opts: Record<string, unknown>) => {
      state.navigateCalls.push(opts);
    },
    Link: ({ children, to, params: _params, ...rest }: { children?: unknown; to?: string; params?: Record<string, string> }) =>
      h('a', { href: to, ...(rest as object) }, children as never),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules, aiEnabled: false }),
}));

vi.mock('../src/lib/recording-controller.ts', () => {
  let cachedSnapshot = {
    phase: state.phase,
    error: null as string | null,
    busyId: null as string | null,
    withVideo: false,
    slug: 'acme' as string | null,
    meetingId: state.meetingId,
    stream: null as MediaStream | null,
  };
  return {
    getRecorderSnapshot: () => {
      if (cachedSnapshot.phase !== state.phase || cachedSnapshot.meetingId !== state.meetingId) {
        cachedSnapshot = {
          phase: state.phase,
          error: null,
          busyId: null,
          withVideo: false,
          slug: 'acme',
          meetingId: state.meetingId,
          stream: null,
        };
      }
      return cachedSnapshot;
    },
    subscribeRecorder: () => () => undefined,
    recorderElapsedMs: () => 15_000,
    isOwnRecording: () => false,
    clearRecorderError: vi.fn(),
    startRecording: vi.fn(async (input: Record<string, unknown>) => {
      state.startCalls.push(input);
    }),
    pauseOrResume: vi.fn(),
    stop: vi.fn(),
    uploadRecording: vi.fn(),
  };
});

vi.mock('@ludy/meeting-recorder', async (importOriginal) => {
  const original = await importOriginal<typeof import('@ludy/meeting-recorder')>();
  return {
    ...original,
    createIndexedDbChunkStore: () => ({
      put: async () => undefined,
      append: async () => undefined,
      list: async () => [],
      chunks: async () => [],
      remove: async () => undefined,
    }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { describeError } = await import('../src/lib/errors.ts');
  const { activeLocale, translator } = await import('../src/i18n/runtime.ts');
  state.queryClient = new QC({
    defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } },
  });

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
                if (route === 'meetingPlatform.recordings') return [];
                if (route === 'meetings.consentPolicy.get') return { policy: 'standard' };
                if (route === 'me.get') return { userId: 'u1' };
                if (route === 'projects.list') {
                  if (state.projectsError) throw state.projectsError;
                  return {
                    projects: [
                      { id: PROJECT_1, name: 'Triển khai ERP Q4' },
                      { id: PROJECT_2, name: 'Website bán hàng' },
                    ],
                    canWrite: true,
                    truncated: false,
                  };
                }
                if (route === 'crm.contacts.list') {
                  if (state.contactsError) throw state.contactsError;
                  return {
                    items: [
                      { id: PARTY_1, name: 'Công ty Minh Khang' },
                      { id: PARTY_2, name: 'Công ty An Phú' },
                    ],
                    next: null,
                  };
                }
                if (route === 'crm.deals.list') {
                  if (state.dealsError) throw state.dealsError;
                  const allDeals = [
                    { id: DEAL_1, title: 'Gói kế toán năm', partyId: PARTY_1, partyName: 'Công ty Minh Khang' },
                    { id: DEAL_2, title: 'Gói bán hàng SME', partyId: PARTY_2, partyName: 'Công ty An Phú' },
                  ];
                  const filterParty = opts?.input?.partyId;
                  return {
                    items: typeof filterParty === 'string' && filterParty !== '' ? allDeals.filter((d) => d.partyId === filterParty) : allDeals,
                    next: null,
                  };
                }
                if (route === 'meetings.results.notesGet') {
                  return { meetingId: CREATED_MEETING_ID, body: '', updatedAt: null };
                }
                if (route === 'meetings.series.openItems') {
                  return { inSeries: false, previous: null, items: [] };
                }
                if (route === 'meetings.brief.facts') {
                  return { empty: true, previous: null, decisions: [], items: [], customer: null, deals: [], supplier: null, receivable: null, sign: null };
                }
                if (route === 'meetings.brief.status') {
                  return { enabled: false, reason: 'off', estimate: null };
                }
                if (route === 'crm.contacts.meetingFacts') {
                  return { targetKind: 'meeting', targetId: CREATED_MEETING_ID, wordsAllowed: true, contacts: [] };
                }
                if (route === 'org.get') {
                  return { id: 'o1', name: 'Acme', slug: 'acme', role: 'owner', permissions: [], members: [] };
                }
                return {};
              },
            };
          };
        }
        if (prop === 'queryKey' || prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const route = path.join('.');
            if (route === 'meetings.create') {
              state.createCalls.push(input);
              return { meetingId: CREATED_MEETING_ID };
            }
            return {};
          };
        }
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    queryClient: state.queryClient,
    errorMessage: (error: unknown) => describeError(error, translator(), activeLocale()),
    uploadMeetingMedia: vi.fn(async (meetingId: string, kind: string, file: File) => {
      state.uploadCalls.push({ meetingId, kind, file });
    }),
    sendLiveChunk: vi.fn(),
  };
});

// Install scoped DOM before loading react-dom/client so React 19 binds change/input handlers cleanly on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingRecordPage } = await import('../src/routes/meeting-record.tsx');
const { setOrgModules } = await import('../src/lib/org-modules.ts');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function typeInput(node: FakeDomNode, nextValue: string): void {
  // React 19's isTextInputElement rejects <input> when node.type is ''; HTML DOM defaults untyped inputs to 'text'.
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  valueSetter.call(node, nextValue);
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function tickConsentCheckbox(container: FakeDomNode): void {
  const root = container.querySelector('#record-consent-agreed');
  if (!root) throw new Error('Consent checkbox not found');
  const input = root.tagName === 'INPUT' ? root : root.parentNode?.querySelectorAll('input').find((el) => el.type === 'checkbox');
  if (!input) throw new Error('Consent checkbox input not found');
  input.checked = true;
  input.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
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

describe('MeetingRecordPage context pre-tagging (#8913)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.queryClient.clear();
    state.modules = ['kernel', 'meetings', 'projects', 'crm'];
    setOrgModules(['kernel', 'meetings', 'projects', 'crm']);
    state.phase = 'idle';
    state.meetingId = null;
    state.search = {};
    state.projectsError = null;
    state.contactsError = null;
    state.dealsError = null;
    state.createCalls = [];
    state.startCalls = [];
    state.uploadCalls = [];
    state.navigateCalls = [];
    state.aiCalls = 0;
    setActiveLocale('vi');
    vi.stubGlobal('MediaRecorder', class { static isTypeSupported = () => true; });
    vi.stubGlobal('navigator', {
      userAgent: '',
      platform: '',
      maxTouchPoints: 0,
      mediaDevices: { getUserMedia: vi.fn() },
    });
    vi.stubGlobal('indexedDB', {});
  });

  afterEach(async () => {
    setActiveLocale('vi');
    await domHarness.teardownScopedDom();
    setOrgModules(null);
    vi.unstubAllGlobals();
  });

  async function mount(locale: 'vi' | 'en' = 'vi'): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const wrap = (node: ReactNode) => (
      <QueryClientProvider client={state.queryClient}>
        <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
          {node}
        </IntlProvider>
      </QueryClientProvider>
    );
    await act(async () => {
      root.render(wrap(<MeetingRecordPage />));
    });
    return container;
  }

  it('renders Project, Customer, and Deal pickers with accessible labels, 44px mobile touch targets, and URL search prefill', async () => {
    state.search = {
      title: 'Trao đổi triển khai',
      projectId: PROJECT_1.toUpperCase(),
      partyId: PARTY_1.toUpperCase(),
      dealId: DEAL_1.toUpperCase(),
    };
    const container = await mount('vi');

    await waitUntil(() => {
      const projectSelect = container.querySelector('[data-testid="record-context-project"]');
      const partySelect = container.querySelector('[data-testid="record-context-party"]');
      const dealSelect = container.querySelector('[data-testid="record-context-deal"]');
      return (
        (projectSelect?.querySelectorAll('option').length ?? 0) >= 3 &&
        (partySelect?.querySelectorAll('option').length ?? 0) >= 3 &&
        (dealSelect?.querySelectorAll('option').length ?? 0) >= 2
      );
    }, 'context picker options loaded');

    // Explicit <label for=...> wiring for WCAG 2.2 AA and 44px mobile touch target classes.
    for (const id of ['record-context-project', 'record-context-party', 'record-context-deal']) {
      const label = container.querySelector(`label[for="${id}"]`);
      const select = container.querySelector(`select#${id}`);
      expect(label).not.toBeNull();
      expect(select).not.toBeNull();
      expect(label!.className).toContain('max-md:min-h-11');
      expect(select!.className).toContain('max-md:min-h-11');
    }

    // URL prefill normalizes uppercase UUIDs to match loaded options.
    expect(container.querySelector('[data-testid="record-context-project"]')?.value).toBe(PROJECT_1);
    expect(container.querySelector('[data-testid="record-context-party"]')?.value).toBe(PARTY_1);
    expect(container.querySelector('[data-testid="record-context-deal"]')?.value).toBe(DEAL_1);
    // Works 100% with AI off.
    expect(state.aiCalls).toBe(0);
  });

  it('ignores malformed non-UUID URL prefill parameters cleanly', async () => {
    state.search = {
      projectId: 'not-a-uuid',
      partyId: 'invalid-party',
      dealId: '12345',
    };
    const container = await mount('vi');
    await waitUntil(() => (container.querySelector('[data-testid="record-context-project"]')?.querySelectorAll('option').length ?? 0) >= 3, 'projects loaded');
    expect(container.querySelector('[data-testid="record-context-project"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="record-context-party"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="record-context-deal"]')?.value).toBe('');
  });

  it('passes selected projectId, partyId, and dealId on live recording start and preserves them in file upload flow', async () => {
    const container = await mount('vi');

    await waitUntil(() => (container.querySelector('[data-testid="record-context-project"]')?.querySelectorAll('option').length ?? 0) >= 3, 'projects loaded');
    await waitUntil(() => (container.querySelector('[data-testid="record-context-party"]')?.querySelectorAll('option').length ?? 0) >= 3, 'parties loaded');
    await waitUntil(() => (container.querySelector('[data-testid="record-context-deal"]')?.querySelectorAll('option').length ?? 0) >= 3, 'deals loaded');

    await act(async () => {
      typeInput(container.querySelector('#record-title')!, 'Gặp khách hàng Minh Khang');
      setSelectValue(container.querySelector('[data-testid="record-context-project"]')!, PROJECT_2);
      setSelectValue(container.querySelector('[data-testid="record-context-party"]')!, PARTY_1);
      setSelectValue(container.querySelector('[data-testid="record-context-deal"]')!, DEAL_1);
      setSelectValue(container.querySelector('#record-consent-method')!, 'told_at_start');
      tickConsentCheckbox(container);
    });

    const startBtn = container.querySelectorAll('button').find((b) => b.textContent.trim() === viMessages.meetings.record.start);
    expect(startBtn).toBeDefined();
    expect(startBtn!.disabled).toBe(false);

    await act(async () => {
      clickNode(startBtn!);
      await Promise.resolve();
    });

    expect(state.startCalls).toHaveLength(1);
    expect(state.startCalls[0]).toMatchObject({
      title: 'Gặp khách hàng Minh Khang',
      projectId: PROJECT_2,
      partyId: PARTY_1,
      dealId: DEAL_1,
    });

    // Switch to file upload mode: selected context stays intact and submits atomically to meetings.create + uploadMeetingMedia.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="record-mode-upload"]')!);
    });
    expect(container.querySelector('[data-testid="record-context-project"]')?.value).toBe(PROJECT_2);
    expect(container.querySelector('[data-testid="record-context-party"]')?.value).toBe(PARTY_1);
    expect(container.querySelector('[data-testid="record-context-deal"]')?.value).toBe(DEAL_1);

    const fileInput = container.querySelector('[data-testid="record-upload-audio"]')!;
    const audioFile = new File(['audio-bytes'], 'visit.m4a', { type: 'audio/mp4' });
    (fileInput as unknown as { files: File[] }).files = [audioFile];
    await act(async () => {
      fileInput.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });

    const uploadBtn = container.querySelector('[data-testid="record-upload-submit"]')!;
    expect(uploadBtn.disabled).toBe(false);
    await act(async () => {
      clickNode(uploadBtn);
      await Promise.resolve();
    });

    await waitUntil(() => state.uploadCalls.length === 1, 'audio file uploaded');
    expect(state.createCalls).toHaveLength(1);
    expect(state.createCalls[0]).toMatchObject({
      title: 'Gặp khách hàng Minh Khang',
      projectId: PROJECT_2,
      partyId: PARTY_1,
      dealId: DEAL_1,
    });
    expect(state.uploadCalls[0]).toMatchObject({ meetingId: CREATED_MEETING_ID, kind: 'audio', file: audioFile });
    expect(state.navigateCalls).toContainEqual({ to: '/$slug/meetings/$id', params: { slug: 'acme', id: CREATED_MEETING_ID } });
    expect(state.aiCalls).toBe(0);
  });

  it('locks context pickers while a recording is actively running', async () => {
    state.phase = 'recording';
    state.meetingId = CREATED_MEETING_ID;
    state.search = { projectId: PROJECT_1, partyId: PARTY_1, dealId: DEAL_1 };
    const container = await mount('en');

    await waitUntil(() => container.querySelector('[data-testid="record-context-section"]') !== null, 'locked context section visible');
    expect(container.querySelector('[data-testid="record-context-project"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="record-context-party"]')?.disabled).toBe(true);
    expect(container.querySelector('[data-testid="record-context-deal"]')?.disabled).toBe(true);
    expect(container.textContent).toContain(en.meetings.record.context.lockedHint);
    expect(container.querySelector('[data-testid="record-prep-context"]')).not.toBeNull();
  });

  it('hides disabled CRM or Projects pickers cleanly (via org modules and MODULE_OFF) and omits hidden module IDs on submit', async () => {
    // Only Projects enabled -> CRM Customer and Deal pickers hidden.
    state.modules = ['kernel', 'meetings', 'projects'];
    setOrgModules(['kernel', 'meetings', 'projects']);
    state.search = { title: 'Họp nội bộ', projectId: PROJECT_1, partyId: PARTY_1, dealId: DEAL_1 };
    const container = await mount('vi');

    await waitUntil(() => (container.querySelector('[data-testid="record-context-project"]')?.querySelectorAll('option').length ?? 0) >= 3, 'projects loaded');
    expect(container.querySelector('[data-testid="record-context-project"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="record-context-party"]')).toBeNull();
    expect(container.querySelector('[data-testid="record-context-deal"]')).toBeNull();

    // Uploading omits hidden CRM prefill IDs while keeping enabled projectId.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="record-mode-upload"]')!);
      setSelectValue(container.querySelector('#record-consent-method')!, 'in_invite');
      tickConsentCheckbox(container);
    });
    const fileInput = container.querySelector('[data-testid="record-upload-audio"]')!;
    (fileInput as unknown as { files: File[] }).files = [new File(['bytes'], 'note.mp3', { type: 'audio/mpeg' })];
    await act(async () => {
      fileInput.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="record-upload-submit"]')!);
      await Promise.resolve();
    });
    await waitUntil(() => state.createCalls.length === 1, 'upload created');
    expect(state.createCalls[0]).toMatchObject({ projectId: PROJECT_1 });
    expect(state.createCalls[0]).not.toHaveProperty('partyId');
    expect(state.createCalls[0]).not.toHaveProperty('dealId');

    // MODULE_OFF refusal on Projects hides Project picker cleanly even if config still listed it.
    await domHarness.teardownScopedDom();
    state.queryClient.clear();
    state.modules = ['kernel', 'meetings', 'projects', 'crm'];
    setOrgModules(['kernel', 'meetings', 'projects', 'crm']);
    state.projectsError = Object.assign(new Error('module off'), { code: 'MODULE_OFF', data: { module: 'projects' } });
    const container2 = await mount('vi');
    await waitUntil(() => container2.querySelector('[data-testid="record-context-project"]') === null, 'projects picker hidden on MODULE_OFF');
    expect(container2.querySelector('[data-testid="record-context-party"]')).not.toBeNull();
    expect(container2.querySelector('[data-testid="record-context-deal"]')).not.toBeNull();
  });

  it('keeps bilingual vi/en copy concise (<= 75 chars) with zero em dashes', () => {
    const checkCopy = (obj: Record<string, unknown>, prefix: string) => {
      for (const [k, v] of Object.entries(obj)) {
        if (typeof v === 'string') {
          expect(v.length, `${prefix}.${k} exceeds 75 chars: ${v}`).toBeLessThanOrEqual(75);
          expect(v, `${prefix}.${k} contains em dash`).not.toContain('—');
        } else if (v && typeof v === 'object') {
          checkCopy(v as Record<string, unknown>, `${prefix}.${k}`);
        }
      }
    };
    const keys = ['modeLabel', 'modeLive', 'modeUpload', 'uploadAudioFile', 'uploadAudioHint', 'uploadFileRequired', 'uploadSubmit', 'uploadSubmitting', 'uploadHint', 'context'] as const;
    for (const k of keys) {
      checkCopy({ [k]: viMessages.meetings.record[k] }, 'vi.meetings.record');
      checkCopy({ [k]: en.meetings.record[k] }, 'en.meetings.record');
    }
  });
});
