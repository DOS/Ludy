// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for Wave 36B Slice 2 (#11178):
// Client Portal Omnichannel Notifications, Approval-Reminder Queue, Compose Dialog (with aiDraftSlot),
// Manual Zalo Copy & Open (ADR-0062 non-persistence), and BYO Zalo ZNS Settings + PDPL Consent UI.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PORTAL_ZNS_CONSENT_VERSION,
  type PortalMessagingSettings,
  type PortalNotificationItem,
  type PortalNotificationListResult,
  type PortalNotificationRecipient,
  type PortalNotificationRecipientsResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const rpcControls = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  currentOrg: 'demo-org' as string | null,
  toastCalls: [] as Array<{ message: unknown; kind: string | undefined }>,
  copiedTexts: [] as string[],
  openedWindows: [] as Array<{ url: string; target?: string | undefined; features?: string | undefined }>,
  createAndSendCalls: [] as Array<Record<string, unknown>>,
  approveSendCalls: [] as Array<Record<string, unknown>>,
  dismissCalls: [] as Array<Record<string, unknown>>,
  settingsSetCalls: [] as Array<Record<string, unknown>>,
  consentConfirmCalls: [] as Array<Record<string, unknown>>,
  consentRevokeCalls: [] as Array<Record<string, unknown>>,
  nextSettingsSetError: null as unknown,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: unknown, kind?: string) => {
    rpcControls.toastCalls.push({ message, kind });
  },
}));

vi.mock('../src/lib/minutes-link.ts', () => ({
  copyText: async (text: string) => {
    rpcControls.copiedTexts.push(text);
    return true;
  },
}));

vi.mock('../src/lib/http-fetch.ts', () => ({
  getCurrentOrg: () => rpcControls.currentOrg,
  setCurrentOrg: (slug: string | null) => {
    rpcControls.currentOrg = slug;
  },
}));

vi.mock('../src/components/two-factor.tsx', () => ({
  StepUpPrompt: ({
    action,
    onVerified,
    onCancel,
  }: {
    action: string;
    onVerified: () => void;
    onCancel: () => void;
  }) =>
    createElement(
      'div',
      { 'data-testid': 'mock-step-up-prompt' },
      createElement('p', null, action),
      createElement(
        'button',
        { type: 'button', 'data-testid': 'mock-step-up-verify-btn', onClick: onVerified },
        'Verify MFA',
      ),
      createElement(
        'button',
        { type: 'button', 'data-testid': 'mock-step-up-cancel-btn', onClick: onCancel },
        'Cancel MFA',
      ),
    ),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcControls.queryClient = new QC({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  const makeProxy = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop: string) {
        if (prop === 'queryOptions') {
          return ({ input }: { input?: unknown } = {}) => ({
            queryKey: ['orpc', ...path, input ?? {}],
            queryFn: async () => undefined,
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => {
            const fullPath = path.join('.');
            if (fullPath === 'projects.portal.notifications.createAndSend') {
              return {
                ...opts,
                mutationFn: async (input: Record<string, unknown>) => {
                  rpcControls.createAndSendCalls.push(input);
                  return {
                    notification: makeNotification({
                      channel: (input.channel as PortalNotificationItem['channel']) ?? 'email',
                      status: input.channel === 'zalo_manual' ? 'sent' : 'queued',
                      tainted: Boolean(input.tainted),
                    }),
                    queuedZns: input.channel === 'zns',
                    suppressed: false,
                  };
                },
              };
            }
            if (fullPath === 'projects.portal.notifications.approveSend') {
              return {
                ...opts,
                mutationFn: async (input: Record<string, unknown>) => {
                  rpcControls.approveSendCalls.push(input);
                  return {
                    notification: makeNotification({
                      id: String(input.notificationId ?? NOTIF_1),
                      channel: (input.channel as PortalNotificationItem['channel']) ?? 'email',
                      status: input.channel === 'zalo_manual' ? 'sent' : 'queued',
                    }),
                    queuedZns: input.channel === 'zns',
                    suppressed: false,
                  };
                },
              };
            }
            if (fullPath === 'projects.portal.notifications.dismiss') {
              return {
                ...opts,
                mutationFn: async (input: Record<string, unknown>) => {
                  rpcControls.dismissCalls.push(input);
                  return {
                    notification: makeNotification({
                      id: String(input.notificationId ?? NOTIF_1),
                      status: 'dismissed',
                    }),
                  };
                },
              };
            }
            if (fullPath === 'projects.portal.messagingSettings.set') {
              return {
                ...opts,
                mutationFn: async (input: Record<string, unknown>) => {
                  rpcControls.settingsSetCalls.push(input);
                  if (rpcControls.nextSettingsSetError) {
                    const err = rpcControls.nextSettingsSetError;
                    rpcControls.nextSettingsSetError = null;
                    throw err;
                  }
                  return { settings: makeSettings() };
                },
              };
            }
            if (fullPath === 'projects.portal.znsConsent.confirm') {
              return {
                ...opts,
                mutationFn: async (input: Record<string, unknown>) => {
                  rpcControls.consentConfirmCalls.push(input);
                  return {
                    id: CONSENT_1,
                    partyId: String(input.partyId ?? PARTY_1),
                    phoneLast3: '678',
                    consentVersion: String(input.consentVersion ?? PORTAL_ZNS_CONSENT_VERSION),
                    confirmedAt: '2026-12-21T10:00:00.000Z',
                    revokedAt: null,
                  };
                },
              };
            }
            if (fullPath === 'projects.portal.znsConsent.revoke') {
              return {
                ...opts,
                mutationFn: async (input: Record<string, unknown>) => {
                  rpcControls.consentRevokeCalls.push(input);
                  return {
                    id: CONSENT_1,
                    partyId: String(input.partyId ?? PARTY_1),
                    phoneLast3: '678',
                    consentVersion: PORTAL_ZNS_CONSENT_VERSION,
                    confirmedAt: '2026-12-21T10:00:00.000Z',
                    revokedAt: '2026-12-21T11:00:00.000Z',
                  };
                },
              };
            }
            return {
              ...opts,
              mutationFn: async () => undefined,
            };
          };
        }
        if (prop === 'key') {
          return () => ['orpc', ...path];
        }
        return makeProxy([...path, prop]);
      },
      apply() {
        return Promise.resolve(undefined);
      },
    });

  return {
    client: makeProxy([]),
    orpc: makeProxy([]),
    queryClient: rpcControls.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: (e: unknown) =>
      typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'STEP_UP_REQUIRED',
  };
});

vi.mock('@ludy/ui/components/dialog', () => {
  const wrap =
    (tag: 'div' | 'h2' | 'p') =>
    ({ children, closeLabel: _c, variant: _v, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
      createElement(tag, rest, children);
  return {
    Dialog: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
      open === false ? null : createElement('div', { 'data-mock-dialog': 'true' }, children),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

vi.mock('@ludy/ui/components/tooltip', () => ({
  TooltipProvider: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  Tooltip: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  TooltipTrigger: ({ children, render }: { children?: ReactNode; render?: ReactNode }) =>
    render ?? children ?? null,
  TooltipContent: ({ children, ...rest }: { children?: ReactNode } & Record<string, unknown>) =>
    createElement('span', { role: 'tooltip', ...rest }, children),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  buildStructuredZnsPreviewParams,
  buildZaloMeDeepLink,
  capturePortalNotificationContext,
  computeZnsSpendPercent,
  defaultPortalNotificationDraft,
  extractPortalReminderItemTitle,
  formatManualZaloClipboardText,
  isPortalNotificationContextCurrent,
  isValidVndDecimalInput,
  isValidZnsTemplateIdInput,
  portalNotificationErrorHintKey,
  portalNotificationStatusBadgeVariant,
  resolvePortalZnsReadiness,
  sanitizeOptionalPortalUrl,
} = await import('../src/lib/project-portal-notifications.ts');
const { PortalNotificationsPanel } = await import('../src/components/projects/portal-notifications-panel.tsx');
const { PortalNotificationComposeDialog } = await import(
  '../src/components/projects/portal-notification-compose-dialog.tsx'
);
const { PortalZnsSettingsDialog } = await import('../src/components/projects/portal-zns-settings-dialog.tsx');

const PROJECT_1 = '00000000-0000-4000-8000-000000000011';
const LINK_1 = '00000000-0000-4000-8000-000000000101';
const PARTY_1 = '00000000-0000-4000-8000-000000000201';
const PARTY_2 = '00000000-0000-4000-8000-000000000202';
const TARGET_1 = '00000000-0000-4000-8000-000000000301';
const NOTIF_1 = '00000000-0000-4000-8000-000000000401';
const NOTIF_2 = '00000000-0000-4000-8000-000000000402';
const CONN_1 = '00000000-0000-4000-8000-000000000501';
const CONSENT_1 = '00000000-0000-4000-8000-000000000601';
const HASH_EMAIL = 'a'.repeat(64);
const HASH_EMAIL_2 = 'c'.repeat(64);
const HASH_PHONE = 'b'.repeat(64);
const HASH_PHONE_2 = 'd'.repeat(64);

const domHarness = createScopedDomHarness(() => {
  rpcControls.currentOrg = 'demo-org';
  rpcControls.toastCalls.length = 0;
  rpcControls.copiedTexts.length = 0;
  rpcControls.openedWindows.length = 0;
  rpcControls.createAndSendCalls.length = 0;
  rpcControls.approveSendCalls.length = 0;
  rpcControls.dismissCalls.length = 0;
  rpcControls.settingsSetCalls.length = 0;
  rpcControls.consentConfirmCalls.length = 0;
  rpcControls.consentRevokeCalls.length = 0;
  rpcControls.nextSettingsSetError = null;
});

const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')?.set;

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function submitForm(form: FakeDomNode): void {
  form.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
}

function keyDownNode(node: FakeDomNode, key: string): void {
  node.dispatchEvent({ type: 'keydown', key, bubbles: true, cancelable: true });
}

function setInputValue(input: FakeDomNode, nextValue: string): void {
  if (input.tagName === 'INPUT' && input.type === '') input.type = 'text';
  fakeValueSetter?.call(input, nextValue);
  input.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
  input.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return root.querySelector(`[data-testid="${testId}"]`);
}

function getSelectedOptionValue(select: FakeDomNode | null): string | undefined {
  if (!select) return undefined;
  return (select.options.find((o) => o.selected) ?? select.options[0])?.value;
}

function renderSsr(locale: 'vi' | 'en', node: React.ReactElement): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function mountNode(
  node: React.ReactElement,
  locale: 'vi' | 'en' = 'vi',
): { container: FakeDomNode; rerender: (nextNode: React.ReactElement) => void; unmount: () => Promise<void> } {
  domHarness.installScopedDom();
  (globalThis.window as unknown as Record<string, unknown>).open = (
    url: string,
    target?: string,
    features?: string,
  ) => {
    rpcControls.openedWindows.push({ url, target, features });
    return null;
  };
  const container = document.createElement('div') as unknown as FakeDomNode;
  document.body.appendChild(container as unknown as Node);
  const root = createRoot(container as unknown as Element);
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity, gcTime: Infinity },
      mutations: { retry: false },
    },
  });
  const renderWithProviders = (el: React.ReactElement) => {
    act(() => {
      root.render(
        <QueryClientProvider client={qc}>
          <IntlProvider locale={locale} messages={catalog(locale)}>
            {el}
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
  };
  renderWithProviders(node);
  return {
    container,
    rerender: renderWithProviders,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      await domHarness.teardownScopedDom();
    },
  };
}

function makeSettings(overrides?: Partial<PortalMessagingSettings>): PortalMessagingSettings {
  return {
    znsEnabled: false,
    znsChannelConnectionId: null,
    znsDeliverableTemplateId: null,
    znsChangeOrderTemplateId: null,
    znsDocRequestTemplateId: null,
    znsPaymentTemplateId: null,
    znsUpdateTemplateId: null,
    znsUnitCostVnd: '250.0000',
    znsMonthlyCapVnd: '100000.0000',
    reminderSweepEnabled: true,
    reminderStaleDays: 3,
    monthKey: '2026-12',
    monthlySpendVnd: '25000.0000',
    monthlyRemainingVnd: '75000.0000',
    canManage: true,
    canManageZns: true,
    zaloConnections: [
      { id: CONN_1, displayName: 'Ludy Agency OA', externalAccountId: 'oa-12345' },
    ],
    updatedAt: '2026-12-21T09:00:00.000Z',
    ...overrides,
  };
}

function makePartyRecipient(
  overrides?: Partial<PortalNotificationRecipient>,
): PortalNotificationRecipient {
  return {
    kind: 'party',
    partyId: PARTY_1,
    partyName: 'Công ty Minh Anh',
    recipientHash: HASH_PHONE,
    recipientMasked: '***678',
    channelHints: ['zalo_manual'],
    suppressed: false,
    cooldownUsed: 0,
    cooldownLimit: 3,
    znsConsent: {
      proven: false,
      revoked: false,
      validPhone: true,
      phoneLast3: '678',
      consentSource: null,
      consentVersion: null,
    },
    ...overrides,
  };
}

function makeEmailRecipient(
  overrides?: Partial<PortalNotificationRecipient>,
): PortalNotificationRecipient {
  return {
    kind: 'email',
    partyId: PARTY_1,
    partyName: 'Công ty Minh Anh',
    recipientHash: HASH_EMAIL,
    recipientMasked: 'k***@minhanh.vn',
    channelHints: ['email', 'zalo_manual'],
    suppressed: false,
    cooldownUsed: 1,
    cooldownLimit: 3,
    znsConsent: null,
    ...overrides,
  };
}

function makeNotification(overrides?: Partial<PortalNotificationItem>): PortalNotificationItem {
  return {
    id: NOTIF_1,
    projectId: PROJECT_1,
    portalLinkId: LINK_1,
    partyId: PARTY_1,
    targetKind: 'deliverable_approval',
    targetId: TARGET_1,
    reminderKey: 'deliverable_approval:target-1',
    channel: 'email',
    status: 'pending_approval',
    source: 'overdue_sweep',
    recipientMasked: 'k***@minhanh.vn',
    subject: 'Mời duyệt hạng mục: Thiết kế trang chủ (Website Minh Anh)',
    bodyText: 'Hạng mục "Thiết kế trang chủ" đang chờ Quý khách xem và xác nhận.',
    znsTemplateId: null,
    monthKey: '2026-12',
    costVnd: '0.0000',
    mailMessageId: null,
    providerMsgId: null,
    errorCode: null,
    pdplConsentSource: null,
    tainted: false,
    createdBy: null,
    approvedBy: null,
    approvedAt: null,
    claimedAt: null,
    settledAt: null,
    createdAt: '2026-12-21T08:00:00.000Z',
    updatedAt: '2026-12-21T08:00:00.000Z',
    ...overrides,
  };
}

function flattenKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [key, val] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${key}` : key;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      keys.push(...flattenKeys(val as Record<string, unknown>, full));
    } else {
      keys.push(full);
    }
  }
  return keys.sort();
}

function flattenValues(obj: Record<string, unknown>): string[] {
  const values: string[] = [];
  for (const val of Object.values(obj)) {
    if (typeof val === 'string') {
      values.push(val);
    } else if (val && typeof val === 'object' && !Array.isArray(val)) {
      values.push(...flattenValues(val as Record<string, unknown>));
    }
  }
  return values;
}

afterEach(async () => {
  await domHarness.teardownScopedDom();
});

describe('Wave 36B Slice 2 pure helpers (project-portal-notifications.ts)', () => {
  it('builds safe https://zalo.me deep-links only for valid Vietnam mobile numbers', () => {
    expect(buildZaloMeDeepLink('0912345678')).toBe('https://zalo.me/0912345678');
    expect(buildZaloMeDeepLink('+84 912-345-678')).toBe('https://zalo.me/0912345678');
    expect(buildZaloMeDeepLink('84388123456')).toBe('https://zalo.me/0388123456');
    expect(buildZaloMeDeepLink('javascript:alert(1)')).toBeNull();
    expect(buildZaloMeDeepLink('01234')).toBeNull();
    expect(buildZaloMeDeepLink('')).toBeNull();
  });

  it('sanitizes optional client-side portal URLs and formats manual Zalo clipboard text', () => {
    expect(sanitizeOptionalPortalUrl('https://app.ludy.vn/-/portal/tok123')).toBe(
      'https://app.ludy.vn/-/portal/tok123',
    );
    expect(sanitizeOptionalPortalUrl('javascript:alert(1)')).toBeNull();
    expect(sanitizeOptionalPortalUrl('data:text/html,<h1>x</h1>')).toBeNull();

    const formatted = formatManualZaloClipboardText({
      subject: 'Mời duyệt hạng mục',
      bodyText: 'Vui lòng kiểm tra trên cổng khách hàng.',
      optionalPortalUrl: 'https://app.ludy.vn/-/portal/tok123',
    });
    expect(formatted).toContain('Mời duyệt hạng mục');
    expect(formatted).toContain('Vui lòng kiểm tra trên cổng khách hàng.');
    expect(formatted).toContain('https://app.ludy.vn/-/portal/tok123');

    const safeWithoutBadUrl = formatManualZaloClipboardText({
      bodyText: 'Nội dung nhắc duyệt',
      optionalPortalUrl: 'javascript:alert(1)',
    });
    expect(safeWithoutBadUrl).toBe('Nội dung nhắc duyệt');
  });

  it('computes monthly ZNS spend percent with decimal.js and validates VND/template inputs', () => {
    expect(computeZnsSpendPercent('25000.0000', '100000.0000')).toBe(25);
    expect(computeZnsSpendPercent('150000.0000', '100000.0000')).toBe(100);
    expect(computeZnsSpendPercent('5000.0000', '0.0000')).toBe(0);
    expect(isValidVndDecimalInput('250.50')).toBe(true);
    expect(isValidVndDecimalInput('-10')).toBe(false);
    expect(isValidZnsTemplateIdInput('310101_v2')).toBe(true);
    expect(isValidZnsTemplateIdInput('bad template!')).toBe(false);
  });

  it('evaluates ZNS readiness including PDPL consent and non-admin template visibility', () => {
    const party = makePartyRecipient();
    expect(
      resolvePortalZnsReadiness({
        znsEnabled: false,
        canManageSettings: true,
        templateId: '310101',
        recipient: party,
      }),
    ).toEqual({ ready: false, reason: 'zns_off' });

    expect(
      resolvePortalZnsReadiness({
        znsEnabled: true,
        canManageSettings: true,
        templateId: null,
        recipient: party,
      }),
    ).toEqual({ ready: false, reason: 'template_missing' });

    expect(
      resolvePortalZnsReadiness({
        znsEnabled: true,
        canManageSettings: true,
        templateId: '310101',
        recipient: party,
      }),
    ).toEqual({ ready: false, reason: 'consent_missing' });

    const revokedParty = makePartyRecipient({
      znsConsent: {
        proven: false,
        revoked: true,
        validPhone: true,
        phoneLast3: '678',
        consentSource: null,
        consentVersion: PORTAL_ZNS_CONSENT_VERSION,
      },
    });
    expect(
      resolvePortalZnsReadiness({
        znsEnabled: true,
        canManageSettings: true,
        templateId: '310101',
        recipient: revokedParty,
      }),
    ).toEqual({ ready: false, reason: 'consent_revoked' });

    const provenParty = makePartyRecipient({
      znsConsent: {
        proven: true,
        revoked: false,
        validPhone: true,
        phoneLast3: '678',
        consentSource: 'portal_manual',
        consentVersion: PORTAL_ZNS_CONSENT_VERSION,
      },
    });
    // Non-admin project manager does not receive template IDs from readSettingsView; must still be ready when ZNS is on + consent proven.
    expect(
      resolvePortalZnsReadiness({
        znsEnabled: true,
        canManageSettings: false,
        templateId: null,
        recipient: provenParty,
      }),
    ).toEqual({ ready: true, reason: null });
  });

  it('builds structured ZNS preview fields, deterministic drafts, status badges, and staleness guards', () => {
    const preview = buildStructuredZnsPreviewParams({
      orgName: 'Ludy Studio',
      projectName: 'Website Minh Anh',
      portalLabel: 'Cổng chính',
      itemTitle: 'Trang chủ v1',
      targetKind: 'deliverable_approval',
    });
    expect(preview.map((p) => p.key)).toEqual([
      'org_name',
      'project_name',
      'portal_label',
      'item_title',
      'target_kind',
    ]);
    expect(
      extractPortalReminderItemTitle('Nhắc bổ sung tài liệu: Hồ sơ pháp lý (Website Minh Anh)', 'Website Minh Anh'),
    ).toBe('Hồ sơ pháp lý');
    expect(defaultPortalNotificationDraft({
      targetKind: 'portal_update',
      projectName: 'Website Minh Anh',
      portalLabel: 'Cổng chính',
      itemTitle: 'Tiến độ tuần 4',
      locale: 'vi',
    }).subject).toContain('Tiến độ tuần 4');
    expect(portalNotificationStatusBadgeVariant('sent')).toBe('success');
    expect(portalNotificationStatusBadgeVariant('failed')).toBe('destructive');
    expect(portalNotificationErrorHintKey('MAIL_SUPPRESSED')).toBe('mailSuppressed');
    expect(portalNotificationErrorHintKey('STALE_QUEUED')).toBe('staleQueued');

    const qc = new QueryClient();
    const ctx = capturePortalNotificationContext(qc, 'proj-1:link-1');
    expect(isPortalNotificationContextCurrent(qc, ctx, true, 'proj-1:link-1')).toBe(true);
    expect(isPortalNotificationContextCurrent(qc, ctx, false, 'proj-1:link-1')).toBe(false);
    expect(isPortalNotificationContextCurrent(qc, ctx, true, 'proj-1:link-2')).toBe(false);
    bumpCacheEpoch(qc);
    expect(isPortalNotificationContextCurrent(qc, ctx, true, 'proj-1:link-1')).toBe(false);
  });
});

describe('Wave 36B Slice 2 PortalNotificationsPanel (zero-setup, reminders, redaction, XSS)', () => {
  it('supports zero-setup pending reminder approve/dismiss with ZNS disabled tooltip when ZNS is off or unconsented', async () => {
    const pendingItem = makeNotification();
    const listData: PortalNotificationListResult = {
      items: [pendingItem],
      nextCursor: null,
      isManager: true,
      monthlyZnsSummary: null,
    };
    const recipientsData: PortalNotificationRecipientsResult = {
      projectId: PROJECT_1,
      znsEnabled: false,
      recipients: [makePartyRecipient(), makeEmailRecipient()],
    };

    const mounted = mountNode(
      <PortalNotificationsPanel
        projectId={PROJECT_1}
        projectName="Website Minh Anh"
        portalLinkId={LINK_1}
        portalLabel="Cổng khách hàng chính"
        linkState="live"
        portalTasks={[]}
        publishedUpdates={[{ id: TARGET_1, title: 'Tiến độ tuần 4' }]}
        canManageProject
        isOrgAdmin={false}
        initialListData={listData}
        initialRecipientsData={recipientsData}
        initialSettingsData={{ settings: makeSettings({ znsEnabled: false, canManage: false, canManageZns: false }) }}
      />,
    );

    // Non-admin spend redaction: spend strip hidden cleanly when monthlyZnsSummary is null.
    expect(findByTestId(mounted.container, 'portal-zns-spend-strip')).toBeNull();

    // ZNS button is disabled with clear Vietnamese tooltip explaining opt-in/consent.
    const znsBtn = findByTestId(mounted.container, `portal-reminder-approve-zns-${NOTIF_1}`);
    expect(znsBtn).not.toBeNull();
    expect(znsBtn?.hasAttribute('disabled')).toBe(true);
    expect(znsBtn?.getAttribute('class')).toContain('min-h-11');
    const znsTooltip = findByTestId(mounted.container, `portal-reminder-zns-tooltip-${NOTIF_1}`);
    expect(znsTooltip?.textContent).toContain('Zalo ZNS');

    // Approve & send Email works immediately with ZNS off and AI off.
    const approveEmailBtn = findByTestId(mounted.container, `portal-reminder-approve-email-${NOTIF_1}`);
    expect(approveEmailBtn).not.toBeNull();
    await act(async () => {
      clickNode(approveEmailBtn!);
    });
    expect(rpcControls.approveSendCalls).toHaveLength(1);
    expect(rpcControls.approveSendCalls[0]?.channel).toBe('email');
    expect(rpcControls.approveSendCalls[0]?.notificationId).toBe(NOTIF_1);
    expect(rpcControls.approveSendCalls[0]?.recipientHash).toBeUndefined();

    // Dismiss button calls projects.portal.notifications.dismiss.
    const dismissBtn = findByTestId(mounted.container, `portal-reminder-dismiss-${NOTIF_1}`);
    expect(dismissBtn).not.toBeNull();
    await act(async () => {
      clickNode(dismissBtn!);
    });
    expect(rpcControls.dismissCalls).toHaveLength(1);
    expect(rpcControls.dismissCalls[0]?.notificationId).toBe(NOTIF_1);

    await mounted.unmount();
  });

  it('opens approve compose dialog on Email tab when reminder was staged as zalo_manual so recipient is explicitly reviewed', async () => {
    const manualStagedItem = makeNotification({
      id: NOTIF_2,
      channel: 'zalo_manual',
      recipientMasked: '***678',
    });
    const mounted = mountNode(
      <PortalNotificationsPanel
        projectId={PROJECT_1}
        projectName="Website Minh Anh"
        portalLinkId={LINK_1}
        portalLabel="Cổng khách hàng chính"
        linkState="live"
        portalTasks={[]}
        publishedUpdates={[]}
        canManageProject
        isOrgAdmin={false}
        initialListData={{
          items: [manualStagedItem],
          nextCursor: null,
          isManager: true,
          monthlyZnsSummary: null,
        }}
        initialRecipientsData={{
          projectId: PROJECT_1,
          znsEnabled: false,
          recipients: [makePartyRecipient(), makeEmailRecipient()],
        }}
        initialSettingsData={{ settings: makeSettings({ znsEnabled: false, canManage: false, canManageZns: false }) }}
      />,
    );

    const approveEmailBtn = findByTestId(mounted.container, `portal-reminder-approve-email-${NOTIF_2}`);
    expect(approveEmailBtn).not.toBeNull();
    await act(async () => {
      clickNode(approveEmailBtn!);
    });
    expect(rpcControls.approveSendCalls).toHaveLength(0);
    expect(findByTestId(mounted.container, 'portal-notification-compose-dialog')).not.toBeNull();
    expect(
      findByTestId(mounted.container, 'portal-notify-channel-tab-email')?.getAttribute('aria-selected'),
    ).toBe('true');

    await mounted.unmount();
  });

  it('filters out reminders and delivery history belonging to other portal links of the same project', () => {
    const otherLinkId = '00000000-0000-4000-8000-000000000199';
    const html = renderSsr(
      'vi',
      <PortalNotificationsPanel
        projectId={PROJECT_1}
        projectName="Website Minh Anh"
        portalLinkId={LINK_1}
        portalLabel="Cổng khách hàng chính"
        linkState="live"
        portalTasks={[]}
        publishedUpdates={[]}
        canManageProject
        isOrgAdmin={false}
        initialListData={{
          items: [
            makeNotification({ id: NOTIF_1, portalLinkId: LINK_1, subject: 'Current link reminder' }),
            makeNotification({ id: NOTIF_2, portalLinkId: otherLinkId, subject: 'Other link reminder' }),
          ],
          nextCursor: null,
          isManager: true,
          monthlyZnsSummary: null,
        }}
        initialRecipientsData={{
          projectId: PROJECT_1,
          znsEnabled: false,
          recipients: [makeEmailRecipient()],
        }}
        initialSettingsData={{ settings: makeSettings({ znsEnabled: false, canManage: false, canManageZns: false }) }}
      />,
    );

    expect(html).toContain('Current link reminder');
    expect(html).not.toContain('Other link reminder');
  });

  it('opens compose dialog from post-publish composeRequest when active, and ignores it when archived', async () => {
    const handled = vi.fn();
    const activeMount = mountNode(
      <PortalNotificationsPanel
        projectId={PROJECT_1}
        projectName="Website Minh Anh"
        portalLinkId={LINK_1}
        portalLabel="Cổng khách hàng chính"
        linkState="live"
        portalTasks={[]}
        publishedUpdates={[{ id: TARGET_1, title: 'Cập nhật tuần 4' }]}
        canManageProject
        isOrgAdmin={false}
        composeRequest={{
          nonce: 1,
          targetKind: 'portal_update',
          targetId: TARGET_1,
          itemTitle: 'Cập nhật tuần 4',
        }}
        onComposeRequestHandled={handled}
        initialListData={{
          items: [],
          nextCursor: null,
          isManager: true,
          monthlyZnsSummary: null,
        }}
        initialRecipientsData={{
          projectId: PROJECT_1,
          znsEnabled: false,
          recipients: [makeEmailRecipient()],
        }}
        initialSettingsData={{ settings: makeSettings({ znsEnabled: false, canManage: false, canManageZns: false }) }}
      />,
    );
    expect(findByTestId(activeMount.container, 'portal-notification-compose-dialog')).not.toBeNull();
    expect(handled).toHaveBeenCalledTimes(1);
    await activeMount.unmount();

    const archivedMount = mountNode(
      <PortalNotificationsPanel
        projectId={PROJECT_1}
        projectName="Website Minh Anh"
        portalLinkId={LINK_1}
        portalLabel="Cổng khách hàng chính"
        linkState="live"
        portalTasks={[]}
        publishedUpdates={[{ id: TARGET_1, title: 'Cập nhật tuần 4' }]}
        canManageProject
        isArchived
        composeRequest={{
          nonce: 2,
          targetKind: 'portal_update',
          targetId: TARGET_1,
          itemTitle: 'Cập nhật tuần 4',
        }}
        initialListData={{
          items: [],
          nextCursor: null,
          isManager: true,
          monthlyZnsSummary: null,
        }}
        initialRecipientsData={{
          projectId: PROJECT_1,
          znsEnabled: false,
          recipients: [makeEmailRecipient()],
        }}
        initialSettingsData={{ settings: makeSettings({ znsEnabled: false, canManage: false, canManageZns: false }) }}
      />,
    );
    expect(findByTestId(archivedMount.container, 'portal-notification-compose-dialog')).toBeNull();
    await archivedMount.unmount();
  });

  it('renders admin monthly ZNS spend bar, delivery statuses, and XSS-safe escaped error/text content', () => {
    const xssPayload = '<script>alert("xss")</script>';
    const listData: PortalNotificationListResult = {
      items: [
        makeNotification({
          id: NOTIF_2,
          status: 'suppressed',
          channel: 'email',
          recipientMasked: xssPayload,
          errorCode: 'MAIL_SUPPRESSED',
          costVnd: null,
        }),
      ],
      nextCursor: null,
      isManager: true,
      monthlyZnsSummary: {
        monthKey: '2026-12',
        usedVnd: '25000.0000',
        capVnd: '100000.0000',
        remainingVnd: '75000.0000',
        queuedCount: 1,
        sentCount: 4,
      },
    };

    const html = renderSsr(
      'vi',
      <PortalNotificationsPanel
        projectId={PROJECT_1}
        projectName="Website Minh Anh"
        portalLinkId={LINK_1}
        portalLabel="Cổng khách hàng chính"
        linkState="live"
        portalTasks={[]}
        publishedUpdates={[]}
        canManageProject
        isOrgAdmin
        initialListData={listData}
        initialRecipientsData={{ projectId: PROJECT_1, znsEnabled: true, recipients: [makeEmailRecipient()] }}
        initialSettingsData={{ settings: makeSettings({ znsEnabled: true }) }}
      />,
    );

    expect(html).toContain('portal-zns-spend-strip');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="25"');
    expect(html).toContain('Bị chặn');
    expect(html).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert("xss")</script>');
  });
});

describe('Wave 36B Slice 2 PortalNotificationComposeDialog (tabs, ZNS preview, Manual Zalo, aiDraftSlot)', () => {
  it('supports keyboard tab switching, read-only ZNS preview, aiDraftSlot, and non-persisted Manual Zalo portal URL', async () => {
    const slotCaptures: Array<Record<string, unknown>> = [];
    const mounted = mountNode(
      <PortalNotificationComposeDialog
        open
        onOpenChange={() => undefined}
        mode="create"
        projectId={PROJECT_1}
        projectName="Website Minh Anh"
        portalLinkId={LINK_1}
        portalLabel="Cổng chính"
        orgName="Ludy Agency"
        isOrgAdmin
        fixedTarget={{
          targetKind: 'portal_update',
          targetId: TARGET_1,
          title: 'Cập nhật tuần 4',
        }}
        recipients={[makePartyRecipient(), makeEmailRecipient()]}
        znsEnabled={false}
        settings={makeSettings({ znsEnabled: false })}
        aiDraftSlot={(args) => {
          slotCaptures.push({
            projectId: args.projectId,
            portalLinkId: args.portalLinkId,
            targetKind: args.targetKind,
            targetId: args.targetId,
            channel: args.channel,
          });
          return createElement(
            'button',
            {
              type: 'button',
              'data-testid': 'mock-vy-apply-draft-btn',
              onClick: () =>
                args.onApplyDraft({
                  subject: 'Vy draft subject',
                  bodyText: 'Vy drafted body for client review',
                  tainted: true,
                }),
            },
            'Apply Vy Draft',
          );
        }}
      />,
    );

    // 1. aiDraftSlot renders on email tab and fills subject/body + tainted flag.
    const applyDraftBtn = findByTestId(mounted.container, 'mock-vy-apply-draft-btn');
    expect(applyDraftBtn).not.toBeNull();
    expect(slotCaptures[0]).toEqual({
      projectId: PROJECT_1,
      portalLinkId: LINK_1,
      targetKind: 'portal_update',
      targetId: TARGET_1,
      channel: 'email',
    });
    await act(async () => {
      clickNode(applyDraftBtn!);
    });
    expect(findByTestId(mounted.container, 'portal-notify-tainted-badge')).not.toBeNull();

    // 2. Keyboard ArrowRight switches email -> zns tab showing read-only structured params preview.
    const emailTab = findByTestId(mounted.container, 'portal-notify-channel-tab-email');
    expect(emailTab?.getAttribute('role')).toBe('tab');
    expect(emailTab?.getAttribute('aria-selected')).toBe('true');
    await act(async () => {
      keyDownNode(emailTab!, 'ArrowRight');
    });
    const znsTab = findByTestId(mounted.container, 'portal-notify-channel-tab-zns');
    expect(znsTab?.getAttribute('aria-selected')).toBe('true');
    const znsPreview = findByTestId(mounted.container, 'portal-notify-zns-preview');
    expect(znsPreview?.textContent).toContain('project_name');
    expect(znsPreview?.textContent).toContain('Website Minh Anh');
    expect(findByTestId(mounted.container, 'portal-notify-zns-blocked-alert')).not.toBeNull();

    // 3. Keyboard ArrowRight switches zns -> zalo_manual tab.
    await act(async () => {
      keyDownNode(znsTab!, 'ArrowRight');
    });
    const manualTab = findByTestId(mounted.container, 'portal-notify-channel-tab-zalo_manual');
    expect(manualTab?.getAttribute('aria-selected')).toBe('true');

    // Enter client-side phone & optional portal URL, Copy & Open Zalo, then log as sent.
    const phoneInput = findByTestId(mounted.container, 'portal-notify-manual-phone-input');
    const urlInput = findByTestId(mounted.container, 'portal-notify-manual-url-input');
    await act(async () => {
      setInputValue(phoneInput!, '0912345678');
      setInputValue(urlInput!, 'https://app.ludy.vn/-/portal/SECRET_CAP_TOKEN_123');
    });
    const copyOpenBtn = findByTestId(mounted.container, 'portal-notify-copy-open-zalo-btn');
    await act(async () => {
      clickNode(copyOpenBtn!);
    });
    expect(rpcControls.copiedTexts[0]).toContain('https://app.ludy.vn/-/portal/SECRET_CAP_TOKEN_123');
    expect(rpcControls.openedWindows[0]?.url).toBe('https://zalo.me/0912345678');
    expect(rpcControls.openedWindows[0]?.features).toBe('noopener,noreferrer');

    // Log as sent: server payload MUST NEVER contain the pasted portal capability URL (ADR-0062)!
    const form = mounted.container.querySelector('form');
    expect(form).not.toBeNull();
    await act(async () => {
      submitForm(form!);
    });
    expect(rpcControls.createAndSendCalls).toHaveLength(1);
    expect(rpcControls.createAndSendCalls[0]?.channel).toBe('zalo_manual');
    expect(rpcControls.createAndSendCalls[0]?.tainted).toBe(true);
    expect(JSON.stringify(rpcControls.createAndSendCalls[0])).not.toContain('SECRET_CAP_TOKEN_123');

    await mounted.unmount();
  });

  it('hides custom admin email input for non-admin project managers even when no email recipients exist', async () => {
    const mounted = mountNode(
      <PortalNotificationComposeDialog
        open
        onOpenChange={() => undefined}
        mode="create"
        projectId={PROJECT_1}
        projectName="Website Minh Anh"
        portalLinkId={LINK_1}
        portalLabel="Cổng chính"
        isOrgAdmin={false}
        fixedTarget={{
          targetKind: 'portal_update',
          targetId: TARGET_1,
          title: 'Cập nhật tuần 4',
        }}
        recipients={[makePartyRecipient()]}
        znsEnabled={false}
        settings={makeSettings({ znsEnabled: false, canManage: false, canManageZns: false })}
      />,
    );

    expect(findByTestId(mounted.container, 'portal-notify-no-email-recipients')).not.toBeNull();
    expect(findByTestId(mounted.container, 'portal-notify-custom-email-input')).toBeNull();

    await mounted.unmount();
  });

  it('fails closed when the selected email recipient disappears on refetch and never silently falls back to contact #1 (#11551)', async () => {
    const contact1 = makeEmailRecipient({
      partyName: 'Công ty Minh Anh',
      recipientHash: HASH_EMAIL,
      recipientMasked: 'k***@minhanh.vn',
    });
    const contact2 = makeEmailRecipient({
      partyId: PARTY_2,
      partyName: 'Kế toán Minh Anh',
      recipientHash: HASH_EMAIL_2,
      recipientMasked: 'b***@minhanh.vn',
    });
    const baseProps = {
      open: true,
      onOpenChange: () => undefined,
      mode: 'create' as const,
      projectId: PROJECT_1,
      projectName: 'Website Minh Anh',
      portalLinkId: LINK_1,
      portalLabel: 'Cổng chính',
      isOrgAdmin: false,
      fixedTarget: {
        targetKind: 'portal_update' as const,
        targetId: TARGET_1,
        title: 'Cập nhật tuần 4',
      },
      znsEnabled: false,
      settings: makeSettings({ znsEnabled: false, canManage: false, canManageZns: false }),
    };

    const mounted = mountNode(
      <PortalNotificationComposeDialog {...baseProps} recipients={[contact1, contact2]} />,
    );

    const select = findByTestId(mounted.container, 'portal-notify-email-recipient-select');
    expect(select).not.toBeNull();
    expect(getSelectedOptionValue(select)).toBe(HASH_EMAIL);
    expect(findByTestId(mounted.container, 'portal-notify-email-recipient-missing-alert')).toBeNull();

    // User explicitly picks contact #2.
    await act(async () => {
      setInputValue(select!, HASH_EMAIL_2);
    });
    expect(getSelectedOptionValue(select)).toBe(HASH_EMAIL_2);
    expect(findByTestId(mounted.container, 'portal-notify-resolved-email-recipient')?.textContent).toContain(
      'b***@minhanh.vn',
    );

    // Refetch removes contact #2 (only contact #1 remains).
    mounted.rerender(<PortalNotificationComposeDialog {...baseProps} recipients={[contact1]} />);

    // Must fail closed: contact #1 is NOT silently selected, inline alert renders, submit is disabled and blocked.
    const selectAfterRefetch = findByTestId(mounted.container, 'portal-notify-email-recipient-select');
    expect(getSelectedOptionValue(selectAfterRefetch)).toBe('');
    expect(selectAfterRefetch?.options.find((o) => o.value === HASH_EMAIL)?.selected).toBe(false);
    expect(selectAfterRefetch?.getAttribute('aria-invalid')).toBe('true');
    expect(findByTestId(mounted.container, 'portal-notify-resolved-email-recipient')).toBeNull();

    const missingAlert = findByTestId(mounted.container, 'portal-notify-email-recipient-missing-alert');
    expect(missingAlert).not.toBeNull();
    expect(missingAlert?.getAttribute('role')).toBe('alert');
    expect(missingAlert?.getAttribute('aria-live')).toBe('assertive');
    expect(missingAlert?.textContent).toContain('không còn trong danh sách');

    const submitBtn = findByTestId(mounted.container, 'portal-notify-submit-btn');
    expect(submitBtn?.hasAttribute('disabled')).toBe(true);

    // Programmatic/Enter form submit MUST also refuse to send to contact #1.
    const form = mounted.container.querySelector('form');
    expect(form).not.toBeNull();
    await act(async () => {
      submitForm(form!);
    });
    expect(rpcControls.createAndSendCalls).toHaveLength(0);

    // Explicitly selecting contact #1 clears the warning, re-enables submit, and sends cleanly to contact #1.
    await act(async () => {
      setInputValue(selectAfterRefetch!, HASH_EMAIL);
    });
    expect(findByTestId(mounted.container, 'portal-notify-email-recipient-missing-alert')).toBeNull();
    expect(getSelectedOptionValue(selectAfterRefetch)).toBe(HASH_EMAIL);
    expect(findByTestId(mounted.container, 'portal-notify-submit-btn')?.hasAttribute('disabled')).toBe(false);

    await act(async () => {
      submitForm(form!);
    });
    expect(rpcControls.createAndSendCalls).toHaveLength(1);
    expect(rpcControls.createAndSendCalls[0]?.channel).toBe('email');
    expect(rpcControls.createAndSendCalls[0]?.recipientHash).toBe(HASH_EMAIL);

    await mounted.unmount();
  });

  it('initializes default recipients once on async load and fails closed on subsequent email/ZNS recipient removal (#11551)', async () => {
    const contact1 = makeEmailRecipient({
      recipientHash: HASH_EMAIL,
      recipientMasked: 'k***@minhanh.vn',
    });
    const contact2 = makeEmailRecipient({
      partyId: PARTY_2,
      partyName: 'Kế toán Minh Anh',
      recipientHash: HASH_EMAIL_2,
      recipientMasked: 'b***@minhanh.vn',
    });
    const baseEmailProps = {
      open: true,
      onOpenChange: () => undefined,
      mode: 'approve' as const,
      projectId: PROJECT_1,
      projectName: 'Website Minh Anh',
      portalLinkId: LINK_1,
      portalLabel: 'Cổng chính',
      isOrgAdmin: false,
      pendingNotification: makeNotification({
        channel: 'email',
        recipientMasked: 'b***@minhanh.vn',
      }),
      znsEnabled: false,
      settings: makeSettings({ znsEnabled: false, canManage: false, canManageZns: false }),
    };

    // Start with empty recipients (async query still loading), then populate with [contact1, contact2].
    const emailMount = mountNode(<PortalNotificationComposeDialog {...baseEmailProps} recipients={[]} />);
    expect(findByTestId(emailMount.container, 'portal-notify-submit-btn')?.hasAttribute('disabled')).toBe(true);
    expect(findByTestId(emailMount.container, 'portal-notify-email-recipient-missing-alert')).toBeNull();

    emailMount.rerender(
      <PortalNotificationComposeDialog {...baseEmailProps} recipients={[contact1, contact2]} />,
    );
    expect(findByTestId(emailMount.container, 'portal-notify-email-recipient-select')?.value).toBe(HASH_EMAIL_2);
    expect(findByTestId(emailMount.container, 'portal-notify-submit-btn')?.hasAttribute('disabled')).toBe(false);

    // Refetch removes the staged contact #2 -> approve mode must also fail closed and refuse approveSend.
    emailMount.rerender(<PortalNotificationComposeDialog {...baseEmailProps} recipients={[contact1]} />);
    expect(findByTestId(emailMount.container, 'portal-notify-email-recipient-select')?.value).toBe('');
    expect(findByTestId(emailMount.container, 'portal-notify-email-recipient-missing-alert')).not.toBeNull();
    expect(findByTestId(emailMount.container, 'portal-notify-submit-btn')?.hasAttribute('disabled')).toBe(true);
    const emailForm = emailMount.container.querySelector('form');
    await act(async () => {
      submitForm(emailForm!);
    });
    expect(rpcControls.approveSendCalls).toHaveLength(0);

    // Explicitly picking contact #1 allows approveSend with contact #1's recipientHash.
    const approveSelect = findByTestId(emailMount.container, 'portal-notify-email-recipient-select');
    await act(async () => {
      setInputValue(approveSelect!, HASH_EMAIL);
    });
    await act(async () => {
      submitForm(emailForm!);
    });
    expect(rpcControls.approveSendCalls).toHaveLength(1);
    expect(rpcControls.approveSendCalls[0]?.recipientHash).toBe(HASH_EMAIL);
    await emailMount.unmount();

    // ZNS channel: async load locks onto party #1 once; if party #1 disappears and party #2 replaces it, fail closed.
    const provenParty1 = makePartyRecipient({
      partyId: PARTY_1,
      partyName: 'Công ty Minh Anh',
      recipientHash: HASH_PHONE,
      znsConsent: {
        proven: true,
        revoked: false,
        validPhone: true,
        phoneLast3: '678',
        consentSource: 'portal_manual',
        consentVersion: PORTAL_ZNS_CONSENT_VERSION,
      },
    });
    const provenParty2 = makePartyRecipient({
      partyId: PARTY_2,
      partyName: 'Đối tác khác',
      recipientHash: HASH_PHONE_2,
      znsConsent: {
        proven: true,
        revoked: false,
        validPhone: true,
        phoneLast3: '999',
        consentSource: 'portal_manual',
        consentVersion: PORTAL_ZNS_CONSENT_VERSION,
      },
    });
    const znsBaseProps = {
      open: true,
      onOpenChange: () => undefined,
      mode: 'create' as const,
      initialChannel: 'zns' as const,
      projectId: PROJECT_1,
      projectName: 'Website Minh Anh',
      portalLinkId: LINK_1,
      portalLabel: 'Cổng chính',
      isOrgAdmin: false,
      fixedTarget: {
        targetKind: 'portal_update' as const,
        targetId: TARGET_1,
        title: 'Cập nhật tuần 4',
      },
      znsEnabled: true,
      settings: makeSettings({ znsEnabled: true, znsUpdateTemplateId: '310101', canManage: true }),
    };

    const znsMount = mountNode(<PortalNotificationComposeDialog {...znsBaseProps} recipients={[]} />);
    expect(findByTestId(znsMount.container, 'portal-notify-submit-btn')?.hasAttribute('disabled')).toBe(true);

    znsMount.rerender(<PortalNotificationComposeDialog {...znsBaseProps} recipients={[provenParty1]} />);
    expect(findByTestId(znsMount.container, 'portal-notify-zns-blocked-alert')).toBeNull();
    expect(findByTestId(znsMount.container, 'portal-notify-submit-btn')?.hasAttribute('disabled')).toBe(false);

    // Refetch swaps party #1 out for party #2 -> must fail closed instead of silently sending ZNS to party #2.
    znsMount.rerender(<PortalNotificationComposeDialog {...znsBaseProps} recipients={[provenParty2]} />);
    expect(findByTestId(znsMount.container, 'portal-notify-zns-blocked-alert')).not.toBeNull();
    expect(findByTestId(znsMount.container, 'portal-notify-submit-btn')?.hasAttribute('disabled')).toBe(true);
    const znsForm = znsMount.container.querySelector('form');
    await act(async () => {
      submitForm(znsForm!);
    });
    expect(rpcControls.createAndSendCalls).toHaveLength(0);
    await znsMount.unmount();
  });

  it('preserves exact staged recipient in approve mode when multiple allowlist contacts share a masked email (#11551)', async () => {
    const colliding1 = makeEmailRecipient({
      partyId: null,
      partyName: null,
      recipientHash: HASH_EMAIL,
      recipientMasked: 'k***@minhanh.vn',
    });
    const colliding2 = makeEmailRecipient({
      partyId: null,
      partyName: null,
      recipientHash: HASH_EMAIL_2,
      recipientMasked: 'k***@minhanh.vn',
    });
    const mounted = mountNode(
      <PortalNotificationComposeDialog
        open
        onOpenChange={() => undefined}
        mode="approve"
        projectId={PROJECT_1}
        projectName="Website Minh Anh"
        portalLinkId={LINK_1}
        portalLabel="Cổng chính"
        isOrgAdmin={false}
        pendingNotification={makeNotification({
          channel: 'email',
          recipientMasked: 'k***@minhanh.vn',
        })}
        recipients={[colliding1, colliding2]}
        znsEnabled={false}
        settings={makeSettings({ znsEnabled: false, canManage: false, canManageZns: false })}
      />,
    );

    const select = findByTestId(mounted.container, 'portal-notify-email-recipient-select');
    expect(select).not.toBeNull();
    expect(select?.value).toBe('');
    expect(findByTestId(mounted.container, 'portal-notify-email-recipient-missing-alert')).toBeNull();
    expect(findByTestId(mounted.container, 'portal-notify-resolved-email-recipient')?.textContent).toContain(
      'k***@minhanh.vn',
    );
    expect(findByTestId(mounted.container, 'portal-notify-submit-btn')?.hasAttribute('disabled')).toBe(false);

    // Untouched submit preserves the server-side staged recipient_hash by omitting recipientHash.
    const form = mounted.container.querySelector('form');
    expect(form).not.toBeNull();
    await act(async () => {
      submitForm(form!);
    });
    expect(rpcControls.approveSendCalls).toHaveLength(1);
    expect(rpcControls.approveSendCalls[0]?.recipientHash).toBeUndefined();

    // Explicitly selecting a colliding contact sends its explicit recipientHash.
    await act(async () => {
      setInputValue(select!, HASH_EMAIL_2);
    });
    await act(async () => {
      submitForm(form!);
    });
    expect(rpcControls.approveSendCalls).toHaveLength(2);
    expect(rpcControls.approveSendCalls[1]?.recipientHash).toBe(HASH_EMAIL_2);

    await mounted.unmount();
  });
});

describe('Wave 36B Slice 2 PortalZnsSettingsDialog (MFA step-up & PDPL consent)', () => {
  it('handles STEP_UP_REQUIRED cleanly on settings save and confirms/revokes PDPL consent', async () => {
    const stepUpErr = Object.assign(new Error('MFA step-up required'), { code: 'STEP_UP_REQUIRED' });
    rpcControls.nextSettingsSetError = stepUpErr;

    const mounted = mountNode(
      <PortalZnsSettingsDialog
        open
        onOpenChange={() => undefined}
        projectId={PROJECT_1}
        portalLinkId={LINK_1}
        settings={makeSettings({ znsEnabled: false, canManage: true, canManageZns: true })}
        partyRecipients={[makePartyRecipient()]}
      />,
    );

    const form = mounted.container.querySelector('form');
    expect(form).not.toBeNull();
    await act(async () => {
      submitForm(form!);
    });
    expect(rpcControls.settingsSetCalls).toHaveLength(1);
    const stepUpPrompt = findByTestId(mounted.container, 'portal-zns-step-up-prompt');
    expect(stepUpPrompt).not.toBeNull();

    // Completing MFA step-up retries settings save automatically.
    const verifyBtn = findByTestId(mounted.container, 'mock-step-up-verify-btn');
    await act(async () => {
      clickNode(verifyBtn!);
    });
    expect(rpcControls.settingsSetCalls).toHaveLength(2);

    // Confirm and revoke PDPL consent buttons call znsConsent endpoints.
    const confirmBtn = findByTestId(mounted.container, `portal-zns-consent-confirm-${PARTY_1}`);
    const revokeBtn = findByTestId(mounted.container, `portal-zns-consent-revoke-${PARTY_1}`);
    expect(confirmBtn?.getAttribute('class')).toContain('min-h-11');
    expect(revokeBtn?.getAttribute('class')).toContain('min-h-11');

    await act(async () => {
      clickNode(confirmBtn!);
    });
    expect(rpcControls.consentConfirmCalls).toHaveLength(1);
    expect(rpcControls.consentConfirmCalls[0]?.partyId).toBe(PARTY_1);
    expect(rpcControls.consentConfirmCalls[0]?.consentVersion).toBe(PORTAL_ZNS_CONSENT_VERSION);

    await act(async () => {
      clickNode(revokeBtn!);
    });
    expect(rpcControls.consentRevokeCalls).toHaveLength(1);
    expect(rpcControls.consentRevokeCalls[0]?.partyId).toBe(PARTY_1);

    await mounted.unmount();
  });
});

describe('Wave 36B Slice 2 i18n parity & brand guardrails', () => {
  it('maintains 100% VI/EN key parity with zero em dashes and zero assistant/coworker chat copy', () => {
    const viNotif = viMessages.projects.portal.notifications as unknown as Record<string, unknown>;
    const enNotif = en.projects.portal.notifications as unknown as Record<string, unknown>;
    expect(flattenKeys(viNotif)).toEqual(flattenKeys(enNotif));

    const allStrings = [...flattenValues(viNotif), ...flattenValues(enNotif)];
    for (const text of allStrings) {
      expect(text).not.toContain('\u2014');
      expect(text.toLowerCase()).not.toContain('trợ lý');
      expect(text.toLowerCase()).not.toContain('assistant');
      expect(text).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
    }
  });
});
