// SPDX-License-Identifier: AGPL-3.0-only
// "Viết thành quy trình" on a meeting's page (#5888), rendered on the server with no network: with no status answer (AI off, not the recorder, no transcript) there is no card and no word about it; the proposal is shown
// first as Vy's draft, a title and numbered steps as plain text (markup in a step stays text), each with who does it and the times of the lines it rests on as a way to open them there; the one write is the explicit save,
// after which the card links to the note; "no procedure", a refused proposal and the fixed words of a failure are told in words, in Vietnamese and English.
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode, act, type ReactNode } from 'react';
import type { Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcedureAnswer, ProcedureSaved } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const rpc = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  propose: vi.fn<(input: { meetingId: string }) => Promise<ProcedureAnswer>>(),
  save: vi.fn<(input: { meetingId: string; runId: string }) => Promise<ProcedureSaved>>(),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    children,
    to: _to,
    params: _params,
    search: _search,
    ...rest
  }: {
    children?: ReactNode;
    to?: string;
    params?: Record<string, string>;
    search?: Record<string, unknown>;
  }) => <a {...(rest as object)}>{children}</a>,
}));

vi.mock('../src/components/meeting-sop-handoff.tsx', () => ({
  MeetingSopVyDialogHost: ({
    open,
    slug,
    noteId,
    noteRevision,
    currentReviewDueOn,
    onSuccess,
  }: {
    open: boolean;
    slug: string | undefined;
    noteId: string | null;
    noteRevision: number | null;
    currentReviewDueOn?: string | null;
    onSuccess: (next: { revision: number; sopStatus: 'draft'; reviewDueOn: string | null }) => void;
  }) =>
    open ? (
      <div
        data-testid="mock-sop-vy-dialog"
        data-slug={slug ?? ''}
        data-note-id={noteId ?? ''}
        data-note-revision={String(noteRevision ?? '')}
        data-review-due-on={currentReviewDueOn ?? ''}
      >
        <button
          type="button"
          data-testid="mock-sop-vy-apply"
          onClick={() => onSuccess({ revision: (noteRevision ?? 1) + 1, sopStatus: 'draft', reviewDueOn: '2027-06-01' })}
        >
          apply
        </button>
      </div>
    ) : null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpc.client = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => {
              const cached = rpc.client.getQueryData(path);
              if (cached !== undefined) return Promise.resolve(cached);
              return Promise.reject(new Error('not fetched'));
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
  return { orpc: node([]), queryClient: rpc.client, errorMessage: String };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MeetingProcedure, ProcedureResult, procedureErrorCodeOf, procedureGoneCodes, procedureOutOfTalkOrder, procedureRunCodeOf } = await import('../src/components/meeting-procedure.tsx');

const wrap = (node: ReactNode, locale: 'en' | 'vi' = 'vi') =>
  renderToStaticMarkup(
    <QueryClientProvider client={rpc.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
const gate = (enabled: boolean | null, props: { isRecorder: boolean; hasTranscript: boolean }, locale: 'en' | 'vi' = 'vi') => {
  rpc.client.clear();
  if (enabled !== null) rpc.client.setQueryData(['meetings', 'procedure', 'status'], { meetingId: 'm1', enabled, reason: enabled ? null : 'off' });
  return wrap(<MeetingProcedure slug="acme" meetingId="m1" onJump={() => undefined} {...props} />, locale);
};
const PROPOSAL = {
  title: 'Quy trình <b>báo giá</b>',
  steps: [
    { text: 'Gửi <i>bảng giá</i> cho khách.', who: 'Nam', cites: [10] },
    { text: 'Chờ khách xác nhận trong 3 ngày.', who: null, cites: [20, 3725] },
  ],
};
const RUN = '11111111-1111-4111-8111-111111111111';
const answer = (over: Partial<ProcedureAnswer> = {}): ProcedureAnswer => ({ runId: RUN, proposal: PROPOSAL, reason: null, errorCode: null, dropped: 0, ...over });
const SAVED: ProcedureSaved = { meetingId: 'm1', noteId: '22222222-2222-4222-8222-222222222222', revision: 1 };
const result = (a: ProcedureAnswer, over: { saved?: ProcedureSaved | null; saving?: boolean; saveError?: unknown } = {}, locale: 'en' | 'vi' = 'vi') =>
  wrap(<ProcedureResult answer={a} slug="acme" onJump={() => undefined} onSave={() => undefined} saving={over.saving ?? false} saved={over.saved ?? null} saveError={over.saveError ?? null} />, locale);

describe('who sees the card', () => {
  it('shows the card to the recorder of a meeting with a transcript when AI is on, in both languages', () => {
    const props = { isRecorder: true, hasTranscript: true };
    expect(gate(true, props)).toContain('Viết thành quy trình');
    expect(gate(true, props, 'en')).toContain('Write it as a procedure');
    expect(gate(true, props)).toContain('data-testid="procedure-run"');
  });
  it('shows nothing when AI is off, to a reader, with no transcript, or before the status is known', () => {
    expect(gate(false, { isRecorder: true, hasTranscript: true })).toBe('');
    expect(gate(true, { isRecorder: false, hasTranscript: true })).toBe('');
    expect(gate(true, { isRecorder: true, hasTranscript: false })).toBe('');
    expect(gate(null, { isRecorder: true, hasTranscript: true })).toBe('');
  });
});

describe('the proposal', () => {
  it('is shown first as Vy\'s draft with the title and the numbered steps as plain text, who does each and the time of each line it rests on', () => {
    const html = result(answer({ dropped: 2 }));
    expect(html).toContain('data-testid="procedure-draft"');
    expect(html).toContain('Đề xuất của Vy');
    expect([...html.matchAll(/data-testid="procedure-step"/g)]).toHaveLength(2);
    expect([...html.matchAll(/data-testid="procedure-jump"/g)]).toHaveLength(3);
    expect(html).toContain('<ol');
    expect(html).toContain('Người làm: Nam');
    expect([...html.matchAll(/data-testid="procedure-who"/g)]).toHaveLength(1);
    expect(html).toContain('0:10');
    expect(html).toContain('0:20');
    expect(html).toContain('1:02:05');
    // Markup in the title and a step stays text.
    expect(html).not.toContain('<b>');
    expect(html).not.toContain('<i>');
    expect(html).toContain('Quy trình &lt;b&gt;báo giá&lt;/b&gt;');
    expect(html).toContain('Gửi &lt;i&gt;bảng giá&lt;/i&gt; cho khách.');
    expect(html).toContain('Đã bỏ 2 bước');
    expect(html).toContain('chưa thành ghi chú');
  });

  it('offers one write only, the explicit save, and nothing else that writes, publishes or makes a task', () => {
    const html = result(answer(), {}, 'en');
    const buttons = [...html.matchAll(/<button[^>]*data-testid="([^"]+)"/g)].map((m) => m[1]);
    expect(new Set(buttons)).toEqual(new Set(['procedure-jump', 'procedure-save']));
    expect([...html.matchAll(/data-testid="procedure-save"/g)]).toHaveLength(1);
    expect(html).toContain('Save as a private note');
    expect(html).toContain('Vy&#x27;s proposal');
  });

  it('names each time button by what it does and keeps the visible time in the name, at a size a finger can hit (WCAG 2.5.3, 2.5.8)', () => {
    const html = result(answer(), {}, 'en');
    const buttons = [...html.matchAll(/<button[^>]*data-testid="procedure-jump"[^>]*>([^<]*)<\/button>/g)];
    expect(buttons).toHaveLength(3);
    for (const [tag, time] of buttons) {
      expect(tag).toContain(`aria-label="Open the transcript at ${time}"`);
      expect(tag).toContain('min-h-6');
      expect(tag).toContain('max-md:min-h-11');
    }
  });

  it('after the save shows that it is saved, links to the note and no longer offers the save', () => {
    const html = result(answer(), { saved: SAVED });
    expect(html).toContain('data-testid="procedure-saved"');
    expect(html).toContain('Đã lưu thành ghi chú riêng của bạn.');
    expect(html).toContain('data-testid="procedure-note-link"');
    expect(html).toContain('Mở ghi chú');
    expect(html).not.toContain('data-testid="procedure-save"');
    expect(html).not.toContain('chưa thành ghi chú');
  });

  it('shows the words of a refused save, and the save button while it is busy', () => {
    expect(result(answer(), { saveError: new Error('Quy trình này không còn qua được các bước kiểm tra') })).toContain('không còn qua được các bước kiểm tra');
    expect(result(answer(), { saving: true })).toContain('data-testid="procedure-save"');
  });

  it('has the words that announce how many steps came, in both languages', () => {
    expect(en.meetings.procedure.found).toContain('plural');
    expect(viMessages.meetings.procedure.found).toBe('{count, plural, other {# bước}}');
  });
});

describe('the save names the run only', () => {
  it('reads a refusal by its fixed code, and clears the proposal for a changed transcript, a gone run and an unreadable one only', () => {
    expect(procedureErrorCodeOf({ code: 'PROCEDURE_STALE' })).toBe('PROCEDURE_STALE');
    expect(procedureErrorCodeOf(new Error('x'))).toBeNull();
    expect(procedureErrorCodeOf(null)).toBeNull();
    expect(procedureGoneCodes).toEqual(['PROCEDURE_STALE', 'PROCEDURE_RESULT_GONE', 'PROCEDURE_RESULT_INVALID']);
    expect(procedureGoneCodes).not.toContain('PROCEDURE_ALREADY_SAVED');
  });
  it('words the refusals in both languages', () => {
    for (const code of ['PROCEDURE_STALE', 'PROCEDURE_RESULT_GONE', 'PROCEDURE_RESULT_INVALID', 'PROCEDURE_ALREADY_SAVED'] as const) {
      expect(en.kernelErrors.codes[code]).toBeTruthy();
      expect(viMessages.kernelErrors.codes[code]).toBeTruthy();
    }
    expect(viMessages.kernelErrors.codes.PROCEDURE_STALE).toContain('Hãy nhờ Vy viết lại');
  });
});

describe('no proposal', () => {
  it('says there is no procedure when Vy found none, and that the checks refused every step when they did, in both languages', () => {
    const empty = answer({ runId: null, proposal: null, reason: 'empty' });
    expect(result(empty)).toContain('data-testid="procedure-empty"');
    expect(result(empty)).toContain('Vy không thấy quy trình nào');
    expect(result(empty, {}, 'en')).toContain('Vy did not find a procedure');
    const refused = answer({ runId: null, proposal: null, reason: 'refused', dropped: 3 });
    expect(result(refused)).toContain('data-testid="procedure-refused"');
    expect(result(refused)).toContain('không qua được các bước kiểm tra nên chưa có đề xuất nào');
    expect(result(refused)).toContain('Đã bỏ 3 bước');
    expect(result(refused, {}, 'en')).toContain('did not pass the checks, so there is no proposal');
    // With no proposal there is nothing to save.
    expect(result(refused)).not.toContain('data-testid="procedure-save"');
    expect(result(empty)).not.toContain('data-testid="procedure-save"');
  });

  it('words a failure by its fixed code, and any other code in general words', () => {
    const failed = (errorCode: string) => answer({ runId: null, proposal: null, reason: 'failed', errorCode });
    expect(result(failed('AI_BUDGET_EXHAUSTED'))).toContain('Ngân sách AI');
    expect(result(failed('AI_BUDGET_EXHAUSTED'), {}, 'en')).toContain('The AI budget for this period is used up.');
    expect(result(failed('SOMETHING_ELSE'), {}, 'en')).toContain('Try again in a few minutes');
    expect(result(failed('PROCEDURE_TIMEOUT'))).toContain('Mất quá nhiều thời gian.');
    // A model answer that could not be read is told as such, not as "no procedure in this meeting" (#7383).
    expect(result(failed('PROCEDURE_UNPARSABLE'))).toContain('không đọc được');
    expect(result(failed('PROCEDURE_UNPARSABLE'))).not.toContain(viMessages.meetings.procedure.empty);
    expect(result(failed('PROCEDURE_UNPARSABLE'), {}, 'en')).toContain('could not be read');
    expect(procedureRunCodeOf('PROCEDURE_UNPARSABLE')).toBe('PROCEDURE_UNPARSABLE');
    expect(procedureRunCodeOf(null)).toBe('default');
    expect(procedureRunCodeOf('PROCEDURE_TIMEOUT')).toBe('PROCEDURE_TIMEOUT');
  });

  it('says so when the steps are not in the order of the transcript lines they cite, and says nothing when they are (#7383)', () => {
    expect(procedureOutOfTalkOrder([{ cites: [10] }, { cites: [20, 3725] }])).toBe(false);
    expect(procedureOutOfTalkOrder([{ cites: [300] }, { cites: [10] }])).toBe(true);
    // The earliest cited line of each step is what is compared; equal is in order.
    expect(procedureOutOfTalkOrder([{ cites: [50, 10] }, { cites: [10, 90] }])).toBe(false);
    expect(procedureOutOfTalkOrder([{ cites: [5] }])).toBe(false);
    expect(procedureOutOfTalkOrder([])).toBe(false);
    // A step with no cite has nothing to compare and is never out of order.
    expect(procedureOutOfTalkOrder([{ cites: [30] }, { cites: [] }])).toBe(false);
    expect(procedureOutOfTalkOrder([{ cites: [] }, { cites: [5] }])).toBe(false);
    const inOrder = result(answer());
    expect(inOrder).not.toContain('data-testid="procedure-order"');
    const swapped = answer({ proposal: { ...PROPOSAL, steps: [{ text: 'Gửi bảng giá.', who: null, cites: [300] }, { text: 'Chờ khách xác nhận.', who: null, cites: [10] }] } });
    expect(result(swapped)).toContain('data-testid="procedure-order"');
    expect(result(swapped)).toContain('không nhất thiết theo thứ tự');
    expect(result(swapped, {}, 'en')).toContain('not necessarily in the order of the talk');
  });
});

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

describe('MeetingProcedure hardening (#10288)', () => {
  const M1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4b01';
  const M2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4b02';
  const NOTE_1 = '22222222-2222-4222-8222-222222222222';
  const NOTE_2 = '33333333-3333-4333-8333-333333333333';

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
    rpc.client.setQueryData(['meetings', 'procedure', 'status'], { meetingId: M1, enabled: true, reason: null });
  });

  afterEach(async () => {
    if (originalNavigatorDescriptor) {
      Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, 'navigator');
    }
    while (mountedRoots.length > 0) {
      const root = mountedRoots.pop()!;
      await act(async () => {
        root.unmount();
      });
    }
    await domHarness.teardownScopedDom();
  });

  function mount(initialNode: ReactNode, locale: 'vi' | 'en' = 'vi') {
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    mountedRoots.push(root);
    const render = async (node: ReactNode = initialNode) => {
      await act(async () => {
        root.render(
          <StrictMode>
            <QueryClientProvider client={rpc.client}>
              <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale) as never}>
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
    const unmount = async () => {
      const idx = mountedRoots.indexOf(root);
      if (idx >= 0) mountedRoots.splice(idx, 1);
      await act(async () => {
        root.unmount();
      });
    };
    return { container, render, unmount };
  }

  function installManualRaf() {
    const callbacks = new Map<number, (t: number) => void>();
    const cancelled: number[] = [];
    let nextId = 1;
    globalThis.requestAnimationFrame = ((cb: (t: number) => void) => {
      const id = nextId++;
      callbacks.set(id, cb);
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => {
      cancelled.push(id);
      callbacks.delete(id);
    }) as typeof cancelAnimationFrame;
    return {
      callbacks,
      cancelled,
      flush: () => {
        const snapshot = Array.from(callbacks.entries());
        for (const [id, cb] of snapshot) {
          callbacks.delete(id);
          cb(0);
        }
      },
    };
  }

  it('guards procedure-run and procedure-save with synchronous ref locks and blocks run while save is in flight', async () => {
    const proposeDeferred = createDeferred<ProcedureAnswer>();
    const saveDeferred = createDeferred<ProcedureSaved>();
    rpc.propose.mockReturnValueOnce(proposeDeferred.promise);
    rpc.save.mockReturnValueOnce(saveDeferred.promise);

    const { container, render } = mount(
      <MeetingProcedure slug="acme" meetingId={M1} isRecorder hasTranscript onJump={() => undefined} />,
    );
    await render();

    // Rapid synchronous double-click on procedure-run before re-render fires at most one propose RPC.
    const runBtn = container.querySelector('[data-testid="procedure-run"]');
    await act(async () => {
      clickNode(runBtn);
      clickNode(runBtn);
      await flushMicrotasks();
    });
    expect(rpc.propose).toHaveBeenCalledTimes(1);

    await act(async () => {
      proposeDeferred.resolve(answer());
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="procedure-proposal"]')).not.toBeNull();

    // Rapid synchronous double-click on procedure-save + immediate click on procedure-run before re-render:
    // fires at most one save RPC and blocks run so save is never clobbered.
    const saveBtn = container.querySelector('[data-testid="procedure-save"]');
    const runBtnAfterProposal = container.querySelector('[data-testid="procedure-run"]');
    await act(async () => {
      clickNode(saveBtn);
      clickNode(saveBtn);
      clickNode(runBtnAfterProposal);
      await flushMicrotasks();
    });
    expect(rpc.save).toHaveBeenCalledTimes(1);
    expect(rpc.propose).toHaveBeenCalledTimes(1);

    await act(async () => {
      saveDeferred.resolve({ meetingId: M1, noteId: NOTE_1, revision: 1 });
      await flushMicrotasks();
    });
    expect(container.querySelector('[data-testid="procedure-saved"]')?.textContent).toContain('Đã lưu thành ghi chú riêng');
  });

  it('fences stale propose and save responses across A -> B -> A meeting switches and prevents cross-org cache invalidation', async () => {
    const invalidateSpy = vi.spyOn(rpc.client, 'invalidateQueries');
    const raf = installManualRaf();
    try {
      // 1. A -> B -> A while propose is in flight: stale propose must not leak back onto A.
      const stalePropose = createDeferred<ProcedureAnswer>();
      const freshPropose = createDeferred<ProcedureAnswer>();
      rpc.propose.mockReturnValueOnce(stalePropose.promise).mockReturnValueOnce(freshPropose.promise);

      const { container, render } = mount(
        <MeetingProcedure slug="acme" meetingId={M1} isRecorder hasTranscript onJump={() => undefined} />,
      );
      await render();

      await act(async () => {
        clickNode(container.querySelector('[data-testid="procedure-run"]'));
      });
      await render(<MeetingProcedure slug="acme" meetingId={M2} isRecorder hasTranscript onJump={() => undefined} />);
      await render(<MeetingProcedure slug="acme" meetingId={M1} isRecorder hasTranscript onJump={() => undefined} />);

      await act(async () => {
        stalePropose.resolve(answer({ proposal: { ...PROPOSAL, title: 'Rò rỉ từ lượt cũ' } }));
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="procedure-proposal"]')).toBeNull();

      // Fresh run on M1 works normally after returning from A -> B -> A.
      await act(async () => {
        clickNode(container.querySelector('[data-testid="procedure-run"]'));
        freshPropose.resolve(answer());
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="procedure-title"]')?.textContent).toBe(PROPOSAL.title);

      // 2. Org switch (slug: acme -> beta) while save is in flight: stale save must not leak, invalidate notes cache, or schedule focus rAF.
      const crossOrgSave = createDeferred<ProcedureSaved>();
      rpc.save.mockReturnValueOnce(crossOrgSave.promise);
      await act(async () => {
        clickNode(container.querySelector('[data-testid="procedure-save"]'));
      });
      await render(<MeetingProcedure slug="beta" meetingId={M1} isRecorder hasTranscript onJump={() => undefined} />);
      await act(async () => {
        crossOrgSave.resolve({ meetingId: M1, noteId: NOTE_1, revision: 1 });
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="procedure-proposal"]')).toBeNull();
      expect(container.querySelector('[data-testid="procedure-saved"]')).toBeNull();
      expect(invalidateSpy).not.toHaveBeenCalled();
      expect(raf.callbacks.size).toBe(0);

      // 3. A -> B -> A while save is in flight: stale save must not leak or invalidate notes cache.
      const proposeForSaveFence = createDeferred<ProcedureAnswer>();
      const staleSave = createDeferred<ProcedureSaved>();
      rpc.propose.mockReturnValueOnce(proposeForSaveFence.promise);
      rpc.save.mockReturnValueOnce(staleSave.promise);

      await act(async () => {
        clickNode(container.querySelector('[data-testid="procedure-run"]'));
        proposeForSaveFence.resolve(answer());
        await flushMicrotasks();
      });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="procedure-save"]'));
      });
      await render(<MeetingProcedure slug="beta" meetingId={M2} isRecorder hasTranscript onJump={() => undefined} />);
      await render(<MeetingProcedure slug="beta" meetingId={M1} isRecorder hasTranscript onJump={() => undefined} />);
      await act(async () => {
        staleSave.resolve({ meetingId: M1, noteId: NOTE_2, revision: 1 });
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="procedure-saved"]')).toBeNull();
      expect(invalidateSpy).not.toHaveBeenCalled();
      expect(raf.callbacks.size).toBe(0);
    } finally {
      invalidateSpy.mockRestore();
    }
  });

  it('uses a scoped ref instead of global id="procedure-saved" and cancels pending focus rAF on switch and unmount', async () => {
    const raf = installManualRaf();
    rpc.propose
      .mockResolvedValueOnce(answer())
      .mockResolvedValueOnce(answer())
      .mockResolvedValueOnce(answer());
    rpc.save
      .mockResolvedValueOnce({ meetingId: M2, noteId: NOTE_2, revision: 1 })
      .mockResolvedValueOnce({ meetingId: M1, noteId: NOTE_1, revision: 1 })
      .mockResolvedValueOnce({ meetingId: M1, noteId: NOTE_1, revision: 1 });

    // Mount two instances simultaneously: neither has global id="procedure-saved", and saving in #2 focuses #2's own notice.
    const first = mount(
      <MeetingProcedure slug="acme" meetingId={M1} isRecorder hasTranscript onJump={() => undefined} />,
    );
    const second = mount(
      <MeetingProcedure slug="beta" meetingId={M2} isRecorder hasTranscript onJump={() => undefined} />,
    );
    await first.render();
    await second.render();

    await act(async () => {
      clickNode(first.container.querySelector('[data-testid="procedure-run"]'));
      clickNode(second.container.querySelector('[data-testid="procedure-run"]'));
      await flushMicrotasks();
    });

    const firstSavedEl = first.container.querySelector('[data-testid="procedure-saved"]');
    const secondSavedEl = second.container.querySelector('[data-testid="procedure-saved"]');
    expect(firstSavedEl?.getAttribute('id')).toBeNull();
    expect(secondSavedEl?.getAttribute('id')).toBeNull();

    await act(async () => {
      clickNode(second.container.querySelector('[data-testid="procedure-save"]'));
      await flushMicrotasks();
    });
    expect(raf.callbacks.size).toBe(1);
    raf.flush();
    expect(document.activeElement).toBe(secondSavedEl);

    // Switching scope before the scheduled focus rAF fires cancels it.
    await act(async () => {
      clickNode(first.container.querySelector('[data-testid="procedure-save"]'));
      await flushMicrotasks();
    });
    expect(raf.callbacks.size).toBe(1);
    const pendingIdBeforeSwitch = [...raf.callbacks.keys()][0]!;
    await first.render(<MeetingProcedure slug="acme" meetingId={M2} isRecorder hasTranscript onJump={() => undefined} />);
    expect(raf.cancelled).toContain(pendingIdBeforeSwitch);
    expect(raf.callbacks.size).toBe(0);

    // Unmounting before the scheduled focus rAF fires cancels it.
    await act(async () => {
      clickNode(first.container.querySelector('[data-testid="procedure-run"]'));
      await flushMicrotasks();
    });
    await act(async () => {
      clickNode(first.container.querySelector('[data-testid="procedure-save"]'));
      await flushMicrotasks();
    });
    expect(raf.callbacks.size).toBe(1);
    const pendingIdBeforeUnmount = [...raf.callbacks.keys()][0]!;
    await first.unmount();
    expect(raf.cancelled).toContain(pendingIdBeforeUnmount);
    expect(raf.callbacks.size).toBe(0);
  });

  it('disambiguates duplicate cited seconds without React key warnings and resets sopVyOpen, sopState, and copy feedback on proposal, saved, or speaker changes', async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const proposalA = {
        title: 'Quy trình A',
        steps: [
          { text: 'Bước 1', who: 'Lan', cites: [10, 10, 25] },
          { text: 'Bước 2', who: 'Nam', cites: [30, 30] },
        ],
      };
      const proposalB = {
        title: 'Quy trình B',
        steps: [
          { text: 'Bước mới 1', who: 'Lan', cites: [5] },
          { text: 'Bước mới 2', who: 'Nam', cites: [15] },
        ],
      };

      const saved1: ProcedureSaved = { meetingId: M1, noteId: NOTE_1, revision: 1 };
      const saved2: ProcedureSaved = { meetingId: M1, noteId: NOTE_2, revision: 4 };

      const { container, render } = mount(
        <ProcedureResult
          answer={answer({ proposal: proposalA })}
          slug="acme"
          onJump={() => undefined}
          onSave={() => undefined}
          saving={false}
          saved={saved1}
          saveError={null}
        />,
      );
      await render();

      // Duplicate cited timestamps render all jump buttons without React duplicate-key warnings.
      expect(container.querySelectorAll('[data-testid="procedure-jump"]')).toHaveLength(5);
      const keyWarnings = consoleErrorSpy.mock.calls.filter((args) =>
        args.some((arg) => typeof arg === 'string' && arg.includes('same key')),
      );
      expect(keyWarnings).toHaveLength(0);

      // Copy + open SOP dialog + apply SOP update.
      await act(async () => {
        clickNode(container.querySelector('[data-procedure-copy="true"]'));
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="procedure-copy-status"]')?.textContent).toBe(
        viMessages.meetings.procedure.copied,
      );
      await act(async () => {
        clickNode(container.querySelector('[data-testid="procedure-standardize-sop-btn"]'));
      });
      expect(container.querySelector('[data-testid="mock-sop-vy-dialog"]')?.getAttribute('data-note-revision')).toBe('1');
      await act(async () => {
        clickNode(container.querySelector('[data-testid="mock-sop-vy-apply"]'));
      });
      expect(container.querySelector('[data-testid="mock-sop-vy-dialog"]')?.getAttribute('data-note-revision')).toBe('2');

      // Changing selectedSpeaker closes sopVyOpen and clears copy feedback.
      await act(async () => {
        clickNode(container.querySelector('[data-procedure-speaker="Nam"]'));
      });
      expect(container.querySelector('[data-testid="mock-sop-vy-dialog"]')).toBeNull();
      expect(container.querySelector('[data-testid="procedure-copy-status"]')?.textContent).toBe('');
      expect(container.querySelector('[data-procedure-speaker="Nam"]')?.getAttribute('aria-pressed')).toBe('true');

      // Re-open dialog & copy, then change saved.noteId: closes dialog, resets sopState to NOTE_2's revision, and clears copy feedback.
      await act(async () => {
        clickNode(container.querySelector('[data-procedure-copy="true"]'));
        clickNode(container.querySelector('[data-testid="procedure-standardize-sop-btn"]'));
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="mock-sop-vy-dialog"]')).not.toBeNull();
      expect(container.querySelector('[data-testid="procedure-copy-status"]')?.textContent).toBe(
        viMessages.meetings.procedure.copied,
      );

      await render(
        <ProcedureResult
          answer={answer({ proposal: proposalA })}
          slug="acme"
          onJump={() => undefined}
          onSave={() => undefined}
          saving={false}
          saved={saved2}
          saveError={null}
        />,
      );
      expect(container.querySelector('[data-testid="mock-sop-vy-dialog"]')).toBeNull();
      expect(container.querySelector('[data-testid="procedure-copy-status"]')?.textContent).toBe('');
      await act(async () => {
        clickNode(container.querySelector('[data-testid="procedure-standardize-sop-btn"]'));
      });
      expect(container.querySelector('[data-testid="mock-sop-vy-dialog"]')?.getAttribute('data-note-id')).toBe(NOTE_2);
      expect(container.querySelector('[data-testid="mock-sop-vy-dialog"]')?.getAttribute('data-note-revision')).toBe('4');

      // Apply SOP update (revision 4 -> 5), copy, keep dialog open, then change answer.proposal:
      // resets speaker filter, closes dialog, resets sopState, and clears copy feedback.
      await act(async () => {
        clickNode(container.querySelector('[data-testid="mock-sop-vy-apply"]'));
        clickNode(container.querySelector('[data-procedure-copy="true"]'));
        await flushMicrotasks();
      });
      expect(container.querySelector('[data-testid="mock-sop-vy-dialog"]')?.getAttribute('data-note-revision')).toBe('5');
      expect(container.querySelector('[data-testid="procedure-copy-status"]')?.textContent).toBe(
        viMessages.meetings.procedure.copied,
      );
      await render(
        <ProcedureResult
          answer={answer({ proposal: proposalB })}
          slug="acme"
          onJump={() => undefined}
          onSave={() => undefined}
          saving={false}
          saved={saved2}
          saveError={null}
        />,
      );
      expect(container.querySelector('[data-testid="mock-sop-vy-dialog"]')).toBeNull();
      expect(container.querySelector('[data-testid="procedure-copy-status"]')?.textContent).toBe('');
      expect(container.querySelector('[data-procedure-speaker="all"]')?.getAttribute('aria-pressed')).toBe('true');
      await act(async () => {
        clickNode(container.querySelector('[data-testid="procedure-standardize-sop-btn"]'));
      });
      expect(container.querySelector('[data-testid="mock-sop-vy-dialog"]')?.getAttribute('data-note-revision')).toBe('4');
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});
