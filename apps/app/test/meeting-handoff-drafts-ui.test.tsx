// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM integration tests for <MeetingHandoffDrafts /> (Initiative 4M-1, #13103):
// zero extra RPCs on mount, RBAC/module fail-closed gating, live evidence checkbox assembly (AI-off),
// redacted transcript exclusion, Quote save & navigation, Quote copy-without-write & no-deal links,
// eSign deterministic template suggestion & lazy ContractDrafterDialog with lazy CRM party autofill,
// Project Task lazy projects.list when unlinked, atomic projects.createTask with stable idempotencyKey retry,
// archived-project fallback, attendees-only audience acknowledgement, strict (slug, orgId, meetingId, cacheEpoch) scope fencing, and a11y/44px targets.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createContext, useContext, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ActionItemView,
  Highlight,
  MeetingLink,
  MeetingResults,
  Transcript,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID_A = '00000000-0000-4000-8000-000000000101';
const MEETING_ID_B = '00000000-0000-4000-8000-000000000102';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const PARTY_ID = '22222222-2222-4222-8222-222222222222';
const DEAL_ID = '33333333-3333-4333-8333-333333333333';
const QUOTE_ID = '44444444-4444-4444-8444-444444444444';
const PROJECT_ID = '55555555-5555-4555-8555-555555555555';
const PROJECT_ID_2 = '55555555-5555-4555-8555-555555555556';
const TASK_ID = '66666666-6666-4666-8666-666666666666';
const ENVELOPE_ID = '77777777-7777-4777-8777-777777777777';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  modules: ['kernel', 'meetings', 'crm', 'sign', 'projects'] as string[],
  queriesCalled: [] as Array<{ route: string; input: Record<string, unknown> }>,
  mutationsCalled: [] as Array<{ route: string; input: Record<string, unknown> }>,
  invalidatedKeys: [] as unknown[],
  navigateCalls: [] as Array<Record<string, unknown>>,
  toasts: [] as Array<{ message: string; tone?: string | undefined }>,
  copiedTexts: [] as string[],
  copyResult: true,
  drafterProps: null as null | Record<string, unknown>,
  handlers: {
    'crm.quotes.save': null as null | ((input: Record<string, unknown>) => Promise<unknown>),
    'projects.createTask': null as null | ((input: Record<string, unknown>) => Promise<unknown>),
    'projects.list': null as null | ((input: Record<string, unknown>) => Promise<unknown>),
    'projects.get': null as null | ((input: Record<string, unknown>) => Promise<unknown>),
    'crm.parties.search': null as null | ((input: Record<string, unknown>) => Promise<unknown>),
    'crm.deals.get': null as null | ((input: Record<string, unknown>) => Promise<unknown>),
  },
}));

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => state.modules,
  subscribeOrgModules: () => () => undefined,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => {
    state.toasts.push({ message, tone });
  },
}));

vi.mock('../src/lib/transcript-search.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/transcript-search.ts')>();
  return {
    ...actual,
    copyTranscriptQuote: async (text: string) => {
      state.copiedTexts.push(text);
      return state.copyResult;
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({
    defaultOptions: { queries: { retryOnMount: false, retry: false }, mutations: { retry: false } },
  });
  const origInvalidate = qc.invalidateQueries.bind(qc);
  qc.invalidateQueries = ((filters?: { queryKey?: unknown }) => {
    if (filters?.queryKey !== undefined) state.invalidatedKeys.push(filters.queryKey);
    return origInvalidate(filters as Parameters<QueryClient['invalidateQueries']>[0]);
  }) as QueryClient['invalidateQueries'];
  state.client = qc;

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            const input = opts?.input ?? {};
            return {
              queryKey:
                opts?.input !== undefined && Object.keys(opts.input).length > 0 ? [...path, opts.input] : path,
              queryFn: async () => {
                state.queriesCalled.push({ route, input });
                if (route === 'projects.get') {
                  if (state.handlers['projects.get']) return state.handlers['projects.get'](input);
                  return {
                    id: input.id,
                    name: 'Triển khai ERP',
                    status: 'active',
                  };
                }
                if (route === 'projects.list') {
                  if (state.handlers['projects.list']) return state.handlers['projects.list'](input);
                  return {
                    projects: [
                      { id: PROJECT_ID_2, name: 'Triển khai ERP Q2', status: 'active' },
                    ],
                    canWrite: true,
                    truncated: false,
                  };
                }
                if (route === 'crm.parties.search') {
                  if (state.handlers['crm.parties.search']) return state.handlers['crm.parties.search'](input);
                  return [
                    { id: PARTY_ID, name: 'Công ty TNHH Minh Châu', kind: 'organization', taxCode: '0312345678' },
                  ];
                }
                if (route === 'crm.deals.get') {
                  if (state.handlers['crm.deals.get']) return state.handlers['crm.deals.get'](input);
                  return {
                    id: DEAL_ID,
                    partyId: PARTY_ID,
                    partyName: 'Công ty TNHH Minh Châu',
                    title: 'Gói ERP 2026',
                  };
                }
                if (route === 'meetings.links.list') return [];
                if (route === 'meetings.highlight.list') return { meetingId: input.meetingId, highlights: [] };
                if (route === 'meetings.transcript.get') {
                  return { meetingId: input.meetingId, isRecorder: true, stage: 'published', segments: [] };
                }
                return null;
              },
            };
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          return async (input?: Record<string, unknown>) => {
            const route = path.join('.');
            const payload = input ?? {};
            state.mutationsCalled.push({ route, input: payload });
            const handler = state.handlers[route as keyof typeof state.handlers];
            if (handler) return handler(payload);
            if (route === 'crm.quotes.save') return { id: QUOTE_ID, dealId: payload.dealId };
            if (route === 'projects.createTask') {
              return { projectId: payload.projectId, taskId: TASK_ID };
            }
            return {};
          };
        }
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    queryClient: qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    useNavigate: () => (opts: Record<string, unknown>) => {
      state.navigateCalls.push(opts);
      return Promise.resolve();
    },
    Link: ({
      children,
      to,
      params,
      search,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, string>;
    } & Record<string, unknown>) => {
      let path = to;
      for (const [k, v] of Object.entries(params ?? {})) {
        path = path.replace(`$${k}`, v);
      }
      const qs = search && Object.keys(search).length > 0 ? `?${new URLSearchParams(search).toString()}` : '';
      return createElement('a', { href: `${path}${qs}`, ...rest }, children);
    },
  };
});

vi.mock('@ludy/ui/components/dialog', () => {
  const Ctx = createContext<{ open: boolean; onOpenChange?: ((next: boolean) => void) | undefined }>({ open: false });
  return {
    Dialog: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean | undefined;
      onOpenChange?: ((next: boolean) => void) | undefined;
      children?: ReactNode;
    }) => <Ctx.Provider value={{ open: Boolean(open), onOpenChange }}>{children}</Ctx.Provider>,
    DialogContent: ({
      children,
      closeLabel,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel?: string | undefined;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(Ctx);
      if (!ctx.open) return null;
      return (
        <div role="dialog" aria-label={closeLabel} {...rest}>
          <button
            type="button"
            data-testid="mock-dialog-close"
            aria-label={closeLabel}
            onClick={() => ctx.onOpenChange?.(false)}
          >
            Close
          </button>
          {children}
        </div>
      );
    },
    DialogHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <div {...rest}>{children}</div>,
    DialogFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <div {...rest}>{children}</div>,
    DialogTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <h2 {...rest}>{children}</h2>,
    DialogDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <p {...rest}>{children}</p>,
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

vi.mock('../src/components/sign/contract-drafter-dialog.tsx', async () => {
  const { createElement } = await import('react');
  return {
    ContractDrafterDialog: (props: Record<string, unknown>) => {
      state.drafterProps = props;
      if (!props.open) return null;
      return createElement(
        'div',
        { 'data-testid': 'mock-contract-drafter-dialog' },
        createElement(
          'button',
          {
            type: 'button',
            'data-testid': 'mock-drafter-create',
            onClick: () => (props.onEnvelopeCreated as ((id: string) => void) | undefined)?.(ENVELOPE_ID),
          },
          'Create draft envelope',
        ),
      );
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingHandoffDrafts } = await import('../src/components/meeting-handoff-drafts.tsx');
const { orpc } = await import('../src/lib/api.ts');

function findByTestId(root: FakeDomNode, id: string): FakeDomNode | null {
  if (root.getAttribute?.('data-testid') === id) return root;
  for (const child of root.childNodes) {
    const found = findByTestId(child, id);
    if (found) return found;
  }
  return null;
}

function collectByTestIdPrefix(root: FakeDomNode, prefix: string, out: FakeDomNode[] = []): FakeDomNode[] {
  const val = root.getAttribute?.('data-testid');
  if (typeof val === 'string' && val.startsWith(prefix)) out.push(root);
  for (const child of root.childNodes) {
    collectByTestIdPrefix(child, prefix, out);
  }
  return out;
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

function makeLink(kind: MeetingLink['kind'], targetId: string, label: string | null): MeetingLink {
  return {
    id: `link-${kind}-${targetId}`,
    meetingId: MEETING_ID_A,
    kind,
    targetId,
    label,
    createdBy: USER_ID,
    createdAt: '2026-12-25T02:00:00.000Z',
  };
}

function makeResults(over: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_ID_A,
    isRecorder: true,
    published: {
      id: 'pub-1',
      feature: 'manual',
      stage: 'published',
      summary: 'Chốt phạm vi và ký thỏa thuận bảo mật NDA.',
      decisions: ['Chốt gói triển khai ERP Q1', 'Ký thỏa thuận bảo mật NDA hai chiều'],
      tainted: false,
    },
    draft: {
      id: 'draft-1',
      feature: 'manual',
      stage: 'draft',
      summary: 'Ghi chú nháp riêng bí mật',
      decisions: ['Quyết định nháp riêng không được lộ'],
      tainted: false,
    },
    items: [
      {
        id: 'item-pub-1',
        stage: 'published',
        status: 'suggested',
        title: 'Hoàn thiện cấu hình phân quyền ERP',
        who: 'Minh An',
        whoUserId: USER_ID,
        when: '30/12',
        whenDate: '2026-12-30',
        transcriptSeconds: 75,
        flags: [],
        tainted: false,
        taskId: null,
        positions: [],
        clean: true,
        suggestion: null,
      } satisfies ActionItemView,
    ],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...over,
  };
}

function makeTranscript(meetingId = MEETING_ID_A): Transcript {
  return {
    meetingId,
    isRecorder: true,
    stage: 'published',
    segments: [
      {
        id: 'seg-1',
        startSeconds: 65,
        endSeconds: 80,
        speakerLabel: 'Nguyễn Minh An',
        text: 'Khách hàng xác nhận ngân sách quý 1 và ký NDA.',
        stage: 'published',
        corrected: false,
        source: 'ludy',
      },
      {
        id: 'seg-redacted',
        startSeconds: 120,
        endSeconds: 130,
        speakerLabel: 'Nguyễn Minh An',
        text: 'Liên hệ qua [đã ẩn: số điện thoại] và [đã ẩn: email].',
        stage: 'published',
        corrected: false,
        source: 'ludy',
      },
    ],
  };
}

function makeHighlights(): Highlight[] {
  return [
    { id: 'hl-1', startSeconds: 65, endSeconds: 80, mine: true, markedBy: null },
    { id: 'hl-redacted', startSeconds: 120, endSeconds: 130, mine: true, markedBy: null },
  ];
}

describe('<MeetingHandoffDrafts /> (#13103)', () => {
  let dom: ReturnType<typeof createScopedDomHarness>;
  let container: FakeDomNode;
  let root: Root | null;

  beforeEach(() => {
    dom = createScopedDomHarness();
    dom.installScopedDom();
    container = new FakeDomNode(1, 'div');
    (globalThis.document as unknown as { body: FakeDomNode }).body.appendChild(container);
    root = createRoot(container as unknown as HTMLElement);
    dom.setMountedRoot(root);
    state.client.clear();
    state.modules = ['kernel', 'meetings', 'crm', 'sign', 'projects'];
    state.queriesCalled = [];
    state.mutationsCalled = [];
    state.invalidatedKeys = [];
    state.navigateCalls = [];
    state.toasts = [];
    state.copiedTexts = [];
    state.copyResult = true;
    state.drafterProps = null;
    state.handlers = {
      'crm.quotes.save': null,
      'projects.createTask': null,
      'projects.list': null,
      'projects.get': null,
      'crm.parties.search': null,
      'crm.deals.get': null,
    };
  });

  afterEach(async () => {
    root = null;
    await dom.teardownScopedDom();
  });

  async function flushAsync(turns = 6): Promise<void> {
    await act(async () => {
      for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
      }
    });
  }

  async function renderComponent(node: ReactNode, locale: 'vi' | 'en' = 'vi'): Promise<void> {
    await act(async () => {
      root?.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
            {node}
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
  }

  function seedMeetingCache({
    meetingId = MEETING_ID_A,
    links = [
      makeLink('party', PARTY_ID, 'Công ty TNHH Minh Châu'),
      // Server returns label: null for deal and project links; UI must lazily resolve real names.
      makeLink('deal', DEAL_ID, null),
      makeLink('project', PROJECT_ID, null),
    ],
    transcript = makeTranscript(meetingId),
    highlights = makeHighlights(),
    apps,
  }: {
    meetingId?: string;
    links?: MeetingLink[];
    transcript?: Transcript;
    highlights?: Highlight[];
    apps?: Array<{ id: string; effective: boolean }>;
  } = {}) {
    state.client.setQueryData(orpc.meetings.links.list.queryOptions({ input: { meetingId } }).queryKey, links);
    state.client.setQueryData(orpc.meetings.transcript.get.queryOptions({ input: { meetingId } }).queryKey, transcript);
    state.client.setQueryData(
      orpc.meetings.highlight.list.queryOptions({ input: { meetingId } }).queryKey,
      { meetingId, highlights },
    );
    if (apps) {
      state.client.setQueryData(orpc.org.apps.queryOptions().queryKey, {
        apps: apps.map((app) => ({
          id: app.id,
          deployment: app.effective,
          entitled: app.effective,
          enabled: app.effective,
          effective: app.effective,
        })),
        version: 1,
        canChange: true,
      });
    }
  }

  it('renders null with 0 queries for viewer and missing/unknown roles, and respects module gating with 0 mount RPCs', async () => {
    for (const badRole of ['viewer', undefined, null, '', 'guest']) {
      await renderComponent(
        <MeetingHandoffDrafts
          slug="acme"
          orgId="org-1"
          meetingId={MEETING_ID_A}
          meetingTitle="Họp khách hàng"
          isRecorder={false}
          orgRole={badRole}
          results={makeResults()}
        />,
      );
      expect(findByTestId(container, 'meeting-handoff-drafts')).toBeNull();
      expect(state.queriesCalled).toHaveLength(0);
    }

    // Non-viewer with crm + projects enabled and sign disabled via org.apps cache -> 0 mount RPCs.
    seedMeetingCache({
      apps: [
        { id: 'crm', effective: true },
        { id: 'sign', effective: false },
        { id: 'projects', effective: true },
      ],
    });
    await renderComponent(
      <MeetingHandoffDrafts
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        meetingTitle="Họp khách hàng"
        isRecorder={true}
        orgRole="member"
        results={makeResults()}
      />,
    );

    expect(state.queriesCalled).toHaveLength(0);
    const quoteBtn = findByTestId(container, 'meeting-handoff-open-quote');
    const esignBtn = findByTestId(container, 'meeting-handoff-open-esign');
    const taskBtn = findByTestId(container, 'meeting-handoff-open-project_task');

    expect(quoteBtn?.textContent).toBe('Tạo nháp Báo giá');
    expect(esignBtn).toBeNull();
    expect(taskBtn?.textContent).toBe('Tạo Công việc dự án');
    // 44px phone touch target class check.
    expect(quoteBtn?.getAttribute('class') ?? '').toContain('max-md:min-h-11');
    expect(taskBtn?.getAttribute('class') ?? '').toContain('max-md:min-h-11');
  });

  it('assembles Quote draft from published evidence only, excludes redacted lines, updates live on checkbox toggle, and saves + navigates', async () => {
    seedMeetingCache();
    await renderComponent(
      <MeetingHandoffDrafts
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        meetingTitle="Họp báo giá Minh Châu"
        visibility="org"
        isRecorder={true}
        orgRole="owner"
        results={makeResults()}
      />,
    );

    expect(state.queriesCalled).toHaveLength(0);

    const openQuoteBtn = findByTestId(container, 'meeting-handoff-open-quote')!;
    await act(async () => {
      clickNode(openQuoteBtn);
    });
    await flushAsync();

    const dialog = findByTestId(container, 'meeting-handoff-dialog');
    expect(dialog).not.toBeNull();

    // Real Deal title resolved lazily via crm.deals.get even though meetings.links.list returned label: null.
    expect(findByTestId(container, 'handoff-quote-deal-badge')?.textContent).toContain('Gói ERP 2026');
    expect(findByTestId(container, 'handoff-quote-deal-badge')?.textContent).not.toContain('Bản ghi chưa đặt tên');

    // Redacted highlight is completely absent; clean highlight is present with [01:05].
    expect(findByTestId(container, 'handoff-evidence-highlight-hl-redacted')).toBeNull();
    expect(findByTestId(container, 'handoff-evidence-highlight-hl-1')).not.toBeNull();

    const notesArea = findByTestId(container, 'handoff-quote-notes')!;
    const initialNotes = String(notesArea.value ?? '');
    expect(initialNotes).toContain('Chốt gói triển khai ERP Q1');
    expect(initialNotes).toContain('[01:05]');
    expect(initialNotes).not.toContain('Quyết định nháp riêng');
    expect(initialNotes).not.toContain('đã ẩn');

    // Unchecking decision 0 updates live notes deterministically.
    const dec0 = findByTestId(container, 'handoff-evidence-decision-0')!;
    await act(async () => {
      clickNode(dec0);
    });
    const updatedNotes = String(findByTestId(container, 'handoff-quote-notes')?.value ?? '');
    expect(updatedNotes).not.toContain('Chốt gói triển khai ERP Q1');
    expect(updatedNotes).toContain('Ký thỏa thuận bảo mật NDA hai chiều');

    // Explicit submit calls crm.quotes.save with lines: [] and navigates to /$slug/deals/$dealId?tab=quotes&quote=<id>.
    const form = findByTestId(container, 'meeting-handoff-quote-form')!;
    await act(async () => {
      submitForm(form);
    });
    await flushAsync();

    expect(state.mutationsCalled).toHaveLength(1);
    expect(state.mutationsCalled[0]?.route).toBe('crm.quotes.save');
    expect(state.mutationsCalled[0]?.input).toMatchObject({
      dealId: DEAL_ID,
      lines: [],
    });
    expect(state.navigateCalls).toEqual([
      {
        to: '/$slug/deals/$dealId',
        params: { slug: 'acme', dealId: DEAL_ID },
        search: { tab: 'quotes', quote: QUOTE_ID },
      },
    ]);
  });

  it('supports Quote copy-without-write and clean Customer/Deals links when only Customer is linked (no Deal)', async () => {
    seedMeetingCache({
      links: [makeLink('party', PARTY_ID, 'Công ty TNHH Minh Châu')],
    });
    await renderComponent(
      <MeetingHandoffDrafts
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        meetingTitle="Họp tư vấn Minh Châu"
        visibility="org"
        isRecorder={true}
        orgRole="admin"
        results={makeResults()}
      />,
    );

    await act(async () => {
      clickNode(findByTestId(container, 'meeting-handoff-open-quote')!);
    });
    await flushAsync();

    expect(findByTestId(container, 'handoff-quote-save')).toBeNull();
    expect(findByTestId(container, 'handoff-quote-open-customer')?.getAttribute('href')).toBe(
      `/acme/contacts/${PARTY_ID}?tab=deals`,
    );
    expect(findByTestId(container, 'handoff-quote-open-deals')?.getAttribute('href')).toBe('/acme/deals');

    await act(async () => {
      clickNode(findByTestId(container, 'handoff-quote-copy-open')!);
    });
    await flushAsync();

    // Zero write mutations; clipboard received notes; navigated cleanly to customer page.
    expect(state.mutationsCalled).toHaveLength(0);
    expect(state.copiedTexts).toHaveLength(1);
    expect(state.copiedTexts[0]).toContain('[01:05]');
    expect(state.navigateCalls).toEqual([
      {
        to: '/$slug/contacts/$contactId',
        params: { slug: 'acme', contactId: PARTY_ID },
        search: { tab: 'deals' },
      },
    ]);
  });

  it('keeps the Quote dialog open and preserves notes when clipboard write fails on Copy & Open', async () => {
    seedMeetingCache({
      links: [makeLink('party', PARTY_ID, 'Công ty TNHH Minh Châu')],
    });
    state.copyResult = false;
    await renderComponent(
      <MeetingHandoffDrafts
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        meetingTitle="Họp tư vấn Minh Châu"
        visibility="org"
        isRecorder={true}
        orgRole="admin"
        results={makeResults()}
      />,
    );

    await act(async () => {
      clickNode(findByTestId(container, 'meeting-handoff-open-quote')!);
    });
    await flushAsync();

    await act(async () => {
      clickNode(findByTestId(container, 'handoff-quote-copy-open')!);
    });
    await flushAsync();

    // Must NOT navigate away or discard notes when clipboard write fails.
    expect(state.navigateCalls).toHaveLength(0);
    expect(findByTestId(container, 'meeting-handoff-dialog')).not.toBeNull();
    expect(String(findByTestId(container, 'handoff-quote-notes')?.value ?? '')).toContain('[01:05]');
  });

  it('suggests eSign starter template deterministically, lazily searches CRM parties ONLY on open, and launches ContractDrafterDialog without auto-sending', async () => {
    seedMeetingCache();
    await renderComponent(
      <MeetingHandoffDrafts
        slug="acme"
        orgId="org-1"
        orgName="Công ty Ludy"
        meetingId={MEETING_ID_A}
        meetingTitle="Họp ký thỏa thuận bảo mật NDA"
        visibility="org"
        isRecorder={true}
        orgRole="owner"
        results={makeResults()}
      />,
    );

    expect(state.queriesCalled).toHaveLength(0);

    await act(async () => {
      clickNode(findByTestId(container, 'meeting-handoff-open-esign')!);
    });
    await flushAsync();

    // Lazy CRM party search & deal lookup fired only after opening eSign dialog; brief includes real Deal title.
    expect(state.queriesCalled.some((q) => q.route === 'crm.parties.search')).toBe(true);
    expect(String(findByTestId(container, 'handoff-esign-brief')?.value ?? '')).toContain('Gói ERP 2026');
    expect(findByTestId(container, 'handoff-esign-kind-select')?.value).toBe('nda_mutual');
    expect(findByTestId(container, 'handoff-esign-templates-link')?.getAttribute('href')).toBe('/acme/sign/templates');
    expect(findByTestId(container, 'handoff-esign-envelopes-link')?.getAttribute('href')).toBe('/acme/sign/envelopes');

    // Copy cited brief button works without writes.
    await act(async () => {
      clickNode(findByTestId(container, 'handoff-esign-copy-brief')!);
    });
    await flushAsync();
    expect(state.copiedTexts[0]).toContain('[01:05]');

    // Explicit click opens lazy ContractDrafterDialog with CRM contacts and initialKind.
    await act(async () => {
      clickNode(findByTestId(container, 'handoff-esign-open-drafter')!);
    });
    await flushAsync();

    expect(findByTestId(container, 'mock-contract-drafter-dialog')).not.toBeNull();
    expect(state.drafterProps?.initialKind).toBe('nda_mutual');
    expect(state.drafterProps?.defaultPartyAName).toBe('Công ty Ludy');
    expect(state.drafterProps?.crmContacts).toEqual([
      { id: PARTY_ID, name: 'Công ty TNHH Minh Châu', kind: 'organization', taxCode: '0312345678' },
    ]);
    // Zero auto-send mutations happened.
    expect(state.mutationsCalled).toHaveLength(0);
  });

  it('lazy-loads projects.list ONLY when unlinked, creates tasks atomically via projects.createTask, and reuses the same idempotencyKey across retries', async () => {
    seedMeetingCache({ links: [] });
    let createAttempt = 0;
    state.handlers['projects.createTask'] = async (input) => {
      createAttempt += 1;
      if (createAttempt === 1) {
        throw new Error('Transient network error');
      }
      return { projectId: input.projectId, taskId: TASK_ID };
    };

    await renderComponent(
      <MeetingHandoffDrafts
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        meetingTitle="Họp triển khai ERP"
        visibility="org"
        isRecorder={true}
        orgRole="member"
        results={makeResults()}
      />,
    );

    expect(state.queriesCalled).toHaveLength(0);

    await act(async () => {
      clickNode(findByTestId(container, 'meeting-handoff-open-project_task')!);
    });
    await flushAsync();

    // Lazy projects.list fired because no project was linked.
    expect(state.queriesCalled.some((q) => q.route === 'projects.list')).toBe(true);
    expect(findByTestId(container, 'handoff-task-project-select')?.value).toBe(PROJECT_ID_2);
    expect(String(findByTestId(container, 'handoff-task-description')?.value ?? '')).toContain(
      `/acme/meetings/${MEETING_ID_A}?t=65`,
    );

    // Attempt 1: atomic projects.createTask fails transiently.
    const form = findByTestId(container, 'meeting-handoff-project-task-form')!;
    await act(async () => {
      submitForm(form);
    });
    await flushAsync();

    expect(state.mutationsCalled.map((m) => m.route)).toEqual(['projects.createTask']);
    const firstCall = state.mutationsCalled[0]!;
    expect(firstCall.input.projectId).toBe(PROJECT_ID_2);
    expect(firstCall.input.assigneePositionId).toBeNull();
    expect(typeof firstCall.input.idempotencyKey).toBe('string');
    expect(findByTestId(container, 'handoff-task-error')).not.toBeNull();

    // Attempt 2 (retry): reuses the exact same idempotencyKey so server deduplicates cleanly.
    await act(async () => {
      submitForm(findByTestId(container, 'meeting-handoff-project-task-form')!);
    });
    await flushAsync();

    expect(state.mutationsCalled.map((m) => m.route)).toEqual(['projects.createTask', 'projects.createTask']);
    const retryCall = state.mutationsCalled[1]!;
    expect(retryCall.input.projectId).toBe(PROJECT_ID_2);
    expect(retryCall.input.idempotencyKey).toBe(firstCall.input.idempotencyKey);

    expect(findByTestId(container, 'handoff-task-success')).not.toBeNull();
    expect(findByTestId(container, 'handoff-task-open-project')?.getAttribute('href')).toBe(
      `/acme/projects/${PROJECT_ID_2}`,
    );
    expect(findByTestId(container, 'handoff-task-open-task')?.getAttribute('href')).toBe(`/acme/tasks/${TASK_ID}`);
  });

  it('drops an archived linked project, falls back to projects.list, and shows retry on projects.list failure', async () => {
    seedMeetingCache({
      links: [makeLink('project', PROJECT_ID, null)],
    });
    state.handlers['projects.get'] = async (input) => ({
      id: input.id,
      name: 'Dự án cũ đã lưu trữ',
      status: 'archived',
    });
    let listAttempts = 0;
    state.handlers['projects.list'] = async () => {
      listAttempts += 1;
      if (listAttempts === 1) throw new Error('Projects service unavailable');
      return {
        projects: [{ id: PROJECT_ID_2, name: 'Triển khai ERP Q2', status: 'active' }],
        canWrite: true,
        truncated: false,
      };
    };

    await renderComponent(
      <MeetingHandoffDrafts
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        meetingTitle="Họp triển khai ERP"
        visibility="org"
        isRecorder={true}
        orgRole="member"
        results={makeResults()}
      />,
    );

    expect(state.queriesCalled).toHaveLength(0);

    await act(async () => {
      clickNode(findByTestId(container, 'meeting-handoff-open-project_task')!);
    });
    await flushAsync();

    // Checked linked project via projects.get, detected archived, fell back to projects.list which failed first.
    expect(state.queriesCalled.some((q) => q.route === 'projects.get')).toBe(true);
    expect(state.queriesCalled.some((q) => q.route === 'projects.list')).toBe(true);
    expect(findByTestId(container, 'handoff-linked-project-unavailable')).not.toBeNull();
    expect(findByTestId(container, 'handoff-projects-error')).not.toBeNull();
    expect(findByTestId(container, 'handoff-no-projects-alert')).toBeNull();

    // Clicking Retry refetches projects.list and loads active fallback project cleanly.
    await act(async () => {
      clickNode(findByTestId(container, 'handoff-projects-retry')!);
    });
    await flushAsync();

    expect(findByTestId(container, 'handoff-task-project-select')?.value).toBe(PROJECT_ID_2);

    await act(async () => {
      submitForm(findByTestId(container, 'meeting-handoff-project-task-form')!);
    });
    await flushAsync();

    expect(state.mutationsCalled.map((m) => m.route)).toEqual(['projects.createTask']);
    expect(state.mutationsCalled[0]?.input.projectId).toBe(PROJECT_ID_2);
  });

  it('requires explicit audience acknowledgement before saving Quote or Project Task for attendees-only meetings', async () => {
    seedMeetingCache();
    await renderComponent(
      <MeetingHandoffDrafts
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        meetingTitle="Họp riêng khách hàng"
        visibility="attendees"
        isRecorder={true}
        orgRole="owner"
        results={makeResults()}
      />,
    );

    // 1. Quote dialog blocks submit until audience checkbox is ticked.
    await act(async () => {
      clickNode(findByTestId(container, 'meeting-handoff-open-quote')!);
    });
    await flushAsync();

    expect(findByTestId(container, 'handoff-audience-warning')).not.toBeNull();
    await act(async () => {
      submitForm(findByTestId(container, 'meeting-handoff-quote-form')!);
    });
    await flushAsync();
    expect(state.mutationsCalled).toHaveLength(0);
    expect(findByTestId(container, 'handoff-quote-error')).not.toBeNull();

    // Tick acknowledgement -> Quote save succeeds.
    await act(async () => {
      clickNode(findByTestId(container, 'handoff-audience-ack-checkbox')!);
    });
    await flushAsync();
    await act(async () => {
      submitForm(findByTestId(container, 'meeting-handoff-quote-form')!);
    });
    await flushAsync();
    expect(state.mutationsCalled.map((m) => m.route)).toEqual(['crm.quotes.save']);

    // 2. Project Task dialog ALSO resets acknowledgement and blocks submit until ticked.
    await act(async () => {
      clickNode(findByTestId(container, 'meeting-handoff-open-project_task')!);
    });
    await flushAsync();

    expect(findByTestId(container, 'handoff-audience-warning')).not.toBeNull();
    await act(async () => {
      submitForm(findByTestId(container, 'meeting-handoff-project-task-form')!);
    });
    await flushAsync();
    expect(state.mutationsCalled.map((m) => m.route)).toEqual(['crm.quotes.save']);
    expect(findByTestId(container, 'handoff-task-error')).not.toBeNull();

    await act(async () => {
      clickNode(findByTestId(container, 'handoff-audience-ack-checkbox')!);
    });
    await flushAsync();
    await act(async () => {
      submitForm(findByTestId(container, 'meeting-handoff-project-task-form')!);
    });
    await flushAsync();
    expect(state.mutationsCalled.map((m) => m.route)).toEqual(['crm.quotes.save', 'projects.createTask']);
  });

  it('fences stale Quote save completions when org/meeting/cacheEpoch switches mid-flight and resets dialog state cleanly', async () => {
    seedMeetingCache();
    let resolveQuote!: (value: unknown) => void;
    state.handlers['crm.quotes.save'] = () =>
      new Promise((resolve) => {
        resolveQuote = resolve;
      });

    await renderComponent(
      <MeetingHandoffDrafts
        slug="acme"
        orgId="org-1"
        meetingId={MEETING_ID_A}
        meetingTitle="Họp A"
        visibility="org"
        isRecorder={true}
        orgRole="owner"
        results={makeResults()}
      />,
    );

    await act(async () => {
      clickNode(findByTestId(container, 'meeting-handoff-open-quote')!);
    });
    await flushAsync();
    await act(async () => {
      submitForm(findByTestId(container, 'meeting-handoff-quote-form')!);
    });
    await flushAsync();

    // Switch org/meeting and bump cache epoch while quote save is in flight.
    bumpCacheEpoch(state.client);
    await renderComponent(
      <MeetingHandoffDrafts
        slug="beta-org"
        orgId="org-2"
        meetingId={MEETING_ID_B}
        meetingTitle="Họp B"
        visibility="org"
        isRecorder={true}
        orgRole="owner"
        results={makeResults({ meetingId: MEETING_ID_B })}
      />,
    );

    // Dialog reset closed on scope switch.
    expect(findByTestId(container, 'meeting-handoff-dialog')).toBeNull();

    // Resolve the stale mutation from org-1: must NOT navigate, toast, or invalidate org-2 cache!
    await act(async () => {
      resolveQuote({ id: QUOTE_ID, dealId: DEAL_ID });
    });
    await flushAsync();

    expect(state.navigateCalls).toHaveLength(0);
    expect(state.toasts).toHaveLength(0);
    expect(state.invalidatedKeys).toHaveLength(0);

    // Ensure launcher buttons exist cleanly in new scope with accessible ARIA region.
    const buttons = collectByTestIdPrefix(container, 'meeting-handoff-open-');
    expect(buttons).toHaveLength(3);
  });
});
