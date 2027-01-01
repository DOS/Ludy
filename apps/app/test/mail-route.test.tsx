// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy Mail Slice 3b (#13558):
// - Pure contract-to-UI mappers, signature appending, and 409 DRAFT_CONFLICT detection
// - VI/EN i18n parity for ludyMail and nav.workplace mail quick pin keys
// - AppRail pin canonical path registration for /$slug/mail
// - MailAttachmentsPanel and MailSettingsDialog SSR + boundary checks (zero Vy-only violations, zero em dashes)
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  MailAiDraftReplyResult,
  MailAttachmentFinderItem,
  MailFolderView,
  MailMailboxView,
  MailMessageView,
  MailThreadDetailView,
  MailThreadListResult,
  MailThreadSummaryView,
} from '@ludy/kernel-contract';
import type { MailWorkspaceProps } from '../src/components/mail/mail-workspace.tsx';
import { MailAttachmentsPanel } from '../src/components/mail/mail-attachments-panel.tsx';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const routeMockState = vi.hoisted(() => ({
  slug: 'acme',
  search: {} as Record<string, unknown>,
  navigate: vi.fn<(opts: { search?: Record<string, unknown>; replace?: boolean }) => void>(),
  back: vi.fn(),
}));

const apiMockState = vi.hoisted(() => ({
  threadListCalls: [] as Array<Record<string, unknown>>,
  threadMoveCalls: [] as Array<Record<string, unknown>>,
  draftDiscardCalls: [] as Array<Record<string, unknown>>,
  mailboxes: [] as MailMailboxView[],
  folders: [] as MailFolderView[],
  threadListHandler: (_input: Record<string, unknown>): MailThreadListResult => ({ items: [], nextCursor: null }),
  threadGetHandler: (_threadId: string): MailThreadDetailView | null => null,
  threadMoveHandler: (_input: Record<string, unknown>): MailThreadSummaryView | Promise<MailThreadSummaryView> => {
    throw new Error('threadMoveHandler not configured');
  },
  draftDiscardHandler: (_input: Record<string, unknown>): {
    messageId: string;
    threadId: string;
    threadEmptied: boolean;
    stillInDrafts: boolean;
  } => {
    throw new Error('draftDiscardHandler not configured');
  },
}));

const workspaceCapture = vi.hoisted(() => ({
  latest: null as MailWorkspaceProps | null,
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: routeMockState.slug }),
  useSearch: () => routeMockState.search,
  useNavigate: () => (opts: { search?: Record<string, unknown>; replace?: boolean }) => {
    routeMockState.navigate(opts);
    if (opts.search) {
      routeMockState.search = { ...opts.search };
    }
  },
  useRouter: () => ({ history: { back: routeMockState.back } }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: MockQueryClient } = await import('@tanstack/react-query');
  const qc = new MockQueryClient({ defaultOptions: { queries: { retry: false } } });
  const makeQuery = <TInput, TResult>(name: string, fn: (input: TInput) => Promise<TResult>) => ({
    key: () => ['mail', name] as const,
    queryOptions: (opts: { input: TInput }) => ({
      queryKey: ['mail', name, opts.input] as const,
      queryFn: () => fn(opts.input),
    }),
  });
  return {
    queryClient: qc,
    getCurrentOrg: () => routeMockState.slug,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    isTrustedMailPreviewUrl: () => true,
    clientForOrg: () => ({}),
    client: {
      mail: {
        threadList: (input: Record<string, unknown>) => {
          apiMockState.threadListCalls.push(input);
          return Promise.resolve(apiMockState.threadListHandler(input));
        },
        threadGet: ({ threadId }: { threadId: string }) => {
          const detail = apiMockState.threadGetHandler(threadId);
          return detail ? Promise.resolve(detail) : Promise.reject(new Error('MAIL_THREAD_NOT_FOUND'));
        },
        threadMove: (input: Record<string, unknown>) => {
          apiMockState.threadMoveCalls.push(input);
          return Promise.resolve(apiMockState.threadMoveHandler(input));
        },
        draftDiscard: (input: Record<string, unknown>) => {
          apiMockState.draftDiscardCalls.push(input);
          return Promise.resolve(apiMockState.draftDiscardHandler(input));
        },
        threadMarkRead: () => Promise.resolve(null),
        threadSetFlagged: () => Promise.resolve(null),
        threadSetImportant: () => Promise.resolve(null),
        mailboxSyncNow: () => Promise.resolve({ mailboxId: '', queued: true }),
        mailboxConnectSandbox: () => Promise.reject(new Error('unused')),
        messagePreviewTicket: () => Promise.reject(new Error('unused')),
        draftSave: () => Promise.reject(new Error('unused')),
        messageSend: () => Promise.reject(new Error('unused')),
        messageResendAmbiguous: () => Promise.reject(new Error('unused')),
        aiSummarizeThread: () => Promise.reject(new Error('unused')),
        aiDraftReply: () => Promise.reject(new Error('unused')),
        attachmentDownload: () => Promise.reject(new Error('unused')),
        crossAppSendAttachmentToFinance: () => Promise.reject(new Error('unused')),
        crossAppListThreadLinks: () => Promise.resolve([]),
      },
    },
    orpc: {
      me: {
        get: {
          queryOptions: () => ({
            queryKey: ['me', 'get'] as const,
            queryFn: () =>
              Promise.resolve({
                userId: 'user-1',
                email: 'owner@acme.test',
                displayName: 'Owner',
                orgs: [{ slug: 'acme', role: 'owner' }],
              }),
          }),
        },
      },
      org: {
        get: {
          queryOptions: () => ({
            queryKey: ['org', 'get'] as const,
            queryFn: () => Promise.resolve({ role: 'owner', members: [] }),
          }),
        },
      },
      crm: {
        contacts: {
          list: {
            queryOptions: (opts: { input: unknown }) => ({
              queryKey: ['crm', 'contacts', 'list', opts.input] as const,
              queryFn: () => Promise.resolve({ items: [] }),
            }),
          },
        },
      },
      mail: {
        providerStatus: makeQuery('providerStatus', async () => ({ sandboxAvailable: true })),
        mailboxList: makeQuery('mailboxList', async () => apiMockState.mailboxes),
        folderList: makeQuery('folderList', async () => apiMockState.folders),
        threadList: makeQuery<Record<string, unknown>, MailThreadListResult>('threadList', async (input) => {
          apiMockState.threadListCalls.push(input);
          return apiMockState.threadListHandler(input);
        }),
        threadGet: makeQuery<{ threadId: string }, MailThreadDetailView>('threadGet', async ({ threadId }) => {
          const detail = apiMockState.threadGetHandler(threadId);
          if (!detail) throw new Error('MAIL_THREAD_NOT_FOUND');
          return detail;
        }),
        threadLinks: makeQuery('threadLinks', async () => []),
        attachmentList: {
          key: () => ['mail', 'attachmentList'] as const,
          infiniteOptions: (opts: {
            initialPageParam: unknown;
            getNextPageParam: (page: MailAttachmentFinderItem[]) => unknown;
          }) => ({
            queryKey: ['mail', 'attachmentList'] as const,
            queryFn: () => Promise.resolve([] as MailAttachmentFinderItem[]),
            initialPageParam: opts.initialPageParam,
            getNextPageParam: opts.getNextPageParam,
          }),
        },
      },
    },
  };
});

vi.mock('../src/lib/ai-availability.ts', () => ({ useAiAvailability: () => ({ status: 'off' }) }));
vi.mock('../src/lib/app-rail-prefs.ts', () => ({
  useAppRailHidden: () => ({ hiddenSet: new Set<string>(), toggle: vi.fn() }),
}));
vi.mock('../src/lib/app-rail-pins-context.tsx', () => ({
  useAppRailPinControl: () => ({ unpinItem: vi.fn() }),
}));
vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ aiEnabled: false }) }));
vi.mock('../src/lib/toast.ts', () => ({ toast: vi.fn() }));
vi.mock('../src/lib/attachments.ts', () => ({ uploadMailDraftAttachment: vi.fn() }));
vi.mock('../src/lib/cross-app-modules.ts', () => ({
  useCrmAppEnabled: () => false,
  useFinanceAppEnabled: () => false,
  useMessengerAppEnabled: () => false,
  useProjectsAppEnabled: () => false,
}));
vi.mock('../src/components/mail/mail-workspace.tsx', () => ({
  MailWorkspace: (props: MailWorkspaceProps) => {
    workspaceCapture.latest = props;
    return null;
  },
}));
vi.mock('../src/components/mail/mail-settings-dialog.tsx', () => ({ MailSettingsDialog: () => null }));
vi.mock('../src/components/mail-hosted-domains.tsx', () => ({ MailHostedDomainsCard: () => null }));
vi.mock('../src/components/mail/mail-cross-app-dialogs.tsx', () => ({
  MailCreateTaskDialog: () => null,
  MailForwardToChatDialog: () => null,
  MailLinkCrmDialog: () => null,
  MailThreadLinksStrip: () => null,
}));
vi.mock('../src/components/mail/mail-attachment-preview.tsx', () => ({
  MailAttachmentPreviewDialog: () => null,
  base64ToBytes: () => new Uint8Array(),
  classifyAttachmentPreview: () => 'download_only',
  verifyAttachmentMagicBytes: () => true,
}));
vi.mock('../src/components/mail/mail-recipient-search.tsx', () => ({
  MailRecipientSearchProvider: ({ children }: { children?: ReactNode }) => children ?? null,
}));
vi.mock('../src/components/ui.tsx', () => ({
  PageSkeleton: () => null,
  ScreenTitle: () => null,
}));
vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement: h } = await import('react');
  type Props = Record<string, unknown> & { children?: ReactNode };
  const pass =
    (tag: string) =>
    ({ children, closeLabel: _closeLabel, ...rest }: Props) =>
      h(tag, rest, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? h('div', null, children) : null),
    DialogContent: pass('div'),
    DialogHeader: pass('div'),
    DialogTitle: pass('h2'),
    DialogDescription: pass('p'),
    DialogFooter: pass('div'),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { MailPage } = await import('../src/routes/mail.tsx');
const { queryClient: mockQueryClient } = await import('../src/lib/api.ts');
import {
  appendSignatureToBody,
  buildAutoMarkReadKey,
  buildForwardContent,
  buildMailboxSignatures,
  canDisconnectMailbox,
  computePreviewTicketRefreshDelayMs,
  computePreviewTicketRetryDelayMs,
  extractDraftConflict,
  isSameMailView,
  mapAiDraftResultToComposer,
  mapFailedMessageToComposer,
  mapFolderToUi,
  mapMailboxToUi,
  mapMessageToUi,
  mapServerDraftToComposer,
  mapThreadDetailToUi,
  mapThreadSummaryToUi,
  mergeComposerFieldChange,
  mergeSavedAttachments,
  mergeThreadPages,
  nextAttachmentCursor,
  planMailboxSwitchDraftTransition,
  quickFilterToThreadListInput,
  reconcileDiscardedDraftHeldThreads,
  reconcileMovedHeldThreads,
  reconcileMovedThreadFolderIds,
  recordDraftEdit,
  recordDraftSaved,
  resolveActiveThreadId,
  resolveDiscardTarget,
  resolveDraftReloadThreadId,
  resolveDraftSaveThreadId,
  resolveMailCrossAppCapabilities,
  resolveReplyThreadingHeaders,
  resolveServerDraftMode,
  resolveThreadFolderKind,
  shouldAbortSendAfterUploadWait,
  shouldApplyAiDraftToComposer,
  shouldAutoMarkRead,
  shouldSaveDraftBeforeClosing,
  threadIdToReleaseFromHeldUnread,
  type ParkedMailDraft,
} from '../src/components/mail/mail-mappers.ts';
import { MailThreadReader } from '../src/components/mail/mail-thread-reader.tsx';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { isCanonicalPinnablePath } from '../src/lib/app-rail-pins.ts';
import { isAllowedEmailPreviewOriginUrl } from '../src/lib/email-preview-url.ts';
import { isFullBleedWorkspacePath, resolveShellWidthMode } from '../src/lib/project-nav-prefs.ts';
import { isMailPath } from '../src/lib/sidebar-rail.ts';

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const SAMPLE_CONTRACT_MAILBOX: MailMailboxView = {
  id: '11111111-1111-4111-8111-111111111111',
  scope: 'shared',
  ownerUserId: null,
  provider: 'sandbox',
  emailAddress: 'sales@company.test',
  displayName: 'Phòng Kinh doanh',
  signatureMarkdown: 'Trân trọng,\nPhòng Kinh doanh',
  status: 'active',
  lastSyncedAt: '2026-12-28T10:00:00.000Z',
  autoAiTriageEnabled: true,
  imapHost: null,
  imapPort: null,
  smtpHost: null,
  smtpPort: null,
  callerRole: 'org_admin',
  createdAt: '2026-12-28T09:00:00.000Z',
  updatedAt: '2026-12-28T10:00:00.000Z',
};

const SAMPLE_CONTRACT_FOLDER: MailFolderView = {
  id: '22222222-2222-4222-8222-222222222222',
  mailboxId: SAMPLE_CONTRACT_MAILBOX.id,
  kind: 'inbox',
  name: 'Inbox',
  providerFolderId: 'INBOX',
  unreadCount: 2,
  sortOrder: 10,
  createdAt: '2026-12-28T09:00:00.000Z',
  updatedAt: '2026-12-28T10:00:00.000Z',
};

const SAMPLE_CONTRACT_THREAD: MailThreadSummaryView = {
  id: '33333333-3333-4333-8333-333333333333',
  mailboxId: SAMPLE_CONTRACT_MAILBOX.id,
  providerThreadId: 'thr-1',
  subject: 'Báo giá Q1',
  snippet: 'Gửi anh báo giá và hóa đơn XML',
  participants: [{ email: 'partner@sandbox.example', name: 'Đối tác Mẫu' }],
  lastMessageAt: '2026-12-28T10:00:00.000Z',
  messageCount: 1,
  unreadCount: 1,
  isFlagged: false,
  isImportant: false,
  hasAttachments: true,
  hasInvoiceCandidate: true,
  labels: ['Sandbox'],
  privateDraftAuthorUserId: null,
  createdAt: '2026-12-28T10:00:00.000Z',
  updatedAt: '2026-12-28T10:00:00.000Z',
};

const SAMPLE_CONTRACT_MESSAGE: MailMessageView = {
  id: '44444444-4444-4444-8444-444444444444',
  mailboxId: SAMPLE_CONTRACT_MAILBOX.id,
  threadId: SAMPLE_CONTRACT_THREAD.id,
  folderId: SAMPLE_CONTRACT_FOLDER.id,
  providerMessageId: 'msg-1',
  rfcMessageId: '<msg-1@sandbox.example>',
  inReplyTo: null,
  referencesIds: [],
  direction: 'inbound',
  status: 'received',
  draftAuthorUserId: null,
  draftVisibility: 'author_only',
  draftVersion: 1,
  draftContentHash: null,
  fromAddress: 'partner@sandbox.example',
  fromName: 'Đối tác Mẫu',
  toAddresses: [{ email: 'sales@company.test', name: 'Phòng Kinh doanh' }],
  ccAddresses: [],
  bccAddresses: [],
  subject: 'Báo giá Q1',
  bodyText: 'Nội dung mẫu.',
  hasSanitizedHtml: true,
  hasRemoteImages: true,
  isRead: false,
  sendAttempt: 0,
  sentAt: '2026-12-28T10:00:00.000Z',
  tainted: true,
  errorCode: null,
  attachments: [
    {
      id: '55555555-5555-4555-8555-555555555555',
      mailboxId: SAMPLE_CONTRACT_MAILBOX.id,
      messageId: '44444444-4444-4444-8444-444444444444',
      filename: 'hoa-don-mau.xml',
      contentType: 'application/xml',
      sizeBytes: 1200,
      sha256: 'a'.repeat(64),
      storageKey: `mail/${SAMPLE_CONTRACT_MAILBOX.id}/${'a'.repeat(64)}`,
      isInline: false,
      contentId: null,
      invoiceCandidate: true,
      createdAt: '2026-12-28T10:00:00.000Z',
    },
  ],
  createdAt: '2026-12-28T10:00:00.000Z',
  updatedAt: '2026-12-28T10:00:00.000Z',
};

describe('Ludy Mail Slice 3b route wiring & mappers (#13558)', () => {
  it('registers /$slug/mail as pinnable on AppRail and full-bleed workspace', () => {
    expect(isCanonicalPinnablePath('/$slug/mail')).toBe(true);
    expect(isMailPath('/acme/mail')).toBe(true);
    expect(isMailPath('/o/acme/mail')).toBe(true);
    expect(isMailPath('/acme/email')).toBe(false);
    expect(isFullBleedWorkspacePath('/acme/mail')).toBe(true);
    expect(resolveShellWidthMode('/acme/mail')).toBe('full-bleed');
  });

  it('maps contract mailbox, folder, thread, and preview URLs safely (rejecting unsafe URLs)', () => {
    const uiMailbox = mapMailboxToUi(SAMPLE_CONTRACT_MAILBOX, 2);
    expect(uiMailbox.role).toBe('manager');
    expect(uiMailbox.unreadCount).toBe(2);
    expect(uiMailbox.status).toBe('active');
    expect(mapMailboxToUi({ ...SAMPLE_CONTRACT_MAILBOX, status: 'disconnecting', callerRole: 'viewer' }).status).toBe('disconnected');
    expect(mapMailboxToUi({ ...SAMPLE_CONTRACT_MAILBOX, callerRole: 'viewer' }).role).toBe('viewer');

    const uiFolder = mapFolderToUi(SAMPLE_CONTRACT_FOLDER);
    expect(uiFolder.kind).toBe('inbox');
    expect(uiFolder.unreadCount).toBe(2);

    const uiThread = mapThreadSummaryToUi(SAMPLE_CONTRACT_THREAD);
    expect(uiThread.participants[0]?.address).toBe('partner@sandbox.example');

    const detail: MailThreadDetailView = {
      thread: SAMPLE_CONTRACT_THREAD,
      messages: [SAMPLE_CONTRACT_MESSAGE],
    };
    const mappedSafe = mapThreadDetailToUi(detail, {
      [`${SAMPLE_CONTRACT_MESSAGE.id}:0`]: '/api/mail/message-preview?ticket=abc',
      [`${SAMPLE_CONTRACT_MESSAGE.id}:1`]: 'javascript:alert(1)',
    });
    expect(mappedSafe.messages[0]?.htmlPreviewUrl).toBe('/api/mail/message-preview?ticket=abc');
    expect(mappedSafe.messages[0]?.htmlPreviewWithImagesUrl).toBeNull();

    // Preview origin validator accepts /api/mail/message-preview when configured with allowedPathname
    // and rejects mismatched paths or untrusted origins.
    expect(
      isAllowedEmailPreviewOriginUrl('/api/mail/message-preview?ticket=abc', {
        userContentUrl: null,
        serverOrigin: '',
        pageOrigin: 'https://app.ludy.test',
        allowedPathname: '/api/mail/message-preview',
      }),
    ).toBe(true);
    expect(
      isAllowedEmailPreviewOriginUrl('/api/email/preview?ticket=abc', {
        userContentUrl: null,
        serverOrigin: '',
        pageOrigin: 'https://app.ludy.test',
        allowedPathname: '/api/mail/message-preview',
      }),
    ).toBe(false);
    expect(
      isAllowedEmailPreviewOriginUrl('https://evil.example/api/mail/message-preview?ticket=abc', {
        userContentUrl: null,
        serverOrigin: '',
        pageOrigin: 'https://app.ludy.test',
        allowedPathname: '/api/mail/message-preview',
      }),
    ).toBe(false);
  });

  it('detects 409 DRAFT_CONFLICT across API error shapes and maps reloaded server drafts cleanly', () => {
    expect(extractDraftConflict({ code: 'DRAFT_CONFLICT' }, 'Xung đột')).toEqual({
      code: 'DRAFT_CONFLICT',
      message: 'Xung đột',
    });
    expect(extractDraftConflict({ status: 409 }, 'Version changed')).toEqual({
      code: 'DRAFT_CONFLICT',
      message: 'Version changed',
    });
    expect(extractDraftConflict({ data: { code: 'DRAFT_CONFLICT' } }, 'Conflict')).toEqual({
      code: 'DRAFT_CONFLICT',
      message: 'Conflict',
    });
    expect(extractDraftConflict({ data: { domainCode: 'DRAFT_CONFLICT' }, status: 409 }, 'Conflict')).toEqual({
      code: 'DRAFT_CONFLICT',
      message: 'Conflict',
    });
    expect(extractDraftConflict({ code: 'MAILBOX_INACTIVE', status: 409 }, 'Inactive')).toBeNull();
    expect(extractDraftConflict({ code: 'VALIDATION', status: 422 }, 'Invalid')).toBeNull();

    const sigs = buildMailboxSignatures(SAMPLE_CONTRACT_MAILBOX);
    expect(sigs).toHaveLength(1);
    const bodyWithSig = appendSignatureToBody('Chào anh,', sigs[0]!.id, sigs);
    expect(bodyWithSig).toContain('Trân trọng,\nPhòng Kinh doanh');
    // Idempotent when signature already present.
    expect(appendSignatureToBody(bodyWithSig, sigs[0]!.id, sigs)).toBe(bodyWithSig);

    const draftMsg: MailMessageView = {
      ...SAMPLE_CONTRACT_MESSAGE,
      status: 'draft',
      draftVersion: 4,
      draftContentHash: 'b'.repeat(64),
      draftVisibility: 'author_only',
    };
    const composer = mapServerDraftToComposer(draftMsg, 'reply', sigs[0]!.id, 2);
    expect(composer.draftId).toBe(draftMsg.id);
    expect(composer.threadId).toBe(draftMsg.threadId);
    expect(composer.draftVersion).toBe(4);
    expect(composer.draftContentHash).toBe('b'.repeat(64));
    expect(composer.resetNonce).toBe(2);
    expect(composer.attachments).toHaveLength(1);
  });

  it('handles #13569 Slice 3b P2 follow-up helpers (composer merge, reload threadId, ticket refresh, manager disconnect, auto-mark read)', () => {
    // 1. Composer field merge keeps newer server draftId/version/attachments while preserving user edits.
    const serverUpdatedDraft = {
      draftId: 'draft-1',
      threadId: 'thr-draft-own',
      mode: 'new' as const,
      replyToMessageId: null,
      to: ['khach@partner.example'],
      cc: [],
      bcc: [],
      subject: 'Bao gia',
      bodyText: 'Ban goc',
      attachments: [
        { id: 'att-1', filename: 'bao-gia.pdf', sizeBytes: 1024, contentType: 'application/pdf' },
      ],
      signatureId: null,
      draftVersion: 3,
      draftContentHash: 'c'.repeat(64),
      visibility: 'author_only' as const,
      cautionNote: 'Kiem tra so tien truoc khi gui.',
      resetNonce: 1,
    };
    const staleChildFieldEdit = {
      ...serverUpdatedDraft,
      draftVersion: 2,
      draftContentHash: 'b'.repeat(64),
      attachments: [],
      cautionNote: undefined,
      bodyText: 'Ban goc + sua them',
    };
    const merged = mergeComposerFieldChange(serverUpdatedDraft, staleChildFieldEdit);
    expect(merged.bodyText).toBe('Ban goc + sua them');
    expect(merged.draftId).toBe('draft-1');
    expect(merged.threadId).toBe('thr-draft-own');
    expect(merged.draftVersion).toBe(3);
    expect(merged.draftContentHash).toBe('c'.repeat(64));
    expect(merged.attachments).toHaveLength(1);
    expect(merged.cautionNote).toBe('Kiem tra so tien truoc khi gui.');

    // 2. 409 DRAFT_CONFLICT reload uses the draft's own threadId (never falls back to unrelated Inbox thread on new compose).
    expect(
      resolveDraftReloadThreadId({ mode: 'new', threadId: 'thr-draft-own' }, null, 'thr-inbox-other'),
    ).toBe('thr-draft-own');
    expect(
      resolveDraftReloadThreadId({ mode: 'new', threadId: null }, 'thr-reply-ctx', 'thr-inbox-other'),
    ).toBeNull();
    expect(
      resolveDraftReloadThreadId({ mode: 'reply', threadId: 'thr-reply-own' }, 'thr-reply-ctx', 'thr-other'),
    ).toBe('thr-reply-own');
    expect(
      resolveDraftReloadThreadId({ mode: 'reply', threadId: null }, 'thr-reply-ctx', 'thr-other'),
    ).toBe('thr-reply-ctx');
    expect(viMessages.ludyMail.draftConflictNotFound).toBeTruthy();
    expect(en.ludyMail.draftConflictNotFound).toBeTruthy();

    // 3. Proactive HTML preview ticket refresh schedules before expiry, clamps safely, and retries with bounded backoff.
    expect(computePreviewTicketRefreshDelayMs(600)).toBe(570_000);
    expect(computePreviewTicketRefreshDelayMs(60)).toBe(30_000);
    expect(computePreviewTicketRefreshDelayMs(15)).toBe(10_000);
    expect(computePreviewTicketRefreshDelayMs(Number.NaN)).toBe(10_000);
    expect(computePreviewTicketRetryDelayMs(0)).toBe(15_000);
    expect(computePreviewTicketRetryDelayMs(1)).toBe(30_000);
    expect(computePreviewTicketRetryDelayMs(3)).toBe(120_000);
    expect(computePreviewTicketRetryDelayMs(4)).toBe(120_000);
    expect(computePreviewTicketRetryDelayMs(5)).toBeNull();

    // 3b. Send aborts when an awaited attachment upload fails or when composer session changes.
    expect(
      shouldAbortSendAfterUploadWait({
        expectedSessionId: 3,
        currentSessionId: 3,
        uploadFailuresBefore: 0,
        uploadFailuresAfter: 1,
      }),
    ).toBe('upload_failed');
    expect(
      shouldAbortSendAfterUploadWait({
        expectedSessionId: 3,
        currentSessionId: 4,
        uploadFailuresBefore: 0,
        uploadFailuresAfter: 0,
      }),
    ).toBe('session_changed');
    expect(
      shouldAbortSendAfterUploadWait({
        expectedSessionId: 3,
        currentSessionId: 3,
        uploadFailuresBefore: 1,
        uploadFailuresAfter: 1,
      }),
    ).toBeNull();

    // 4. Shared-mailbox manager can disconnect even when org-level canManageShared is false,
    // while downgraded org viewers (canConnect = false) remain fail-closed.
    expect(canDisconnectMailbox({ scope: 'shared', callerRole: 'manager' }, false, true)).toBe(true);
    expect(canDisconnectMailbox({ scope: 'shared', callerRole: 'org_admin' }, false, true)).toBe(true);
    expect(canDisconnectMailbox({ scope: 'shared', callerRole: 'manager' }, false, false)).toBe(false);
    expect(canDisconnectMailbox({ scope: 'shared', callerRole: 'sender' }, true, true)).toBe(true);
    expect(canDisconnectMailbox({ scope: 'shared', callerRole: 'sender' }, false, true)).toBe(false);
    expect(canDisconnectMailbox({ scope: 'shared', callerRole: 'viewer' }, false, true)).toBe(false);
    expect(canDisconnectMailbox({ scope: 'private', callerRole: 'owner' }, false, true)).toBe(true);
    expect(canDisconnectMailbox({ scope: 'private', callerRole: 'manager' }, false, true)).toBe(true);
    expect(canDisconnectMailbox({ scope: 'private', callerRole: 'viewer' }, true, true)).toBe(false);

    // 5. Auto-mark read key changes whenever new unread messages arrive on a previously read thread.
    const keyInitial = buildAutoMarkReadKey(SAMPLE_CONTRACT_THREAD);
    const keySame = buildAutoMarkReadKey({ ...SAMPLE_CONTRACT_THREAD });
    const keyNewReply = buildAutoMarkReadKey({
      ...SAMPLE_CONTRACT_THREAD,
      lastMessageAt: '2026-12-28T11:00:00.000Z',
      messageCount: 2,
      unreadCount: 1,
    });
    expect(keyInitial).toBe(keySame);
    expect(keyNewReply).not.toBe(keyInitial);

    // 6. Reply threading headers never leak In-Reply-To / References from another viewed thread.
    const threadBLoaded = {
      thread: { id: 'thr-b' },
      messages: [
        {
          id: 'msg-b-1',
          status: 'received' as const,
          rfcMessageId: '<secret-thread-b@partner.example>',
          referencesIds: ['<secret-root-b@partner.example>'],
        },
      ],
    };
    expect(
      resolveReplyThreadingHeaders({
        mode: 'reply',
        draftId: null,
        replyToMessageId: null,
        resolvedThreadId: 'thr-a',
        capturedReply: { threadId: 'thr-a', inReplyTo: undefined, referencesIds: undefined },
        loadedThreadDetail: threadBLoaded,
      }),
    ).toEqual({ inReplyTo: undefined, referencesIds: undefined });
    expect(
      resolveReplyThreadingHeaders({
        mode: 'reply',
        draftId: null,
        replyToMessageId: 'msg-b-1',
        resolvedThreadId: 'thr-b',
        capturedReply: null,
        loadedThreadDetail: threadBLoaded,
      }),
    ).toEqual({
      inReplyTo: '<secret-thread-b@partner.example>',
      referencesIds: ['<secret-root-b@partner.example>', '<secret-thread-b@partner.example>'],
    });
  });

  it('sends each quick filter to the server and merges filtered pages without losing the opened row (#13617)', () => {
    expect(quickFilterToThreadListInput('all')).toEqual({});
    expect(quickFilterToThreadListInput('unread')).toEqual({ unreadOnly: true });
    expect(quickFilterToThreadListInput('flagged')).toEqual({ flaggedOnly: true });
    expect(quickFilterToThreadListInput('important')).toEqual({ importantOnly: true });
    expect(quickFilterToThreadListInput('attachments')).toEqual({ attachmentsOnly: true });

    const row = (id: string, hour: string, unreadCount = 1): MailThreadSummaryView => ({
      ...SAMPLE_CONTRACT_THREAD,
      id,
      lastMessageAt: `2026-12-28T${hour}:00:00.000Z`,
      unreadCount,
    });
    const ids = (rows: MailThreadSummaryView[]) => rows.map((item) => item.id);
    const firstPage = [row('t-10', '10'), row('t-08', '08')];

    // Later pages: duplicates go, and rows read since they were loaded leave the Unread view.
    const laterPages = [row('t-08', '08'), row('t-07', '07'), row('t-06', '06', 0)];
    expect(ids(mergeThreadPages({ firstPage, laterPages, quickFilter: 'unread', keptThreads: [] }))).toEqual([
      't-10',
      't-08',
      't-07',
    ]);
    expect(ids(mergeThreadPages({ firstPage, laterPages, quickFilter: 'all', keptThreads: [] }))).toEqual([
      't-10',
      't-08',
      't-07',
      't-06',
    ]);

    // The opened row is read now, so the server left it out: it keeps its place, and is never listed twice.
    const kept = row('t-09', '09', 0);
    expect(ids(mergeThreadPages({ firstPage, laterPages: [], quickFilter: 'unread', keptThreads: [kept] }))).toEqual([
      't-10',
      't-09',
      't-08',
    ]);
    expect(
      ids(mergeThreadPages({ firstPage, laterPages: [], quickFilter: 'unread', keptThreads: [row('t-08', '08', 0)] })),
    ).toEqual(['t-10', 't-08']);
    expect(
      ids(mergeThreadPages({ firstPage: [], laterPages: [], quickFilter: 'unread', keptThreads: [kept] })),
    ).toEqual(['t-09']);
    // Every row opened in this view stays, whatever the order they were opened in.
    expect(
      ids(
        mergeThreadPages({
          firstPage,
          laterPages: [],
          quickFilter: 'unread',
          keptThreads: [row('t-05', '05', 0), kept],
        }),
      ),
    ).toEqual(['t-10', 't-09', 't-08', 't-05']);
  });

  it('forwards the original text and files, never Bcc, and signs above the forwarded message (#13633)', () => {
    const file = SAMPLE_CONTRACT_MESSAGE.attachments[0]!;
    const message = mapMessageToUi(
      {
        ...SAMPLE_CONTRACT_MESSAGE,
        fromName: 'Đối tác\nBcc: x@evil.example',
        ccAddresses: [{ email: 'ketoan@company.test', name: null }],
        bccAddresses: [{ email: 'hidden@company.test', name: 'Hidden' }],
        attachments: [
          { ...file, id: 'photo', filename: 'photo.png', contentType: 'image/png', isInline: true, contentId: 'photo' },
          file,
          { ...file, id: 'scan', filename: 'scan.pdf', contentType: 'application/pdf', isInline: true, contentId: 'scan' },
        ],
      },
      {},
    );
    const forward = buildForwardContent(message, 'vi');
    expect(forward.bodyText.startsWith('\n\n---------- Thư được chuyển tiếp ----------\nTừ: ')).toBe(true);
    expect(forward.bodyText).toContain('Từ: Đối tác Bcc: x@evil.example <partner@sandbox.example>\n');
    expect(forward.bodyText).toContain('\nTiêu đề: Báo giá Q1\n');
    expect(forward.bodyText).toContain('\nĐến: Phòng Kinh doanh <sales@company.test>\nCc: ketoan@company.test\n\nNội dung mẫu.');
    expect(forward.bodyText).not.toContain('hidden@company.test');
    expect(forward.attachments.map((a) => a.filename)).toEqual(['hoa-don-mau.xml', 'photo.png', 'scan.pdf']);
    expect(forward.attachments[0]).toMatchObject({ sha256: file.sha256, storageKey: file.storageKey });

    const english = buildForwardContent(message, 'en');
    expect(english.bodyText).toContain('---------- Forwarded message ----------\nFrom: ');

    // The draft limits of mail.draft.save: 200,000 characters, 20 files and 25 MB. Every cut is written in the text.
    const big = buildForwardContent(
      {
        ...message,
        bodyText: 'x'.repeat(200_000),
        attachments: Array.from({ length: 23 }, (_, i) => ({ ...message.attachments[0]!, id: `f-${i}` })),
      },
      'vi',
    );
    expect(big.bodyText.length).toBeLessThan(190_000);
    expect(big.bodyText.endsWith('[Nội dung thư gốc quá dài nên đã được cắt bớt]')).toBe(true);
    expect(big.attachments).toHaveLength(20);
    expect(big.bodyText).toContain('[Không đính kèm được 3 tệp vì vượt giới hạn 20 tệp hoặc 25 MB mỗi thư]');
    const heavy = buildForwardContent(
      {
        ...message,
        attachments: [20, 10, 5].map((mb) => ({ ...message.attachments[0]!, id: `${mb}`, sizeBytes: mb * 1024 * 1024 })),
      },
      'en',
    );
    expect(heavy.attachments.map((a) => a.id)).toEqual(['20', '5']);
    expect(heavy.bodyText).toContain('[1 file(s) not attached');

    // The forwarded text already holds the signature: the sender's note is still signed, once, above it.
    const sigs = buildMailboxSignatures(SAMPLE_CONTRACT_MAILBOX);
    const signature = sigs[0]!.markdown.trim();
    const own = buildForwardContent({ ...message, bodyText: `Chào anh,\n\n--\n${signature}` }, 'vi');
    const signed = appendSignatureToBody(`Nhờ em xem giúp.${own.bodyText}`, sigs[0]!.id, sigs);
    expect(signed.startsWith(`Nhờ em xem giúp.\n\n--\n${signature}\n\n---------- Thư được chuyển tiếp`)).toBe(true);
    expect(signed.split(signature)).toHaveLength(3);
    expect(appendSignatureToBody(signed, sigs[0]!.id, sigs)).toBe(signed);

    const draft = { inReplyTo: '<msg-1@sandbox.example>', ccAddresses: [] };
    expect(resolveServerDraftMode({ ...draft, bodyText: signed })).toBe('forward');
    expect(resolveServerDraftMode({ ...draft, bodyText: 'Chào anh' })).toBe('reply');
    expect(resolveServerDraftMode({ ...draft, bodyText: '', ccAddresses: [{ email: 'a@b.test' }] })).toBe('reply_all');
    expect(resolveServerDraftMode({ ...draft, bodyText: '', inReplyTo: null })).toBe('new');
  });

  it('never opens a thread by itself in a filtered list, so Unread is not marked read one by one (#13617)', () => {
    const threads = [{ id: 't-1' }, { id: 't-2' }];
    const base = { threads };
    expect(resolveActiveThreadId({ ...base, requestedThreadId: undefined, quickFilter: 'all' })).toBe('t-1');
    expect(resolveActiveThreadId({ ...base, requestedThreadId: undefined, quickFilter: 'unread' })).toBeNull();
    expect(resolveActiveThreadId({ ...base, requestedThreadId: 't-2', quickFilter: 'unread' })).toBe('t-2');
    // The open thread stays open when the filter hides its row.
    expect(resolveActiveThreadId({ ...base, requestedThreadId: 't-9', quickFilter: 'unread' })).toBe('t-9');
  });

  it('opens the thread a link names, never another one in its place (#13657)', () => {
    const threads = [{ id: 't-1' }, { id: 't-2' }];
    // A linked email can be in Sent or Archive, so it is often missing from the inbox list.
    expect(resolveActiveThreadId({ threads, requestedThreadId: 't-9', quickFilter: 'all' })).toBe('t-9');
    expect(resolveActiveThreadId({ threads: [], requestedThreadId: 't-9', quickFilter: 'all' })).toBe('t-9');
  });

  it('reopens a failed email as a new draft with everything it held (#13690)', () => {
    const sigs = buildMailboxSignatures(SAMPLE_CONTRACT_MAILBOX);
    const signedBody = appendSignatureToBody('Chào anh,', sigs[0]!.id, sigs);
    const failed: MailMessageView = {
      ...SAMPLE_CONTRACT_MESSAGE,
      direction: 'outbound',
      status: 'failed',
      draftVersion: 5,
      draftContentHash: 'c'.repeat(64),
      draftVisibility: 'shared',
      toAddresses: [{ email: 'khach@partner.example' }],
      ccAddresses: [{ email: 'ketoan@partner.example' }],
      bccAddresses: [{ email: 'luu@company.test' }],
      bodyText: signedBody,
      errorCode: 'MAILBOX_AUTH_FAILED',
      tainted: false,
    };
    const draft = mapFailedMessageToComposer(failed, 7);
    expect(draft).toMatchObject({
      // The failed message is final on the server, so the first save must create a draft, in the same conversation.
      draftId: null,
      draftVersion: 1,
      draftContentHash: '',
      visibility: 'author_only',
      threadId: failed.threadId,
      mode: 'new',
      to: ['khach@partner.example'],
      cc: ['ketoan@partner.example'],
      bcc: ['luu@company.test'],
      subject: failed.subject,
      bodyText: signedBody,
      resetNonce: 7,
    });
    expect(draft.attachments).toEqual([
      expect.objectContaining({ sha256: 'a'.repeat(64), storageKey: failed.attachments[0]!.storageKey }),
    ]);
    expect(resolveDraftSaveThreadId(draft, null, 'thr-open')).toBe(failed.threadId);
    // An ordinary new email never joins the conversation that happens to be open.
    expect(resolveDraftSaveThreadId({ mode: 'new', threadId: null }, 'thr-reply', 'thr-open')).toBeNull();
    expect(resolveDraftSaveThreadId({ mode: 'reply', threadId: null }, 'thr-reply', 'thr-open')).toBe('thr-reply');
    expect(resolveDraftSaveThreadId({ mode: 'reply', threadId: null }, null, 'thr-open')).toBe('thr-open');
    // Already signed when it was first sent.
    expect(draft.signatureId).toBeNull();
    expect(mapFailedMessageToComposer({ ...failed, inReplyTo: '<goc@partner.example>' }, 8).mode).toBe('reply_all');
  });

  it('discards what the last save stored, never another draft (#13741)', () => {
    expect(resolveDiscardTarget({ draftId: null, draftVersion: 1 }, [undefined, undefined])).toBeNull();
    expect(resolveDiscardTarget(null, [])).toBeNull();
    // The first save finished after the composer closed: only the session record knows the draft.
    expect(resolveDiscardTarget({ draftId: null, draftVersion: 1 }, [{ draftId: 'd-1', draftVersion: 1 }])).toEqual({
      messageId: 'd-1',
      expectedDraftVersion: 1,
    });
    // A later autosave raised the version; a record of another draft is ignored.
    expect(
      resolveDiscardTarget({ draftId: 'd-1', draftVersion: 3 }, [
        { draftId: 'd-1', draftVersion: 4 },
        { draftId: 'd-2', draftVersion: 9 },
      ]),
    ).toEqual({ messageId: 'd-1', expectedDraftVersion: 4 });
  });

  it('saves unsaved edits when Back changes the mailbox under an open composer (#13657)', () => {
    const draft = mapServerDraftToComposer(
      { ...SAMPLE_CONTRACT_MESSAGE, status: 'draft' as const, bodyText: 'Chào anh' },
      'new',
      null,
      1,
    );
    const none = { sessionId: 0, revision: 0, savedRevision: 0 };
    const base = { draft, sessionId: 1, hasConflict: false, sendInFlight: false };
    expect(shouldSaveDraftBeforeClosing({ ...base, edits: none })).toBe(false);
    // Edited and not saved: the send dialog is open, or the autosave failed.
    const edited = recordDraftEdit(none, 1);
    expect(shouldSaveDraftBeforeClosing({ ...base, edits: edited })).toBe(true);
    // A save clears only the edits it took with it.
    expect(shouldSaveDraftBeforeClosing({ ...base, edits: recordDraftSaved(edited, edited) })).toBe(false);
    const editedDuringSave = recordDraftSaved(recordDraftEdit(edited, 1), edited);
    expect(shouldSaveDraftBeforeClosing({ ...base, edits: editedDuringSave })).toBe(true);
    // Edits of a closed composer say nothing about the next one.
    expect(shouldSaveDraftBeforeClosing({ ...base, sessionId: 2, edits: edited })).toBe(false);
    // A send saves its own draft, and a conflict is the user's to resolve.
    expect(shouldSaveDraftBeforeClosing({ ...base, edits: edited, sendInFlight: true })).toBe(false);
    expect(shouldSaveDraftBeforeClosing({ ...base, edits: edited, hasConflict: true })).toBe(false);
  });

  it('tells a new view from the one already open, for the browser history (#13657)', () => {
    const inbox = { mailbox: 'm-1', folder: 'f-1' };
    expect(isSameMailView(inbox, { ...inbox, thread: undefined, filter: undefined, view: undefined })).toBe(true);
    expect(isSameMailView(inbox, { ...inbox, thread: 't-1' })).toBe(false);
    expect(isSameMailView(inbox, { ...inbox, folder: 'f-2' })).toBe(false);
    expect(isSameMailView(inbox, { ...inbox, mailbox: 'm-2' })).toBe(false);
    expect(isSameMailView(inbox, { ...inbox, filter: 'unread' })).toBe(false);
    expect(isSameMailView(inbox, { ...inbox, view: 'attachments' })).toBe(false);
  });

  it('keeps a thread the user marked unread until it is opened again (#13641)', () => {
    const thread = { id: 't-1', lastMessageAt: '2026-12-28T03:15:00.000Z', messageCount: 1, unreadCount: 1 };
    const none = new Set<string>();
    expect(shouldAutoMarkRead({ thread, heldUnreadIds: none, lastMarkKey: undefined })).toBe(true);
    expect(shouldAutoMarkRead({ thread, heldUnreadIds: new Set(['t-1']), lastMarkKey: undefined })).toBe(false);
    expect(shouldAutoMarkRead({ thread, heldUnreadIds: new Set(['t-2']), lastMarkKey: undefined })).toBe(true);
    expect(shouldAutoMarkRead({ thread, heldUnreadIds: none, lastMarkKey: buildAutoMarkReadKey(thread) })).toBe(false);
    expect(
      shouldAutoMarkRead({ thread: { ...thread, unreadCount: 0 }, heldUnreadIds: none, lastMarkKey: undefined }),
    ).toBe(false);
  });

  it('maintains full VI and EN i18n parity for ludyMail and workplace mail quick pin', () => {
    const viKeys = Object.keys(viMessages.ludyMail).sort();
    const enKeys = Object.keys(en.ludyMail).sort();
    expect(viKeys).toEqual(enKeys);
    expect(viKeys.length).toBeGreaterThan(50);

    expect(viMessages.nav.workplace.mailQuickPin).toBeTruthy();
    expect(en.nav.workplace.mailQuickPin).toBeTruthy();
    expect(viMessages.nav.mail).toBeTruthy();
    expect(en.nav.mail).toBeTruthy();

    // Brand placeholder compliance: never hardcode "Ludy" in ludyMail copy where {brand} belongs.
    expect(viMessages.ludyMail.emptyTitle).toContain('{brand}');
    expect(en.ludyMail.emptyTitle).toContain('{brand}');
    expect(viMessages.ludyMail.settingsTitle).toContain('{brand}');
    expect(en.ludyMail.settingsTitle).toContain('{brand}');
  });

  it('renders MailAttachmentsPanel cleanly in VI and EN with invoice badge and 44px mobile controls', () => {
    const items: MailAttachmentFinderItem[] = [
      {
        id: 'att-1',
        mailboxId: SAMPLE_CONTRACT_MAILBOX.id,
        messageId: SAMPLE_CONTRACT_MESSAGE.id,
        threadId: SAMPLE_CONTRACT_THREAD.id,
        threadSubject: 'Báo giá Q1',
        fromAddress: 'partner@sandbox.example',
        fromName: 'Đối tác Mẫu',
        sentAt: '2026-12-28T10:00:00.000Z',
        filename: 'hoa-don-mau.xml',
        contentType: 'application/xml',
        sizeBytes: 1200,
        sha256: 'a'.repeat(64),
        invoiceCandidate: true,
        financeFileId: null,
        createdAt: '2026-12-28T10:00:00.000Z',
      },
    ];
    const htmlVi = renderWithIntl(
      <MailAttachmentsPanel
        items={items}
        search=""
        onSearchChange={() => undefined}
        onOpenThread={() => undefined}
        onDownload={() => undefined}
        onBack={() => undefined}
      />,
      'vi',
    );
    const htmlEn = renderWithIntl(
      <MailAttachmentsPanel
        items={items}
        search=""
        onSearchChange={() => undefined}
        onOpenThread={() => undefined}
        onDownload={() => undefined}
        onBack={() => undefined}
      />,
      'en',
    );
    expect(htmlVi).toContain('hoa-don-mau.xml');
    expect(htmlVi).toContain('max-md:min-h-11');
    expect(htmlEn).toContain('Attachment finder');
    expect(htmlEn).toContain('Download');
  });

  it('pages the attachment finder and never shows a partial count or a failed read as the whole mailbox (#14012)', () => {
    const file = (id: string, sentAt: string | null): MailAttachmentFinderItem => ({
      id,
      mailboxId: SAMPLE_CONTRACT_MAILBOX.id,
      messageId: SAMPLE_CONTRACT_MESSAGE.id,
      threadId: SAMPLE_CONTRACT_THREAD.id,
      threadSubject: 'Báo giá Q1',
      fromAddress: 'partner@sandbox.example',
      fromName: null,
      sentAt,
      filename: `${id}.pdf`,
      contentType: 'application/pdf',
      sizeBytes: 1200,
      sha256: 'a'.repeat(64),
      invoiceCandidate: false,
      financeFileId: null,
      createdAt: '2026-12-28T10:00:00.000Z',
    });
    const page = [file('f-1', '2026-12-20T10:00:00.000Z'), file('f-2', '2026-12-19T10:00:00.000Z')];
    expect(nextAttachmentCursor(page, 2)).toEqual({ at: '2026-12-19T10:00:00.000Z', id: 'f-2' });
    expect(nextAttachmentCursor([file('f-3', null)], 1)).toEqual({ at: '2026-12-28T10:00:00.000Z', id: 'f-3' });
    expect(nextAttachmentCursor(page, 50)).toBeUndefined();
    expect(nextAttachmentCursor([], 50)).toBeUndefined();

    const render = (props: Partial<Parameters<typeof MailAttachmentsPanel>[0]>) =>
      renderWithIntl(
        <MailAttachmentsPanel
          items={page}
          search=""
          onSearchChange={() => undefined}
          onOpenThread={() => undefined}
          onDownload={() => undefined}
          onBack={() => undefined}
          onLoadMore={() => undefined}
          onRetry={() => undefined}
          {...props}
        />,
        'vi',
      );
    const more = render({ hasMore: true });
    expect(more).toContain('>2+<');
    expect(more).toContain('Tải thêm tệp');
    const complete = render({});
    expect(complete).toContain('>2<');
    expect(complete).not.toContain('mail-attachments-load-more');
    // A failed next page keeps the files and the button.
    const failedNext = render({ hasMore: true, nextPageFailed: true, error: 'Mất kết nối' });
    expect(failedNext).toContain('f-2.pdf');
    expect(failedNext).toContain('Mất kết nối');
    expect(failedNext).toContain('mail-attachments-load-more');
    expect(failedNext).not.toContain('Thử lại');
    // A failed refresh reloads the listed files, which loading more would leave stale.
    for (const hasMore of [true, false]) {
      const failedRefresh = render({ hasMore, error: 'Mất kết nối' });
      expect(failedRefresh).toContain('Thử lại');
      expect(failedRefresh).not.toContain('mail-attachments-load-more');
    }
    const failedFirst = render({ items: [], error: 'Mất kết nối' });
    expect(failedFirst).toContain('Thử lại');
    expect(failedFirst).not.toContain('mail-attachments-empty');
  });

  it('maps Slice 4c AI triage/summary/action items, attachment financeFileId, Vy draft replies, and cross-app capability gating', () => {
    const triagedThread: MailThreadSummaryView = {
      ...SAMPLE_CONTRACT_THREAD,
      isImportant: true,
      aiCategory: 'invoice',
      aiSummary: 'Khách hàng gửi hóa đơn Q1 cần đối chiếu.',
      aiActionItems: [
        { title: 'Đối chiếu hóa đơn Q1', dueDate: '2026-12-30', ownerHint: 'Kế toán' },
      ],
      aiTainted: true,
    };
    const mappedSummary = mapThreadSummaryToUi(triagedThread);
    expect(mappedSummary.aiCategory).toBe('invoice');
    expect(mappedSummary.aiSummary).toBe('Khách hàng gửi hóa đơn Q1 cần đối chiếu.');
    expect(mappedSummary.aiTainted).toBe(true);
    expect(mappedSummary.aiActionItems).toEqual([
      {
        id: `${triagedThread.id}-ai-action-0`,
        title: 'Đối chiếu hóa đơn Q1',
        dueHint: '2026-12-30',
        assigneeHint: 'Kế toán',
      },
    ]);

    // Unknown AI category strings normalize safely to null.
    expect(mapThreadSummaryToUi({ ...triagedThread, aiCategory: 'unknown_cat' }).aiCategory).toBeNull();

    // Attachment financeFileId is preserved from contract DTO.
    const stampedAttachmentMsg: MailMessageView = {
      ...SAMPLE_CONTRACT_MESSAGE,
      attachments: [
        {
          ...SAMPLE_CONTRACT_MESSAGE.attachments[0]!,
          financeFileId: '66666666-6666-4666-8666-666666666666',
        },
      ],
    };
    const detail = mapThreadDetailToUi(
      { thread: triagedThread, messages: [stampedAttachmentMsg] },
      {},
    );
    expect(detail.messages[0]?.attachments[0]?.financeFileId).toBe(
      '66666666-6666-4666-8666-666666666666',
    );

    // Vy reply draft result maps into author_only tainted composer draft (never auto-sent).
    const aiDraftResult: MailAiDraftReplyResult = {
      draft: {
        message: {
          ...SAMPLE_CONTRACT_MESSAGE,
          id: '77777777-7777-4777-8777-777777777777',
          status: 'draft',
          direction: 'outbound',
          draftVisibility: 'author_only',
          draftVersion: 1,
          draftContentHash: 'c'.repeat(64),
          subject: 'Re: Báo giá Q1',
          bodyText: 'Chào anh/chị, bên mình đã nhận được hóa đơn Q1.',
          tainted: true,
          attachments: [],
        },
        threadId: SAMPLE_CONTRACT_THREAD.id,
        draftVersion: 1,
        draftContentHash: 'c'.repeat(64),
        draftVisibility: 'author_only',
      },
      cautionNote: 'Kiểm tra kỹ số tiền trước khi gửi.',
      aiState: 'used',
      source: 'ai',
      tainted: true,
      draftVisibility: 'author_only',
      humanApprovalRequired: true,
    };
    const composerDraft = mapAiDraftResultToComposer(aiDraftResult, 'reply', 5);
    expect(composerDraft.draftId).toBe('77777777-7777-4777-8777-777777777777');
    expect(composerDraft.visibility).toBe('author_only');
    expect(composerDraft.tainted).toBe(true);
    expect(composerDraft.signatureId).toBeNull();
    expect(composerDraft.cautionNote).toBe('Kiểm tra kỹ số tiền trước khi gửi.');
    expect(composerDraft.draftContentHash).toBe('c'.repeat(64));

    // Vy draft with server-sanitized signature (blank lines stripped) never gets a duplicate signature appended.
    const blankLineSig = buildMailboxSignatures({
      ...SAMPLE_CONTRACT_MAILBOX,
      signatureMarkdown: 'Trân trọng,\n\nPhòng Kinh doanh',
    });
    const vyBodyWithSanitizedSig = 'Chào anh/chị,\n\nTrân trọng,\nPhòng Kinh doanh';
    expect(
      appendSignatureToBody(vyBodyWithSanitizedSig, composerDraft.signatureId, blankLineSig),
    ).toBe(vyBodyWithSanitizedSig);

    // Reopening a saved Vy draft preserves To, Cc, Bcc, inReplyTo, and attachments verbatim.
    const savedVyDraftMsg: MailMessageView = {
      ...SAMPLE_CONTRACT_MESSAGE,
      id: '88888888-8888-4888-8888-888888888888',
      status: 'draft',
      direction: 'outbound',
      inReplyTo: '<msg-1@sandbox.example>',
      toAddresses: [{ email: 'partner@sandbox.example', name: 'Đối tác Mẫu' }],
      ccAddresses: [{ email: 'ketoan@company.test', name: 'Kế toán' }],
      bccAddresses: [{ email: 'audit@company.test', name: 'Kiểm soát' }],
      draftVisibility: 'author_only',
      draftVersion: 2,
      draftContentHash: 'd'.repeat(64),
      tainted: true,
    };
    const detailWithSavedVyDraft = mapThreadDetailToUi(
      { thread: triagedThread, messages: [stampedAttachmentMsg, savedVyDraftMsg] },
      {},
    );
    expect(detailWithSavedVyDraft.aiReplyDraft).toMatchObject({
      id: savedVyDraftMsg.id,
      mode: 'reply_all',
      replyToMessageId: '<msg-1@sandbox.example>',
      to: ['partner@sandbox.example'],
      cc: ['ketoan@company.test'],
      bcc: ['audit@company.test'],
      draftVersion: 2,
      draftContentHash: 'd'.repeat(64),
      visibility: 'author_only',
      tainted: true,
    });
    expect(detailWithSavedVyDraft.aiReplyDraft?.attachments).toHaveLength(1);
    expect(detailWithSavedVyDraft.aiReplyDraft?.attachments?.[0]?.filename).toBe('hoa-don-mau.xml');

    // Stale/in-flight Vy draft guard protects bodyText, attachments, Bcc, extra Cc, and saved drafts.
    const emptyUnsavedReply = {
      ...composerDraft,
      draftId: null,
      to: ['partner@sandbox.example'],
      cc: [],
      bcc: [],
      bodyText: '',
      attachments: [],
    };
    const emptySnapshot = {
      to: ['partner@sandbox.example'],
      cc: [],
      bcc: [],
      subject: emptyUnsavedReply.subject,
      bodyText: '',
      attachmentIds: [],
    };
    expect(
      shouldApplyAiDraftToComposer({
        requestedSessionId: 1,
        currentSessionId: 1,
        requestedThreadId: SAMPLE_CONTRACT_THREAD.id,
        currentThreadId: SAMPLE_CONTRACT_THREAD.id,
        requestedDraftSnapshot: null,
        currentDraft: null,
        generatedTo: ['partner@sandbox.example'],
        generatedCc: [],
      }),
    ).toBe(true);
    expect(
      shouldApplyAiDraftToComposer({
        requestedSessionId: 1,
        currentSessionId: 1,
        requestedThreadId: SAMPLE_CONTRACT_THREAD.id,
        currentThreadId: SAMPLE_CONTRACT_THREAD.id,
        requestedDraftSnapshot: emptySnapshot,
        currentDraft: emptyUnsavedReply,
        generatedTo: ['partner@sandbox.example'],
        generatedCc: [],
      }),
    ).toBe(true);
    // Typing body text during pending request blocks overwrite.
    expect(
      shouldApplyAiDraftToComposer({
        requestedSessionId: 1,
        currentSessionId: 1,
        requestedThreadId: SAMPLE_CONTRACT_THREAD.id,
        currentThreadId: SAMPLE_CONTRACT_THREAD.id,
        requestedDraftSnapshot: emptySnapshot,
        currentDraft: { ...emptyUnsavedReply, bodyText: 'Nội dung người dùng vừa gõ' },
        generatedTo: ['partner@sandbox.example'],
        generatedCc: [],
      }),
    ).toBe(false);
    // Empty body with an attachment blocks overwrite so file is never orphaned.
    expect(
      shouldApplyAiDraftToComposer({
        requestedSessionId: 1,
        currentSessionId: 1,
        requestedThreadId: SAMPLE_CONTRACT_THREAD.id,
        currentThreadId: SAMPLE_CONTRACT_THREAD.id,
        requestedDraftSnapshot: { ...emptySnapshot, attachmentIds: ['att-1'] },
        currentDraft: {
          ...emptyUnsavedReply,
          attachments: [
            { id: 'att-1', filename: 'bao-gia.pdf', sizeBytes: 1024, contentType: 'application/pdf' },
          ],
        },
        generatedTo: ['partner@sandbox.example'],
        generatedCc: [],
      }),
    ).toBe(false);
    // Empty body with user-added Bcc or extra Cc blocks overwrite so recipients are never lost.
    expect(
      shouldApplyAiDraftToComposer({
        requestedSessionId: 1,
        currentSessionId: 1,
        requestedThreadId: SAMPLE_CONTRACT_THREAD.id,
        currentThreadId: SAMPLE_CONTRACT_THREAD.id,
        requestedDraftSnapshot: { ...emptySnapshot, bcc: ['boss@company.test'] },
        currentDraft: { ...emptyUnsavedReply, bcc: ['boss@company.test'] },
        generatedTo: ['partner@sandbox.example'],
        generatedCc: [],
      }),
    ).toBe(false);
    expect(
      shouldApplyAiDraftToComposer({
        requestedSessionId: 1,
        currentSessionId: 1,
        requestedThreadId: SAMPLE_CONTRACT_THREAD.id,
        currentThreadId: SAMPLE_CONTRACT_THREAD.id,
        requestedDraftSnapshot: { ...emptySnapshot, cc: ['ketoan@company.test'] },
        currentDraft: { ...emptyUnsavedReply, cc: ['ketoan@company.test'] },
        generatedTo: ['partner@sandbox.example'],
        generatedCc: [],
      }),
    ).toBe(false);
    // Session change or composer opened while in-flight blocks overwrite.
    expect(
      shouldApplyAiDraftToComposer({
        requestedSessionId: 1,
        currentSessionId: 1,
        requestedThreadId: SAMPLE_CONTRACT_THREAD.id,
        currentThreadId: SAMPLE_CONTRACT_THREAD.id,
        requestedDraftSnapshot: null,
        currentDraft: emptyUnsavedReply,
        generatedTo: ['partner@sandbox.example'],
        generatedCc: [],
      }),
    ).toBe(false);
    expect(
      shouldApplyAiDraftToComposer({
        requestedSessionId: 1,
        currentSessionId: 2,
        requestedThreadId: SAMPLE_CONTRACT_THREAD.id,
        currentThreadId: SAMPLE_CONTRACT_THREAD.id,
        requestedDraftSnapshot: null,
        currentDraft: null,
        generatedTo: ['partner@sandbox.example'],
        generatedCc: [],
      }),
    ).toBe(false);

    // Cross-app capabilities gate cleanly on org modules and caller roles.
    expect(
      resolveMailCrossAppCapabilities({
        orgRole: 'member',
        mailboxRole: 'sender',
        messengerEnabled: true,
        crmEnabled: true,
        financeEnabled: false,
      }),
    ).toEqual({
      canForwardToChat: true,
      canCreateTask: true,
      canLinkCrm: true,
      canSendToFinance: false,
    });
    expect(
      resolveMailCrossAppCapabilities({
        orgRole: 'viewer',
        mailboxRole: 'manager',
        messengerEnabled: true,
        crmEnabled: true,
        financeEnabled: true,
      }),
    ).toEqual({
      canForwardToChat: false,
      canCreateTask: false,
      canLinkCrm: false,
      canSendToFinance: false,
    });
    expect(
      resolveMailCrossAppCapabilities({
        orgRole: 'owner',
        mailboxRole: 'viewer',
        messengerEnabled: true,
        crmEnabled: true,
        financeEnabled: true,
      }),
    ).toEqual({
      canForwardToChat: false,
      canCreateTask: false,
      canLinkCrm: false,
      canSendToFinance: false,
    });

    // MailThreadReader hides all Vy AI triggers when AI is off and surfaces them when AI is on.
    const aiOffHtml = renderToStaticMarkup(
      <MailThreadReader
        thread={detail}
        aiEnabled={false}
        onRequestAiSummary={() => undefined}
        onRequestAiDraft={() => undefined}
      />,
    );
    expect(aiOffHtml).not.toContain('mail-ai-summarize-btn');
    expect(aiOffHtml).not.toContain('mail-reader-ai-draft-btn');
    expect(aiOffHtml).not.toContain('mail-ai-summary-card');
    // The important mark is not an AI control: it shows with AI off too (#14024).
    expect(aiOffHtml).toContain('mail-reader-important');
    expect(aiOffHtml).toContain('Đã gửi sang Tài chính');

    const aiOnHtml = renderToStaticMarkup(
      <MailThreadReader
        thread={detail}
        aiEnabled
        aiSummaryDetail={{
          threadId: detail.id,
          summary: 'Tóm tắt ngắn gọn từ Vy.',
          bullets: ['Đã kèm hóa đơn XML'],
          keyDecisions: ['Chốt báo giá Q1'],
          openQuestions: ['Xác nhận ngày thanh toán?'],
          nextSteps: ['Gửi sang Tài chính'],
          aiState: 'used',
          source: 'ai',
          persisted: true,
        }}
        onRequestAiSummary={() => undefined}
        onRequestAiDraft={() => undefined}
      />,
    );
    expect(aiOnHtml).toContain('mail-ai-summarize-btn');
    expect(aiOnHtml).toContain('mail-reader-ai-draft-btn');
    expect(aiOnHtml).toContain('mail-ai-summary-card');
    expect(aiOnHtml).toContain('mail-reader-important');
    expect(aiOnHtml).toContain('Tóm tắt ngắn gọn từ Vy.');
  });

  it('preserves conflicted, unsaved, and in-flight drafts across mailbox switches (#13661, #13694)', () => {
    const mbA = 'mb-a';
    const mbB = 'mb-b';
    const draft = {
      draftId: 'draft-1',
      threadId: 'thread-1',
      mode: 'reply' as const,
      replyToMessageId: 'msg-1',
      to: ['client@example.test'],
      cc: [],
      bcc: [],
      subject: 'Re: Bao gia',
      bodyText: 'Noi dung chua luu',
      attachments: [],
      signatureId: null,
      draftVersion: 2,
      draftContentHash: 'h1',
      visibility: 'author_only' as const,
    };
    const conflict = { code: 'DRAFT_CONFLICT' as const, message: 'Version mismatch' };
    const replyContext = { threadId: 'thread-1', inReplyTo: '<m1>', referencesIds: ['<m1>'] };
    const parked = new Map<string, ParkedMailDraft>();

    // Active conflict: do not call save, park draft + conflict under mailbox A, show nothing on B.
    const toBConflict = planMailboxSwitchDraftTransition({
      previousMailboxId: mbA,
      nextMailboxId: mbB,
      currentDraft: draft,
      currentConflict: conflict,
      currentReplyContext: replyContext,
      edits: { sessionId: 3, revision: 2, savedRevision: 1 },
      sessionId: 3,
      sendInFlight: false,
      parkedByMailbox: parked,
      nextSaveToken: 1,
    });
    expect(toBConflict.saveDraftOnSwitch).toBe(false);
    expect(toBConflict.parkedToStore).toEqual({
      mailboxId: mbA,
      draft,
      conflict,
      replyContext,
      hasUnsavedEdits: true,
      inFlightSaveToken: null,
      chainToken: 1,
      sendSessionId: null,
      saveError: null,
    });
    expect(toBConflict.restoredDraft).toBeNull();
    parked.set(mbA, toBConflict.parkedToStore!);

    // Switching back to A restores draft, conflict, and reply context.
    const backToA = planMailboxSwitchDraftTransition({
      previousMailboxId: mbB,
      nextMailboxId: mbA,
      currentDraft: null,
      currentConflict: null,
      currentReplyContext: null,
      edits: { sessionId: 4, revision: 0, savedRevision: 0 },
      sessionId: 4,
      sendInFlight: false,
      parkedByMailbox: parked,
      nextSaveToken: 2,
    });
    expect(backToA.parkedToStore).toBeNull();
    expect(backToA.restoredDraft).toEqual(toBConflict.parkedToStore);

    // Unsaved draft without conflict: trigger save AND park with inFlightSaveToken until save succeeds.
    const unsavedSwitch = planMailboxSwitchDraftTransition({
      previousMailboxId: mbA,
      nextMailboxId: mbB,
      currentDraft: draft,
      currentConflict: null,
      currentReplyContext: replyContext,
      edits: { sessionId: 5, revision: 3, savedRevision: 1 },
      sessionId: 5,
      sendInFlight: false,
      parkedByMailbox: new Map(),
      nextSaveToken: 7,
    });
    expect(unsavedSwitch.saveDraftOnSwitch).toBe(true);
    expect(unsavedSwitch.parkedToStore?.inFlightSaveToken).toBe(7);
    expect(unsavedSwitch.parkedToStore?.chainToken).toBe(7);

    // Rapid A->B->A->B keeps the same chainToken so queued saves reuse prior saved draft metadata.
    const secondSwitch = planMailboxSwitchDraftTransition({
      previousMailboxId: mbA,
      nextMailboxId: mbB,
      currentDraft: draft,
      currentConflict: null,
      currentReplyContext: replyContext,
      currentChainToken: unsavedSwitch.parkedToStore?.chainToken,
      edits: { sessionId: 6, revision: 1, savedRevision: 0 },
      sessionId: 6,
      sendInFlight: false,
      parkedByMailbox: new Map(),
      nextSaveToken: 10,
    });
    expect(secondSwitch.parkedToStore?.inFlightSaveToken).toBe(10);
    expect(secondSwitch.parkedToStore?.chainToken).toBe(7);

    // Clean already-saved draft: neither save nor park.
    const cleanSwitch = planMailboxSwitchDraftTransition({
      previousMailboxId: mbA,
      nextMailboxId: mbB,
      currentDraft: draft,
      currentConflict: null,
      currentReplyContext: replyContext,
      edits: { sessionId: 5, revision: 2, savedRevision: 2 },
      sessionId: 5,
      sendInFlight: false,
      parkedByMailbox: new Map(),
      nextSaveToken: 8,
    });
    expect(cleanSwitch.saveDraftOnSwitch).toBe(false);
    expect(cleanSwitch.parkedToStore).toBeNull();

    // In-flight send: park with original sendSessionId without firing a duplicate save; re-parking keeps that sendSessionId.
    const sendSwitch = planMailboxSwitchDraftTransition({
      previousMailboxId: mbA,
      nextMailboxId: mbB,
      currentDraft: draft,
      currentConflict: null,
      currentReplyContext: replyContext,
      edits: { sessionId: 6, revision: 1, savedRevision: 1 },
      sessionId: 6,
      sendInFlight: true,
      sendSessionId: 6,
      parkedByMailbox: new Map(),
      nextSaveToken: 9,
    });
    expect(sendSwitch.saveDraftOnSwitch).toBe(false);
    expect(sendSwitch.parkedToStore?.inFlightSaveToken).toBe(9);
    expect(sendSwitch.parkedToStore?.sendSessionId).toBe(6);

    const sendRepark = planMailboxSwitchDraftTransition({
      previousMailboxId: mbA,
      nextMailboxId: mbB,
      currentDraft: draft,
      currentConflict: null,
      currentReplyContext: replyContext,
      currentChainToken: sendSwitch.parkedToStore?.chainToken,
      edits: { sessionId: 8, revision: 1, savedRevision: 0 },
      sessionId: 8,
      sendInFlight: true,
      sendSessionId: 6,
      parkedByMailbox: new Map(),
      nextSaveToken: 11,
    });
    expect(sendRepark.saveDraftOnSwitch).toBe(false);
    expect(sendRepark.parkedToStore?.inFlightSaveToken).toBe(11);
    expect(sendRepark.parkedToStore?.sendSessionId).toBe(6);
    expect(sendRepark.parkedToStore?.chainToken).toBe(9);

    // Writing on mailbox B while mailbox A is still sending takes the normal save path (sendInFlight: false).
    const otherMailboxDraft = planMailboxSwitchDraftTransition({
      previousMailboxId: mbB,
      nextMailboxId: mbA,
      currentDraft: draft,
      currentConflict: null,
      currentReplyContext: replyContext,
      edits: { sessionId: 7, revision: 2, savedRevision: 0 },
      sessionId: 7,
      sendInFlight: false,
      sendSessionId: null,
      parkedByMailbox: new Map([[mbA, sendSwitch.parkedToStore!]]),
      nextSaveToken: 12,
    });
    expect(otherMailboxDraft.saveDraftOnSwitch).toBe(true);
    expect(otherMailboxDraft.parkedToStore?.sendSessionId).toBeNull();
    expect(otherMailboxDraft.restoredDraft?.sendSessionId).toBe(6);

    // Remove during first-switch in-flight upload: allocated chainToken carries removal into switch-save.
    const existingAtt = { id: 'a1', filename: 'old.pdf', sizeBytes: 10, contentType: 'application/pdf', sha256: 's1', storageKey: 'k1' };
    const uploadedAtt = { id: 'a2', filename: 'new.pdf', sizeBytes: 20, contentType: 'application/pdf', sha256: 's2', storageKey: 'k2' };
    const removedAtt = { id: 'a3', filename: 'gone.pdf', sizeBytes: 30, contentType: 'application/pdf', sha256: 's3', storageKey: 'k3' };
    const removeChainSwitch = planMailboxSwitchDraftTransition({
      previousMailboxId: mbA,
      nextMailboxId: mbB,
      currentDraft: { ...draft, attachments: [existingAtt] },
      currentConflict: null,
      currentReplyContext: replyContext,
      currentChainToken: 42,
      edits: { sessionId: 9, revision: 2, savedRevision: 1 },
      sessionId: 9,
      sendInFlight: false,
      parkedByMailbox: new Map(),
      nextSaveToken: 43,
    });
    expect(removeChainSwitch.parkedToStore?.chainToken).toBe(42);
    expect(mergeSavedAttachments([existingAtt], [existingAtt, uploadedAtt, removedAtt], new Set(['a3', 's3:k3']))).toEqual([
      existingAtt,
      uploadedAtt,
    ]);
    // Aborted send after switch: merge newly uploaded attachments recorded under the send session while respecting removals.
    expect(mergeSavedAttachments([], [uploadedAtt, removedAtt], new Set(['a3', 's3:k3']))).toEqual([uploadedAtt]);
  });

  it('resolves reader folder kind from real thread_folder ids and releases held unread on Back (#13694)', () => {
    const folders = [
      { id: 'f-inbox', kind: 'inbox' as const },
      { id: 'f-sent', kind: 'sent' as const },
      { id: 'f-archive', kind: 'archive' as const },
      { id: 'f-spam', kind: 'spam' as const },
      { id: 'f-trash', kind: 'trash' as const },
      { id: 'f-drafts', kind: 'drafts' as const },
    ];
    expect(resolveThreadFolderKind(['f-sent', 'f-archive'], folders, 'inbox')).toBe('archive');
    expect(resolveThreadFolderKind(['f-trash'], folders, 'inbox')).toBe('trash');
    expect(resolveThreadFolderKind(['f-spam'], folders, 'inbox')).toBe('spam');
    expect(resolveThreadFolderKind(['f-drafts'], folders, 'inbox')).toBe('drafts');
    // Multi-folder thread viewed from Inbox must stay in Inbox (never show Restore / hide Trash or Spam).
    expect(resolveThreadFolderKind(['f-trash', 'f-inbox'], folders, 'inbox')).toBe('inbox');
    expect(resolveThreadFolderKind(['f-spam', 'f-inbox'], folders, 'inbox')).toBe('inbox');
    expect(resolveThreadFolderKind(['f-trash', 'f-inbox'], folders, 'trash')).toBe('trash');
    expect(resolveThreadFolderKind(undefined, folders, 'inbox')).toBe('inbox');
    expect(resolveThreadFolderKind([], folders, 'inbox')).toBe('inbox');

    // Saved attachments uploaded during A->B->A merge into the restored draft without re-adding removed files.
    const existingAtt = { id: 'a1', filename: 'old.pdf', sizeBytes: 10, contentType: 'application/pdf', sha256: 's1', storageKey: 'k1' };
    const uploadedAtt = { id: 'a2', filename: 'new.pdf', sizeBytes: 20, contentType: 'application/pdf', sha256: 's2', storageKey: 'k2' };
    const removedAtt = { id: 'a3', filename: 'gone.pdf', sizeBytes: 30, contentType: 'application/pdf', sha256: 's3', storageKey: 'k3' };
    expect(mergeSavedAttachments([existingAtt], [existingAtt, uploadedAtt, removedAtt], new Set(['s3:k3']))).toEqual([
      existingAtt,
      uploadedAtt,
    ]);
    expect(mergeSavedAttachments([existingAtt], [uploadedAtt], new Set(['a2']))).toEqual([existingAtt]);
    // Fast A->B->A->B: save 2 omits removed X while save 1 recorded a newer version still holding X.
    expect(mergeSavedAttachments([existingAtt], [existingAtt, removedAtt], new Set(['a3', 's3:k3']))).toEqual([
      existingAtt,
    ]);

    const mapped = mapThreadDetailToUi(
      {
        thread: SAMPLE_CONTRACT_THREAD,
        messages: [SAMPLE_CONTRACT_MESSAGE],
        folderIds: ['f-archive', 'f-sent'],
      },
      {},
    );
    expect(mapped.folderIds).toEqual(['f-archive', 'f-sent']);

    // Phone close-to-list keeps thread held; navigating Back into it releases.
    expect(
      threadIdToReleaseFromHeldUnread({
        prevSearchThread: 'th-1',
        nextSearchThread: undefined,
        prevActiveThreadId: 'th-1',
        nextActiveThreadId: 'th-1',
        wideLayout: false,
        isHistoryPop: false,
      }),
    ).toBeNull();
    expect(
      threadIdToReleaseFromHeldUnread({
        prevSearchThread: undefined,
        nextSearchThread: 'th-1',
        prevActiveThreadId: null,
        nextActiveThreadId: 'th-1',
        wideLayout: false,
        isHistoryPop: true,
      }),
    ).toBe('th-1');
    // App-driven URL write (e.g. changing quick filter while replying) must not release a held-unread thread.
    expect(
      threadIdToReleaseFromHeldUnread({
        prevSearchThread: undefined,
        nextSearchThread: 'th-1',
        prevActiveThreadId: 'th-1',
        nextActiveThreadId: 'th-1',
        wideLayout: true,
        isHistoryPop: false,
      }),
    ).toBeNull();
    // Desktop Back from th-2 to unfiltered default th-1 releases th-1; app-driven close (archiving th-2) keeps th-1 held.
    expect(
      threadIdToReleaseFromHeldUnread({
        prevSearchThread: 'th-2',
        nextSearchThread: undefined,
        prevActiveThreadId: 'th-2',
        nextActiveThreadId: 'th-1',
        wideLayout: true,
        isHistoryPop: true,
      }),
    ).toBe('th-1');
    expect(
      threadIdToReleaseFromHeldUnread({
        prevSearchThread: 'th-2',
        nextSearchThread: undefined,
        prevActiveThreadId: 'th-2',
        nextActiveThreadId: 'th-1',
        wideLayout: true,
        isHistoryPop: false,
      }),
    ).toBeNull();
    expect(
      threadIdToReleaseFromHeldUnread({
        prevSearchThread: 'th-1',
        nextSearchThread: 'th-1',
        prevActiveThreadId: 'th-1',
        nextActiveThreadId: 'th-1',
        wideLayout: true,
        isHistoryPop: true,
      }),
    ).toBeNull();
  });

  it('enforces SPDX, zero em dashes, zero dangerouslySetInnerHTML, and strict Vy-only boundary across new mail routes', () => {
    const routeFiles = [
      fileURLToPath(new URL('../src/routes/mail.tsx', import.meta.url)),
      fileURLToPath(new URL('../src/routes/mail-oauth.tsx', import.meta.url)),
      fileURLToPath(new URL('../src/components/mail/mail-mappers.ts', import.meta.url)),
      fileURLToPath(new URL('../src/components/mail/mail-settings-dialog.tsx', import.meta.url)),
      fileURLToPath(new URL('../src/components/mail/mail-attachments-panel.tsx', import.meta.url)),
      fileURLToPath(new URL('../src/components/mail/mail-cross-app-dialogs.tsx', import.meta.url)),
    ];
    for (const filePath of routeFiles) {
      const source = readFileSync(filePath, 'utf8');
      expect(source, filePath).toContain('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(source, filePath).not.toMatch(/dangerouslySetInnerHTML/);
      expect(source, filePath).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)\b/i);
      expect(source, filePath).not.toMatch(/[\u2014\u2013]/);
    }
  });

  it('reconciles client-held rows on move and draft discard without dropping whole-mailbox search results (#13972)', () => {
    const folders: Pick<MailFolderView, 'id' | 'kind'>[] = [
      { id: 'f-inbox', kind: 'inbox' },
      { id: 'f-sent', kind: 'sent' },
      { id: 'f-drafts', kind: 'drafts' },
      { id: 'f-archive', kind: 'archive' },
      { id: 'f-spam', kind: 'spam' },
      { id: 'f-trash', kind: 'trash' },
    ];
    expect(reconcileMovedThreadFolderIds(['f-inbox', 'f-sent'], folders, 'archive')).toEqual(['f-sent', 'f-archive']);
    expect(reconcileMovedThreadFolderIds(['f-inbox', 'f-trash'], folders, 'inbox')).toEqual(['f-inbox']);
    expect(reconcileMovedThreadFolderIds(undefined, folders, 'archive')).toBeUndefined();

    const row: MailThreadSummaryView = {
      ...SAMPLE_CONTRACT_THREAD,
      id: 't-paged',
      folderIds: ['f-inbox', 'f-sent'],
    };
    const { folderIds: _ignoredFolderIds, ...movedBase } = row;
    const moved: MailThreadSummaryView = { ...movedBase, subject: 'Báo giá Q1 (đã lưu trữ)' };
    const keptInAllMail = reconcileMovedHeldThreads({
      threads: [row],
      movedById: new Map([[row.id, moved]]),
      folders,
      targetFolderKind: 'archive',
      staysInView: true,
    });
    expect(keptInAllMail).toHaveLength(1);
    expect(keptInAllMail[0]?.subject).toBe('Báo giá Q1 (đã lưu trữ)');
    expect(keptInAllMail[0]?.folderIds).toEqual(['f-sent', 'f-archive']);

    expect(
      reconcileMovedHeldThreads({
        threads: [row],
        movedById: new Map([[row.id, moved]]),
        folders,
        targetFolderKind: 'trash',
        staysInView: false,
      }),
    ).toEqual([]);

    const withDraft: MailThreadSummaryView = { ...row, id: 't-draft', folderIds: ['f-inbox', 'f-drafts'] };
    const keptAfterDiscardInSearch = reconcileDiscardedDraftHeldThreads({
      threads: [withDraft],
      result: { threadId: 't-draft', threadEmptied: false, stillInDrafts: false },
      folders,
      searchesMailbox: true,
      activeFolderKind: 'drafts',
    });
    expect(keptAfterDiscardInSearch).toHaveLength(1);
    expect(keptAfterDiscardInSearch[0]?.folderIds).toEqual(['f-inbox']);

    expect(
      reconcileDiscardedDraftHeldThreads({
        threads: [withDraft],
        result: { threadId: 't-draft', threadEmptied: false, stillInDrafts: false },
        folders,
        searchesMailbox: false,
        activeFolderKind: 'drafts',
      }),
    ).toEqual([]);

    expect(
      reconcileDiscardedDraftHeldThreads({
        threads: [withDraft],
        result: { threadId: 't-draft', threadEmptied: true, stillInDrafts: false },
        folders,
        searchesMailbox: true,
        activeFolderKind: 'drafts',
      }),
    ).toEqual([]);
  });
});

describe('MailPage whole-mailbox search route behavior (#13972)', () => {
  const FOLDERS: MailFolderView[] = [
    { ...SAMPLE_CONTRACT_FOLDER, id: 'f-inbox', kind: 'inbox', name: 'Inbox', providerFolderId: 'INBOX', sortOrder: 10 },
    { ...SAMPLE_CONTRACT_FOLDER, id: 'f-sent', kind: 'sent', name: 'Sent', providerFolderId: 'SENT', sortOrder: 20 },
    { ...SAMPLE_CONTRACT_FOLDER, id: 'f-drafts', kind: 'drafts', name: 'Drafts', providerFolderId: 'DRAFTS', sortOrder: 30 },
    { ...SAMPLE_CONTRACT_FOLDER, id: 'f-archive', kind: 'archive', name: 'Archive', providerFolderId: 'ARCHIVE', sortOrder: 40 },
    { ...SAMPLE_CONTRACT_FOLDER, id: 'f-spam', kind: 'spam', name: 'Spam', providerFolderId: 'SPAM', sortOrder: 50 },
    { ...SAMPLE_CONTRACT_FOLDER, id: 'f-trash', kind: 'trash', name: 'Trash', providerFolderId: 'TRASH', sortOrder: 60 },
  ];

  const makeThread = (id: string, subject: string, folderIds: string[], hour: string): MailThreadSummaryView => ({
    ...SAMPLE_CONTRACT_THREAD,
    id,
    subject,
    folderIds,
    lastMessageAt: `2026-12-28T${hour}:00:00.000Z`,
  });

  const T1 = makeThread('t-1', 'Báo giá 1', ['f-inbox'], '12');
  const T2 = makeThread('t-2', 'Báo giá 2', ['f-inbox', 'f-drafts'], '11');

  let activeHarness: ReturnType<typeof createScopedDomHarness> | null = null;
  let originalMatchMedia: unknown;

  const flush = async (ms = 20) => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
  };

  beforeEach(() => {
    routeMockState.slug = 'acme';
    routeMockState.search = {};
    routeMockState.navigate.mockReset();
    routeMockState.back.mockReset();
    apiMockState.threadListCalls = [];
    apiMockState.threadMoveCalls = [];
    apiMockState.draftDiscardCalls = [];
    apiMockState.threadListHandler = () => ({ items: [], nextCursor: null });
    apiMockState.threadGetHandler = () => null;
    apiMockState.threadMoveHandler = () => {
      throw new Error('threadMoveHandler not configured');
    };
    apiMockState.draftDiscardHandler = () => {
      throw new Error('draftDiscardHandler not configured');
    };
    apiMockState.mailboxes = [SAMPLE_CONTRACT_MAILBOX];
    apiMockState.folders = FOLDERS;
    workspaceCapture.latest = null;
    mockQueryClient.clear();
  });

  const mountRoute = async (initialSearch: Record<string, unknown> = {}) => {
    routeMockState.search = { ...initialSearch };

    originalMatchMedia = (globalThis as Record<string, unknown>).matchMedia;
    (globalThis as Record<string, unknown>).matchMedia = () => ({
      matches: true,
      media: '(min-width: 1024px)',
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    });

    activeHarness = createScopedDomHarness();
    const body = activeHarness.installScopedDom();
    const mountEl = new FakeDomNode(1, 'div');
    body.appendChild(mountEl);
    const root = createRoot(mountEl as unknown as Element);
    activeHarness.setMountedRoot(root);

    const rerender = async () => {
      await act(async () => {
        root.render(
          <QueryClientProvider client={mockQueryClient}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <MailPage />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      await flush(30);
    };

    await rerender();
    return { body, rerender };
  };

  afterEach(async () => {
    if (activeHarness) {
      await activeHarness.teardownScopedDom();
      activeHarness = null;
    }
    if (originalMatchMedia === undefined) {
      delete (globalThis as Record<string, unknown>).matchMedia;
    } else {
      (globalThis as Record<string, unknown>).matchMedia = originalMatchMedia;
    }
    mockQueryClient.clear();
  });

  it('never opens a result by itself when searching', async () => {
    apiMockState.threadListHandler = () => ({ items: [T1], nextCursor: null });
    await mountRoute();
    expect(workspaceCapture.latest?.selectedThreadId).toBe('t-1');

    await act(async () => {
      workspaceCapture.latest!.onSearchChange!('bao gia');
    });
    await flush(320);

    expect(workspaceCapture.latest?.searchScope).toBe('mailbox');
    expect(workspaceCapture.latest?.selectedThreadId).toBeNull();
    expect(apiMockState.threadListCalls.at(-1)).toMatchObject({ folder: 'all_mail', search: 'bao gia' });

    await act(async () => {
      workspaceCapture.latest!.onSearchScopeChange?.('folder');
    });
    await flush(40);

    expect(workspaceCapture.latest?.searchScope).toBe('folder');
    expect(workspaceCapture.latest?.selectedThreadId).toBeNull();
    expect(apiMockState.threadListCalls.at(-1)).toMatchObject({ folderId: 'f-inbox', search: 'bao gia' });
  });

  it('narrows an active whole-mailbox search to the folder clicked by the user', async () => {
    apiMockState.threadListHandler = () => ({ items: [T1], nextCursor: null });
    const { rerender } = await mountRoute();

    await act(async () => {
      workspaceCapture.latest!.onSearchChange!('bao gia');
    });
    await flush(320);
    expect(workspaceCapture.latest?.searchScope).toBe('mailbox');

    await act(async () => {
      workspaceCapture.latest!.onSelectFolder!('f-archive');
    });
    await rerender();

    expect(routeMockState.search.folder).toBe('f-archive');
    expect(workspaceCapture.latest?.searchScope).toBe('folder');
    expect(apiMockState.threadListCalls.at(-1)).toMatchObject({ folderId: 'f-archive', search: 'bao gia' });
  });

  it('keeps the open conversation when starting a search or changing scope during a reply', async () => {
    apiMockState.threadListHandler = () => ({ items: [T1], nextCursor: null });
    apiMockState.threadGetHandler = (threadId) => ({
      thread: T1,
      messages: [{ ...SAMPLE_CONTRACT_MESSAGE, threadId }],
      folderIds: ['f-inbox'],
    });
    const { rerender } = await mountRoute();
    expect(workspaceCapture.latest?.selectedThreadId).toBe('t-1');

    await act(async () => {
      workspaceCapture.latest!.onComposerDraftChange!({
        draftId: null,
        threadId: 't-1',
        mode: 'reply',
        replyToMessageId: SAMPLE_CONTRACT_MESSAGE.id,
        to: ['partner@sandbox.example'],
        cc: [],
        bcc: [],
        subject: 'Re: Báo giá 1',
        bodyText: 'Đang trả lời',
        attachments: [],
        signatureId: null,
        draftVersion: 1,
        draftContentHash: '',
        visibility: 'author_only',
      });
    });
    await flush(20);

    await act(async () => {
      workspaceCapture.latest!.onSearchChange!('bao gia');
    });
    await rerender();
    await flush(320);

    expect(routeMockState.search.thread).toBe('t-1');
    expect(workspaceCapture.latest?.selectedThreadId).toBe('t-1');

    await act(async () => {
      workspaceCapture.latest!.onSearchScopeChange?.('folder');
    });
    await rerender();

    expect(routeMockState.search.thread).toBe('t-1');
    expect(workspaceCapture.latest?.selectedThreadId).toBe('t-1');
  });

  it('keeps a paged whole-mailbox result visible after archiving and removes it after trashing', async () => {
    const cursor = { lastMessageAt: T1.lastMessageAt, id: T1.id };
    apiMockState.threadListHandler = (input) =>
      input.cursor ? { items: [T2], nextCursor: null } : { items: [T1], nextCursor: cursor };
    apiMockState.threadMoveHandler = (input) => {
      const id = String(input.threadId);
      const { folderIds: _ignoredFolderIds, ...movedBase } = id === 't-2' ? T2 : T1;
      return movedBase;
    };

    await mountRoute();
    await act(async () => {
      workspaceCapture.latest!.onSearchChange!('bao gia');
    });
    await flush(320);

    await act(async () => {
      workspaceCapture.latest!.onLoadMoreThreads?.();
    });
    await flush(40);
    expect(workspaceCapture.latest?.threads.map((item) => item.id)).toEqual(['t-1', 't-2']);

    await act(async () => {
      workspaceCapture.latest!.onArchiveThreads?.(['t-2']);
    });
    await flush(40);

    const afterArchive = workspaceCapture.latest?.threads.find((item) => item.id === 't-2');
    expect(afterArchive).toBeDefined();
    expect(afterArchive?.folderIds).toEqual(['f-drafts', 'f-archive']);

    await act(async () => {
      workspaceCapture.latest!.onTrashThreads?.(['t-2']);
    });
    await flush(40);

    expect(workspaceCapture.latest?.threads.find((item) => item.id === 't-2')).toBeUndefined();
  });

  it('keeps a paged non-empty whole-mailbox result visible after discarding a draft with Drafts open', async () => {
    const draftMsg: MailMessageView = {
      ...SAMPLE_CONTRACT_MESSAGE,
      id: 'd-2',
      threadId: 't-2',
      folderId: 'f-drafts',
      status: 'draft',
      draftVersion: 2,
      draftContentHash: 'e'.repeat(64),
    };
    const cursor = { lastMessageAt: T1.lastMessageAt, id: T1.id };
    apiMockState.threadListHandler = (input) =>
      input.cursor ? { items: [T2], nextCursor: null } : { items: [T1], nextCursor: cursor };
    apiMockState.threadGetHandler = () => ({
      thread: T2,
      messages: [SAMPLE_CONTRACT_MESSAGE, draftMsg],
      folderIds: ['f-inbox', 'f-drafts'],
    });
    apiMockState.draftDiscardHandler = () => ({
      messageId: 'd-2',
      threadId: 't-2',
      threadEmptied: false,
      stillInDrafts: false,
    });

    const { body } = await mountRoute({ folder: 'f-drafts', thread: 't-2' });
    await act(async () => {
      workspaceCapture.latest!.onSearchChange!('bao gia');
    });
    await flush(320);

    await act(async () => {
      workspaceCapture.latest!.onLoadMoreThreads?.();
    });
    await flush(40);
    expect(workspaceCapture.latest?.threads.map((item) => item.id)).toEqual(['t-1', 't-2']);

    await act(async () => {
      workspaceCapture.latest!.onDiscardDraft?.('d-2');
    });
    await flush(20);

    const confirmBtn = body.querySelector('[data-testid="mail-discard-confirm-btn"]');
    expect(confirmBtn).not.toBeNull();
    await act(async () => {
      confirmBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    await flush(40);

    const afterDiscard = workspaceCapture.latest?.threads.find((item) => item.id === 't-2');
    expect(afterDiscard).toBeDefined();
    expect(afterDiscard?.folderIds).toEqual(['f-inbox']);
  });

  it('closes and drops a trashed thread even when the quick filter changes while the move is in flight', async () => {
    let resolveMove: ((row: MailThreadSummaryView) => void) | undefined;
    let trashed = false;
    apiMockState.threadListHandler = () => ({ items: trashed ? [] : [T1], nextCursor: null });
    apiMockState.threadMoveHandler = () =>
      new Promise<MailThreadSummaryView>((resolve) => {
        resolveMove = resolve;
      });

    const { rerender } = await mountRoute({ thread: 't-1' });
    expect(workspaceCapture.latest?.selectedThreadId).toBe('t-1');

    await act(async () => {
      workspaceCapture.latest!.onTrashThreads?.(['t-1']);
      workspaceCapture.latest!.onQuickFilterChange?.('unread');
    });
    await rerender();
    expect(routeMockState.search.filter).toBe('unread');
    expect(routeMockState.search.thread).toBe('t-1');

    const { folderIds: _ignoredFolderIds, ...movedBase } = T1;
    await act(async () => {
      trashed = true;
      resolveMove!(movedBase);
    });
    await flush(40);
    await rerender();

    expect(routeMockState.search.thread).toBeUndefined();
    expect(workspaceCapture.latest?.threads.find((item) => item.id === 't-1')).toBeUndefined();
  });

  it('fetches folders when archiving a paged whole-mailbox row to a lazily created Archive folder', async () => {
    const cursor = { lastMessageAt: T1.lastMessageAt, id: T1.id };
    apiMockState.folders = FOLDERS.filter((f) => f.kind !== 'archive');
    apiMockState.threadListHandler = (input) =>
      input.cursor ? { items: [T2], nextCursor: null } : { items: [T1], nextCursor: cursor };
    apiMockState.threadMoveHandler = () => {
      // Simulate server creating the missing Archive folder during mail.thread.move.
      apiMockState.folders = FOLDERS;
      const { folderIds: _ignoredFolderIds, ...movedBase } = T2;
      return movedBase;
    };

    await mountRoute();
    await act(async () => {
      workspaceCapture.latest!.onSearchChange!('bao gia');
    });
    await flush(320);

    await act(async () => {
      workspaceCapture.latest!.onLoadMoreThreads?.();
    });
    await flush(40);

    await act(async () => {
      workspaceCapture.latest!.onArchiveThreads?.(['t-2']);
    });
    await flush(60);

    const afterArchive = workspaceCapture.latest?.threads.find((item) => item.id === 't-2');
    expect(afterArchive).toBeDefined();
    expect(afterArchive?.folderIds).toEqual(['f-drafts', 'f-archive']);
  });
});
