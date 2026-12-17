// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for built-in 9 Vietnamese & English SME SOP starter templates, category filters,
// Markdown preview pane, governed SOP creation (docKind='sop', sopStatus='draft', reviewDueOn),
// 1-click Starter SOP Hub installer, cross-org/epoch cache guards, and empty Governance Table CTA (#8533, #9587).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addCalendarDaysIso,
  BUILTIN_NOTE_SOP_TEMPLATE_KEYS,
  DEFAULT_TIME_ZONE,
  zonedDate,
  type NoteInstallSopPackResult,
  type NoteSopTemplateCategory,
  type NoteStarterTemplate,
  type NoteStarterTemplatesResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  currentOrg: 'demo-org' as string | null,
  createCalls: [] as unknown[],
  installCalls: [] as unknown[],
  starterData: null as NoteStarterTemplatesResult | null,
  wholeOrgScope: true,
  deferredInstall: null as {
    resolve: (v: NoteInstallSopPackResult) => void;
    reject: (e: unknown) => void;
  } | null,
  holdInstall: false,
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
        const joined = path.join('.');
        if (joined === 'notes.create') {
          testState.createCalls.push(args[0]);
          return Promise.resolve({ noteId: '30000000-0000-4000-8000-000000000001', revision: 1 });
        }
        if (joined === 'notes.installSopPack') {
          testState.installCalls.push(args[0]);
          if (testState.holdInstall) {
            return new Promise<NoteInstallSopPackResult>((resolve, reject) => {
              testState.deferredInstall = { resolve, reject };
            });
          }
          const payload = (args[0] ?? {}) as { keys?: string[] };
          const keys = payload.keys ?? [...BUILTIN_NOTE_SOP_TEMPLATE_KEYS];
          return Promise.resolve({
            notebookId: '40000000-0000-4000-8000-000000000001',
            createdIds: keys.map((_k, idx) => `50000000-0000-4000-8000-00000000000${idx + 1}`),
            skippedKeys: [],
          });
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

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement } = await import('react');
  return {
    Checkbox: ({
      checked,
      onCheckedChange,
      disabled,
      ...rest
    }: {
      checked?: boolean;
      onCheckedChange?: (next: boolean) => void;
      disabled?: boolean;
    } & Record<string, unknown>) =>
      createElement('button', {
        ...rest,
        type: 'button',
        role: 'checkbox',
        'aria-checked': checked ? 'true' : 'false',
        disabled,
        onClick: () => onCheckedChange?.(!checked),
      }),
  };
});

const { NewFromTemplateButton } = await import('../src/components/note-templates-history.tsx');
const { NoteGovernanceTable } = await import('../src/components/notes/note-governance-table.tsx');

function makeStarterFixture(
  key: NoteStarterTemplate['key'],
  category: NoteSopTemplateCategory,
  defaultReviewCycleDays: number,
  name: string,
  title: string,
  tags: string[],
): NoteStarterTemplate {
  return {
    key,
    category,
    docKind: 'sop',
    defaultReviewCycleDays,
    name,
    description: `Mô tả chuẩn SME cho ${name}`,
    title,
    body: `## Mục tiêu\n- Áp dụng cho ${name}\n\n## Kiểm soát rủi ro\n- Phê duyệt trước khi chi hoặc gửi ra ngoài`,
    tags,
    defaultVisibility: 'org',
    editableByOrg: true,
    readOnly: true,
  };
}

const SOP_STARTERS: NoteStarterTemplatesResult = {
  templates: [
    makeStarterFixture('sop-standard', 'operations', 180, 'Quy trình vận hành chuẩn (SOP)', 'SOP: [Tên quy trình]', ['sop', 'quy-trinh']),
    makeStarterFixture('handover-checklist', 'hr', 180, 'Checklist bàn giao công việc / nhân sự', 'Biên bản & Checklist bàn giao: [Họ tên / Vị trí]', ['sop', 'ban-giao']),
    makeStarterFixture('decision-record', 'operations', 180, 'Biên bản chốt phương án (ADR / Quyết định)', 'Quyết định: [Chủ đề phương án]', ['sop', 'quyet-dinh']),
    makeStarterFixture('team-policy', 'hr', 180, 'Nội quy & Chính sách làm việc nhóm', 'Chính sách làm việc nhóm: [Tên nhóm / Công ty]', ['sop', 'chinh-sach']),
    makeStarterFixture('employee-onboarding', 'hr', 180, 'Quy trình Onboarding nhân viên mới', 'Quy trình Onboarding nhân viên mới', ['sop', 'onboarding']),
    makeStarterFixture('weekly-team-meeting', 'operations', 90, 'Quy trình họp giao ban tuần', 'Quy trình họp giao ban tuần', ['sop', 'giao-ban']),
    makeStarterFixture('contract-signing-handover', 'sales', 90, 'Quy trình ký & bàn giao hợp đồng', 'Quy trình ký & bàn giao hợp đồng', ['sop', 'hop-dong']),
    makeStarterFixture('incident-complaint-handling', 'sales', 90, 'Quy trình xử lý sự cố & khiếu nại khách hàng', 'Quy trình xử lý sự cố & khiếu nại khách hàng', ['sop', 'khieu-nai']),
    makeStarterFixture('expense-advance-approval', 'finance', 90, 'Quy trình đề xuất chi & tạm ứng hoàn ứng', 'Quy trình đề xuất chi & tạm ứng hoàn ứng', ['sop', 'tam-ung']),
  ],
};

function collectKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      out.push(...collectKeys(v as Record<string, unknown>, path));
    } else {
      out.push(path);
    }
  }
  return out.sort();
}

describe('Notes built-in SME SOP templates picker & 1-click SOP Hub (#8533, #9587)', () => {
  const domHarness = createScopedDomHarness(() => {
    testState.currentOrg = 'demo-org';
    testState.createCalls.length = 0;
    testState.installCalls.length = 0;
    testState.starterData = SOP_STARTERS;
    testState.wholeOrgScope = true;
    testState.holdInstall = false;
    testState.deferredInstall = null;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('renders all 9 SME SOP templates, filters by category, previews Markdown, and creates governed SOPs (docKind=sop, sopStatus=draft, reviewDueOn)', async () => {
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

    // 1) Whole-org member opens picker: all 9 templates visible with >=44px touch targets.
    await renderPicker(true);
    expect(container.querySelector('[data-testid="notes-template-picker-dialog"]')).toBeNull();
    const openBtn = container.querySelector('[data-testid="notes-new-from-template"]')!;
    await act(async () => {
      openBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });

    const section = container.querySelector('[data-testid="notes-sme-sop-templates-section"]');
    expect(section).not.toBeNull();
    for (const key of BUILTIN_NOTE_SOP_TEMPLATE_KEYS) {
      const btn = container.querySelector(`[data-testid="note-template-sop-${key}"]`);
      expect(btn, key).not.toBeNull();
      expect(btn?.getAttribute('class') ?? '').toContain('min-h-11');
    }
    // Redundant client-side process-sop duplicate is gone.
    expect(container.querySelector('[data-testid="note-template-starter-process-sop"]')).toBeNull();

    // 2) Category filter pill: Tài chính shows only expense-advance-approval.
    const financePill = container.querySelector('[data-testid="note-template-sop-category-finance"]')!;
    await act(async () => {
      financePill.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="note-template-sop-expense-advance-approval"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="note-template-sop-employee-onboarding"]')).toBeNull();

    // 3) Preview pane renders Markdown before creating.
    const previewBtn = container.querySelector('[data-testid="note-template-sop-preview-expense-advance-approval"]')!;
    await act(async () => {
      previewBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    const previewPane = container.querySelector('[data-testid="notes-sop-template-preview-pane"]');
    expect(previewPane).not.toBeNull();
    expect(previewPane?.textContent ?? '').toContain('Quy trình đề xuất chi & tạm ứng hoàn ứng');
    expect(previewPane?.textContent ?? '').toContain('Kiểm soát rủi ro');

    // 4) Clicking "Dùng mẫu này" passes docKind='sop', sopStatus='draft', and reviewDueOn (+90 days).
    const todayIso = zonedDate(DEFAULT_TIME_ZONE, Date.now());
    const usePreviewBtn = container.querySelector('[data-testid="note-template-sop-preview-use-btn"]')!;
    await act(async () => {
      usePreviewBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });

    expect(testState.createCalls).toHaveLength(1);
    expect(testState.createCalls[0]).toMatchObject({
      title: 'Quy trình đề xuất chi & tạm ứng hoàn ứng',
      visibility: 'org',
      editableByOrg: true,
      docKind: 'sop',
      sopStatus: 'draft',
      reviewDueOn: addCalendarDaysIso(todayIso, 90),
    });
    expect(createdIds).toHaveLength(1);

    // 5) Branch-scoped member safely falls back to private visibility with governed SOP metadata intact.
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
      visibility: 'private',
      docKind: 'sop',
      sopStatus: 'draft',
      reviewDueOn: addCalendarDaysIso(todayIso, 180),
    });
    expect((testState.createCalls[0] as Record<string, unknown>).editableByOrg).toBeUndefined();
  });

  it('installs selected SOPs via 1-click pack installer and drops stale responses on org switch / epoch change', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const installedResults: NoteInstallSopPackResult[] = [];
    testState.client.clear();
    testState.client.setQueryData(['org', 'get', {}], { wholeOrgScope: true });
    testState.client.setQueryData(['notes', 'starterTemplates', { language: 'vi' }], SOP_STARTERS);
    testState.client.setQueryData(['notes', 'templates', 'list', {}], []);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.client}>
          <IntlProvider locale="vi" timeZone={DEFAULT_TIME_ZONE} messages={catalog('vi')}>
            <NewFromTemplateButton
              slug="demo-org"
              role="owner"
              onCreated={() => undefined}
              onPackInstalled={(res) => installedResults.push(res)}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    // Open template picker, then launch 1-click SOP pack installer.
    await act(async () => {
      container.querySelector('[data-testid="notes-new-from-template"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      container.querySelector('[data-testid="notes-open-sop-pack-installer"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
    });

    expect(container.querySelector('[data-testid="notes-sop-pack-installer-dialog"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="sop-pack-notebook-name-input"]')?.getAttribute('type')).toBe('text');
    expect(container.querySelector('[data-testid="sop-pack-selected-count"]')?.textContent).toContain('9/9');

    // Uncheck one SOP -> 8/9 selected.
    await act(async () => {
      container.querySelector('[data-testid="sop-pack-checkbox-decision-record"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
    });
    expect(container.querySelector('[data-testid="sop-pack-selected-count"]')?.textContent).toContain('8/9');

    // Submit form -> calls notes.installSopPack with the 8 selected keys.
    await act(async () => {
      container.querySelector('[data-testid="notes-sop-pack-installer-dialog"] form')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
    });
    expect(testState.installCalls).toHaveLength(1);
    const firstInstall = testState.installCalls[0] as { keys: string[]; language: string; notebookName: string };
    expect(firstInstall.keys).toHaveLength(8);
    expect(firstInstall.keys).not.toContain('decision-record');
    expect(firstInstall.language).toBe('vi');
    expect(firstInstall.notebookName).toBe('Kho SOP công ty');
    expect(installedResults).toHaveLength(1);

    // Cross-org guard: hold in-flight install while org switches; stale resolve must NOT fire onPackInstalled.
    testState.holdInstall = true;
    installedResults.length = 0;
    await act(async () => {
      container.querySelector('[data-testid="notes-new-from-template"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      container.querySelector('[data-testid="notes-open-sop-pack-installer"]')!.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
      });
    });
    await act(async () => {
      container.querySelector('[data-testid="notes-sop-pack-installer-dialog"] form')!.dispatchEvent({
        type: 'submit',
        bubbles: true,
        cancelable: true,
      });
    });
    expect(testState.deferredInstall).not.toBeNull();
    // Simulate org switch + cache clear before promise settles.
    testState.currentOrg = 'other-org';
    testState.client.clear();
    await act(async () => {
      testState.deferredInstall!.resolve({
        notebookId: '40000000-0000-4000-8000-000000000009',
        createdIds: ['50000000-0000-4000-8000-000000000099'],
        skippedKeys: [],
      });
    });
    expect(installedResults).toHaveLength(0);
  });

  it('renders empty Governance Table 1-click SOP Hub CTA for writers (lazily mounted), hides for viewers, and preserves VI/EN i18n parity', async () => {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    testState.client.clear();
    testState.client.setQueryData(['org', 'get', {}], { wholeOrgScope: true });
    testState.client.setQueryData(['notes', 'starterTemplates', { language: 'vi' }], SOP_STARTERS);

    // Viewer: no install CTA.
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.client}>
          <IntlProvider locale="vi" timeZone={DEFAULT_TIME_ZONE} messages={catalog('vi')}>
            <NoteGovernanceTable
              slug="demo-org"
              notes={[]}
              role="viewer"
              todayIso="2026-12-17"
              onOpenNote={() => undefined}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    expect(container.querySelector('[data-testid="governance-empty-install-sop-pack-btn"]')).toBeNull();

    // Writer: CTA visible, dialog lazily unmounted until clicked.
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.client}>
          <IntlProvider locale="vi" timeZone={DEFAULT_TIME_ZONE} messages={catalog('vi')}>
            <NoteGovernanceTable
              slug="demo-org"
              notes={[]}
              role="owner"
              todayIso="2026-12-17"
              onOpenNote={() => undefined}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    expect(container.querySelector('[data-testid="notes-sop-pack-installer-dialog"]')).toBeNull();
    const ctaBtn = container.querySelector('[data-testid="governance-empty-install-sop-pack-btn"]')!;
    expect(ctaBtn).not.toBeNull();
    await act(async () => {
      ctaBtn.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="notes-sop-pack-installer-dialog"]')).not.toBeNull();

    // VI/EN i18n parity and zero em dashes.
    expect(collectKeys(viMessages.notes.templates as unknown as Record<string, unknown>)).toEqual(
      collectKeys(en.notes.templates as unknown as Record<string, unknown>),
    );
    expect(collectKeys(viMessages.notes.governance.empty as unknown as Record<string, unknown>)).toEqual(
      collectKeys(en.notes.governance.empty as unknown as Record<string, unknown>),
    );
    expect(viMessages.commands.notes.note.install_sop_pack).toBeTruthy();
    expect(en.commands.notes.note.install_sop_pack).toBeTruthy();
    const combinedCopy = JSON.stringify({
      viTpl: viMessages.notes.templates,
      enTpl: en.notes.templates,
      viCmd: viMessages.commands.notes.note.install_sop_pack,
      enCmd: en.commands.notes.note.install_sop_pack,
    });
    expect(combinedCopy).not.toMatch(/[\u2013\u2014]/);
  });
});
