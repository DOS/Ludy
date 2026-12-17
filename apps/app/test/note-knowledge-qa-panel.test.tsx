// SPDX-License-Identifier: AGPL-3.0-only
// Unit & mounted DOM tests for Wave 26 Slice 3 (#9589, Refs #9586):
// @Vy SOP-Aware Grounded Q&A UI (scope pills, notebook filter, inline clickable [1] citation chips,
// SOP trust badges, 1-click Copy with sources, explicit human-click Save as private note preserving
// [[wikilinks]] & tainted metadata, lazy mount #9293, cache-epoch guard #9364, Home Vy SOP routing,
// ?askVy=1&askQ=... parsing, and EN/VI i18n parity).
import { QueryClient, QueryClientProvider, defaultScheduler, notifyManager } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  type NoteKnowledgeCitation,
  type NoteKnowledgeQaResult,
  type NoteWritten,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { matchHomeVyTargets } from '../src/lib/home-vy.ts';
import { parseNotesSearch } from '../src/lib/notes.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

interface DeferredQaCall {
  slug: string;
  input: Record<string, unknown>;
  resolve: (value: NoteKnowledgeQaResult) => void;
  reject: (reason?: unknown) => void;
}

interface DeferredCreateCall {
  slug: string;
  input: Record<string, unknown>;
  resolve: (value: NoteWritten) => void;
  reject: (reason?: unknown) => void;
}

const mockState = vi.hoisted(() => ({
  qaCalls: [] as DeferredQaCall[],
  createCalls: [] as DeferredCreateCall[],
}));

vi.mock('../src/lib/api.ts', () => ({
  clientForOrg: (slug: string) => ({
    notes: {
      knowledgeQa: (input: Record<string, unknown>) =>
        new Promise<NoteKnowledgeQaResult>((resolve, reject) => {
          mockState.qaCalls.push({ slug, input, resolve, reject });
        }),
      create: (input: Record<string, unknown>) =>
        new Promise<NoteWritten>((resolve, reject) => {
          mockState.createCalls.push({ slug, input, resolve, reject });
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

const {
  NoteKnowledgeQaPanel,
  buildKnowledgeQaSavedNotePayload,
  formatKnowledgeQaCopyText,
  parseAnswerCitationSegments,
} = await import('../src/components/notes/note-knowledge-qa-panel.tsx');

const ACTIVE_VERIFIED_SOP: NoteKnowledgeCitation = {
  noteId: '11111111-1111-4111-8111-111111111111',
  title: 'Quy trình hoàn tiền',
  visibility: 'org',
  editableByOrg: true,
  revision: 3,
  updatedAt: '2026-12-10T09:00:00Z',
  excerpt: 'Khách hàng được hoàn tiền trong 7 ngày khi sản phẩm có lỗi kỹ thuật.',
  docKind: 'sop',
  sopStatus: 'active',
  reviewDueOn: '2099-01-01',
  reviewOverdue: false,
  verifiedAt: '2026-12-01T08:00:00Z',
  notebookName: 'Sổ tay CSKH',
};

const OVERDUE_SOP: NoteKnowledgeCitation = {
  noteId: '22222222-2222-4222-8222-222222222222',
  title: 'SOP bảo hành',
  visibility: 'org',
  editableByOrg: false,
  revision: 2,
  updatedAt: '2026-11-10T09:00:00Z',
  excerpt: 'Thời hạn bảo hành 12 tháng.',
  docKind: 'sop',
  sopStatus: 'active',
  reviewDueOn: '2025-01-01',
  reviewOverdue: true,
  verifiedAt: '2024-06-01T08:00:00Z',
};

const DRAFT_SOP: NoteKnowledgeCitation = {
  noteId: '33333333-3333-4333-8333-333333333333',
  title: 'SOP đổi trả mới',
  visibility: 'private',
  editableByOrg: false,
  revision: 1,
  updatedAt: '2026-12-12T09:00:00Z',
  excerpt: 'Đề xuất đổi trả trong 14 ngày.',
  docKind: 'sop',
  sopStatus: 'draft',
  reviewOverdue: false,
  verifiedAt: null,
};

const NOTEBOOKS = [
  { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Sổ tay CSKH', visibility: 'org' as const },
  { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Ghi chú riêng', visibility: 'private' as const },
];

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

function renderSsr(locale: 'vi' | 'en', node: ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('Wave 26 Slice 3 pure helpers, Home Vy SOP routing & i18n (#9589)', () => {
  it('parses inline [1]/[2] citation markers strictly within 1..citationCount', () => {
    expect(parseAnswerCitationSegments('Theo [1] và [2], bỏ qua [9].', 2)).toEqual([
      { type: 'text', value: 'Theo ' },
      { type: 'citation', index: 0, label: '[1]' },
      { type: 'text', value: ' và ' },
      { type: 'citation', index: 1, label: '[2]' },
      { type: 'text', value: ', bỏ qua [9].' },
    ]);
    expect(parseAnswerCitationSegments('Không có trích dẫn', 2)).toEqual([
      { type: 'text', value: 'Không có trích dẫn' },
    ]);
    expect(parseAnswerCitationSegments('Giữ nguyên [1] khi không có nguồn', 0)).toEqual([
      { type: 'text', value: 'Giữ nguyên [1] khi không có nguồn' },
    ]);
  });

  it('formats copy-with-sources text and builds private note payload with [[wikilinks]] and tainted flag', () => {
    const aiResult: NoteKnowledgeQaResult = {
      ai: 'used',
      answer: 'Hoàn tiền trong 7 ngày [1], bảo hành 12 tháng [2].',
      citations: [ACTIVE_VERIFIED_SOP, OVERDUE_SOP],
      matchedCount: 2,
      tainted: true,
    };

    const copiedVi = formatKnowledgeQaCopyText('Chính sách hoàn tiền?', aiResult, 'vi');
    expect(copiedVi).toContain('Câu hỏi: Chính sách hoàn tiền?');
    expect(copiedVi).toContain('[1] Quy trình hoàn tiền (SOP: Đang áp dụng, đã xác nhận, Sổ tay CSKH)');
    expect(copiedVi).toContain('[2] SOP bảo hành (SOP: Quá hạn rà soát)');
    expect(copiedVi).not.toContain('\u2014');

    const aiPayload = buildKnowledgeQaSavedNotePayload('Chính sách hoàn tiền?', aiResult, 'vi');
    expect(aiPayload.visibility).toBe('private');
    expect(aiPayload.tainted).toBe(true);
    expect(aiPayload.title).toBe('Hỏi Vy: Chính sách hoàn tiền?');
    expect(aiPayload.body).toContain(`[[${ACTIVE_VERIFIED_SOP.noteId}|Quy trình hoàn tiền]]`);
    expect(aiPayload.body).toContain(`[[${OVERDUE_SOP.noteId}|SOP bảo hành]]`);
    expect(aiPayload.tags).toEqual(['vy-qa']);

    const detPayload = buildKnowledgeQaSavedNotePayload(
      'Refund policy?',
      { ...aiResult, ai: 'off', tainted: false },
      'en',
    );
    expect(detPayload.visibility).toBe('private');
    expect(detPayload.tainted).toBe(false);
    expect(detPayload.title).toBe('Ask Vy: Refund policy?');

    // Even when AI is off, quoting a tainted source citation preserves tainted: true on the saved note.
    const taintedSourcePayload = buildKnowledgeQaSavedNotePayload(
      'Refund policy?',
      {
        ...aiResult,
        ai: 'off',
        tainted: false,
        citations: [{ ...ACTIVE_VERIFIED_SOP, tainted: true }],
      },
      'en',
    );
    expect(taintedSourcePayload.tainted).toBe(true);
  });

  it('routes Vietnamese SOP/Wiki keywords from Home Vy to /$slug/notes?askVy=1&askQ=<prompt> and parses askQ in parseNotesSearch', () => {
    const ctx = {
      modules: ['kernel', 'finance', 'notes', 'projects', 'meetings'],
      role: 'owner' as const,
      canApproveFinance: true,
    };
    for (const prompt of [
      'Quy trình đón nhân sự mới như thế nào?',
      'SOP xuất kho hiện tại',
      'Nội quy nghỉ phép của công ty',
      'Chính sách hoàn tiền cho khách hàng?',
    ]) {
      const hits = matchHomeVyTargets(prompt, ctx);
      expect(hits[0], `expected askNotes first for "${prompt}"`).toEqual({
        id: 'askNotes',
        to: '/$slug/notes',
        search: { askVy: '1', askQ: prompt },
      });
      expect(hits.filter((c) => c.to === '/$slug/notes')).toHaveLength(1);
    }

    // Disabled notes module never emits askNotes.
    expect(
      matchHomeVyTargets('Quy trình onboarding', {
        modules: ['kernel', 'finance'],
        role: 'owner',
        canApproveFinance: true,
      }).map((c) => c.id),
    ).not.toContain('askNotes');

    expect(parseNotesSearch({ askVy: '1', askQ: '  Quy trình hoàn tiền?  ' })).toEqual({
      askVy: '1',
      askQ: 'Quy trình hoàn tiền?',
    });
    expect(parseNotesSearch({ askVy: '1', askQ: '   ' })).toEqual({ askVy: '1' });

    // EN/VI parity for new keys.
    expect(viMessages.overview.vy.chips.askNotes).toBeTruthy();
    expect(en.overview.vy.chips.askNotes).toBeTruthy();
    expect(Object.keys(viMessages.notes.knowledgeQa.scopes).sort()).toEqual(
      Object.keys(en.notes.knowledgeQa.scopes).sort(),
    );
  });

  it('lazy-mounts null when closed (#9293) and renders scope pills, inline [1] chips, and SOP trust badges when open', () => {
    const closedHtml = renderSsr(
      'vi',
      <NoteKnowledgeQaPanel
        slug="hoa-sen"
        open={false}
        onOpenChange={vi.fn()}
        onSelectCitation={vi.fn()}
      />,
    );
    expect(closedHtml).toBe('');

    const result: NoteKnowledgeQaResult = {
      ai: 'used',
      answer: 'Hoàn tiền trong 7 ngày [1]. Lưu ý bảo hành [2] và bản nháp [3].',
      citations: [ACTIVE_VERIFIED_SOP, OVERDUE_SOP, DRAFT_SOP],
      matchedCount: 3,
      tainted: true,
    };
    const openHtml = renderSsr(
      'vi',
      <NoteKnowledgeQaPanel
        slug="hoa-sen"
        open
        onOpenChange={vi.fn()}
        onSelectCitation={vi.fn()}
        notebooks={NOTEBOOKS}
        initialQuestion="Quy trình hoàn tiền?"
        initialResult={result}
      />,
    );
    expect(openHtml).toContain('data-testid="note-knowledge-qa-scope-all"');
    expect(openHtml).toContain('data-testid="note-knowledge-qa-scope-active_sop"');
    expect(openHtml).toContain('data-testid="note-knowledge-qa-scope-org"');
    expect(openHtml).toContain('data-testid="note-knowledge-qa-scope-private"');
    expect(openHtml).toContain('data-testid="note-knowledge-qa-notebook-select"');
    expect(openHtml).toContain('data-testid="note-knowledge-qa-inline-cite-1"');
    expect(openHtml).toContain('data-testid="note-knowledge-qa-inline-cite-2"');
    expect(openHtml).toContain('data-testid="note-knowledge-qa-inline-cite-3"');
    expect(openHtml).toContain('data-testid="note-knowledge-qa-trust-verified"');
    expect(openHtml).toContain('Đã xác nhận');
    expect(openHtml).toContain('Quá hạn rà soát');
    expect(openHtml).toContain('SOP · Bản nháp');
    expect(openHtml).toContain('data-testid="note-knowledge-qa-copy-btn"');
    expect(openHtml).toContain('data-testid="note-knowledge-qa-save-note-btn"');
  });
});

describe('NoteKnowledgeQaPanel DOM interactions, Save-as-Note & cache-epoch guards (#9589)', () => {
  const domHarness = createScopedDomHarness();
  let clients: QueryClient[] = [];

  beforeEach(() => {
    mockState.qaCalls = [];
    mockState.createCalls = [];
    clients = [];
    notifyManager.setScheduler(queueMicrotask);
  });

  afterEach(async () => {
    try {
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

  async function mountPanel(props: {
    slug: string;
    open: boolean;
    canSaveAsNote?: boolean;
    initialQuestion?: string;
    initialResult?: NoteKnowledgeQaResult | null;
    onSelectCitation?: (c: NoteKnowledgeCitation) => void;
    onOpenChange?: (open: boolean) => void;
    onSavedNoteCreated?: (w: NoteWritten) => void;
    onOpenSavedNote?: (noteId: string) => void;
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

    await act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <IntlProvider locale="vi" timeZone={DEFAULT_TIME_ZONE} messages={catalog('vi')}>
            <NoteKnowledgeQaPanel
              slug={props.slug}
              open={props.open}
              onOpenChange={props.onOpenChange ?? vi.fn()}
              onSelectCitation={props.onSelectCitation ?? vi.fn()}
              notebooks={NOTEBOOKS}
              canSaveAsNote={props.canSaveAsNote ?? true}
              onSavedNoteCreated={props.onSavedNoteCreated}
              onOpenSavedNote={props.onOpenSavedNote}
              initialQuestion={props.initialQuestion}
              initialResult={props.initialResult}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    return { container, queryClient };
  }

  it('forwards selected scope pill to knowledgeQa, navigates on inline [1] click, copies with sources, and saves private note only on explicit click', async () => {
    const onSelectCitation = vi.fn();
    const onOpenChange = vi.fn();
    const onSavedNoteCreated = vi.fn();
    const onOpenSavedNote = vi.fn();
    const writeText = vi.fn(async (_text: string) => undefined);
    const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText } },
      configurable: true,
    });

    try {
      const { container } = await mountPanel({
        slug: 'hoa-sen',
        open: true,
        onSelectCitation,
        onOpenChange,
        onSavedNoteCreated,
        onOpenSavedNote,
      });

      // Private scope retains shared org notebooks (since private notes may live in org notebooks).
      const privatePill = container.querySelector('[data-testid="note-knowledge-qa-scope-private"]');
      expect(privatePill).not.toBeNull();
      await act(async () => {
        clickNode(privatePill!);
      });
      const nbSelect = container.querySelector('[data-testid="note-knowledge-qa-notebook-select"]');
      expect(nbSelect?.textContent).toContain('Sổ tay CSKH');

      // Switch scope to active_sop and submit an example question.
      const activeSopPill = container.querySelector('[data-testid="note-knowledge-qa-scope-active_sop"]');
      expect(activeSopPill).not.toBeNull();
      await act(async () => {
        clickNode(activeSopPill!);
      });

      const exampleBtn = container.querySelector('[data-testid="note-knowledge-qa-example-policy"]');
      expect(exampleBtn).not.toBeNull();
      await act(async () => {
        clickNode(exampleBtn!);
      });

      expect(mockState.qaCalls).toHaveLength(1);
      expect(mockState.qaCalls[0]?.input).toMatchObject({
        scope: 'active_sop',
        language: 'vi',
      });

      // Resolve AI answer with inline [1] citation.
      await act(async () => {
        mockState.qaCalls[0]?.resolve({
          ai: 'used',
          answer: 'Khách hàng được hoàn tiền trong 7 ngày [1].',
          citations: [ACTIVE_VERIFIED_SOP],
          matchedCount: 1,
          tainted: true,
        });
      });
      await flushMicrotasks();

      // Never auto-creates a note before explicit user click.
      expect(mockState.createCalls).toHaveLength(0);

      // 1-click Copy with sources.
      const copyBtn = container.querySelector('[data-testid="note-knowledge-qa-copy-btn"]');
      expect(copyBtn).not.toBeNull();
      await act(async () => {
        clickNode(copyBtn!);
      });
      await flushMicrotasks();
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText.mock.calls[0]?.[0]).toContain('Quy trình hoàn tiền');

      // Explicit human click on "Lưu thành ghi chú riêng".
      const saveBtn = container.querySelector('[data-testid="note-knowledge-qa-save-note-btn"]');
      expect(saveBtn).not.toBeNull();
      await act(async () => {
        clickNode(saveBtn!);
      });
      expect(mockState.createCalls).toHaveLength(1);
      expect(mockState.createCalls[0]?.input).toMatchObject({
        visibility: 'private',
        tainted: true,
        tags: ['vy-qa'],
      });
      expect(String(mockState.createCalls[0]?.input.body)).toContain(
        `[[${ACTIVE_VERIFIED_SOP.noteId}|Quy trình hoàn tiền]]`,
      );

      const savedId = '99999999-9999-4999-8999-999999999999';
      await act(async () => {
        mockState.createCalls[0]?.resolve({ noteId: savedId, revision: 1 });
      });
      await flushMicrotasks();
      expect(onSavedNoteCreated).toHaveBeenCalledWith({ noteId: savedId, revision: 1 });

      // Click "Mở ghi chú" to jump straight to the newly created private note.
      const openSavedBtn = container.querySelector('[data-testid="note-knowledge-qa-open-saved-note"]');
      expect(openSavedBtn).not.toBeNull();
      await act(async () => {
        clickNode(openSavedBtn!);
      });
      expect(onOpenSavedNote).toHaveBeenCalledWith(savedId);

      // Click inline [1] citation chip to jump directly to the cited SOP.
      const inlineCite = container.querySelector('[data-testid="note-knowledge-qa-inline-cite-1"]');
      expect(inlineCite).not.toBeNull();
      await act(async () => {
        clickNode(inlineCite!);
      });
      expect(onSelectCitation).toHaveBeenCalledWith(ACTIVE_VERIFIED_SOP);
      expect(onOpenChange).toHaveBeenCalledWith(false);

      // Switching scope clears stale answer so old-scope citations are never shown under a different scope pill.
      const orgPill = container.querySelector('[data-testid="note-knowledge-qa-scope-org"]');
      expect(orgPill).not.toBeNull();
      await act(async () => {
        clickNode(orgPill!);
      });
      expect(container.querySelector('[data-testid="note-knowledge-qa-answer"]')).toBeNull();
    } finally {
      if (originalNavigatorDescriptor) {
        Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
      } else {
        delete (globalThis as { navigator?: unknown }).navigator;
      }
    }
  });

  it('drops stale in-flight Q&A responses when QueryClient cache epoch bumps (#9364) and hides Save button for viewers', async () => {
    const { container, queryClient } = await mountPanel({
      slug: 'hoa-sen',
      open: true,
      canSaveAsNote: false,
    });

    const exampleBtn = container.querySelector('[data-testid="note-knowledge-qa-example-onboarding"]');
    await act(async () => {
      clickNode(exampleBtn!);
    });
    expect(mockState.qaCalls).toHaveLength(1);

    // Simulate org-switch / logout cache clear bumping epoch mid-flight.
    bumpCacheEpoch(queryClient);

    await act(async () => {
      mockState.qaCalls[0]?.resolve({
        ai: 'used',
        answer: 'STALE_EPOCH_ANSWER',
        citations: [ACTIVE_VERIFIED_SOP],
        matchedCount: 1,
        tainted: true,
      });
    });
    await flushMicrotasks();

    expect(container.querySelector('[data-testid="note-knowledge-qa-answer"]')).toBeNull();
    expect(container.textContent).not.toContain('STALE_EPOCH_ANSWER');

    // Viewer does not see Save-as-private-note button even when an answer renders.
    const viewerHtml = renderSsr(
      'vi',
      <NoteKnowledgeQaPanel
        slug="hoa-sen"
        open
        canSaveAsNote={false}
        onOpenChange={vi.fn()}
        onSelectCitation={vi.fn()}
        initialResult={{
          ai: 'off',
          answer: '[1] Quy trình hoàn tiền',
          citations: [ACTIVE_VERIFIED_SOP],
          matchedCount: 1,
          tainted: false,
        }}
      />,
    );
    expect(viewerHtml).not.toContain('data-testid="note-knowledge-qa-save-note-btn"');
    expect(viewerHtml).toContain('data-testid="note-knowledge-qa-copy-btn"');
  });
});
