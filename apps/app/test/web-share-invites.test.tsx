// SPDX-License-Identifier: AGPL-3.0-only
// Component and i18n tests for native Web Share actions on org invite, HR preboarding,
// HR interview booking, HR public careers, and eSign bulk minted signing links (#14320).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  HrCandidateView,
  HrInterviewerOption,
  HrInterviewSlot,
  SignBulkGetResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { setCurrentOrg } from '../src/lib/http-fetch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ORIGIN = 'https://app.example.com';
const BATCH_ID = '01950000-0000-7000-8000-000000001432';
const RECIPIENT_ID = '01950000-0000-7000-8000-000000001433';
const ENVELOPE_ID = '01950000-0000-7000-8000-000000001434';
const CANDIDATE_ID = '01950000-0000-7000-8000-000000001435';
const INTERVIEWER_ID = '01950000-0000-7000-8000-000000001436';
const ENTITY_ID = '01950000-0000-7000-8000-000000001437';
const SAMPLE_TOKEN = 'SampleToken_0123456789012345678901234567890';
const SENSITIVE_NAME = 'Nguyen Thi Confidential';
const SENSITIVE_EMAIL = 'secret.candidate@example.com';
const SENSITIVE_PHONE = '0901234567';
const SENSITIVE_BATCH_TITLE = 'Executive Salary Addendum Q1';

const toastMock = vi.hoisted(() => vi.fn());
const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  routerParams: { slug: 'demo-org', batchId: '01950000-0000-7000-8000-000000001432' },
  preboardingCreateResult: {
    inviteId: '01950000-0000-7000-8000-000000001438',
    path: '/-/preboard#preboard-secret-token',
    expiresAt: '2027-02-01T00:00:00.000Z',
  },
  bookingCreateResult: {
    linkId: '01950000-0000-7000-8000-000000001439',
    path: '/-/interview#interview-secret-token',
    expiresAt: '2027-02-01T00:00:00.000Z',
  },
  mintLinkResult: {
    envelopeId: '01950000-0000-7000-8000-000000001434',
    token: 'SampleToken_0123456789012345678901234567890',
    expiresAt: '2027-02-01T00:00:00.000Z',
  },
  bulkDetail: null as SignBulkGetResult | null,
}));

const SAMPLE_SLOTS: readonly HrInterviewSlot[] = [
  { startIso: '2027-01-10T02:00:00.000Z', endIso: '2027-01-10T02:45:00.000Z' },
  { startIso: '2027-01-10T03:00:00.000Z', endIso: '2027-01-10T03:45:00.000Z' },
  { startIso: '2027-01-10T04:00:00.000Z', endIso: '2027-01-10T04:45:00.000Z' },
];

vi.mock('../src/lib/toast.ts', () => ({ toast: toastMock }));

vi.mock('../src/lib/auth.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/auth.ts')>()),
  getConfig: () => ({ modules: ['hr', 'sign', 'finance'], mailEnabled: false, aiEnabled: false }),
  accessToken: () => null,
}));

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
    DialogTrigger: pass('button'),
  };
});

vi.mock('@ludy/ui/components/info-popover', async () => {
  const { createElement: h } = await import('react');
  return {
    InfoPopover: ({ label, children }: { label?: string; children?: ReactNode }) =>
      h('span', { 'aria-label': label }, children),
  };
});

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createElement: h } = await import('react');
  type Props = Record<string, unknown> & { children?: ReactNode };
  const pass =
    (tag: string) =>
    ({ children, value: _value, onValueChange: _onValueChange, ...rest }: Props) =>
      h(tag, rest, children);
  return {
    Tabs: pass('div'),
    TabsList: pass('div'),
    TabsTrigger: ({ children, value: _value, ...rest }: Props) =>
      h('button', { type: 'button', ...rest }, children),
    TabsContent: pass('div'),
  };
});

vi.mock('@tanstack/react-router', async () => {
  const { createElement: h } = await import('react');
  return {
    Link: ({ children, to, ...rest }: { children?: ReactNode; to?: string } & Record<string, unknown>) =>
      h('a', { href: to ?? '#', ...rest }, children),
    useParams: () => state.routerParams,
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const { getCurrentOrg } = await import('../src/lib/http-fetch.ts');
  const queryClient = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
      mutations: { retry: false },
    },
  });
  state.queryClient = queryClient;

  const dispatchQuery = async (fullPath: string) => {
    if (fullPath === 'hr.preboarding.list') return [];
    if (fullPath === 'hr.recruiting.interviewBookings.list') return [];
    if (fullPath === 'hr.recruiting.interviewSlots') {
      return { slots: SAMPLE_SLOTS, timeZone: 'Asia/Ho_Chi_Minh' };
    }
    if (fullPath === 'chart.get') return { agents: [] };
    if (fullPath === 'chart.templates') return [];
    if (fullPath === 'ai.meter') return { enabled: false };
    return Promise.reject(new Error(`unexpected query in test: ${fullPath}`));
  };

  const clientNode = {
    hr: {
      preboarding: {
        create: vi.fn(async () => state.preboardingCreateResult),
        revoke: vi.fn(async () => ({ ok: true })),
        approve: vi.fn(async () => ({ ok: true })),
        reject: vi.fn(async () => ({ ok: true })),
        aiReadiness: vi.fn(async () => ({ status: 'off' })),
      },
      recruiting: {
        interviewBookings: {
          create: vi.fn(async () => state.bookingCreateResult),
          cancel: vi.fn(async () => ({ ok: true })),
        },
      },
    },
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
            queryFn: () => dispatchQuery(fullPath),
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: async () => ({}),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });

  return {
    orpc: node([]),
    client: clientNode,
    queryClient,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    takeOrgLeftNotice: () => null,
    getCurrentOrg,
    apiFetch: vi.fn(async () => new Response()),
    clientForOrg: () => node([]),
    fetchFile: vi.fn(async () => new Blob()),
    orglessClient: node([]),
    uploadFiles: vi.fn(async () => ({})),
    sendLiveChunk: vi.fn(async () => ({})),
    uploadMeetingMedia: vi.fn(async () => ({})),
  };
});

vi.mock('../src/lib/sign-api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/sign-api.ts')>();
  return {
    ...actual,
    useSignBulkBatch: () => ({
      data: state.bulkDetail,
      isLoading: false,
      isError: false,
      isFetching: false,
      error: null,
      refetch: vi.fn(async () => undefined),
    }),
    useMintSignBulkLinkMutation: () => ({
      isPending: false,
      mutateAsync: vi.fn(async () => state.mintLinkResult),
    }),
  };
});

vi.mock('../src/components/sign/sign-bulk-progress-strip.tsx', () => ({
  SignBulkProgressStrip: () => null,
}));

vi.mock('../src/components/sign/sign-bulk-roster-panel.tsx', () => ({
  SignBulkRosterPanel: () => null,
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { NativeShareButton } = await import('../src/components/native-share-button.tsx');
const { CreatedInvite } = await import('../src/routes/settings/members-card.tsx');
const { HrPreboardingPanel } = await import('../src/components/hr-preboarding-panel.tsx');
const { InterviewBookingLinksPanel } = await import('../src/components/hr-recruiting-stage9d.tsx');
const { PublicCareersLinkBar } = await import('../src/components/hr-recruiting-stage7f.tsx');
const { SignBulkBatchDetailPage } = await import('../src/routes/sign-bulk.tsx');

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
  setActiveLocale(locale);
  return (
    <QueryClientProvider client={state.queryClient}>
      <I18nProvider>
        <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
          {node}
        </IntlProvider>
      </I18nProvider>
    </QueryClientProvider>
  );
}

const sampleCandidate: HrCandidateView = {
  id: CANDIDATE_ID,
  legalEntityId: ENTITY_ID,
  openingId: null,
  openingTitle: 'Confidential Role',
  departmentId: null,
  departmentName: 'People',
  displayName: SENSITIVE_NAME,
  email: SENSITIVE_EMAIL,
  phone: SENSITIVE_PHONE,
  source: 'direct',
  sourceChannel: null,
  stage: 'interview',
  expectedWage: '50000000',
  agreedWage: '48000000',
  interviewerUserId: INTERVIEWER_ID,
  interviewerName: 'Hiring Manager',
  interviewEventId: null,
  interviewStartsAt: null,
  interviewEndsAt: null,
  plannedStartOn: '2027-02-01',
  notes: 'Private notes',
  appliedViaCareers: false,
  referredByEmployeeId: null,
  referredByEmployeeName: null,
  pdplConsentedAt: null,
  hasCv: false,
  cvFilename: null,
  cvSizeBytes: null,
  yearsExperience: null,
  matchedSkills: [],
  erasedAt: null,
  hiredEmployeeId: null,
  hiredAt: null,
  returningCount: 0,
  createdAt: '2027-01-01T00:00:00.000Z',
  updatedAt: '2027-01-01T00:00:00.000Z',
};

const sampleInterviewers: readonly HrInterviewerOption[] = [
  { userId: INTERVIEWER_ID, displayName: 'Hiring Manager', role: 'owner' },
];

const sampleBulkDetail = {
  batch: {
    id: BATCH_ID,
    templateId: '01950000-0000-7000-8000-000000001440',
    title: SENSITIVE_BATCH_TITLE,
    deliveryMode: 'link',
    status: 'completed',
    recipientCount: 1,
    sentCount: 1,
    failedCount: 0,
    cancelledCount: 0,
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
  },
  templateTitle: 'Executive Salary Template',
  canManage: true,
  statusBreakdown: {
    queued: 0,
    sent: 1,
    viewed: 0,
    signed: 0,
    declined: 0,
    failed: 0,
    cancelled: 0,
  },
  recipients: [
    {
      id: RECIPIENT_ID,
      rowIndex: 1,
      envelopeId: ENVELOPE_ID,
      recipientName: SENSITIVE_NAME,
      recipientEmail: SENSITIVE_EMAIL,
      recipientPhone: SENSITIVE_PHONE,
      status: 'sent',
      opsStatus: 'sent',
      attempts: 1,
      errorCode: null,
      sentAt: '2027-01-01T00:05:00.000Z',
      viewedAt: null,
      signedAt: null,
      processedAt: '2027-01-01T00:05:00.000Z',
    },
  ],
} as unknown as SignBulkGetResult;

describe('Native Web Share on invite, HR, and bulk sign links (#14320)', () => {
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
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    await act(async () => {
      root.render(node);
    });
    return container;
  };

  const assertNeutralPayload = (payload: ShareData, expectedUrl: string, expectedTitle: string) => {
    expect(payload).toEqual({ title: expectedTitle, url: expectedUrl });
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain(SENSITIVE_NAME);
    expect(serialized).not.toContain(SENSITIVE_EMAIL);
    expect(serialized).not.toContain(SENSITIVE_PHONE);
    expect(serialized).not.toContain(SENSITIVE_BATCH_TITLE);
    expect(serialized).not.toContain('48000000');
    expect(serialized).not.toContain('50000000');
    expect(serialized).not.toContain('Confidential Role');
    expect(serialized).not.toContain(ENVELOPE_ID);
  };

  beforeEach(() => {
    toastMock.mockReset();
    state.queryClient.clear();
    state.bulkDetail = sampleBulkDetail;
    state.routerParams = { slug: 'demo-org', batchId: BATCH_ID };
    setCurrentOrg('demo-org');
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    for (const [key, saved] of savedProps) {
      if (saved.had && saved.descriptor) {
        Object.defineProperty(globalThis, key, saved.descriptor);
      } else {
        delete (globalThis as Record<string, unknown>)[key];
      }
    }
    savedProps.clear();
  });

  describe('NativeShareButton shared primitive', () => {
    it('handles shared, copied fallback, silent aborted, failed, and double-click/stale guards', async () => {
      const share = vi.fn(async () => undefined);
      configureBrowserEnv({ isSecureContext: true, share, canShare: () => true });

      const container = await mount(
        wrap(
          'en',
          <NativeShareButton
            url={`${ORIGIN}/invite#tok`}
            title="Ludy invitation"
            label="Share"
            ariaLabel="Share invitation link"
            sharedToast="Shared."
            copiedToast="Copied."
            failedToast="Failed."
            testId="shared-btn"
          />,
        ),
      );
      const btn = container.querySelector('[data-testid="shared-btn"]')!;
      expect(btn.className).toContain('min-h-11');
      expect(btn.className).toContain('focus-visible:');
      await act(async () => {
        clickNode(btn);
      });
      await flushReact();
      expect(toastMock).toHaveBeenCalledWith('Shared.', 'success');

      // Copied fallback
      await domHarness.teardownScopedDom();
      toastMock.mockReset();
      const writeText = vi.fn(async () => undefined);
      configureBrowserEnv({
        isSecureContext: true,
        share: vi.fn(async () => {
          throw new Error('NotAllowedError');
        }),
        canShare: () => true,
        writeText,
      });
      const copiedContainer = await mount(
        wrap(
          'en',
          <NativeShareButton
            url={`${ORIGIN}/invite#tok`}
            title="Ludy invitation"
            label="Share"
            ariaLabel="Share invitation link"
            sharedToast="Shared."
            copiedToast="Copied."
            failedToast="Failed."
            testId="shared-btn"
          />,
        ),
      );
      await act(async () => {
        clickNode(copiedContainer.querySelector('[data-testid="shared-btn"]')!);
      });
      await flushReact();
      expect(writeText).toHaveBeenCalledWith(`${ORIGIN}/invite#tok`);
      expect(toastMock).toHaveBeenCalledWith('Copied.', 'success');

      // Aborted (cancelled) must be silent and never touch clipboard
      await domHarness.teardownScopedDom();
      toastMock.mockReset();
      const abortClipboard = vi.fn(async () => undefined);
      configureBrowserEnv({
        isSecureContext: true,
        share: vi.fn(async () => {
          throw abortError();
        }),
        canShare: () => true,
        writeText: abortClipboard,
      });
      const cancelContainer = await mount(
        wrap(
          'en',
          <NativeShareButton
            url={`${ORIGIN}/invite#tok`}
            title="Ludy invitation"
            label="Share"
            ariaLabel="Share invitation link"
            sharedToast="Shared."
            copiedToast="Copied."
            failedToast="Failed."
            testId="shared-btn"
          />,
        ),
      );
      await act(async () => {
        clickNode(cancelContainer.querySelector('[data-testid="shared-btn"]')!);
      });
      await flushReact();
      expect(abortClipboard).not.toHaveBeenCalled();
      expect(toastMock).not.toHaveBeenCalled();

      // Failed (share rejects + clipboard rejects)
      await domHarness.teardownScopedDom();
      toastMock.mockReset();
      configureBrowserEnv({
        isSecureContext: true,
        share: vi.fn(async () => {
          throw new Error('ShareError');
        }),
        canShare: () => true,
        writeText: vi.fn(async () => {
          throw new Error('ClipboardDenied');
        }),
      });
      const failContainer = await mount(
        wrap(
          'en',
          <NativeShareButton
            url={`${ORIGIN}/invite#tok`}
            title="Ludy invitation"
            label="Share"
            ariaLabel="Share invitation link"
            sharedToast="Shared."
            copiedToast="Copied."
            failedToast="Failed."
            testId="shared-btn"
          />,
        ),
      );
      await act(async () => {
        clickNode(failContainer.querySelector('[data-testid="shared-btn"]')!);
      });
      await flushReact();
      expect(toastMock).toHaveBeenCalledWith('Failed.', 'error');

      // Double-click and stale guard
      await domHarness.teardownScopedDom();
      toastMock.mockReset();
      let resolveShare: (() => void) | undefined;
      let isStale = false;
      const slowShare = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveShare = resolve;
          }),
      );
      configureBrowserEnv({ isSecureContext: true, share: slowShare, canShare: () => true });
      const staleContainer = await mount(
        wrap(
          'en',
          <NativeShareButton
            url={`${ORIGIN}/invite#tok`}
            title="Ludy invitation"
            label="Share"
            ariaLabel="Share invitation link"
            sharedToast="Shared."
            copiedToast="Copied."
            failedToast="Failed."
            testId="shared-btn"
            createStaleCheck={() => () => isStale}
          />,
        ),
      );
      const staleBtn = staleContainer.querySelector('[data-testid="shared-btn"]')!;
      await act(async () => {
        clickNode(staleBtn);
        clickNode(staleBtn);
      });
      expect(slowShare).toHaveBeenCalledTimes(1);
      expect(staleBtn.getAttribute('aria-busy')).toBe('true');

      isStale = true;
      await act(async () => {
        resolveShare?.();
      });
      await flushReact();
      expect(toastMock).not.toHaveBeenCalled();
    });

    it('skips clipboard write, callbacks, and toasts when non-AbortError share rejects after becoming stale (#14339)', async () => {
      let rejectShare: ((err: unknown) => void) | undefined;
      let isStale = false;
      const writeText = vi.fn(async () => undefined);
      const onCopied = vi.fn();
      const onFailed = vi.fn();
      const slowRejectShare = vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectShare = reject;
          }),
      );
      configureBrowserEnv({
        isSecureContext: true,
        share: slowRejectShare,
        canShare: () => true,
        writeText,
      });

      const container = await mount(
        wrap(
          'en',
          <NativeShareButton
            url={`${ORIGIN}/invite#old-signer`}
            title="Ludy invitation"
            label="Share"
            ariaLabel="Share invitation link"
            sharedToast="Shared."
            copiedToast="Copied."
            failedToast="Failed."
            testId="shared-btn"
            onCopied={onCopied}
            onFailed={onFailed}
            createStaleCheck={() => () => isStale}
          />,
        ),
      );
      const btn = container.querySelector('[data-testid="shared-btn"]')!;
      await act(async () => {
        clickNode(btn);
      });
      expect(slowRejectShare).toHaveBeenCalledTimes(1);
      expect(btn.getAttribute('aria-busy')).toBe('true');

      // Switch signer/invite/org mid-flight before navigator.share rejects with non-AbortError.
      isStale = true;
      await act(async () => {
        rejectShare?.(new Error('NotAllowedError'));
      });
      await flushReact();
      expect(writeText).not.toHaveBeenCalled();
      expect(onCopied).not.toHaveBeenCalled();
      expect(onFailed).not.toHaveBeenCalled();
      expect(toastMock).not.toHaveBeenCalled();
      expect(btn.getAttribute('aria-busy')).toBe('false');
    });

    it('skips clipboard write when url changes mid-flight before non-AbortError rejection (#14339)', async () => {
      let rejectShare: ((err: unknown) => void) | undefined;
      const writeText = vi.fn(async () => undefined);
      const onCopied = vi.fn();
      const onFailed = vi.fn();
      const slowRejectShare = vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectShare = reject;
          }),
      );
      configureBrowserEnv({
        isSecureContext: true,
        share: slowRejectShare,
        canShare: () => true,
        writeText,
      });

      const body = domHarness.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);
      const renderForUrl = (url: string) =>
        wrap(
          'en',
          <NativeShareButton
            url={url}
            title="Ludy invitation"
            label="Share"
            ariaLabel="Share invitation link"
            sharedToast="Shared."
            copiedToast="Copied."
            failedToast="Failed."
            testId="shared-btn"
            onCopied={onCopied}
            onFailed={onFailed}
          />,
        );

      await act(async () => {
        root.render(renderForUrl(`${ORIGIN}/invite#first`));
      });
      await act(async () => {
        clickNode(container.querySelector('[data-testid="shared-btn"]')!);
      });
      await act(async () => {
        root.render(renderForUrl(`${ORIGIN}/invite#second`));
      });
      await act(async () => {
        rejectShare?.(new Error('NotAllowedError'));
      });
      await flushReact();
      expect(writeText).not.toHaveBeenCalled();
      expect(onCopied).not.toHaveBeenCalled();
      expect(onFailed).not.toHaveBeenCalled();
      expect(toastMock).not.toHaveBeenCalled();
    });
  });

  describe('Org invite link (CreatedInvite)', () => {
    it('hides Share when unsupported and shares neutral non-PII payload when supported', async () => {
      configureBrowserEnv({ isSecureContext: false, share: vi.fn(async () => undefined) });
      const hidden = await mount(
        wrap(
          'en',
          <CreatedInvite
            invite={{ email: SENSITIVE_EMAIL, expiresAt: '2027-02-01T00:00:00.000Z', acceptPath: '/accept#invite-tok' }}
            onDone={vi.fn()}
          />,
        ),
      );
      expect(hidden.querySelector('[data-testid="org-invite-share-btn"]')).toBeNull();
      expect(hidden.querySelector('[data-slot="copy-field"]')).not.toBeNull();

      await domHarness.teardownScopedDom();
      const share = vi.fn(async () => undefined);
      configureBrowserEnv({ isSecureContext: true, share, canShare: () => true });
      const shown = await mount(
        wrap(
          'vi',
          <CreatedInvite
            invite={{ email: SENSITIVE_EMAIL, expiresAt: '2027-02-01T00:00:00.000Z', acceptPath: '/accept#invite-tok' }}
            onDone={vi.fn()}
          />,
        ),
      );
      const btn = shown.querySelector('[data-testid="org-invite-share-btn"]')!;
      expect(btn.className).toContain('min-h-11');
      expect(btn.getAttribute('aria-label')).toBe(viMessages.settings.inviteShareAria);
      await act(async () => {
        clickNode(btn);
      });
      await flushReact();

      expect(share).toHaveBeenCalledTimes(1);
      assertNeutralPayload(
        (share.mock.calls as unknown[][])[0]?.[0] as ShareData,
        `${ORIGIN}/accept#invite-tok`,
        viMessages.settings.inviteShareTitle,
      );
      expect(toastMock).toHaveBeenCalledWith(viMessages.settings.inviteShared, 'success');
    });
  });

  describe('HR preboarding invite link (HrPreboardingPanel)', () => {
    it('shows neutral Share action next to Copy after invite creation and blocks stale cross-org toast', async () => {
      const share = vi.fn<(data: ShareData) => Promise<void>>(async () => undefined);
      configureBrowserEnv({ isSecureContext: true, share, canShare: () => true });

      const container = await mount(
        wrap(
          'en',
          <HrPreboardingPanel
            candidates={[{ id: CANDIDATE_ID, displayName: SENSITIVE_NAME, email: SENSITIVE_EMAIL, phone: SENSITIVE_PHONE }]}
          />,
        ),
      );
      await flushReact();
      await act(async () => {
        clickNode(container.querySelector('[data-testid="hr-preboarding-new-button"]')!);
      });
      await flushReact();
      await act(async () => {
        submitForm(container.querySelector('[data-testid="hr-preboarding-create-form"]')!);
      });
      await flushReact();

      const alert = container.querySelector('[data-testid="hr-preboarding-created-link"]');
      expect(alert).not.toBeNull();
      const btn = container.querySelector('[data-testid="hr-preboarding-share-link"]')!;
      expect(btn.className).toContain('min-h-11');
      expect(btn.getAttribute('aria-label')).toBe(en.hrPreboarding.shareAria);

      await act(async () => {
        clickNode(btn);
      });
      await flushReact();

      expect(share).toHaveBeenCalledTimes(1);
      assertNeutralPayload(
        (share.mock.calls as unknown[][])[0]?.[0] as ShareData,
        `${ORIGIN}/-/preboard#preboard-secret-token`,
        en.hrPreboarding.shareTitle,
      );
      expect(toastMock).toHaveBeenCalledWith(en.hrPreboarding.shared, 'success');

      // Cross-org staleness guard
      toastMock.mockReset();
      let resolveSecond: (() => void) | undefined;
      share.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSecond = resolve;
          }),
      );
      await act(async () => {
        clickNode(btn);
      });
      setCurrentOrg('other-org');
      await act(async () => {
        resolveSecond?.();
      });
      await flushReact();
      expect(toastMock).not.toHaveBeenCalled();

      // Hidden when unsupported
      await domHarness.teardownScopedDom();
      setCurrentOrg('demo-org');
      configureBrowserEnv({ isSecureContext: true, share: undefined });
      const unsupported = await mount(wrap('en', <HrPreboardingPanel candidates={[]} />));
      await flushReact();
      await act(async () => {
        clickNode(unsupported.querySelector('[data-testid="hr-preboarding-new-button"]')!);
      });
      await flushReact();
      await act(async () => {
        submitForm(unsupported.querySelector('[data-testid="hr-preboarding-create-form"]')!);
      });
      await flushReact();
      expect(unsupported.querySelector('[data-testid="hr-preboarding-created-link"]')).not.toBeNull();
      expect(unsupported.querySelector('[data-testid="hr-preboarding-share-link"]')).toBeNull();
    });
  });

  describe('HR interview booking link (InterviewBookingLinksPanel)', () => {
    it('shows neutral Share action next to Copy after minting booking link and hides when unsupported', async () => {
      const share = vi.fn(async () => undefined);
      configureBrowserEnv({ isSecureContext: true, share, canShare: () => true });

      const container = await mount(
        wrap('en', <InterviewBookingLinksPanel candidate={sampleCandidate} interviewers={sampleInterviewers} />),
      );
      await flushReact();
      await act(async () => {
        clickNode(container.querySelector('[data-testid="hr-interview-booking-toggle"]')!);
      });
      await flushReact();

      const buttons = container.querySelectorAll('button');
      const pickFirstThreeBtn = buttons.find((b) =>
        (b.textContent ?? '').includes(en.hrRecruiting.stage9d.bookingLink.pickFirstThree),
      );
      expect(pickFirstThreeBtn).toBeDefined();
      await act(async () => {
        clickNode(pickFirstThreeBtn!);
      });
      await flushReact();
      await act(async () => {
        clickNode(container.querySelector('[data-testid="hr-interview-booking-create"]')!);
      });
      await flushReact();

      expect(container.querySelector('[data-testid="hr-interview-booking-copy"]')).not.toBeNull();
      const shareBtn = container.querySelector('[data-testid="hr-interview-booking-share"]')!;
      expect(shareBtn.className).toContain('min-h-11');
      expect(shareBtn.getAttribute('aria-label')).toBe(en.hrRecruiting.stage9d.bookingLink.shareAria);

      await act(async () => {
        clickNode(shareBtn);
      });
      await flushReact();
      expect(share).toHaveBeenCalledTimes(1);
      assertNeutralPayload(
        (share.mock.calls as unknown[][])[0]?.[0] as ShareData,
        `${ORIGIN}/-/interview#interview-secret-token`,
        en.hrRecruiting.stage9d.bookingLink.shareTitle,
      );
      expect(toastMock).toHaveBeenCalledWith(en.hrRecruiting.stage9d.bookingLink.shared, 'success');

      // Hidden when unsupported
      await domHarness.teardownScopedDom();
      configureBrowserEnv({ isSecureContext: true, share: vi.fn(async () => undefined), canShare: () => false });
      const unsupported = await mount(
        wrap('en', <InterviewBookingLinksPanel candidate={sampleCandidate} interviewers={sampleInterviewers} />),
      );
      await flushReact();
      await act(async () => {
        clickNode(unsupported.querySelector('[data-testid="hr-interview-booking-toggle"]')!);
      });
      await flushReact();
      const pickBtn2 = unsupported
        .querySelectorAll('button')
        .find((b) => (b.textContent ?? '').includes(en.hrRecruiting.stage9d.bookingLink.pickFirstThree));
      await act(async () => {
        clickNode(pickBtn2!);
      });
      await flushReact();
      await act(async () => {
        clickNode(unsupported.querySelector('[data-testid="hr-interview-booking-create"]')!);
      });
      await flushReact();
      expect(unsupported.querySelector('[data-testid="hr-interview-booking-copy"]')).not.toBeNull();
      expect(unsupported.querySelector('[data-testid="hr-interview-booking-share"]')).toBeNull();
    });
  });

  describe('HR public careers link (PublicCareersLinkBar)', () => {
    it('shows neutral Share action next to Copy and hides when unsupported', async () => {
      configureBrowserEnv({ isSecureContext: false, share: vi.fn(async () => undefined) });
      const hidden = await mount(wrap('en', <PublicCareersLinkBar orgSlug="demo-org" />));
      expect(hidden.querySelector('[data-testid="hr-public-careers-copy"]')).not.toBeNull();
      expect(hidden.querySelector('[data-testid="hr-public-careers-share"]')).toBeNull();

      await domHarness.teardownScopedDom();
      const share = vi.fn(async () => undefined);
      configureBrowserEnv({ isSecureContext: true, share, canShare: () => true });
      const shown = await mount(wrap('vi', <PublicCareersLinkBar orgSlug="demo-org" />));
      const shareBtn = shown.querySelector('[data-testid="hr-public-careers-share"]')!;
      expect(shareBtn.className).toContain('min-h-11');
      await act(async () => {
        clickNode(shareBtn);
      });
      await flushReact();
      expect(share).toHaveBeenCalledTimes(1);
      assertNeutralPayload(
        (share.mock.calls as unknown[][])[0]?.[0] as ShareData,
        `${ORIGIN}/careers/demo-org`,
        viMessages.hrRecruiting.stage7f.sharePublicTitle,
      );
      expect(toastMock).toHaveBeenCalledWith(viMessages.hrRecruiting.stage7f.sharedPublicLink, 'success');
    });
  });

  describe('eSign bulk minted signing link (SignBulkBatchDetailPage)', () => {
    it('shows neutral Share action beside CopyField after minting a signing link and hides when unsupported', async () => {
      const share = vi.fn(async () => undefined);
      configureBrowserEnv({ isSecureContext: true, share, canShare: () => true });

      const container = await mount(wrap('en', <SignBulkBatchDetailPage />));
      await flushReact();
      await act(async () => {
        clickNode(container.querySelector('[data-testid="sign-bulk-mint-link-1"]')!);
      });
      await flushReact();

      const box = container.querySelector('[data-testid="sign-bulk-minted-link-box"]');
      expect(box).not.toBeNull();
      expect(box?.querySelector('[data-slot="copy-field"]')).not.toBeNull();
      const shareBtn = container.querySelector('[data-testid="sign-bulk-minted-link-share"]')!;
      expect(shareBtn.className).toContain('min-h-11');
      expect(shareBtn.getAttribute('aria-label')).toBe(en.sign.bulk.shareLinkAria);

      toastMock.mockReset();
      await act(async () => {
        clickNode(shareBtn);
      });
      await flushReact();
      expect(share).toHaveBeenCalledTimes(1);
      assertNeutralPayload(
        (share.mock.calls as unknown[][])[0]?.[0] as ShareData,
        `${ORIGIN}/-/sign#${SAMPLE_TOKEN}`,
        en.sign.bulk.shareLinkTitle,
      );
      expect(toastMock).toHaveBeenCalledWith(en.sign.bulk.mintedLinkSharedToast, 'success');

      // Hidden when unsupported
      await domHarness.teardownScopedDom();
      configureBrowserEnv({ isSecureContext: true, share: undefined });
      const hidden = await mount(wrap('en', <SignBulkBatchDetailPage />));
      await flushReact();
      await act(async () => {
        clickNode(hidden.querySelector('[data-testid="sign-bulk-mint-link-1"]')!);
      });
      await flushReact();
      expect(hidden.querySelector('[data-testid="sign-bulk-minted-link-box"]')).not.toBeNull();
      expect(hidden.querySelector('[data-testid="sign-bulk-minted-link-share"]')).toBeNull();
    });
  });

  describe('VI/EN i18n parity and neutral non-PII copy', () => {
    it('keeps exact key parity, <= 140 chars, no dashes, and zero PII placeholders across all new share keys', () => {
      const pairs: Array<[string, string]> = [
        [en.settings.shareLink, viMessages.settings.shareLink],
        [en.settings.inviteShareTitle, viMessages.settings.inviteShareTitle],
        [en.settings.inviteShareAria, viMessages.settings.inviteShareAria],
        [en.settings.inviteShared, viMessages.settings.inviteShared],
        [en.settings.inviteShareFailed, viMessages.settings.inviteShareFailed],
        [en.hrPreboarding.shareLink, viMessages.hrPreboarding.shareLink],
        [en.hrPreboarding.shareTitle, viMessages.hrPreboarding.shareTitle],
        [en.hrPreboarding.shareAria, viMessages.hrPreboarding.shareAria],
        [en.hrPreboarding.shared, viMessages.hrPreboarding.shared],
        [en.hrPreboarding.shareFailed, viMessages.hrPreboarding.shareFailed],
        [en.hrRecruiting.stage9d.bookingLink.share, viMessages.hrRecruiting.stage9d.bookingLink.share],
        [en.hrRecruiting.stage9d.bookingLink.shareTitle, viMessages.hrRecruiting.stage9d.bookingLink.shareTitle],
        [en.hrRecruiting.stage9d.bookingLink.shareAria, viMessages.hrRecruiting.stage9d.bookingLink.shareAria],
        [en.hrRecruiting.stage9d.bookingLink.shared, viMessages.hrRecruiting.stage9d.bookingLink.shared],
        [en.hrRecruiting.stage9d.bookingLink.shareFailed, viMessages.hrRecruiting.stage9d.bookingLink.shareFailed],
        [en.hrRecruiting.stage7f.sharePublicLink, viMessages.hrRecruiting.stage7f.sharePublicLink],
        [en.hrRecruiting.stage7f.sharePublicTitle, viMessages.hrRecruiting.stage7f.sharePublicTitle],
        [en.hrRecruiting.stage7f.sharePublicAria, viMessages.hrRecruiting.stage7f.sharePublicAria],
        [en.hrRecruiting.stage7f.sharedPublicLink, viMessages.hrRecruiting.stage7f.sharedPublicLink],
        [en.hrRecruiting.stage7f.sharePublicFailed, viMessages.hrRecruiting.stage7f.sharePublicFailed],
        [en.sign.bulk.shareLinkButton, viMessages.sign.bulk.shareLinkButton],
        [en.sign.bulk.shareLinkTitle, viMessages.sign.bulk.shareLinkTitle],
        [en.sign.bulk.shareLinkAria, viMessages.sign.bulk.shareLinkAria],
        [en.sign.bulk.mintedLinkSharedToast, viMessages.sign.bulk.mintedLinkSharedToast],
        [en.sign.bulk.shareFailedToast, viMessages.sign.bulk.shareFailedToast],
      ];

      for (const [enVal, viVal] of pairs) {
        for (const val of [enVal, viVal]) {
          expect(val.trim().length).toBeGreaterThan(0);
          expect(val.length).toBeLessThanOrEqual(140);
          expect(val).not.toMatch(/[\u2013\u2014]/u);
          expect(val).not.toMatch(/\{[^}]+\}/);
          expect(val).not.toMatch(/trợ lý|\bassistant\b/i);
        }
      }
    });
  });
});
