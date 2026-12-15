// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for NoteKnowledgeQaPanel (#8459): org-switch stale response/error guard
// and clearing stale result/error when reopening the dialog (while keeping initialResult on initial mount).
import { QueryClient, QueryClientProvider, defaultScheduler, notifyManager } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_ZONE, type NoteKnowledgeQaResult } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

interface DeferredCall {
  slug: string;
  question: string;
  resolve: (value: NoteKnowledgeQaResult) => void;
  reject: (reason?: unknown) => void;
}

const testState = vi.hoisted(() => ({
  calls: [] as DeferredCall[],
}));

vi.mock('../src/lib/api.ts', () => ({
  clientForOrg: (slug: string) => ({
    notes: {
      knowledgeQa: (input: { question: string; language?: string }) =>
        new Promise<NoteKnowledgeQaResult>((resolve, reject) => {
          testState.calls.push({
            slug,
            question: input.question,
            resolve,
            reject,
          });
        }),
    },
  }),
  errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <>{children}</> : null),
  DialogContent: ({
    children,
    closeLabel: _c,
    initialFocus: _f,
    ...rest
  }: { children?: ReactNode; closeLabel?: string; initialFocus?: unknown } & Record<string, unknown>) => (
    <div {...rest}>{children}</div>
  ),
  DialogDescription: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <p {...rest}>{children}</p>
  ),
  DialogHeader: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <div {...rest}>{children}</div>
  ),
  DialogTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => (
    <h2 {...rest}>{children}</h2>
  ),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { NoteKnowledgeQaPanel } = await import('../src/components/notes/note-knowledge-qa-panel.tsx');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
}

function makeResult(answer: string, noteId: string): NoteKnowledgeQaResult {
  return {
    ai: 'used',
    answer,
    citations: [
      {
        noteId,
        title: `Source ${answer}`,
        visibility: 'org',
        editableByOrg: false,
        revision: 1,
        updatedAt: '2026-12-13T00:00:00.000Z',
        excerpt: answer,
      },
    ],
    matchedCount: 1,
    tainted: true,
  };
}

describe('NoteKnowledgeQaPanel org-switch and reopen guards (#8459)', () => {
  const domHarness = createScopedDomHarness();

  // Every client a test made, so teardown can drop their queries and mutations (#8937).
  let clients: QueryClient[] = [];

  beforeEach(() => {
    testState.calls = [];
    clients = [];
    // TanStack Query batches subscriber notifications in a setTimeout(0). A notification queued by the last
    // settle of a test would fire after the scoped DOM is gone, and react-dom's dev build reads window.event
    // there: "window is not defined" as an unhandled error after every test passed (#8937). Run the batch in a
    // microtask instead: it is done before the next macrotask, so before the act() that awaits one returns.
    notifyManager.setScheduler(queueMicrotask);
  });

  afterEach(async () => {
    try {
      // Let anything still pending settle while the scoped DOM exists, then unmount the root inside act() (the
      // harness does it), then drop what the clients hold: the clear runs with no subscriber left, so it
      // schedules nothing that touches the DOM.
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
      await domHarness.teardownScopedDom();
      for (const client of clients) {
        await client.cancelQueries();
        client.clear();
      }
    } finally {
      clients = [];
      notifyManager.setScheduler(defaultScheduler);
    }
  });

  async function mountPanel(initialProps: {
    slug: string;
    open: boolean;
    initialResult?: NoteKnowledgeQaResult | null;
    initialQuestion?: string;
  }) {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
    });
    clients.push(queryClient);

    const renderProps = async (props: typeof initialProps) => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={queryClient}>
            <IntlProvider locale="vi" timeZone={DEFAULT_TIME_ZONE} messages={catalog('vi')}>
              <NoteKnowledgeQaPanel
                slug={props.slug}
                open={props.open}
                onOpenChange={vi.fn()}
                onSelectCitation={vi.fn()}
                initialResult={props.initialResult}
                initialQuestion={props.initialQuestion}
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };

    await renderProps(initialProps);
    return { container, rerender: renderProps };
  }

  it('ignores late success and error responses from an old org after switching org slugs', async () => {
    const { container, rerender } = await mountPanel({ slug: 'org-a', open: true });

    // 1. Trigger a Q&A request in org-a and switch to org-b before it resolves.
    const exampleBtn = container.querySelector('[data-testid="note-knowledge-qa-example-onboarding"]');
    expect(exampleBtn).not.toBeNull();
    await act(async () => {
      clickNode(exampleBtn!);
    });
    expect(testState.calls).toHaveLength(1);
    expect(testState.calls[0]?.slug).toBe('org-a');

    await rerender({ slug: 'org-b', open: true });

    // Late org-a success must be ignored completely on org-b.
    await act(async () => {
      testState.calls[0]?.resolve(
        makeResult('ORG_A_SECRET_ANSWER', '11111111-1111-4111-8111-111111111111'),
      );
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="note-knowledge-qa-answer"]')).toBeNull();
    expect(container.textContent).not.toContain('ORG_A_SECRET_ANSWER');

    // 2. Start a new request in org-b (stays in flight), switch to org-c, submit & resolve org-c,
    // then reject the older org-b request: org-c's result must remain intact with no error banner.
    const orgBBtn = container.querySelector('[data-testid="note-knowledge-qa-example-policy"]');
    expect(orgBBtn).not.toBeNull();
    await act(async () => {
      clickNode(orgBBtn!);
    });
    expect(testState.calls).toHaveLength(2);
    expect(testState.calls[1]?.slug).toBe('org-b');

    await rerender({ slug: 'org-c', open: true });

    const orgCBtn = container.querySelector('[data-testid="note-knowledge-qa-example-meeting"]');
    expect(orgCBtn).not.toBeNull();
    await act(async () => {
      clickNode(orgCBtn!);
    });
    expect(testState.calls).toHaveLength(3);
    expect(testState.calls[2]?.slug).toBe('org-c');

    await act(async () => {
      testState.calls[2]?.resolve(
        makeResult('ORG_C_VALID_ANSWER', '33333333-3333-4333-8333-333333333333'),
      );
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="note-knowledge-qa-answer-text"]')?.textContent).toBe(
      'ORG_C_VALID_ANSWER',
    );

    await act(async () => {
      testState.calls[1]?.reject(new Error('ORG_B_LATE_FAILURE'));
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="note-knowledge-qa-answer-text"]')?.textContent).toBe(
      'ORG_C_VALID_ANSWER',
    );
    expect(container.querySelector('[data-testid="note-knowledge-qa-error"]')).toBeNull();
    expect(container.textContent).not.toContain('ORG_B_LATE_FAILURE');
  });

  it('preserves initialResult on initial open mount, and clears stale result and error on close then reopen', async () => {
    const initial = makeResult('INITIAL_MOUNT_RESULT', '44444444-4444-4444-8444-444444444444');
    const { container, rerender } = await mountPanel({
      slug: 'org-a',
      open: true,
      initialResult: initial,
      initialQuestion: 'Câu hỏi ban đầu?',
    });

    // Deterministic initial mount keeps initialResult visible.
    expect(container.querySelector('[data-testid="note-knowledge-qa-answer-text"]')?.textContent).toBe(
      'INITIAL_MOUNT_RESULT',
    );

    // Closing then reopening clears the stale result cleanly.
    await rerender({ slug: 'org-a', open: false, initialResult: initial, initialQuestion: 'Câu hỏi ban đầu?' });
    expect(container.querySelector('[data-testid="note-knowledge-qa-dialog"]')).toBeNull();

    await rerender({ slug: 'org-a', open: true, initialResult: initial, initialQuestion: 'Câu hỏi ban đầu?' });
    expect(container.querySelector('[data-testid="note-knowledge-qa-dialog"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-knowledge-qa-answer"]')).toBeNull();

    // Triggering an error, then closing and reopening clears the stale error as well.
    const exampleBtn = container.querySelector('[data-testid="note-knowledge-qa-example-onboarding"]');
    expect(exampleBtn).not.toBeNull();
    await act(async () => {
      clickNode(exampleBtn!);
    });
    expect(testState.calls).toHaveLength(1);
    await act(async () => {
      testState.calls[0]?.reject(new Error('TEMP_QA_ERROR'));
    });
    await flushMicrotasks();
    expect(container.querySelector('[data-testid="note-knowledge-qa-error"]')?.textContent).toContain('TEMP_QA_ERROR');

    await rerender({ slug: 'org-a', open: false, initialResult: initial, initialQuestion: 'Câu hỏi ban đầu?' });
    await rerender({ slug: 'org-a', open: true, initialResult: initial, initialQuestion: 'Câu hỏi ban đầu?' });
    expect(container.querySelector('[data-testid="note-knowledge-qa-error"]')).toBeNull();
    expect(container.querySelector('[data-testid="note-knowledge-qa-answer"]')).toBeNull();
  });
});
