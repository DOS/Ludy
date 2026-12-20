// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 34D Slice 3 (Refs #10721):
//   - VI/EN i18n parity for notes.wikiSopAdvisor, aiMeter.features.wiki_sop_audit,
//     and commands.notes.vy.wiki_sop_audit_inputs
//   - Strictly Vy (gm) only ({gm} placeholder, zero literal coworker names, zero "trợ lý"/"assistant",
//     zero English 'My ...', zero em/en dashes)
//   - Lazy-mount behavior (#9293): closed dialog renders empty; trigger fires zero RPC calls before click
//   - Explicit click opens dialog, runs notes.wikiSopAudit, renders ProposalSurface + CoworkerAttribution
//   - Explicit human confirmation ("Tạo bản nháp mới") calls notes.create with sopStatus: 'draft', tainted: true
//     (and omits sopStatus for docKind: 'note'), never auto-publishing or overwriting active SOPs
//   - AI-off / budget / paused / busy / forbidden / empty / unavailable state banners
//   - Cross-org switch (#9331) and cache-epoch (#9364) guards discard stale in-flight responses
//   - Accessible focusable scroll region (tabIndex=0, role="region", aria-label) and >= 44px touch targets
//   - Wiring checks for AI_FEATURE_NAMES in routes/agents.tsx and advisorSlot / onboardingAdvisorSlot in routes/notes.tsx.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoteWikiSopAuditResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  currentOrg: 'org-a' as string | null,
  aiStatus: 'ready' as 'unknown' | 'ready' | 'off' | 'budgetStop',
  calls: [] as Array<{ org: string; route: string; input: unknown }>,
  handlers: new Map<string, (input: unknown, org: string) => Promise<unknown>>(),
}));

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: state.aiStatus, resetAt: null, percent: null }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
  });
  const invoke = (org: string, route: string, input: unknown) => {
    state.calls.push({ org, route, input });
    const handler = state.handlers.get(route);
    if (handler) return handler(input, org);
    return Promise.resolve({});
  };
  const makeClientProxy = (org: string, path: string[] = []): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => makeClientProxy(org, [...path, prop]),
      apply: (_t, _this, args: unknown[]) => invoke(org, path.join('.'), args[0]),
    });
  const makeOrpcProxy = (path: string[] = []): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'key') return () => path;
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const key = args && 'input' in args ? [...path, args.input] : path;
            return {
              queryKey: key,
              queryFn: () => Promise.resolve(state.client.getQueryData(key) ?? null),
            };
          };
        }
        return makeOrpcProxy([...path, prop]);
      },
    });
  return {
    orpc: makeOrpcProxy(),
    client: makeClientProxy('org-a'),
    clientForOrg: (org: string) => makeClientProxy(org),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => state.currentOrg,
    setCurrentOrg: (slug: string | null) => {
      state.currentOrg = slug;
    },
  };
});

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({
    children,
    closeLabel,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    [k: string]: unknown;
  }) => (
    <div role="dialog" data-close-label={closeLabel} {...(rest as object)}>
      {children}
    </div>
  ),
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { NoteWikiSopAdvisorDialog, NoteWikiSopAdvisorTrigger } = await import(
  '../src/components/notes/note-wiki-sop-advisor-dialog.tsx'
);

const NOTEBOOK_ID = '44444444-4444-4444-8444-444444444444';
const NOTE_ID_1 = '11111111-1111-4111-8111-111111111111';
const PACK_ID_1 = '33333333-3333-4333-8333-333333333333';

function sampleAudit(overrides: Partial<NoteWikiSopAuditResult> = {}): NoteWikiSopAuditResult {
  return {
    asOfDate: '2026-12-20',
    notebookId: NOTEBOOK_ID,
    notebookName: 'Sổ Wiki vận hành',
    language: 'vi',
    aiState: 'used',
    source: 'ai',
    tainted: true,
    humanApprovalRequired: true,
    freshnessScore: 64,
    summary: 'Điểm độ mới 64/100 trên 2 trang dùng chung: 1 SOP quá hạn rà soát và 1 lượt xác nhận hội nhập còn thiếu.',
    counts: {
      scannedPages: 2,
      sopCount: 1,
      stalePages: 1,
      overdueSopReviews: 1,
      unverifiedSops: 1,
      orphanPages: 0,
      activeOnboardingPacks: 1,
      onboardingPendingAcks: 1,
      onboardingOutdatedAcks: 0,
      onboardingOverdueAssignees: 1,
    },
    findings: [
      {
        kind: 'overdue_sop_review',
        severity: 'high',
        noteId: NOTE_ID_1,
        packId: null,
        title: 'Quy trình tiếp nhận yêu cầu khách hàng',
        reason: 'Quy trình SOP quá hạn rà soát (hạn 2026-10-01).',
        actionHint: 'Rà soát nội dung và tạo bản nháp cập nhật mới.',
      },
      {
        kind: 'onboarding_ack_gap',
        severity: 'high',
        noteId: NOTE_ID_1,
        packId: PACK_ID_1,
        title: 'Bộ SOP hội nhập nhân sự mới',
        reason: 'Còn 1 lượt chưa xác nhận đọc và 1 thành viên quá hạn.',
        actionHint: 'Nhắc thành viên xác nhận đọc đúng hạn.',
      },
    ],
    drafts: [
      {
        kind: 'sop_refresh',
        targetDocKind: 'sop',
        sourceNoteId: NOTE_ID_1,
        title: 'Bản nháp cập nhật SOP tiếp nhận yêu cầu khách hàng',
        markdown: '# Bản nháp cập nhật SOP\n\n## Các bước chính\n1. Tiếp nhận yêu cầu chuẩn hóa.',
        tags: ['sop', 'refresh-draft'],
        rationale: 'SOP hiện tại đã quá hạn rà soát.',
        tainted: true,
        humanApprovalRequired: true,
      },
      {
        kind: 'client_faq',
        targetDocKind: 'note',
        sourceNoteId: null,
        title: 'Hỏi đáp khách hàng về quy trình vận hành',
        markdown: '# Hỏi đáp khách hàng\n\n## Câu hỏi 1\nThời gian phản hồi trong 4 giờ làm việc.',
        tags: ['faq', 'client-guide'],
        rationale: 'Chưa có trang FAQ khách hàng dùng chung.',
        tainted: true,
        humanApprovalRequired: true,
      },
    ],
    truncated: false,
    ...overrides,
  };
}

function wrap(children: ReactNode, locale: 'vi' | 'en' = 'vi') {
  return (
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {children}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function findByTestId(node: FakeDomNode, testId: string): FakeDomNode | null {
  if (node.getAttribute('data-testid') === testId) return node;
  for (const child of node.childNodes) {
    const found = findByTestId(child, testId);
    if (found) return found;
  }
  return null;
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

describe('Notes Wave 34D Slice 3: Metered @Vy Wiki Freshness & FAQ/SOP Advisor UI (#10721)', () => {
  beforeEach(() => {
    state.calls.length = 0;
    state.handlers.clear();
    state.currentOrg = 'org-a';
    state.aiStatus = 'ready';
    state.client.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps VI/EN i18n parity, uses {gm} placeholder, and bans literal coworker names, assistant/trợ lý, My, and em/en dashes', () => {
    const viNs = viMessages.notes.wikiSopAdvisor;
    const enNs = en.notes.wikiSopAdvisor;
    expect(Object.keys(viNs).sort()).toEqual(Object.keys(enNs).sort());

    const literalCoworkerRe = /\b(?:Vy|Ly|Uy|Dy|My|Ty)\b/;
    const assistantRe = /\bassistant\b|trợ\s*lý|tro\s*ly/i;
    const dashRe = /[\u2013\u2014]/;

    const allNewVi = [
      ...Object.values(viNs),
      viMessages.aiMeter.features.wiki_sop_audit,
      viMessages.commands.notes.vy.wiki_sop_audit_inputs,
    ];
    const allNewEn = [
      ...Object.values(enNs),
      en.aiMeter.features.wiki_sop_audit,
      en.commands.notes.vy.wiki_sop_audit_inputs,
    ];

    for (const value of [...allNewVi, ...allNewEn]) {
      expect(value).not.toMatch(literalCoworkerRe);
      expect(value).not.toMatch(assistantRe);
      expect(value).not.toMatch(dashRe);
    }
    for (const value of allNewEn) {
      expect(value).not.toMatch(/\bMy\s+/);
    }

    const viGmKeys = Object.entries(viNs)
      .filter(([, v]) => v.includes('{gm}'))
      .map(([k]) => k)
      .sort();
    const enGmKeys = Object.entries(enNs)
      .filter(([, v]) => v.includes('{gm}'))
      .map(([k]) => k)
      .sort();
    expect(enGmKeys).toEqual(viGmKeys);
    expect(viGmKeys.length).toBeGreaterThan(0);
  });

  it('lazy-mounts closed dialog as empty and fires zero RPC calls on trigger render', () => {
    const closedHtml = renderToStaticMarkup(
      wrap(
        <NoteWikiSopAdvisorDialog
          slug="org-a"
          open={false}
          onOpenChange={() => {}}
          notebookId={NOTEBOOK_ID}
        />,
      ),
    );
    expect(closedHtml).toBe('');

    const triggerHtml = renderToStaticMarkup(
      wrap(
        <NoteWikiSopAdvisorTrigger
          slug="org-a"
          notebookId={NOTEBOOK_ID}
          notebookName="Sổ Wiki vận hành"
        />,
      ),
    );
    expect(triggerHtml).toContain('data-testid="wiki-sop-advisor-trigger"');
    expect(triggerHtml).toContain('data-ai-status="ready"');
    expect(triggerHtml).toContain('min-h-11');
    expect(state.calls).toHaveLength(0);
  });

  it('renders ProposalSurface + CoworkerAttribution, accessibility region, and every deterministic state banner in SSR', () => {
    const states: Array<NoteWikiSopAuditResult['aiState']> = [
      'used',
      'off',
      'budget',
      'paused',
      'busy',
      'forbidden',
      'unavailable',
      'empty',
    ];
    for (const aiState of states) {
      const html = renderToStaticMarkup(
        wrap(
          <NoteWikiSopAdvisorDialog
            slug="org-a"
            open={true}
            onOpenChange={() => {}}
            initialAudit={sampleAudit({
              aiState,
              source: aiState === 'used' ? 'ai' : 'deterministic',
            })}
          />,
          aiState === 'used' ? 'vi' : 'en',
        ),
      );
      expect(html).toContain('data-testid="wiki-sop-advisor-dialog"');
      expect(html).toContain('data-close-label=');
      expect(html).toContain('data-testid="wiki-sop-advisor-summary-card"');
      expect(html).toContain('border-dashed');
      expect(html).toContain('data-testid="wiki-sop-advisor-results"');
      expect(html).toContain('tabindex="0"');
      expect(html).toContain('role="region"');
      expect(html).toContain('min-h-11');
      if (aiState !== 'used') {
        expect(html).toContain(`data-testid="wiki-sop-advisor-state-${aiState}"`);
      }
      expect(html).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it('runs wikiSopAudit on click and creates new drafts ONLY on explicit human click (sopStatus: draft, tainted: true)', async () => {
    const openedNotes: string[] = [];
    const createdCallbacks: Array<{ noteId: string; docKind: 'note' | 'sop' }> = [];
    state.handlers.set('notes.wikiSopAudit', async () => sampleAudit());
    state.handlers.set('notes.create', async (input) => {
      const rec = input as { docKind: string };
      return { noteId: rec.docKind === 'sop' ? 'new-sop-draft-id' : 'new-faq-draft-id', revision: 1 };
    });

    const domHarness = createScopedDomHarness();
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    try {
      await act(async () => {
        root.render(
          wrap(
            <NoteWikiSopAdvisorTrigger
              slug="org-a"
              notebookId={NOTEBOOK_ID}
              notebookName="Sổ Wiki vận hành"
              onOpenNote={(id) => openedNotes.push(id)}
              onDraftCreated={(noteId, docKind) => createdCallbacks.push({ noteId, docKind })}
            />,
          ),
        );
      });

      expect(state.calls).toHaveLength(0);

      const trigger = findByTestId(container, 'wiki-sop-advisor-trigger');
      expect(trigger).not.toBeNull();
      await act(async () => {
        clickNode(trigger!);
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(state.calls.filter((c) => c.route === 'notes.wikiSopAudit')).toEqual([
        {
          org: 'org-a',
          route: 'notes.wikiSopAudit',
          input: { notebookId: NOTEBOOK_ID, language: 'vi' },
        },
      ]);
      expect(state.calls.filter((c) => c.route === 'notes.create')).toHaveLength(0);
      expect(findByTestId(container, 'wiki-sop-advisor-score')?.textContent).toContain('64/100');

      const createSopBtn = findByTestId(container, 'wiki-sop-advisor-create-draft-0');
      expect(createSopBtn).not.toBeNull();
      await act(async () => {
        clickNode(createSopBtn!);
      });
      await act(async () => {
        await Promise.resolve();
      });

      const sopCreateCall = state.calls.find((c) => c.route === 'notes.create');
      expect(sopCreateCall?.input).toMatchObject({
        visibility: 'org',
        notebookId: NOTEBOOK_ID,
        docKind: 'sop',
        sopStatus: 'draft',
        tainted: true,
      });
      expect(createdCallbacks).toContainEqual({ noteId: 'new-sop-draft-id', docKind: 'sop' });
      expect(findByTestId(container, 'wiki-sop-advisor-draft-created-0')).not.toBeNull();

      const createFaqBtn = findByTestId(container, 'wiki-sop-advisor-create-draft-1');
      expect(createFaqBtn).not.toBeNull();
      await act(async () => {
        clickNode(createFaqBtn!);
      });
      await act(async () => {
        await Promise.resolve();
      });

      const faqCreateCall = state.calls.filter((c) => c.route === 'notes.create')[1];
      expect(faqCreateCall).toBeDefined();
      expect(faqCreateCall!.input).toMatchObject({
        visibility: 'org',
        notebookId: NOTEBOOK_ID,
        docKind: 'note',
        tainted: true,
      });
      expect((faqCreateCall!.input as Record<string, unknown>).sopStatus).toBeUndefined();

      const openDraftBtn = findByTestId(container, 'wiki-sop-advisor-open-draft-0');
      expect(openDraftBtn).not.toBeNull();
      await act(async () => {
        clickNode(openDraftBtn!);
      });
      expect(openedNotes).toContain('new-sop-draft-id');
    } finally {
      await domHarness.teardownScopedDom();
    }
  });

  it('discards stale in-flight audit responses on cross-org switch or cache-epoch bump', async () => {
    const pending = createDeferred<NoteWikiSopAuditResult>();
    state.handlers.set('notes.wikiSopAudit', () => pending.promise);

    const domHarness = createScopedDomHarness();
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    try {
      await act(async () => {
        root.render(
          wrap(
            <NoteWikiSopAdvisorDialog
              slug="org-a"
              open={true}
              onOpenChange={() => {}}
              notebookId={NOTEBOOK_ID}
            />,
          ),
        );
      });

      state.currentOrg = 'org-b';
      bumpCacheEpoch(state.client);
      await act(async () => {
        pending.resolve(sampleAudit({ summary: 'STALE-ORG-A-LEAK' }));
        await Promise.resolve();
      });

      expect(container.textContent).not.toContain('STALE-ORG-A-LEAK');
    } finally {
      await domHarness.teardownScopedDom();
    }
  });

  it('wires AI_FEATURE_NAMES in routes/agents.tsx and advisorSlot/onboardingAdvisorSlot in routes/notes.tsx', () => {
    const agentsSource = readFileSync(
      fileURLToPath(new URL('../src/routes/agents.tsx', import.meta.url)),
      'utf8',
    );
    expect(agentsSource).toContain("'wiki_sop_audit'");

    const notesSource = readFileSync(
      fileURLToPath(new URL('../src/routes/notes.tsx', import.meta.url)),
      'utf8',
    );
    expect(notesSource).toContain('NoteWikiSopAdvisorTrigger');
    expect(notesSource).toContain('advisorSlot=');
    expect(notesSource).toContain('onboardingAdvisorSlot=');
  });
});
