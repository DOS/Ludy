// SPDX-License-Identifier: AGPL-3.0-only
// Server-rendered and mounted DOM tests for the check of published minutes before they are shared (#9049, #10320):
//   - the section shows only for the recorder of a meeting with published minutes, with AI on; otherwise nothing, and the share tabs work as before
//   - the flagged lines show the published text with a fixed label, "nothing found" says it is not a clearance, and a failed check says it could not check
//   - synchronous metered-Vy lock, org/meeting epoch fencing, scoped status invalidation, copy lock/filter hygiene, and WCAG 2.2 AA ARIA live regions
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShareCheckAnswer, ShareCheckStatus } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import { type FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const rpcState = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  org: 'org-a' as string | null,
  writeCall: vi.fn<(input: { meetingId: string }) => Promise<ShareCheckAnswer>>(),
  copyCall: vi.fn<(text: string) => Promise<boolean>>(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcState.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const key = opts?.input !== undefined ? [...path, opts.input] : path;
            return {
              queryKey: key,
              queryFn: () => {
                const cached = rpcState.client.getQueryData(key);
                if (cached !== undefined) return Promise.resolve(cached);
                return Promise.reject(new Error('not fetched'));
              },
            };
          };
        }
        if (prop === 'key') {
          return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        }
        if (prop === 'call') {
          const route = path.join('.');
          if (route === 'meetings.shareCheck.write') return rpcState.writeCall;
          return () => Promise.reject(new Error(`unexpected rpc call: ${route}`));
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: rpcState.client,
    getCurrentOrg: () => rpcState.org,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('../src/lib/meeting-delivery-workbench.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/meeting-delivery-workbench.ts')>();
  return {
    ...actual,
    copyDeliveryText: (text: string) => rpcState.copyCall(text),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingShareCheck, ShareCheckBody, shareCheckRunCodeOf } = await import('../src/components/meeting-share-check.tsx');

const escaped = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

const status = (over: Partial<ShareCheckStatus> = {}): ShareCheckStatus => ({
  meetingId: 'm1',
  ready: true,
  notReadyReason: null,
  lines: 5,
  skipped: 0,
  more: false,
  available: true,
  reason: null,
  estimate: { inputTokens: 2000, outputTokens: 120, cost: '0.0042' },
  ...over,
});

const answer = (over: Partial<ShareCheckAnswer> = {}): ShareCheckAnswer => ({
  state: 'checked',
  errorCode: null,
  flags: [],
  checked: 5,
  skipped: 0,
  more: false,
  ...over,
});

const statusKeyOf = (meetingId: string) => ['meetings', 'shareCheck', 'status', { meetingId }] as const;

function renderSection(data: ShareCheckStatus | null, locale: 'en' | 'vi' = 'en') {
  if (data) rpcState.client.setQueryData(statusKeyOf(data.meetingId), data);
  else rpcState.client.removeQueries({ queryKey: statusKeyOf('m1') });
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={rpcState.client}>
      <I18nProvider>
        <MeetingShareCheck meetingId="m1" />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

function renderBody(over: { status?: ShareCheckStatus; answer?: ShareCheckAnswer; running?: boolean; error?: string | null } = {}, locale: 'en' | 'vi' = 'en') {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <ShareCheckBody status={over.status ?? status()} answer={over.answer} running={over.running ?? false} error={over.error ?? null} onRun={() => undefined} />
    </I18nProvider>,
  );
}

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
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

function httpError(statusCode: number, code: string, message: string): Error & { status: number; code: string } {
  return Object.assign(new Error(message), { status: statusCode, code });
}

describe('MeetingShareCheck section (#9049)', () => {
  it('shows only for the recorder of published minutes with AI on, and nothing otherwise', () => {
    expect(renderSection(null)).toBe('');
    for (const notReadyReason of ['not_recorder', 'not_published', 'empty'] as const) {
      expect(renderSection(status({ ready: false, notReadyReason, lines: 0, available: false })), notReadyReason).toBe('');
    }
    for (const reason of ['off', 'forbidden', 'paused', 'budget'] as const) {
      expect(renderSection(status({ available: false, reason, estimate: null })), reason).toBe('');
    }
    const html = renderSection(status());
    expect(html).toContain('data-testid="meeting-share-check"');
    expect(html).toContain('aria-labelledby=');
    expect(html).not.toContain(`aria-label="${escaped(en.meetings.shareCheck.title)}"`);
    expect(html).toContain(escaped(en.meetings.shareCheck.title));
    expect(html).toContain(en.meetings.shareCheck.run);
    expect(renderSection(status(), 'vi')).toContain(viMessages.meetings.shareCheck.title);
  });
});

describe('ShareCheckBody (#9049)', () => {
  it('before a click shows what will be read, the button and the estimate, and no result', () => {
    const html = renderBody({ status: status({ skipped: 2, more: true }) });
    expect(html).toContain('data-testid="share-check-lines"');
    expect(html).toContain('data-testid="share-check-skipped"');
    expect(html).toContain('data-testid="share-check-more"');
    expect(html).toContain('data-testid="share-check-run"');
    expect(html).toContain('data-testid="share-check-estimate"');
    // What is not checked is said before the click: the meeting title, the owners and the due dates still show on the public link and in the email.
    expect(html).toContain('data-testid="share-check-not-checked"');
    expect(html).toContain('not checked');
    for (const absent of ['share-check-flags', 'share-check-none', 'share-check-failed']) expect(html).not.toContain(`data-testid="${absent}"`);
    expect(renderBody({ status: status({ skipped: 0, more: false }) })).not.toContain('data-testid="share-check-skipped"');
  });

  it('shows each flagged line as the published text with its number, its kind and the fixed label of its category', () => {
    const html = renderBody({
      answer: answer({
        flags: [
          { n: 2, kind: 'decision', text: 'Giảm giá 20% cho khách B', category: 'internal_price' },
          { n: 4, kind: 'item', text: 'Nhắc Lan về việc đi trễ', category: 'about_person' },
        ],
      }),
    });
    expect(html).toContain('data-testid="share-check-flags"');
    expect(html.match(/data-testid="share-check-flag"/g)).toHaveLength(2);
    expect(html).toContain('Giảm giá 20% cho khách B');
    expect(html).toContain(escaped(en.meetings.shareCheck.categories.internal_price));
    expect(html).toContain(escaped(en.meetings.shareCheck.categories.about_person));
    expect(html).toContain(escaped(en.meetings.shareCheck.kinds.decision));
    expect(html).toContain('data-testid="share-check-note"');
    expect(html).toContain(en.meetings.shareCheck.again);
    expect(html).not.toContain(en.meetings.shareCheck.run);
    // The labels name the line: none of them judges the person.
    expect(en.meetings.shareCheck.categories.about_person).toBe('Remark about a specific person');
    expect(viMessages.meetings.shareCheck.categories.about_person).toBe('Nhận xét về một người cụ thể');
  });

  it('says that nothing found is not a clearance', () => {
    const html = renderBody({ answer: answer() });
    expect(html).toContain('data-testid="share-check-none"');
    expect(html).toContain('Read the minutes yourself before you share them');
    expect(html).not.toContain('data-testid="share-check-flags"');
    expect(renderBody({ answer: answer() }, 'vi')).toContain('vẫn nên tự đọc lại biên bản');
  });

  it('says it could not check, and never "nothing found", when the check failed', () => {
    const html = renderBody({ answer: answer({ state: 'failed', errorCode: 'SHARE_CHECK_UNPARSABLE', checked: 5 }) });
    expect(html).toContain('data-testid="share-check-failed"');
    expect(html).toContain('could not check the minutes');
    expect(html).toContain('data-testid="share-check-code"');
    expect(html).toContain('did not have the expected form');
    expect(html).not.toContain('data-testid="share-check-none"');
    expect(html).not.toContain('data-testid="share-check-flags"');
    expect(renderBody({ answer: answer({ state: 'failed', errorCode: 'SOMETHING_ELSE' }) })).toContain('data-testid="share-check-code"');
  });

  it('shows a running state and a refusal of the command', () => {
    expect(renderBody({ running: true })).toContain('is reading');
    expect(renderBody({ error: 'Only the meeting recorder can check the minutes before sharing them' })).toContain('Only the meeting recorder can check');
  });

  it('maps a run code to a message and anything else to the default', () => {
    expect(shareCheckRunCodeOf('SHARE_CHECK_TIMEOUT')).toBe('SHARE_CHECK_TIMEOUT');
    expect(shareCheckRunCodeOf('AI_BUDGET_EXHAUSTED')).toBe('AI_BUDGET_EXHAUSTED');
    expect(shareCheckRunCodeOf('SOMETHING_ELSE')).toBe('default');
    expect(shareCheckRunCodeOf(null)).toBe('default');
  });
});

describe('MeetingShareCheck & ShareCheckBody DOM hardening (#10320)', () => {
  const domHarness = createScopedDomHarness(() => {
    rpcState.client.clear();
    rpcState.writeCall.mockReset();
    rpcState.copyCall.mockReset();
    rpcState.org = 'org-a';
  });
  const mountedRoots: Root[] = [];

  beforeEach(() => {
    vi.useRealTimers();
    domHarness.installScopedDom();
    rpcState.client.clear();
    rpcState.writeCall.mockReset();
    rpcState.copyCall.mockReset();
    rpcState.org = 'org-a';
    setActiveLocale('en');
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

  function mount(initialNode: ReactNode) {
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    mountedRoots.push(root);
    const render = async (node: ReactNode = initialNode) => {
      await act(async () => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={rpcState.client}>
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
    return { container, render, unmount };
  }

  it('prevents duplicate metered Vy calls on rapid double-click until settled', async () => {
    rpcState.client.setQueryData(statusKeyOf('m1'), status({ meetingId: 'm1' }));
    const first = createDeferred<ShareCheckAnswer>();
    const second = createDeferred<ShareCheckAnswer>();
    rpcState.writeCall.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const view = mount(<MeetingShareCheck meetingId="m1" />);
    await view.render();

    const runBtn = view.container.querySelector('[data-testid="share-check-run"]');
    expect(runBtn).not.toBeNull();
    await act(async () => {
      clickNode(runBtn);
      clickNode(runBtn);
    });
    await act(async () => {
      await flushMicrotasks();
    });

    expect(rpcState.writeCall).toHaveBeenCalledTimes(1);
    expect(rpcState.writeCall).toHaveBeenCalledWith({ meetingId: 'm1' });
    expect(view.container.querySelector('[data-testid="share-check-run"]')?.disabled).toBe(true);
    expect(view.container.querySelector('[data-testid="share-check-status"]')?.textContent).toContain('is reading');

    await act(async () => {
      first.resolve(answer());
      await flushMicrotasks();
    });

    expect(view.container.querySelector('[data-testid="share-check-none"]')).not.toBeNull();
    const rerunBtn = view.container.querySelector('[data-testid="share-check-run"]');
    expect(rerunBtn?.disabled).toBe(false);

    await act(async () => {
      clickNode(rerunBtn);
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(rpcState.writeCall).toHaveBeenCalledTimes(2);

    await act(async () => {
      second.resolve(answer());
      await flushMicrotasks();
    });
  });

  it('fences stale responses across meeting switches and A -> B -> A round-trips', async () => {
    rpcState.client.setQueryData(statusKeyOf('m1'), status({ meetingId: 'm1' }));
    rpcState.client.setQueryData(statusKeyOf('m2'), status({ meetingId: 'm2' }));
    const reqM1 = createDeferred<ShareCheckAnswer>();
    const reqM2 = createDeferred<ShareCheckAnswer>();
    rpcState.writeCall.mockReturnValueOnce(reqM1.promise).mockReturnValueOnce(reqM2.promise);

    const view = mount(<MeetingShareCheck meetingId="m1" />);
    await view.render();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="share-check-run"]'));
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(rpcState.writeCall).toHaveBeenCalledTimes(1);

    // Switch to m2 mid-request: running state clears immediately and m2 can start its own run.
    await view.render(<MeetingShareCheck meetingId="m2" />);
    const m2RunBtn = view.container.querySelector('[data-testid="share-check-run"]');
    expect(m2RunBtn?.disabled).toBe(false);
    expect(view.container.querySelector('[data-testid="share-check-status"]')?.textContent).toBe('');

    await act(async () => {
      clickNode(m2RunBtn);
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(rpcState.writeCall).toHaveBeenCalledTimes(2);
    expect(rpcState.writeCall).toHaveBeenLastCalledWith({ meetingId: 'm2' });

    // Switch back to m1 while reqM1 is still in flight; then resolve both stale requests.
    await view.render(<MeetingShareCheck meetingId="m1" />);
    await act(async () => {
      reqM1.resolve(
        answer({
          flags: [{ n: 1, kind: 'decision', text: 'Stale m1 secret', category: 'internal_price' }],
        }),
      );
      reqM2.resolve(
        answer({
          flags: [{ n: 2, kind: 'item', text: 'Stale m2 secret', category: 'about_person' }],
        }),
      );
      await flushMicrotasks();
    });

    expect(view.container.querySelector('[data-testid="share-check-flags"]')).toBeNull();
    expect(view.container.textContent).not.toContain('Stale m1 secret');
    expect(view.container.textContent).not.toContain('Stale m2 secret');
  });

  it('discards stale answers, errors, and status invalidations after org switch or unmount', async () => {
    rpcState.client.setQueryData(statusKeyOf('m1'), status({ meetingId: 'm1' }));
    const invalidateSpy = vi.spyOn(rpcState.client, 'invalidateQueries');
    const orgARun = createDeferred<ShareCheckAnswer>();
    const unmountRun = createDeferred<ShareCheckAnswer>();
    rpcState.writeCall.mockReturnValueOnce(orgARun.promise).mockReturnValueOnce(unmountRun.promise);

    const view = mount(<MeetingShareCheck meetingId="m1" />);
    await view.render();

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="share-check-run"]'));
    });
    await act(async () => {
      await flushMicrotasks();
    });

    // Switch org while request is still pending and rerender.
    rpcState.org = 'org-b';
    await view.render(<MeetingShareCheck meetingId="m1" />);

    await act(async () => {
      orgARun.resolve(answer({ state: 'failed', errorCode: 'AI_BUDGET_EXHAUSTED' }));
      await flushMicrotasks();
    });

    expect(view.container.querySelector('[data-testid="share-check-failed"]')).toBeNull();
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Start a run in org-b and unmount before it rejects with a terminal 403.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="share-check-run"]'));
    });
    await act(async () => {
      await flushMicrotasks();
    });
    await view.unmount();

    await act(async () => {
      unmountRun.reject(httpError(403, 'FORBIDDEN', 'Only the meeting recorder can check'));
      await flushMicrotasks();
    });
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('invalidates only the target meeting status key on terminal failed answer codes and terminal 4xx errors', async () => {
    const invalidateSpy = vi.spyOn(rpcState.client, 'invalidateQueries');

    for (const errorCode of ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'SHARE_CHECK_EMPTY'] as const) {
      invalidateSpy.mockClear();
      rpcState.writeCall.mockReset();
      rpcState.client.setQueryData(statusKeyOf('m1'), status({ meetingId: 'm1' }));
      rpcState.client.setQueryData(statusKeyOf('m2'), status({ meetingId: 'm2' }));
      rpcState.writeCall.mockResolvedValueOnce(answer({ state: 'failed', errorCode }));

      const view = mount(<MeetingShareCheck meetingId="m1" />);
      await view.render();
      await act(async () => {
        clickNode(view.container.querySelector('[data-testid="share-check-run"]'));
      });
      await act(async () => {
        await flushMicrotasks();
      });

      expect(invalidateSpy).toHaveBeenCalledTimes(1);
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'shareCheck', 'status', { meetingId: 'm1' }] });
      await view.unmount();
    }

    // Non-terminal failed answer code must NOT invalidate the 5-minute READ_ONCE status cache.
    invalidateSpy.mockClear();
    rpcState.writeCall.mockReset();
    rpcState.client.setQueryData(statusKeyOf('m1'), status({ meetingId: 'm1' }));
    rpcState.writeCall.mockResolvedValueOnce(answer({ state: 'failed', errorCode: 'SHARE_CHECK_TIMEOUT' }));
    {
      const view = mount(<MeetingShareCheck meetingId="m1" />);
      await view.render();
      await act(async () => {
        clickNode(view.container.querySelector('[data-testid="share-check-run"]'));
      });
      await act(async () => {
        await flushMicrotasks();
      });
      expect(invalidateSpy).not.toHaveBeenCalled();
      await view.unmount();
    }

    // Terminal thrown HTTP 403/404/409/422 errors invalidate only m1's status key.
    for (const [httpStatus, code] of [
      [403, 'FORBIDDEN'],
      [404, 'NOT_FOUND'],
      [409, 'CONFLICT'],
      [422, 'SHARE_CHECK_NOT_PUBLISHED'],
    ] as const) {
      invalidateSpy.mockClear();
      rpcState.writeCall.mockReset();
      rpcState.client.setQueryData(statusKeyOf('m1'), status({ meetingId: 'm1' }));
      rpcState.writeCall.mockRejectedValueOnce(httpError(httpStatus, code, `Refused ${httpStatus}`));

      const view = mount(<MeetingShareCheck meetingId="m1" />);
      await view.render();
      await act(async () => {
        clickNode(view.container.querySelector('[data-testid="share-check-run"]'));
      });
      await act(async () => {
        await flushMicrotasks();
      });

      expect(invalidateSpy).toHaveBeenCalledTimes(1);
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['meetings', 'shareCheck', 'status', { meetingId: 'm1' }] });
      const alert = view.container.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain(`Refused ${httpStatus}`);
      expect(alert?.closest('[aria-live]')).toBeNull();
      await view.unmount();
    }

    // Transient 429 busy refusal must NOT invalidate status cache.
    invalidateSpy.mockClear();
    rpcState.writeCall.mockReset();
    rpcState.client.setQueryData(statusKeyOf('m1'), status({ meetingId: 'm1' }));
    rpcState.writeCall.mockRejectedValueOnce(httpError(429, 'SHARE_CHECK_BUSY', 'Vy is busy'));
    {
      const view = mount(<MeetingShareCheck meetingId="m1" />);
      await view.render();
      await act(async () => {
        clickNode(view.container.querySelector('[data-testid="share-check-run"]'));
      });
      await act(async () => {
        await flushMicrotasks();
      });
      expect(invalidateSpy).not.toHaveBeenCalled();
      await view.unmount();
    }
  });

  it('serializes concurrent copy clicks and clears stale copy status when switching category filters', async () => {
    const firstCopy = createDeferred<boolean>();
    const secondCopy = createDeferred<boolean>();
    rpcState.copyCall.mockReturnValueOnce(firstCopy.promise).mockReturnValueOnce(secondCopy.promise);

    const flaggedAnswer = answer({
      flags: [
        { n: 2, kind: 'decision', text: 'Internal discount 20%', category: 'internal_price' },
        { n: 4, kind: 'item', text: 'Private HR follow-up', category: 'about_person' },
      ],
    });

    const view = mount(
      <ShareCheckBody status={status({ meetingId: 'm1' })} answer={flaggedAnswer} running={false} error={null} onRun={() => undefined} />,
    );
    await view.render();

    const copyBtn = view.container.querySelector('[data-testid="share-check-copy"]');
    await act(async () => {
      clickNode(copyBtn);
      clickNode(copyBtn);
    });
    await act(async () => {
      await flushMicrotasks();
    });

    expect(rpcState.copyCall).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector('[data-testid="share-check-copy"]')?.disabled).toBe(true);

    await act(async () => {
      firstCopy.resolve(true);
      await flushMicrotasks();
    });

    expect(view.container.querySelector('[data-testid="share-check-copy"]')?.disabled).toBe(false);
    expect(view.container.querySelector('[data-testid="share-check-copy-status"]')?.textContent).toBe(en.meetings.shareCheck.workbench.copied);

    // Switching category filter immediately clears the previous "Copied" status.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="share-check-filter-internal_price"]'));
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="share-check-copy-status"]')?.textContent).toBe('');
    expect(view.container.querySelectorAll('[data-testid="share-check-flag"]')).toHaveLength(1);

    // Start a copy on the filtered view, switch back to All before it settles, then resolve: stale copy result is ignored.
    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="share-check-copy"]'));
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(rpcState.copyCall).toHaveBeenCalledTimes(2);
    expect(view.container.querySelector('[data-testid="share-check-copy"]')?.disabled).toBe(true);

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="share-check-filter-all"]'));
    });
    await act(async () => {
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="share-check-copy"]')?.disabled).toBe(false);

    await act(async () => {
      secondCopy.resolve(true);
      await flushMicrotasks();
    });
    expect(view.container.querySelector('[data-testid="share-check-copy-status"]')?.textContent).toBe('');
  });

  it('keeps interactive controls and flag list outside aria-live, links section heading via useId, and renders duplicate line numbers without key collisions', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    rpcState.client.setQueryData(statusKeyOf('m1'), status({ meetingId: 'm1' }));
    rpcState.writeCall.mockResolvedValueOnce(
      answer({
        flags: [
          { n: 2, kind: 'decision', text: 'Internal margin 15%', category: 'internal_price' },
          { n: 2, kind: 'decision', text: 'Remark about staff member', category: 'about_person' },
          { n: 2, kind: 'decision', text: 'Second internal margin detail', category: 'internal_price' },
        ],
      }),
    );

    const view = mount(<MeetingShareCheck meetingId="m1" />);
    await view.render();

    const section = view.container.querySelector('[data-testid="meeting-share-check"]');
    const heading = section?.querySelector('h3');
    expect(section).not.toBeNull();
    expect(heading).not.toBeNull();
    expect(section?.getAttribute('aria-label')).toBeNull();
    expect(heading?.id).toBeTruthy();
    expect(section?.getAttribute('aria-labelledby')).toBe(heading?.id);

    await act(async () => {
      clickNode(view.container.querySelector('[data-testid="share-check-run"]'));
    });
    await act(async () => {
      await flushMicrotasks();
    });

    const liveStatus = view.container.querySelector('[data-testid="share-check-status"]');
    expect(liveStatus?.getAttribute('role')).toBe('status');
    expect(liveStatus?.getAttribute('aria-live')).toBe('polite');
    expect(liveStatus?.textContent).toContain('3');

    const copyBtn = view.container.querySelector('[data-testid="share-check-copy"]');
    const filterGroup = view.container.querySelector('[data-testid="share-check-filters"]');
    const flagList = view.container.querySelector('ul');
    const flagItems = view.container.querySelectorAll('[data-testid="share-check-flag"]');

    expect(copyBtn?.closest('[aria-live]')).toBeNull();
    expect(copyBtn?.closest('[role="status"]')).toBeNull();
    expect(filterGroup?.closest('[aria-live]')).toBeNull();
    expect(filterGroup?.closest('[role="status"]')).toBeNull();
    expect(flagList?.closest('[aria-live]')).toBeNull();
    expect(flagList?.closest('[role="status"]')).toBeNull();
    expect(flagItems).toHaveLength(3);

    const keyWarnings = consoleErrorSpy.mock.calls.filter((args) =>
      args.some((arg) => typeof arg === 'string' && arg.toLowerCase().includes('same key')),
    );
    expect(keyWarnings).toHaveLength(0);
  });
});
