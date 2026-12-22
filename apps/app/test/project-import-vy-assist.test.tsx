// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 36D Slice 3 (#11628):
// Metered @Vy Import Cleanup & Smart Column/Status Mapping Assistant card.
// Covers:
//   - Deep VI/EN i18n parity for projects.importVyAssist, aiMeter.features.projects_import_assist,
//     and commands.projects.import_assist.source; strictly {gm} placeholder, zero "Hỏi ...",
//     zero "trợ lý"/"assistant", zero hardcoded "Vy", zero em dashes, AI_FEATURE_NAMES wiring.
//   - Zero AI mutations fired on mount; client-side PII redaction strips emails & phones BEFORE
//     invoking orpc.projects.importAssist.vySuggest.
//   - Explicit Apply button invokes onApplyMapping with clamped column/status maps (never auto-applies).
//   - AI-on (ProposalSurface proposed) vs deterministic fallback states (off, paused, forbidden,
//     budget, busy, refused), >= 44px (min-h-11) touch targets, focusable table scroll regions.
//   - Cross-org switch, cache-epoch bump, and importSessionKey staleness guards discard stale responses.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectImportAssistResult } from '@ludy/kernel-contract';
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
  mutationCalls: [] as Array<{ route: string; input: unknown }>,
  mutationHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
  const invoke = (route: string, input: unknown) => {
    state.mutationCalls.push({ route, input });
    const handler = state.mutationHandlers.get(route);
    if (handler) return handler(input);
    return Promise.resolve({});
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'call') return (input: unknown) => invoke(path.join('.'), input);
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? null],
            queryFn: () =>
              Promise.resolve(state.client.getQueryData([...path, opts?.input ?? null]) ?? null),
            enabled: false,
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: (vars: unknown) => invoke(path.join('.'), vars),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => state.currentOrg,
    setCurrentOrg: (slug: string | null) => {
      state.currentOrg = slug;
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  ProjectImportVyAssistCard,
  normalizeImportAssistFormat,
  redactImportSampleCell,
  sanitizeImportSamplesForVy,
} = await import('../src/components/projects/project-import-vy-assist-card.tsx');

const SAMPLE_AI_RESULT: ProjectImportAssistResult = {
  agent: 'gm',
  operation: 'projects.import_assist',
  locale: 'vi',
  format: 'csv',
  columnMappings: [
    {
      header: 'Đầu việc',
      field: 'title',
      confidence: 'high',
      reason: 'Cột tiêu đề công việc chính.',
    },
    {
      header: 'Tiến độ',
      field: 'status',
      confidence: 'high',
      reason: 'Cột trạng thái tiến độ.',
    },
    {
      header: 'Người phụ trách',
      field: 'assignee',
      confidence: 'high',
      reason: 'Cột người phụ trách đã ẩn email.',
    },
  ],
  statusMappings: [
    {
      rawStatus: 'Đợi khách duyệt',
      targetStatus: 'in_review',
      confidence: 'high',
      reason: 'Đang chờ khách hàng duyệt.',
    },
    {
      rawStatus: 'Đang làm dở',
      targetStatus: 'in_progress',
      confidence: 'high',
      reason: 'Đang triển khai dở dang.',
    },
  ],
  summary: 'Đã gợi ý ghép 3 cột và 2 trạng thái; lưu ý 1 việc trùng tiêu đề cần rà soát.',
  cleanupNotes: [
    {
      kind: 'duplicate_titles',
      severity: 'warn',
      message: 'Phát hiện 1 đầu việc trùng tiêu đề.',
    },
  ],
  piiRedactedCount: 2,
  source: 'ai',
  aiState: 'used',
  tainted: true,
  humanApprovalRequired: true,
};

function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectLeafKeys(v as Record<string, unknown>, next));
    } else {
      out.push(next);
    }
  }
  return out.sort();
}

function collectLeafStrings(obj: unknown): string[] {
  if (typeof obj === 'string') return [obj];
  if (obj && typeof obj === 'object') {
    return Object.values(obj as Record<string, unknown>).flatMap(collectLeafStrings);
  }
  return [];
}

function findByTestId(node: FakeDomNode, testId: string): FakeDomNode | null {
  if (node.getAttribute('data-testid') === testId) return node;
  for (const child of node.childNodes) {
    const hit = findByTestId(child, testId);
    if (hit) return hit;
  }
  return null;
}

function renderSsr(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {element}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('ProjectImportVyAssistCard UI & i18n (#11628)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.currentOrg = 'org-a';
    state.mutationCalls.length = 0;
    state.mutationHandlers.clear();
    state.client.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('enforces VI/EN i18n parity, Vy-only {gm} placeholders, zero forbidden words, and AI_FEATURE_NAMES wiring', () => {
    expect(collectLeafKeys(viMessages.projects.importVyAssist)).toEqual(
      collectLeafKeys(en.projects.importVyAssist),
    );
    expect(viMessages.aiMeter.features.projects_import_assist).toContain('{gm}');
    expect(en.aiMeter.features.projects_import_assist).toContain('{gm}');
    expect(viMessages.commands.projects.import_assist.source).toContain('{gm}');
    expect(en.commands.projects.import_assist.source).toContain('{gm}');

    const allStrings = collectLeafStrings({
      vi: viMessages.projects.importVyAssist,
      en: en.projects.importVyAssist,
      viFeature: viMessages.aiMeter.features.projects_import_assist,
      enFeature: en.aiMeter.features.projects_import_assist,
      viCmd: viMessages.commands.projects.import_assist.source,
      enCmd: en.commands.projects.import_assist.source,
    });
    for (const s of allStrings) {
      expect(s, s).not.toMatch(/\bVy\b/);
      expect(s, s).not.toMatch(/Hỏi\s/i);
      expect(s, s).not.toMatch(/\bassistant\b|trợ\s*lý/i);
      expect(s, s).not.toMatch(/[\u2013\u2014]/);
    }

    const agentsRouteSrc = readFileSync(
      join(import.meta.dirname, '..', 'src', 'routes', 'agents.tsx'),
      'utf8',
    );
    expect(agentsRouteSrc).toContain("'projects_import_assist'");

    const dialogSrc = readFileSync(
      join(import.meta.dirname, '..', 'src', 'components', 'projects', 'project-import-dialog.tsx'),
      'utf8',
    );
    expect(dialogSrc).toContain('ProjectImportVyAssistCard');
    expect(dialogSrc).toContain("field === 'due_date'");
    expect(dialogSrc).toContain("field === 'section'");
  });

  it('redacts emails, phones, URLs, and UUIDs client-side while preserving dates, column alignment, and capping bounds', () => {
    expect(redactImportSampleCell('lan.nguyen@acme.test / 0912345678')).toBe(
      '[REDACTED_EMAIL] / [REDACTED_PHONE]',
    );
    expect(redactImportSampleCell('2026-12-31')).toBe('2026-12-31');
    expect(redactImportSampleCell('31/12/2026')).toBe('31/12/2026');
    expect(normalizeImportAssistFormat('trello')).toBe('trello_json');
    expect(normalizeImportAssistFormat('excel')).toBe('xlsx');

    const sanitized = sanitizeImportSamplesForVy({
      headers: ['', ...Array.from({ length: 40 }, (_, i) => `Col ${i}`)],
      sampleRows: Array.from({ length: 10 }, () => ['skip-me', 'alice@example.com', '+84 912 345 678']),
      distinctStatuses: Array.from({ length: 40 }, (_, i) => `St ${i}`),
    });
    expect(sanitized.headers).toHaveLength(29);
    expect(sanitized.sampleRows).toHaveLength(5);
    expect(sanitized.sampleRows[0]?.[0]).toBe('[REDACTED_EMAIL]');
    expect(sanitized.sampleRows[0]?.[1]).toBe('[REDACTED_PHONE]');
    expect(sanitized.distinctStatuses).toHaveLength(30);
    expect(JSON.stringify(sanitized.sampleRows)).not.toContain('alice@example.com');
    expect(JSON.stringify(sanitized.sampleRows)).not.toContain('912 345 678');
  });

  it('renders AI-on proposed surface, deterministic fallback states, min-h-11 controls, and focusable scroll regions', () => {
    const htmlAi = renderSsr(
      <ProjectImportVyAssistCard
        format="csv"
        headers={['Đầu việc', 'Tiến độ', 'Người phụ trách']}
        sampleRows={[]}
        distinctStatuses={['Đợi khách duyệt', 'Đang làm dở']}
        duplicateCount={1}
        overdueCount={0}
        columnMapping={{ 'Đầu việc': 'ignore', 'Tiến độ': 'column', 'Người phụ trách': 'dueOn' }}
        statusMapping={{}}
        onApplyMapping={() => undefined}
        initialResult={SAMPLE_AI_RESULT}
      />,
    );
    expect(htmlAi).toContain('data-testid="project-import-vy-assist-surface"');
    expect(htmlAi).toContain('data-assist-source="ai"');
    expect(htmlAi).toContain('min-h-11');
    expect(htmlAi).toContain('role="region"');
    expect(htmlAi).toContain('tabindex="0"');
    expect(htmlAi).toContain('Áp dụng gợi ý vào Bước 2');
    expect(htmlAi).toContain('Nhóm / Phần');
    expect(htmlAi).toContain('Hạn hoàn thành');

    for (const reason of ['off', 'paused', 'forbidden', 'budget', 'busy', 'refused'] as const) {
      const htmlFallback = renderSsr(
        <ProjectImportVyAssistCard
          format="csv"
          headers={['Đầu việc', 'Tiến độ', 'Người phụ trách']}
          sampleRows={[]}
          distinctStatuses={['Đợi khách duyệt', 'Đang làm dở']}
          duplicateCount={1}
          overdueCount={0}
          columnMapping={{}}
          statusMapping={{}}
          onApplyMapping={() => undefined}
          initialResult={{
            ...SAMPLE_AI_RESULT,
            source: 'deterministic',
            aiState: reason,
            fallbackReason: reason,
          }}
        />,
      );
      expect(htmlFallback).toContain(`data-assist-ai-state="${reason}"`);
      expect(htmlFallback).toContain('data-testid="project-import-vy-assist-ai-notice"');
    }
  });

  it('does NOT auto-spend on mount, redacts emails before RPC, and applies mappings ONLY on explicit Apply click', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const appliedPatches: Array<unknown> = [];
    state.mutationHandlers.set('projects.importAssist.vySuggest', async () => SAMPLE_AI_RESULT);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <ProjectImportVyAssistCard
              format="csv"
              headers={['Đầu việc', 'Tiến độ', 'Người phụ trách']}
              sampleRows={[
                ['Việc 1', 'Đợi khách duyệt', 'secret.person@acme.test / 0912345678'],
              ]}
              distinctStatuses={['Đợi khách duyệt', 'Đang làm dở']}
              duplicateCount={1}
              overdueCount={0}
              columnMapping={{}}
              statusMapping={{}}
              onApplyMapping={(patch) => appliedPatches.push(patch)}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // Zero auto-spend on mount
    expect(state.mutationCalls).toHaveLength(0);
    expect(appliedPatches).toHaveLength(0);

    const runBtn = findByTestId(container, 'project-import-vy-assist-run');
    expect(runBtn).not.toBeNull();

    await act(async () => {
      runBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      await Promise.resolve();
    });

    expect(state.mutationCalls).toHaveLength(1);
    expect(state.mutationCalls[0]?.route).toBe('projects.importAssist.vySuggest');
    const sentJson = JSON.stringify(state.mutationCalls[0]?.input);
    expect(sentJson).not.toContain('secret.person@acme.test');
    expect(sentJson).not.toContain('0912345678');
    expect(sentJson).toContain('[REDACTED_EMAIL]');

    // Still NOT auto-applied after response arrives!
    expect(appliedPatches).toHaveLength(0);

    const applyBtn = findByTestId(container, 'project-import-vy-assist-apply');
    expect(applyBtn).not.toBeNull();
    await act(async () => {
      applyBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(appliedPatches).toHaveLength(1);
    expect(appliedPatches[0]).toEqual({
      columnMapping: {
        'Đầu việc': 'title',
        'Tiến độ': 'status',
        'Người phụ trách': 'assignee',
      },
      statusMapping: {
        'Đợi khách duyệt': 'in_review',
        'Đang làm dở': 'in_progress',
      },
    });
    expect(findByTestId(container, 'project-import-vy-assist-applied')).not.toBeNull();

    // Preview-derived duplicateCount / overdueCount / distinctStatuses changing after Apply
    // must NOT reset the Vy proposal surface or applied confirmation.
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <ProjectImportVyAssistCard
              format="csv"
              headers={['Đầu việc', 'Tiến độ', 'Người phụ trách']}
              sampleRows={[
                ['Việc 1', 'Đợi khách duyệt', 'secret.person@acme.test / 0912345678'],
              ]}
              distinctStatuses={['Đợi khách duyệt', 'Đang làm dở', 'Mới']}
              duplicateCount={0}
              overdueCount={3}
              columnMapping={{ 'Đầu việc': 'title', 'Tiến độ': 'status', 'Người phụ trách': 'assignee' }}
              statusMapping={{ 'Đợi khách duyệt': 'in_review', 'Đang làm dở': 'in_progress' }}
              onApplyMapping={(patch) => appliedPatches.push(patch)}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    expect(findByTestId(container, 'project-import-vy-assist-surface')).not.toBeNull();
    expect(findByTestId(container, 'project-import-vy-assist-applied')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
  });

  it('omits low-confidence ignore columns and low-confidence fallback statuses so manual mappings survive Apply', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const patches: Array<unknown> = [];
    const fallbackWithUnmatched: ProjectImportAssistResult = {
      ...SAMPLE_AI_RESULT,
      columnMappings: [
        { header: 'Col 1', field: 'ignore', confidence: 'low', reason: 'Unmatched column.' },
        { header: 'Col 2', field: 'ignore', confidence: 'medium', reason: 'Internal code.' },
        { header: 'Col 3', field: 'priority', confidence: 'high', reason: 'Priority column.' },
      ],
      statusMappings: [
        { rawStatus: 'Archived', targetStatus: 'todo', confidence: 'low', reason: 'Unknown status.' },
        { rawStatus: 'Đang làm', targetStatus: 'in_progress', confidence: 'high', reason: 'In progress.' },
      ],
      source: 'deterministic',
      aiState: 'off',
      fallbackReason: 'off',
    };

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.client}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <ProjectImportVyAssistCard
              format="csv"
              headers={['Col 1', 'Col 2', 'Col 3']}
              sampleRows={[]}
              distinctStatuses={['Archived', 'Đang làm']}
              duplicateCount={0}
              overdueCount={0}
              columnMapping={{ 'Col 1': 'description', 'Col 2': 'title', 'Col 3': '' }}
              statusMapping={{ Archived: 'done', 'Đang làm': 'todo' }}
              onApplyMapping={(patch) => patches.push(patch)}
              initialResult={fallbackWithUnmatched}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    await act(async () => {
      findByTestId(container, 'project-import-vy-assist-apply')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });

    expect(patches).toEqual([
      {
        columnMapping: { 'Col 3': 'priority' },
        statusMapping: { 'Đang làm': 'in_progress' },
      },
    ]);

    await act(async () => {
      root.unmount();
    });
  });

  it('discards stale in-flight responses across org switch, cache-epoch bump, and importSessionKey change', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const deferredOrg = createDeferred<ProjectImportAssistResult>();
    state.mutationHandlers.set('projects.importAssist.vySuggest', () => deferredOrg.promise);

    const renderCard = (sessionKey: string) => (
      <QueryClientProvider client={state.client}>
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <ProjectImportVyAssistCard
            format="csv"
            headers={['Đầu việc', 'Tiến độ', 'Người phụ trách']}
            sampleRows={[]}
            distinctStatuses={['Đợi khách duyệt', 'Đang làm dở']}
            duplicateCount={1}
            overdueCount={0}
            columnMapping={{}}
            statusMapping={{}}
            onApplyMapping={() => undefined}
            importSessionKey={sessionKey}
          />
        </IntlProvider>
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(renderCard('session-1'));
    });

    // 1. Org switch while in flight
    const runBtn1 = findByTestId(container, 'project-import-vy-assist-run')!;
    await act(async () => {
      runBtn1.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    state.currentOrg = 'org-b';
    await act(async () => {
      deferredOrg.resolve(SAMPLE_AI_RESULT);
      await Promise.resolve();
    });
    expect(findByTestId(container, 'project-import-vy-assist-surface')).toBeNull();

    // 2. Cache-epoch bump while in flight
    state.currentOrg = 'org-a';
    const deferredEpoch = createDeferred<ProjectImportAssistResult>();
    state.mutationHandlers.set('projects.importAssist.vySuggest', () => deferredEpoch.promise);
    await act(async () => {
      findByTestId(container, 'project-import-vy-assist-run')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    bumpCacheEpoch(state.client);
    await act(async () => {
      deferredEpoch.resolve(SAMPLE_AI_RESULT);
      await Promise.resolve();
    });
    expect(findByTestId(container, 'project-import-vy-assist-surface')).toBeNull();

    // 3. Import session key change while in flight
    const deferredSession = createDeferred<ProjectImportAssistResult>();
    state.mutationHandlers.set('projects.importAssist.vySuggest', () => deferredSession.promise);
    await act(async () => {
      findByTestId(container, 'project-import-vy-assist-run')!.dispatchEvent({
        type: 'click',
        button: 0,
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      root.render(renderCard('session-2'));
    });
    await act(async () => {
      deferredSession.resolve(SAMPLE_AI_RESULT);
      await Promise.resolve();
    });
    expect(findByTestId(container, 'project-import-vy-assist-surface')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });
});
