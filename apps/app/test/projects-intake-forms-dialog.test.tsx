// SPDX-License-Identifier: AGPL-3.0-only
// Mounted DOM tests for #8816 (Batch 63a Project Intake & Portal review follow-ups):
//   1) Stale mutation callback guard across dialog close/reopen, project switch, and org switch
//      (keeping query invalidation independent of the dialog session guard)
//   2) Clipboard fallback for list-row copy actions (temporary textarea + execCommand, plus manual fallback input & error toast)
//   3) Prototype-safe Object.hasOwn custom-answer reads/writes in PublicIntakeFormCard (constructor / toString keys)
//   4) Iframe embed snippet alignment with enforced frame-ancestors 'none' policy.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cloneElement,
  createContext,
  isValidElement,
  useContext,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectIntakeFormItem, ProjectIntakeFormListResult } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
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

const PROJECT_1 = '10000000-0000-4000-8000-000000000001';
const PROJECT_2 = '10000000-0000-4000-8000-000000000002';
const FORM_A_ID = '20000000-0000-4000-8000-000000000001';
const FORM_B_ID = '20000000-0000-4000-8000-000000000002';
const USER_1 = '30000000-0000-4000-8000-000000000001';

function makeForm(overrides: Partial<ProjectIntakeFormItem> = {}): ProjectIntakeFormItem {
  return {
    id: FORM_A_ID,
    projectId: PROJECT_1,
    title: 'Form A',
    description: null,
    allowedFields: {
      description: true,
      priority: true,
      submitterName: true,
      submitterContact: true,
    },
    customQuestions: [],
    expiresAt: null,
    revokedAt: null,
    state: 'live',
    createdBy: USER_1,
    createdByName: 'Test User',
    canManage: true,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeListResult(
  projectId: string,
  forms: ProjectIntakeFormItem[],
): ProjectIntakeFormListResult {
  return {
    projectId,
    canWrite: true,
    canManage: true,
    forms,
  };
}

const rpcControls = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  currentOrg: 'org-a' as string | null,
  toastCalls: [] as Array<{ message: string; tone: string | undefined }>,
  listByProject: new Map<string, ProjectIntakeFormListResult>(),
  createQueue: [] as Array<(input: Record<string, unknown>) => Promise<unknown>>,
  updateQueue: [] as Array<(input: Record<string, unknown>) => Promise<unknown>>,
  revokeQueue: [] as Array<(input: Record<string, unknown>) => Promise<unknown>>,
  createCalls: [] as Array<Record<string, unknown>>,
  updateCalls: [] as Array<Record<string, unknown>>,
  revokeCalls: [] as Array<Record<string, unknown>>,
}));

vi.mock('../src/i18n/provider.tsx', () => ({
  useFormat: () => ({
    date: (v: string) => v.slice(0, 10),
    dateTime: (v: string) => v,
    number: (v: number | bigint | string) => String(v),
  }),
  useLocaleSetting: () => ({ locale: 'en', setLocale: () => undefined }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => {
    rpcControls.toastCalls.push({ message, tone });
    return rpcControls.toastCalls.length;
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcControls.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
      mutations: { retry: false },
    },
  });

  const dispatchQuery = async (fullPath: string, input: Record<string, unknown>) => {
    if (fullPath === 'projects.intakeForms.list') {
      const pid = String(input.projectId ?? '');
      return rpcControls.listByProject.get(pid) ?? makeListResult(pid, []);
    }
    return {};
  };

  const dispatchMutation = async (fullPath: string, input: Record<string, unknown>) => {
    if (fullPath === 'projects.intakeForms.create') {
      rpcControls.createCalls.push(input);
      const next = rpcControls.createQueue.shift();
      if (next) return next(input);
      return {
        form: makeForm({ id: FORM_A_ID, projectId: String(input.projectId), title: String(input.title) }),
        intakePath: '/-/intake/default-token-aaaaaaaaaaaaaaaaaaaaaaaaaaa',
      };
    }
    if (fullPath === 'projects.intakeForms.update') {
      rpcControls.updateCalls.push(input);
      const next = rpcControls.updateQueue.shift();
      if (next) return next(input);
      return {
        form: makeForm({ id: String(input.intakeFormId), title: String(input.title) }),
      };
    }
    if (fullPath === 'projects.intakeForms.revoke') {
      rpcControls.revokeCalls.push(input);
      const next = rpcControls.revokeQueue.shift();
      if (next) return next(input);
      return {
        form: makeForm({ id: String(input.intakeFormId), state: 'revoked' }),
      };
    }
    return {};
  };

  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string | symbol) => {
        if (typeof prop === 'symbol' || prop === 'then' || prop === 'catch' || prop === 'finally') {
          return undefined;
        }
        if (prop === 'queryOptions') {
          const fullPath = path.join('.');
          return (args?: { input?: Record<string, unknown> }) => ({
            queryKey: [...path, args?.input ?? {}],
            queryFn: () => dispatchQuery(fullPath, args?.input ?? {}),
          });
        }
        if (prop === 'mutationOptions') {
          const fullPath = path.join('.');
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: (input: Record<string, unknown>) => dispatchMutation(fullPath, input),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });

  return {
    client: node([]),
    clientForOrg: () => node([]),
    orpc: node([]),
    queryClient: rpcControls.queryClient,
    getCurrentOrg: () => rpcControls.currentOrg,
    setCurrentOrg: (slug: string | null) => {
      rpcControls.currentOrg = slug;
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
    DialogTrigger: wrap('div'),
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

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectIntakeFormsDialog } = await import('../src/components/project-intake-forms-dialog.tsx');
const { PublicIntakeFormCard } = await import('../src/routes/public-intake.tsx');

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;
const origNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const origLocationDesc = Object.getOwnPropertyDescriptor(globalThis, 'location');
const origFetchDesc = Object.getOwnPropertyDescriptor(globalThis, 'fetch');

function installTestLocation() {
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    writable: true,
    value: { origin: 'https://app.ludy.test', hash: '' },
  });
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

function setInputValue(input: FakeDomNode, nextValue: string): void {
  if (input.tagName === 'INPUT' && input.type === '') input.type = 'text';
  fakeValueSetter?.call(input, nextValue);
  input.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  input.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
}

function wrap(node: ReactElement) {
  return (
    <QueryClientProvider client={rpcControls.queryClient}>
      <IntlProvider locale="en" timeZone="Asia/Ho_Chi_Minh" messages={catalog('en')}>
        {node}
      </IntlProvider>
    </QueryClientProvider>
  );
}

const domHarness = createScopedDomHarness(() => {
  rpcControls.queryClient.clear();
  rpcControls.currentOrg = 'org-a';
  rpcControls.toastCalls.length = 0;
  rpcControls.listByProject.clear();
  rpcControls.createQueue.length = 0;
  rpcControls.updateQueue.length = 0;
  rpcControls.revokeQueue.length = 0;
  rpcControls.createCalls.length = 0;
  rpcControls.updateCalls.length = 0;
  rpcControls.revokeCalls.length = 0;
  vi.restoreAllMocks();
});

afterEach(async () => {
  delete (FakeDomNode.prototype as unknown as Record<string, unknown>).select;
  if (origNavigatorDesc) {
    Object.defineProperty(globalThis, 'navigator', origNavigatorDesc);
  } else {
    delete (globalThis as Record<string, unknown>).navigator;
  }
  if (origLocationDesc) {
    Object.defineProperty(globalThis, 'location', origLocationDesc);
  } else {
    delete (globalThis as Record<string, unknown>).location;
  }
  if (origFetchDesc) {
    Object.defineProperty(globalThis, 'fetch', origFetchDesc);
  } else {
    delete (globalThis as Record<string, unknown>).fetch;
  }
  await domHarness.teardownScopedDom();
});

describe('ProjectIntakeFormsDialog & PublicIntakeFormCard regressions (#8816)', () => {
  it('guards stale update, create, and revoke mutation callbacks across dialog close/reopen and keeps query invalidation independent', async () => {
    const body = domHarness.installScopedDom();
    installTestLocation();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;

    const formA = makeForm({ id: FORM_A_ID, title: 'Form A' });
    const formB = makeForm({ id: FORM_B_ID, title: 'Form B' });
    rpcControls.listByProject.set(PROJECT_1, makeListResult(PROJECT_1, [formA, formB]));

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const invalidateSpy = vi.spyOn(rpcControls.queryClient, 'invalidateQueries');

    // 1) Stale updateMutation: submit Edit Form A, close dialog, reopen, open Edit Form B, then resolve A.
    const deferredUpdate = createDeferred<{ form: ProjectIntakeFormItem }>();
    rpcControls.updateQueue.push(() => deferredUpdate.promise);

    await act(async () => {
      root.render(
        wrap(
          <ProjectIntakeFormsDialog
            open
            onOpenChange={() => undefined}
            projectId={PROJECT_1}
            canWrite
            orgSlug="org-a"
          />,
        ),
      );
      await flushAsync();
    });

    await act(async () => {
      clickNode(container.querySelector(`[data-testid="intake-form-edit-${FORM_A_ID}"]`)!);
    });
    const editFormA = container.querySelector('[data-testid="intake-edit-form"]')!;
    await act(async () => {
      submitForm(editFormA);
    });

    // Close and reopen the outer dialog while Edit A is still in flight.
    await act(async () => {
      root.render(
        wrap(
          <ProjectIntakeFormsDialog
            open={false}
            onOpenChange={() => undefined}
            projectId={PROJECT_1}
            canWrite
            orgSlug="org-a"
          />,
        ),
      );
      await flushAsync();
    });
    await act(async () => {
      root.render(
        wrap(
          <ProjectIntakeFormsDialog
            open
            onOpenChange={() => undefined}
            projectId={PROJECT_1}
            canWrite
            orgSlug="org-a"
          />,
        ),
      );
      await flushAsync();
    });

    // Start editing Form B with unsaved changes.
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="intake-form-edit-${FORM_B_ID}"]`)!);
    });
    const editTitleB = container.querySelector('[data-testid="intake-edit-title-input"]')!;
    await act(async () => {
      setInputValue(editTitleB, 'Unsaved Form B');
    });

    invalidateSpy.mockClear();
    rpcControls.toastCalls.length = 0;

    // Resolve stale Edit A: query invalidation still runs, but Form B's dialog and draft remain untouched.
    await act(async () => {
      deferredUpdate.resolve({ form: { ...formA, title: 'Form A Updated' } });
      await flushAsync();
    });

    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="intake-edit-dialog"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="intake-edit-title-input"]')?.value).toBe('Unsaved Form B');
    expect(rpcControls.toastCalls).toEqual([]);

    // Cancel Edit B before testing stale createMutation.
    await act(async () => {
      root.render(
        wrap(
          <ProjectIntakeFormsDialog
            open={false}
            onOpenChange={() => undefined}
            projectId={PROJECT_1}
            canWrite
            orgSlug="org-a"
          />,
        ),
      );
      await flushAsync();
    });
    await act(async () => {
      root.render(
        wrap(
          <ProjectIntakeFormsDialog
            open
            onOpenChange={() => undefined}
            projectId={PROJECT_1}
            canWrite
            orgSlug="org-a"
          />,
        ),
      );
      await flushAsync();
    });

    // 2) Stale createMutation: submit Create, close & reopen, type "Draft B", then resolve stale Create.
    const deferredCreate = createDeferred<{ form: ProjectIntakeFormItem; intakePath: string }>();
    rpcControls.createQueue.push(() => deferredCreate.promise);

    await act(async () => {
      setInputValue(container.querySelector('[data-testid="intake-form-title-input"]')!, 'Stale Create');
    });
    await act(async () => {
      submitForm(container.querySelector('[data-testid="intake-create-form"]')!);
    });

    await act(async () => {
      root.render(
        wrap(
          <ProjectIntakeFormsDialog
            open={false}
            onOpenChange={() => undefined}
            projectId={PROJECT_1}
            canWrite
            orgSlug="org-a"
          />,
        ),
      );
      await flushAsync();
    });
    await act(async () => {
      root.render(
        wrap(
          <ProjectIntakeFormsDialog
            open
            onOpenChange={() => undefined}
            projectId={PROJECT_1}
            canWrite
            orgSlug="org-a"
          />,
        ),
      );
      await flushAsync();
    });
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="intake-form-title-input"]')!, 'Draft B');
    });

    invalidateSpy.mockClear();
    rpcControls.toastCalls.length = 0;

    await act(async () => {
      deferredCreate.resolve({
        form: makeForm({ id: '20000000-0000-4000-8000-000000000099', title: 'Stale Create' }),
        intakePath: '/-/intake/stale-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      });
      await flushAsync();
    });

    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="intake-form-title-input"]')?.value).toBe('Draft B');
    expect(container.querySelector('[data-testid="intake-created-url-banner"]')).toBeNull();
    expect(rpcControls.toastCalls).toEqual([]);

    // 3) Stale revokeMutation: revoke Form A, close & reopen, open Revoke Confirm for Form B, then resolve A.
    const deferredRevoke = createDeferred<{ form: ProjectIntakeFormItem }>();
    rpcControls.revokeQueue.push(() => deferredRevoke.promise);

    await act(async () => {
      clickNode(container.querySelector(`[data-testid="intake-form-revoke-${FORM_A_ID}"]`)!);
    });
    const confirmRevokeA = container
      .querySelectorAll('button')
      .find((btn) => btn.textContent === 'Revoke' && btn.closest('[role="dialog"]')?.querySelector('h2')?.textContent?.includes('Form A'));
    expect(confirmRevokeA).toBeDefined();
    await act(async () => {
      clickNode(confirmRevokeA!);
    });

    await act(async () => {
      root.render(
        wrap(
          <ProjectIntakeFormsDialog
            open={false}
            onOpenChange={() => undefined}
            projectId={PROJECT_1}
            canWrite
            orgSlug="org-a"
          />,
        ),
      );
      await flushAsync();
    });
    await act(async () => {
      root.render(
        wrap(
          <ProjectIntakeFormsDialog
            open
            onOpenChange={() => undefined}
            projectId={PROJECT_1}
            canWrite
            orgSlug="org-a"
          />,
        ),
      );
      await flushAsync();
    });
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="intake-form-revoke-${FORM_B_ID}"]`)!);
    });

    invalidateSpy.mockClear();
    rpcControls.toastCalls.length = 0;

    await act(async () => {
      deferredRevoke.resolve({ form: { ...formA, state: 'revoked' } });
      await flushAsync();
    });

    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    const openRevokeHeadingB = container
      .querySelectorAll('h2')
      .find((h) => h.textContent.includes('Form B'));
    expect(openRevokeHeadingB).toBeDefined();
    expect(rpcControls.toastCalls).toEqual([]);

    // 4) Project switch guard: close cleanly, start create under PROJECT_1, switch to PROJECT_2 without closing, resolve PROJECT_1 create.
    await act(async () => {
      root.render(
        wrap(
          <ProjectIntakeFormsDialog
            open={false}
            onOpenChange={() => undefined}
            projectId={PROJECT_1}
            canWrite
            orgSlug="org-a"
          />,
        ),
      );
      await flushAsync();
    });

    const deferredProjectCreate = createDeferred<{ form: ProjectIntakeFormItem; intakePath: string }>();
    rpcControls.createQueue.push(() => deferredProjectCreate.promise);
    rpcControls.listByProject.set(PROJECT_2, makeListResult(PROJECT_2, []));

    await act(async () => {
      root.render(
        wrap(
          <ProjectIntakeFormsDialog
            open
            onOpenChange={() => undefined}
            projectId={PROJECT_1}
            canWrite
            orgSlug="org-a"
          />,
        ),
      );
      await flushAsync();
    });
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="intake-form-title-input"]')!, 'Project 1 Form');
    });
    await act(async () => {
      submitForm(container.querySelector('[data-testid="intake-create-form"]')!);
    });

    await act(async () => {
      root.render(
        wrap(
          <ProjectIntakeFormsDialog
            open
            onOpenChange={() => undefined}
            projectId={PROJECT_2}
            canWrite
            orgSlug="org-a"
          />,
        ),
      );
      await flushAsync();
    });

    invalidateSpy.mockClear();
    rpcControls.toastCalls.length = 0;
    await act(async () => {
      deferredProjectCreate.resolve({
        form: makeForm({ id: '20000000-0000-4000-8000-000000000077', projectId: PROJECT_1, title: 'Project 1 Form' }),
        intakePath: '/-/intake/project-1-token-aaaaaaaaaaaaaaaaaaaaaaaaaa',
      });
      await flushAsync();
    });

    expect(invalidateSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="intake-created-url-banner"]')).toBeNull();
    expect(rpcControls.toastCalls).toEqual([]);

    // 5) Org switch guard: start create under org-a, switch to org-b without closing, resolve org-a create.
    const deferredOrgCreate = createDeferred<{ form: ProjectIntakeFormItem; intakePath: string }>();
    rpcControls.createQueue.push(() => deferredOrgCreate.promise);

    await act(async () => {
      root.render(
        wrap(
          <ProjectIntakeFormsDialog
            open
            onOpenChange={() => undefined}
            projectId={PROJECT_2}
            canWrite
            orgSlug="org-a"
          />,
        ),
      );
      await flushAsync();
    });
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="intake-form-title-input"]')!, 'Org A Form');
    });
    await act(async () => {
      submitForm(container.querySelector('[data-testid="intake-create-form"]')!);
    });

    await act(async () => {
      rpcControls.currentOrg = 'org-b';
      root.render(
        wrap(
          <ProjectIntakeFormsDialog
            open
            onOpenChange={() => undefined}
            projectId={PROJECT_2}
            canWrite
            orgSlug="org-b"
          />,
        ),
      );
      await flushAsync();
    });

    rpcControls.toastCalls.length = 0;
    await act(async () => {
      deferredOrgCreate.resolve({
        form: makeForm({ id: '20000000-0000-4000-8000-000000000088', projectId: PROJECT_2, title: 'Org A Form' }),
        intakePath: '/-/intake/org-a-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      });
      await flushAsync();
    });

    expect(container.querySelector('[data-testid="intake-created-url-banner"]')).toBeNull();
    expect(rpcControls.toastCalls).toEqual([]);
  });

  it('aligns UI with enforced frame-ancestors policy and handles list-row clipboard fallbacks + failure feedback', async () => {
    const body = domHarness.installScopedDom();
    installTestLocation();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;

    const formA = makeForm({ id: FORM_A_ID, title: 'Form A' });
    const formB = makeForm({ id: FORM_B_ID, title: 'Form B' });
    rpcControls.listByProject.set(PROJECT_1, makeListResult(PROJECT_1, [formA, formB]));

    const tokenA = 'a'.repeat(43);
    const tokenB = 'b'.repeat(43);
    rpcControls.createQueue.push(
      async () => ({ form: formA, intakePath: `/-/intake/${tokenA}` }),
      async () => ({ form: formB, intakePath: `/-/intake/${tokenB}` }),
    );

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrap(
          <ProjectIntakeFormsDialog
            open
            onOpenChange={() => undefined}
            projectId={PROJECT_1}
            canWrite
            orgSlug="org-a"
          />,
        ),
      );
      await flushAsync();
    });

    // Create Form A, then Form B so the banner shows only B while Form A retains its session link on its list row.
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="intake-form-title-input"]')!, 'Form A');
    });
    await act(async () => {
      submitForm(container.querySelector('[data-testid="intake-create-form"]')!);
      await flushAsync();
    });
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="intake-form-title-input"]')!, 'Form B');
    });
    await act(async () => {
      submitForm(container.querySelector('[data-testid="intake-create-form"]')!);
      await flushAsync();
    });

    // Requirement 4: no dead iframe embed inputs or copy-embed buttons offered when frame-ancestors is 'none'.
    expect(container.querySelector('[data-testid="intake-created-copy-btn"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="intake-standalone-policy-note"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="intake-created-embed-input"]')).toBeNull();
    expect(container.querySelector('[data-testid="intake-created-copy-embed-btn"]')).toBeNull();
    expect(container.querySelector(`[data-testid="intake-form-copy-embed-${FORM_A_ID}"]`)).toBeNull();
    expect(container.querySelector(`[data-testid="intake-form-copy-embed-${FORM_B_ID}"]`)).toBeNull();

    // Requirement 2a: navigator.clipboard unavailable -> list-row copy falls back to temporary textarea + execCommand('copy').
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {},
    });
    let copiedViaExecCommand: string | null = null;
    let selectedWasCalled = false;
    (FakeDomNode.prototype as unknown as Record<string, unknown>).select = function (this: FakeDomNode) {
      selectedWasCalled = true;
    };
    (globalThis.document as unknown as Record<string, unknown>).execCommand = (cmd: string) => {
      if (cmd !== 'copy') return false;
      const active = (globalThis.document as unknown as { activeElement?: FakeDomNode | null }).activeElement;
      copiedViaExecCommand = active?.value ?? null;
      return true;
    };

    rpcControls.toastCalls.length = 0;
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="intake-form-copy-link-${FORM_A_ID}"]`)!);
      await flushAsync();
    });

    expect(selectedWasCalled).toBe(true);
    expect(copiedViaExecCommand).toBe(`https://app.ludy.test/-/intake/${tokenA}`);
    expect(container.querySelectorAll('textarea')).toHaveLength(1); // Only the create-form description textarea remains.
    expect(rpcControls.toastCalls).toEqual([{ message: 'Copied intake form link', tone: 'success' }]);

    // Requirement 2b: both navigator.clipboard.writeText AND execCommand('copy') fail ->
    // row A reveals a selectable manual-copy input with A's exact URL and emits an error toast.
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        clipboard: {
          writeText: async () => {
            throw new Error('Clipboard permission denied');
          },
        },
      },
    });
    (globalThis.document as unknown as Record<string, unknown>).execCommand = () => false;

    rpcControls.toastCalls.length = 0;
    await act(async () => {
      clickNode(container.querySelector(`[data-testid="intake-form-copy-link-${FORM_A_ID}"]`)!);
      await flushAsync();
    });

    const manualInputA = container.querySelector(`[data-testid="intake-form-manual-copy-${FORM_A_ID}"]`);
    expect(manualInputA).not.toBeNull();
    expect(manualInputA?.value).toBe(`https://app.ludy.test/-/intake/${tokenA}`);
    expect(rpcControls.toastCalls).toEqual([
      {
        message: 'Could not copy automatically. Select the field and copy it manually.',
        tone: 'error',
      },
    ]);

    // Requirement 2c: banner copy failure also reports an error toast.
    rpcControls.toastCalls.length = 0;
    await act(async () => {
      clickNode(container.querySelector('[data-testid="intake-created-copy-btn"]')!);
      await flushAsync();
    });
    expect(rpcControls.toastCalls).toEqual([
      {
        message: 'Could not copy automatically. Select the field and copy it manually.',
        tone: 'error',
      },
    ]);
  });

  it('reads customValues and customErrors via Object.hasOwn in PublicIntakeFormCard for prototype keys like constructor', async () => {
    const body = domHarness.installScopedDom();
    installTestLocation();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;

    const submittedPayloads: Array<Record<string, unknown>> = [];
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: async (_url: unknown, init?: RequestInit) => {
        submittedPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(
          JSON.stringify({ submitted: true, submittedAt: '2026-12-16T00:00:00.000Z' }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      },
    });

    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        wrap(
          <PublicIntakeFormCard
            token={'c'.repeat(43)}
            title="Prototype Key Form"
            description={null}
            allowedFields={{
              description: false,
              priority: false,
              submitterName: false,
              submitterContact: false,
            }}
            customQuestions={[
              { key: 'constructor', label: 'Constructor (required)', type: 'text', required: true },
              { key: 'toString', label: 'ToString (optional)', type: 'text', required: false },
            ]}
          />,
        ),
      );
      await flushAsync();
    });

    const constructorInput = container.querySelector('[data-testid="public-intake-custom-input-constructor"]')!;
    const toStringInput = container.querySelector('[data-testid="public-intake-custom-input-toString"]')!;
    expect(constructorInput.value).toBe('');
    expect(toStringInput.value).toBe('');
    expect(container.querySelector('[data-testid="public-intake-custom-error-constructor"]')).toBeNull();
    expect(container.querySelector('[data-testid="public-intake-custom-error-toString"]')).toBeNull();

    // Submit with request title filled, required `constructor` empty, optional `toString` empty:
    // must NOT throw TypeError on Object.prototype.toString.trim(), and must only error on `constructor`.
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="public-intake-title-input"]')!, 'Bug report');
    });
    await act(async () => {
      submitForm(container.querySelector('[data-testid="public-intake-form"]')!);
      await flushAsync();
    });

    expect(submittedPayloads).toHaveLength(0);
    expect(container.querySelector('[data-testid="public-intake-custom-error-toString"]')).toBeNull();
    expect(container.querySelector('[data-testid="public-intake-custom-error-constructor"]')).not.toBeNull();

    // Fill required `constructor` (lowercase prototype key allowed by schema), leave optional `toString` empty, and submit cleanly.
    await act(async () => {
      setInputValue(constructorInput, 'Custom value');
    });
    expect(container.querySelector('[data-testid="public-intake-custom-error-constructor"]')).toBeNull();

    await act(async () => {
      submitForm(container.querySelector('[data-testid="public-intake-form"]')!);
      await flushAsync();
    });

    expect(submittedPayloads).toHaveLength(1);
    expect(submittedPayloads[0]).toMatchObject({
      title: 'Bug report',
      customAnswers: [{ key: 'constructor', value: 'Custom value' }],
    });
  });
});
