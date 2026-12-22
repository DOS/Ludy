// SPDX-License-Identifier: AGPL-3.0-only
// MeetingProcedure hardening (#11709): the workspace and cache fence around the run and the save, the reset when access goes away, error codes and statuses read through wrappers, the status read again after
// a terminal failure, display text hygiene, unusable cites, the one-copy lock, and the form, heading and slug guards.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcedureAnswer, ProcedureSaved } from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const rpc = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  currentOrg: 'acme' as string | null,
  // What the server answers when the status is read again; null: what is cached.
  nextStatus: null as { meetingId: string; enabled: boolean; reason: string | null } | null,
  propose: vi.fn<(input: { meetingId: string }) => Promise<ProcedureAnswer>>(),
  save: vi.fn<(input: { meetingId: string; runId: string }) => Promise<ProcedureSaved>>(),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to: _to, params, search: _search, ...rest }: { children?: ReactNode; to?: string; params?: { slug?: string }; search?: unknown }) => (
    <a data-slug={params?.slug ?? ''} {...(rest as object)}>
      {children}
    </a>
  ),
}));

vi.mock('../src/components/meeting-sop-handoff.tsx', () => ({
  MeetingSopVyDialogHost: ({ slug }: { slug: string }) => <div data-testid="mock-sop-host" data-slug={slug} />,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpc.client = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => {
              if (rpc.nextStatus !== null) return Promise.resolve(rpc.nextStatus);
              const cached = rpc.client.getQueryData(path);
              return cached === undefined ? Promise.reject(new Error('not fetched')) : Promise.resolve(cached);
            },
          });
        }
        if (prop === 'key') return () => path;
        if (prop === 'call') {
          const route = path.join('.');
          if (route === 'meetings.procedure.propose') return rpc.propose;
          if (route === 'meetings.procedure.save') return rpc.save;
          return () => Promise.reject(new Error(`unexpected rpc call: ${route}`));
        }
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: rpc.client, errorMessage: String, getCurrentOrg: () => rpc.currentOrg };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingProcedure, ProcedureResult, isTerminalProcedureError, procedureErrorCodeOf, procedureOutOfTalkOrder, safeProcedureSlug, sanitizeProcedureText } = await import(
  '../src/components/meeting-procedure.tsx'
);

const M1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4b01';
const RUN = '11111111-1111-4111-8111-111111111111';
const SAVED: ProcedureSaved = { meetingId: M1, noteId: '22222222-2222-4222-8222-222222222222', revision: 1 };
const STATUS_KEY = ['meetings', 'procedure', 'status'];
const PROPOSAL = {
  title: 'Quy trình báo giá',
  steps: [
    { text: 'Gửi bảng giá.', who: 'Nam', cites: [10] },
    { text: 'Chờ xác nhận.', who: 'Lan', cites: [20] },
  ],
};
const answer = (over: Partial<ProcedureAnswer> = {}): ProcedureAnswer => ({ runId: RUN, proposal: PROPOSAL, reason: null, errorCode: null, dropped: 0, ...over });
const failed = (errorCode: string): ProcedureAnswer => answer({ runId: null, proposal: null, reason: 'failed', errorCode });

function clickNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}
async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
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
const throwing = (key: string): object =>
  Object.defineProperty({}, key, {
    enumerable: true,
    get: () => {
      throw new Error('getter');
    },
  });

describe('procedure helpers (#11709)', () => {
  it('reads an error code through data and cause, trims it, and survives a throwing getter', () => {
    expect(procedureErrorCodeOf({ code: ' PROCEDURE_STALE ' })).toBe('PROCEDURE_STALE');
    expect(procedureErrorCodeOf({ data: { code: 'PROCEDURE_STALE' } })).toBe('PROCEDURE_STALE');
    expect(procedureErrorCodeOf(new Error('x', { cause: { code: 'PROCEDURE_RESULT_GONE' } }))).toBe('PROCEDURE_RESULT_GONE');
    expect(procedureErrorCodeOf(new Error('x', { cause: { data: { code: 'PROCEDURE_RESULT_INVALID' } } }))).toBe('PROCEDURE_RESULT_INVALID');
    expect(procedureErrorCodeOf(Object.assign(throwing('code'), { data: { code: 'PROCEDURE_STALE' } }))).toBe('PROCEDURE_STALE');
    expect(procedureErrorCodeOf(throwing('cause'))).toBeNull();
    expect(procedureErrorCodeOf({ code: '  ' })).toBeNull();
    expect(procedureErrorCodeOf({ code: 409 })).toBeNull();
    // A wrapper's general code does not hide the one the card acts on; two unknown codes give the outermost.
    expect(procedureErrorCodeOf({ code: 'INTERNAL_SERVER_ERROR', data: { code: 'PROCEDURE_STALE' } })).toBe('PROCEDURE_STALE');
    expect(procedureErrorCodeOf({ code: 'OUTER', data: { code: 'INNER' } })).toBe('OUTER');
  });

  it('tells a terminal failure by its status or its code, wherever it is carried', () => {
    for (const status of [403, 404, 409, 422]) expect(isTerminalProcedureError({ status })).toBe(true);
    for (const code of ['FORBIDDEN', 'VY_NOT_ALLOWED', 'NOT_FOUND', 'AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'PROCEDURE_NO_TRANSCRIPT', 'PROCEDURE_OFF']) {
      expect(isTerminalProcedureError({ cause: { data: { code } } })).toBe(true);
    }
    expect(isTerminalProcedureError({ cause: { status: 403 } })).toBe(true);
    expect(isTerminalProcedureError({ status: 503, code: 'PROCEDURE_TIMEOUT' })).toBe(false);
    expect(isTerminalProcedureError(new Error('network'))).toBe(false);
    expect(isTerminalProcedureError(null)).toBe(false);
  });

  it('compares the earliest usable cite and ignores NaN, infinite and negative ones', () => {
    expect(procedureOutOfTalkOrder([{ cites: [Number.NaN, 300] }, { cites: [10] }])).toBe(true);
    expect(procedureOutOfTalkOrder([{ cites: [30] }, { cites: [-5, 40] }])).toBe(false);
    expect(procedureOutOfTalkOrder([{ cites: [30] }, { cites: [Number.NEGATIVE_INFINITY] }])).toBe(false);
    // Far more cites than a spread call can take.
    expect(procedureOutOfTalkOrder([{ cites: Array.from({ length: 300_000 }, () => 7) }, { cites: [6] }])).toBe(true);
  });

  it('strips what is not seen from the display text, keeps markup as text and composes to NFC', () => {
    expect(sanitizeProcedureText('Quy trình <b>báo giá</b>')).toBe('Quy trình <b>báo giá</b>');
    expect(sanitizeProcedureText('a\u202Eb\u2066c\u200Bd\u0007e\u009Ff')).toBe('abcdef');
    expect(sanitizeProcedureText('a\uFE0Fb\u{E0101}c\u{E0041}d\u3164e\u2800f\u115Fg')).toBe('abcdefg');
    expect(sanitizeProcedureText('a\uD800b\uDC00c')).toBe('abc');
    expect(sanitizeProcedureText('dòng 1\r\ndòng 2\u2028dòng 3')).toBe('dòng 1 dòng 2 dòng 3');
    expect(sanitizeProcedureText('báo giá'.normalize('NFD'))).toBe('báo giá');
    expect(sanitizeProcedureText('\u200B\uFE0F')).toBe('');
    expect(sanitizeProcedureText(undefined)).toBe('');
  });

  it('accepts a slug that is one path segment only', () => {
    expect(safeProcedureSlug(' acme ')).toBe('acme');
    for (const bad of ['', '  ', 'a/b', 'a\\b', '..', 'a..b', 'a\u0000b', null, undefined, 5]) expect(safeProcedureSlug(bad)).toBeNull();
  });
});

describe('MeetingProcedure (#11709)', () => {
  const domHarness = createScopedDomHarness(() => {
    rpc.client.clear();
    rpc.propose.mockReset();
    rpc.save.mockReset();
  });
  const mountedRoots: Root[] = [];
  const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

  beforeEach(() => {
    vi.useRealTimers();
    domHarness.installScopedDom();
    rpc.currentOrg = 'acme';
    rpc.nextStatus = null;
    rpc.client.setQueryData(STATUS_KEY, { meetingId: M1, enabled: true, reason: null });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (originalNavigatorDescriptor) Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    else Reflect.deleteProperty(globalThis, 'navigator');
    while (mountedRoots.length > 0) {
      const root = mountedRoots.pop()!;
      await act(async () => {
        root.unmount();
      });
    }
    await domHarness.teardownScopedDom();
  });

  async function mount(initialNode: ReactNode) {
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    mountedRoots.push(root);
    const render = async (node: ReactNode) => {
      await act(async () => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={rpc.client}>
              <IntlProvider locale="vi" timeZone="Asia/Ho_Chi_Minh" messages={catalog('vi') as never}>
                {node}
              </IntlProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
      });
      await act(async () => {
        await flushMicrotasks();
      });
    };
    await render(initialNode);
    const find = (testId: string) => container.querySelector(`[data-testid="${testId}"]`);
    const click = async (testId: string) => {
      await act(async () => {
        clickNode(find(testId));
        await flushMicrotasks();
      });
    };
    return { container, render, find, click };
  }
  const card = (over: { isRecorder?: boolean } = {}) => <MeetingProcedure slug="acme" meetingId={M1} isRecorder={over.isRecorder ?? true} hasTranscript onJump={() => undefined} />;
  const settle = async (fn: () => void) => {
    await act(async () => {
      fn();
      await flushMicrotasks();
    });
  };
  const statusInvalidations = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.filter(([filters]) => JSON.stringify((filters as { queryKey?: unknown }).queryKey) === JSON.stringify(STATUS_KEY)).length;

  it('drops a run that lands after the live workspace changed, and frees the button', async () => {
    const pending = createDeferred<ProcedureAnswer>();
    rpc.propose.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(answer());
    const { find, click } = await mount(card());
    await click('procedure-run');
    rpc.currentOrg = 'beta';
    await settle(() => pending.resolve(answer()));
    expect(find('procedure-proposal')).toBeNull();

    // The dropped call let its lock go: back in the workspace the recorder can ask again.
    rpc.currentOrg = 'acme';
    await click('procedure-run');
    expect(rpc.propose).toHaveBeenCalledTimes(2);
    expect(find('procedure-proposal')).not.toBeNull();
  });

  it('drops a save, its cache refresh and its focus after the cache was cleared', async () => {
    const pending = createDeferred<ProcedureSaved>();
    rpc.propose.mockResolvedValueOnce(answer());
    rpc.save.mockReturnValueOnce(pending.promise);
    const { find, click } = await mount(card());
    await click('procedure-run');
    await click('procedure-save');
    const { bumpCacheEpoch } = await import('../src/lib/cache-epoch.ts');
    bumpCacheEpoch(rpc.client);
    const invalidate = vi.spyOn(rpc.client, 'invalidateQueries');
    await settle(() => pending.resolve(SAVED));
    expect(invalidate).not.toHaveBeenCalled();
    expect(find('procedure-saved')?.textContent ?? '').toBe('');
    expect(find('procedure-save')).not.toBeNull();
  });

  it('drops a late refusal from another workspace without a word or a status read', async () => {
    const pending = createDeferred<ProcedureAnswer>();
    rpc.propose.mockReturnValueOnce(pending.promise);
    const { container, click } = await mount(card());
    await click('procedure-run');
    const invalidate = vi.spyOn(rpc.client, 'invalidateQueries');
    rpc.currentOrg = 'beta';
    await settle(() => pending.reject(Object.assign(new Error('late refusal'), { status: 403 })));
    expect(container.textContent).not.toContain('late refusal');
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('forgets the proposal and a call in flight when the card goes away and comes back', async () => {
    const pending = createDeferred<ProcedureAnswer>();
    rpc.propose.mockResolvedValueOnce(answer()).mockReturnValueOnce(pending.promise);
    const { render, find, click } = await mount(card());
    await click('procedure-run');
    expect(find('procedure-proposal')).not.toBeNull();
    await click('procedure-run');

    await render(card({ isRecorder: false }));
    expect(find('meeting-procedure')).toBeNull();
    await settle(() => pending.resolve(answer()));
    await render(card());
    expect(find('meeting-procedure')).not.toBeNull();
    expect(find('procedure-proposal')).toBeNull();
    expect(find('procedure-run')?.getAttribute('data-loading')).toBeNull();
  });

  it('reads the status again after a terminal failure, and not after a passing one', async () => {
    const { click } = await mount(card());
    const invalidate = vi.spyOn(rpc.client, 'invalidateQueries');
    rpc.propose.mockResolvedValueOnce(failed('PROCEDURE_TIMEOUT'));
    await click('procedure-run');
    expect(statusInvalidations(invalidate)).toBe(0);
    rpc.propose.mockResolvedValueOnce(failed('AI_STOPPED'));
    await click('procedure-run');
    expect(statusInvalidations(invalidate)).toBe(1);
    rpc.propose.mockRejectedValueOnce(Object.assign(new Error('no'), { status: 403 }));
    await click('procedure-run');
    expect(statusInvalidations(invalidate)).toBe(2);
    rpc.propose.mockResolvedValueOnce(answer());
    await click('procedure-run');
    rpc.save.mockRejectedValueOnce(new Error('wrapped', { cause: { code: 'VY_NOT_ALLOWED' } }));
    await click('procedure-save');
    expect(statusInvalidations(invalidate)).toBe(3);
  });

  const setStatus = (reason: string | null) => settle(() => rpc.client.setQueryData(STATUS_KEY, { meetingId: M1, enabled: reason === null, reason }));

  it('keeps the words of the failure when the status read again hides the card, for a run out of budget', async () => {
    rpc.propose.mockResolvedValueOnce(failed('AI_BUDGET_EXHAUSTED'));
    const { find, click } = await mount(card());
    rpc.nextStatus = { meetingId: M1, enabled: false, reason: 'budget' };
    await click('procedure-run');
    await vi.waitFor(async () => {
      await settle(() => undefined);
      expect(find('meeting-procedure-notice')?.textContent).toContain('Ngân sách AI');
    });
    expect(find('procedure-run')).toBeNull();
    rpc.nextStatus = null;
    await setStatus(null);
    expect(find('meeting-procedure-notice')).toBeNull();
    expect(find('procedure-run')).not.toBeNull();
  });

  it('keeps the words of a forbidden save, drops the proposal, and says nothing to someone who is no longer the recorder', async () => {
    rpc.propose.mockResolvedValueOnce(answer());
    rpc.save.mockRejectedValueOnce(Object.assign(new Error('not allowed'), { status: 403 }));
    const { render, find, click } = await mount(card());
    await click('procedure-run');
    rpc.nextStatus = { meetingId: M1, enabled: false, reason: 'forbidden' };
    await click('procedure-save');
    await vi.waitFor(async () => {
      await settle(() => undefined);
      expect(find('meeting-procedure-notice')?.textContent).toContain('not allowed');
    });
    expect(find('procedure-proposal')).toBeNull();
    await render(card({ isRecorder: false }));
    expect(find('meeting-procedure-notice')).toBeNull();
  });

  it('keeps a paid-for proposal while the budget is out, and drops it when Vy is turned off', async () => {
    rpc.propose.mockResolvedValue(answer());
    const { find, click } = await mount(card());
    await click('procedure-run');
    await setStatus('budget');
    expect(find('meeting-procedure')).toBeNull();
    expect(find('meeting-procedure-notice')).toBeNull();
    await setStatus(null);
    expect(find('procedure-proposal')).not.toBeNull();
    await setStatus('off');
    await setStatus(null);
    expect(find('meeting-procedure')).not.toBeNull();
    expect(find('procedure-proposal')).toBeNull();
  });

  it('clears the proposal when the refusal is wrapped', async () => {
    rpc.propose.mockResolvedValueOnce(answer());
    rpc.save.mockRejectedValueOnce(new Error('changed', { cause: { data: { code: 'PROCEDURE_STALE' } } }));
    const { container, find, click } = await mount(card());
    await click('procedure-run');
    await click('procedure-save');
    expect(find('procedure-proposal')).toBeNull();
    expect(container.textContent).toContain('changed');
  });

  it('names the card by its heading and gives both actions type="button"', async () => {
    rpc.propose.mockResolvedValueOnce(answer());
    const { container, find, click } = await mount(card());
    await click('procedure-run');
    const labelledBy = find('meeting-procedure')?.getAttribute('aria-labelledby') ?? '';
    expect(labelledBy).not.toBe('');
    expect(container.querySelector('[data-slot="card-title"]')?.getAttribute('id')).toBe(labelledBy);
    expect(find('procedure-run')?.getAttribute('type')).toBe('button');
    expect(find('procedure-save')?.getAttribute('type')).toBe('button');
    expect(find('procedure-saved')?.getAttribute('id')).toBeNull();
  });

  const resultNode = (over: { proposal?: ProcedureAnswer['proposal']; slug?: string; saved?: ProcedureSaved | null } = {}) => (
    <ProcedureResult
      answer={answer({ proposal: over.proposal ?? PROPOSAL })}
      slug={over.slug ?? 'acme'}
      onJump={() => undefined}
      onSave={() => undefined}
      saving={false}
      saved={over.saved ?? null}
      saveError={null}
    />
  );
  const stubClipboard = (writeText: (text: string) => Promise<void>) =>
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText } } });

  it('shows and copies cleaned text, and offers no jump for an unusable cite', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    stubClipboard(writeText);
    const proposal = {
      title: 'Quy\u202E trình\u200B',
      steps: [{ text: 'Gửi\u2066 bảng\uFE0F giá.', who: 'Na\u200Bm', cites: [Number.NaN, -1, 10, Number.POSITIVE_INFINITY] }],
    };
    const { container, find } = await mount(resultNode({ proposal }));
    expect(find('procedure-title')?.textContent).toBe('Quy trình');
    expect(find('procedure-step')?.textContent).toContain('Gửi bảng giá.');
    expect(find('procedure-who')?.textContent).toBe('Người làm: Nam');
    expect(container.querySelectorAll('[data-testid="procedure-jump"]')).toHaveLength(1);
    await settle(() => clickNode(container.querySelector('[data-procedure-copy="true"]')));
    expect(writeText).toHaveBeenCalledWith('Quy trình\n\n1. Gửi bảng giá. (Người làm: Nam | [0:10])');
  });

  it('runs one copy at a time and ignores one that settles after the filter changed', async () => {
    const first = createDeferred<void>();
    const writeText = vi.fn<(text: string) => Promise<void>>().mockReturnValueOnce(first.promise).mockResolvedValue(undefined);
    stubClipboard(writeText);
    const { container, find } = await mount(resultNode());
    const copyButton = () => container.querySelector('[data-procedure-copy="true"]');
    await settle(() => {
      clickNode(copyButton());
      clickNode(copyButton());
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(copyButton()?.getAttribute('aria-disabled')).toBe('true');

    // Another speaker is another text: the running copy no longer counts and the button works again.
    await settle(() => clickNode(container.querySelector('[data-procedure-speaker="Lan"]')));
    expect(copyButton()?.getAttribute('aria-disabled')).not.toBe('true');
    await settle(() => first.resolve());
    expect(find('procedure-copy-status')?.textContent).toBe('');
    await settle(() => clickNode(copyButton()));
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(find('procedure-copy-status')?.textContent).toBe(viMessages.meetings.procedure.copied);
    expect(copyButton()?.getAttribute('aria-disabled')).not.toBe('true');
  });

  it('shows the note link and the SOP dialog for a safe slug only', async () => {
    const { render, find } = await mount(resultNode({ saved: SAVED }));
    expect(find('procedure-note-link')?.getAttribute('data-slug')).toBe('acme');
    expect(find('mock-sop-host')?.getAttribute('data-slug')).toBe('acme');
    await render(resultNode({ saved: SAVED, slug: '../evil' }));
    expect(find('procedure-saved')?.textContent).toContain(viMessages.meetings.procedure.saved);
    expect(find('procedure-note-link')).toBeNull();
    expect(find('procedure-standardize-sop-btn')).toBeNull();
    expect(find('mock-sop-host')).toBeNull();
  });
});
