// SPDX-License-Identifier: AGPL-3.0-only
// Component tests for native Web Share actions on public Project share URLs (#14269):
// verifies ProjectNativeShareButton guards and outcomes, plus mounted ProjectRoadmapPanel
// and ProjectIntakeFormsDialog share surface behavior.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectIntakeFormItem,
  ProjectIntakeFormListResult,
  RoadmapBoardDetailResult,
  RoadmapBoardListResult,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ORIGIN = 'https://app.example.com';
const BOARD_ID = '10000000-0000-4000-8000-000000000001';
const PROJECT_ID = '20000000-0000-4000-8000-000000000001';
const FORM_ID = '30000000-0000-4000-8000-000000000001';
const USER_ID = '40000000-0000-4000-8000-000000000001';
const SAMPLE_PORTAL_URL = `${ORIGIN}/-/portal/public-portal-sample-link`;
const SAMPLE_INTAKE_PATH = '/-/intake/public-intake-sample-link';

const toastMock = vi.hoisted(() => vi.fn());
const apiControls = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  currentOrg: 'demo-org' as string | null,
  createdForms: [] as ProjectIntakeFormItem[],
}));

vi.mock('../src/lib/toast.ts', () => ({ toast: toastMock }));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: ['projects', 'notes'] }),
  accessToken: () => null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
      mutations: { retry: false },
    },
  });
  apiControls.queryClient = queryClient;

  const dispatchQuery = async (fullPath: string, input: Record<string, unknown>) => {
    if (fullPath === 'projects.intakeForms.list') {
      const result: ProjectIntakeFormListResult = {
        projectId: String(input.projectId ?? PROJECT_ID),
        canWrite: true,
        canManage: true,
        forms: [...apiControls.createdForms],
      };
      return result;
    }
    if (fullPath === 'projects.roadmap.signalRollup') {
      return { boardId: String(input.boardId ?? BOARD_ID), items: [] };
    }
    return Promise.reject(new Error(`not fetched in test: ${fullPath}`));
  };

  const dispatchMutation = async (fullPath: string, input: Record<string, unknown>) => {
    if (fullPath === 'projects.intakeForms.create') {
      const form: ProjectIntakeFormItem = {
        id: FORM_ID,
        projectId: String(input.projectId ?? PROJECT_ID),
        title: String(input.title ?? 'Intake form'),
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
        createdBy: USER_ID,
        createdByName: 'Owner',
        canManage: true,
        createdAt: '2027-01-01T00:00:00.000Z',
        updatedAt: '2027-01-01T00:00:00.000Z',
      };
      apiControls.createdForms = [form];
      return { form, intakePath: SAMPLE_INTAKE_PATH };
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
    orpc: node([]),
    client: node(['client']),
    clientForOrg: () => node([]),
    queryClient,
    getCurrentOrg: () => apiControls.currentOrg,
    setCurrentOrg: (slug: string | null) => {
      apiControls.currentOrg = slug;
    },
    errorMessage: (e: unknown) => String(e),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  type Props = Record<string, unknown> & { children?: ReactNode };
  const pass =
    (tag: string) =>
    ({ children, ...rest }: Props) =>
      h(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? h('div', null, children) : null,
    DialogClose: pass('button'),
    DialogContent: ({
      children,
      closeLabel: _closeLabel,
      finalFocus: _finalFocus,
      ...rest
    }: Props) => h('div', { role: 'dialog', ...rest }, children),
    DialogHeader: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
    DialogFooter: pass('div'),
  };
});

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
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
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': Boolean(checked),
        disabled: Boolean(disabled),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { ProjectNativeShareButton } = await import(
  '../src/components/projects/project-native-share-button.tsx'
);
const { ProjectRoadmapPanel } = await import('../src/components/project-roadmap-panel.tsx');
const { ProjectIntakeFormsDialog } = await import('../src/components/project-intake-forms-dialog.tsx');

interface SavedProp {
  had: boolean;
  descriptor: PropertyDescriptor | undefined;
}

function abortError(): Error {
  const err = new Error('Share cancelled');
  err.name = 'AbortError';
  return err;
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;

function setInputValue(node: FakeDomNode, value: string): void {
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  if (fakeValueSetter) {
    fakeValueSetter.call(node, value);
  } else {
    (node as unknown as { value: string }).value = value;
  }
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function submitForm(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

async function flushReact(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 12; i += 1) {
      await Promise.resolve();
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
  });
}

function wrap(locale: 'vi' | 'en', node: ReactNode): ReactNode {
  return (
    <QueryClientProvider client={apiControls.queryClient}>
      <I18nProvider>
        <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
          {node}
        </IntlProvider>
      </I18nProvider>
    </QueryClientProvider>
  );
}

function seedRoadmapQueries(): void {
  const boardsData: RoadmapBoardListResult = {
    boards: [
      {
        id: BOARD_ID,
        slug: 'roadmap',
        title: 'Product Roadmap',
        description: 'Public updates',
        enabled: true,
        projectId: PROJECT_ID,
        projectName: 'Core App',
        allowSubmissions: true,
        allowVoting: true,
        requireModeration: true,
        embedAllowedOrigins: [],
        pendingCount: 0,
        publishedCount: 0,
        createdAt: '2027-01-01T00:00:00.000Z',
        updatedAt: '2027-01-01T00:00:00.000Z',
      },
    ],
    orgSlug: 'demo-org',
    projects: [{ id: PROJECT_ID, name: 'Core App', status: 'active' }],
    seats: [],
    canWrite: true,
    canManageBoard: true,
  };
  const detailData: RoadmapBoardDetailResult = {
    board: boardsData.boards[0]!,
    items: [],
    announcements: [],
    activeSubscriberCount: 0,
    canWrite: true,
    canManageBoard: true,
  };
  apiControls.queryClient.setQueryData(['projects', 'roadmap', 'boards', {}], boardsData);
  apiControls.queryClient.setQueryData(
    ['projects', 'roadmap', 'boardDetail', { boardId: BOARD_ID }],
    detailData,
  );
  apiControls.queryClient.setQueryData(
    ['projects', 'roadmap', 'signalRollup', { boardId: BOARD_ID }],
    { boardId: BOARD_ID, items: [] },
  );
}

describe('Native Web Share on public Project share links (#14269)', () => {
  const domHarness = createScopedDomHarness();
  const savedProps = new Map<string, SavedProp>();

  const setGlobalProp = (key: string, value: unknown) => {
    if (!savedProps.has(key)) {
      savedProps.set(key, {
        had: Object.prototype.hasOwnProperty.call(globalThis, key),
        descriptor: Object.getOwnPropertyDescriptor(globalThis, key),
      });
    }
    Object.defineProperty(globalThis, key, {
      value,
      configurable: true,
      writable: true,
    });
  };

  const configureBrowserEnv = (opts: {
    isSecureContext: boolean;
    share?: ((data: ShareData) => Promise<void>) | undefined;
    canShare?: ((data?: ShareData) => boolean) | undefined;
    writeText?: ((text: string) => Promise<void>) | undefined;
  }) => {
    setGlobalProp('isSecureContext', opts.isSecureContext);
    setGlobalProp('location', { origin: ORIGIN, href: `${ORIGIN}/` });
    const nav: Record<string, unknown> = {};
    if (opts.share !== undefined) nav.share = opts.share;
    if (opts.canShare !== undefined) nav.canShare = opts.canShare;
    if (opts.writeText !== undefined) nav.clipboard = { writeText: opts.writeText };
    setGlobalProp('navigator', nav);
  };

  const mount = async (node: ReactNode): Promise<FakeDomNode> => {
    const body = domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(node);
    });
    return container;
  };

  beforeEach(() => {
    toastMock.mockReset();
    apiControls.currentOrg = 'demo-org';
    apiControls.createdForms = [];
    apiControls.queryClient.clear();
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    apiControls.queryClient.clear();
    for (const [key, saved] of savedProps) {
      if (saved.had && saved.descriptor) {
        Object.defineProperty(globalThis, key, saved.descriptor);
      } else {
        delete (globalThis as Record<string, unknown>)[key];
      }
    }
    savedProps.clear();
  });

  describe('ProjectNativeShareButton', () => {
    it('hides button when insecure, unsupported, denied, or URL is invalid', async () => {
      const baseProps = {
        title: 'Acme Portal',
        label: 'Share',
        ariaLabel: 'Share client portal link for Acme Portal',
        sharedToast: 'Shared.',
        copiedToast: 'Copied.',
        failedToast: 'Failed.',
        testId: 'portal-share-url-btn',
      };

      configureBrowserEnv({ isSecureContext: false, share: vi.fn(async () => undefined) });
      const insecure = await mount(
        wrap('en', <ProjectNativeShareButton {...baseProps} url={SAMPLE_PORTAL_URL} />),
      );
      expect(insecure.querySelector('[data-testid="portal-share-url-btn"]')).toBeNull();

      await domHarness.teardownScopedDom();
      configureBrowserEnv({
        isSecureContext: true,
        share: vi.fn(async () => undefined),
        canShare: () => false,
      });
      const denied = await mount(
        wrap('en', <ProjectNativeShareButton {...baseProps} url={SAMPLE_PORTAL_URL} />),
      );
      expect(denied.querySelector('[data-testid="portal-share-url-btn"]')).toBeNull();

      await domHarness.teardownScopedDom();
      configureBrowserEnv({
        isSecureContext: true,
        share: vi.fn(async () => undefined),
        canShare: () => true,
      });
      for (const badUrl of [
        'http://example.com/-/portal/abc',
        'javascript:alert(1)',
        'https://user:pass@app.example.com/-/portal/abc',
      ]) {
        const invalid = await mount(
          wrap('en', <ProjectNativeShareButton {...baseProps} url={badUrl} />),
        );
        expect(invalid.querySelector('[data-testid="portal-share-url-btn"]')).toBeNull();
        await domHarness.teardownScopedDom();
      }
    });

    it('renders >= 44px accessible button for valid HTTPS URL and handles shared/copied/cancelled/failed', async () => {
      const onShared = vi.fn();
      const onCopied = vi.fn();
      const onFailed = vi.fn();
      const share = vi.fn(async () => undefined);
      configureBrowserEnv({ isSecureContext: true, share, canShare: () => true });

      const container = await mount(
        wrap(
          'vi',
          <ProjectNativeShareButton
            url={SAMPLE_PORTAL_URL}
            title="Cổng Acme Q4"
            label="Chia sẻ"
            ariaLabel="Chia sẻ liên kết cổng khách hàng cho Cổng Acme Q4"
            sharedToast="Đã chia sẻ đường dẫn cổng khách hàng."
            copiedToast="Đã sao chép đường dẫn cổng khách hàng."
            failedToast="Không chia sẻ được đường dẫn cổng khách hàng."
            testId="portal-share-url-btn"
            onShared={onShared}
            onCopied={onCopied}
            onFailed={onFailed}
          />,
        ),
      );

      const btn = container.querySelector('[data-testid="portal-share-url-btn"]');
      expect(btn).not.toBeNull();
      expect(btn?.className).toContain('min-h-11');
      expect(btn?.className).toContain('focus-visible:');
      expect(btn?.getAttribute('aria-label')).toBe(
        'Chia sẻ liên kết cổng khách hàng cho Cổng Acme Q4',
      );
      expect(btn?.textContent).toBe('Chia sẻ');

      await act(async () => {
        clickNode(btn!);
      });
      await flushReact();

      expect(share).toHaveBeenCalledTimes(1);
      expect((share.mock.calls as unknown[][])[0]?.[0]).toEqual({
        title: 'Cổng Acme Q4',
        url: SAMPLE_PORTAL_URL,
      });
      expect(onShared).toHaveBeenCalledTimes(1);
      expect(toastMock).toHaveBeenCalledWith('Đã chia sẻ đường dẫn cổng khách hàng.', 'success');

      await domHarness.teardownScopedDom();
      toastMock.mockReset();
      onShared.mockReset();

      const shareFail = vi.fn(async () => {
        throw new Error('NotAllowedError');
      });
      const writeText = vi.fn(async () => undefined);
      configureBrowserEnv({ isSecureContext: true, share: shareFail, canShare: () => true, writeText });

      const copiedContainer = await mount(
        wrap(
          'en',
          <ProjectNativeShareButton
            url="http://localhost:5173/-/portal/local-test"
            title="   "
            label="Share"
            ariaLabel="Share client portal link"
            sharedToast="Shared."
            copiedToast="Copied."
            failedToast="Failed."
            testId="portal-share-url-btn"
            onCopied={onCopied}
          />,
        ),
      );
      const copiedBtn = copiedContainer.querySelector('[data-testid="portal-share-url-btn"]');
      await act(async () => {
        clickNode(copiedBtn!);
      });
      await flushReact();

      expect((shareFail.mock.calls as unknown[][])[0]?.[0]).toEqual({
        url: 'http://localhost:5173/-/portal/local-test',
      });
      expect(writeText).toHaveBeenCalledWith('http://localhost:5173/-/portal/local-test');
      expect(onCopied).toHaveBeenCalledTimes(1);
      expect(toastMock).toHaveBeenCalledWith('Copied.', 'success');

      await domHarness.teardownScopedDom();
      toastMock.mockReset();
      onCopied.mockReset();

      const shareCancel = vi.fn(async () => {
        throw abortError();
      });
      const writeTextCancel = vi.fn(async () => undefined);
      configureBrowserEnv({
        isSecureContext: true,
        share: shareCancel,
        canShare: () => true,
        writeText: writeTextCancel,
      });

      const cancelContainer = await mount(
        wrap(
          'vi',
          <ProjectNativeShareButton
            url={SAMPLE_PORTAL_URL}
            title="Acme"
            label="Chia sẻ"
            ariaLabel="Chia sẻ"
            sharedToast="Shared."
            copiedToast="Copied."
            failedToast="Failed."
            testId="portal-share-url-btn"
            onShared={onShared}
            onCopied={onCopied}
            onFailed={onFailed}
          />,
        ),
      );
      await act(async () => {
        clickNode(cancelContainer.querySelector('[data-testid="portal-share-url-btn"]')!);
      });
      await flushReact();

      expect(writeTextCancel).not.toHaveBeenCalled();
      expect(toastMock).not.toHaveBeenCalled();
      expect(onShared).not.toHaveBeenCalled();
      expect(onCopied).not.toHaveBeenCalled();
      expect(onFailed).not.toHaveBeenCalled();

      await domHarness.teardownScopedDom();
      toastMock.mockReset();

      const shareErr = vi.fn(async () => {
        throw new Error('ShareError');
      });
      const writeErr = vi.fn(async () => {
        throw new Error('ClipboardDenied');
      });
      configureBrowserEnv({ isSecureContext: true, share: shareErr, canShare: () => true, writeText: writeErr });

      const failContainer = await mount(
        wrap(
          'vi',
          <ProjectNativeShareButton
            url={SAMPLE_PORTAL_URL}
            title="Acme"
            label="Chia sẻ"
            ariaLabel="Chia sẻ"
            sharedToast="Shared."
            copiedToast="Copied."
            failedToast="Không chia sẻ được."
            testId="portal-share-url-btn"
            onFailed={onFailed}
          />,
        ),
      );
      await act(async () => {
        clickNode(failContainer.querySelector('[data-testid="portal-share-url-btn"]')!);
      });
      await flushReact();

      expect(onFailed).toHaveBeenCalledTimes(1);
      expect(toastMock).toHaveBeenCalledWith('Không chia sẻ được.', 'error');
    });

    it('guards against double-click, URL change, unmount, and caller staleness while share is pending', async () => {
      let resolveFirst: (() => void) | undefined;
      const share = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveFirst = resolve;
          }),
      );
      configureBrowserEnv({ isSecureContext: true, share, canShare: () => true });

      const onShared = vi.fn();
      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      const renderButton = (url: string, stale = false) =>
        wrap(
          'en',
          <ProjectNativeShareButton
            url={url}
            title="Acme"
            label="Share"
            ariaLabel="Share"
            sharedToast="Shared."
            copiedToast="Copied."
            failedToast="Failed."
            testId="portal-share-url-btn"
            onShared={onShared}
            createStaleCheck={() => () => stale}
          />,
        );

      await act(async () => {
        root.render(renderButton(SAMPLE_PORTAL_URL));
      });
      const btn = container.querySelector('[data-testid="portal-share-url-btn"]')!;
      await act(async () => {
        clickNode(btn);
        clickNode(btn);
      });
      expect(share).toHaveBeenCalledTimes(1);
      expect(btn.getAttribute('aria-busy')).toBe('true');

      // URL changes before previous share resolves: stale outcome must be ignored.
      await act(async () => {
        root.render(renderButton(`${ORIGIN}/-/portal/rotated-link`));
      });
      expect(btn.getAttribute('aria-busy')).toBe('false');
      await act(async () => {
        resolveFirst?.();
      });
      await flushReact();
      expect(onShared).not.toHaveBeenCalled();
      expect(toastMock).not.toHaveBeenCalled();

      // Caller staleness check returns true (e.g., org switch / dialog closed).
      let resolveStale: (() => void) | undefined;
      share.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveStale = resolve;
          }),
      );
      await act(async () => {
        root.render(renderButton(`${ORIGIN}/-/portal/rotated-link`, true));
      });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="portal-share-url-btn"]')!);
      });
      await act(async () => {
        resolveStale?.();
      });
      await flushReact();
      expect(onShared).not.toHaveBeenCalled();
      expect(toastMock).not.toHaveBeenCalled();

      // Unmount while share is pending: no callback or toast after unmount.
      let resolveUnmount: (() => void) | undefined;
      share.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveUnmount = resolve;
          }),
      );
      await act(async () => {
        root.render(renderButton(`${ORIGIN}/-/portal/final-link`, false));
      });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="portal-share-url-btn"]')!);
      });
      await domHarness.teardownScopedDom();
      await act(async () => {
        resolveUnmount?.();
      });
      await flushReact();
      expect(onShared).not.toHaveBeenCalled();
      expect(toastMock).not.toHaveBeenCalled();
    });
  });

  describe('ProjectRoadmapPanel', () => {
    it('shows Share next to Copy link when supported and omits internal IDs', async () => {
      seedRoadmapQueries();
      const share = vi.fn(async () => undefined);
      configureBrowserEnv({ isSecureContext: true, share, canShare: () => true });

      const container = await mount(wrap('en', <ProjectRoadmapPanel orgSlug="demo-org" />));
      await flushReact();

      expect(container.querySelector('[data-testid="roadmap-admin-copy-link-btn"]')).not.toBeNull();
      const shareBtn = container.querySelector('[data-testid="roadmap-admin-share-link-btn"]');
      expect(shareBtn).not.toBeNull();
      expect(shareBtn?.className).toContain('min-h-11');
      expect(shareBtn?.getAttribute('aria-label')).toBe(
        'Share public roadmap link for Product Roadmap',
      );

      await act(async () => {
        clickNode(shareBtn!);
      });
      await flushReact();

      expect(share).toHaveBeenCalledTimes(1);
      const payload = (share.mock.calls as unknown[][])[0]?.[0] as Record<string, string>;
      expect(payload).toEqual({
        title: 'Product Roadmap',
        url: `${ORIGIN}/-/roadmap/demo-org/roadmap`,
      });
      expect(Object.keys(payload).sort()).toEqual(['title', 'url']);
      expect(JSON.stringify(payload)).not.toContain(BOARD_ID);
      expect(JSON.stringify(payload)).not.toContain(PROJECT_ID);
      expect(toastMock).toHaveBeenCalledWith('Shared public roadmap link.', 'success');

      await domHarness.teardownScopedDom();
      seedRoadmapQueries();
      configureBrowserEnv({ isSecureContext: false, share: vi.fn(async () => undefined) });
      const unsupported = await mount(wrap('vi', <ProjectRoadmapPanel orgSlug="demo-org" />));
      await flushReact();
      expect(unsupported.querySelector('[data-testid="roadmap-admin-copy-link-btn"]')).not.toBeNull();
      expect(unsupported.querySelector('[data-testid="roadmap-admin-share-link-btn"]')).toBeNull();
    });
  });

  describe('ProjectIntakeFormsDialog', () => {
    it('shows Share on created banner and row when supported without leaking internal IDs', async () => {
      const share = vi.fn(async () => undefined);
      configureBrowserEnv({ isSecureContext: true, share, canShare: () => true });

      const container = await mount(
        wrap(
          'vi',
          <ProjectIntakeFormsDialog
            open={true}
            onOpenChange={() => undefined}
            projectId={PROJECT_ID}
            canWrite={true}
            orgSlug="demo-org"
          />,
        ),
      );
      await flushReact();

      const titleInput = container.querySelector('[data-testid="intake-form-title-input"]')!;
      const form = container.querySelector('[data-testid="intake-create-form"]')!;
      await act(async () => {
        setInputValue(titleInput, 'Website Requests');
      });
      await act(async () => {
        submitForm(form);
      });
      await flushReact();

      const bannerShareBtn = container.querySelector('[data-testid="intake-created-share-btn"]');
      expect(bannerShareBtn).not.toBeNull();
      expect(bannerShareBtn?.className).toContain('min-h-11');
      expect(bannerShareBtn?.getAttribute('aria-label')).toBe(
        'Chia sẻ liên kết biểu mẫu cho Website Requests',
      );

      const rowShareBtn = container.querySelector(`[data-testid="intake-form-share-link-${FORM_ID}"]`);
      expect(rowShareBtn).not.toBeNull();
      expect(rowShareBtn?.className).toContain('min-h-11');

      await act(async () => {
        clickNode(bannerShareBtn!);
      });
      await flushReact();

      expect(share).toHaveBeenCalledTimes(1);
      const payload = (share.mock.calls as unknown[][])[0]?.[0] as Record<string, string>;
      expect(payload).toEqual({
        title: 'Website Requests',
        url: `${ORIGIN}${SAMPLE_INTAKE_PATH}`,
      });
      expect(Object.keys(payload).sort()).toEqual(['title', 'url']);
      expect(JSON.stringify(payload)).not.toContain(PROJECT_ID);
      expect(JSON.stringify(payload)).not.toContain(FORM_ID);
      expect(toastMock).toHaveBeenCalledWith('Đã chia sẻ đường dẫn biểu mẫu tiếp nhận.', 'success');

      await act(async () => {
        clickNode(rowShareBtn!);
      });
      await flushReact();
      expect(share).toHaveBeenCalledTimes(2);
      const rowPayload = (share.mock.calls as unknown[][])[1]?.[0] as Record<string, string>;
      expect(rowPayload).toEqual({
        title: 'Website Requests',
        url: `${ORIGIN}${SAMPLE_INTAKE_PATH}`,
      });
      expect(Object.keys(rowPayload).sort()).toEqual(['title', 'url']);
      expect(JSON.stringify(rowPayload)).not.toContain(PROJECT_ID);
      expect(JSON.stringify(rowPayload)).not.toContain(FORM_ID);
    });
  });
});
