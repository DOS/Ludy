// SPDX-License-Identifier: AGPL-3.0-only
// Component & integration tests for Web Meeting Playbooks & Custom Note Templates Studio (#12575):
// MeetingRecordPage playbook picker syncing summaryTemplate + live tickable checklist (0 RPCs),
// MeetingPlaybookStudio viewer/recorder gates, setTemplate RPC, AI-off outline copy,
// suggested Ludy app deep-links, ADR-0047-safe Vy drawer handoff, and Custom Studio modal CRUD.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { OPEN_VY_DRAWER_EVENT, type OpenVyDrawerDetail } from '../src/lib/home-vy.ts';
import {
  CUSTOM_PLAYBOOKS_MAX,
  PLAYBOOK_STORAGE_PREFIX,
  clearLiveRecordingPlaybookState,
  saveCustomMeetingPlaybook,
} from '../src/lib/meeting-playbooks.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const USER_A = '11111111-1111-4111-8111-111111111111';
const MEETING_ID = '00000000-0000-4000-8000-000000012575';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  phase: 'idle' as 'idle' | 'recording' | 'paused' | 'starting' | 'uploading',
  meetingId: null as string | null,
  rpcCalls: [] as Array<{ route: string; input: Record<string, unknown> }>,
  toastCalls: [] as Array<{ message: string; variant: string }>,
  signedOutListeners: new Set<() => void>(),
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    useParams: () => ({ slug: 'acme', id: MEETING_ID }),
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
    Link: ({
      children,
      to,
      params,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      [k: string]: unknown;
    }) =>
      h('a', { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest }, children),
  };
});

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
      [k: string]: unknown;
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': Boolean(checked),
        disabled: Boolean(disabled),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const DialogCtx = createContext<{ open: boolean; onOpenChange?: ((next: boolean) => void) | undefined }>({
    open: false,
  });
  return {
    Dialog: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean | undefined;
      onOpenChange?: ((next: boolean) => void) | undefined;
      children?: ReactNode;
    }) => h(DialogCtx.Provider, { value: { open: Boolean(open), onOpenChange } }, children),
    DialogContent: ({
      children,
      closeLabel,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel?: string;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(DialogCtx);
      if (!ctx.open) return null;
      return h(
        'div',
        { role: 'dialog', ...rest },
        children,
        h(
          'button',
          {
            type: 'button',
            'aria-label': closeLabel ?? 'Close',
            onClick: () => ctx.onOpenChange?.(false),
            'data-testid': 'playbook-studio-close',
          },
          'x',
        ),
      );
    },
    DialogHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', rest, children),
    DialogFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', rest, children),
    DialogTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('h2', rest, children),
    DialogDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('p', rest, children),
  };
});

vi.mock('../src/lib/ceremony-boot.ts', () => ({
  subscribeCeremonySignedOut: (cb: () => void) => {
    state.signedOutListeners.add(cb);
    return () => {
      state.signedOutListeners.delete(cb);
    };
  },
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['kernel', 'meetings', 'crm', 'projects', 'sign', 'hr', 'finance'], aiEnabled: false }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, variant = 'default') => {
    state.toastCalls.push({ message, variant });
  },
}));

vi.mock('../src/lib/recording-controller.ts', () => {
  let cached = {
    phase: state.phase,
    error: null as string | null,
    busyId: null as string | null,
    withVideo: false,
    liveNotes: false,
    slug: 'acme' as string | null,
    meetingId: state.meetingId,
    stream: null as MediaStream | null,
  };
  return {
    getRecorderSnapshot: () => {
      if (cached.phase !== state.phase || cached.meetingId !== state.meetingId) {
        cached = {
          phase: state.phase,
          error: null,
          busyId: null,
          withVideo: false,
          liveNotes: false,
          slug: 'acme',
          meetingId: state.meetingId,
          stream: null,
        };
      }
      return cached;
    },
    subscribeRecorder: () => () => undefined,
    recorderElapsedMs: () => 45_000,
    isOwnRecording: () => false,
    clearRecorderError: vi.fn(),
    startRecording: vi.fn(),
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
  state.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Infinity }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined && Object.keys(opts.input).length > 0 ? [...path, opts.input] : path,
              queryFn: async () => {
                state.rpcCalls.push({ route, input: opts?.input ?? {} });
                if (route === 'me.get') return { userId: USER_A };
                if (route === 'org.get') {
                  return { id: 'o1', name: 'Acme', slug: 'acme', role: 'owner', permissions: [], members: [] };
                }
                if (route === 'meetings.consentPolicy.get') return { policy: 'standard' };
                if (route === 'meetings.agenda.list') return { enabled: false, events: [] };
                if (route === 'meetingPlatform.recordings') return [];
                if (route === 'meetings.results.notesGet') {
                  return { meetingId: MEETING_ID, body: '', updatedAt: null };
                }
                if (route === 'meetings.series.openItems') {
                  return { inSeries: false, previous: null, items: [] };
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
          return async (input?: Record<string, unknown>) => {
            const route = path.join('.');
            state.rpcCalls.push({ route, input: input ?? {} });
            return { ok: true };
          };
        }
        return makeApi([...path, prop]);
      },
    });

  const apiProxy = makeApi([]);
  return {
    orpc: apiProxy,
    client: apiProxy,
    queryClient: state.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    uploadMeetingMedia: vi.fn(),
    assembleLivePieces: vi.fn(),
    sendLiveChunk: vi.fn(),
    claimImportedMedia: vi.fn(),
    claimImportedTranscript: vi.fn(),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingPlaybookStudio } = await import('../src/components/meeting-playbook-studio.tsx');
const { MeetingRecordPage } = await import('../src/routes/meeting-record.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
function setSelectValue(node: FakeDomNode, nextValue: string): void {
  for (const opt of node.querySelectorAll('option')) {
    opt.selected = opt.value === nextValue;
  }
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}
function typeValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}
function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function installMemoryLocalStorage(): { map: Map<string, string>; restore: () => void } {
  const map = new Map<string, string>();
  const saved = (globalThis as { localStorage?: unknown }).localStorage;
  const fakeStorage = {
    get length() {
      return map.size;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      map.set(key, String(value));
    },
    removeItem(key: string) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
  };
  (globalThis as unknown as { localStorage: typeof fakeStorage }).localStorage = fakeStorage;
  return {
    map,
    restore: () => {
      if (saved !== undefined) (globalThis as { localStorage?: unknown }).localStorage = saved;
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    },
  };
}

describe('MeetingPlaybookStudio viewer/recorder gates, a11y, and ADR-0047 compliance (#12575)', () => {
  let storageCleanup: (() => void) | null = null;
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.client.clear();
    state.rpcCalls.length = 0;
    state.toastCalls.length = 0;
    state.signedOutListeners.clear();
    state.phase = 'idle';
    state.meetingId = null;
    clearLiveRecordingPlaybookState();
    storageCleanup = installMemoryLocalStorage().restore;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    storageCleanup?.();
    storageCleanup = null;
  });

  it('strictly hides the studio card for viewer role and missing role (fail closed)', () => {
    const viewerHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <MeetingPlaybookStudio
            slug="acme"
            userId={USER_A}
            meetingId={MEETING_ID}
            meetingTitle="Họp chốt báo giá"
            summaryTemplate="customer"
            isRecorder={false}
            orgRole="viewer"
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(viewerHtml).toBe('');

    const unknownRoleHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <MeetingPlaybookStudio
            slug="acme"
            userId={USER_A}
            meetingId={MEETING_ID}
            meetingTitle="Họp chốt báo giá"
            summaryTemplate="customer"
            isRecorder={false}
            orgRole={undefined}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(unknownRoleHtml).toBe('');
  });

  it('renders cues, headings, Ludy deep-links, hides setTemplate for non-recorders, and dispatches ADR-0047-safe Vy prompt', async () => {
    const body = domHarness.installScopedDom();
    const dispatched: OpenVyDrawerDetail[] = [];
    vi.stubGlobal('dispatchEvent', (evt: Event) => {
      if (evt.type === OPEN_VY_DRAWER_EVENT) {
        dispatched.push((evt as CustomEvent<OpenVyDrawerDetail>).detail);
      }
      return true;
    });

    const copiedTexts: string[] = [];
    vi.stubGlobal('navigator', {
      clipboard: {
        writeText: async (text: string) => {
          copiedTexts.push(text);
        },
      },
    });

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <MeetingPlaybookStudio
                slug="acme"
                userId={USER_A}
                meetingId={MEETING_ID}
                meetingTitle="Trao đổi khách hàng Minh Anh"
                summaryTemplate="customer"
                isRecorder={false}
                orgRole="member"
                publishedSummary="Khách quan tâm gói SME 12 tháng."
                draftSummary="SECRET_DRAFT_DO_NOT_LEAK"
                installedModules={['kernel', 'crm', 'projects', 'sign', 'hr', 'finance']}
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });

      // Non-recorder must NOT see the setTemplate apply button.
      expect(container.querySelector('[data-testid="detail-playbook-apply-template"]')).toBeNull();
      expect(container.querySelector('[data-testid="detail-playbook-links"]')?.textContent).toContain('Cơ hội bán hàng');
      expect(container.querySelector('[data-testid="detail-playbook-links"]')?.textContent).toContain('Khách hàng');

      // Tick cue #0 -> progress updates 1/4 with zero RPCs.
      const cue0 = container.querySelector('[data-testid="detail-playbook-cue-0"]')!;
      await act(async () => {
        clickNode(cue0);
      });
      expect(container.querySelector('[data-testid="detail-playbook-progress"]')?.textContent).toBe('1/4');
      expect(state.rpcCalls).toHaveLength(0);

      // Copy outline works 100% with AI off and includes ticked [x] cue.
      const copyBtn = container.querySelector('[data-testid="detail-playbook-copy-outline"]')!;
      await act(async () => {
        clickNode(copyBtn);
        await Promise.resolve();
      });
      expect(copiedTexts).toHaveLength(1);
      expect(copiedTexts[0]).toContain('- [x] Ngân sách dự kiến và biên độ chi trả');
      expect(copiedTexts[0]).toContain('- [ ] Người quyết định và quy trình duyệt mua');

      // Ask Vy dispatches global Vy drawer with playbook structure only (no recorder-authored title, draft, or raw summary injection).
      const askVyBtn = container.querySelector('[data-testid="detail-playbook-ask-vy"]')!;
      await act(async () => {
        clickNode(askVyBtn);
      });
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]?.prompt).toContain('Khám nhu cầu bán hàng (BANT)');
      expect(dispatched[0]?.prompt).toContain('biên bản đã công bố');
      expect(dispatched[0]?.prompt).not.toContain('Trao đổi khách hàng Minh Anh');
      expect(dispatched[0]?.prompt).not.toContain('Khách quan tâm gói SME 12 tháng.');
      expect(dispatched[0]?.prompt).not.toContain('SECRET_DRAFT_DO_NOT_LEAK');
      expect(container.textContent).not.toContain('\u2014');
      expect(container.textContent).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/u);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('allows recorders to apply base summaryTemplate via meetings.setTemplate and manages Custom Playbooks Studio CRUD + sign-out eviction', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingPlaybookStudio
              slug="acme"
              userId={USER_A}
              meetingId={MEETING_ID}
              meetingTitle="Họp giao ban đầu tuần"
              summaryTemplate="general"
              isRecorder={true}
              orgRole="owner"
              installedModules={['kernel', 'projects', 'crm']}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // For a 'general' meeting, no playbook is auto-selected and no mismatched Apply button is shown.
    const select = container.querySelector('[data-testid="detail-playbook-select"]')!;
    expect(select.value).toBe('');
    expect(container.querySelector('[data-testid="detail-playbook-empty-hint"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="detail-playbook-apply-template"]')).toBeNull();

    // Switch playbook to weekly_briefing -> baseTemplate 'briefing' -> recorder clicks Apply template.
    await act(async () => {
      setSelectValue(select, 'weekly_briefing');
    });

    const applyBtn = container.querySelector('[data-testid="detail-playbook-apply-template"]')!;
    expect(applyBtn).not.toBeNull();
    await act(async () => {
      clickNode(applyBtn);
      await Promise.resolve();
    });
    expect(state.rpcCalls).toEqual([
      { route: 'meetings.setTemplate', input: { meetingId: MEETING_ID, summaryTemplate: 'briefing' } },
    ]);

    // User can explicitly return to "No playbook" ('').
    await act(async () => {
      setSelectValue(select, '');
    });
    expect(select.value).toBe('');
    expect(container.querySelector('[data-testid="detail-playbook-empty-hint"]')).not.toBeNull();

    // Open Custom Playbooks Studio modal and create a custom playbook.
    const studioTrigger = container.querySelector('[data-testid="detail-playbook-studio-trigger"]')!;
    await act(async () => {
      clickNode(studioTrigger);
    });
    expect(container.querySelector('[data-testid="playbook-studio-dialog"]')).not.toBeNull();

    await act(async () => {
      typeValue(container.querySelector('[data-testid="playbook-form-title"]')!, 'Họp gia hạn hợp đồng');
      typeValue(container.querySelector('[data-testid="playbook-form-description"]')!, 'Rà soát gia hạn năm mới');
      setSelectValue(container.querySelector('[data-testid="playbook-form-template"]')!, 'customer');
      typeValue(container.querySelector('[data-testid="playbook-form-cues"]')!, 'Mức sử dụng hiện tại\nƯu đãi gia hạn');
      typeValue(container.querySelector('[data-testid="playbook-form-headings"]')!, 'Đánh giá hiện trạng\nChốt gia hạn');
    });

    const form = container.querySelector('[data-testid="playbook-studio-form"]')!;
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });

    expect(container.querySelector('[data-testid="playbook-studio-counter"]')?.textContent).toContain('1/12');
    expect(container.querySelector('[data-testid="playbook-studio-list"]')?.textContent).toContain(
      'Họp gia hạn hợp đồng',
    );
    expect(globalThis.localStorage.getItem(`${PLAYBOOK_STORAGE_PREFIX}acme:${USER_A}`)).toContain(
      'Họp gia hạn hợp đồng',
    );

    // Live sign-out evicts storage and resets React studio state immediately.
    expect(state.signedOutListeners.size).toBeGreaterThan(0);
    await act(async () => {
      for (const cb of state.signedOutListeners) cb();
    });
    expect(globalThis.localStorage.getItem(`${PLAYBOOK_STORAGE_PREFIX}acme:${USER_A}`)).toBeNull();
    expect(container.querySelector('[data-testid="playbook-studio-dialog"]')).toBeNull();
    expect(container.querySelector('[data-testid="detail-playbook-studio-trigger"]')?.textContent).toContain(
      `0/${CUSTOM_PLAYBOOKS_MAX}`,
    );
  });
});

describe('MeetingRecordPage Playbook Picker & Live Checklist integration (#12575)', () => {
  let storageCleanup: (() => void) | null = null;
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.client.clear();
    state.rpcCalls.length = 0;
    state.toastCalls.length = 0;
    state.signedOutListeners.clear();
    state.phase = 'idle';
    state.meetingId = null;
    clearLiveRecordingPlaybookState();
    storageCleanup = installMemoryLocalStorage().restore;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    storageCleanup?.();
    storageCleanup = null;
  });

  it('syncs record-template when choosing a built-in or custom playbook before recording', async () => {
    const savedCustom = saveCustomMeetingPlaybook({
      orgSlug: 'acme',
      userId: USER_A,
      title: 'Khảo sát nhà cung cấp mới',
      baseTemplate: 'supplier',
      cues: ['Báo giá gốc'],
      headings: ['Tổng quan NCC'],
    });
    expect(savedCustom.ok).toBe(true);
    const customId = savedCustom.ok ? savedCustom.playbook.id : '';

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingRecordPage />
          </IntlProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });

    const templateSelect = container.querySelector('#record-template')!;
    const playbookSelect = container.querySelector('[data-testid="record-playbook-select"]')!;
    expect(templateSelect.value).toBe('general');

    await act(async () => {
      setSelectValue(playbookSelect, 'bant_discovery');
    });
    expect(templateSelect.value).toBe('customer');

    await act(async () => {
      setSelectValue(playbookSelect, 'weekly_briefing');
    });
    expect(templateSelect.value).toBe('briefing');

    await act(async () => {
      setSelectValue(playbookSelect, 'hiring_interview');
    });
    expect(templateSelect.value).toBe('one_on_one');

    await act(async () => {
      setSelectValue(playbookSelect, customId);
    });
    expect(templateSelect.value).toBe('supplier');
  });

  it('renders live tickable checklist during active recording with zero extra RPCs on tick and AI-off outline copy', async () => {
    state.phase = 'recording';
    state.meetingId = MEETING_ID;

    const copied: string[] = [];
    const body = domHarness.installScopedDom();
    vi.stubGlobal('navigator', {
      clipboard: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
    });

    try {
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <MeetingRecordPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
        await Promise.resolve();
      });

      // Clear initial query RPCs so we prove ticking & copying fire 0 extra RPCs.
      state.rpcCalls.length = 0;

      const liveSelect = container.querySelector('[data-testid="record-live-playbook-select"]')!;
      await act(async () => {
        setSelectValue(liveSelect, 'project_handover');
      });

      expect(container.querySelector('[data-testid="playbook-checklist-progress"]')?.textContent).toBe('0/4');

      await act(async () => {
        clickNode(container.querySelector('[data-testid="record-playbook-cue-0"]')!);
        clickNode(container.querySelector('[data-testid="record-playbook-cue-3"]')!);
      });

      expect(container.querySelector('[data-testid="playbook-checklist-progress"]')?.textContent).toBe('2/4');

      await act(async () => {
        clickNode(container.querySelector('[data-testid="record-playbook-copy-outline"]')!);
        await Promise.resolve();
      });

      expect(copied).toHaveLength(1);
      expect(copied[0]).toContain('Bàn giao dự án & nghiệm thu');
      expect(copied[0]).toContain('- [x] Hạng mục hoàn thành và tài liệu bàn giao');
      expect(copied[0]).toContain('- [ ] Biên bản nghiệm thu và người ký xác nhận');
      expect(copied[0]).toContain('- [x] Đợt thanh toán cuối và lịch xuất hoá đơn');
      expect(state.rpcCalls).toEqual([]);

      // Unmounting and remounting MeetingRecordPage during the same recording preserves playbook + ticked cues.
      await act(async () => {
        root.unmount();
      });
      const remountContainer = new FakeDomNode(1, 'div');
      body.appendChild(remountContainer);
      const remountRoot = createRoot(remountContainer as unknown as Element);
      domHarness.setMountedRoot(remountRoot);

      await act(async () => {
        remountRoot.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <MeetingRecordPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
        await Promise.resolve();
      });

      expect(
        remountContainer.querySelector('[data-testid="record-live-playbook-select"]')?.value,
      ).toBe('project_handover');
      expect(
        remountContainer.querySelector('[data-testid="playbook-checklist-progress"]')?.textContent,
      ).toBe('2/4');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
