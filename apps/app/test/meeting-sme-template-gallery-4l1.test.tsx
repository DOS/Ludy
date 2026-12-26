// SPDX-License-Identifier: AGPL-3.0-only
// Component & integration tests for Vietnam SME Minutes Template Gallery (Initiative 4L-1, #13007):
// - Zero mount RPCs inside MeetingPlaybookStudio (links/labels cache-only, template.list lazy on open)
// - Viewer role fail-closed gate
// - Smart Context Recommendation bar from cached links/labels + title
// - Preview dialog showing section headings, Vy hints, and Markdown scaffold before any write
// - 1-click Apply (matched org template -> setTemplate custom; Owner/Admin -> create + setTemplate; cap fallback; Member -> baseTemplate)
// - 1-click Non-Destructive Insert Scaffold into My Notes with basedOn optimistic concurrency & 409 handling; non-recorder Copy-only
// - Scope reset on slug:meetingId change
// - Settings -> Apps MinutesTemplatesCard 1-click org install (closed by default, deduped, capacity-checked)
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NOTES_BODY_MAX, TEMPLATES_ACTIVE_MAX, type MinutesTemplateView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const USER_A = '11111111-1111-4111-8111-111111111111';
const MEETING_A = '00000000-0000-4000-8000-000000013007';
const MEETING_B = '00000000-0000-4000-8000-000000013008';
const ORG_TPL_EXISTING = '00000000-0000-7000-8000-000000013001';
const ORG_TPL_CREATED = '00000000-0000-7000-8000-000000013099';
const AT = '2026-12-25T00:00:00.000Z';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  orgTemplates: [] as MinutesTemplateView[],
  notesBody: '',
  notesUpdatedAt: null as string | null,
  notesSaveError: null as unknown,
  rpcCalls: [] as Array<{ route: string; input: Record<string, unknown> }>,
  toastCalls: [] as Array<{ message: string; variant: string }>,
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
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
            'data-testid': 'mock-dialog-close',
          },
          'x',
        ),
      );
    },
    DialogHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', rest, children),
    DialogFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('div', rest, children),
    DialogTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('h2', rest, children),
    DialogDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('p', rest, children),
    DialogTrigger: ({
      children,
      render,
      disabled,
    }: {
      children?: ReactNode;
      render?: ReactNode;
      disabled?: boolean;
    }) => h('span', { 'data-testid': 'mock-dialog-trigger', 'data-disabled': disabled ? 'true' : 'false' }, render ?? children),
    DialogClose: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => h('button', { type: 'button', ...rest }, children),
  };
});

vi.mock('../src/lib/ceremony-boot.ts', () => ({
  subscribeCeremonySignedOut: () => () => undefined,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, variant = 'default') => {
    state.toastCalls.push({ message, variant });
  },
}));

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
                if (route === 'meetings.template.list') {
                  return { templates: state.orgTemplates };
                }
                if (route === 'meetings.links.list') {
                  return [];
                }
                if (route === 'meetings.label.list') {
                  return { meetingId: opts?.input?.meetingId ?? MEETING_A, labels: [] };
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
            if (route === 'meetings.template.create') {
              return { templateId: ORG_TPL_CREATED, archived: false };
            }
            if (route === 'meetings.setTemplate') {
              return { meetingId: String(input?.meetingId ?? MEETING_A), summaryTemplate: String(input?.summaryTemplate ?? 'custom') };
            }
            if (route === 'meetings.results.notesGet') {
              return {
                meetingId: String(input?.meetingId ?? MEETING_A),
                body: state.notesBody,
                updatedAt: state.notesUpdatedAt,
              };
            }
            if (route === 'meetings.results.notesSave') {
              if (state.notesSaveError !== null) {
                const err = state.notesSaveError;
                state.notesSaveError = null;
                throw err;
              }
              state.notesBody = String(input?.body ?? '');
              state.notesUpdatedAt = '2026-12-25T10:05:00.000Z';
              return { meetingId: String(input?.meetingId ?? MEETING_A), saved: true, updatedAt: state.notesUpdatedAt };
            }
            return { ok: true };
          };
        }
        return makeApi([...path, prop]);
      },
    });

  const apiProxy = makeApi([]);
  return {
    orpc: apiProxy,
    queryClient: state.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingPlaybookStudio } = await import('../src/components/meeting-playbook-studio.tsx');
const { MeetingSmeTemplateBar } = await import('../src/components/meeting-sme-template-gallery.tsx');
const { MinutesTemplatesCard } = await import('../src/components/minutes-templates.tsx');
const { setCurrentOrg } = await import('../src/lib/http-fetch.ts');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function queryByTestIdPrefix(root: FakeDomNode, prefix: string): FakeDomNode[] {
  return root
    .querySelectorAll('[data-testid]')
    .filter((node) => (node.getAttribute('data-testid') ?? '').startsWith(prefix));
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  });
}

function makeOrgTemplate(id: string, name: string, archived = false): MinutesTemplateView {
  return {
    id,
    name,
    sections: [{ key: 's1', title: 'Mục 1', hint: '' }],
    archived,
    createdAt: AT,
    updatedAt: AT,
  };
}

describe('MeetingSmeTemplateBar & MeetingPlaybookStudio 4L-1 integration (#13007)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.client.clear();
    state.orgTemplates = [];
    state.notesBody = '';
    state.notesUpdatedAt = null;
    state.notesSaveError = null;
    state.rpcCalls.length = 0;
    state.toastCalls.length = 0;
    setCurrentOrg('acme');
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await domHarness.teardownScopedDom();
    setCurrentOrg(null);
  });

  it('fails closed for viewer and missing orgRole', () => {
    const viewerHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <MeetingSmeTemplateBar
            slug="acme"
            meetingId={MEETING_A}
            meetingTitle="Phỏng vấn ứng viên"
            summaryTemplate="one_on_one"
            isRecorder={false}
            orgRole="viewer"
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(viewerHtml).toBe('');

    const missingHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <MeetingSmeTemplateBar
            slug="acme"
            meetingId={MEETING_A}
            meetingTitle="Phỏng vấn ứng viên"
            summaryTemplate="one_on_one"
            isRecorder={false}
            orgRole={undefined}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(missingHtml).toBe('');
  });

  it('fires 0 RPCs on mount in MeetingPlaybookStudio, reads cached links/labels for smart recommendation, and fetches template.list only when Gallery opens', async () => {
    // Seed cache for links & labels before mount.
    state.client.setQueryData(['meetings', 'links', 'list', { meetingId: MEETING_A }], [
      {
        id: '00000000-0000-4000-8000-000000000010',
        meetingId: MEETING_A,
        kind: 'deal',
        targetId: '00000000-0000-4000-8000-000000000011',
        label: null,
        createdBy: USER_A,
        createdAt: AT,
      },
    ]);
    state.client.setQueryData(['meetings', 'label', 'list', { meetingId: MEETING_A }], {
      meetingId: MEETING_A,
      labels: [{ id: '00000000-0000-4000-8000-000000000012', label: 'Báo giá Q4' }],
    });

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
              meetingId={MEETING_A}
              meetingTitle="Chốt hợp đồng và báo giá gói SME"
              summaryTemplate="general"
              isRecorder={true}
              orgRole="owner"
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // Zero RPCs on initial mount!
    expect(state.rpcCalls).toEqual([]);
    expect(container.querySelector('[data-testid="sme-rec-title"]')?.textContent).toBe('Chốt hợp đồng & Báo giá');
    expect(container.querySelector('[data-testid="sme-rec-reason"]')?.textContent).toContain('Cơ hội bán hàng');
    expect(container.querySelector('[data-testid="sme-template-gallery-dialog"]')).toBeNull();

    // Open Gallery modal -> now meetings.template.list is fetched lazily.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="sme-gallery-trigger"]')!);
    });
    await flushMicrotasks();

    expect(state.rpcCalls.map((c) => c.route)).toEqual(['meetings.template.list']);
    expect(queryByTestIdPrefix(container, 'sme-gallery-card-')).toHaveLength(8);

    // Category filter narrows the grid cleanly.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="sme-category-hr_internal"]')!);
    });
    expect(queryByTestIdPrefix(container, 'sme-gallery-card-')).toHaveLength(2);

    // Switching meetingId resets modal/filter state cleanly.
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingPlaybookStudio
              slug="acme"
              userId={USER_A}
              meetingId={MEETING_B}
              meetingTitle="Họp giao ban tuần"
              summaryTemplate="briefing"
              isRecorder={true}
              orgRole="owner"
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    expect(container.querySelector('[data-testid="sme-template-gallery-dialog"]')).toBeNull();
    expect(container.querySelector('[data-testid="sme-rec-title"]')?.textContent).toBe('Họp giao ban tuần ban điều hành');
  });

  it('previews sections, Vy hints, and Markdown scaffold; supports Owner install+apply, matched org apply, Member base apply, and non-recorder Copy-only', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const renderBar = async (props: { isRecorder: boolean; orgRole: string; meetingTitle?: string }) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <MeetingSmeTemplateBar
                slug="acme"
                meetingId={MEETING_A}
                meetingTitle={props.meetingTitle ?? 'Phỏng vấn ứng viên Sales'}
                summaryTemplate="general"
                isRecorder={props.isRecorder}
                orgRole={props.orgRole}
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };

    // 1. Owner + not installed -> Preview shows headings, Vy hints, scaffold -> 1-click "Cài cho công ty & Áp dụng".
    await renderBar({ isRecorder: true, orgRole: 'owner' });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="sme-rec-preview-btn"]')!);
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="sme-template-preview"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sme-preview-sections"]')?.textContent).toContain('Gợi ý cho Vy:');
    expect(container.querySelector('[data-testid="sme-preview-scaffold"]')?.textContent).toContain('## Kinh nghiệm chuyên môn & Thành tích');
    // Preview alone triggers zero writes (only template.list read).
    expect(state.rpcCalls.map((c) => c.route)).toEqual(['meetings.template.list']);

    const installApplyBtn = container.querySelector('[data-testid="sme-preview-install-apply"]')!;
    expect(installApplyBtn.textContent).toContain('Cài cho công ty & Áp dụng');
    await act(async () => {
      clickNode(installApplyBtn);
    });
    await flushMicrotasks();

    expect(state.rpcCalls.slice(0, 3).map((c) => c.route)).toEqual([
      'meetings.template.list',
      'meetings.template.create',
      'meetings.setTemplate',
    ]);
    expect(state.rpcCalls.filter((c) => c.route === 'meetings.template.list')).toHaveLength(2);
    expect(state.rpcCalls[2]?.input).toEqual({
      meetingId: MEETING_A,
      summaryTemplate: 'custom',
      templateId: ORG_TPL_CREATED,
    });

    // 2. When org template already exists (normalized name match) -> calls setTemplate directly with custom + templateId.
    state.client.clear();
    state.rpcCalls.length = 0;
    state.orgTemplates = [makeOrgTemplate(ORG_TPL_EXISTING, 'Phỏng vấn tuyển dụng SME')];
    await renderBar({ isRecorder: true, orgRole: 'member' });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mock-dialog-close"]')!);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="sme-rec-preview-btn"]')!);
    });
    await flushMicrotasks();

    const applyOrgBtn = container.querySelector('[data-testid="sme-preview-apply-org"]')!;
    expect(applyOrgBtn).not.toBeNull();
    await act(async () => {
      clickNode(applyOrgBtn);
    });
    await flushMicrotasks();
    expect(state.rpcCalls.some((c) => c.route === 'meetings.template.create')).toBe(false);
    expect(state.rpcCalls.at(-1)).toEqual({
      route: 'meetings.setTemplate',
      input: { meetingId: MEETING_A, summaryTemplate: 'custom', templateId: ORG_TPL_EXISTING },
    });

    // 3. Regular member when not installed -> applies mapped baseTemplate (one_on_one).
    state.client.clear();
    state.rpcCalls.length = 0;
    state.orgTemplates = [];
    await act(async () => {
      clickNode(container.querySelector('[data-testid="mock-dialog-close"]')!);
    });
    await renderBar({ isRecorder: true, orgRole: 'member' });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="sme-rec-preview-btn"]')!);
    });
    await flushMicrotasks();

    const applyBaseBtn = container.querySelector('[data-testid="sme-preview-apply-base"]')!;
    expect(applyBaseBtn).not.toBeNull();
    await act(async () => {
      clickNode(applyBaseBtn);
    });
    await flushMicrotasks();
    expect(state.rpcCalls.at(-1)).toEqual({
      route: 'meetings.setTemplate',
      input: { meetingId: MEETING_A, summaryTemplate: 'one_on_one' },
    });

    // 4. Non-recorder gets Copy Scaffold only (no Apply, no Insert into My Notes).
    const copied: string[] = [];
    vi.stubGlobal('navigator', {
      clipboard: {
        writeText: async (text: string) => {
          copied.push(text);
        },
      },
    });
    state.rpcCalls.length = 0;
    await renderBar({ isRecorder: false, orgRole: 'member' });
    expect(container.querySelector('[data-testid="sme-preview-apply-org"]')).toBeNull();
    expect(container.querySelector('[data-testid="sme-preview-install-apply"]')).toBeNull();
    expect(container.querySelector('[data-testid="sme-preview-apply-base"]')).toBeNull();
    expect(container.querySelector('[data-testid="sme-preview-insert-notes"]')).toBeNull();
    expect(container.querySelector('[data-testid="sme-preview-non-recorder-hint"]')).not.toBeNull();

    await act(async () => {
      clickNode(container.querySelector('[data-testid="sme-preview-copy-scaffold"]')!);
      await Promise.resolve();
    });
    expect(copied).toHaveLength(1);
    expect(copied[0]).toContain('## Kinh nghiệm chuyên môn & Thành tích');
    expect(state.rpcCalls).toEqual([]);
  });

  it('non-destructively appends note scaffold via notesGet + notesSave with basedOn, handles 409 conflict and NOTES_BODY_MAX cap cleanly', async () => {
    state.notesBody = 'Ghi chú ban đầu của người ghi.';
    state.notesUpdatedAt = '2026-12-25T10:00:00.000Z';

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MeetingSmeTemplateBar
              slug="acme"
              meetingId={MEETING_A}
              meetingTitle="Đàm phán nhà cung cấp bao bì"
              summaryTemplate="supplier"
              isRecorder={true}
              orgRole="owner"
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      clickNode(container.querySelector('[data-testid="sme-rec-preview-btn"]')!);
    });
    await flushMicrotasks();

    // 1. 409 conflict surfaces cleanly without overwriting state.notesBody.
    state.notesSaveError = Object.assign(new Error('stale'), { code: 'NOTES_STALE', status: 409 });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="sme-preview-insert-notes"]')!);
    });
    await flushMicrotasks();

    const conflictAlert = container.querySelector('[data-testid="sme-preview-feedback"]')!;
    expect(conflictAlert.getAttribute('role')).toBe('alert');
    expect(conflictAlert.textContent).toContain('409');
    expect(state.notesBody).toBe('Ghi chú ban đầu của người ghi.');

    // 2. Retry succeeds: preserves original notes and passes basedOn accurately.
    state.rpcCalls.length = 0;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="sme-preview-insert-notes"]')!);
    });
    await flushMicrotasks();

    const saveCall = state.rpcCalls.find((c) => c.route === 'meetings.results.notesSave');
    expect(saveCall).toBeDefined();
    expect(saveCall?.input.basedOn).toBe('2026-12-25T10:00:00.000Z');
    expect(String(saveCall?.input.body)).toContain('Ghi chú ban đầu của người ghi.');
    expect(String(saveCall?.input.body)).toContain('## Danh mục hàng hóa, Số lượng & Quy cách');

    // 3. When notes are near NOTES_BODY_MAX, refuses without writing.
    state.notesBody = 'x'.repeat(NOTES_BODY_MAX - 5);
    state.rpcCalls.length = 0;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="sme-preview-insert-notes"]')!);
    });
    await flushMicrotasks();

    expect(state.rpcCalls.some((c) => c.route === 'meetings.results.notesSave')).toBe(false);
    expect(container.querySelector('[data-testid="sme-preview-feedback"]')?.textContent).toContain('6.000');
  });
});

describe('MinutesTemplatesCard SME Gallery installer integration (#13007)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.client.clear();
    state.orgTemplates = [
      makeOrgTemplate(ORG_TPL_EXISTING, 'Sales B2B Discovery (BANT-VN)'),
      makeOrgTemplate('00000000-0000-7000-8000-000000013002', 'Họp giao ban tuần ban điều hành', true),
    ];
    state.rpcCalls.length = 0;
    state.toastCalls.length = 0;
    setCurrentOrg('acme');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setCurrentOrg(null);
  });

  it('keeps modal closed by default, deduplicates active org templates, installs 1-click, and respects TEMPLATES_ACTIVE_MAX', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MinutesTemplatesCard />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();

    const trigger = container.querySelector('[data-testid="minutes-templates-sme-trigger"]')!;
    expect(trigger.textContent).toBe('Cài từ Kho mẫu SME');
    expect(trigger.className).toContain('max-md:min-h-11');
    expect(container.querySelector('[data-testid="minutes-templates-sme-dialog"]')).toBeNull();

    // Open gallery modal.
    await act(async () => {
      clickNode(trigger);
    });
    expect(container.querySelector('[data-testid="minutes-templates-sme-dialog"]')).not.toBeNull();

    // Active org template is marked installed (disabled), while archived template with same name can be installed fresh.
    expect(container.querySelector('[data-testid="sme-org-installed-sales_b2b_discovery"]')?.disabled).toBe(true);
    const installWeeklyBtn = container.querySelector('[data-testid="sme-org-install-weekly_standup"]')!;
    expect(installWeeklyBtn.disabled).toBe(false);

    await act(async () => {
      clickNode(installWeeklyBtn);
    });
    await flushMicrotasks();

    const createCall = state.rpcCalls.find((c) => c.route === 'meetings.template.create');
    expect(createCall).toBeDefined();
    expect(createCall?.input.name).toBe('Họp giao ban tuần ban điều hành');
    expect(Array.isArray(createCall?.input.sections)).toBe(true);
    // Even before existingTemplates refetches, the newly installed template immediately switches to disabled Installed state.
    expect(container.querySelector('[data-testid="sme-org-installed-weekly_standup"]')?.disabled).toBe(true);

    // At TEMPLATES_ACTIVE_MAX=50, install buttons switch to disabled cap state.
    state.orgTemplates = Array.from({ length: TEMPLATES_ACTIVE_MAX }, (_, i) =>
      makeOrgTemplate(`00000000-0000-7000-8000-${String(i + 1).padStart(12, '0')}`, `Custom Template ${i + 1}`),
    );
    state.client.setQueryData(['meetings', 'template', 'list'], { templates: state.orgTemplates });
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <MinutesTemplatesCard />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="sme-org-cap-product_demo"]')?.disabled).toBe(true);
    expect(container.textContent).not.toContain('\u2014');
  });
});
