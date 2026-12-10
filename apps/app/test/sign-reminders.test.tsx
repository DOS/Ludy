// SPDX-License-Identifier: AGPL-3.0-only
// Unit, RBAC, validation, Vy Smart Remind, timeline labels, and EN/VI i18n parity tests for eSign Slice 11b (#6520).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SignInviteDraftResult, SignReminderSettings } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignEnvelopeDetail, SignSignerRecord } from '../src/lib/sign-api.ts';
import {
  canEditEnvelopeCadence,
  canManageOrgReminders,
  getEligibleEmailRemindSigners,
  isSignerStalledAfterReminders,
  validateReminderCadenceInput,
} from '../src/lib/sign-reminders.ts';

const routerState = vi.hoisted(() => ({
  id: '01900000-0000-7000-8000-000000000701',
  slug: 'acme',
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => createElement('a', { href: to }, children),
    useParams: () => ({ id: routerState.id, slug: routerState.slug }),
    useNavigate: () => vi.fn(),
  };
});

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
const { SignEnvelopeCadenceCard } = await import('../src/components/sign/sign-envelope-cadence-card.tsx');
const {
  SignSmartRemindDialog,
  SMART_REMIND_ALL_TARGET,
  isRemindRateLimitError,
  resolveSmartRemindSubmitTarget,
} = await import('../src/components/sign/sign-smart-remind-dialog.tsx');
const { SignerPanel } = await import('../src/components/sign/signer-panel.tsx');
const { SignEnvelopeDetailPage } = await import('../src/routes/sign-envelope-detail.tsx');

const SAMPLE_ORG_SETTINGS: SignReminderSettings = {
  autoRemindEnabled: true,
  firstReminderDays: 2,
  repeatEveryDays: 4,
  maxReminders: 5,
  defaultReminderNote: 'Vui long kiem tra va ky ho so som.',
  defaultExpiryDays: null,
  autoRemindBeforeExpiryDefault: true,
  zaloRemindEnabled: true,
  approvalThresholdEnabled: false,
  approvalThresholdVnd: null,
  version: 3,
  updatedAt: '2026-12-05T08:00:00.000Z',
};

const SAMPLE_EMAIL_SIGNER = {
  id: '01900000-0000-7000-8000-000000000801',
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

const SAMPLE_STALLED_SIGNER = {
  ...SAMPLE_EMAIL_SIGNER,
  id: '01900000-0000-7000-8000-000000000802',
  routingOrder: 2,
  roleLabel: 'Ben B',
  name: 'Tran Thi B',
  email: 'signer-b@example.com',
  status: 'viewed',
  autoReminderCount: 3,
  lastAutoRemindedAt: '2026-12-04T10:00:00.000Z',
} satisfies SignSignerRecord;

const SAMPLE_LINK_SIGNER = {
  ...SAMPLE_EMAIL_SIGNER,
  id: '01900000-0000-7000-8000-000000000803',
  routingOrder: 3,
  name: 'Le Van Link',
  email: null,
  deliveryMode: 'link',
  autoReminderCount: 0,
  lastAutoRemindedAt: null,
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

describe('eSign Slice 11b: reminder cadence UI, Smart Remind, progress & timeline (#6520)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('validates cadence bounds (1..30, 1..30, 1..10, note <= 1000) and RBAC/stalled helpers', () => {
    expect(
      validateReminderCadenceInput({
        firstDaysRaw: '1',
        repeatDaysRaw: '30',
        maxCountRaw: '10',
        noteRaw: '  Nhac ky lich su  ',
      }),
    ).toEqual({
      ok: true,
      value: { firstDays: 1, repeatDays: 30, maxCount: 10, note: 'Nhac ky lich su' },
    });

    expect(
      validateReminderCadenceInput({ firstDaysRaw: '0', repeatDaysRaw: '3', maxCountRaw: '3', noteRaw: '' }),
    ).toEqual({ ok: false, error: 'firstDaysRange' });
    expect(
      validateReminderCadenceInput({ firstDaysRaw: '31', repeatDaysRaw: '3', maxCountRaw: '3', noteRaw: '' }),
    ).toEqual({ ok: false, error: 'firstDaysRange' });
    expect(
      validateReminderCadenceInput({ firstDaysRaw: '3', repeatDaysRaw: '0', maxCountRaw: '3', noteRaw: '' }),
    ).toEqual({ ok: false, error: 'repeatDaysRange' });
    expect(
      validateReminderCadenceInput({ firstDaysRaw: '3', repeatDaysRaw: '3.5', maxCountRaw: '3', noteRaw: '' }),
    ).toEqual({ ok: false, error: 'repeatDaysRange' });
    expect(
      validateReminderCadenceInput({ firstDaysRaw: '3', repeatDaysRaw: '3', maxCountRaw: '11', noteRaw: '' }),
    ).toEqual({ ok: false, error: 'maxCountRange' });
    expect(
      validateReminderCadenceInput({
        firstDaysRaw: '3',
        repeatDaysRaw: '3',
        maxCountRaw: '3',
        noteRaw: 'a'.repeat(1001),
      }),
    ).toEqual({ ok: false, error: 'noteTooLong' });

    expect(canManageOrgReminders('owner')).toBe(true);
    expect(canManageOrgReminders('admin')).toBe(true);
    expect(canManageOrgReminders('member')).toBe(false);
    expect(canManageOrgReminders('viewer')).toBe(false);

    const creatorId = '01900000-0000-7000-8000-000000000001';
    const otherId = '01900000-0000-7000-8000-000000000002';
    expect(
      canEditEnvelopeCadence({ role: 'member', currentUserId: creatorId, createdBy: creatorId, status: 'sent' }),
    ).toBe(true);
    expect(
      canEditEnvelopeCadence({ role: 'member', currentUserId: otherId, createdBy: creatorId, status: 'sent' }),
    ).toBe(false);
    expect(
      canEditEnvelopeCadence({ role: 'owner', currentUserId: otherId, createdBy: creatorId, status: 'completed' }),
    ).toBe(false);

    expect(
      getEligibleEmailRemindSigners([SAMPLE_EMAIL_SIGNER, SAMPLE_STALLED_SIGNER, SAMPLE_LINK_SIGNER]).map((s) => s.id),
    ).toEqual([SAMPLE_EMAIL_SIGNER.id, SAMPLE_STALLED_SIGNER.id]);

    expect(
      isSignerStalledAfterReminders(SAMPLE_EMAIL_SIGNER, {
        status: 'sent',
        autoRemindCadenceEnabled: true,
        reminderMaxCount: 3,
      }),
    ).toBe(false);
    expect(
      isSignerStalledAfterReminders(SAMPLE_STALLED_SIGNER, {
        status: 'sent',
        autoRemindCadenceEnabled: true,
        reminderMaxCount: 3,
      }),
    ).toBe(true);
    expect(
      isSignerStalledAfterReminders(SAMPLE_STALLED_SIGNER, {
        status: 'sent',
        autoRemindCadenceEnabled: false,
        reminderMaxCount: 3,
      }),
    ).toBe(false);
  });

  it('renders SignReminderSettingsView editable for owner/admin and read-only for member/viewer without bg-muted/30', () => {
    const ownerHtml = renderLocale(
      'vi',
      <SignReminderSettingsView
        role="owner"
        slug="acme"
        saved={SAMPLE_ORG_SETTINGS}
        configured
      />,
    );
    expect(ownerHtml).toContain('data-testid="sign-reminder-settings-card"');
    expect(ownerHtml).toContain('data-testid="sign-reminder-save-btn"');
    expect(ownerHtml).toContain('data-testid="sign-reminder-reset-btn"');
    expect(ownerHtml).not.toContain('data-testid="sign-reminder-readonly-notice"');
    expect(ownerHtml).not.toContain('bg-muted/30');
    expect(ownerHtml).toContain('Vui long kiem tra va ky ho so som.');
    assertPairedLabels(ownerHtml);

    const memberHtml = renderLocale(
      'en',
      <SignReminderSettingsView
        role="member"
        slug="acme"
        saved={SAMPLE_ORG_SETTINGS}
        configured
      />,
    );
    expect(memberHtml).toContain('data-testid="sign-reminder-readonly-notice"');
    expect(memberHtml).not.toContain('data-testid="sign-reminder-save-btn"');
    expect(memberHtml).not.toContain('data-testid="sign-reminder-reset-btn"');
    expect(memberHtml).not.toContain('bg-muted/30');
    assertPairedLabels(memberHtml);
  });

  it('renders SignEnvelopeCadenceCard with stalled warning, edit gating, and closed-status read-only view', () => {
    const editableHtml = renderLocale(
      'vi',
      <SignEnvelopeCadenceCard
        envelopeId={routerState.id}
        envelopeStatus="in_progress"
        autoRemindCadenceEnabled
        reminderFirstDays={2}
        reminderRepeatDays={3}
        reminderMaxCount={3}
        reminderCustomNote="Xin vui long ky truoc thu Sau."
        canEdit
        hasStalledSigner
        canManualRemind
        onOpenSmartRemind={vi.fn()}
      />,
    );
    expect(editableHtml).toContain('data-testid="sign-envelope-cadence-card"');
    expect(editableHtml).toContain('data-testid="env-cadence-stalled-alert"');
    expect(editableHtml).toContain('data-testid="env-cadence-stalled-remind-btn"');
    expect(editableHtml).toContain('data-testid="env-cadence-save-btn"');
    assertPairedLabels(editableHtml);

    const readOnlyHtml = renderLocale(
      'en',
      <SignEnvelopeCadenceCard
        envelopeId={routerState.id}
        envelopeStatus="sent"
        autoRemindCadenceEnabled={false}
        canEdit={false}
      />,
    );
    expect(readOnlyHtml).toContain('data-testid="env-cadence-readonly-notice"');
    expect(readOnlyHtml).not.toContain('data-testid="env-cadence-save-btn"');

    const closedHtml = renderLocale(
      'en',
      <SignEnvelopeCadenceCard
        envelopeId={routerState.id}
        envelopeStatus="completed"
        autoRemindCadenceEnabled
        canEdit
      />,
    );
    expect(closedHtml).toContain('data-testid="env-cadence-closed-notice"');
    expect(closedHtml).not.toContain('data-testid="env-cadence-save-btn"');
  });

  it('renders SignerPanel progress badges (X/Y), lastAutoRemindedAt, stalled badge, and omits Remind for CC email signers', () => {
    const ccEmailSigner = {
      ...SAMPLE_EMAIL_SIGNER,
      id: '01900000-0000-7000-8000-000000000804',
      routingOrder: 4,
      signerRole: 'cc' as const,
      name: 'Ke toan CC',
      email: 'cc@example.com',
    } satisfies SignSignerRecord;

    const html = renderLocale(
      'en',
      <SignerPanel
        envelopeStatus="in_progress"
        routingMode="parallel"
        autoRemindCadenceEnabled
        reminderMaxCount={3}
        signers={[SAMPLE_EMAIL_SIGNER, SAMPLE_STALLED_SIGNER, SAMPLE_LINK_SIGNER, ccEmailSigner]}
        activeSignerId={SAMPLE_EMAIL_SIGNER.id}
        onSelectSigner={vi.fn()}
        onChangeRoutingMode={vi.fn()}
        onAddSigner={vi.fn(async () => {})}
        onRemoveSigner={vi.fn(async () => {})}
        onMoveSigner={vi.fn(async () => {})}
        onRemindSigner={vi.fn(async () => {})}
      />,
    );
    expect(html).toContain(`data-testid="signer-auto-remind-progress-${SAMPLE_EMAIL_SIGNER.id}"`);
    expect(html).toContain('Auto-reminded 2/3');
    expect(html).not.toContain(`data-testid="signer-stalled-badge-${SAMPLE_EMAIL_SIGNER.id}"`);
    expect(html).toContain(`data-testid="signer-auto-remind-progress-${SAMPLE_STALLED_SIGNER.id}"`);
    expect(html).toContain('Auto-reminded 3/3');
    expect(html).toContain(`data-testid="signer-stalled-badge-${SAMPLE_STALLED_SIGNER.id}"`);
    expect(html).toContain(`data-testid="signer-last-auto-reminded-${SAMPLE_STALLED_SIGNER.id}"`);
    // Only the 2 eligible non-CC email signers show the row Remind button (not link-only or CC).
    expect(html.match(/>Remind<\/button>/g)).toHaveLength(2);
  });

  it('renders SignSmartRemindDialog with target selector, VyInviteComposer Apply proposal, and rate-limit detection', () => {
    const draftResult: SignInviteDraftResult = {
      ai: 'used',
      tainted: true,
      subject: 'Nho ky hop dong dich vu',
      message: 'Kinh gui Anh/Chi, vui long hoan tat ky tai lieu qua lien ket email.',
      tone: 'formal',
      language: 'vi',
    };

    const html = renderLocale(
      'vi',
      <SignSmartRemindDialog
        open
        onOpenChange={vi.fn()}
        envelopeId={routerState.id}
        docTitle="Hop dong dich vu 2026"
        signers={[SAMPLE_EMAIL_SIGNER, SAMPLE_STALLED_SIGNER, SAMPLE_LINK_SIGNER]}
        initialSignerId={SAMPLE_STALLED_SIGNER.id}
        initialDraftResult={draftResult}
        onSend={vi.fn(async () => ({ remindedSignerIds: [SAMPLE_STALLED_SIGNER.id] }))}
      />,
    );
    expect(html).toContain('data-testid="sign-smart-remind-dialog"');
    expect(html).toContain('data-testid="smart-remind-target-select"');
    expect(html).toContain('data-testid="smart-remind-subject-input"');
    expect(html).toContain('data-testid="smart-remind-message-input"');
    expect(html).toContain('data-testid="sign-smart-remind-vy-btn"');
    expect(html).toContain('data-testid="sign-smart-remind-vy-proposal"');
    expect(html).toContain('data-testid="sign-smart-remind-vy-apply-btn"');
    expect(html).toContain('data-testid="smart-remind-submit-btn"');
    expect(html).toContain('Nho ky hop dong dich vu');
    expect(html).not.toContain('Le Van Link');
    assertPairedLabels(html);

    expect(isRemindRateLimitError({ code: 'SIGN_REMIND_RATE_LIMITED', status: 429 })).toBe(true);
    expect(isRemindRateLimitError({ status: 429 })).toBe(true);
    expect(isRemindRateLimitError({ code: 'SIGN_ENVELOPE_NOT_ACTIVE', status: 409 })).toBe(false);

    // Opening with an ineligible initialSignerId never falls back to broadcasting to all signers.
    const onSendMock = vi.fn(async () => ({ remindedSignerIds: [] }));
    const unavailableHtml = renderLocale(
      'en',
      <SignSmartRemindDialog
        open
        onOpenChange={vi.fn()}
        envelopeId={routerState.id}
        docTitle="Hop dong dich vu 2026"
        signers={[SAMPLE_EMAIL_SIGNER, SAMPLE_STALLED_SIGNER, SAMPLE_LINK_SIGNER]}
        initialSignerId={SAMPLE_LINK_SIGNER.id}
        onSend={onSendMock}
      />,
    );
    expect(unavailableHtml).toContain('data-testid="smart-remind-unavailable-alert"');
    expect(unavailableHtml).toMatch(/disabled=""[^>]*data-testid="smart-remind-submit-btn"|data-testid="smart-remind-submit-btn"[^>]*disabled=""/);
    expect(resolveSmartRemindSubmitTarget(SAMPLE_LINK_SIGNER.id, [SAMPLE_EMAIL_SIGNER])).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(resolveSmartRemindSubmitTarget(SMART_REMIND_ALL_TARGET, [SAMPLE_EMAIL_SIGNER])).toEqual({
      ok: true,
      signerId: undefined,
    });
    expect(onSendMock).not.toHaveBeenCalled();
  });

  it('hydrates SignEnvelopeDetailPage with cadence editor, progress badges, and localized timeline labels', () => {
    const ownerId = '01900000-0000-7000-8000-000000000001';
    const detail: SignEnvelopeDetail = {
      envelope: {
        id: routerState.id,
        title: 'Hop dong dich vu 2026',
        subject: 'Moi ky hop dong',
        message: 'Vui long xem va ky.',
        status: 'in_progress',
        routingMode: 'parallel',
        allowDelegation: false,
        sourceKind: 'standalone',
        sourceId: null,
        isDirectLink: false,
        parentEnvelopeId: null,
        relationshipKind: null,
        sourceFileId: '01900000-0000-7000-8000-000000000099',
        sourceSha256: 'a'.repeat(64),
        inspectStatus: 'passed',
        inspectError: null,
        pageCount: 1,
        pageDimensions: [{ page: 1, widthPt: 595, heightPt: 842, rotation: 0 }],
        detectedTags: [],
        shareSummaryWithSigners: false,
        sharedSummary: null,
        sealedFileId: null,
        sealedSha256: null,
        sealStatus: null,
        certificateFileId: null,
        certificateSha256: null,
        certificateCode: null,
        autoRemindBeforeExpiry: true,
        autoRemindCadenceEnabled: true,
        reminderFirstDays: 2,
        reminderRepeatDays: 3,
        reminderMaxCount: 3,
        reminderCustomNote: 'Ghi chu nhac ky rieng.',
        expiresAt: null,
        sentAt: '2026-12-01T00:00:00.000Z',
        completedAt: null,
        declinedAt: null,
        declineAcknowledgedAt: null,
        voidedAt: null,
        voidedBy: null,
        voidReason: null,
        expiredAt: null,
        version: 4,
        createdBy: ownerId,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-04T10:00:00.000Z',
      },
      signers: [SAMPLE_EMAIL_SIGNER, SAMPLE_STALLED_SIGNER],
      fields: [],
      documents: [],
      deposit: null,
    };

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['me', 'get'], {
      userId: ownerId,
      orgs: [{ orgId: 'org-1', slug: routerState.slug, role: 'owner' }],
    });
    qc.setQueryData(['org', 'get'], { orgId: 'org-1', slug: routerState.slug, role: 'owner', members: [] });
    qc.setQueryData(['sign', 'envelope', routerState.id], detail);
    qc.setQueryData(['sign', 'events', routerState.id, 4], {
      envelopeId: routerState.id,
      events: [
        {
          id: 'ev-1',
          signerId: null,
          hostUserId: null,
          seq: 2,
          eventType: 'reminder_schedule_updated',
          actorType: 'user',
          actorId: ownerId,
          actorLabel: `user:${ownerId}`,
          documentSha256: 'a'.repeat(64),
          prevEventHash: null,
          eventHash: 'h1',
          payload: {},
          occurredAt: '2026-12-02T09:00:00.000Z',
        },
        {
          id: 'ev-2',
          signerId: SAMPLE_STALLED_SIGNER.id,
          hostUserId: null,
          seq: 3,
          eventType: 'signer_auto_reminded',
          actorType: 'system',
          actorId: null,
          actorLabel: 'system:worker',
          documentSha256: 'a'.repeat(64),
          prevEventHash: 'h1',
          eventHash: 'h2',
          payload: {},
          occurredAt: '2026-12-04T10:00:00.000Z',
        },
      ],
    });

    const viHtml = renderLocale('vi', <SignEnvelopeDetailPage />, qc);
    expect(viHtml).toContain('data-testid="sign-smart-remind-open-btn"');
    expect(viHtml).toContain('data-testid="sign-envelope-cadence-card"');
    expect(viHtml).toContain('data-testid="env-cadence-stalled-alert"');
    expect(viHtml).toContain('data-testid="sign-event-label-reminder_schedule_updated"');
    expect(viHtml).toContain('Đã cập nhật lịch nhắc tự động');
    expect(viHtml).toContain('data-testid="sign-event-label-signer_auto_reminded"');
    expect(viHtml).toContain('Đã gửi nhắc tự động theo lịch');

    const enHtml = renderLocale('en', <SignEnvelopeDetailPage />, qc);
    expect(enHtml).toContain('Auto-reminder schedule updated');
    expect(enHtml).toContain('Automatic cadence reminder sent');
  });

  it('maintains EN/VI i18n parity and terminology hygiene for sign.reminders and sign.evidence.events', () => {
    const enReminders = walkMessageStrings(en.sign.reminders, ['sign', 'reminders']);
    const viReminders = walkMessageStrings(viCatalog.sign.reminders, ['sign', 'reminders']);
    expect(enReminders.map((x) => x.key)).toEqual(viReminders.map((x) => x.key));

    const enEvents = walkMessageStrings(en.sign.evidence.events, ['sign', 'evidence', 'events']);
    const viEvents = walkMessageStrings(viCatalog.sign.evidence.events, ['sign', 'evidence', 'events']);
    expect(enEvents.map((x) => x.key)).toEqual(viEvents.map((x) => x.key));

    for (const item of [...enReminders, ...viReminders, ...enEvents, ...viEvents]) {
      expect(item.value.toLowerCase(), `${item.key} must not contain assistant`).not.toContain('assistant');
      expect(item.value.toLowerCase(), `${item.key} must not contain tro ly`).not.toContain('trợ lý');
      expect(item.value, `${item.key} must not contain em dash`).not.toContain('—');
      expect(item.value, `${item.key} must not contain en dash`).not.toContain('–');
    }
  });
});
