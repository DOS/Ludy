// SPDX-License-Identifier: AGPL-3.0-only
// UI unit/DOM tests for Wave 26 Slice 2 (#9588, Refs #9586):
//   - Per-version author attribution (with null fallback), timestamp, AI badge, and +N / -M line delta badges
//   - All 3 compare modes (current / previous / custom any-pair) across unified & side-by-side LCS diff views
//   - Inline pre-restore confirmation warning when restoring a verified active SOP (docKind='sop', verifiedAt !== null)
//   - `canRestoreNoteVersion` gating for author, whole-org owner/admin on Wiki, branch-scoped admin, plain members, viewers
//   - Lazy drawer mount (#9293) and cross-org / cache-epoch mutation guards (#9331 / #9364)
//   - i18n vi/en key parity and zero em dashes
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_ZONE, type Note, type NoteVersion } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { computeVersionLineDeltas } from '../src/lib/note-templates.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  currentOrg: 'demo-org' as string | null,
  versions: [] as NoteVersion[],
  versionsFetchCount: 0,
  restoreCalls: [] as unknown[],
  toasts: [] as Array<{ message: string; kind?: string }>,
  holdRestore: false,
  deferredRestore: null as {
    resolve: (v: { noteId: string; revision: number }) => void;
    reject: (e: unknown) => void;
  } | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.client = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? {}],
            queryFn: async () => {
              if (path.join('.') === 'notes.versions') {
                testState.versionsFetchCount += 1;
                return testState.versions;
              }
              return [];
            },
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
      apply: (_t, _thisArg, args) => {
        if (path.join('.') === 'notes.restoreVersion') {
          testState.restoreCalls.push(args[0]);
          if (testState.holdRestore) {
            return new Promise<{ noteId: string; revision: number }>((resolve, reject) => {
              testState.deferredRestore = { resolve, reject };
            });
          }
          return Promise.resolve({ noteId: '10000000-0000-4000-8000-000000000001', revision: 5 });
        }
        return Promise.resolve({});
      },
    });
  const api = node([]);
  return {
    orpc: api,
    client: api,
    clientForOrg: () => api,
    getCurrentOrg: () => testState.currentOrg,
    queryClient: testState.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, kind?: string) => {
    testState.toasts.push({ message, ...(kind ? { kind } : {}) });
  },
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => v.slice(0, 10),
    dateTime: (v: string) => v.slice(0, 16).replace('T', ' '),
    number: (v: number | bigint | string) => String(v),
  }),
  useLocaleSetting: () => ({ locale: 'vi', setLocale: () => undefined }),
}));

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement } = await import('react');
  return {
    Sheet: ({ open = true, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-slot': 'sheet' }, children) : null,
    SheetContent: ({ closeLabel, children, ...rest }: { closeLabel: string; children?: ReactNode; [k: string]: unknown }) =>
      createElement('div', { role: 'dialog', 'data-close-label': closeLabel, ...rest }, children),
    SheetHeader: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-slot': 'sheet-header' }, children),
    SheetBody: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      createElement('div', { 'data-slot': 'sheet-body', ...rest }, children),
    SheetFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
      createElement('div', { 'data-slot': 'sheet-footer', ...rest }, children),
    SheetTitle: ({ children }: { children?: ReactNode }) => createElement('h2', { 'data-slot': 'sheet-title' }, children),
    SheetDescription: ({ children }: { children?: ReactNode }) =>
      createElement('p', { 'data-slot': 'sheet-description' }, children),
  };
});

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, createElement, useContext } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: ((next: string) => void) | undefined }>({
    value: 'unified',
  });
  return {
    Tabs: ({
      value,
      onValueChange,
      children,
    }: {
      value: string;
      onValueChange?: ((next: string) => void) | undefined;
      children?: ReactNode;
    }) => createElement(TabsCtx.Provider, { value: { value, onValueChange } }, createElement('div', {}, children)),
    TabsList: ({ children }: { children?: ReactNode }) => createElement('div', { role: 'tablist' }, children),
    TabsTrigger: ({ value, children, ...rest }: { value: string; children?: ReactNode; [k: string]: unknown }) => {
      const ctx = useContext(TabsCtx);
      return createElement(
        'button',
        {
          ...rest,
          type: 'button',
          role: 'tab',
          'aria-selected': ctx.value === value ? 'true' : 'false',
          onClick: () => ctx.onValueChange?.(value),
        },
        children,
      );
    },
  };
});

const { NoteVersionHistoryButton, canRestoreNoteVersion } = await import('../src/components/note-templates-history.tsx');

const NOTE_ID = '10000000-0000-4000-8000-000000000001';

function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    id: NOTE_ID,
    authorUserId: 'author-1',
    mine: true,
    notebookId: null,
    visibility: 'org',
    editableByOrg: true,
    parentNoteId: null,
    lastEditedBy: 'author-1',
    lastEditedByName: 'Minh Vận Hành',
    docKind: 'note',
    sopStatus: null,
    reviewDueOn: null,
    verifiedBy: null,
    verifiedByName: null,
    verifiedAt: null,
    reviewOverdue: false,
    title: 'SOP Bàn giao ca',
    body: 'Dòng 1: Kiểm kê\nDòng 2: Chốt sổ\nDòng 3: Báo cáo',
    tags: ['sop'],
    pinned: false,
    tainted: false,
    revision: 4,
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-03T10:00:00.000Z',
    archivedAt: null,
    deletedAt: null,
    links: [],
    attachments: [],
    ...overrides,
  };
}

const SAMPLE_VERSIONS: NoteVersion[] = [
  {
    id: '20000000-0000-4000-8000-000000000003',
    noteId: NOTE_ID,
    authorUserId: 'admin-1',
    authorName: 'Anh Bình Quản Trị',
    revision: 3,
    title: 'SOP Bàn giao ca',
    body: 'Dòng 1: Kiểm kê\nDòng 2: Chốt sổ tạm',
    tags: ['sop'],
    tainted: false,
    createdAt: '2026-12-03T09:00:00.000Z',
  },
  {
    id: '20000000-0000-4000-8000-000000000002',
    noteId: NOTE_ID,
    authorUserId: 'former-1',
    authorName: null,
    revision: 2,
    title: 'SOP Bàn giao ca (AI)',
    body: 'Dòng 1: Kiểm kê\nDòng 2: Chốt sổ nháp AI',
    tags: ['sop', 'ai'],
    tainted: true,
    createdAt: '2026-12-02T09:00:00.000Z',
  },
  {
    id: '20000000-0000-4000-8000-000000000001',
    noteId: NOTE_ID,
    authorUserId: 'author-1',
    authorName: 'Minh Vận Hành',
    revision: 1,
    title: 'SOP Bàn giao ca',
    body: 'Dòng 1: Kiểm kê',
    tags: ['sop'],
    tainted: false,
    createdAt: '2026-12-01T09:00:00.000Z',
  },
];

describe('Wave 26 Slice 2: Collaborative Wiki & SOP Version History (#9588)', () => {
  const resetState = () => {
    testState.currentOrg = 'demo-org';
    testState.versions = SAMPLE_VERSIONS;
    testState.versionsFetchCount = 0;
    testState.restoreCalls.length = 0;
    testState.toasts.length = 0;
    testState.holdRestore = false;
    testState.deferredRestore = null;
  };
  const domHarness = createScopedDomHarness(resetState);

  beforeEach(() => {
    resetState();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('computes per-version +N / -M line deltas against immediate predecessors', () => {
    const deltas = computeVersionLineDeltas(SAMPLE_VERSIONS);
    // Rev 1 (oldest): 1 line from empty -> +1 / -0
    expect(deltas.get(SAMPLE_VERSIONS[2]!.id)).toEqual({ addedLines: 1, removedLines: 0 });
    // Rev 2 vs Rev 1: added line 2 -> +1 / -0
    expect(deltas.get(SAMPLE_VERSIONS[1]!.id)).toEqual({ addedLines: 1, removedLines: 0 });
    // Rev 3 vs Rev 2: replaced line 2 -> +1 / -1
    expect(deltas.get(SAMPLE_VERSIONS[0]!.id)).toEqual({ addedLines: 1, removedLines: 1 });
  });

  it('matches backend restore authorization in canRestoreNoteVersion', () => {
    const wikiNote = makeNote({ mine: false, visibility: 'org', editableByOrg: true });
    const nonWikiOrg = makeNote({ mine: false, visibility: 'org', editableByOrg: false });
    const privateOther = makeNote({ mine: false, visibility: 'private', editableByOrg: false });
    const myPrivate = makeNote({ mine: true, visibility: 'private', editableByOrg: false });

    // Author on own private note (even if branch-scoped) -> allowed
    expect(
      canRestoreNoteVersion({ note: myPrivate, role: 'member', wholeOrgScope: false, editable: true }),
    ).toBe(true);
    // Whole-org owner/admin on collaborative Wiki note -> allowed
    expect(
      canRestoreNoteVersion({ note: wikiNote, role: 'owner', wholeOrgScope: true, editable: true }),
    ).toBe(true);
    expect(
      canRestoreNoteVersion({ note: wikiNote, role: 'admin', wholeOrgScope: true, editable: true }),
    ).toBe(true);
    // Branch-scoped admin or unconfirmed scope on Wiki note -> refused
    expect(
      canRestoreNoteVersion({ note: wikiNote, role: 'admin', wholeOrgScope: false, editable: true }),
    ).toBe(false);
    expect(
      canRestoreNoteVersion({ note: wikiNote, role: 'admin', wholeOrgScope: undefined, editable: true }),
    ).toBe(false);
    // Plain member or viewer on someone else's Wiki note -> refused
    expect(
      canRestoreNoteVersion({ note: wikiNote, role: 'member', wholeOrgScope: true, editable: true }),
    ).toBe(false);
    expect(
      canRestoreNoteVersion({ note: wikiNote, role: 'viewer', wholeOrgScope: true, editable: true }),
    ).toBe(false);
    // Whole-org owner on non-wiki shared note or private note -> refused
    expect(
      canRestoreNoteVersion({ note: nonWikiOrg, role: 'owner', wholeOrgScope: true, editable: true }),
    ).toBe(false);
    expect(
      canRestoreNoteVersion({ note: privateOther, role: 'owner', wholeOrgScope: true, editable: true }),
    ).toBe(false);
    // Locked / trashed / conflict -> refused
    expect(
      canRestoreNoteVersion({ note: myPrivate, role: 'owner', wholeOrgScope: true, editable: true, locked: true }),
    ).toBe(false);
    expect(
      canRestoreNoteVersion({
        note: myPrivate,
        role: 'owner',
        wholeOrgScope: true,
        editable: true,
        saveConflictOrError: true,
      }),
    ).toBe(false);
    expect(
      canRestoreNoteVersion({
        note: makeNote({ mine: true, deletedAt: '2026-12-03T10:00:00.000Z' }),
        role: 'owner',
        wholeOrgScope: true,
        editable: true,
      }),
    ).toBe(false);
  });

  it('lazily mounts drawer (#9293), renders author attribution, +N/-M deltas, AI badge, and all 3 compare modes across unified & side-by-side diffs', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const note = makeNote();
    testState.client.clear();

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.client}>
          <IntlProvider locale="vi" timeZone={DEFAULT_TIME_ZONE} messages={catalog('vi')}>
            <NoteVersionHistoryButton
              slug="demo-org"
              note={note}
              currentTitle={note.title}
              currentBody={note.body}
              currentTags={note.tags}
              canRestore
              onRestored={async () => undefined}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // Lazy mount: drawer is not rendered and versions query has not run while closed.
    expect(container.querySelector('[data-testid="note-version-history-drawer"]')).toBeNull();
    expect(testState.versionsFetchCount).toBe(0);

    // Open drawer.
    const openBtn = container.querySelector('[data-testid="note-version-history-open"]')!;
    await act(async () => {
      openBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });

    expect(container.querySelector('[data-testid="note-version-history-drawer"]')).not.toBeNull();
    expect(testState.versionsFetchCount).toBeGreaterThanOrEqual(1);

    // Author attribution (named + null fallback), AI badge, and +N / -M badges.
    expect(container.querySelector('[data-testid="note-version-author-3"]')?.textContent).toContain(
      'Lưu trước chỉnh sửa của Anh Bình Quản Trị',
    );
    expect(container.querySelector('[data-testid="note-version-author-2"]')?.textContent).toContain(
      'Lưu trước chỉnh sửa của thành viên trước đây',
    );
    expect(container.querySelector('[data-testid="note-version-item-2"]')?.textContent).toContain('AI');
    expect(container.querySelector('[data-testid="note-version-delta-3"]')?.textContent).toContain('+1/-1');
    expect(container.querySelector('[data-testid="note-version-delta-1"]')?.textContent).toContain('+1/-0');

    // Mode 1 (default 'current'): Rev #3 vs Current (#4) in unified view with role="region" + tabIndex=0 for Axe.
    const unified = container.querySelector('[data-testid="note-version-unified-view"]')!;
    expect(unified.getAttribute('role')).toBe('region');
    expect(unified.getAttribute('tabIndex') ?? unified.getAttribute('tabindex')).toBe('0');
    expect(unified.textContent).toContain('- Dòng 2: Chốt sổ tạm');
    expect(unified.textContent).toContain('+ Dòng 2: Chốt sổ');
    expect(unified.textContent).toContain('+ Dòng 3: Báo cáo');

    // Mode 2 ('previous'): Rev #3 vs its predecessor Rev #2.
    const prevModeBtn = container.querySelector('[data-testid="note-version-compare-previous"]')!;
    await act(async () => {
      prevModeBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    const prevUnified = container.querySelector('[data-testid="note-version-unified-view"]')!;
    expect(prevUnified.textContent).toContain('- Dòng 2: Chốt sổ nháp AI');
    expect(prevUnified.textContent).toContain('+ Dòng 2: Chốt sổ tạm');

    // Selecting oldest snapshot (Rev #1) in 'previous' mode handles empty baseline cleanly.
    const rev1Btn = container.querySelector('[data-testid="note-version-item-1"]')!;
    await act(async () => {
      rev1Btn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="note-version-oldest-note"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-version-unified-view"]')?.textContent).toContain('+ Dòng 1: Kiểm kê');

    // Mode 3 ('custom'): switch dropdown from default Rev #3 to Rev #2, then back to Rev #3, verifying real onChange.
    const customModeBtn = container.querySelector('[data-testid="note-version-compare-custom"]')!;
    await act(async () => {
      customModeBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    const select = container.querySelector('[data-testid="note-version-compare-target-select"]')!;
    expect(select).not.toBeNull();
    await act(async () => {
      (select as unknown as { value: string }).value = SAMPLE_VERSIONS[1]!.id;
      select.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="note-version-unified-view"]')?.textContent).toContain(
      '+ Dòng 2: Chốt sổ nháp AI',
    );
    await act(async () => {
      (select as unknown as { value: string }).value = SAMPLE_VERSIONS[0]!.id;
      select.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    const customUnified = container.querySelector('[data-testid="note-version-unified-view"]')!;
    expect(customUnified.textContent).toContain('+ Dòng 2: Chốt sổ tạm');

    // Switch to side-by-side view in custom mode -> headers reflect Rev #1 vs Rev #3 and role="region" + tabIndex=0 are set.
    const sideTab = container.querySelector('[data-testid="note-version-diff-side"]')!;
    await act(async () => {
      sideTab.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    const sideView = container.querySelector('[data-testid="note-version-side-view"]')!;
    expect(sideView.getAttribute('role')).toBe('region');
    expect(sideView.getAttribute('tabIndex') ?? sideView.getAttribute('tabindex')).toBe('0');
    expect(container.querySelector('[data-testid="note-version-side-left-heading"]')?.textContent).toContain('#1');
    expect(container.querySelector('[data-testid="note-version-side-right-heading"]')?.textContent).toContain('#3');
  });

  it('requires inline confirmation before restoring a verified active SOP and guards stale org/epoch mutations', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const verifiedSop = makeNote({
      docKind: 'sop',
      sopStatus: 'active',
      verifiedBy: 'owner-1',
      verifiedByName: 'Chị Hoa',
      verifiedAt: '2026-12-03T09:30:00.000Z',
    });

    let restoredCallbacks = 0;
    testState.client.clear();
    testState.holdRestore = true;

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.client}>
          <IntlProvider locale="vi" timeZone={DEFAULT_TIME_ZONE} messages={catalog('vi')}>
            <NoteVersionHistoryButton
              open
              hideTrigger
              slug="demo-org"
              note={verifiedSop}
              currentTitle={verifiedSop.title}
              currentBody={verifiedSop.body}
              currentTags={verifiedSop.tags}
              canRestore
              onRestored={async () => {
                restoredCallbacks += 1;
              }}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // Clicking Restore on a verified SOP opens the inline warning instead of calling restoreVersion immediately.
    const restoreBtn = container.querySelector('[data-testid="note-version-restore"]')!;
    await act(async () => {
      restoreBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(testState.restoreCalls).toHaveLength(0);
    const warning = container.querySelector('[data-testid="note-version-sop-restore-warning"]')!;
    expect(warning).not.toBeNull();
    expect(warning.textContent).toContain('Đã xác nhận hiệu lực');
    expect(warning.textContent).toContain('Cần duyệt lại');

    // Cancelling dismisses the warning without calling restore.
    const cancelConfirm = container.querySelector('[data-testid="note-version-sop-restore-cancel"]')!;
    await act(async () => {
      cancelConfirm.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="note-version-sop-restore-warning"]')).toBeNull();
    expect(testState.restoreCalls).toHaveLength(0);

    // Re-trigger and confirm -> calls restoreVersion; simulate org switch + cache epoch bump while in flight.
    await act(async () => {
      container.querySelector('[data-testid="note-version-restore"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      container.querySelector('[data-testid="note-version-sop-restore-confirm"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
    });
    expect(testState.restoreCalls).toHaveLength(1);

    // Switch org & bump cache epoch before the in-flight restore resolves -> onSuccess must NOT fire toast/onRestored.
    testState.currentOrg = 'other-org';
    bumpCacheEpoch(testState.client);
    await act(async () => {
      testState.deferredRestore?.resolve({ noteId: NOTE_ID, revision: 5 });
      await Promise.resolve();
    });
    expect(restoredCallbacks).toBe(0);
    expect(testState.toasts).toHaveLength(0);
  });

  it('keeps vi/en notes.versions keys in parity with zero em dashes', () => {
    const viKeys = Object.keys(viMessages.notes.versions).sort();
    const enKeys = Object.keys(en.notes.versions).sort();
    expect(viKeys).toEqual(enKeys);
    for (const key of viKeys) {
      expect(String(viMessages.notes.versions[key as keyof typeof viMessages.notes.versions])).not.toContain('\u2014');
      expect(String(en.notes.versions[key as keyof typeof en.notes.versions])).not.toContain('\u2014');
    }
  });
});
