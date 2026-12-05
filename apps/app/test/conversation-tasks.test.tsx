// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for ConversationTasks Dy task title suggestion (#6577).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConversationTaskTitleSuggestOutput } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const CONV_ID = '00000000-0000-4000-8000-0000000000c1';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  aiEnabled: true,
  autoDraft: true,
  suggestCalls: 0,
  suggestHandler: null as (() => Promise<ConversationTaskTitleSuggestOutput>) | null,
  followUpCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: 0 },
      mutations: { retry: false },
    },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: async () => {
                if (route === 'conversations.tasks') return { tasks: [] };
                if (route === 'conversations.autoDraft') return { autoDraft: testState.autoDraft };
                if (route === 'chart.get') return { positions: [] };
                if (route === 'conversations.suggestTaskTitle') {
                  testState.suggestCalls += 1;
                  if (testState.suggestHandler) return testState.suggestHandler();
                  return { ai: 'ok', title: 'Gửi báo giá 50 áo đồng phục cho khách', tainted: true };
                }
                return {};
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts?: Record<string, unknown>) => ({
            ...opts,
            mutationFn: async (input?: Record<string, unknown>) => {
              const route = path.join('.');
              if (route === 'conversations.followUp' && input) {
                testState.followUpCalls.push(input);
                return { taskId: '00000000-0000-4000-8000-0000000000t1' };
              }
              return {};
            },
          });
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts?.input !== undefined ? [...path, opts.input] : path);
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    client: {},
    queryClient: testState.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ aiEnabled: testState.aiEnabled, modules: ['kernel', 'social'], channels: { oauth: [], sandbox: true } }),
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  Link: ({ children, to, ...rest }: { children?: ReactNode; to: string } & Record<string, unknown>) => (
    <a href={to} {...rest}>
      {children}
    </a>
  ),
}));

vi.mock('../src/components/send-to-triage-dialog.tsx', () => ({
  SendToTriageDialog: () => null,
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ConversationTasks } = await import('../src/components/conversation-tasks.tsx');

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function inputValue(node: FakeDomNode, value: string): void {
  // React 19's isTextInputElement rejects <input> when node.type is ''; HTML DOM defaults untyped inputs to 'text'.
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, value);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

async function flush(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
}

describe('ConversationTasks Dy task title suggestion (#6577)', () => {
  const domHarness = createScopedDomHarness();
  let activeRoot: ReturnType<typeof createRoot> | null = null;

  afterEach(async () => {
    if (activeRoot) {
      await act(async () => {
        activeRoot?.unmount();
      });
      activeRoot = null;
    }
    testState.qc.clear();
    testState.aiEnabled = true;
    testState.autoDraft = true;
    testState.suggestCalls = 0;
    testState.suggestHandler = null;
    testState.followUpCalls = [];
    await domHarness.teardownScopedDom();
  });

  async function mountTasks() {
    domHarness.installScopedDom();
    const container = globalThis.document.createElement('div') as unknown as FakeDomNode;
    globalThis.document.body.appendChild(container as unknown as Node);
    activeRoot = createRoot(container as unknown as Element);
    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={testState.qc}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <ConversationTasks conversationId={CONV_ID} channelName="Fanpage Hoa Mai" canWrite />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await flush();
    return container;
  }

  it('pre-fills an editable Dy suggestion with tainted hint, never auto-saves, and saves edited title on click', async () => {
    const container = await mountTasks();
    const addBtn = container.querySelector('[data-testid="conversation-task-add"]')!;
    await act(async () => clickNode(addBtn));
    await flush();

    const input = container.querySelector(`#task-title-${CONV_ID}`)!;
    expect(input.value).toBe('Gửi báo giá 50 áo đồng phục cho khách');
    expect(container.querySelector('[data-testid="conversation-task-suggested-badge"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="conversation-task-tainted-hint"]')).not.toBeNull();
    expect(testState.followUpCalls).toHaveLength(0);

    await act(async () => inputValue(input, 'Gửi báo giá 50 áo đồng phục (đã chỉnh)'));
    const form = container.querySelector('[data-testid="conversation-task-form"]')!;
    await act(async () => {
      form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await flush();

    expect(testState.followUpCalls).toHaveLength(1);
    expect(testState.followUpCalls[0]).toMatchObject({
      conversationId: CONV_ID,
      title: 'Gửi báo giá 50 áo đồng phục (đã chỉnh)',
    });
  });

  it('does not overwrite if the user already typed before the suggestion resolves', async () => {
    let resolveSuggest!: (v: ConversationTaskTitleSuggestOutput) => void;
    testState.suggestHandler = () =>
      new Promise<ConversationTaskTitleSuggestOutput>((resolve) => {
        resolveSuggest = resolve;
      });

    const container = await mountTasks();
    const addBtn = container.querySelector('[data-testid="conversation-task-add"]')!;
    await act(async () => clickNode(addBtn));
    await flush();

    const input = container.querySelector(`#task-title-${CONV_ID}`)!;
    expect(input.value).toBe('');
    await act(async () => inputValue(input, 'Việc người dùng tự nhập'));

    await act(async () => {
      resolveSuggest({ ai: 'ok', title: 'Gợi ý đến muộn', tainted: true });
    });
    await flush();

    expect(input.value).toBe('Việc người dùng tự nhập');
  });

  it('leaves the title field empty when AI is off or AI budget is spent', async () => {
    testState.aiEnabled = false;
    const containerOff = await mountTasks();
    await act(async () => clickNode(containerOff.querySelector('[data-testid="conversation-task-add"]')!));
    await flush();
    expect(containerOff.querySelector(`#task-title-${CONV_ID}`)!.value).toBe('');
    expect(containerOff.querySelector('[data-testid="conversation-task-suggested-badge"]')).toBeNull();
    expect(testState.suggestCalls).toBe(0);

    await act(async () => {
      activeRoot?.unmount();
    });
    activeRoot = null;
    testState.qc.clear();
    await domHarness.teardownScopedDom();

    testState.aiEnabled = true;
    testState.suggestHandler = async () => ({ ai: 'budget', title: null, tainted: true });
    const containerBudget = await mountTasks();
    await act(async () => clickNode(containerBudget.querySelector('[data-testid="conversation-task-add"]')!));
    await flush();
    expect(containerBudget.querySelector(`#task-title-${CONV_ID}`)!.value).toBe('');
    expect(containerBudget.querySelector('[data-testid="conversation-task-suggested-badge"]')).toBeNull();
    expect(testState.suggestCalls).toBe(1);
  });
});
