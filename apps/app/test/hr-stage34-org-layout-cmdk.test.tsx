// SPDX-License-Identifier: AGPL-3.0-only
// Mounted OrgLayout behavioral tests for Stage 34 S34-2 (#9515):
// - Manager (owner) Cmd+K opens HR Quick Actions (?action=new) & live orpc.hr.team.directory search
//   (never orpc.hr.payroll.employees.list) with unaccented Vietnamese matching & ?employeeId= navigation
// - Member (role === 'member') sees ONLY member-safe /hr/my (?tab=attendance, ?tab=pay) quick actions
//   and NEVER fires hr.team.directory or hr.payroll.employees.list
// - Viewer (role === 'viewer') sees ZERO HR quick actions and NEVER fires hr.team.directory
// - Closed palette fires ZERO directory queries
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { HrTeamDirectoryMember } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { fold } from '../src/lib/palette.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const EMP_AN_ID = '00000000-0000-7000-8000-000000000101';
const EMP_BINH_ID = '00000000-0000-7000-8000-000000000102';

const DIRECTORY_MEMBERS: readonly HrTeamDirectoryMember[] = [
  {
    id: EMP_AN_ID,
    legalEntityId: '00000000-0000-7000-8000-000000000001',
    displayName: 'Nguyễn Văn An',
    jobTitle: 'Kế toán trưởng',
    departmentId: '00000000-0000-7000-8000-000000000010',
    departmentName: 'Tài chính',
    workEmail: 'an.nguyen@example.test',
    startedOn: '2024-01-15',
    tenureBucket: '1_to_3y',
    isManager: true,
  },
  {
    id: EMP_BINH_ID,
    legalEntityId: '00000000-0000-7000-8000-000000000001',
    displayName: 'Lê Thị Bình',
    jobTitle: 'Nhân viên hành chính',
    departmentId: '00000000-0000-7000-8000-000000000011',
    departmentName: 'Nhân sự',
    workEmail: 'binh.le@example.test',
    startedOn: '2025-02-01',
    tenureBucket: '1_to_3y',
    isManager: false,
  },
];

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  pathname: '/acme/overview',
  slug: 'acme',
  role: 'owner' as 'owner' | 'admin' | 'member' | 'viewer',
  modules: ['kernel', 'hr'] as string[],
  apiCalls: [] as Array<{ route: string; input: unknown }>,
  settledRoutes: new Set<string>(),
  navigations: [] as Array<Record<string, unknown>>,
  windowListeners: new Map<string, Set<(e: unknown) => void>>(),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: testState.modules,
    stream: false,
    mcpEnabled: false,
    supportUrl: 'mailto:support@example.test',
    statusPage: false,
  }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'https://app.ludy.vn',
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div data-testid="mock-palette-dialog">{children}</div> : null,
  DialogContent: ({
    children,
    showCloseButton: _s,
    initialFocus: _i,
    closeLabel: _c,
    ...rest
  }: { children?: ReactNode; showCloseButton?: boolean; initialFocus?: unknown; closeLabel?: string } & Record<string, unknown>) => (
    <div role="dialog" {...rest}>
      {children}
    </div>
  ),
  DialogHeader: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <div {...rest}>{children}</div>,
  DialogTitle: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <h2 {...rest}>{children}</h2>,
  DialogDescription: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) => <p {...rest}>{children}</p>,
}));

vi.mock('@tanstack/react-router', async () => {
  return {
    Outlet: () => <div data-testid="outlet-stub" />,
    Link: ({
      to,
      params,
      children,
      ...rest
    }: { to: string; params?: Record<string, string>; children?: ReactNode } & Record<string, unknown>) => {
      const { activeOptions: _a, search: _s, hash: _h, ...anchor } = rest;
      return (
        <a href={to.replace('$slug', params?.slug ?? '')} {...anchor}>
          {children}
        </a>
      );
    },
    useLocation: () => ({ pathname: testState.pathname }),
    useRouterState: ({
      select,
    }: {
      select: (s: {
        resolvedLocation: { pathname: string; href: string };
        location: { pathname: string; href: string };
      }) => unknown;
    }) =>
      select({
        resolvedLocation: { pathname: testState.pathname, href: testState.pathname },
        location: { pathname: testState.pathname, href: testState.pathname },
      }),
    useParams: () => ({ slug: testState.slug }),
    useNavigate: () => (opts: Record<string, unknown>) => {
      testState.navigations.push(opts);
      return Promise.resolve();
    },
    useRouter: () => ({ invalidate: () => Promise.resolve() }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
  });

  const resolveRoute = (route: string, input: unknown) => {
    testState.apiCalls.push({ route, input });
    if (route === 'hr.payroll.employees.list') {
      throw new Error('SECURITY VIOLATION: Cmd+K called hr.payroll.employees.list');
    }
    if (route === 'org.apps') {
      return {
        apps: testState.modules
          .filter((m) => m !== 'kernel')
          .map((id) => ({ id, effective: true })),
      };
    }
    if (route === 'me.get') {
      return {
        userId: 'u-1',
        email: 'user@example.test',
        orgs: [{ orgId: 'org-1', slug: 'acme', name: 'Công ty Acme', role: testState.role }],
      };
    }
    if (route === 'org.get') return { permissions: [] };
    if (route === 'ai.meter') {
      return { aiOn: false, percent: null, state: 'none', scope: null, resetAt: '2026-12-01T00:00:00Z' };
    }
    if (route === 'inbox.raised') return { total: 0 };
    if (route === 'today.list') return { coworkers: { gm: 'Vy' }, items: [] };
    if (route === 'hr.team.directory') {
      const q = fold(String((input as { search?: string } | undefined)?.search ?? '').trim());
      const words = q.split(/\s+/).filter(Boolean);
      const items = DIRECTORY_MEMBERS.filter((m) => {
        if (words.length === 0) return true;
        const hay = fold(`${m.displayName} ${m.jobTitle ?? ''} ${m.departmentName ?? ''} ${m.workEmail ?? ''}`);
        return words.every((w) => hay.includes(w));
      });
      return { items, totalActive: DIRECTORY_MEMBERS.length };
    }
    return [];
  };

  const makeApi = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const route = path.join('.');
            return {
              queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
              queryFn: async () => {
                const res = resolveRoute(route, opts?.input);
                queueMicrotask(() => {
                  testState.settledRoutes.add(route);
                });
                return res;
              },
            };
          };
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        return makeApi([...path, prop]);
      },
    });

  return {
    orpc: makeApi([]),
    client: makeApi([]),
    clientForOrg: () => makeApi([]),
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    takeOrgLeftNotice: () => null,
    fetchStreamTicket: async () => ({ ticket: 't' }),
  };
});

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
  };
}

function installWindowGlobals(body: FakeDomNode): () => void {
  const g = globalThis as Record<string, unknown>;
  const saved = new Map<string, { had: boolean; value: unknown }>();
  const setGlobal = (key: string, value: unknown) => {
    if (!saved.has(key)) saved.set(key, { had: key in globalThis, value: g[key] });
    g[key] = value;
  };

  testState.windowListeners.clear();
  setGlobal('addEventListener', (type: string, fn: (e: unknown) => void) => {
    let set = testState.windowListeners.get(type);
    if (!set) {
      set = new Set();
      testState.windowListeners.set(type, set);
    }
    set.add(fn);
  });
  setGlobal('removeEventListener', (type: string, fn: (e: unknown) => void) => {
    testState.windowListeners.get(type)?.delete(fn);
  });
  setGlobal('matchMedia', (query: string) => ({
    matches: query === '(min-width: 768px)',
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
  }));
  setGlobal('localStorage', createMemoryStorage());

  const doc = g.document as Record<string, unknown>;
  doc.oninput = null;
  doc.onchange = null;
  doc.querySelector = (selector: string) => body.querySelector(selector);
  doc.querySelectorAll = (selector: string) => body.querySelectorAll(selector);

  return () => {
    testState.windowListeners.clear();
    for (const [key, entry] of saved) {
      if (entry.had) g[key] = entry.value;
      else delete g[key];
    }
  };
}

const bootstrapHarness = createScopedDomHarness();
const bootstrapBody = bootstrapHarness.installScopedDom();
const restoreBootstrapWindow = installWindowGlobals(bootstrapBody);
const { createRoot } = await import('react-dom/client');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { OrgLayout } = await import('../src/routes/org-layout.tsx');
const { setOrgModules } = await import('../src/lib/org-modules.ts');
restoreBootstrapWindow();
await bootstrapHarness.teardownScopedDom();

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, nextValue: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function openPaletteWithShortcut(): void {
  const event = {
    type: 'keydown',
    key: 'k',
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    preventDefault() {},
  };
  for (const listener of Array.from(testState.windowListeners.get('keydown') ?? [])) {
    listener(event);
  }
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
  });
}

async function waitUntil(predicate: () => boolean, label: string, maxMs = 800): Promise<void> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    });
    await flushMicrotasks();
  }
  if (!predicate()) {
    throw new Error(`Timed out waiting for: ${label}`);
  }
}

async function waitForSettledSearch(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 310));
  });
  await flushMicrotasks();
}

describe('OrgLayout mounted Cmd+K HR behavior (#9515)', () => {
  let restoreWindow: (() => void) | null = null;
  const domHarness = createScopedDomHarness(() => {
    restoreWindow?.();
    restoreWindow = null;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    setActiveLocale('vi');
    testState.role = 'owner';
    testState.modules = ['kernel', 'hr'];
    setOrgModules(null);
    testState.apiCalls = [];
    testState.settledRoutes.clear();
    testState.navigations = [];
    testState.queryClient.clear();
  });

  async function mountLayout(locale: 'vi' | 'en' = 'vi') {
    setOrgModules(testState.modules);
    const body = domHarness.installScopedDom();
    restoreWindow = installWindowGlobals(body);
    setActiveLocale(locale);
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <OrgLayout />
          </I18nProvider>
        </QueryClientProvider>,
      );
      await Promise.resolve();
    });
    await waitUntil(
      () => testState.settledRoutes.has('me.get') && testState.settledRoutes.has('org.apps'),
      'OrgLayout bootstrap queries (me.get, org.apps)',
    );
    await flushMicrotasks();
    return container;
  }

  async function openPaletteAndWaitForOption(container: FakeDomNode, expectedText: string) {
    await act(async () => {
      openPaletteWithShortcut();
    });
    await waitUntil(
      () =>
        container.querySelector('[data-testid="mock-palette-dialog"]') !== null &&
        container.querySelectorAll('[role="option"]').some((opt) => opt.textContent.includes(expectedText)),
      `Cmd+K option containing "${expectedText}"`,
    );
  }

  it('enables orpc.hr.team.directory only for managers when palette is open & settled, never hr.payroll.employees.list', async () => {
    testState.role = 'owner';
    testState.modules = ['kernel', 'hr'];
    const container = await mountLayout();

    // Closed palette: zero directory queries.
    expect(testState.apiCalls.some((c) => c.route === 'hr.team.directory')).toBe(false);

    // Open Cmd+K: still no directory query before typing >= 2 chars.
    await openPaletteAndWaitForOption(container, 'Thêm nhân viên mới');
    expect(testState.apiCalls.some((c) => c.route === 'hr.team.directory')).toBe(false);

    // Click "Thêm nhân viên mới" quick action -> navigates to ?action=new.
    const optionsBeforeSearch = container.querySelectorAll('[role="option"]');
    const addEmpOpt = optionsBeforeSearch.find((opt) => opt.textContent.includes('Thêm nhân viên mới'));
    expect(addEmpOpt).toBeDefined();
    await act(async () => {
      clickNode(addEmpOpt!);
    });
    expect(testState.navigations).toContainEqual({
      to: '/$slug/hr/employees',
      params: { slug: 'acme' },
      search: { action: 'new' },
    });

    // Re-open Cmd+K and type unaccented "nguyen an".
    await openPaletteAndWaitForOption(container, 'Thêm nhân viên mới');
    const input = container.querySelector('input[role="combobox"]');
    expect(input).not.toBeNull();
    await act(async () => {
      setInputValue(input!, 'nguyen an');
    });

    // Before 250ms debounce settles, hr.team.directory must not fire yet.
    expect(testState.apiCalls.some((c) => c.route === 'hr.team.directory')).toBe(false);

    await waitForSettledSearch();
    await waitUntil(
      () => container.querySelector('[role="group"][aria-label="Nhân viên"]') !== null,
      'employees group in Cmd+K',
    );

    const dirCalls = testState.apiCalls.filter((c) => c.route === 'hr.team.directory');
    expect(dirCalls).toEqual([{ route: 'hr.team.directory', input: { search: 'nguyen an' } }]);
    expect(testState.apiCalls.some((c) => c.route.includes('payroll.employees'))).toBe(false);

    const empGroup = container.querySelector('[role="group"][aria-label="Nhân viên"]');
    expect(empGroup).not.toBeNull();
    const empOpt = empGroup!.querySelector('[role="option"]');
    expect(empOpt?.textContent).toContain('Nguyễn Văn An');
    expect(empOpt?.textContent).toContain('an.nguyen@example.test');

    await act(async () => {
      clickNode(empOpt!);
    });
    expect(testState.navigations).toContainEqual({
      to: '/$slug/hr/employees',
      params: { slug: 'acme' },
      search: { employeeId: EMP_AN_ID },
    });
  });

  it('shows only member-safe /hr/my quick actions to member and never calls hr.team.directory', async () => {
    testState.role = 'member';
    testState.modules = ['kernel', 'hr'];
    const container = await mountLayout();

    await openPaletteAndWaitForOption(container, 'Chấm công và xin nghỉ phép');

    const optionTexts = container.querySelectorAll('[role="option"]').map((o) => o.textContent);
    expect(optionTexts.some((t) => t.includes('Thêm nhân viên mới'))).toBe(false);
    expect(optionTexts.some((t) => t.includes('Mở bảng lương tháng'))).toBe(false);

    const myAttOpt = container
      .querySelectorAll('[role="option"]')
      .find((o) => o.textContent.includes('Chấm công và xin nghỉ phép'));
    expect(myAttOpt).toBeDefined();
    await act(async () => {
      clickNode(myAttOpt!);
    });
    expect(testState.navigations).toContainEqual({
      to: '/$slug/hr/my',
      params: { slug: 'acme' },
      search: { tab: 'attendance' },
    });

    await openPaletteAndWaitForOption(container, 'Chấm công và xin nghỉ phép');
    const input = container.querySelector('input[role="combobox"]');
    await act(async () => {
      setInputValue(input!, 'nguyen an');
    });
    await waitForSettledSearch();

    expect(testState.apiCalls.some((c) => c.route === 'hr.team.directory')).toBe(false);
    expect(testState.apiCalls.some((c) => c.route.includes('payroll.employees'))).toBe(false);
    expect(container.querySelector('[role="group"][aria-label="Nhân viên"]')).toBeNull();
  });

  it('exposes zero HR quick actions or employee search queries to viewer', async () => {
    testState.role = 'viewer';
    testState.modules = ['kernel', 'hr'];
    const container = await mountLayout();

    await openPaletteAndWaitForOption(container, 'Đổi giao diện');

    const optionTexts = container.querySelectorAll('[role="option"]').map((o) => o.textContent);
    expect(optionTexts.length).toBeGreaterThan(0);
    expect(optionTexts.some((t) => t.includes('Thêm nhân viên mới'))).toBe(false);
    expect(optionTexts.some((t) => t.includes('Chấm công và xin nghỉ phép'))).toBe(false);
    expect(optionTexts.some((t) => t.includes('Xem phiếu lương của tôi'))).toBe(false);
    expect(optionTexts.some((t) => t.includes('Cổng nhân viên'))).toBe(false);

    const input = container.querySelector('input[role="combobox"]');
    await act(async () => {
      setInputValue(input!, 'nguyen an');
    });
    await waitForSettledSearch();

    expect(testState.apiCalls.some((c) => c.route === 'hr.team.directory')).toBe(false);
    expect(testState.apiCalls.some((c) => c.route.includes('payroll.employees'))).toBe(false);
  });

  it('renders bilingual English HR quick actions when active locale is en', async () => {
    testState.role = 'owner';
    testState.modules = ['kernel', 'hr'];
    const container = await mountLayout('en');

    await openPaletteAndWaitForOption(container, 'Add new employee');

    const addEmpEn = container
      .querySelectorAll('[role="option"]')
      .find((opt) => opt.textContent.includes('Add new employee'));
    expect(addEmpEn).toBeDefined();
    await act(async () => {
      clickNode(addEmpEn!);
    });
    expect(testState.navigations).toContainEqual({
      to: '/$slug/hr/employees',
      params: { slug: 'acme' },
      search: { action: 'new' },
    });
  });
});
