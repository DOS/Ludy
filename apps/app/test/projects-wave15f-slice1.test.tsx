// SPDX-License-Identifier: AGPL-3.0-only
// UI and helper unit checks for Wave 15F Slice 1 (#7604, Refs #7603):
// VN SME Field Packs dedupe/cap, field reorder helper, create-time custom fields payload, and inline List view cells.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProjectCustomField, ProjectTaskCard } from '@ludy/kernel-contract';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  VN_SME_FIELD_PACKS,
  planFieldPackInstall,
  reorderCustomFieldIds,
} from '../src/lib/project-custom-field-presets.ts';

const authState = vi.hoisted(() => ({ modules: ['projects', 'notes'] as string[] }));
vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: authState.modules }),
}));

const queryClientState = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  queryClientState.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: () => Promise.reject(new Error('not fetched in unit test')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'call') return () => Promise.resolve({});
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { clientForOrg: () => node([]), orpc: node([]), queryClient: queryClientState.current, errorMessage: String };
});

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => v.slice(0, 10),
    dateTime: (v: string) => v,
    time: (v: string) => v.slice(11, 16),
    weekdayShort: () => 'Mon',
    number: (v: number | bigint | string) => String(v),
    money: (v: string) => `${v} VND`,
    aiAmount: (v: string) => v,
  }),
  useLocaleSetting: () => ({ locale: 'vi', setLocale: () => undefined }),
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: 'demo-org', id: '00000000-0000-4000-8000-000000000001' }),
    useNavigate: () => () => Promise.resolve(),
    useSearch: () => ({}),
    Link: ({ children, to, ...rest }: { children?: ReactNode; to: string; 'data-testid'?: string; className?: string }) =>
      createElement('a', { href: to, 'data-testid': rest['data-testid'], className: rest.className }, children),
  };
});

const {
  ProjectListInlineCustomFieldCell,
  collectCreateCustomFieldsPayload,
  emptyCustomFieldInputDraft,
} = await import('../src/components/project-custom-fields-dialog.tsx');
const { ProjectBoardView } = await import('../src/components/project-board.tsx');

const wrap = (locale: 'vi' | 'en', node: ReactNode) => (
  <QueryClientProvider client={queryClientState.current}>
    <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const PROJECT_ID = '00000000-0000-4000-8000-000000000010';
const NOW = '2026-12-08T00:00:00.000Z';

function makeField(overrides: Partial<ProjectCustomField> & Pick<ProjectCustomField, 'id' | 'key' | 'name' | 'fieldType'>): ProjectCustomField {
  return {
    projectId: PROJECT_ID,
    options: null,
    showOnCard: false,
    showInPortal: false,
    position: 0,
    archivedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

describe('Projects Wave 15F Slice 1: VN SME Field Packs, Reorder & Inline List Editing (#7604)', () => {
  it('defines all 4 VN SME field packs with expected keys, types, and display defaults', () => {
    expect(VN_SME_FIELD_PACKS.map((p) => p.id)).toEqual([
      'agency_client',
      'software_release',
      'marketing_campaign',
      'order_ops',
    ]);
    for (const pack of VN_SME_FIELD_PACKS) {
      expect(pack.fields.length).toBe(4);
      for (const item of pack.fields) {
        if (item.fieldType === 'select' || item.fieldType === 'multi_select') {
          expect((item.options ?? []).length).toBeGreaterThan(0);
        }
      }
    }
  });

  it('plans field pack installs with active key/name deduplication and <= 15 active field cap', () => {
    const agencyPack = VN_SME_FIELD_PACKS.find((p) => p.id === 'agency_client')!;
    const emptyPlan = planFieldPackInstall(agencyPack, []);
    expect(emptyPlan.toCreate.map((f) => f.key)).toEqual([
      'khach_hang',
      'ngan_sach',
      'han_nghiem_thu',
      'kenh_giao_tiep',
    ]);
    expect(emptyPlan.skippedCount).toBe(0);
    expect(emptyPlan.exceedsCap).toBe(false);

    // Existing key and existing name (case-insensitive) are skipped.
    const dedupedPlan = planFieldPackInstall(agencyPack, [
      { key: 'khach_hang', name: 'Customer' },
      { key: 'custom_budget', name: 'ngân sách' },
    ]);
    expect(dedupedPlan.toCreate.map((f) => f.key)).toEqual(['han_nghiem_thu', 'kenh_giao_tiep']);
    expect(dedupedPlan.skippedCount).toBe(2);
    expect(dedupedPlan.exceedsCap).toBe(false);

    // Near the 15-field cap, only remaining slots are scheduled.
    const thirteenFields = Array.from({ length: 13 }, (_, idx) => ({
      key: `existing_${idx}`,
      name: `Existing ${idx}`,
    }));
    const cappedPlan = planFieldPackInstall(agencyPack, thirteenFields, 15);
    expect(cappedPlan.remainingSlots).toBe(2);
    expect(cappedPlan.missingCount).toBe(4);
    expect(cappedPlan.toCreate.length).toBe(2);
    expect(cappedPlan.exceedsCap).toBe(true);
  });

  it('reorders active custom field IDs up/down and rejects out-of-bounds moves', () => {
    const ids = ['a', 'b', 'c'];
    expect(reorderCustomFieldIds(ids, 0, 'up')).toBeNull();
    expect(reorderCustomFieldIds(ids, 2, 'down')).toBeNull();
    expect(reorderCustomFieldIds(ids, 1, 'up')).toEqual(['b', 'a', 'c']);
    expect(reorderCustomFieldIds(ids, 1, 'down')).toEqual(['a', 'c', 'b']);
  });

  it('collects create-time custom field payloads while skipping blanks and flagging invalid URL/money', () => {
    const fText = makeField({ id: '00000000-0000-4000-8000-000000000101', key: 'khach_hang', name: 'Khách hàng', fieldType: 'text' });
    const fMoney = makeField({ id: '00000000-0000-4000-8000-000000000102', key: 'ngan_sach', name: 'Ngân sách', fieldType: 'money' });
    const fUrl = makeField({ id: '00000000-0000-4000-8000-000000000103', key: 'link', name: 'Link', fieldType: 'url' });

    const ok = collectCreateCustomFieldsPayload([fText, fMoney, fUrl], {
      [fText.id]: { ...emptyCustomFieldInputDraft(), textValue: '  ACME VN  ' },
      [fMoney.id]: { ...emptyCustomFieldInputDraft(), numericValue: '2500000', currencyCode: 'VND' },
      [fUrl.id]: emptyCustomFieldInputDraft(),
    });
    expect(ok.hasError).toBe(false);
    expect(ok.items).toEqual([
      { fieldId: fText.id, value: { textValue: 'ACME VN' } },
      { fieldId: fMoney.id, value: { numericValue: '2500000', currencyCode: 'VND' } },
    ]);

    const bad = collectCreateCustomFieldsPayload([fMoney, fUrl], {
      [fMoney.id]: { ...emptyCustomFieldInputDraft(), numericValue: 'abc', currencyCode: 'VND' },
      [fUrl.id]: { ...emptyCustomFieldInputDraft(), textValue: 'javascript:alert(1)' },
    });
    expect(bad.hasError).toBe(true);
    expect(bad.errors[fMoney.id]).toBe('money');
    expect(bad.errors[fUrl.id]).toBe('url');
  });

  it('renders interactive inline checkbox and popover cells in List view and falls back to read-only for viewers', () => {
    const fBool = makeField({ id: '00000000-0000-4000-8000-000000000201', key: 'da_kiem_thu', name: 'Đã kiểm thử', fieldType: 'checkbox' });
    const fMoney = makeField({ id: '00000000-0000-4000-8000-000000000202', key: 'ngan_sach', name: 'Ngân sách', fieldType: 'money' });

    const editableBoolHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectListInlineCustomFieldCell
          slug="demo-org"
          projectId={PROJECT_ID}
          taskId="00000000-0000-4000-8000-000000000301"
          taskTitle="Phát hành v1.2"
          field={fBool}
          value={{
            fieldId: fBool.id,
            key: fBool.key,
            name: fBool.name,
            fieldType: 'checkbox',
            showOnCard: true,
            showInPortal: false,
            textValue: null,
            numericValue: null,
            currencyCode: null,
            dateValue: null,
            boolValue: true,
            optionKeys: null,
          }}
          canEdit
        />,
      ),
    );
    expect(editableBoolHtml).toContain('role="checkbox"');
    expect(editableBoolHtml).toContain('aria-checked="true"');
    expect(editableBoolHtml).toContain('min-h-11');

    const editableMoneyHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectListInlineCustomFieldCell
          slug="demo-org"
          projectId={PROJECT_ID}
          taskId="00000000-0000-4000-8000-000000000301"
          taskTitle="Phát hành v1.2"
          field={fMoney}
          canEdit
        />,
      ),
    );
    expect(editableMoneyHtml).toContain('data-testid="list-custom-field-edit-00000000-0000-4000-8000-000000000301-00000000-0000-4000-8000-000000000202"');
    expect(editableMoneyHtml).toContain('min-h-11');

    const task: ProjectTaskCard = {
      id: '00000000-0000-4000-8000-000000000301',
      title: 'Phát hành v1.2',
      description: null,
      status: 'todo',
      priority: 'none',
      issueType: 'task',
      due: null,
      startOn: null,
      assigneePositionId: null,
      revision: 1,
      checkedOut: false,
      tainted: false,
      commentCount: 0,
      createdAt: NOW,
      addedAt: NOW,
      milestoneId: null,
      milestoneName: null,
      checklist: [],
      labels: [],
      customFields: [
        {
          fieldId: fMoney.id,
          key: fMoney.key,
          name: fMoney.name,
          fieldType: 'money',
          showOnCard: true,
          showInPortal: false,
          textValue: null,
          numericValue: '5000000',
          currencyCode: 'VND',
          dateValue: null,
          boolValue: null,
          optionKeys: null,
        },
      ],
    };

    const listReadOnlyHtml = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectBoardView
          slug="demo-org"
          projectId={PROJECT_ID}
          view="list"
          tasks={[task]}
          seats={[]}
          customFields={[fBool, fMoney]}
          canEdit={false}
          includeCancelled={false}
          creatingTask={false}
          onMoveStatus={() => undefined}
          onCreateTask={() => undefined}
          onEditTask={() => undefined}
          onRemoveTask={() => undefined}
        />,
      ),
    );
    expect(listReadOnlyHtml).toContain('5,000,000 VND');
    expect(listReadOnlyHtml).not.toContain('list-custom-field-edit-');
  });
});
