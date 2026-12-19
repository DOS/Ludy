// SPDX-License-Identifier: AGPL-3.0-only
// "Tóm tắt tiến độ" on the project's meetings card (#9051, #10423): one button that stays when AI is off, with a polite live region for the answer and a phone-size target; the panel shows Vy's points in two blocks
// (decided, may be at risk), each with the meetings its citations name and their count (code's work), or the code-only timeline of decisions, always the still-open items (code's), and says whether the status is Vy's
// or the code's and why. Covers server-rendered markup, i18n parity, and mounted DOM hardening (cross-org reset, double-click lock, stale-response fencing, scoped status invalidation, copy reset, aria-busy, and copy guard).
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PROJECT_STATUS_POINTS_MAX, PROJECT_STATUS_WHY, type ProjectStatusAnswer, type ProjectStatusStatus } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
  writeCall: vi.fn<(input: { projectId: string }) => Promise<ProjectStatusAnswer>>(),
  statusCall: vi.fn<() => Promise<ProjectStatusStatus>>(),
  copyCall: vi.fn<(text: string) => Promise<boolean>>(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => {
              const route = path.join('.');
              if (route === 'meetings.projectStatus.status' && client.statusCall.getMockImplementation()) {
                return client.statusCall();
              }
              return Promise.reject(new Error('not fetched'));
            },
          });
        }
        if (prop === 'key') return () => path;
        if (prop === 'call') {
          const route = path.join('.');
          if (route === 'meetings.projectStatus.write') return client.writeCall;
          return () => Promise.reject(new Error(`unexpected rpc call: ${route}`));
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: client.current,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('../src/lib/meeting-insights-workbench.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/meeting-insights-workbench.ts')>();
  return {
    ...actual,
    copyInsightsText: (text: string) => client.copyCall(text),
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string> } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? '').replace('$id', params?.id ?? ''), ...rest }, children),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingProjectStatus, ProjectStatusResult } = await import('../src/components/meeting-project-status.tsx');

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function setFieldValue(node: FakeDomNode, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'search';
  setter?.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ref = (n: number) => ({ meetingId: id(n), title: `Họp dự án ${n}`, heldAt: '2026-12-01T02:00:00.000Z' });
const row = (n: number, texts: string[], more = 0) => ({ ...ref(n), texts, more });
const answer = (over: Partial<ProjectStatusAnswer> = {}): ProjectStatusAnswer => ({
  by: 'vy',
  why: null,
  decided: [
    { text: 'Đã chốt gói A giá 120.000.000 đồng.', meetings: [ref(1), ref(2)], count: 2 },
    { text: 'Giữ nguyên lịch ra mắt.', meetings: [ref(3)], count: 1 },
  ],
  risks: [{ text: 'Nhà cung cấp báo trễ vật liệu.', meetings: [ref(2)], count: 1 }],
  open: [row(1, ['Gửi báo giá mới', 'Soạn hợp đồng'], 3)],
  timeline: [],
  meetings: 3,
  facts: 9,
  offered: 9,
  cut: false,
  dropped: 0,
  ...over,
});

function render(node: ReactNode, locale: 'en' | 'vi' = 'en', status?: unknown) {
  client.current.clear();
  // What the status query would have answered, put in the cache (nothing is fetched while rendering).
  if (status !== undefined) client.current.setQueryData(['meetings', 'projectStatus', 'status'], status);
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}
const text = (html: string) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ');

describe('MeetingProjectStatus', () => {
  it('shows what one run is expected to cost when Vy may be asked, and only then', () => {
    const priced = text(render(<MeetingProjectStatus projectId={id(9)} slug="acme" />, 'en', { enabled: true, reason: null, estimate: { inputTokens: 3000, outputTokens: 450, cost: '0.016' } }));
    expect(priced).toMatch(/Each run costs about/u);
    const unpriced = text(render(<MeetingProjectStatus projectId={id(9)} slug="acme" />, 'en', { enabled: true, reason: null, estimate: { inputTokens: 3000, outputTokens: 450, cost: null } }));
    expect(unpriced).toMatch(/Each run is one AI call, about 3[,.\s]?450 tokens/u);
    // With AI off or nothing answered yet the button stays and no figure shows.
    for (const status of [undefined, { enabled: false, reason: 'off', estimate: null }]) {
      const html = render(<MeetingProjectStatus projectId={id(9)} slug="acme" />, 'en', status);
      expect(html).toContain('data-testid="project-status-run"');
      expect(html).not.toContain('project-status-estimate');
    }
  });

  it('has one labelled button, at least 44 px on a phone, that controls a polite live region that is there from the start', () => {
    const html = render(<MeetingProjectStatus projectId={id(9)} slug="acme" />);
    expect(html.match(/data-testid="project-status-run"/g)).toHaveLength(1);
    expect(html).toMatch(/<button[^>]*type="button"/);
    expect(html).toContain('max-md:min-h-11');
    const controls = /data-testid="project-status-run"[^>]*aria-controls="([^"]+)"|aria-controls="([^"]+)"[^>]*data-testid="project-status-run"/.exec(html);
    const panelId = controls?.[1] ?? controls?.[2];
    expect(panelId).toBeTruthy();
    // The live region is the element that carries that id (found by its tag text, no pattern built from the id).
    const region = (html.match(/<div[^>]*>/g) ?? []).find((tag) => tag.includes(`id="${panelId as string}"`));
    expect(region).toContain('aria-live="polite"');
    // Nothing is shown before the click.
    expect(html).not.toContain('data-testid="project-status-panel"');
    expect(text(html)).toContain(catalog('en').meetings.projectStatus.submit);
    expect(text(render(<MeetingProjectStatus projectId={id(9)} slug="acme" />, 'vi'))).toContain(catalog('vi').meetings.projectStatus.submit);
  });

  it('keeps the same keys in both languages and a reason for every way the code-only timeline can stand in for Vy', () => {
    expect(Object.keys(viMessages.meetings.projectStatus).sort()).toEqual(Object.keys(en.meetings.projectStatus).sort());
    expect(Object.keys(viMessages.meetings.projectStatus.why).sort()).toEqual(Object.keys(en.meetings.projectStatus.why).sort());
    expect(Object.keys(viMessages.meetings.projectStatus.blocks).sort()).toEqual(Object.keys(en.meetings.projectStatus.blocks).sort());
    expect(Object.keys(en.meetings.projectStatus.why).sort()).toEqual([...PROJECT_STATUS_WHY].sort());
    expect(Object.keys(viMessages.commands.meetings.project_status).sort()).toEqual(Object.keys(en.commands.meetings.project_status).sort());
    // The coworker is named through the placeholder, never a literal name.
    expect(en.meetings.projectStatus.byVy).toContain('{gm}');
    expect(viMessages.meetings.projectStatus.byVy).toContain('{gm}');
  });
});

describe('ProjectStatusResult', () => {
  const show = (a: ProjectStatusAnswer, locale: 'en' | 'vi' = 'en') => render(<ProjectStatusResult slug="acme" answer={a} />, locale);

  it('shows the count of open items that are all hidden (a contact detail), and never says nothing is open', () => {
    const html = show(answer({ by: 'rules', why: 'off', decided: [], risks: [], open: [row(1, [], 3)] }));
    expect(html).not.toContain('data-testid="project-status-no-open"');
    expect(html).toContain('data-testid="project-status-open-row"');
    expect(html).toContain('data-testid="project-status-open-more"');
    expect(text(html)).toContain('3 more not shown');
  });

  it('shows Vy\'s points in the two blocks, each with the number of meetings and a link to each, then the still-open items, and says the points are Vy\'s', () => {
    const html = show(answer());
    expect(html).toContain('data-testid="project-status-panel"');
    expect(html).toContain('data-by="vy"');
    expect(html).toContain('data-testid="project-status-block-decided"');
    expect(html).toContain('data-testid="project-status-block-risk"');
    expect(html.match(/data-testid="project-status-point"/g)).toHaveLength(3);
    const t = text(html);
    expect(t).toContain(catalog('en').meetings.projectStatus.byVy);
    expect(t.indexOf('Đã chốt gói A')).toBeLessThan(t.indexOf('Giữ nguyên lịch ra mắt.'));
    expect(t.indexOf('Giữ nguyên lịch ra mắt.')).toBeLessThan(t.indexOf('Nhà cung cấp báo trễ'));
    // The count is the one the server computed, written per point.
    expect(t).toContain('In 2 meetings');
    expect(t).toContain('Only in 1 meeting so far');
    expect(html.match(/data-testid="project-status-count"[^>]*data-count="2"/g)).toHaveLength(1);
    expect(t).toContain('Open meeting: Họp dự án 1');
    for (const n of [1, 2, 3]) expect(html).toContain(`href="/acme/meetings/${id(n)}"`);
    // What is still open is code's: the items, and how many more there are.
    expect(html).toContain('data-testid="project-status-block-open"');
    expect(t).toContain('Gửi báo giá mới');
    expect(t).toContain('3 more not shown.');
    // Vy's own points carry no note about the code-only timeline.
    expect(html).not.toContain('data-testid="project-status-rules"');
    expect(html).not.toContain('data-testid="project-status-block-timeline"');
    expect(t).toContain(en.meetings.projectStatus.private);
  });

  it('shows no empty block: a status with only decided points has no "may be at risk" heading', () => {
    const html = show(answer({ risks: [] }));
    expect(html).toContain('data-testid="project-status-block-decided"');
    expect(html).not.toContain('data-testid="project-status-block-risk"');
  });

  it('shows the code-only timeline of decisions, and says it is the code\'s with the reason', () => {
    for (const why of PROJECT_STATUS_WHY) {
      const html = show(answer({ by: 'rules', why, decided: [], risks: [], timeline: [row(1, ['Giữ lịch ra mắt', 'Chốt gói A'], 2), row(2, ['Giảm giá'])] }));
      expect(html).toContain('data-by="rules"');
      const t = text(html);
      expect(t).toContain(catalog('en').meetings.projectStatus.byRules);
      expect(t).toContain(catalog('en').meetings.projectStatus.rulesHint);
      expect(t).toContain(catalog('en').meetings.projectStatus.why[why]);
      expect(html.match(/data-testid="project-status-timeline-row"/g)).toHaveLength(2);
      expect(html).not.toContain('data-testid="project-status-point"');
      // The still-open block is there in every answer.
      expect(html).toContain('data-testid="project-status-block-open"');
    }
    const t = text(show(answer({ by: 'rules', why: 'off', decided: [], risks: [], timeline: [row(1, ['Giữ lịch ra mắt'], 2)] })));
    expect(t).toContain('2 more not shown.');
  });

  it('says so when there is no decision, nothing is open, and when there is no meeting at all', () => {
    const noDecisions = show(answer({ by: 'rules', why: 'off', decided: [], risks: [], timeline: [], open: [] }));
    expect(noDecisions).toContain('data-testid="project-status-no-decisions"');
    expect(noDecisions).toContain('data-testid="project-status-no-open"');
    expect(noDecisions).not.toContain('data-testid="project-status-timeline-row"');
    const none = show(answer({ by: 'rules', why: null, decided: [], risks: [], timeline: [], open: [], meetings: 0, facts: 0, offered: 0 }));
    expect(none).toContain('data-testid="project-status-none"');
    expect(none).not.toContain('data-testid="project-status-no-decisions"');
    expect(text(none)).toContain(en.meetings.projectStatus.none);
  });

  it('reads in Vietnamese too', () => {
    const t = text(show(answer({ by: 'rules', why: 'off', decided: [], risks: [], timeline: [row(1, ['Giữ lịch ra mắt'])] }), 'vi'));
    expect(t).toContain(catalog('vi').meetings.projectStatus.byRules);
    expect(t).toContain(catalog('vi').meetings.projectStatus.why.off);
    expect(t).toContain(catalog('vi').meetings.projectStatus.blocks.timeline);
    expect(t).toContain('Mở cuộc họp: Họp dự án 1');
  });

  it('never shows more than the points the answer is bounded to in a block', () => {
    expect(PROJECT_STATUS_POINTS_MAX).toBe(4);
    const decided = [1, 2, 3, 4].map((n) => ({ text: `Quyết định số ${n}.`, meetings: [ref(n)], count: 1 }));
    const html = show(answer({ decided, risks: [] }));
    expect(html.match(/data-testid="project-status-point"/g)).toHaveLength(4);
  });

  it('says what was left out: a cut read, facts not sent to Vy and points that failed the checks', () => {
    const quiet = show(answer());
    for (const testId of ['project-status-cut', 'project-status-not-given', 'project-status-dropped']) expect(quiet).not.toContain(`data-testid="${testId}"`);
    const html = show(answer({ cut: true, facts: 80, offered: 60, dropped: 2 }));
    expect(html).toContain('data-testid="project-status-cut"');
    expect(html).toContain('data-testid="project-status-not-given"');
    expect(html).toContain('data-testid="project-status-dropped"');
    expect(text(html)).toContain('20 points were not sent to');
    expect(text(html)).toContain('past the first 60');
    expect(text(html)).toContain('2 points from');
  });

  it('writes a point, an open item or a meeting title as text and never as markup', () => {
    const html = show(
      answer({
        decided: [{ text: '<script>alert(1)</script>', meetings: [{ ...ref(1), title: '<img src=x onerror=alert(1)>' }], count: 1 }],
        open: [row(1, ['<b onmouseover=alert(1)>x</b>'])],
      }),
    );
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<b onmouseover');
    expect(html).toContain('&lt;script');
    expect(html).toContain('&lt;img');
  });
});

describe('MeetingProjectStatus & ProjectStatusResult DOM hardening (#10423)', () => {
  const domHarness = createScopedDomHarness(() => {
    client.current.clear();
    client.writeCall.mockReset();
    client.statusCall.mockReset();
    client.copyCall.mockReset();
  });
  const mountedRoots: Root[] = [];

  beforeEach(() => {
    vi.useRealTimers();
    domHarness.installScopedDom();
    client.current.clear();
    client.writeCall.mockReset();
    client.statusCall.mockReset();
    client.copyCall.mockReset();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    while (mountedRoots.length > 0) {
      const root = mountedRoots.pop()!;
      await act(async () => {
        root.unmount();
      });
    }
    await domHarness.teardownScopedDom();
  });

  function mount(initialNode: ReactNode, locale: 'en' | 'vi' = 'en') {
    setActiveLocale(locale);
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    mountedRoots.push(root);
    const renderNode = async (node: ReactNode = initialNode) => {
      await act(async () => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={client.current}>
              <I18nProvider>{node}</I18nProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });
    };
    const unmount = async () => {
      const idx = mountedRoots.indexOf(root);
      if (idx >= 0) mountedRoots.splice(idx, 1);
      await act(async () => {
        root.unmount();
      });
    };
    return { container, render: renderNode, unmount };
  }

  it('prevents duplicate metered Vy runs on rapid double-click, exposes live-region aria-busy, and releases lock on settle', async () => {
    client.statusCall.mockResolvedValue({
      enabled: true,
      reason: null,
      estimate: { inputTokens: 3000, outputTokens: 450, cost: '0.016' },
    });
    const first = createDeferred<ProjectStatusAnswer>();
    const second = createDeferred<ProjectStatusAnswer>();
    client.writeCall.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const view = mount(<MeetingProjectStatus projectId={id(9)} slug="acme" />);
    await view.render();

    const runBtn = view.container.querySelector('[data-testid="project-status-run"]');
    const liveRegion = view.container.querySelector('[data-testid="project-status-live"]');
    expect(runBtn).not.toBeNull();
    expect(runBtn?.className).toContain('max-md:min-h-11');
    const panelId = runBtn?.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    expect(liveRegion?.getAttribute('id')).toBe(panelId);
    expect(liveRegion?.getAttribute('aria-live')).toBe('polite');
    expect(liveRegion?.getAttribute('aria-busy')).toBe('false');

    await act(async () => {
      clickNode(runBtn);
      clickNode(runBtn);
    });
    await act(async () => {
      await flushMicrotasks();
    });

    expect(client.writeCall).toHaveBeenCalledTimes(1);
    expect(client.writeCall).toHaveBeenCalledWith({ projectId: id(9) });
    expect(view.container.querySelector('[data-testid="project-status-run"]')?.disabled).toBe(true);
    expect(view.container.querySelector('[data-testid="project-status-live"]')?.getAttribute('aria-busy')).toBe('true');
    expect(view.container.querySelector('[data-testid="project-status-live"]')?.textContent).toContain(
      catalog('en').meetings.projectStatus.running,
    );

    await act(async () => {
      first.resolve(answer());
      await flushMicrotasks();
    });

    const settledBtn = view.container.querySelector('[data-testid="project-status-run"]');
    expect(settledBtn?.disabled).toBe(false);
    expect(view.container.querySelector('[data-testid="project-status-live"]')?.getAttribute('aria-busy')).toBe('false');
    expect(view.container.querySelector('[data-testid="project-status-panel"]')).not.toBeNull();

    // After settle, a subsequent click starts a fresh run cleanly.
    await act(async () => {
      clickNode(settledBtn);
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(client.writeCall).toHaveBeenCalledTimes(2);

    await act(async () => {
      second.resolve(answer());
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="project-status-live"]')?.getAttribute('aria-busy')).toBe('false');
  });

  it('resets panel and standalone result state on cross-org slug switches even with the same projectId', async () => {
    client.statusCall.mockResolvedValue({ enabled: false, reason: 'off', estimate: null });
    client.copyCall.mockResolvedValue(true);
    const orgAAnswer = answer({
      decided: [{ text: 'Org A confidential milestone.', meetings: [ref(1)], count: 1 }],
    });
    client.writeCall.mockResolvedValueOnce(orgAAnswer);

    const view = mount(<MeetingProjectStatus projectId={id(9)} slug="org-a" />, 'vi');
    await view.render();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="project-status-run"]'));
      await flushMicrotasks();
    });
    expect(view.container.textContent).toContain('Org A confidential milestone.');
    expect(view.container.querySelector('[data-testid="project-status-meeting-link"]')?.getAttribute('href')).toContain(
      `/org-a/meetings/${id(1)}`,
    );

    // Switch org slug with the exact same projectId: Org A's panel clears immediately.
    await view.render(<MeetingProjectStatus projectId={id(9)} slug="org-b" />);
    expect(view.container.querySelector('[data-testid="project-status-panel"]')).toBeNull();
    expect(view.container.textContent).not.toContain('Org A confidential milestone.');

    // Standalone ProjectStatusResult also resets section, filter, copy status, and link slugs when slug changes with the same answer reference.
    const sharedAnswer = answer();
    await view.render(<ProjectStatusResult slug="org-a" answer={sharedAnswer} />);
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="project-status-section-risk"]'));
      setFieldValue(view.container.querySelector('[data-testid="project-status-filter"]')!, 'vat lieu');
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="project-status-copy"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="project-status-section-risk"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(view.container.querySelector('[data-testid="project-status-filter"]')?.value).toBe('vat lieu');
    expect(view.container.querySelector('[data-testid="project-status-copy-status"]')?.textContent).toBe(
      viMessages.meetings.projectStatus.copiedReportStatus,
    );

    await view.render(<ProjectStatusResult slug="org-b" answer={sharedAnswer} />);
    expect(view.container.querySelector('[data-testid="project-status-section-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(view.container.querySelector('[data-testid="project-status-filter"]')?.value).toBe('');
    expect(view.container.querySelector('[data-testid="project-status-copy-status"]')?.textContent).toBe('');
    expect(view.container.querySelector('[data-testid="project-status-meeting-link"]')?.getAttribute('href')).toContain(
      `/org-b/meetings/${id(1)}`,
    );
  });

  it('ignores stale in-flight completions after org switch, project switch, A -> B -> A round-trip, or unmount', async () => {
    client.statusCall.mockResolvedValue({ enabled: true, reason: null, estimate: null });
    const orgAInFlight = createDeferred<ProjectStatusAnswer>();
    const orgBInFlight = createDeferred<ProjectStatusAnswer>();
    const project1InFlight = createDeferred<ProjectStatusAnswer>();
    const unmountInFlight = createDeferred<ProjectStatusAnswer>();
    client.writeCall
      .mockReturnValueOnce(orgAInFlight.promise)
      .mockReturnValueOnce(orgBInFlight.promise)
      .mockReturnValueOnce(project1InFlight.promise)
      .mockReturnValueOnce(unmountInFlight.promise);

    const view = mount(<MeetingProjectStatus projectId={id(9)} slug="org-a" />);
    await view.render();

    // Start in-flight run on org-a, switch to org-b, start run on org-b, switch back to org-a.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="project-status-run"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="project-status-run"]')?.disabled).toBe(true);

    await view.render(<MeetingProjectStatus projectId={id(9)} slug="org-b" />);
    expect(view.container.querySelector('[data-testid="project-status-run"]')?.disabled).toBe(false);

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="project-status-run"]'));
      await flushMicrotasks();
    });
    await view.render(<MeetingProjectStatus projectId={id(9)} slug="org-a" />);

    const invalidateSpy = vi.spyOn(client.current, 'invalidateQueries');
    await act(async () => {
      orgAInFlight.resolve(answer({ decided: [{ text: 'Stale org-a epoch leak.', meetings: [ref(1)], count: 1 }] }));
      orgBInFlight.resolve(answer({ decided: [{ text: 'Late org-b leak.', meetings: [ref(2)], count: 1 }] }));
      await flushMicrotasks();
    });

    expect(view.container.querySelector('[data-testid="project-status-panel"]')).toBeNull();
    expect(view.container.textContent).not.toContain('Stale org-a epoch leak.');
    expect(view.container.textContent).not.toContain('Late org-b leak.');
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Start in-flight run on project 9, switch to project 10 on same org before it settles.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="project-status-run"]'));
      await flushMicrotasks();
    });
    await view.render(<MeetingProjectStatus projectId={id(10)} slug="org-a" />);
    await act(async () => {
      project1InFlight.resolve(answer({ decided: [{ text: 'Project 9 stale leak.', meetings: [ref(3)], count: 1 }] }));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="project-status-panel"]')).toBeNull();
    expect(view.container.textContent).not.toContain('Project 9 stale leak.');
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Start in-flight run and unmount before rejection: no state update or status invalidation occurs.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="project-status-run"]'));
      await flushMicrotasks();
    });
    await view.unmount();

    await act(async () => {
      unmountInFlight.reject(new Error('Late failure after unmount'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('invalidates strictly projectStatus.status on settle (success and error) to refresh estimate and AI status', async () => {
    let statusCalls = 0;
    client.statusCall.mockImplementation(async () => {
      statusCalls += 1;
      if (statusCalls === 1) {
        return { enabled: true, reason: null, estimate: { inputTokens: 3000, outputTokens: 450, cost: '0.016' } };
      }
      return { enabled: false, reason: 'budget', estimate: null };
    });

    client.writeCall
      .mockResolvedValueOnce(answer())
      .mockRejectedValueOnce(new Error('Vy budget exhausted'));

    const invalidateSpy = vi.spyOn(client.current, 'invalidateQueries');
    const view = mount(<MeetingProjectStatus projectId={id(9)} slug="acme" />);
    await view.render();

    expect(view.container.querySelector('[data-testid="project-status-estimate"]')).not.toBeNull();

    // Run 1 succeeds -> invalidates only projectStatus.status -> estimate disappears once budget is spent.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="project-status-run"]'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'projectStatus', 'status'] });
    expect(statusCalls).toBe(2);
    expect(view.container.querySelector('[data-testid="project-status-estimate"]')).toBeNull();

    // Run 2 fails -> still invalidates only projectStatus.status, renders error, and releases lock.
    invalidateSpy.mockClear();
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="project-status-run"]'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'projectStatus', 'status'] });
    expect(statusCalls).toBe(3);
    expect(view.container.querySelector('[data-testid="project-status-live"]')?.getAttribute('aria-busy')).toBe('false');
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain('Vy budget exhausted');
    expect(view.container.querySelector('[data-testid="project-status-run"]')?.disabled).toBe(false);
  });

  it('resets stale copy feedback on section switch, filter change, clear, Escape, and reset, and guards empty report copy', async () => {
    client.copyCall.mockResolvedValue(true);

    const view = mount(<ProjectStatusResult slug="acme" answer={answer()} />, 'vi');
    await view.render();

    // Copy initial report -> shows copied status.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="project-status-copy"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="project-status-copy-status"]')?.textContent).toBe(
      viMessages.meetings.projectStatus.copiedReportStatus,
    );

    // Changing section pill clears stale copy status.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="project-status-section-risk"]'));
    });
    expect(view.container.querySelector('[data-testid="project-status-copy-status"]')?.textContent).toBe('');

    // Copy risk section, then type filter query -> clears copy status.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="project-status-copy"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="project-status-copy-status"]')?.textContent).toBe(
      viMessages.meetings.projectStatus.copiedReportStatus,
    );
    const filterInput = view.container.querySelector('[data-testid="project-status-filter"]')!;
    await act(async () => {
      setFieldValue(filterInput, 'vat lieu');
    });
    expect(view.container.querySelector('[data-testid="project-status-copy-status"]')?.textContent).toBe('');

    // Copy filtered risk, then click filter Clear button -> clears copy status.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="project-status-copy"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="project-status-copy-status"]')?.textContent).toBe(
      viMessages.meetings.projectStatus.copiedReportStatus,
    );
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="project-status-filter-clear"]'));
    });
    expect(view.container.querySelector('[data-testid="project-status-copy-status"]')?.textContent).toBe('');

    // Filter, copy, then press Escape (non-composing) -> clears copy status.
    await act(async () => {
      setFieldValue(filterInput, 'vat lieu');
    });
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="project-status-copy"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="project-status-copy-status"]')?.textContent).toBe(
      viMessages.meetings.projectStatus.copiedReportStatus,
    );
    await act(async () => {
      filterInput.dispatchEvent({ type: 'keydown', key: 'Escape', isComposing: false, bubbles: true, cancelable: true });
    });
    expect(view.container.querySelector('[data-testid="project-status-copy-status"]')?.textContent).toBe('');

    // Empty-filter state disables copy and defensive guard prevents copy even if disabled attribute is bypassed.
    client.copyCall.mockClear();
    await act(async () => {
      setFieldValue(filterInput, 'khong khop muc nao');
    });
    const emptyCopyBtn = view.container.querySelector('[data-testid="project-status-copy"]')!;
    expect(emptyCopyBtn.disabled).toBe(true);
    await act(async () => {
      emptyCopyBtn.disabled = false;
      clickNode(emptyCopyBtn);
      await flushMicrotasks();
    });
    expect(client.copyCall).not.toHaveBeenCalled();

    // Filter Reset button clears query, restores All section, and ensures copy status stays cleared.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="project-status-filter-reset"]'));
    });
    expect(view.container.querySelector('[data-testid="project-status-section-all"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(view.container.querySelector('[data-testid="project-status-filter"]')?.value).toBe('');
    expect(view.container.querySelector('[data-testid="project-status-copy-status"]')?.textContent).toBe('');

    // Rules mode (AI off): switching section also clears stale copy confirmation.
    const rulesAnswer = answer({
      by: 'rules',
      why: 'off',
      decided: [],
      risks: [],
      timeline: [row(1, ['Giữ lịch ra mắt'], 0)],
    });
    await view.render(<ProjectStatusResult slug="acme" answer={rulesAnswer} />);
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="project-status-copy"]'));
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="project-status-copy-status"]')?.textContent).toBe(
      viMessages.meetings.projectStatus.copiedReportStatus,
    );
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="project-status-section-timeline"]'));
    });
    expect(view.container.querySelector('[data-testid="project-status-copy-status"]')?.textContent).toBe('');
  });
});
