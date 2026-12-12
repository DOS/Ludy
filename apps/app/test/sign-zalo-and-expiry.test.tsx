// SPDX-License-Identifier: AGPL-3.0-only
// Unit, RBAC, validation, confidentiality, Vy Zalo draft, Extend Deadline, and EN/VI i18n tests for eSign Slice 11B-b (#6593).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasNamePlaceholder, type SignInviteDraftResult, type SignReminderSettings } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignEnvelopeDetail, SignSignerRecord } from '../src/lib/sign-api.ts';
import {
  canExtendEnvelopeExpiry,
  validateDefaultExpiryDaysInput,
  validateExtendExpiryCustomInput,
} from '../src/lib/sign-reminders.ts';
import {
  SIGN_ZALO_DRAFT_MAX,
  buildSignZaloCompletedDraft,
  buildSignZaloRemindDraft,
  buildSignZaloRemindPreviewDraft,
  canOfferSignZaloHandoff,
} from '../src/lib/sign-zalo-handoff.ts';

const routerState = vi.hoisted(() => ({
  id: '01900000-0000-7000-8000-000000000901',
  slug: 'acme',
}));

const modulesState = vi.hoisted(() => ({
  installed: ['sign', 'social', 'crm'] as string[],
}));

// Live-clock component render tests compare envelope.expiresAt against Date.now(); keep fixture expiry safely in the future (#8333).
const FUTURE_EXPIRES_AT = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => createElement('a', { href: to }, children),
    useParams: () => ({ id: routerState.id, slug: routerState.slug }),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => modulesState.installed,
  useModulesVersion: () => 1,
}));

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      createElement(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Dialog: wrap('div'),
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: new QC(),
    client: {},
    getCurrentOrg: () => routerState.slug,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { SignReminderSettingsView } = await import('../src/components/sign/sign-reminder-settings-card.tsx');
const { SignExtendExpiryDialog, resolveExtendExpiryErrorKey } = await import(
  '../src/components/sign/sign-extend-expiry-dialog.tsx'
);
const { SignEnvelopeCadenceCard } = await import('../src/components/sign/sign-envelope-cadence-card.tsx');
const { SignZaloHandoffPanel } = await import('../src/components/sign/sign-zalo-handoff-panel.tsx');
const { SignSmartRemindDialog } = await import('../src/components/sign/sign-smart-remind-dialog.tsx');
const { SignerPanel } = await import('../src/components/sign/signer-panel.tsx');
const { SignEnvelopeDetailPage } = await import('../src/routes/sign-envelope-detail.tsx');

const SAMPLE_ORG_SETTINGS: SignReminderSettings = {
  autoRemindEnabled: true,
  firstReminderDays: 2,
  repeatEveryDays: 3,
  maxReminders: 4,
  defaultReminderNote: 'Vui long ky ho so truoc han.',
  defaultExpiryDays: 14,
  autoRemindBeforeExpiryDefault: true,
  zaloRemindEnabled: true,
  approvalThresholdEnabled: false,
  approvalThresholdVnd: null,
  version: 2,
  updatedAt: '2026-12-05T08:00:00.000Z',
};

const SAMPLE_EMAIL_SIGNER = {
  id: '01900000-0000-7000-8000-000000000911',
  routingOrder: 1,
  signerRole: 'signer',
  roleLabel: 'Ben A',
  name: 'Nguyen Van A',
  email: 'signer-a@example.com',
  phone: null,
  userId: null,
  deliveryMode: 'email',
  requireEmailOtp: false,
  status: 'pending',
  tokenLastRemindedAt: null,
  preExpiryRemindedAt: null,
  autoReminderCount: 2,
  lastAutoRemindedAt: '2026-12-04T09:00:00.000Z',
  preExpiryRemindStatus: null,
  viewedAt: null,
  signedAt: null,
  declinedAt: null,
  declineReason: null,
  otpVerifiedAt: null,
  signatureKind: null,
  consentAcceptedAt: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-04T09:00:00.000Z',
} satisfies SignSignerRecord;

const SAMPLE_LINK_SIGNER = {
  ...SAMPLE_EMAIL_SIGNER,
  id: '01900000-0000-7000-8000-000000000912',
  routingOrder: 2,
  roleLabel: 'Ben B',
  name: 'Tran Thi Link',
  email: null,
  deliveryMode: 'link',
  autoReminderCount: 1,
  lastAutoRemindedAt: null,
} satisfies SignSignerRecord;

const SAMPLE_SIGNED_SIGNER = {
  ...SAMPLE_EMAIL_SIGNER,
  id: '01900000-0000-7000-8000-000000000913',
  routingOrder: 1,
  name: 'Le Van Signed',
  status: 'signed',
  signedAt: '2026-12-05T09:00:00.000Z',
} satisfies SignSignerRecord;

function renderLocale(locale: 'en' | 'vi', node: ReactNode, qc = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function assertPairedLabels(html: string): void {
  const labelForMatches = new Set(Array.from(html.matchAll(/<label[^>]+for="([^"]+)"/g), (m) => m[1]!));
  for (const tagMatch of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
    const tag = tagMatch[0];
    if (tag.includes('type="hidden"')) continue;
    const idMatch = tag.match(/\bid="([^"]+)"/);
    expect(idMatch, `control missing id: ${tag}`).not.toBeNull();
    expect(labelForMatches.has(idMatch![1]!), `control missing paired <label for="${idMatch![1]}">`).toBe(true);
  }
}

function walkMessageStrings(node: unknown, path: string[] = []): Array<{ key: string; value: string }> {
  if (typeof node === 'string') {
    return [{ key: path.join('.'), value: node }];
  }
  if (!node || typeof node !== 'object') return [];
  const items: Array<{ key: string; value: string }> = [];
  for (const [k, v] of Object.entries(node)) {
    items.push(...walkMessageStrings(v, [...path, k]));
  }
  return items;
}

describe('eSign Slice 11B-b: Zalo OA remind/completed, Vy draft, org default expiry & Extend Deadline (#6593)', () => {
  afterEach(() => {
    modulesState.installed = ['sign', 'social', 'crm'];
    vi.restoreAllMocks();
  });

  it('validates org defaultExpiryDays (blank or 1..30) and renders org settings with presets, toggles, RBAC, and zero bg-muted/30', () => {
    expect(validateDefaultExpiryDaysInput('')).toEqual({ ok: true, value: null });
    expect(validateDefaultExpiryDaysInput('   ')).toEqual({ ok: true, value: null });
    expect(validateDefaultExpiryDaysInput('1')).toEqual({ ok: true, value: 1 });
    expect(validateDefaultExpiryDaysInput('14')).toEqual({ ok: true, value: 14 });
    expect(validateDefaultExpiryDaysInput('30')).toEqual({ ok: true, value: 30 });
    expect(validateDefaultExpiryDaysInput('0')).toEqual({ ok: false, error: 'defaultExpiryDaysRange' });
    expect(validateDefaultExpiryDaysInput('31')).toEqual({ ok: false, error: 'defaultExpiryDaysRange' });
    expect(validateDefaultExpiryDaysInput('7.5')).toEqual({ ok: false, error: 'defaultExpiryDaysRange' });

    const ownerHtml = renderLocale(
      'vi',
      <SignReminderSettingsView
        role="owner"
        slug="acme"
        saved={SAMPLE_ORG_SETTINGS}
        configured
        onSave={vi.fn()}
        onReset={vi.fn()}
      />,
    );
    expect(ownerHtml).toContain('sign-reminder-expiry-preset-none');
    expect(ownerHtml).toContain('sign-reminder-expiry-preset-7');
    expect(ownerHtml).toContain('sign-reminder-expiry-preset-14');
    expect(ownerHtml).toContain('sign-reminder-expiry-preset-30');
    expect(ownerHtml).toContain('sign-reminder-default-expiry-input');
    expect(ownerHtml).toContain('sign-reminder-pre-expiry-checkbox');
    expect(ownerHtml).toContain('sign-reminder-zalo-enabled-checkbox');
    expect(ownerHtml).not.toContain('bg-muted/30');
    assertPairedLabels(ownerHtml);

    const viewerHtml = renderLocale(
      'en',
      <SignReminderSettingsView role="viewer" slug="acme" saved={SAMPLE_ORG_SETTINGS} configured />,
    );
    expect(viewerHtml).toContain('sign-reminder-readonly-notice');
    expect(viewerHtml).not.toContain('sign-reminder-save-btn');
    expect(viewerHtml).not.toContain('bg-muted/30');
  });

  it('validates Extend Deadline permissions, custom date bounds (> now and <= 30d), error codes, and dialog markup', () => {
    const nowMs = Date.parse('2026-12-05T10:00:00.000Z');
    const creatorId = '01900000-0000-7000-8000-000000000001';
    const otherId = '01900000-0000-7000-8000-000000000002';

    expect(
      canExtendEnvelopeExpiry({
        role: 'member',
        currentUserId: creatorId,
        createdBy: creatorId,
        status: 'sent',
        expiresAt: '2026-12-10T10:00:00.000Z',
        now: nowMs,
      }),
    ).toBe(true);
    expect(
      canExtendEnvelopeExpiry({
        role: 'member',
        currentUserId: otherId,
        createdBy: creatorId,
        status: 'sent',
        expiresAt: '2026-12-10T10:00:00.000Z',
        now: nowMs,
      }),
    ).toBe(false);
    expect(
      canExtendEnvelopeExpiry({
        role: 'owner',
        currentUserId: otherId,
        createdBy: creatorId,
        status: 'sent',
        expiresAt: '2026-12-05T09:59:59.000Z',
        now: nowMs,
      }),
    ).toBe(false);
    expect(
      canExtendEnvelopeExpiry({
        role: 'owner',
        currentUserId: otherId,
        createdBy: creatorId,
        status: 'draft',
        expiresAt: null,
        now: nowMs,
      }),
    ).toBe(false);

    expect(validateExtendExpiryCustomInput(null, nowMs)).toEqual({ ok: true, value: null });
    expect(validateExtendExpiryCustomInput('not-a-date', nowMs)).toEqual({ ok: false, error: 'invalidDate' });
    expect(validateExtendExpiryCustomInput('2026-12-05T10:00:00.000Z', nowMs)).toEqual({
      ok: false,
      error: 'mustBeFuture',
    });
    expect(validateExtendExpiryCustomInput('2027-01-05T10:00:01.000Z', nowMs)).toEqual({
      ok: false,
      error: 'exceedsMaxDays',
    });
    expect(validateExtendExpiryCustomInput('2026-12-12T10:00:00.000Z', nowMs)).toEqual({
      ok: true,
      value: '2026-12-12T10:00:00.000Z',
    });

    expect(resolveExtendExpiryErrorKey({ code: 'SIGN_VERSION_CONFLICT' })).toBe('versionConflict');
    expect(resolveExtendExpiryErrorKey({ code: 'SIGN_ENVELOPE_EXPIRED' })).toBe('alreadyExpired');
    expect(resolveExtendExpiryErrorKey({ code: 'SIGN_INVALID_EXPIRY' })).toBe('invalidExpiry');

    const dialogHtml = renderLocale(
      'vi',
      <SignExtendExpiryDialog
        open
        onOpenChange={vi.fn()}
        currentExpiresAt={FUTURE_EXPIRES_AT}
        autoRemindBeforeExpiry
        expectedVersion={3}
        onSubmit={vi.fn()}
      />,
    );
    expect(dialogHtml).toContain('sign-extend-expiry-dialog');
    expect(dialogHtml).toContain('extend-expiry-preset-3');
    expect(dialogHtml).toContain('extend-expiry-preset-7');
    expect(dialogHtml).toContain('extend-expiry-preset-14');
    expect(dialogHtml).toContain('extend-expiry-clear-btn');
    expect(dialogHtml).toContain('extend-expiry-custom-input');
    expect(dialogHtml).toContain('extend-expiry-pre-expiry-checkbox');
    assertPairedLabels(dialogHtml);

    const cadenceHtml = renderLocale(
      'vi',
      <SignEnvelopeCadenceCard
        envelopeId="env-1"
        envelopeStatus="sent"
        canEdit
        expiresAt={FUTURE_EXPIRES_AT}
        canExtendExpiry
        onOpenExtendExpiry={vi.fn()}
      />,
    );
    expect(cadenceHtml).toContain('env-cadence-extend-expiry-btn');
  });

  it('builds deterministic remind and completed Zalo drafts with zero URLs in completed mode and enforces confidentiality/preference gates', () => {
    const tokenUrl = `https://app.ludy.vn/-/sign#${'B'.repeat(43)}`;
    const remindDraft = buildSignZaloRemindDraft({
      envelopeTitle: 'Hợp đồng cung cấp {tên}',
      signerName: 'Nguyễn Văn An',
      signingUrl: tokenUrl,
      requireEmailOtp: true,
      expiresAtText: '12/12/2026 17:00',
      customNote: 'Kính mong Anh/Chị hoàn tất ký trong hôm nay.',
      autoReminderCount: 2,
      reminderMaxCount: 4,
      locale: 'vi',
    });
    expect(remindDraft.fits).toBe(true);
    expect(remindDraft.max).toBe(SIGN_ZALO_DRAFT_MAX);
    expect(remindDraft.text).toContain('Kính gửi Nguyễn Văn An,');
    expect(remindDraft.text).toContain('Hợp đồng cung cấp tên');
    expect(remindDraft.text).toContain(tokenUrl);
    expect(remindDraft.text).toContain('Tiến độ nhắc tự động: 2/4.');
    expect(remindDraft.text).toContain('Kính mong Anh/Chị hoàn tất ký trong hôm nay.');
    expect(hasNamePlaceholder(remindDraft.text)).toBe(false);
    expect(remindDraft.text).not.toMatch(/[\u2013\u2014]/);

    const remindPreview = buildSignZaloRemindPreviewDraft({
      envelopeTitle: 'Hợp đồng dịch vụ',
      signerName: 'Trần Thị B',
      mintedUrl: null,
      placeholderUrl: '[link]',
      worstCaseUrl: `https://${'a'.repeat(1850)}.example.com/-/sign#${'X'.repeat(43)}`,
    });
    expect(remindPreview.fits).toBe(false);

    const completedVi = buildSignZaloCompletedDraft({
      envelopeTitle: 'Hợp đồng dịch vụ {2026}',
      signerName: 'Lê Văn C',
      sealedAtText: '05/12/2026 15:30',
      locale: 'vi',
    });
    expect(completedVi.fits).toBe(true);
    expect(completedVi.text).toContain('Hợp đồng dịch vụ 2026');
    expect(completedVi.text).toContain('05/12/2026 15:30');
    expect(completedVi.text).not.toMatch(/https?:\/\//i);
    expect(completedVi.text).not.toContain('/-/sign');
    expect(completedVi.text).not.toMatch(/[\u2013\u2014]/);

    const completedEn = buildSignZaloCompletedDraft({
      envelopeTitle: 'Service Agreement',
      signerName: 'Jane Doe',
      sealedAtText: 'Dec 5, 2026',
      locale: 'en',
    });
    expect(completedEn.fits).toBe(true);
    expect(completedEn.text).toContain('Service Agreement');
    expect(completedEn.text).not.toMatch(/https?:\/\//i);

    // Confidentiality, social module, and org zaloRemindEnabled gates.
    expect(
      canOfferSignZaloHandoff({
        sourceKind: 'standalone',
        status: 'completed',
        sealStatus: 'sealed',
        signers: [SAMPLE_SIGNED_SIGNER],
        canManageLinks: true,
        socialInstalled: true,
        zaloRemindEnabled: true,
      }),
    ).toBe(true);
    expect(
      canOfferSignZaloHandoff({
        sourceKind: 'standalone',
        status: 'completed',
        sealStatus: 'sealed',
        signers: [SAMPLE_SIGNED_SIGNER],
        canManageLinks: true,
        socialInstalled: true,
        zaloRemindEnabled: false,
      }),
    ).toBe(false);
    expect(
      canOfferSignZaloHandoff({
        sourceKind: 'hr_contract',
        status: 'completed',
        sealStatus: 'sealed',
        signers: [SAMPLE_SIGNED_SIGNER],
        canManageLinks: true,
        socialInstalled: true,
        zaloRemindEnabled: true,
      }),
    ).toBe(false);
    expect(
      canOfferSignZaloHandoff({
        sourceKind: 'meeting_minutes',
        status: 'completed',
        sealStatus: 'sealed',
        signers: [SAMPLE_SIGNED_SIGNER],
        canManageLinks: true,
        socialInstalled: true,
        zaloRemindEnabled: true,
      }),
    ).toBe(false);
    expect(
      canOfferSignZaloHandoff({
        sourceKind: 'standalone',
        status: 'completed',
        sealStatus: 'pending',
        signers: [SAMPLE_SIGNED_SIGNER],
        canManageLinks: true,
        socialInstalled: true,
        zaloRemindEnabled: true,
      }),
    ).toBe(false);
  });

  it('renders SignZaloHandoffPanel in remind+Vy mode and completed mode, and hides remind/completed when zaloRemindEnabled is false', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['conversations', 'list', { kind: 'direct', limit: 100 }], {
      conversations: [
        {
          id: 'conv-zalo-1',
          kind: 'direct',
          status: 'open',
          channel: { provider: 'zalo_oa', displayName: 'OA Bán hàng' },
          lastMessageAt: '2026-12-05T08:00:00.000Z',
          replyWindowUntil: '2026-12-07T08:00:00.000Z',
          contact: { partyName: 'Công ty Minh Anh', displayName: 'Minh Anh', idTail: '1234' },
        },
      ],
    });

    const vyDraft: SignInviteDraftResult = {
      ai: 'used',
      tainted: true,
      subject: 'Nhắc ký hợp đồng',
      message: 'Kính mong Anh/Chị sắp xếp ký sớm giúp chúng tôi.',
      tone: 'formal',
      language: 'vi',
    };

    const remindHtml = renderLocale(
      'vi',
      <SignZaloHandoffPanel
        envelope={{
          id: routerState.id,
          title: 'Hợp đồng cung cấp dịch vụ',
          status: 'sent',
          sealStatus: null,
          sourceKind: 'standalone',
          sourceId: null,
          expiresAt: FUTURE_EXPIRES_AT,
          reminderMaxCount: 4,
        }}
        signers={[SAMPLE_LINK_SIGNER]}
        canManageLinks
        zaloRemindEnabled
        requestedMode="remind"
        mintedLinks={[]}
        initialVyResult={vyDraft}
      />,
      qc,
    );
    expect(remindHtml).toContain('data-zalo-mode="remind"');
    expect(remindHtml).toContain('sign-zalo-mode-invite');
    expect(remindHtml).toContain('sign-zalo-mode-remind');
    expect(remindHtml).toContain('sign-zalo-vy-btn');
    expect(remindHtml).toContain('sign-zalo-vy-apply-btn');
    expect(remindHtml).toContain('Kính mong Anh/Chị sắp xếp ký sớm giúp chúng tôi.');

    const disabledRemindHtml = renderLocale(
      'vi',
      <SignZaloHandoffPanel
        envelope={{
          id: routerState.id,
          title: 'Hợp đồng cung cấp dịch vụ',
          status: 'sent',
          sealStatus: null,
          sourceKind: 'standalone',
          sourceId: null,
          expiresAt: FUTURE_EXPIRES_AT,
        }}
        signers={[SAMPLE_LINK_SIGNER]}
        canManageLinks
        zaloRemindEnabled={false}
        requestedMode="remind"
        mintedLinks={[]}
      />,
      qc,
    );
    expect(disabledRemindHtml).toContain('data-zalo-mode="invite"');
    expect(disabledRemindHtml).not.toContain('sign-zalo-mode-remind');
    expect(disabledRemindHtml).not.toContain('sign-zalo-vy-btn');

    const completedHtml = renderLocale(
      'vi',
      <SignZaloHandoffPanel
        envelope={{
          id: routerState.id,
          title: 'Hợp đồng đã niêm phong',
          status: 'completed',
          sealStatus: 'sealed',
          sourceKind: 'standalone',
          sourceId: null,
          expiresAt: null,
          completedAt: '2026-12-05T09:30:00.000Z',
        }}
        signers={[SAMPLE_SIGNED_SIGNER]}
        canManageLinks
        zaloRemindEnabled
        mintedLinks={[]}
      />,
      qc,
    );
    expect(completedHtml).toContain('data-zalo-mode="completed"');
    expect(completedHtml).toContain('Hợp đồng đã niêm phong');
    expect(completedHtml).not.toContain('/-/sign');

    const completedDisabledHtml = renderLocale(
      'vi',
      <SignZaloHandoffPanel
        envelope={{
          id: routerState.id,
          title: 'Hợp đồng đã niêm phong',
          status: 'completed',
          sealStatus: 'sealed',
          sourceKind: 'standalone',
          sourceId: null,
          expiresAt: null,
          completedAt: '2026-12-05T09:30:00.000Z',
        }}
        signers={[SAMPLE_SIGNED_SIGNER]}
        canManageLinks
        zaloRemindEnabled={false}
        mintedLinks={[]}
      />,
      qc,
    );
    expect(completedDisabledHtml).toBe('');
  });

  it('renders Zalo handoff buttons in SignSmartRemindDialog and SignerPanel and renders expiryExtended timeline label', () => {
    const dialogWithEmailHtml = renderLocale(
      'vi',
      <SignSmartRemindDialog
        open
        onOpenChange={vi.fn()}
        envelopeId={routerState.id}
        docTitle="Hợp đồng dịch vụ"
        signers={[SAMPLE_EMAIL_SIGNER]}
        onSend={vi.fn()}
        onRemindViaZalo={vi.fn()}
      />,
    );
    expect(dialogWithEmailHtml).toContain('smart-remind-zalo-btn');

    const dialogLinkOnlyHtml = renderLocale(
      'vi',
      <SignSmartRemindDialog
        open
        onOpenChange={vi.fn()}
        envelopeId={routerState.id}
        docTitle="Hợp đồng dịch vụ"
        signers={[SAMPLE_LINK_SIGNER]}
        onSend={vi.fn()}
        onRemindViaZalo={vi.fn()}
      />,
    );
    expect(dialogLinkOnlyHtml).toContain('smart-remind-empty-alert');
    expect(dialogLinkOnlyHtml).toContain('smart-remind-zalo-btn');

    const signerPanelHtml = renderLocale(
      'vi',
      <SignerPanel
        envelopeStatus="sent"
        routingMode="parallel"
        signers={[SAMPLE_EMAIL_SIGNER, SAMPLE_LINK_SIGNER]}
        activeSignerId={SAMPLE_LINK_SIGNER.id}
        onSelectSigner={vi.fn()}
        onChangeRoutingMode={vi.fn()}
        onAddSigner={vi.fn()}
        onRemoveSigner={vi.fn()}
        onMoveSigner={vi.fn()}
        onRemindSigner={vi.fn()}
        onRemindViaZalo={vi.fn()}
      />,
    );
    expect(signerPanelHtml).toContain(`signer-remind-zalo-${SAMPLE_LINK_SIGNER.id}`);
    expect(signerPanelHtml).not.toContain(`signer-remind-zalo-${SAMPLE_EMAIL_SIGNER.id}`);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const detailData = {
      envelope: {
        id: routerState.id,
        title: 'Hợp đồng gia hạn',
        subject: null,
        message: null,
        status: 'sent',
        routingMode: 'parallel',
        sourceKind: 'standalone',
        sourceId: null,
        sourceFileId: '01900000-0000-7000-8000-000000000950',
        sourceSha256: 'a'.repeat(64),
        sealedFileId: null,
        sealedSha256: null,
        certificateFileId: null,
        certificateCode: null,
        inspectStatus: 'passed',
        sealStatus: null,
        pageCount: 1,
        expiresAt: FUTURE_EXPIRES_AT,
        autoRemindBeforeExpiry: true,
        autoRemindCadenceEnabled: true,
        reminderFirstDays: 2,
        reminderRepeatDays: 3,
        reminderMaxCount: 4,
        reminderCustomNote: null,
        sentAt: '2026-12-01T00:00:00.000Z',
        completedAt: null,
        voidedAt: null,
        expiredAt: null,
        version: 4,
        createdBy: '01900000-0000-7000-8000-000000000001',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-05T08:00:00.000Z',
        isDirectLink: false,
        shareSummaryWithSigners: false,
        sharedSummary: null,
        detectedTags: [],
      },
      documents: [],
      signers: [SAMPLE_EMAIL_SIGNER],
      fields: [],
      deposit: null,
      aiAnalysis: null,
    } as unknown as SignEnvelopeDetail;

    qc.setQueryData(['org', 'get'], { slug: 'acme', role: 'owner', members: [] });
    qc.setQueryData(['me', 'get'], {
      userId: '01900000-0000-7000-8000-000000000001',
      orgs: [{ slug: 'acme', role: 'owner' }],
    });
    qc.setQueryData(['sign', 'envelope', routerState.id], detailData);
    qc.setQueryData(['sign', 'events', routerState.id, 4], {
      envelopeId: routerState.id,
      events: [
        {
          id: '01900000-0000-7000-8000-000000000991',
          signerId: null,
          hostUserId: null,
          seq: 5,
          eventType: 'reminder_schedule_updated',
          actorType: 'user',
          actorId: '01900000-0000-7000-8000-000000000001',
          actorLabel: 'owner@example.com',
          documentSha256: 'a'.repeat(64),
          prevEventHash: null,
          eventHash: 'b'.repeat(64),
          payload: { kind: 'expiry_extended', expiresAt: FUTURE_EXPIRES_AT },
          occurredAt: '2026-12-05T08:30:00.000Z',
        },
      ],
    });

    const viPageHtml = renderLocale('vi', <SignEnvelopeDetailPage />, qc);
    expect(viPageHtml).toContain('sign-extend-expiry-open-btn');
    expect(viPageHtml).toContain('sign-event-label-expiry_extended');
    expect(viPageHtml).toContain('Gia hạn thời hạn ký');

    const enPageHtml = renderLocale('en', <SignEnvelopeDetailPage />, qc);
    expect(enPageHtml).toContain('Signing deadline extended');
  });

  it('maintains EN/VI i18n parity with zero em/en dashes and zero assistant wording', () => {
    const enEntries = [
      ...walkMessageStrings(en.sign.reminders, ['sign', 'reminders']),
      ...walkMessageStrings(en.sign.zaloHandoff, ['sign', 'zaloHandoff']),
      ...walkMessageStrings(en.sign.evidence.events, ['sign', 'evidence', 'events']),
    ];
    const viEntries = [
      ...walkMessageStrings(viCatalog.sign.reminders, ['sign', 'reminders']),
      ...walkMessageStrings(viCatalog.sign.zaloHandoff, ['sign', 'zaloHandoff']),
      ...walkMessageStrings(viCatalog.sign.evidence.events, ['sign', 'evidence', 'events']),
    ];
    expect(enEntries.map((e) => e.key).sort()).toEqual(viEntries.map((e) => e.key).sort());

    for (const entry of [...enEntries, ...viEntries]) {
      expect(entry.value, `em/en dash in ${entry.key}`).not.toMatch(/[\u2013\u2014]/);
      expect(entry.value.toLowerCase(), `assistant wording in ${entry.key}`).not.toContain('assistant');
      expect(entry.value.toLowerCase(), `tro ly wording in ${entry.key}`).not.toContain('trợ lý');
    }
  });
});
