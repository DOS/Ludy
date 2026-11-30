// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for StagedStatements cursor pagination (#2187): loading older pages past 100, updating
// role="status" and mobile 44px touch targets, error retry, and keeping loaded older pages when acting on an item.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { STAGED_STATEMENTS_LIMIT, type BankImportResult, type FileStatus, type StagedStatementCursor, type StagedStatementsPage } from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  firstPage: { items: [], nextCursor: null, totalCount: 0 } as StagedStatementsPage,
  firstPageFetchCount: 0,
  pagedCalls: [] as Array<{ cursor?: StagedStatementCursor; limit?: number }>,
  pagedHandler: null as null | ((input?: { cursor?: StagedStatementCursor; limit?: number }) => Promise<StagedStatementsPage>),
  confirmCalls: [] as Array<{ fileId: string }>,
  confirmHandler: null as null | ((input: { fileId: string }) => Promise<BankImportResult>),
  rejectCalls: [] as Array<{ fileId: string }>,
  toasts: [] as Array<{ message: string; tone: string }>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: Record<string, unknown> }) => {
            const route = path.join('.');
            return {
              queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
              queryFn: async () => {
                if (route === 'files.staged') {
                  testState.firstPageFetchCount += 1;
                  return testState.firstPage;
                }
                return [];
              },
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => {
            const route = path.join('.');
            return {
              mutationFn: async (input: { fileId: string }) => {
                if (route === 'bank.statementConfirm') {
                  testState.confirmCalls.push(input);
                  if (testState.confirmHandler) return testState.confirmHandler(input);
                  return { importId: 'imp-1', counts: { new: 1, duplicate: 0, ambiguous: 0, conflict: 0, invalid: 0 }, breaks: [] };
                }
                if (route === 'bank.statementReject') {
                  testState.rejectCalls.push(input);
                  return { ok: true };
                }
                return {};
              },
              ...opts,
            };
          };
        }
        if (prop === 'key') return () => path;
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    client: {
      files: {
        staged: async (input?: { cursor?: StagedStatementCursor; limit?: number }) => {
          testState.pagedCalls.push(input ?? {});
          if (testState.pagedHandler) return testState.pagedHandler(input);
          return testState.firstPage;
        },
      },
    },
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone = 'success') => {
    testState.toasts.push({ message, tone });
    return testState.toasts.length;
  },
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { StagedStatements } = await import('../src/components/staged-statements.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

const makeId = (n: number) => `0190a000-0000-7000-8000-${String(n).padStart(12, '0')}`;

const makeStagedFile = (
  index: number,
  statementOver: Partial<NonNullable<FileStatus['statement']>> = {},
): FileStatus => ({
  id: makeId(index),
  filename: `statement-${String(index).padStart(3, '0')}.xlsx`,
  contentType: 'application/zip',
  status: 'staged',
  error: null,
  proposalId: null,
  proposalStatus: null,
  voided: false,
  version: 1,
  canReextract: false,
  createdAt: `2026-10-20T01:00:${String(index % 60).padStart(2, '0')}.000Z`,
  statement: {
    state: 'staged',
    bankAccount: '1121.VCB',
    accountMask: '******1234',
    filename: `statement-${String(index).padStart(3, '0')}.xlsx`,
    lines: 2,
    newLines: 2,
    duplicateLines: 0,
    conflictLines: 0,
    feed: null,
    skippedRows: [],
    skippedRowCount: 0,
    from: '2026-10-01',
    to: '2026-10-10',
    totalIn: '500000',
    totalOut: '0',
    decidedBy: null,
    origin: { channel: 'upload', by: 'An', from: null },
    entity: { id: makeId(9000), name: 'Công ty Mẫu' },
    ...statementOver,
  },
});

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 60): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 2));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function findButton(card: FakeDomNode, label: string): FakeDomNode {
  const button = card.querySelectorAll('button').find((btn) => btn.textContent === label);
  if (!button) throw new Error(`Button not found: ${label}`);
  return button;
}

const domHarness = createScopedDomHarness();

beforeEach(() => {
  testState.queryClient.clear();
  testState.firstPageFetchCount = 0;
  testState.pagedCalls = [];
  testState.pagedHandler = null;
  testState.confirmCalls = [];
  testState.confirmHandler = null;
  testState.rejectCalls = [];
  testState.toasts = [];
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
});

async function mountStaged(locale: 'en' | 'vi' = 'en'): Promise<FakeDomNode> {
  setActiveLocale(locale);
  const body = domHarness.installScopedDom();
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  domHarness.setMountedRoot(root);
  const node: ReactNode = (
    <QueryClientProvider client={testState.queryClient}>
      <I18nProvider>
        <StagedStatements canDecide={true} refetchMs={false} />
      </I18nProvider>
    </QueryClientProvider>
  );
  await act(async () => {
    root.render(node);
    await flushAsync();
  });
  return container;
}

describe('StagedStatements DOM pagination (#2187)', () => {

  it('loads older statements past page 1 with keyset cursor, updates status, and drops load-more when finished', async () => {
    const page1Items = Array.from({ length: 100 }, (_, i) => makeStagedFile(i + 1));
    const page2Items = Array.from({ length: 5 }, (_, i) => makeStagedFile(101 + i));
    const cursor1: StagedStatementCursor = {
      createdAt: '2026-10-20T00:00:00.123456Z',
      id: makeId(100),
    };
    testState.firstPage = { items: page1Items, nextCursor: cursor1, totalCount: 105 };
    testState.pagedHandler = async (input) => {
      expect(input).toEqual({ cursor: cursor1, limit: STAGED_STATEMENTS_LIMIT });
      return { items: page2Items, nextCursor: null, totalCount: 105 };
    };

    const container = await mountStaged('en');
    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 100, 'page 1 rendered');

    const status = container.querySelector('[data-testid="staged-statements-status"]');
    expect(status?.getAttribute('role')).toBe('status');
    expect(status?.textContent).toBe('Showing 100 of 105 waiting statements (5 older remaining).');

    const loadMoreBtn = container.querySelector('[data-testid="staged-statements-load-more"]');
    expect(loadMoreBtn).not.toBeNull();
    expect(loadMoreBtn?.className).toContain('max-md:min-h-11');
    expect(loadMoreBtn?.textContent).toContain('Load older statements (5 left)');

    await act(async () => {
      clickNode(loadMoreBtn!);
      await flushAsync();
    });

    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 105, 'page 2 appended');
    expect(testState.pagedCalls).toHaveLength(1);
    expect(container.querySelector('[data-testid="staged-statements-status"]')?.textContent).toBe('Showing all 105 waiting statements.');
    expect(container.querySelector('[data-testid="staged-statements-load-more"]')).toBeNull();
  });

  it('surfaces load-older errors and keeps older loaded statements visible while acting on one', async () => {
    const page1Items = [makeStagedFile(1), makeStagedFile(2)];
    const page2Items = [makeStagedFile(3), makeStagedFile(4)];
    const cursor1: StagedStatementCursor = {
      createdAt: '2026-10-20T00:00:00.123456Z',
      id: makeId(2),
    };
    testState.firstPage = { items: page1Items, nextCursor: cursor1, totalCount: 4 };

    let failOnce = true;
    testState.pagedHandler = async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('Network busy');
      }
      return { items: page2Items, nextCursor: null, totalCount: 4 };
    };

    const container = await mountStaged('vi');
    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 2, 'page 1 loaded');
    expect(container.querySelector('[data-testid="staged-statements-status"]')?.textContent).toBe(
      'Đang hiển thị 2 trong 4 sao kê chờ nhập (còn 2 sao kê cũ hơn).',
    );

    await act(async () => {
      clickNode(container.querySelector('[data-testid="staged-statements-load-more"]')!);
      await flushAsync();
    });

    await waitUntil(() => container.querySelector('[data-testid="staged-statements-load-error"]') !== null, 'error visible');
    expect(container.querySelector('[data-testid="staged-statements-load-error"]')?.textContent).toContain('Network busy');

    // Retry succeeds and loads page 2.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="staged-statements-load-more"]')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 4, 'retry loaded page 2');
    expect(container.querySelector('[data-testid="staged-statements-load-error"]')).toBeNull();

    // Skipping statement-003 (from page 2) removes it while keeping statement-004 visible.
    const cards = container.querySelectorAll('[data-testid="staged-statement"]');
    const thirdCardButtons = cards[2]!.querySelectorAll('button');
    const skipBtn = thirdCardButtons.find((btn) => btn.textContent === 'Bỏ qua');
    expect(skipBtn).toBeDefined();

    testState.firstPage = {
      items: page1Items,
      nextCursor: cursor1,
      totalCount: 3,
    };
    await act(async () => {
      clickNode(skipBtn!);
      await flushAsync();
    });

    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 3, 'skipped page 2 item removed');
    let filenames = container.querySelectorAll('[data-testid="staged-statement"]').map((c) => c.querySelector('p')?.textContent);
    expect(filenames).toEqual(['statement-001.xlsx', 'statement-002.xlsx', 'statement-004.xlsx']);

    // Importing statement-004 (last remaining page 2 item) keeps the list clean and updates totalCount.
    const remainingCards = container.querySelectorAll('[data-testid="staged-statement"]');
    const importBtn = remainingCards[2]!.querySelectorAll('button').find((btn) => btn.textContent === 'Nhập sao kê');
    expect(importBtn).toBeDefined();
    testState.firstPage = {
      items: page1Items,
      nextCursor: null,
      totalCount: 2,
    };
    await act(async () => {
      clickNode(importBtn!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 2, 'imported page 2 item removed');
    filenames = container.querySelectorAll('[data-testid="staged-statement"]').map((c) => c.querySelector('p')?.textContent);
    expect(filenames).toEqual(['statement-001.xlsx', 'statement-002.xlsx']);
  });

  it('clears stale extra pages when firstPage refetches with a different non-null nextCursor', async () => {
    const cursor1: StagedStatementCursor = {
      createdAt: '2026-10-20T00:00:00.100000Z',
      id: makeId(2),
    };
    const cursorTail1: StagedStatementCursor = {
      createdAt: '2026-10-20T00:00:00.050000Z',
      id: makeId(4),
    };
    const cursor2: StagedStatementCursor = {
      createdAt: '2026-10-20T00:00:00.200000Z',
      id: makeId(1),
    };

    testState.firstPage = {
      items: [makeStagedFile(1), makeStagedFile(2)],
      nextCursor: cursor1,
      totalCount: 6,
    };
    testState.pagedHandler = async (input) => {
      if (input?.cursor?.id === cursor1.id) {
        return {
          items: [makeStagedFile(3), makeStagedFile(4)],
          nextCursor: cursorTail1,
          totalCount: 6,
        };
      }
      return {
        items: [makeStagedFile(2), makeStagedFile(3), makeStagedFile(4), makeStagedFile(5), makeStagedFile(6)],
        nextCursor: null,
        totalCount: 7,
      };
    };

    const container = await mountStaged('en');
    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 2, 'initial page 1 loaded');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="staged-statements-load-more"]')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 4, 'page 2 merged');
    expect(container.querySelector('[data-testid="staged-statements-status"]')?.textContent).toBe(
      'Showing 4 of 6 waiting statements (2 older remaining).',
    );

    // New item shifts page 1 so firstPage.nextCursor changes to cursor2 (still non-null).
    testState.firstPage = {
      items: [makeStagedFile(0), makeStagedFile(1)],
      nextCursor: cursor2,
      totalCount: 7,
    };
    await act(async () => {
      await testState.queryClient.invalidateQueries();
      await flushAsync();
    });

    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 2, 'stale extra cleared on cursor shift');
    const filenames = container.querySelectorAll('[data-testid="staged-statement"]').map((c) => c.querySelector('p')?.textContent);
    expect(filenames).toEqual(['statement-000.xlsx', 'statement-001.xlsx']);
    expect(container.querySelector('[data-testid="staged-statements-status"]')?.textContent).toBe(
      'Showing 2 of 7 waiting statements (5 older remaining).',
    );

    // Load older must use the fresh cursor2 rather than stale cursorTail1.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="staged-statements-load-more"]')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 7, 'fresh chain loaded from cursor2');
    expect(testState.pagedCalls.map((call) => call.cursor)).toEqual([cursor1, cursor2]);
  });

  it('keeps extra pages open when firstPage refetches with the same nextCursor', async () => {
    const cursor1: StagedStatementCursor = {
      createdAt: '2026-10-20T00:00:00.100000Z',
      id: makeId(2),
    };
    const cursorTail1: StagedStatementCursor = {
      createdAt: '2026-10-20T00:00:00.050000Z',
      id: makeId(4),
    };

    testState.firstPage = {
      items: [makeStagedFile(1), makeStagedFile(2)],
      nextCursor: cursor1,
      totalCount: 5,
    };
    testState.pagedHandler = async (input) => {
      if (input?.cursor?.id === cursor1.id) {
        return {
          items: [makeStagedFile(3), makeStagedFile(4)],
          nextCursor: cursorTail1,
          totalCount: 5,
        };
      }
      return {
        items: [makeStagedFile(5)],
        nextCursor: null,
        totalCount: 5,
      };
    };

    const container = await mountStaged('en');
    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 2, 'initial page 1 loaded');

    await act(async () => {
      clickNode(container.querySelector('[data-testid="staged-statements-load-more"]')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 4, 'page 2 merged');

    // Refetch firstPage returning equivalent nextCursor coordinates.
    const fetchesBeforeRefetch = testState.firstPageFetchCount;
    testState.firstPage = {
      items: [makeStagedFile(1), makeStagedFile(2)],
      nextCursor: { createdAt: cursor1.createdAt, id: cursor1.id },
      totalCount: 5,
    };
    await act(async () => {
      await testState.queryClient.invalidateQueries();
      await flushAsync();
    });

    await waitUntil(
      () => testState.firstPageFetchCount > fetchesBeforeRefetch,
      'firstPage refetched with equivalent nextCursor',
    );
    await act(async () => {
      await flushAsync();
    });
    expect(container.querySelectorAll('[data-testid="staged-statement"]').length).toBe(4);
    expect(container.querySelector('[data-testid="staged-statements-status"]')?.textContent).toBe(
      'Showing 4 of 5 waiting statements (1 older remaining).',
    );

    // Continuing pagination still uses cursorTail1 from activeExtra.
    await act(async () => {
      clickNode(container.querySelector('[data-testid="staged-statements-load-more"]')!);
      await flushAsync();
    });
    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 5, 'page 3 loaded from cursorTail1');
    expect(testState.pagedCalls.map((call) => call.cursor)).toEqual([cursor1, cursorTail1]);
  });

  it('keeps activeExtra totalCount when extra.fetchedAt equals listed.dataUpdatedAt in the same millisecond (#2187)', async () => {
    const cursor1: StagedStatementCursor = {
      createdAt: '2026-10-20T00:00:00.100000Z',
      id: makeId(2),
    };
    const cursorTail1: StagedStatementCursor = {
      createdAt: '2026-10-20T00:00:00.050000Z',
      id: makeId(4),
    };

    const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      testState.firstPage = {
        items: [makeStagedFile(1), makeStagedFile(2)],
        nextCursor: cursor1,
        totalCount: 5,
      };
      testState.pagedHandler = async () => ({
        items: [makeStagedFile(3), makeStagedFile(4)],
        nextCursor: cursorTail1,
        totalCount: 6,
      });

      const container = await mountStaged('en');
      await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 2, 'page 1 loaded');

      await act(async () => {
        clickNode(container.querySelector('[data-testid="staged-statements-load-more"]')!);
        await flushAsync();
      });
      await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 4, 'page 2 merged');

      expect(container.querySelector('[data-testid="staged-statements-status"]')?.textContent).toBe(
        'Showing 4 of 6 waiting statements (2 older remaining).',
      );
      expect(container.querySelector('[data-testid="staged-statements-load-more"]')?.textContent).toContain(
        'Load older statements (2 left)',
      );
    } finally {
      dateNowSpy.mockRestore();
    }
  });
});

describe('StagedStatements confirm toast (#2188, #5364)', () => {
  it('passes snapshotted skippedOnConfirm count into skippedToastSuffix even when a concurrent refetch clears skippedRowCount mid-flight', async () => {
    testState.firstPage = {
      items: [makeStagedFile(1, { skippedRowCount: 3, skippedRows: [{ rowNo: 5, amount: '100000' }] })],
      nextCursor: null,
      totalCount: 1,
    };
    let resolveConfirm!: (value: BankImportResult) => void;
    testState.confirmHandler = () =>
      new Promise<BankImportResult>((resolve) => {
        resolveConfirm = resolve;
      });

    const container = await mountStaged('en');
    await waitUntil(() => container.querySelector('[data-testid="staged-skipped-rows"]') !== null, 'skipped alert rendered');

    const card = container.querySelector('[data-testid="staged-statement"]')!;
    await act(async () => {
      clickNode(findButton(card, 'Import statement'));
      await flushAsync();
    });
    await waitUntil(() => testState.confirmCalls.length === 1, 'confirm started');

    // Concurrent SSE refetch clears skippedRowCount while confirm is still in flight.
    testState.firstPage = {
      items: [makeStagedFile(1, { skippedRowCount: 0, skippedRows: [] })],
      nextCursor: null,
      totalCount: 1,
    };
    await act(async () => {
      await testState.queryClient.invalidateQueries();
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="staged-skipped-rows"]') === null, 'skipped alert cleared by refetch');

    testState.firstPage = { items: [], nextCursor: null, totalCount: 0 };
    await act(async () => {
      resolveConfirm({
        importId: 'imp-skipped',
        counts: { new: 2, duplicate: 0, ambiguous: 1, conflict: 1, invalid: 0 },
        breaks: [],
      });
      await flushAsync();
    });

    await waitUntil(() => testState.toasts.length === 1, 'confirm toast fired');
    expect(testState.toasts).toEqual([
      { message: '4 new lines imported (3 rows without date left out)', tone: 'success' },
    ]);
    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 0, 'confirmed statement settled');
  });

  it('clears skippedOnConfirm on confirm error without leaking the count to a later confirm', async () => {
    testState.firstPage = {
      items: [
        makeStagedFile(1, { skippedRowCount: 2, skippedRows: [{ rowNo: 4, amount: '50000' }] }),
        makeStagedFile(2, { skippedRowCount: 0 }),
      ],
      nextCursor: null,
      totalCount: 2,
    };
    testState.confirmHandler = async () => {
      throw new Error('Confirm failed');
    };

    const container = await mountStaged('en');
    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 2, 'two statements rendered');
    expect(container.querySelectorAll('[data-testid="staged-skipped-rows"]')).toHaveLength(1);

    await act(async () => {
      clickNode(findButton(container.querySelectorAll('[data-testid="staged-statement"]')[0]!, 'Import statement'));
      await flushAsync();
    });

    await waitUntil(() => testState.toasts.length === 1, 'error toast fired');
    expect(testState.toasts[0]).toEqual({ message: 'Confirm failed', tone: 'error' });

    // Refetch refreshes statement 1 without skipped rows; a subsequent confirm must not carry the failed count.
    testState.firstPage = {
      items: [makeStagedFile(1, { skippedRowCount: 0 }), makeStagedFile(2, { skippedRowCount: 0 })],
      nextCursor: null,
      totalCount: 2,
    };
    await act(async () => {
      await testState.queryClient.invalidateQueries();
      await flushAsync();
    });
    await waitUntil(() => container.querySelector('[data-testid="staged-skipped-rows"]') === null, 'refetch cleared skipped alert');

    testState.firstPage = {
      items: [makeStagedFile(2, { skippedRowCount: 0 })],
      nextCursor: null,
      totalCount: 1,
    };
    testState.confirmHandler = async () => ({
      importId: 'imp-clean-1',
      counts: { new: 2, duplicate: 1, ambiguous: 0, conflict: 0, invalid: 0 },
      breaks: [],
    });
    await act(async () => {
      clickNode(findButton(container.querySelectorAll('[data-testid="staged-statement"]')[0]!, 'Import statement'));
      await flushAsync();
    });

    await waitUntil(() => testState.toasts.length === 2, 'retry success toast fired');
    expect(testState.toasts[1]).toEqual({ message: '2 new lines imported', tone: 'success' });
    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 1, 'first statement removed after confirm');

    // Confirming the second statement also emits only the plain imported toast.
    testState.firstPage = { items: [], nextCursor: null, totalCount: 0 };
    testState.confirmHandler = async () => ({
      importId: 'imp-clean-2',
      counts: { new: 3, duplicate: 0, ambiguous: 0, conflict: 0, invalid: 0 },
      breaks: [],
    });
    await act(async () => {
      clickNode(findButton(container.querySelectorAll('[data-testid="staged-statement"]')[0]!, 'Import statement'));
      await flushAsync();
    });

    await waitUntil(() => testState.toasts.length === 3, 'second confirm toast fired');
    expect(testState.toasts[2]).toEqual({ message: '3 new lines imported', tone: 'success' });
    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 0, 'second statement removed after confirm');
  });

  it('combines importedWithFeed and skippedToastSuffix accurately in English when both feed.leftOut and skipped rows exist', async () => {
    testState.firstPage = {
      items: [
        makeStagedFile(10, {
          skippedRowCount: 3,
          skippedRows: [{ rowNo: 5, amount: '100000' }],
          feed: { from: '2026-10-15', leftOut: 2 },
        }),
      ],
      nextCursor: null,
      totalCount: 1,
    };
    testState.confirmHandler = async () => ({
      importId: 'imp-feed-en',
      counts: { new: 3, duplicate: 4, ambiguous: 1, conflict: 0, invalid: 0 },
      breaks: [],
      feed: { from: '2026-10-15', leftOut: 2 },
    });

    const container = await mountStaged('en');
    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 1, 'statement mounted');

    testState.firstPage = { items: [], nextCursor: null, totalCount: 0 };
    await act(async () => {
      clickNode(findButton(container.querySelector('[data-testid="staged-statement"]')!, 'Import statement'));
      await flushAsync();
    });

    await waitUntil(() => testState.toasts.length === 1, 'combined feed+skipped toast fired');
    expect(testState.toasts).toEqual([
      {
        message: '4 new lines imported (2 skipped because your bank feed supplies lines from 15/10/2026) (3 rows without date left out)',
        tone: 'success',
      },
    ]);
    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 0, 'statement settled');
  });

  it('combines importedWithFeed and skippedToastSuffix accurately in Vietnamese when both feed.leftOut and skipped rows exist', async () => {
    testState.firstPage = {
      items: [
        makeStagedFile(11, {
          skippedRowCount: 1,
          skippedRows: [{ rowNo: 7, amount: '-25000' }],
          feed: { from: '2026-10-15', leftOut: 2 },
        }),
      ],
      nextCursor: null,
      totalCount: 1,
    };
    testState.confirmHandler = async () => ({
      importId: 'imp-feed-vi',
      counts: { new: 3, duplicate: 2, ambiguous: 0, conflict: 0, invalid: 0 },
      breaks: [],
      feed: { from: '2026-10-15', leftOut: 2 },
    });

    const container = await mountStaged('vi');
    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 1, 'statement mounted');

    testState.firstPage = { items: [], nextCursor: null, totalCount: 0 };
    await act(async () => {
      clickNode(findButton(container.querySelector('[data-testid="staged-statement"]')!, 'Nhập sao kê'));
      await flushAsync();
    });

    await waitUntil(() => testState.toasts.length === 1, 'combined Vietnamese feed+skipped toast fired');
    expect(testState.toasts).toEqual([
      {
        message: 'Đã nhập 3 dòng mới (2 dòng bỏ qua vì nguồn tự động lấy từ ngày 15/10/2026) (1 dòng thiếu ngày bị bỏ qua)',
        tone: 'success',
      },
    ]);
    await waitUntil(() => container.querySelectorAll('[data-testid="staged-statement"]').length === 0, 'Vietnamese statement settled');
  });
});
