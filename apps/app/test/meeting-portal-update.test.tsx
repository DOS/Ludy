// SPDX-License-Identifier: AGPL-3.0-only
// UI and mounted DOM tests for the post-meeting Client Portal status update draft panel (#6674, Round 4 #932, #10259).
// Verifies gating (published minutes + >= 1 live manageable link), deterministic draft prefill (AI-off parity),
// Vy rewrite button gated on useAiAvailability('meetings') with formatted cost, explicit warning banner,
// >= 44 px touch targets, WCAG 2.5.3 labels, /$slug/projects/$id link + safe slug validation, org-scoped remount,
// synchronous Vy/Save double-click locks and mutual exclusion, monotonic epoch fencing across link switch/reset/edit,
// frozen save payload snapshot, project-scoped invalidation, over-limit canSave disablement, VyProposalNotice lock/error hygiene,
// ARIA validation/alert attributes, and VI/EN catalog completeness.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MEETING_PORTAL_UPDATE_BODY_MAX,
  MEETING_PORTAL_UPDATE_TITLE_MAX,
  type AiMeter,
  type MeetingPortalUpdateDraftWithVyResult,
  type MeetingPortalUpdateSource,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

type Deferred<T = unknown> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

type QueueEntry = { value: unknown } | { error: unknown } | { deferred: { promise: Promise<unknown> } };

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['kernel', 'meetings', 'projects'] as string[],
  routerParams: { slug: 'acme' as string | undefined },
  calls: [] as { route: string; input: Record<string, unknown> }[],
  queue: {} as Record<string, QueueEntry[]>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const key = opts?.input !== undefined ? [...path, opts.input] : path;
            return {
              queryKey: key,
              queryFn: () => {
                const cached = state.client.getQueryData(key);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error(`not fetched: ${path.join('.')}`));
              },
            };
          };
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        if (prop === 'call') {
          return async (input: Record<string, unknown>) => {
            const route = path.join('.');
            state.calls.push({ route, input: structuredClone(input) });
            const next = state.queue[route]?.shift();
            if (next && 'deferred' in next) return next.deferred.promise;
            if (next && 'error' in next) throw next.error;
            if (next && 'value' in next) return next.value;
            if (route === 'meetings.portalUpdate.draftWithVy') {
              const fallback: MeetingPortalUpdateDraftWithVyResult = {
                ai: 'used',
                title: 'Cập nhật dự án từ Vy',
                bodyMd: 'Tiến độ dự án ổn định, bước tiếp theo là bàn giao.',
                tainted: true,
              };
              return fallback;
            }
            if (route === 'projects.portal.updateSaveDraft') {
              return { update: { id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a99' } };
            }
            return {};
          };
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: state.modules }) }));
vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => state.routerParams,
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string> }) =>
      createElement('a', { href: `${to}?${new URLSearchParams(params ?? {}).toString()}`, ...rest }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingPortalUpdate, VyProposalNotice, isSafeOrgSlug, vyRewriteAction } = await import(
  '../src/components/meeting-portal-update.tsx'
);

const MEETING_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const PROJECT_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c';
const PROJECT_ID_2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a6c';
const LINK_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5d';
const LINK_ID_2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a6d';
const LINK_ID_P2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a7d';

const SOURCE: MeetingPortalUpdateSource = {
  meetingId: MEETING_ID,
  hasPublishedMinutes: true,
  projects: [
    {
      projectId: PROJECT_ID,
      projectName: 'Website Acme',
      links: [{ portalLinkId: LINK_ID, label: 'Acme Client Portal' }],
    },
  ],
  defaultDraft: {
    title: 'Cập nhật sau cuộc họp: Nghiệm thu tuần 1 (15/10/2026)',
    bodyMd: 'Tóm tắt trao đổi:\nHoàn tất giao diện trang chủ.\n\nCác bước tiếp theo:\n- Bàn giao thanh toán QR',
  },
  ai: {
    enabled: true,
    reason: null,
    estimate: { inputTokens: 1200, outputTokens: 450, cost: '0.0025' },
  },
  minutes: {
    title: 'Nghiệm thu tuần 1',
    date: '2026-10-15',
    language: 'vi',
    summary: 'Hoàn tất giao diện trang chủ.',
    decisions: [],
    items: [{ id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5e', title: 'Bàn giao thanh toán QR', whenDate: null }],
  },
};

const MULTI_SOURCE: MeetingPortalUpdateSource = {
  ...SOURCE,
  projects: [
    {
      projectId: PROJECT_ID,
      projectName: 'Website Acme',
      links: [
        { portalLinkId: LINK_ID, label: 'Acme Client Portal' },
        { portalLinkId: LINK_ID_2, label: 'Acme Partner Portal' },
      ],
    },
    {
      projectId: PROJECT_ID_2,
      projectName: 'Mobile App Beta',
      links: [{ portalLinkId: LINK_ID_P2, label: 'Beta Client Portal' }],
    },
  ],
};

function deferred<T = unknown>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

function click(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected a node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setValue(node: FakeDomNode | null | undefined, value: string): void {
  if (!node) throw new Error('Expected a field');
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function readTextareaValue(node: FakeDomNode | null | undefined): string {
  if (!node) return '';
  // React 19 initTextarea writes initial controlled <textarea> text to defaultValue on FakeDomNode.
  return node.value || ((node as unknown as { defaultValue?: string }).defaultValue ?? '') || node.textContent;
}

function setSelectValue(node: FakeDomNode | null | undefined, nextValue: string): void {
  if (!node) throw new Error('Expected a select');
  for (const opt of node.options) {
    opt.selected = opt.value === nextValue;
  }
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function seedQueries(
  source: MeetingPortalUpdateSource | null,
  meter?: Partial<AiMeter>,
  meetingId: string = MEETING_ID,
): void {
  if (source) {
    state.client.setQueryData(['meetings', 'portalUpdate', 'source', { meetingId }], source);
  }
  if (meter) {
    state.client.setQueryData(['ai', 'meter', { module: 'meetings' }], {
      aiOn: true,
      state: 'ok',
      resetAt: '2026-11-01T00:00:00.000Z',
      percent: 10,
      ...meter,
    });
  }
}

function renderPanel(
  source: MeetingPortalUpdateSource | null,
  locale: 'en' | 'vi' = 'en',
  meter?: Partial<AiMeter>,
  slug: string | undefined = 'acme',
) {
  seedQueries(source, meter);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <MeetingPortalUpdate meetingId={MEETING_ID} slug={slug} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('MeetingPortalUpdate', () => {
  beforeEach(() => {
    state.client.clear();
    state.modules = ['kernel', 'meetings', 'projects'];
    state.routerParams = { slug: 'acme' };
    state.calls.length = 0;
    state.queue = {};
  });

  it('renders nothing when minutes are unpublished, projects have no live links, or projects module is off', () => {
    expect(renderPanel({ ...SOURCE, hasPublishedMinutes: false, defaultDraft: null })).toBe('');
    expect(renderPanel({ ...SOURCE, projects: [] })).toBe('');
    state.modules = ['kernel', 'meetings'];
    expect(renderPanel(SOURCE)).toBe('');
  });

  it('tells the person what the default draft left out, and says nothing when it left out nothing (#7194)', () => {
    const left = renderPanel({ ...SOURCE, defaultDraft: { ...SOURCE.defaultDraft!, leftOut: { summary: true, lines: 2 } } }, 'en');
    expect(left).toContain('data-testid="portal-update-left-out"');
    expect(left).toContain(en.meetings.portalUpdate.leftOutSummary);
    expect(left).toContain('2 decision or item line(s)');
    state.client.clear();
    expect(renderPanel({ ...SOURCE, defaultDraft: { ...SOURCE.defaultDraft!, leftOut: { summary: false, title: true, lines: 0 } } }, 'en')).toContain(en.meetings.portalUpdate.leftOutTitle);
    state.client.clear();
    expect(renderPanel({ ...SOURCE, defaultDraft: { ...SOURCE.defaultDraft!, leftOut: { summary: false, lines: 0 } } }, 'en')).not.toContain('portal-update-left-out');
    expect(renderPanel(SOURCE, 'en')).not.toContain('portal-update-left-out');
  });

  it('renders prefilled deterministic draft, warning banner, project link, 44px targets, and Vy rewrite with formatted cost when AI is ready', () => {
    const html = renderPanel(SOURCE, 'vi', { aiOn: true, state: 'ok' });
    expect(html).toContain('data-testid="meeting-portal-update"');
    expect(html).toContain('Website Acme');
    expect(html).toContain('Acme Client Portal');
    expect(html).toContain(viMessages.meetings.portalUpdate.warning);
    expect(html).toContain('Cập nhật sau cuộc họp: Nghiệm thu tuần 1 (15/10/2026)');
    expect(html).toContain('Bàn giao thanh toán QR');
    expect(html).toContain('data-testid="portal-update-vy-btn"');
    expect(html).toContain(viMessages.meetings.portalUpdate.vyRewriteBtn);
    expect(html).toContain('data-testid="portal-update-vy-estimate"');
    expect(html).toContain('data-testid="portal-update-save-btn"');
    expect(html).toContain(viMessages.meetings.portalUpdate.saveDraftBtn);
    expect(html).toContain('/$slug/projects/$id');
    expect(html).toContain('min-h-11');
  });

  it('validates org slugs and falls back to a non-link label when the slug is unsafe (#10259)', () => {
    expect(isSafeOrgSlug('acme')).toBe(true);
    expect(isSafeOrgSlug('a')).toBe(true);
    expect(isSafeOrgSlug('org-123-vn')).toBe(true);
    expect(isSafeOrgSlug(`a${'b'.repeat(61)}z`)).toBe(true);
    expect(isSafeOrgSlug(`a${'b'.repeat(62)}z`)).toBe(false);
    expect(isSafeOrgSlug('-acme')).toBe(false);
    expect(isSafeOrgSlug('acme-')).toBe(false);
    expect(isSafeOrgSlug('../evil')).toBe(false);
    expect(isSafeOrgSlug('acme/other')).toBe(false);
    expect(isSafeOrgSlug('javascript:alert(1)')).toBe(false);
    expect(isSafeOrgSlug('')).toBe(false);
    expect(isSafeOrgSlug(undefined)).toBe(false);

    const unsafeHtml = renderPanel(SOURCE, 'en', { aiOn: true, state: 'ok' }, '../evil');
    expect(unsafeHtml).not.toContain('data-testid="portal-update-project-link"');
    expect(unsafeHtml).not.toContain('/$slug/projects/$id');
    expect(unsafeHtml).not.toContain('evil');
    expect(unsafeHtml).toContain('data-testid="portal-update-project-label"');
    expect(unsafeHtml).toContain('Website Acme');
  });

  it('hides Vy rewrite button when AI is off while keeping deterministic draft and Save draft active', () => {
    const htmlOffMeter = renderPanel(
      { ...SOURCE, ai: { enabled: false, reason: 'off', estimate: null } },
      'en',
      { aiOn: false },
    );
    expect(htmlOffMeter).not.toContain('data-testid="portal-update-vy-btn"');
    expect(htmlOffMeter).toContain('data-testid="portal-update-save-btn"');
    expect(htmlOffMeter).toContain(en.meetings.portalUpdate.saveDraftBtn);
    expect(htmlOffMeter).toContain('Cập nhật sau cuộc họp: Nghiệm thu tuần 1 (15/10/2026)');
  });

  it('marks Vy button aria-disabled with reason when AI budget is spent', () => {
    const htmlBudget = renderPanel(
      { ...SOURCE, ai: { enabled: false, reason: 'budget', estimate: null } },
      'en',
      { aiOn: true, state: 'stop' },
    );
    expect(htmlBudget).toContain('data-testid="portal-update-vy-btn"');
    expect(htmlBudget).toContain('aria-disabled="true"');
    expect(htmlBudget).toContain(en.meetings.portalUpdate.blocked.budget);
    expect(htmlBudget).toContain('data-testid="portal-update-save-btn"');
  });

  it('puts a Vy rewrite in the editor only when the person has not typed there since, and asks otherwise (#7197)', () => {
    const used = { ai: 'used', title: 'Cập nhật', bodyMd: 'Nội dung mới.' } as const;
    expect(vyRewriteAction(used, false)).toBe('apply');
    expect(vyRewriteAction(used, true)).toBe('ask');
    // Nothing to apply or ask when Vy gave no text.
    expect(vyRewriteAction({ ai: 'refused', title: null, bodyMd: null }, false)).toBe('none');
    expect(vyRewriteAction({ ai: 'used', title: 'Cập nhật', bodyMd: null }, true)).toBe('none');
    expect(vyRewriteAction({ ai: 'budget', title: null, bodyMd: null }, true)).toBe('none');
  });

  it('asks before Vy replaces the person\'s text: a group with the question and the two choices, in both languages', () => {
    for (const locale of ['en', 'vi'] as const) {
      const messages = locale === 'en' ? en.meetings.portalUpdate : viMessages.meetings.portalUpdate;
      const html = renderToStaticMarkup(
        <IntlProvider locale={locale} messages={catalog(locale)}>
          <VyProposalNotice onUse={() => {}} onKeep={() => {}} />
        </IntlProvider>,
      );
      expect(html).toContain('data-testid="portal-update-vy-proposal"');
      expect(html).toContain(messages.vyProposalAsk);
      expect(html).toContain('data-testid="portal-update-vy-use"');
      expect(html).toContain(messages.vyProposalUse);
      expect(html).toContain('data-testid="portal-update-vy-keep"');
      expect(html).toContain(messages.vyProposalKeep);
      expect(html).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it('has matching VI/EN portalUpdate, command, and aiMeter feature labels with zero em/en dashes', () => {
    expect(Object.keys(viMessages.meetings.portalUpdate).sort()).toEqual(
      Object.keys(en.meetings.portalUpdate).sort(),
    );
    expect(viMessages.commands.meetings.portal_update.source).toBeTruthy();
    expect(en.commands.meetings.portal_update.source).toBeTruthy();
    expect(viMessages.aiMeter.features.meetings_portal_update_draft).toBeTruthy();
    expect(en.aiMeter.features.meetings_portal_update_draft).toBeTruthy();
    for (const s of [
      viMessages.meetings.portalUpdate.desc,
      viMessages.meetings.portalUpdate.warning,
      en.meetings.portalUpdate.desc,
      en.meetings.portalUpdate.warning,
      viMessages.aiMeter.features.meetings_portal_update_draft,
      en.aiMeter.features.meetings_portal_update_draft,
    ]) {
      expect(s).not.toMatch(/[\u2013\u2014]/);
    }
  });
});

describe('MeetingPortalUpdate mounted guards (#10259)', () => {
  const dom = createScopedDomHarness(() => {
    state.client.clear();
    state.modules = ['kernel', 'meetings', 'projects'];
    state.routerParams = { slug: 'acme' };
    state.calls.length = 0;
    state.queue = {};
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await dom.teardownScopedDom();
  });

  function mount() {
    const body = dom.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    dom.setMountedRoot(root);
    const renderNode = async (node: ReactNode, locale: 'en' | 'vi' = 'en') => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.client}>
            <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
              {node}
            </IntlProvider>
          </QueryClientProvider>,
        );
        await flush();
      });
    };
    const q = (sel: string) => container.querySelector(sel);
    const act$ = async (fn: () => void | Promise<void>) => {
      await act(async () => {
        await fn();
        await flush();
      });
    };
    const vyCalls = () => state.calls.filter((c) => c.route === 'meetings.portalUpdate.draftWithVy');
    const saveCalls = () => state.calls.filter((c) => c.route === 'projects.portal.updateSaveDraft');
    return { container, root, render: renderNode, q, act: act$, vyCalls, saveCalls };
  }

  it('remounts PortalUpdateCard cleanly on org slug change with zero cross-org draft or error leakage', async () => {
    seedQueries(SOURCE, { aiOn: true, state: 'ok' });
    const m = mount();
    await m.render(<MeetingPortalUpdate meetingId={MEETING_ID} slug="acme" />);

    await m.act(() => {
      setValue(m.q('[data-testid="portal-update-title-input"]'), 'Nháp nội bộ Org Acme');
      setValue(m.q('[data-testid="portal-update-body-input"]'), 'Bí mật riêng Org Acme');
    });
    state.queue['projects.portal.updateSaveDraft'] = [{ error: new Error('org acme save error') }];
    await m.act(() => click(m.q('[data-testid="portal-update-save-btn"]')));
    expect(m.q('[data-testid="portal-update-save-error"]')?.textContent).toContain('org acme save error');

    // Switching org slug for the same meetingId remounts PortalUpdateCard via `${effectiveSlug ?? ''}:${meetingId}`.
    await m.render(<MeetingPortalUpdate meetingId={MEETING_ID} slug="beta" />);

    expect(m.q('[data-testid="portal-update-title-input"]')?.value).toBe(SOURCE.defaultDraft!.title);
    expect(readTextareaValue(m.q('[data-testid="portal-update-body-input"]'))).toBe(SOURCE.defaultDraft!.bodyMd);
    expect(m.q('[data-testid="portal-update-save-error"]')).toBeNull();
    expect(m.q('[data-testid="portal-update-project-link"]')?.getAttribute('href')).toContain('slug=beta');
    await act(async () => m.root.unmount());
  });

  it('blocks rapid double-clicks on Vy and Save, enforces mutual exclusion, and locks selects and Reset while pending', async () => {
    seedQueries(MULTI_SOURCE, { aiOn: true, state: 'ok' });
    const m = mount();
    await m.render(<MeetingPortalUpdate meetingId={MEETING_ID} slug="acme" />);

    // Make draft dirty so Reset button is mounted and can be verified locked while mutating.
    await m.act(() => setValue(m.q('[data-testid="portal-update-title-input"]'), 'Bản sửa tay trước khi gọi Vy'));
    expect(m.q('[data-testid="portal-update-reset-btn"]')).not.toBeNull();

    const vyDeferred = deferred<MeetingPortalUpdateDraftWithVyResult>();
    state.queue['meetings.portalUpdate.draftWithVy'] = [{ deferred: vyDeferred }];

    // Rapid double-click on Vy in a single tick dispatches only one metered call.
    await m.act(() => {
      click(m.q('[data-testid="portal-update-vy-btn"]'));
      click(m.q('[data-testid="portal-update-vy-btn"]'));
    });
    expect(m.vyCalls()).toHaveLength(1);
    expect(m.q('[data-testid="portal-update-vy-btn"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="portal-update-save-btn"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="portal-update-project-select"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="portal-update-link-select"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="portal-update-reset-btn"]')?.disabled).toBe(true);

    // Clicking Save while Vy is pending must not dispatch updateSaveDraft.
    await m.act(() => click(m.q('[data-testid="portal-update-save-btn"]')));
    expect(m.saveCalls()).toHaveLength(0);

    await m.act(() => {
      vyDeferred.resolve({
        ai: 'used',
        title: 'Tiêu đề mới từ Vy',
        bodyMd: 'Nội dung mới từ Vy cho khách hàng.',
        tainted: true,
      });
    });

    // User had hand-edited, so VyProposalNotice appears without clobbering their text.
    expect(m.q('[data-testid="portal-update-vy-proposal"]')).not.toBeNull();
    expect(m.q('[data-testid="portal-update-save-btn"]')?.disabled).toBe(false);

    // Rapid double-click on Save dispatches only one save call and locks Vy, selects, Reset, and VyProposalNotice.
    const saveDeferred = deferred<{ update: { id: string } }>();
    state.queue['projects.portal.updateSaveDraft'] = [{ deferred: saveDeferred }];
    await m.act(() => {
      click(m.q('[data-testid="portal-update-save-btn"]'));
      click(m.q('[data-testid="portal-update-save-btn"]'));
    });
    expect(m.saveCalls()).toHaveLength(1);
    expect(m.q('[data-testid="portal-update-save-btn"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="portal-update-vy-btn"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="portal-update-project-select"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="portal-update-link-select"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="portal-update-reset-btn"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="portal-update-vy-use"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="portal-update-vy-keep"]')?.disabled).toBe(true);

    // Attempting Vy or VyProposalNotice actions while Save is pending is ignored.
    await m.act(() => {
      click(m.q('[data-testid="portal-update-vy-btn"]'));
      click(m.q('[data-testid="portal-update-vy-use"]'));
      click(m.q('[data-testid="portal-update-vy-keep"]'));
    });
    expect(m.vyCalls()).toHaveLength(1);
    expect(m.q('[data-testid="portal-update-vy-proposal"]')).not.toBeNull();
    expect(m.q('[data-testid="portal-update-title-input"]')?.value).toBe('Bản sửa tay trước khi gọi Vy');

    await m.act(() => {
      saveDeferred.resolve({ update: { id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a88' } });
    });
    expect(m.q('[data-testid="portal-update-saved"]')).not.toBeNull();
    await act(async () => m.root.unmount());
  });

  it('discards stale Vy responses across L1 -> L2 -> L1 link switches and Reset, and clears prior errors', async () => {
    seedQueries(MULTI_SOURCE, { aiOn: true, state: 'ok' });
    const m = mount();
    await m.render(<MeetingPortalUpdate meetingId={MEETING_ID} slug="acme" />);

    // 1. Trigger a Vy error and verify Reset clears the stale error banner.
    await m.act(() => setValue(m.q('[data-testid="portal-update-title-input"]'), 'Bản sửa có lỗi'));
    state.queue['meetings.portalUpdate.draftWithVy'] = [{ error: new Error('vy temporary failure') }];
    await m.act(() => click(m.q('[data-testid="portal-update-vy-btn"]')));
    const vyErr = m.q('[data-testid="portal-update-vy-error"]');
    expect(vyErr?.textContent).toContain('vy temporary failure');
    expect(vyErr?.getAttribute('role')).toBe('alert');
    expect(vyErr?.getAttribute('aria-live')).toBe('assertive');

    await m.act(() => click(m.q('[data-testid="portal-update-reset-btn"]')));
    expect(m.q('[data-testid="portal-update-vy-error"]')).toBeNull();
    expect(m.q('[data-testid="portal-update-title-input"]')?.value).toBe(MULTI_SOURCE.defaultDraft!.title);

    // 2. Switch links L1 -> L2 -> L1 while Vy is in flight: same portalLinkId L1, but stale epoch must drop response.
    const linkBounceVy = deferred<MeetingPortalUpdateDraftWithVyResult>();
    state.queue['meetings.portalUpdate.draftWithVy'] = [{ deferred: linkBounceVy }];
    await m.act(() => {
      click(m.q('[data-testid="portal-update-vy-btn"]'));
      setSelectValue(m.q('[data-testid="portal-update-link-select"]'), LINK_ID_2);
      setSelectValue(m.q('[data-testid="portal-update-link-select"]'), LINK_ID);
    });
    await m.act(() => {
      linkBounceVy.resolve({
        ai: 'used',
        title: 'Stale Vy after L1->L2->L1',
        bodyMd: 'Stale Vy body that must be ignored',
        tainted: true,
      });
    });
    expect(m.q('[data-testid="portal-update-title-input"]')?.value).toBe(MULTI_SOURCE.defaultDraft!.title);
    expect(m.q('[data-testid="portal-update-vy-proposal"]')).toBeNull();
    expect(m.q('[data-testid="portal-update-vy-state"]')).toBeNull();

    // 3. Reset while Vy is in flight discards the late Vy response instead of overwriting reset draft.
    await m.act(() => setValue(m.q('[data-testid="portal-update-title-input"]'), 'Tiêu đề cần đặt lại'));
    const resetRaceVy = deferred<MeetingPortalUpdateDraftWithVyResult>();
    state.queue['meetings.portalUpdate.draftWithVy'] = [{ deferred: resetRaceVy }];
    await m.act(() => {
      click(m.q('[data-testid="portal-update-vy-btn"]'));
      click(m.q('[data-testid="portal-update-reset-btn"]'));
    });
    await m.act(() => {
      resetRaceVy.resolve({
        ai: 'used',
        title: 'Stale Vy after reset',
        bodyMd: 'Must not appear after reset',
        tainted: true,
      });
    });
    expect(m.q('[data-testid="portal-update-title-input"]')?.value).toBe(MULTI_SOURCE.defaultDraft!.title);
    expect(m.q('[data-testid="portal-update-vy-proposal"]')).toBeNull();
    expect(m.q('[data-testid="portal-update-vy-state"]')).toBeNull();

    // 4. Switching project clears stale save error banners.
    state.queue['projects.portal.updateSaveDraft'] = [{ error: new Error('save failed on project 1') }];
    await m.act(() => click(m.q('[data-testid="portal-update-save-btn"]')));
    expect(m.q('[data-testid="portal-update-save-error"]')?.textContent).toContain('save failed on project 1');
    await m.act(() => setSelectValue(m.q('[data-testid="portal-update-project-select"]'), PROJECT_ID_2));
    expect(m.q('[data-testid="portal-update-save-error"]')).toBeNull();
    await act(async () => m.root.unmount());
  });

  it('freezes save payload snapshot, fences mid-save edits against stale onSuccess, and invalidates only target project linkList', async () => {
    seedQueries(MULTI_SOURCE, { aiOn: true, state: 'ok' });
    const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');
    const m = mount();
    await m.render(<MeetingPortalUpdate meetingId={MEETING_ID} slug="acme" />);

    await m.act(() => {
      setValue(m.q('[data-testid="portal-update-title-input"]'), '  Tiêu đề lúc bấm lưu  ');
      setValue(m.q('[data-testid="portal-update-body-input"]'), '  Nội dung lúc bấm lưu  ');
    });

    const saveDeferred = deferred<{ update: { id: string } }>();
    state.queue['projects.portal.updateSaveDraft'] = [{ deferred: saveDeferred }];
    await m.act(() => click(m.q('[data-testid="portal-update-save-btn"]')));

    expect(m.saveCalls()).toHaveLength(1);
    const firstCall = m.saveCalls()[0]!.input;
    expect(firstCall.portalLinkId).toBe(LINK_ID);
    expect(firstCall.title).toBe('Tiêu đề lúc bấm lưu');
    expect(firstCall.bodyMd).toBe('Nội dung lúc bấm lưu');
    expect(firstCall.aiAssisted).toBe(false);
    expect(typeof firstCall.idempotencyKey).toBe('string');

    // User edits the draft while the first save is still in flight.
    await m.act(() => setValue(m.q('[data-testid="portal-update-title-input"]'), 'Tiêu đề mới chưa lưu'));

    // First save resolves: invalidates target project's linkList only, and does NOT falsely mark the new draft saved.
    await m.act(() => {
      saveDeferred.resolve({ update: { id: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a77' } });
    });

    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['projects', 'portal', 'linkList', { projectId: PROJECT_ID }],
    });
    expect(invalidateSpy).not.toHaveBeenCalledWith({
      queryKey: ['projects', 'portal'],
    });
    expect(m.q('[data-testid="portal-update-saved"]')).toBeNull();
    expect(m.q('[data-testid="portal-update-save-btn"]')?.disabled).toBe(false);

    // Saving the edited draft sends the new text with a fresh idempotencyKey.
    await m.act(() => click(m.q('[data-testid="portal-update-save-btn"]')));
    expect(m.saveCalls()).toHaveLength(2);
    const secondCall = m.saveCalls()[1]!.input;
    expect(secondCall.title).toBe('Tiêu đề mới chưa lưu');
    expect(secondCall.idempotencyKey).not.toBe(firstCall.idempotencyKey);
    expect(m.q('[data-testid="portal-update-saved"]')).not.toBeNull();
    await act(async () => m.root.unmount());
  });

  it('disables Save and marks ARIA validation attributes when title or body is blank or exceeds contract max lengths', async () => {
    seedQueries(SOURCE, { aiOn: true, state: 'ok' });
    const m = mount();
    await m.render(<MeetingPortalUpdate meetingId={MEETING_ID} slug="acme" />);

    const titleInput = m.q('[data-testid="portal-update-title-input"]')!;
    const bodyInput = m.q('[data-testid="portal-update-body-input"]')!;
    const titleCount = m.q('[data-testid="portal-update-title-count"]')!;
    const bodyCount = m.q('[data-testid="portal-update-body-count"]')!;

    // Valid initial draft: no aria-invalid, aria-describedby references counters.
    expect(titleInput.getAttribute('aria-invalid')).toBeNull();
    expect(bodyInput.getAttribute('aria-invalid')).toBeNull();
    expect(titleInput.getAttribute('aria-describedby')).toBe(titleCount.id);
    expect(bodyInput.getAttribute('aria-describedby')).toBe(bodyCount.id);

    // Blank title: aria-invalid="true" and aria-describedby includes both counter and saveDisabledReasonId.
    await m.act(() => setValue(titleInput, '   '));
    const saveWhy = m.q('[data-testid="portal-update-save-why"]')!;
    expect(titleInput.getAttribute('aria-invalid')).toBe('true');
    expect(titleInput.getAttribute('aria-describedby')).toBe(`${titleCount.id} ${saveWhy.id}`);
    expect(m.q('[data-testid="portal-update-save-btn"]')?.disabled).toBe(true);

    // Over-limit title: canSave is false, click dispatches nothing, aria-invalid="true".
    await m.act(() => setValue(titleInput, 'a'.repeat(MEETING_PORTAL_UPDATE_TITLE_MAX + 1)));
    expect(titleInput.getAttribute('aria-invalid')).toBe('true');
    expect(titleInput.getAttribute('aria-describedby')).toBe(titleCount.id);
    expect(m.q('[data-testid="portal-update-save-btn"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="portal-update-save-btn"]')?.getAttribute('aria-describedby')).toBe(titleCount.id);
    await m.act(() => click(m.q('[data-testid="portal-update-save-btn"]')));
    expect(m.saveCalls()).toHaveLength(0);

    // Restore valid title and test over-limit body.
    await m.act(() => {
      setValue(titleInput, 'Tiêu đề hợp lệ');
      setValue(bodyInput, 'b'.repeat(MEETING_PORTAL_UPDATE_BODY_MAX + 1));
    });
    expect(titleInput.getAttribute('aria-invalid')).toBeNull();
    expect(bodyInput.getAttribute('aria-invalid')).toBe('true');
    expect(bodyInput.getAttribute('aria-describedby')).toBe(bodyCount.id);
    expect(m.q('[data-testid="portal-update-save-btn"]')?.disabled).toBe(true);
    expect(m.q('[data-testid="portal-update-save-btn"]')?.getAttribute('aria-describedby')).toBe(bodyCount.id);
    await m.act(() => click(m.q('[data-testid="portal-update-save-btn"]')));
    expect(m.saveCalls()).toHaveLength(0);

    // Blank body exposes aria-invalid and references saveWhy.
    await m.act(() => setValue(bodyInput, ''));
    const saveWhyBody = m.q('[data-testid="portal-update-save-why"]')!;
    expect(bodyInput.getAttribute('aria-invalid')).toBe('true');
    expect(bodyInput.getAttribute('aria-describedby')).toBe(`${bodyCount.id} ${saveWhyBody.id}`);
    await act(async () => m.root.unmount());
  });

  it('clears stale mutation errors when accepting VyProposalNotice and exposes role="alert" aria-live="assertive" on save errors', async () => {
    seedQueries(SOURCE, { aiOn: true, state: 'ok' });
    const m = mount();
    await m.render(<MeetingPortalUpdate meetingId={MEETING_ID} slug="acme" />);

    // Hand-edit so Vy returns a proposal instead of overwriting immediately.
    await m.act(() => setValue(m.q('[data-testid="portal-update-title-input"]'), 'Bản sửa tay'));

    // Trigger a save error first so a stale save error banner is on screen.
    state.queue['projects.portal.updateSaveDraft'] = [{ error: new Error('stale save error') }];
    await m.act(() => click(m.q('[data-testid="portal-update-save-btn"]')));
    const saveErr = m.q('[data-testid="portal-update-save-error"]');
    expect(saveErr?.textContent).toContain('stale save error');
    expect(saveErr?.getAttribute('role')).toBe('alert');
    expect(saveErr?.getAttribute('aria-live')).toBe('assertive');

    // Run Vy to display VyProposalNotice while stale save error is still shown.
    state.queue['meetings.portalUpdate.draftWithVy'] = [
      { value: { ai: 'used', title: 'Bản Vy đề xuất', bodyMd: 'Nội dung Vy đề xuất', tainted: true } satisfies MeetingPortalUpdateDraftWithVyResult },
    ];
    await m.act(() => click(m.q('[data-testid="portal-update-vy-btn"]')));
    expect(m.q('[data-testid="portal-update-vy-proposal"]')).not.toBeNull();
    expect(m.q('[data-testid="portal-update-save-error"]')).not.toBeNull();

    // Accepting Vy proposal adopts the text and clears stale save/Vy errors.
    await m.act(() => click(m.q('[data-testid="portal-update-vy-use"]')));
    expect(m.q('[data-testid="portal-update-title-input"]')?.value).toBe('Bản Vy đề xuất');
    expect(readTextareaValue(m.q('[data-testid="portal-update-body-input"]'))).toBe('Nội dung Vy đề xuất');
    expect(m.q('[data-testid="portal-update-vy-proposal"]')).toBeNull();
    expect(m.q('[data-testid="portal-update-save-error"]')).toBeNull();
    expect(m.q('[data-testid="portal-update-vy-error"]')).toBeNull();
    await act(async () => m.root.unmount());
  });

  it('shows VyProposalNotice without overwriting when the user edits mid-flight while Vy is rewriting (#7197, #10259)', async () => {
    seedQueries(SOURCE, { aiOn: true, state: 'ok' });
    const m = mount();
    await m.render(<MeetingPortalUpdate meetingId={MEETING_ID} slug="acme" />);

    const pendingVy = deferred<MeetingPortalUpdateDraftWithVyResult>();
    state.queue['meetings.portalUpdate.draftWithVy'] = [{ deferred: pendingVy }];
    await m.act(() => click(m.q('[data-testid="portal-update-vy-btn"]')));

    // User types while Vy is still running on the same target link.
    await m.act(() => setValue(m.q('[data-testid="portal-update-title-input"]'), 'Câu chữ người dùng gõ lúc Vy đang chạy'));

    // When Vy resolves, the person's text stays intact and VyProposalNotice asks whether to replace it.
    await m.act(() => {
      pendingVy.resolve({
        ai: 'used',
        title: 'Tiêu đề Vy đề xuất sau khi gõ',
        bodyMd: 'Nội dung Vy đề xuất sau khi gõ',
        tainted: true,
      });
    });

    expect(m.q('[data-testid="portal-update-title-input"]')?.value).toBe('Câu chữ người dùng gõ lúc Vy đang chạy');
    expect(m.q('[data-testid="portal-update-vy-proposal"]')).not.toBeNull();
    expect(m.q('[data-testid="portal-update-vy-state"]')).toBeNull();

    // User can explicitly choose to use Vy's proposal.
    await m.act(() => click(m.q('[data-testid="portal-update-vy-use"]')));
    expect(m.q('[data-testid="portal-update-title-input"]')?.value).toBe('Tiêu đề Vy đề xuất sau khi gõ');
    expect(readTextareaValue(m.q('[data-testid="portal-update-body-input"]'))).toBe('Nội dung Vy đề xuất sau khi gõ');
    expect(m.q('[data-testid="portal-update-vy-proposal"]')).toBeNull();
    await act(async () => m.root.unmount());
  });
});
