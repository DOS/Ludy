// SPDX-License-Identifier: AGPL-3.0-only
// Unit, SSR, and mounted DOM tests for eSign Wave 23 package D (#8636):
//   1. #8622: unsaved USD formula deposit warning + duplicate key guard in computeDepositPreview and
//      runDryRunDeterministicFlowCheck, plus read-only unsaved-edits Vy hint in SignSignerDryRunDialog
//      and createTemplateDraftRevisionTracker.hasDirtyRoles.
//   2. #8523: zSignEnvelopeSummary.declinedAt contract field + closedAtOf / buildClosedRecoveryQueue
//      declinedAt ?? updatedAt window filtering and recency sorting.
//   3. #8375: zSignSignerRemoveInput.onlyIfNoFields contract field + CloneEnvelopeDialog rollback
//      forwarding { onlyIfNoFields: true } to signApi.removeSigner.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  zSignEnvelopeSummary,
  zSignSignerRemoveInput,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignFieldRecord, SignSignerRecord } from '../src/lib/sign-api.ts';
import {
  buildClosedRecoveryQueue,
  closedAtOf,
  type ClosedRecoveryEnvelope,
} from '../src/lib/sign-closed-recovery.ts';
import {
  buildInitialDryRunSamples,
  getDryRunPreviewCopy,
  runDryRunDeterministicFlowCheck,
  simulateDryRunForRole,
  type DryRunDepositInput,
  type DryRunDocumentInput,
  type DryRunFieldInput,
  type DryRunRoleInput,
} from '../src/lib/sign-signer-dry-run.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const aiState = vi.hoisted(() => ({
  status: 'ready' as 'ready' | 'off' | 'budgetStop',
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) =>
      createElement('a', { href: to }, children),
    useParams: () => ({ slug: 'acme' }),
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: aiState.status,
    resetAt: null,
    percent: null,
  }),
}));

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiBase: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  rpcUrl: () => 'http://localhost:8080/api/rpc',
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'acme',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    client: {},
    orpc: {
      ai: {
        meter: {
          queryOptions: (options?: { input?: unknown }) => ({
            queryKey: ['ai', 'meter', options?.input],
            queryFn: async () => undefined,
          }),
        },
      },
    },
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'acme',
    isStepUpRequired: () => false,
  };
});

const signApiMock = vi.hoisted(() => ({
  suggestTemplateFields: vi.fn(),
  suggestAiLogic: vi.fn(),
  checkIntake: vi.fn(),
  duplicateEnvelope: vi.fn(),
  getEnvelope: vi.fn(),
  addSigner: vi.fn(),
  setFields: vi.fn(),
  removeSigner: vi.fn(),
}));

vi.mock('../src/lib/sign-api.ts', () => ({
  signApi: signApiMock,
  isSignDocxFile: () => false,
  SIGN_UPLOAD_ACCEPT: 'application/pdf,.pdf',
  SIGN_PACKET_MAX_BYTES: 25 * 1024 * 1024,
}));

vi.mock('../src/lib/toast.ts', () => ({ toast: vi.fn() }));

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

// Install scoped DOM before loading react-dom/client so React 19 attaches delegated listeners cleanly.
const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { SignSignerDryRunDialog, SignSignerDryRunView } = await import(
  '../src/components/sign/sign-signer-dry-run-dialog.tsx'
);
const { CloneEnvelopeDialog } = await import(
  '../src/components/sign/clone-envelope-dialog.tsx'
);
const { createTemplateDraftRevisionTracker } = await import(
  '../src/routes/sign-templates.tsx'
);

const DASH_RE = /[\u2013\u2014]/;

function uid(n: number): string {
  return `01950000-0000-7000-8000-${String(n).padStart(12, '0')}`;
}

const DOCS: readonly DryRunDocumentInput[] = [
  { id: uid(1), docIndex: 1, title: 'Hợp đồng dịch vụ', pageCount: 2 },
];

const ROLES: readonly DryRunRoleInput[] = [
  {
    id: uid(10),
    roleKey: 'party_b',
    signerRole: 'signer',
    roleLabel: 'Bên B',
    name: 'Công ty Minh Phát',
    routingOrder: 1,
    deliveryMode: 'email',
    requireEmailOtp: false,
    email: 'minhphat@example.vn',
  },
];

function renderStatic(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('#8622 sender dry-run USD formula deposit warning and unsaved-edits Vy hint', () => {
  const deposit: DryRunDepositInput = {
    amountMode: 'formula',
    amount: null,
    formulaFieldKey: 'tong_usd',
    depositPercent: 30,
    memoToken: 'CK-ABCDEFGH',
    dueDays: 3,
  };

  it('flags SIGN_DEPOSIT_CURRENCY_MISMATCH on unsaved USD formula deposit instead of formatting USD as VND', () => {
    const fields: readonly DryRunFieldInput[] = [
      {
        id: uid(101),
        signerId: uid(10),
        fieldKey: 'don_gia',
        fieldType: 'number',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.2,
        label: 'Đơn giá USD',
        required: true,
        valueText: '1500',
      },
      {
        id: uid(102),
        signerId: uid(10),
        fieldKey: 'tong_usd',
        fieldType: 'formula',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.3,
        label: 'Tổng USD',
        required: false,
        formula: {
          expression: 'don_gia * 2',
          decimals: 2,
          currency: 'USD',
        },
      },
      {
        id: uid(103),
        signerId: uid(10),
        fieldKey: 'chu_ky',
        fieldType: 'signature',
        pageNumber: 1,
        xNorm: 0.5,
        yNorm: 0.75,
        label: 'Chữ ký',
        required: true,
      },
    ];

    const samples = buildInitialDryRunSamples(fields);
    const sim = simulateDryRunForRole({
      roles: ROLES,
      activeRoleId: uid(10),
      fields,
      documents: DOCS,
      fallbackTitle: 'Hợp đồng USD',
      routingMode: 'parallel',
      sourceKind: 'standalone',
      deposit,
      samples,
      previewLanguage: 'vi',
    });

    expect(sim.depositPreview).not.toBeNull();
    expect(sim.depositPreview?.warningCode).toBe('SIGN_DEPOSIT_CURRENCY_MISMATCH');
    expect(sim.depositPreview?.formattedAmount).toBeNull();
    expect(sim.depositPreview?.rawAmount).toBeNull();
    expect(sim.gates.find((g) => g.kind === 'vietqr_deposit')?.detail).toBeNull();

    const check = runDryRunDeterministicFlowCheck({
      roles: ROLES,
      fields,
      routingMode: 'parallel',
      deposit,
      sourceKind: 'standalone',
      samples,
    });
    expect(check.ok).toBe(false);
    expect(check.criticalCount).toBe(1);
    expect(check.findings.map((f) => f.code)).toEqual(['SIGN_DEPOSIT_CURRENCY_MISMATCH']);
    expect(check.findings[0]?.referencedKey).toBe('tong_usd');

    // Confidential sources never run VietQR deposit checks.
    const confidentialCheck = runDryRunDeterministicFlowCheck({
      roles: ROLES,
      fields,
      routingMode: 'parallel',
      deposit,
      sourceKind: 'hr_contract',
      samples,
    });
    expect(confidentialCheck.ok).toBe(true);
    expect(confidentialCheck.findings).toEqual([]);

    for (const locale of ['vi', 'en'] as const) {
      const html = renderStatic(
        <SignSignerDryRunView
          roles={ROLES}
          activeRoleId={uid(10)}
          onSelectRole={() => undefined}
          viewport="desktop"
          onSelectViewport={() => undefined}
          previewLanguage={locale}
          onSelectLanguage={() => undefined}
          fields={fields}
          documents={DOCS}
          fallbackTitle="Hợp đồng USD"
          routingMode="parallel"
          sourceKind="standalone"
          deposit={deposit}
          samples={samples}
          onUpdateSample={() => undefined}
          onResetSamples={() => undefined}
          announcement=""
          vyState={{ phase: 'ready', source: 'deterministic', deterministic: check }}
          aiOffOrBudgetStop={false}
          onRunVyCheck={() => undefined}
        />,
        locale,
      );
      expect(html).toContain('data-testid="sign-dry-run-deposit-warning"');
      expect(html).toContain('data-testid="sign-dry-run-finding-SIGN_DEPOSIT_CURRENCY_MISMATCH"');
      expect(html).not.toContain('900 VND');
    }
  });

  it('flags duplicate formulaFieldKey on VietQR deposit preview and deterministic flow check', () => {
    const dupFields: readonly DryRunFieldInput[] = [
      {
        id: uid(201),
        signerId: uid(10),
        fieldKey: 'tong_usd',
        fieldType: 'number',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.2,
        label: 'Số tiền A',
        required: true,
        valueText: '500000',
      },
      {
        id: uid(202),
        signerId: uid(10),
        fieldKey: 'tong_usd',
        fieldType: 'number',
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.3,
        label: 'Số tiền B',
        required: true,
        valueText: '800000',
      },
      {
        id: uid(203),
        signerId: uid(10),
        fieldKey: 'chu_ky',
        fieldType: 'signature',
        pageNumber: 1,
        xNorm: 0.5,
        yNorm: 0.75,
        label: 'Chữ ký',
        required: true,
      },
    ];

    const samples = buildInitialDryRunSamples(dupFields);
    const sim = simulateDryRunForRole({
      roles: ROLES,
      activeRoleId: uid(10),
      fields: dupFields,
      documents: DOCS,
      fallbackTitle: 'Hợp đồng trùng khóa',
      routingMode: 'parallel',
      sourceKind: 'standalone',
      deposit,
      samples,
      previewLanguage: 'en',
    });

    expect(sim.depositPreview?.warningCode).toBe('SIGN_DEPOSIT_DUPLICATE_KEY');
    expect(sim.depositPreview?.formattedAmount).toBeNull();

    const check = runDryRunDeterministicFlowCheck({
      roles: ROLES,
      fields: dupFields,
      routingMode: 'parallel',
      deposit,
      sourceKind: 'standalone',
      samples,
    });
    expect(check.ok).toBe(false);
    expect(check.findings.map((f) => f.code)).toEqual(['DEPOSIT_FORMULA_MISSING_REF']);
  });

  it('shows read-only unsaved-changes hint in Vy section only when hasUnsavedChanges is true, and tracks dirty template roles', async () => {
    const cleanFields: readonly DryRunFieldInput[] = [
      {
        id: uid(301),
        signerId: uid(10),
        fieldKey: 'chu_ky',
        fieldType: 'signature',
        pageNumber: 1,
        xNorm: 0.5,
        yNorm: 0.75,
        label: 'Chữ ký',
        required: true,
      },
    ];

    const cleanHtml = renderStatic(
      <SignSignerDryRunView
        roles={ROLES}
        activeRoleId={uid(10)}
        onSelectRole={() => undefined}
        viewport="desktop"
        onSelectViewport={() => undefined}
        previewLanguage="vi"
        onSelectLanguage={() => undefined}
        fields={cleanFields}
        documents={DOCS}
        fallbackTitle="Hợp đồng"
        routingMode="parallel"
        samples={{}}
        onUpdateSample={() => undefined}
        onResetSamples={() => undefined}
        announcement=""
        vyState={{ phase: 'idle' }}
        aiOffOrBudgetStop={false}
        hasUnsavedChanges={false}
        onRunVyCheck={() => undefined}
      />,
      'vi',
    );
    expect(cleanHtml).not.toContain('sign-dry-run-vy-unsaved-hint');

    for (const locale of ['vi', 'en'] as const) {
      const dirtyHtml = renderStatic(
        <SignSignerDryRunView
          roles={ROLES}
          activeRoleId={uid(10)}
          onSelectRole={() => undefined}
          viewport="desktop"
          onSelectViewport={() => undefined}
          previewLanguage={locale}
          onSelectLanguage={() => undefined}
          fields={cleanFields}
          documents={DOCS}
          fallbackTitle="Hợp đồng"
          routingMode="parallel"
          samples={{}}
          onUpdateSample={() => undefined}
          onResetSamples={() => undefined}
          announcement=""
          vyState={{ phase: 'idle' }}
          aiOffOrBudgetStop={false}
          hasUnsavedChanges
          onRunVyCheck={() => undefined}
        />,
        locale,
      );
      expect(dirtyHtml).toContain('data-testid="sign-dry-run-vy-unsaved-hint"');
      const expectedText =
        locale === 'vi'
          ? viCatalog.sign.signerDryRun.vyUnsavedChangesHint
          : en.sign.signerDryRun.vyUnsavedChangesHint;
      expect(dirtyHtml).toContain(expectedText);
    }

    const tracker = createTemplateDraftRevisionTracker();
    const tplId = uid(77);
    tracker.onDetailEffect(tplId, 1);
    expect(tracker.hasDirtyRoles(tplId)).toBe(false);
    expect(tracker.hasDirtyFields(tplId)).toBe(false);
    const rolesRev = tracker.markRolesEdited(tplId);
    expect(tracker.hasDirtyRoles(tplId)).toBe(true);
    expect(tracker.acceptSavedRoles(tplId, rolesRev, 2)).toBe(true);
    expect(tracker.hasDirtyRoles(tplId)).toBe(false);

    // Also verify SignSignerDryRunDialog forwards hasUnsavedChanges and keeps polite live region empty on open.
    const dialogDom = createScopedDomHarness();
    try {
      const body = dialogDom.installScopedDom();
      const container = new FakeDomNode(1, 'div');
      body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      dialogDom.setMountedRoot(root);
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      await act(async () => {
        root.render(
          <QueryClientProvider client={qc}>
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <SignSignerDryRunDialog
                open
                onOpenChange={() => undefined}
                mode="envelope"
                envelopeId={uid(88)}
                envelopeStatus="draft"
                title="Hợp đồng đang sửa"
                routingMode="parallel"
                roles={ROLES}
                fields={cleanFields}
                documents={DOCS}
                canWrite
                hasUnsavedChanges
              />
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      expect(container.querySelector('[data-testid="sign-dry-run-live"]')?.textContent).toBe('');
      expect(
        container.querySelector('[data-testid="sign-dry-run-vy-unsaved-hint"]')?.textContent,
      ).toBe(viCatalog.sign.signerDryRun.vyUnsavedChangesHint);
    } finally {
      await dialogDom.teardownScopedDom();
    }
  });
});

describe('#8523 declinedAt contract exposure and closed-contract recovery sorting', () => {
  const NOW_MS = Date.parse('2026-12-10T05:00:00.000Z');

  function daysAgo(days: number): string {
    return new Date(NOW_MS - days * 86_400_000).toISOString();
  }

  function makeDeclined(
    n: number,
    overrides: Partial<ClosedRecoveryEnvelope>,
  ): ClosedRecoveryEnvelope {
    return {
      id: uid(n),
      title: `Hợp đồng dịch vụ ${String(n)}`,
      status: 'declined',
      sourceKind: 'upload',
      updatedAt: daysAgo(1),
      declinedAt: null,
      voidedAt: null,
      expiredAt: null,
      recipients: [{ displayName: `Chị Lan ${String(n)}`, status: 'declined', signerRole: 'signer' }],
      ...overrides,
    };
  }

  it('validates declinedAt on zSignEnvelopeSummary and uses declinedAt ?? updatedAt for windowing and sorting', () => {
    const baseSummary = {
      id: uid(1),
      title: 'Hợp đồng thiết kế',
      status: 'declined' as const,
      routingMode: 'parallel' as const,
      sourceKind: 'standalone' as const,
      sourceId: null,
      sourceFileId: uid(2),
      inspectStatus: 'passed' as const,
      sealStatus: null,
      certificateCode: null,
      pageCount: 2,
      expiresAt: null,
      sentAt: daysAgo(12),
      completedAt: null,
      declinedAt: daysAgo(10),
      declineAcknowledgedAt: daysAgo(1),
      voidedAt: null,
      expiredAt: null,
      version: 3,
      createdBy: uid(3),
      createdAt: daysAgo(15),
      updatedAt: daysAgo(1),
      signerSummary: { total: 1, signed: 0, waitingForMe: false },
    };
    expect(zSignEnvelopeSummary.parse(baseSummary).declinedAt).toBe(daysAgo(10));
    const { declinedAt: _omitted, ...withoutDeclinedAt } = baseSummary;
    expect(zSignEnvelopeSummary.parse(withoutDeclinedAt).declinedAt).toBeUndefined();

    // closedAtOf prefers declinedAt and falls back to updatedAt when null, missing, or invalid.
    expect(closedAtOf(makeDeclined(1, { declinedAt: daysAgo(10), updatedAt: daysAgo(1) }))).toBe(
      daysAgo(10),
    );
    expect(closedAtOf(makeDeclined(2, { declinedAt: null, updatedAt: daysAgo(4) }))).toBe(daysAgo(4));
    expect(closedAtOf(makeDeclined(3, { declinedAt: 'invalid', updatedAt: daysAgo(6) }))).toBe(
      daysAgo(6),
    );

    // An old decline acknowledged yesterday stays out of the 30-day window and sorts behind a newer decline.
    const oldAcknowledged = makeDeclined(11, {
      declinedAt: daysAgo(45),
      updatedAt: daysAgo(1),
    });
    const declinedTenDaysAgoAckToday = makeDeclined(12, {
      declinedAt: daysAgo(10),
      updatedAt: daysAgo(0),
    });
    const declinedTwoDaysAgoUnacked = makeDeclined(13, {
      declinedAt: daysAgo(2),
      updatedAt: daysAgo(2),
    });

    const thirtyDayQueue = buildClosedRecoveryQueue({
      declined: [oldAcknowledged, declinedTenDaysAgoAckToday, declinedTwoDaysAgoUnacked],
      nowMs: NOW_MS,
      windowDays: 30,
    });
    expect(thirtyDayQueue.groups[0]?.rows.map((r) => r.envelopeId)).toEqual([
      uid(13),
      uid(12),
    ]);
    expect(thirtyDayQueue.groups[0]?.rows[0]?.displayYmd).toBe('2026-12-08');
    expect(thirtyDayQueue.groups[0]?.rows[1]?.displayYmd).toBe('2026-11-30');

    const ninetyDayQueue = buildClosedRecoveryQueue({
      declined: [oldAcknowledged, declinedTenDaysAgoAckToday, declinedTwoDaysAgoUnacked],
      nowMs: NOW_MS,
      windowDays: 90,
    });
    expect(ninetyDayQueue.groups[0]?.rows.map((r) => r.envelopeId)).toEqual([
      uid(13),
      uid(12),
      uid(11),
    ]);
  });
});

describe('#8375 onlyIfNoFields contract guard and CloneEnvelopeDialog rollback wiring', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    vi.clearAllMocks();
    await domHarness.teardownScopedDom();
  });

  it('accepts optional onlyIfNoFields boolean on zSignSignerRemoveInput', () => {
    expect(
      zSignSignerRemoveInput.parse({
        envelopeId: uid(1),
        signerId: uid(2),
        onlyIfNoFields: true,
      }).onlyIfNoFields,
    ).toBe(true);
    expect(
      zSignSignerRemoveInput.parse({
        envelopeId: uid(1),
        signerId: uid(2),
      }).onlyIfNoFields,
    ).toBeUndefined();
  });

  it('passes { onlyIfNoFields: true } on CloneEnvelopeDialog rollback removeSigner when setFields is refused', async () => {
    const origSigner: SignSignerRecord = {
      id: uid(21),
      routingOrder: 1,
      signerRole: 'signer',
      roleLabel: 'Bên B',
      name: 'Công ty Cũ',
      email: 'cu@example.vn',
      phone: '+84 901 111 22',
      deliveryMode: 'email',
      requireEmailOtp: false,
      status: 'pending',
      tokenLastRemindedAt: null,
      viewedAt: null,
      signedAt: null,
      declinedAt: null,
      declineReason: null,
      otpVerifiedAt: null,
      signatureKind: null,
      consentAcceptedAt: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    const origField: SignFieldRecord = {
      id: uid(31),
      documentId: uid(41),
      signerId: uid(21),
      fieldKey: 'sig_b',
      fieldType: 'signature',
      pageNumber: 1,
      xNorm: 0.2,
      yNorm: 0.7,
      wNorm: 0.25,
      hNorm: 0.06,
      label: 'Chữ ký Bên B',
      required: true,
      proposedByAi: false,
      fontSizePt: null,
      valueText: null,
      valueChecked: null,
      filledAt: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    };

    const dupEnvId = uid(50);
    const clonedOldSignerId = uid(51);
    const addedNewSignerId = uid(52);

    signApiMock.duplicateEnvelope.mockResolvedValue({ envelopeId: dupEnvId });
    signApiMock.getEnvelope
      .mockResolvedValueOnce({
        envelope: { id: dupEnvId },
        signers: [{ ...origSigner, id: clonedOldSignerId }],
        fields: [{ ...origField, signerId: clonedOldSignerId }],
      })
      .mockResolvedValueOnce({
        envelope: { id: dupEnvId },
        signers: [
          { ...origSigner, id: clonedOldSignerId },
          { ...origSigner, id: addedNewSignerId, name: 'Đối tác Mới', email: 'moi@example.vn' },
        ],
        fields: [{ ...origField, signerId: clonedOldSignerId }],
      });
    signApiMock.addSigner.mockResolvedValue({ signerId: addedNewSignerId });
    signApiMock.setFields.mockRejectedValue(
      Object.assign(new Error('SIGN_INVALID_FIELD'), { code: 'SIGN_INVALID_FIELD', status: 422 }),
    );
    signApiMock.removeSigner.mockResolvedValue({
      envelopeId: dupEnvId,
      removedSignerId: addedNewSignerId,
      version: 3,
    });

    const onCompleted = vi.fn();
    const onOpenChange = vi.fn();

    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <CloneEnvelopeDialog
            open
            onOpenChange={onOpenChange}
            envelopeId={uid(20)}
            envelopeTitle="Hợp đồng gốc"
            canDuplicate
            documentCount={1}
            signers={[origSigner]}
            fields={[origField]}
            directoryOptions={[
              {
                key: 'dir-new',
                name: 'Đối tác Mới',
                email: 'moi@example.vn',
                phone: '+84 902 333 44',
                source: 'crm',
              },
            ]}
            onCompleted={onCompleted}
          />
        </IntlProvider>,
      );
    });

    const replaceBtn = container.querySelector(`[data-testid="sign-clone-replace-${origSigner.id}"]`);
    expect(replaceBtn).not.toBeNull();
    await act(async () => {
      replaceBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    const dirNode = container.querySelector(`[data-testid="sign-clone-directory-${origSigner.id}"]`);
    const selectEl =
      dirNode?.tagName === 'SELECT' ? dirNode : dirNode?.querySelector('select') ?? null;
    expect(selectEl).not.toBeNull();
    await act(async () => {
      if (selectEl) {
        selectEl.value = 'dir-new';
        selectEl.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      }
    });

    const formEl = container.querySelector('form');
    expect(formEl).not.toBeNull();
    await act(async () => {
      formEl?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });

    expect(signApiMock.removeSigner).toHaveBeenCalledTimes(1);
    expect(signApiMock.removeSigner).toHaveBeenCalledWith(dupEnvId, addedNewSignerId, {
      onlyIfNoFields: true,
    });
    expect(onCompleted).toHaveBeenCalledWith({
      envelopeId: dupEnvId,
      swappedCount: 0,
      partialWarning: true,
    });
  });

  it('keeps VI/EN catalog parity and zero em/en dashes across new dry-run and error strings', () => {
    expect(Object.keys(viCatalog.sign.signerDryRun).sort()).toEqual(
      Object.keys(en.sign.signerDryRun).sort(),
    );
    for (const text of [
      viCatalog.kernelErrors.codes.SIGN_SIGNER_HAS_FIELDS,
      en.kernelErrors.codes.SIGN_SIGNER_HAS_FIELDS,
      viCatalog.sign.signerDryRun.vyUnsavedChangesHint,
      en.sign.signerDryRun.vyUnsavedChangesHint,
      viCatalog.sign.signerDryRun.vyFindingDepositCurrencyMismatch,
      en.sign.signerDryRun.vyFindingDepositCurrencyMismatch,
      getDryRunPreviewCopy('vi').depositCurrencyMismatchWarning('tong_usd'),
      getDryRunPreviewCopy('en').depositCurrencyMismatchWarning('tong_usd'),
      getDryRunPreviewCopy('vi').depositDuplicateKeyWarning('tong_usd'),
      getDryRunPreviewCopy('en').depositDuplicateKeyWarning('tong_usd'),
    ]) {
      expect(text.length).toBeGreaterThan(0);
      expect(DASH_RE.test(text), text).toBe(false);
    }
  });
});
