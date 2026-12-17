// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 24 Slice 2 (#9477, Refs #9475):
// Org Meta Fields Dialog (VN SME pack idempotency, @Vy ProposalSurface approval, CRUD/reorder/archive, lazy mount),
// ProjectSettingsDialog typed meta field edit/save & role gating, Projects rollup bar + card pills,
// Portfolio meta columns + decimal.js currency-grouped totals footer + formula-safe CSV export,
// and cross-org / cache-epoch isolation guards (#9331, #9364).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  ProjectDetail,
  ProjectListResult,
  ProjectMetaField,
  ProjectMetaFieldsListResult,
  ProjectMetaFieldsSuggestSchemaResult,
  ProjectPortfolioItem,
  ProjectPortfolioOverviewResult,
} from '@ludy/kernel-contract';
import { TooltipProvider } from '@ludy/ui/components/tooltip';
import {
  act,
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useState,
  type FormEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { formatMoney } from '../src/lib/format.ts';
import {
  VN_SME_META_FIELD_PACK,
  draftToMetaFieldWriteValue,
  emptyMetaFieldInputDraft,
  planMetaFieldPackInstall,
  reorderMetaFieldIds,
  resolvePortfolioFieldRollups,
  validateMetaFieldDraft,
} from '../src/lib/project-meta-fields.ts';
import { buildPortfolioCsv } from '../src/lib/project-portfolio.ts';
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

const rpcState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  currentOrg: 'org-a' as string | null,
  activeSlug: 'org-a',
  toastCalls: [] as Array<{ message: string; tone: string | undefined }>,
  listCalls: 0,
  metaFieldsListResult: {
    activeCount: 0,
    maxFields: 15,
    canManage: true,
    fields: [] as ProjectMetaField[],
  } as ProjectMetaFieldsListResult,
  createCalls: [] as Array<{ org: string; payload: Record<string, unknown> }>,
  updateCalls: [] as Array<{ org: string; payload: Record<string, unknown> }>,
  archiveCalls: [] as Array<{ org: string; payload: Record<string, unknown> }>,
  reorderCalls: [] as Array<{ org: string; payload: Record<string, unknown> }>,
  setValueCalls: [] as Array<{ org: string; payload: Record<string, unknown> }>,
  suggestSchemaCalls: [] as Array<{ org: string; payload: Record<string, unknown> }>,
  projectGetCalls: [] as Array<{ org: string; payload: Record<string, unknown> }>,
  suggestSchemaHandler: null as null | ((input: Record<string, unknown>) => Promise<ProjectMetaFieldsSuggestSchemaResult>),
  setValueHandler: null as null | ((input: Record<string, unknown>) => Promise<unknown>),
  createHandler: null as null | ((input: Record<string, unknown>) => Promise<{ field: ProjectMetaField }>),
  projectGetHandler: null as null | ((input: Record<string, unknown>) => Promise<ProjectDetail>),
  authModules: ['projects', 'notes'] as string[],
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: rpcState.authModules }),
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => v.slice(0, 10),
    dateTime: (v: string) => v,
    time: (v: string) => v.slice(11, 16),
    weekdayShort: () => 'Mon',
    number: (v: number | bigint | string) => String(v),
    money: (v: string, currency = 'VND') => formatMoney(v, 'vi', currency),
    aiAmount: (v: string) => v,
  }),
  useLocaleSetting: () => ({ locale: 'vi', setLocale: () => undefined }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => {
    rpcState.toastCalls.push({ message, tone });
    return rpcState.toastCalls.length;
  },
}));

vi.mock('../src/components/notes-panel.tsx', () => ({
  notesInstalled: () => true,
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useParams: () => ({ slug: rpcState.activeSlug, id: '10000000-0000-4000-8000-000000000001' }),
    useNavigate: () => () => Promise.resolve(),
    useSearch: () => ({}),
    Link: ({
      children,
      to,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      'data-testid'?: string;
      className?: string;
    }) => createElement('a', { href: to, 'data-testid': rest['data-testid'], className: rest.className }, children),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcState.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
      mutations: { retry: false },
    },
  });

  let seq = 1;
  const dispatchCall = async (org: string, fullPath: string, input: Record<string, unknown>) => {
    if (fullPath === 'projects.get') {
      rpcState.projectGetCalls.push({ org, payload: input });
      if (rpcState.projectGetHandler) return rpcState.projectGetHandler(input);
      return {
        id: String(input.id),
        name: 'Board Project',
        description: null,
        ownerUserId: 'u1',
        ownerName: 'Minh',
        status: 'active',
        visibility: 'org',
        canManage: true,
        canWrite: true,
        metaFields: META_FIELDS,
        metaFieldValues: [],
        createdAt: '2026-12-17T00:00:00.000Z',
        updatedAt: '2026-12-17T00:00:00.000Z',
      } satisfies ProjectDetail;
    }
    if (fullPath === 'projects.metaFields.list') {
      rpcState.listCalls += 1;
      return rpcState.metaFieldsListResult;
    }
    if (fullPath === 'projects.metaFields.create') {
      rpcState.createCalls.push({ org, payload: input });
      if (rpcState.createHandler) return rpcState.createHandler(input);
      const id = `99000000-0000-4000-8000-${String(seq++).padStart(12, '0')}`;
      const field: ProjectMetaField = {
        id,
        key: String(input.key ?? `field_${seq}`),
        label: String(input.label ?? ''),
        fieldType: (input.fieldType as ProjectMetaField['fieldType']) ?? 'text',
        currencyCode: input.fieldType === 'money' ? String(input.currencyCode ?? 'VND') : null,
        optionsJson: Array.isArray(input.optionsJson) ? (input.optionsJson as ProjectMetaField['optionsJson']) : null,
        position: rpcState.metaFieldsListResult.fields.length,
        archivedAt: null,
        createdAt: '2026-12-17T00:00:00.000Z',
        updatedAt: '2026-12-17T00:00:00.000Z',
      };
      return { field };
    }
    if (fullPath === 'projects.metaFields.update') {
      rpcState.updateCalls.push({ org, payload: input });
      const existing = rpcState.metaFieldsListResult.fields.find((f) => f.id === input.fieldId);
      return {
        field: {
          ...(existing ?? {
            id: String(input.fieldId),
            key: 'updated',
            label: 'Updated',
            fieldType: 'text',
            currencyCode: null,
            optionsJson: null,
            position: 0,
            archivedAt: null,
            createdAt: '2026-12-17T00:00:00.000Z',
            updatedAt: '2026-12-17T00:00:00.000Z',
          }),
          ...(input.label !== undefined ? { label: String(input.label) } : {}),
        },
      };
    }
    if (fullPath === 'projects.metaFields.archive') {
      rpcState.archiveCalls.push({ org, payload: input });
      const existing = rpcState.metaFieldsListResult.fields.find((f) => f.id === input.fieldId);
      return {
        fieldId: String(input.fieldId),
        field: {
          ...(existing ?? {
            id: String(input.fieldId),
            key: 'archived',
            label: 'Archived',
            fieldType: 'text',
            currencyCode: null,
            optionsJson: null,
            position: 0,
            createdAt: '2026-12-17T00:00:00.000Z',
            updatedAt: '2026-12-17T00:00:00.000Z',
          }),
          archivedAt: '2026-12-17T01:00:00.000Z',
        },
      };
    }
    if (fullPath === 'projects.metaFields.reorder') {
      rpcState.reorderCalls.push({ org, payload: input });
      return { fields: rpcState.metaFieldsListResult.fields };
    }
    if (fullPath === 'projects.metaFields.suggestSchema') {
      rpcState.suggestSchemaCalls.push({ org, payload: input });
      if (rpcState.suggestSchemaHandler) return rpcState.suggestSchemaHandler(input);
      return {
        mode: 'deterministic',
        reason: 'AI đang tắt; hiển thị gợi ý theo mẫu chuẩn.',
        tainted: true,
        remainingCapacity: 15,
        suggestions: [],
      } satisfies ProjectMetaFieldsSuggestSchemaResult;
    }
    if (fullPath === 'projects.metaFields.setValue') {
      rpcState.setValueCalls.push({ org, payload: input });
      if (rpcState.setValueHandler) return rpcState.setValueHandler(input);
      return {
        projectId: String(input.projectId),
        fieldId: String(input.fieldId),
        value: null,
      };
    }
    return {};
  };

  const makeClientNode = (org: string, path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string | symbol) => {
        if (typeof prop === 'symbol' || prop === 'then' || prop === 'catch' || prop === 'finally') {
          return undefined;
        }
        if (prop === 'queryOptions') {
          const fullPath = path.join('.');
          return (args?: { input?: Record<string, unknown> }) => ({
            queryKey: args && 'input' in args ? [...path, args.input] : path,
            queryFn: () => dispatchCall(org, fullPath, args?.input ?? {}),
          });
        }
        if (prop === 'mutationOptions') {
          const fullPath = path.join('.');
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: (input: Record<string, unknown>) => dispatchCall(org, fullPath, input),
          });
        }
        if (prop === 'call') {
          const fullPath = path.join('.');
          return (input: Record<string, unknown> = {}) => dispatchCall(org, fullPath, input);
        }
        if (prop === 'key') return () => path;
        return makeClientNode(org, [...path, prop]);
      },
      apply: (_target, _thisArg, argArray: [Record<string, unknown>?]) => {
        return dispatchCall(org, path.join('.'), argArray[0] ?? {});
      },
    });

  return {
    client: makeClientNode('default', []),
    clientForOrg: (slug: string) => makeClientNode(slug, []),
    orpc: makeClientNode('default', []),
    queryClient: rpcState.queryClient,
    getCurrentOrg: () => rpcState.currentOrg,
    setCurrentOrg: (slug: string | null) => {
      rpcState.currentOrg = slug;
    },
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('@ludy/ui/components/dialog', () => {
  const DialogCtx = createContext<{ open: boolean; setOpen: (next: boolean) => void }>({
    open: false,
    setOpen: () => undefined,
  });

  function Dialog({
    open: controlledOpen,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (next: boolean) => void;
    children?: ReactNode;
  }) {
    const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
    const open = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
    const setOpen = (next: boolean) => {
      if (controlledOpen === undefined) setUncontrolledOpen(next);
      onOpenChange?.(next);
    };
    return <DialogCtx.Provider value={{ open, setOpen }}>{children}</DialogCtx.Provider>;
  }

  function DialogClose({
    render,
    children,
    onClick,
    ...rest
  }: {
    render?: ReactElement<Record<string, unknown>>;
    children?: ReactNode;
    onClick?: (e: unknown) => void;
    [key: string]: unknown;
  }) {
    const { setOpen } = useContext(DialogCtx);
    const handleClick = (e: unknown) => {
      onClick?.(e);
      setOpen(false);
    };
    if (render && isValidElement(render)) {
      return cloneElement(render, { ...rest, onClick: handleClick }, children);
    }
    return (
      <button type="button" onClick={handleClick} {...rest}>
        {children}
      </button>
    );
  }

  function DialogContent({
    children,
    closeLabel: _closeLabel,
    variant: _variant,
    finalFocus: _finalFocus,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    variant?: string;
    finalFocus?: unknown;
    [key: string]: unknown;
  }) {
    const { open } = useContext(DialogCtx);
    if (!open) return null;
    return (
      <div role="dialog" {...rest}>
        {children}
      </div>
    );
  }

  const wrap =
    (tag: 'div' | 'h2' | 'p') =>
    ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => {
      const Tag = tag;
      return <Tag {...rest}>{children}</Tag>;
    };

  return {
    Dialog,
    DialogTrigger: ({ render, children, ...rest }: { render?: ReactElement<Record<string, unknown>>; children?: ReactNode; [key: string]: unknown }) => {
      const { open, setOpen } = useContext(DialogCtx);
      const onClick = () => setOpen(!open);
      if (render && isValidElement(render)) return cloneElement(render, { ...rest, onClick }, children);
      return (
        <button type="button" onClick={onClick} {...rest}>
          {children}
        </button>
      );
    },
    DialogClose,
    DialogContent,
    DialogHeader: wrap('div'),
    DialogFooter: wrap('div'),
    DialogTitle: wrap('h2'),
    DialogDescription: wrap('p'),
  };
});

vi.mock('@ludy/ui/components/checkbox', () => ({
  Checkbox: ({
    checked,
    disabled,
    onCheckedChange,
    ...rest
  }: {
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (next: boolean) => void;
    [key: string]: unknown;
  }) => (
    <button
      type="button"
      role="checkbox"
      aria-checked={Boolean(checked)}
      disabled={Boolean(disabled)}
      onClick={() => {
        if (!disabled) onCheckedChange?.(!checked);
      }}
      {...rest}
    />
  ),
}));

vi.mock('../src/components/form-panel.tsx', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/components/form-panel.tsx')>();
  return {
    ...original,
    FormPanel: (p: {
      testId?: string;
      formId?: string;
      onSubmit?: (e: FormEvent<HTMLFormElement>) => void;
      outside?: ReactNode;
      footer: ReactNode | ((requestClose: () => void) => ReactNode);
      children: ReactNode;
    }) => {
      const renderedFooter = typeof p.footer === 'function' ? p.footer(() => undefined) : p.footer;
      return (
        <div role="dialog" data-testid={p.testId}>
          <form id={p.formId ?? 'panel-form'} onSubmit={p.onSubmit}>
            {p.children}
            {renderedFooter}
          </form>
          {p.outside}
        </div>
      );
    },
  };
});

// Install scoped DOM before loading react-dom/client so React 19 tracks form events on FakeDomNode.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectMetaFieldsDialog } = await import('../src/components/projects/project-meta-fields-dialog.tsx');
const { ProjectSettingsDialog } = await import('../src/components/project-task-dialog.tsx');
const { ProjectsPage } = await import('../src/routes/projects.tsx');
const { ProjectPortfolioView } = await import('../src/components/projects/project-portfolio-view.tsx');

const FIELD_CLIENT_ID = '51000000-0000-4000-8000-000000000001';
const FIELD_CODE_ID = '51000000-0000-4000-8000-000000000002';
const FIELD_VALUE_ID = '51000000-0000-4000-8000-000000000003';
const FIELD_DATE_ID = '51000000-0000-4000-8000-000000000004';
const FIELD_STATUS_ID = '51000000-0000-4000-8000-000000000005';
const FIELD_NUM_ID = '51000000-0000-4000-8000-000000000006';

const META_FIELDS: ProjectMetaField[] = [
  {
    id: FIELD_CLIENT_ID,
    key: 'khach_hang',
    label: 'Khách hàng',
    fieldType: 'text',
    currencyCode: null,
    optionsJson: null,
    position: 0,
    archivedAt: null,
    createdAt: '2026-12-17T00:00:00.000Z',
    updatedAt: '2026-12-17T00:00:00.000Z',
  },
  {
    id: FIELD_CODE_ID,
    key: 'ma_hd',
    label: 'Mã HĐ',
    fieldType: 'text',
    currencyCode: null,
    optionsJson: null,
    position: 1,
    archivedAt: null,
    createdAt: '2026-12-17T00:00:00.000Z',
    updatedAt: '2026-12-17T00:00:00.000Z',
  },
  {
    id: FIELD_VALUE_ID,
    key: 'gia_tri_hd',
    label: 'Giá trị HĐ',
    fieldType: 'money',
    currencyCode: 'VND',
    optionsJson: null,
    position: 2,
    archivedAt: null,
    createdAt: '2026-12-17T00:00:00.000Z',
    updatedAt: '2026-12-17T00:00:00.000Z',
  },
  {
    id: FIELD_DATE_ID,
    key: 'ngay_ky',
    label: 'Ngày ký',
    fieldType: 'date',
    currencyCode: null,
    optionsJson: null,
    position: 3,
    archivedAt: null,
    createdAt: '2026-12-17T00:00:00.000Z',
    updatedAt: '2026-12-17T00:00:00.000Z',
  },
  {
    id: FIELD_STATUS_ID,
    key: 'trang_thai_tt',
    label: 'Trạng thái TT',
    fieldType: 'select',
    currencyCode: null,
    optionsJson: [
      { key: 'tam_ung', label: 'Đã tạm ứng', colorToken: 'warning' },
      { key: 'hoan_tat', label: 'Hoàn tất', colorToken: 'success' },
    ],
    position: 4,
    archivedAt: null,
    createdAt: '2026-12-17T00:00:00.000Z',
    updatedAt: '2026-12-17T00:00:00.000Z',
  },
  {
    id: FIELD_NUM_ID,
    key: 'so_dot',
    label: 'Số đợt',
    fieldType: 'number',
    currencyCode: null,
    optionsJson: null,
    position: 5,
    archivedAt: null,
    createdAt: '2026-12-17T00:00:00.000Z',
    updatedAt: '2026-12-17T00:00:00.000Z',
  },
];

function wrap(locale: 'vi' | 'en', node: ReactNode) {
  return (
    <QueryClientProvider client={rpcState.queryClient}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        <TooltipProvider>{node}</TooltipProvider>
      </IntlProvider>
    </QueryClientProvider>
  );
}

// Note: FakeDomNode.matches() does not support CSS descendant selectors; traverse FakeDomNode trees directly.
function findNodes(root: FakeDomNode, predicate: (node: FakeDomNode) => boolean): FakeDomNode[] {
  const out: FakeDomNode[] = [];
  const visit = (node: FakeDomNode) => {
    if (predicate(node)) out.push(node);
    for (const child of node.childNodes) {
      visit(child);
    }
  };
  visit(root);
  return out;
}

function byTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return findNodes(root, (n) => n.attrs.get('data-testid') === testId)[0] ?? null;
}

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

async function clickNode(node: FakeDomNode | null): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
  });
}

async function typeInto(node: FakeDomNode | null, next: string): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    if (!node) return;
    if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
    valueSetter.call(node, next);
    node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
    node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
  });
}

async function changeSelect(node: FakeDomNode | null, next: string): Promise<void> {
  expect(node).not.toBeNull();
  await act(async () => {
    if (!node) return;
    valueSetter.call(node, next);
    node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
  });
}

describe('Wave 24 Slice 2: Project Meta Fields UI, VN SME Pack, Portfolio Totals & CSV Export (#9477)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    rpcState.currentOrg = 'org-a';
    rpcState.activeSlug = 'org-a';
    rpcState.toastCalls.length = 0;
    rpcState.listCalls = 0;
    rpcState.createCalls.length = 0;
    rpcState.updateCalls.length = 0;
    rpcState.archiveCalls.length = 0;
    rpcState.reorderCalls.length = 0;
    rpcState.setValueCalls.length = 0;
    rpcState.suggestSchemaCalls.length = 0;
    rpcState.projectGetCalls.length = 0;
    rpcState.suggestSchemaHandler = null;
    rpcState.setValueHandler = null;
    rpcState.createHandler = null;
    rpcState.projectGetHandler = null;
    rpcState.metaFieldsListResult = {
      activeCount: 0,
      maxFields: 15,
      canManage: true,
      fields: [],
    };
    rpcState.queryClient.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  async function mountNode(element: ReactNode) {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(element);
    });
    return { container, root };
  }

  it('plans 1-click VN SME pack idempotently, respects 15-field cap, reorders IDs, and validates/formats decimal values', () => {
    const emptyPlan = planMetaFieldPackInstall([]);
    expect(emptyPlan.toCreate.map((f) => f.key)).toEqual(['khach_hang', 'ma_hd', 'gia_tri_hd']);
    expect(emptyPlan.toCreate[2]?.currencyCode).toBe('VND');
    expect(emptyPlan.skippedCount).toBe(0);

    // Existing key or label (case-insensitive) is skipped.
    const partialPlan = planMetaFieldPackInstall([
      { key: 'khach_hang', label: 'Customer' },
      { key: 'contract_val', label: 'giá trị hđ' },
    ]);
    expect(partialPlan.toCreate.map((f) => f.key)).toEqual(['ma_hd']);
    expect(partialPlan.skippedCount).toBe(2);

    // Near 15-field cap, only remaining slots are scheduled.
    const fourteen = Array.from({ length: 14 }, (_, i) => ({ key: `k_${i}`, label: `Label ${i}` }));
    const capped = planMetaFieldPackInstall(fourteen, VN_SME_META_FIELD_PACK, 15);
    expect(capped.remainingSlots).toBe(1);
    expect(capped.toCreate.map((f) => f.key)).toEqual(['khach_hang']);
    expect(capped.exceedsCap).toBe(true);

    // Reorder helper bounds
    expect(reorderMetaFieldIds(['a', 'b', 'c'], 0, 'up')).toBeNull();
    expect(reorderMetaFieldIds(['a', 'b', 'c'], 2, 'down')).toBeNull();
    expect(reorderMetaFieldIds(['a', 'b', 'c'], 1, 'up')).toEqual(['b', 'a', 'c']);

    // Money / number / date validation & payload shaping
    expect(
      validateMetaFieldDraft('money', { ...emptyMetaFieldInputDraft(), valueMoney: '12.12345' }),
    ).toBe('decimal');
    expect(
      validateMetaFieldDraft('date', { ...emptyMetaFieldInputDraft(), valueDate: '2026-02-30' }),
    ).toBe('date');
    expect(
      draftToMetaFieldWriteValue(
        { fieldType: 'money', currencyCode: 'VND' },
        { ...emptyMetaFieldInputDraft(), valueMoney: '150000000.50', valueCurrency: 'usd' },
      ),
    ).toEqual({ valueMoney: '150000000.5', valueCurrency: 'USD' });
    expect(
      draftToMetaFieldWriteValue(
        { fieldType: 'money', currencyCode: 'VND' },
        { ...emptyMetaFieldInputDraft(), valueMoney: '  ', valueCurrency: 'VND' },
      ),
    ).toBeNull();
  });

  it('lazy-mounts ProjectMetaFieldsDialog (#9293) and enforces 1-click VN SME pack idempotency + CRUD/reorder/archive', async () => {
    // Closed dialog must make zero queries (#9293).
    const closedMount = await mountNode(
      wrap('vi', <ProjectMetaFieldsDialog open={false} onOpenChange={() => undefined} orgSlug="org-a" canManage />),
    );
    expect(byTestId(closedMount.container, 'project-meta-fields-dialog')).toBeNull();
    expect(rpcState.listCalls).toBe(0);
    await domHarness.teardownScopedDom();

    // Open with 1 existing field (`khach_hang`) so pack idempotently creates only `ma_hd` and `gia_tri_hd`.
    rpcState.metaFieldsListResult = {
      activeCount: 1,
      maxFields: 15,
      canManage: true,
      fields: [META_FIELDS[0]!],
    };

    const { container } = await mountNode(
      wrap('vi', <ProjectMetaFieldsDialog open onOpenChange={() => undefined} orgSlug="org-a" canManage />),
    );
    expect(byTestId(container, 'project-meta-fields-dialog')).not.toBeNull();
    expect(rpcState.listCalls).toBe(1);

    const packBtn = byTestId(container, 'meta-fields-vn-pack-apply');
    expect(packBtn?.textContent).toContain('+2');
    await clickNode(packBtn);

    expect(rpcState.createCalls).toHaveLength(2);
    expect(rpcState.createCalls.map((c) => c.payload.key)).toEqual(['ma_hd', 'gia_tri_hd']);
    expect(rpcState.createCalls[1]?.payload.currencyCode).toBe('VND');
    expect(rpcState.createCalls[1]?.payload.fieldType).toBe('money');
    expect(rpcState.toastCalls.length).toBeGreaterThan(0);

    // Reorder when 2 active fields exist
    await domHarness.teardownScopedDom();
    rpcState.metaFieldsListResult = {
      activeCount: 2,
      maxFields: 15,
      canManage: true,
      fields: [META_FIELDS[0]!, META_FIELDS[1]!],
    };
    rpcState.queryClient.clear();
    const { container: c2 } = await mountNode(
      wrap('vi', <ProjectMetaFieldsDialog open onOpenChange={() => undefined} orgSlug="org-a" canManage />),
    );
    await clickNode(byTestId(c2, `meta-field-move-down-${FIELD_CLIENT_ID}`));
    expect(rpcState.reorderCalls).toHaveLength(1);
    expect(rpcState.reorderCalls[0]?.payload.fieldIds).toEqual([FIELD_CODE_ID, FIELD_CLIENT_ID]);

    // Edit label
    await clickNode(byTestId(c2, `meta-field-edit-${FIELD_CLIENT_ID}`));
    await typeInto(byTestId(c2, `meta-field-edit-label-${FIELD_CLIENT_ID}`), 'Đối tác chính');
    await clickNode(byTestId(c2, `meta-field-edit-save-${FIELD_CLIENT_ID}`));
    expect(rpcState.updateCalls).toHaveLength(1);
    expect(rpcState.updateCalls[0]?.payload).toMatchObject({
      fieldId: FIELD_CLIENT_ID,
      label: 'Đối tác chính',
    });

    // Archive + confirm
    await clickNode(byTestId(c2, `meta-field-archive-${FIELD_CLIENT_ID}`));
    const archiveButtons = findNodes(
      c2,
      (n) => n.tagName === 'BUTTON' && n.textContent.trim() === 'Lưu trữ',
    );
    const confirmArchiveBtn = archiveButtons[archiveButtons.length - 1] ?? null;
    await clickNode(confirmArchiveBtn);
    expect(rpcState.archiveCalls).toHaveLength(1);
    expect(rpcState.archiveCalls[0]?.payload.fieldId).toBe(FIELD_CLIENT_ID);
  });

  it('renders @Vy schema suggestions inside ProposalSurface without auto-writes for both AI-off and AI-on modes', async () => {
    for (const mode of ['deterministic', 'ai'] as const) {
      rpcState.createCalls.length = 0;
      rpcState.suggestSchemaCalls.length = 0;
      rpcState.queryClient.clear();
      rpcState.suggestSchemaHandler = async () => ({
        mode,
        reason: mode === 'deterministic' ? 'AI đang tắt; hiển thị gợi ý theo mẫu chuẩn.' : undefined,
        tainted: true,
        remainingCapacity: 15,
        suggestions: [
          {
            key: 'khach_hang',
            label: 'Khách hàng',
            fieldType: 'text',
            reason: 'Theo dõi khách hàng cho từng dự án.',
          },
          {
            key: 'gia_tri_hd',
            label: 'Giá trị HĐ',
            fieldType: 'money',
            currencyCode: 'VND',
            reason: 'Theo dõi doanh thu hợp đồng.',
          },
        ],
      });

      const { container } = await mountNode(
        wrap('vi', <ProjectMetaFieldsDialog open onOpenChange={() => undefined} orgSlug="org-a" canManage />),
      );
      await clickNode(byTestId(container, 'meta-fields-vy-suggest-btn'));

      const surface = byTestId(container, 'meta-fields-vy-proposal-surface');
      expect(surface).not.toBeNull();
      expect(surface?.className).toContain('border-dashed');
      expect(byTestId(container, 'meta-fields-vy-mode-badge')?.textContent).toBe(
        mode === 'ai' ? 'Đề xuất AI' : 'Gợi ý mẫu chuẩn',
      );
      // Never auto-writes on suggestion fetch!
      expect(rpcState.createCalls).toHaveLength(0);

      // Uncheck `khach_hang` and approve only `gia_tri_hd`.
      await clickNode(byTestId(container, 'meta-fields-vy-checkbox-khach_hang'));
      await clickNode(byTestId(container, 'meta-fields-vy-apply-btn'));

      expect(rpcState.createCalls).toHaveLength(1);
      expect(rpcState.createCalls[0]?.payload).toMatchObject({
        key: 'gia_tri_hd',
        label: 'Giá trị HĐ',
        fieldType: 'money',
        currencyCode: 'VND',
      });

      await domHarness.teardownScopedDom();
    }
  });

  it('edits and saves typed meta fields in ProjectSettingsDialog, blocks invalid decimal, and enforces read-only for non-managers', async () => {
    const projectDetail: ProjectDetail = {
      id: '10000000-0000-4000-8000-000000000001',
      name: 'Triển khai ERP',
      description: 'Hợp đồng SME',
      ownerUserId: 'u1',
      ownerName: 'Minh',
      status: 'active',
      visibility: 'org',
      canManage: true,
      canWrite: true,
      metaFields: META_FIELDS,
      metaFieldValues: [
        {
          fieldId: FIELD_CLIENT_ID,
          key: 'khach_hang',
          label: 'Khách hàng',
          fieldType: 'text',
          valueText: 'Công ty cũ',
          valueNumber: null,
          valueMoney: null,
          valueCurrency: null,
          valueDate: null,
          valueOption: null,
        },
      ],
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:00:00.000Z',
    };

    const { container } = await mountNode(
      wrap(
        'vi',
        <ProjectSettingsDialog
          open
          onOpenChange={() => undefined}
          orgSlug="org-a"
          project={projectDetail}
          members={[]}
        />,
      ),
    );

    expect(byTestId(container, 'project-settings-meta-fields-section')).not.toBeNull();
    const formEl = findNodes(container, (n) => n.tagName === 'FORM')[0] ?? null;

    // Invalid decimal stops submission before RPC.
    await typeInto(byTestId(container, `project-meta-field-input-${FIELD_VALUE_ID}`), 'abc');
    await act(async () => {
      formEl?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    expect(rpcState.setValueCalls).toHaveLength(0);
    expect(container.textContent).toContain('số thập phân hợp lệ');

    // Valid inputs -> calls projects.metaFields.setValue with canonical decimal & currency.
    await typeInto(byTestId(container, `project-meta-field-input-${FIELD_CLIENT_ID}`), 'Công ty Minh Phát');
    await typeInto(byTestId(container, `project-meta-field-input-${FIELD_VALUE_ID}`), '150000000');
    await changeSelect(byTestId(container, `project-meta-field-currency-${FIELD_VALUE_ID}`), 'USD');
    await changeSelect(byTestId(container, `project-meta-field-input-${FIELD_STATUS_ID}`), 'hoan_tat');

    await act(async () => {
      formEl?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    expect(rpcState.setValueCalls).toHaveLength(3);
    expect(rpcState.setValueCalls.map((c) => c.payload)).toEqual([
      expect.objectContaining({
        projectId: projectDetail.id,
        fieldId: FIELD_CLIENT_ID,
        value: { valueText: 'Công ty Minh Phát' },
      }),
      expect.objectContaining({
        projectId: projectDetail.id,
        fieldId: FIELD_VALUE_ID,
        value: { valueMoney: '150000000', valueCurrency: 'USD' },
      }),
      expect.objectContaining({
        projectId: projectDetail.id,
        fieldId: FIELD_STATUS_ID,
        value: { valueOption: 'hoan_tat' },
      }),
    ]);

    await domHarness.teardownScopedDom();

    // Non-manager (`canManage: false`) has disabled controls & no save button.
    const { container: readOnlyContainer } = await mountNode(
      wrap(
        'vi',
        <ProjectSettingsDialog
          open
          onOpenChange={() => undefined}
          orgSlug="org-a"
          project={{ ...projectDetail, canManage: false }}
          members={[]}
        />,
      ),
    );
    expect(byTestId(readOnlyContainer, 'project-settings-save-btn')).toBeNull();
    expect(byTestId(readOnlyContainer, `project-meta-field-input-${FIELD_CLIENT_ID}`)?.disabled).toBe(true);
    expect(readOnlyContainer.textContent).toContain('Chỉ người quản lý dự án mới có quyền chỉnh sửa');

    await domHarness.teardownScopedDom();
    rpcState.queryClient.clear();
    rpcState.setValueCalls.length = 0;
    rpcState.projectGetCalls.length = 0;

    // Board project omits metaFields/metaFieldValues (production ProjectDetailView case):
    // ProjectSettingsDialog must fetch projects.get via clientForOrg, hydrate meta fields, and save cleanly.
    const boardProjectWithoutMeta: ProjectDetail = {
      id: '10000000-0000-4000-8000-000000000002',
      name: 'Board Project Without Inline Meta',
      description: null,
      ownerUserId: 'u1',
      ownerName: 'Minh',
      status: 'active',
      visibility: 'org',
      canManage: true,
      canWrite: true,
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:00:00.000Z',
    };
    rpcState.projectGetHandler = async () => ({
      ...boardProjectWithoutMeta,
      metaFields: [META_FIELDS[0]!, META_FIELDS[2]!],
      metaFieldValues: [
        {
          fieldId: FIELD_CLIENT_ID,
          key: 'khach_hang',
          label: 'Khách hàng',
          fieldType: 'text',
          valueText: 'Khách Board Cũ',
          valueNumber: null,
          valueMoney: null,
          valueCurrency: null,
          valueDate: null,
          valueOption: null,
        },
      ],
    });
    const { container: hydratedContainer } = await mountNode(
      wrap(
        'vi',
        <ProjectSettingsDialog
          open
          onOpenChange={() => undefined}
          orgSlug="org-a"
          project={boardProjectWithoutMeta}
          members={[]}
        />,
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(rpcState.projectGetCalls).toHaveLength(1);
    expect(rpcState.projectGetCalls[0]).toMatchObject({
      org: 'org-a',
      payload: { id: boardProjectWithoutMeta.id },
    });
    expect(byTestId(hydratedContainer, 'project-settings-meta-fields-section')).not.toBeNull();
    expect(byTestId(hydratedContainer, `project-meta-field-input-${FIELD_CLIENT_ID}`)?.value).toBe('Khách Board Cũ');
    await typeInto(byTestId(hydratedContainer, `project-meta-field-input-${FIELD_VALUE_ID}`), '250000000');
    const hydratedForm = findNodes(hydratedContainer, (n) => n.tagName === 'FORM')[0] ?? null;
    await act(async () => {
      hydratedForm?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    expect(rpcState.setValueCalls).toHaveLength(1);
    expect(rpcState.setValueCalls[0]?.payload).toMatchObject({
      projectId: boardProjectWithoutMeta.id,
      fieldId: FIELD_VALUE_ID,
      value: { valueMoney: '250000000', valueCurrency: 'VND' },
    });
  });

  it('gates org Meta Fields manage button by owner/admin vs member and renders card pills + currency-grouped rollup bar', () => {
    const qc = rpcState.queryClient;
    const listData: ProjectListResult = {
      canWrite: true,
      goalsEnabled: false,
      metaFields: META_FIELDS.slice(0, 3),
      metaFieldRollups: [
        {
          fieldId: FIELD_VALUE_ID,
          key: 'gia_tri_hd',
          label: 'Giá trị HĐ',
          fieldType: 'money',
          currencyCode: 'VND',
          totalsByCurrency: [
            { currencyCode: 'VND', count: 2, sum: '450000000', avg: '225000000' },
            { currencyCode: 'USD', count: 1, sum: '12500.5', avg: '12500.5' },
          ],
        },
      ],
      truncated: true,
      projects: [
        {
          id: '10000000-0000-4000-8000-000000000011',
          name: 'Dự án Alpha',
          description: null,
          ownerUserId: 'u1',
          ownerName: 'Minh',
          status: 'active',
          visibility: 'org',
          memberCount: 2,
          openTaskCount: 3,
          doneTaskCount: 1,
          canManage: true,
          metaFieldValues: [
            {
              fieldId: FIELD_CLIENT_ID,
              key: 'khach_hang',
              label: 'Khách hàng',
              fieldType: 'text',
              valueText: 'Công ty ABC',
              valueNumber: null,
              valueMoney: null,
              valueCurrency: null,
              valueDate: null,
              valueOption: null,
            },
            {
              fieldId: FIELD_VALUE_ID,
              key: 'gia_tri_hd',
              label: 'Giá trị HĐ',
              fieldType: 'money',
              valueText: null,
              valueNumber: null,
              valueMoney: '300000000',
              valueCurrency: 'VND',
              valueDate: null,
              valueOption: null,
            },
          ],
          createdAt: '2026-12-17T00:00:00.000Z',
          updatedAt: '2026-12-17T00:00:00.000Z',
        },
      ],
    };

    // Owner/admin sees manage button, card pills, rollup bar, and truncated note
    qc.setQueryData(['projects', 'list', { status: ['active', 'on_hold', 'done'] }], listData);
    qc.setQueryData(['projects', 'settings', 'get', {}], { goalsEnabled: false, canToggle: true });
    qc.setQueryData(['me', 'get'], { orgs: [{ slug: 'org-a', role: 'owner' }] });

    const ownerHtml = renderToStaticMarkup(wrap('vi', <ProjectsPage />));
    expect(ownerHtml).toContain('data-testid="projects-meta-fields-button"');
    expect(ownerHtml).toContain('data-testid="projects-meta-rollup-bar"');
    expect(ownerHtml).toContain(`data-testid="projects-meta-rollup-sum-${FIELD_VALUE_ID}-VND"`);
    expect(ownerHtml).toContain(`data-testid="projects-meta-rollup-sum-${FIELD_VALUE_ID}-USD"`);
    expect(ownerHtml).toContain('450.000.000');
    expect(ownerHtml).toContain('12.500,5');
    expect(ownerHtml).toContain('data-testid="projects-meta-rollup-truncated"');
    expect(ownerHtml).toContain(`data-testid="project-card-meta-pill-${FIELD_CLIENT_ID}"`);
    expect(ownerHtml).toContain('Khách hàng: Công ty ABC');
    expect(ownerHtml).toContain(`data-testid="project-card-meta-pill-${FIELD_VALUE_ID}"`);

    // Member does NOT see org Meta Fields manage button
    qc.setQueryData(['projects', 'settings', 'get', {}], { goalsEnabled: false, canToggle: false });
    qc.setQueryData(['me', 'get'], { orgs: [{ slug: 'org-a', role: 'member' }] });
    const memberHtml = renderToStaticMarkup(wrap('vi', <ProjectsPage />));
    expect(memberHtml).not.toContain('data-testid="projects-meta-fields-button"');
  });

  it('renders Portfolio meta columns, currency-grouped decimal.js totals footer, and neutralizes CSV formula injection', () => {
    const projectA: ProjectPortfolioItem = {
      id: '20000000-0000-4000-8000-000000000001',
      name: 'Dự án A',
      description: null,
      ownerUserId: 'u1',
      ownerName: 'Lan',
      status: 'active',
      visibility: 'org',
      startOn: null,
      targetOn: null,
      derivedStartOn: null,
      derivedTargetOn: null,
      healthStatus: 'on_track',
      totalTasks: 5,
      completedTasks: 2,
      inProgressTasks: 2,
      overdueTasks: 0,
      completionPct: 40,
      milestones: [],
      budgetSummary: null,
      metaFieldValues: [
        {
          fieldId: FIELD_CLIENT_ID,
          key: 'khach_hang',
          label: 'Khách hàng',
          fieldType: 'text',
          valueText: '=HYPERLINK("https://evil.example","Click")',
          valueNumber: null,
          valueMoney: null,
          valueCurrency: null,
          valueDate: null,
          valueOption: null,
        },
        {
          fieldId: FIELD_VALUE_ID,
          key: 'gia_tri_hd',
          label: 'Giá trị HĐ',
          fieldType: 'money',
          valueText: null,
          valueNumber: null,
          valueMoney: '99999999999999.1234',
          valueCurrency: 'VND',
          valueDate: null,
          valueOption: null,
        },
      ],
      canManage: true,
      canWrite: true,
      updatedAt: '2026-12-17T00:00:00.000Z',
    };

    const projectB: ProjectPortfolioItem = {
      ...projectA,
      id: '20000000-0000-4000-8000-000000000002',
      name: 'Dự án B',
      metaFieldValues: [
        {
          fieldId: FIELD_CLIENT_ID,
          key: 'khach_hang',
          label: 'Khách hàng',
          fieldType: 'text',
          valueText: '+cmd|calc',
          valueNumber: null,
          valueMoney: null,
          valueCurrency: null,
          valueDate: null,
          valueOption: null,
        },
        {
          fieldId: FIELD_VALUE_ID,
          key: 'gia_tri_hd',
          label: 'Giá trị HĐ',
          fieldType: 'money',
          valueText: null,
          valueNumber: null,
          valueMoney: '1000.1111',
          valueCurrency: 'USD',
          valueDate: null,
          valueOption: null,
        },
      ],
    };

    // Verify decimal.js rollup fallback keeps full 14.4 precision without JS float rounding.
    const computed = resolvePortfolioFieldRollups([META_FIELDS[2]!], [projectA, projectB]);
    expect(computed[0]?.totalsByCurrency).toEqual([
      { currencyCode: 'VND', count: 1, sum: '99999999999999.1234', avg: '99999999999999.1234' },
      { currencyCode: 'USD', count: 1, sum: '1000.1111', avg: '1000.1111' },
    ]);

    const overview: ProjectPortfolioOverviewResult = {
      asOfDate: '2026-12-17',
      projects: [projectA, projectB],
      owners: [],
      workload: [],
      totals: {
        projectCount: 2,
        onTrackCount: 2,
        atRiskCount: 0,
        offTrackCount: 0,
        unsetHealthCount: 0,
        totalTasks: 10,
        completedTasks: 4,
        overdueTasks: 0,
      },
      metaFields: [META_FIELDS[0]!, META_FIELDS[2]!, META_FIELDS[4]!],
      metaFieldRollups: computed,
      canWrite: true,
      truncated: false,
    };

    const html = renderToStaticMarkup(
      wrap(
        'vi',
        <ProjectPortfolioView
          slug="org-a"
          data={overview}
          isPending={false}
          error={null}
          isFetching={false}
          refetch={() => undefined}
          healthFilter="all"
          ownerFilter=""
          search=""
          includeArchived={false}
          onHealthFilterChange={() => undefined}
          onOwnerFilterChange={() => undefined}
          onSearchChange={() => undefined}
          onIncludeArchivedChange={() => undefined}
        />,
      ),
    );
    expect(html).toContain(`data-testid="portfolio-meta-head-${FIELD_CLIENT_ID}"`);
    expect(html).toContain(`data-testid="portfolio-meta-head-${FIELD_VALUE_ID}"`);
    expect(html).toContain('data-testid="portfolio-totals-footer"');
    expect(html).toContain(`data-testid="portfolio-totals-currency-${FIELD_VALUE_ID}-VND"`);
    expect(html).toContain(`data-testid="portfolio-totals-currency-${FIELD_VALUE_ID}-USD"`);
    expect(html).toContain('99.999.999.999.999,1234');
    expect(html).toContain('1.000,1111');

    // CSV export includes meta field columns and neutralizes formula injection (=, +, -, @) in headers & cells.
    const maliciousField: ProjectMetaField = {
      ...META_FIELDS[0]!,
      label: '@SUM(A1:A2)',
    };
    const csv = buildPortfolioCsv(
      [projectA, projectB],
      {
        headers: {
          project: 'Dự án',
          status: 'Trạng thái',
          visibility: 'Quyền xem',
          health: 'Tình trạng',
          startOn: 'Bắt đầu',
          targetOn: 'Mục tiêu',
          scheduleSource: 'Nguồn lịch',
          progress: 'Tiến độ',
          tasks: 'Việc',
          overdue: 'Quá hạn',
          budgetBurn: 'Dự toán',
          owner: 'Phụ trách',
        },
        statusLabels: { active: 'Đang chạy' },
        visibilityLabels: { org: 'Toàn công ty', private: 'Riêng tư' },
        healthLabels: { on_track: 'Đúng tiến độ', at_risk: 'Có rủi ro', off_track: 'Trễ hạn', unset: 'Chưa đánh giá' },
        scheduleSourceExplicit: 'Chủ động',
        scheduleSourceDerived: 'Tự suy ra',
        scheduleSourceUnset: 'Chưa đặt',
        unassignedOwner: 'Chưa phân công',
      },
      [maliciousField, META_FIELDS[2]!],
    );
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain(`'@SUM(A1:A2)`);
    expect(csv).toContain(`"'=HYPERLINK(""https://evil.example"",""Click"")"`);
    expect(csv).toContain(`'+cmd|calc`);
    expect(csv).toContain('99999999999999.1234 VND');
    expect(csv).toContain('1000.1111 USD');
  });

  it('aborts stale @Vy suggestions and ProjectSettings saves when org context or cache epoch changes (#9331, #9364)', async () => {
    const deferredSuggest = createDeferred<ProjectMetaFieldsSuggestSchemaResult>();
    rpcState.suggestSchemaHandler = () => deferredSuggest.promise;

    const { container } = await mountNode(
      wrap('vi', <ProjectMetaFieldsDialog open onOpenChange={() => undefined} orgSlug="org-a" canManage />),
    );
    await clickNode(byTestId(container, 'meta-fields-vy-suggest-btn'));
    expect(rpcState.suggestSchemaCalls).toHaveLength(1);

    // Switch active org / bump cache epoch before the in-flight response settles.
    rpcState.currentOrg = 'org-b';
    bumpCacheEpoch(rpcState.queryClient);

    await act(async () => {
      deferredSuggest.resolve({
        mode: 'deterministic',
        tainted: true,
        remainingCapacity: 15,
        suggestions: [
          {
            key: 'stale_field',
            label: 'Stale Org A Field',
            fieldType: 'text',
            reason: 'Must never render after org switch.',
          },
        ],
      });
      await deferredSuggest.promise;
    });

    expect(byTestId(container, 'meta-fields-vy-proposal-surface')).toBeNull();
    expect(container.textContent).not.toContain('Stale Org A Field');
    await domHarness.teardownScopedDom();

    // Also guard ProjectSettingsDialog setValue across cache epoch bump.
    rpcState.currentOrg = 'org-a';
    const deferredSet = createDeferred<unknown>();
    rpcState.setValueHandler = () => deferredSet.promise;
    const invalidateSpy = vi.spyOn(rpcState.queryClient, 'invalidateQueries');

    const projectDetail: ProjectDetail = {
      id: '10000000-0000-4000-8000-000000000001',
      name: 'Org A Project',
      description: null,
      ownerUserId: 'u1',
      ownerName: 'Minh',
      status: 'active',
      visibility: 'org',
      canManage: true,
      canWrite: true,
      metaFields: [META_FIELDS[0]!],
      metaFieldValues: [],
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:00:00.000Z',
    };

    const { container: settingsContainer } = await mountNode(
      wrap(
        'vi',
        <ProjectSettingsDialog
          open
          onOpenChange={() => undefined}
          orgSlug="org-a"
          project={projectDetail}
          members={[]}
        />,
      ),
    );
    await typeInto(byTestId(settingsContainer, `project-meta-field-input-${FIELD_CLIENT_ID}`), 'New Client');
    const formEl = findNodes(settingsContainer, (n) => n.tagName === 'FORM')[0] ?? null;
    await act(async () => {
      formEl?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    expect(rpcState.setValueCalls).toHaveLength(1);
    expect(rpcState.setValueCalls[0]?.org).toBe('org-a');

    // Switch org & bump cache epoch before setValue settles.
    rpcState.currentOrg = 'org-b';
    bumpCacheEpoch(rpcState.queryClient);
    invalidateSpy.mockClear();

    await act(async () => {
      deferredSet.resolve({ projectId: projectDetail.id, fieldId: FIELD_CLIENT_ID, value: null });
      await deferredSet.promise;
    });

    expect(invalidateSpy).not.toHaveBeenCalled();
    expect(rpcState.toastCalls).toHaveLength(0);

    // Same-org unmount mid-flight must still invalidate projects cache once mutation completes.
    await domHarness.teardownScopedDom();
    rpcState.currentOrg = 'org-a';
    rpcState.activeSlug = 'org-a';
    rpcState.queryClient.clear();
    const deferredCreate = createDeferred<{ field: ProjectMetaField }>();
    rpcState.createHandler = () => deferredCreate.promise;
    const { container: dialogContainer, root: dialogRoot } = await mountNode(
      wrap('vi', <ProjectMetaFieldsDialog open onOpenChange={() => undefined} orgSlug="org-a" canManage />),
    );
    await typeInto(byTestId(dialogContainer, 'meta-field-create-label'), 'Hạng mục mới');
    const createForm = findNodes(dialogContainer, (n) => n.tagName === 'FORM')[0] ?? null;
    await act(async () => {
      createForm?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    expect(rpcState.createCalls).toHaveLength(1);

    // Close dialog before create mutation settles while staying in org-a.
    invalidateSpy.mockClear();
    await act(async () => {
      dialogRoot.render(
        wrap('vi', <ProjectMetaFieldsDialog open={false} onOpenChange={() => undefined} orgSlug="org-a" canManage />),
      );
    });
    await act(async () => {
      deferredCreate.resolve({ field: { ...META_FIELDS[0]!, id: '52000000-0000-4000-8000-000000000099', label: 'Hạng mục mới' } });
      await deferredCreate.promise;
    });
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    invalidateSpy.mockRestore();
  });
});
