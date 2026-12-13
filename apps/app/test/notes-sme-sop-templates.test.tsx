// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for built-in Vietnamese & English SME SOP starter templates inside Notes "From template" picker (#8533).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_TIME_ZONE, type NoteStarterTemplatesResult } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  createCalls: [] as unknown[],
  starterData: null as NoteStarterTemplatesResult | null,
  wholeOrgScope: true,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.client = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const key = [...path, opts?.input ?? {}];
            return {
              queryKey: key,
              queryFn: async () => {
                const joined = path.join('.');
                if (joined === 'org.get') return { wholeOrgScope: testState.wholeOrgScope };
                if (joined === 'notes.starterTemplates' && testState.starterData) return testState.starterData;
                if (joined === 'notes.templates.list') return [];
                return [];
              },
            };
          };
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
      apply: (_t, _thisArg, args) => {
        if (path.join('.') === 'notes.create') {
          testState.createCalls.push(args[0]);
          return Promise.resolve({ noteId: '30000000-0000-4000-8000-000000000001', revision: 1 });
        }
        return Promise.resolve({});
      },
    });
  const api = node([]);
  return {
    orpc: api,
    client: api,
    clientForOrg: () => api,
    queryClient: testState.client,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => v.slice(0, 10),
    dateTime: (v: string) => v,
    number: (v: number | bigint | string) => String(v),
  }),
  useLocaleSetting: () => ({ locale: 'vi', setLocale: () => undefined }),
}));

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createContext, createElement, useContext } = await import('react');
  const DialogCtx = createContext<{ open: boolean }>({ open: false });
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      createElement(DialogCtx.Provider, { value: { open: Boolean(open) } }, children),
    DialogContent: ({ children, closeLabel: _c, ...rest }: Record<string, unknown> & { children?: ReactNode }) => {
      const { open } = useContext(DialogCtx);
      return open ? createElement('div', rest, children) : null;
    },
    DialogHeader: ({ children, ...rest }: Record<string, unknown> & { children?: ReactNode }) =>
      createElement('div', rest, children),
    DialogTitle: ({ children, ...rest }: Record<string, unknown> & { children?: ReactNode }) =>
      createElement('h2', rest, children),
    DialogDescription: ({ children, ...rest }: Record<string, unknown> & { children?: ReactNode }) =>
      createElement('p', rest, children),
    DialogFooter: ({ children, ...rest }: Record<string, unknown> & { children?: ReactNode }) =>
      createElement('div', rest, children),
  };
});

const { NewFromTemplateButton } = await import('../src/components/note-templates-history.tsx');

const SOP_STARTERS: NoteStarterTemplatesResult = {
  templates: [
    {
      key: 'sop-standard',
      name: 'Quy trình vận hành chuẩn (SOP)',
      description: 'Khung SOP chuẩn SME Việt Nam',
      title: 'SOP: [Tên quy trình]',
      body: '## Mục tiêu\n- Nội dung',
      tags: ['sop', 'quy-trinh'],
      defaultVisibility: 'org',
      editableByOrg: true,
      readOnly: true,
    },
    {
      key: 'handover-checklist',
      name: 'Checklist bàn giao công việc / nhân sự',
      description: 'Danh mục bàn giao đầu việc',
      title: 'Biên bản & Checklist bàn giao',
      body: '## Mục tiêu\n- Nội dung',
      tags: ['sop', 'ban-giao'],
      defaultVisibility: 'org',
      editableByOrg: true,
      readOnly: true,
    },
    {
      key: 'decision-record',
      name: 'Biên bản chốt phương án (ADR / Quyết định)',
      description: 'Ghi lại phương án đã chốt',
      title: 'Quyết định: [Chủ đề]',
      body: '## Mục tiêu\n- Nội dung',
      tags: ['sop', 'quyet-dinh'],
      defaultVisibility: 'org',
      editableByOrg: true,
      readOnly: true,
    },
    {
      key: 'team-policy',
      name: 'Nội quy & Chính sách làm việc nhóm',
      description: 'Quy ước phối hợp nhóm SME',
      title: 'Chính sách làm việc nhóm',
      body: '## Mục tiêu\n- Nội dung',
      tags: ['sop', 'chinh-sach'],
      defaultVisibility: 'org',
      editableByOrg: true,
      readOnly: true,
    },
  ],
};

describe('Notes built-in SME SOP templates picker (#8533)', () => {
  const domHarness = createScopedDomHarness(() => {
    testState.createCalls.length = 0;
    testState.starterData = SOP_STARTERS;
    testState.wholeOrgScope = true;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders all 4 SME SOP starter templates with 44px touch targets and creates org Wiki or private note safely by scope', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const createdIds: string[] = [];
    const renderPicker = async (wholeOrg: boolean) => {
      testState.wholeOrgScope = wholeOrg;
      testState.starterData = SOP_STARTERS;
      testState.client.clear();
      testState.client.setQueryData(['org', 'get', {}], { wholeOrgScope: wholeOrg });
      testState.client.setQueryData(['notes', 'starterTemplates', { language: 'vi' }], SOP_STARTERS);
      testState.client.setQueryData(['notes', 'templates', 'list', {}], []);
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.client}>
            <IntlProvider locale="vi" timeZone={DEFAULT_TIME_ZONE} messages={catalog('vi')}>
              <NewFromTemplateButton
                slug="demo-org"
                role="member"
                onCreated={(id) => {
                  createdIds.push(id);
                }}
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
    };

    // 1) Whole-org member creates a shared org Wiki SOP note in 1 click.
    await renderPicker(true);
    const openBtn = container.querySelector('[data-testid="notes-new-from-template"]')!;
    await act(async () => {
      openBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });

    const section = container.querySelector('[data-testid="notes-sme-sop-templates-section"]');
    expect(section).not.toBeNull();
    for (const key of ['sop-standard', 'handover-checklist', 'decision-record', 'team-policy']) {
      const btn = container.querySelector(`[data-testid="note-template-sop-${key}"]`);
      expect(btn, key).not.toBeNull();
      expect(btn?.getAttribute('class') ?? '').toContain('min-h-11');
    }

    const useSopBtn = container.querySelector('[data-testid="note-template-sop-sop-standard"]')!;
    await act(async () => {
      useSopBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });

    expect(testState.createCalls).toHaveLength(1);
    expect(testState.createCalls[0]).toMatchObject({
      title: 'SOP: [Tên quy trình]',
      visibility: 'org',
      editableByOrg: true,
      tags: ['sop', 'quy-trinh'],
    });
    expect(createdIds).toHaveLength(1);

    // 2) Branch-scoped member safely falls back to private visibility without hitting org-scope 403.
    testState.createCalls.length = 0;
    await renderPicker(false);
    const openBtn2 = container.querySelector('[data-testid="notes-new-from-template"]')!;
    await act(async () => {
      openBtn2.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    const useHandoverBtn = container.querySelector('[data-testid="note-template-sop-handover-checklist"]')!;
    await act(async () => {
      useHandoverBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });

    expect(testState.createCalls).toHaveLength(1);
    expect(testState.createCalls[0]).toMatchObject({
      title: 'Biên bản & Checklist bàn giao',
      visibility: 'private',
      tags: ['sop', 'ban-giao'],
    });
    expect((testState.createCalls[0] as Record<string, unknown>).editableByOrg).toBeUndefined();
  });
});
