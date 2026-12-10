// SPDX-License-Identifier: AGPL-3.0-only
// Unit, rendering, accessibility, and EN/VI copy parity tests for eSign Slice 9b (#6347):
// EnvelopeApprovalCard, TemplateApproversCard, Approvals tab filtering, template autoSend gating, and Vy brief prefill.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignEnvelopeApprovalStateResult, SignEnvelopeSummary, SignTemplateDetail } from '../src/lib/sign-api.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => createElement('a', { href: to }, children),
    useParams: () => ({ slug: 'acme' }),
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

vi.mock('@ludy/ui/components/sheet', async () => {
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
    Sheet: wrap('div'),
    SheetBody: wrap('div'),
    SheetContent: wrap('div'),
    SheetDescription: wrap('p'),
    SheetFooter: wrap('div'),
    SheetHeader: wrap('div'),
    SheetTitle: wrap('h2'),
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
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const {
  EnvelopeApprovalCard,
  buildApprovalChangesPrefill,
  canManageEnvelopeApproval,
  resolveApprovalCardExpanded,
} = await import('../src/components/sign/envelope-approval-card.tsx');
const { TemplateApproversCard } = await import('../src/components/sign/template-approvers-card.tsx');
const { filterEnvelopesByTab } = await import('../src/routes/sign-envelopes.tsx');
const { canAutoSendTemplate, isDirectLinkEligible } = await import('../src/routes/sign-templates.tsx');

function renderLocale(locale: 'en' | 'vi', node: ReactNode, qc = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const OWNER_ID = '01900000-0000-7000-8000-000000000001';
const APPROVER_1_ID = '01900000-0000-7000-8000-000000000002';
const APPROVER_2_ID = '01900000-0000-7000-8000-000000000003';
const ENVELOPE_ID = '01900000-0000-7000-8000-000000000010';
const TEMPLATE_ID = '01900000-0000-7000-8000-000000000020';

const MEMBERS = [
  { userId: OWNER_ID, displayName: 'Chủ sở hữu', email: 'owner@example.com', role: 'owner' },
  { userId: APPROVER_1_ID, displayName: 'Nguyễn Minh An', email: 'an@example.com', role: 'admin' },
  { userId: APPROVER_2_ID, displayName: 'Trần Thu Hà', email: 'ha@example.com', role: 'member' },
] as const;

describe('eSign Slice 9b Pre-send Internal Approval UI (#6347)', () => {
  it('keeps EN and VI approval, template approvers, and notification copy aligned without forbidden terms', () => {
    expect(Object.keys(en.sign.approval).sort()).toEqual(Object.keys(viCatalog.sign.approval).sort());
    expect(Object.keys(en.sign.templates.approvers).sort()).toEqual(
      Object.keys(viCatalog.sign.templates.approvers).sort(),
    );
    expect(en.sign.tabs.approvals).toBe('Approvals');
    expect(viCatalog.sign.tabs.approvals).toBe('Chờ duyệt');

    const serialized = JSON.stringify({
      en: en.sign.approval,
      vi: viCatalog.sign.approval,
      enTpl: en.sign.templates.approvers,
      viTpl: viCatalog.sign.templates.approvers,
    });
    expect(serialized).not.toMatch(/[\u2013\u2014]/);
    expect(serialized.toLowerCase()).not.toContain('trợ lý');
    expect(serialized.toLowerCase()).not.toContain('assistant');
  });

  it('renders OPC zero-friction collapsed bar when 0 approvers and none status', () => {
    const html = renderLocale(
      'vi',
      <EnvelopeApprovalCard
        envelopeId={ENVELOPE_ID}
        envelopeTitle="Hợp đồng dịch vụ"
        envelopeStatus="draft"
        sourceKind="standalone"
        createdBy={OWNER_ID}
        currentUserId={OWNER_ID}
        currentUserRole="owner"
        inspectStatus="passed"
        documentCount={1}
        signerCount={1}
        fieldCount={1}
        hasAllSignerSignatures
        expiresAt={null}
        deposit={null}
        readinessIssue={null}
        members={MEMBERS}
        approvalState={null}
      />,
    );
    expect(html).toContain('data-testid="sign-approval-collapsed-bar"');
    expect(html).toContain('data-testid="sign-approval-configure-open-btn"');
    expect(html).not.toContain('data-testid="sign-approval-card"');
  });

  it('renders approver decision bar, deterministic brief, Vy button, and multi-round timeline when pending', () => {
    const state: SignEnvelopeApprovalStateResult = {
      envelopeId: ENVELOPE_ID,
      approvalMode: 'sequential',
      approvalStatus: 'pending',
      approvalRound: 2,
      approvalContentHash: 'a'.repeat(64),
      approvalRequestedAt: '2026-12-04T03:00:00.000Z',
      approvalRequestedBy: OWNER_ID,
      approvalDecidedAt: null,
      contentChangedSinceApproval: false,
      thresholdRequired: false,
      thresholdVnd: null,
      contractValueVnd: null,
      ownerAdminApproved: false,
      configuredApprovers: [
        {
          id: '01900000-0000-7000-8000-000000000101',
          round: 0,
          stepOrder: 1,
          approverUserId: APPROVER_1_ID,
          approverName: 'Nguyễn Minh An',
          status: 'configured',
          decisionNote: null,
          decidedAt: null,
          decidedBy: null,
          decidedByName: null,
          createdAt: '2026-12-04T02:00:00.000Z',
          updatedAt: '2026-12-04T02:00:00.000Z',
        },
      ],
      currentRoundSteps: [
        {
          id: '01900000-0000-7000-8000-000000000102',
          round: 2,
          stepOrder: 1,
          approverUserId: APPROVER_1_ID,
          approverName: 'Nguyễn Minh An',
          status: 'pending',
          decisionNote: null,
          decidedAt: null,
          decidedBy: null,
          decidedByName: null,
          createdAt: '2026-12-04T03:00:00.000Z',
          updatedAt: '2026-12-04T03:00:00.000Z',
        },
        {
          id: '01900000-0000-7000-8000-000000000103',
          round: 2,
          stepOrder: 2,
          approverUserId: APPROVER_2_ID,
          approverName: 'Trần Thu Hà',
          status: 'waiting',
          decisionNote: null,
          decidedAt: null,
          decidedBy: null,
          decidedByName: null,
          createdAt: '2026-12-04T03:00:00.000Z',
          updatedAt: '2026-12-04T03:00:00.000Z',
        },
      ],
      rounds: [
        {
          round: 1,
          steps: [
            {
              id: '01900000-0000-7000-8000-000000000100',
              round: 1,
              stepOrder: 1,
              approverUserId: APPROVER_1_ID,
              approverName: 'Nguyễn Minh An',
              status: 'changes_requested',
              decisionNote: 'Cần bổ sung điều khoản phạt chậm thanh toán.',
              decidedAt: '2026-12-04T02:30:00.000Z',
              decidedBy: APPROVER_1_ID,
              decidedByName: 'Nguyễn Minh An',
              createdAt: '2026-12-04T02:10:00.000Z',
              updatedAt: '2026-12-04T02:30:00.000Z',
            },
          ],
        },
      ],
      version: 3,
    };

    const html = renderLocale(
      'vi',
      <EnvelopeApprovalCard
        envelopeId={ENVELOPE_ID}
        envelopeTitle="Hợp đồng dịch vụ ABC"
        envelopeStatus="draft"
        sourceKind="standalone"
        createdBy={OWNER_ID}
        currentUserId={APPROVER_1_ID}
        currentUserRole="admin"
        inspectStatus="passed"
        documentCount={1}
        signerCount={2}
        fieldCount={4}
        hasAllSignerSignatures
        expiresAt={null}
        deposit={null}
        readinessIssue={null}
        members={MEMBERS}
        approvalState={state}
      />,
    );

    expect(html).toContain('data-testid="sign-approval-card"');
    expect(html).toContain('data-testid="sign-approval-decision-bar"');
    expect(html).toContain('data-testid="sign-approval-approve-btn"');
    expect(html).toContain('data-testid="sign-approval-request-changes-btn"');
    expect(html).toContain('data-testid="sign-approval-deterministic-facts"');
    expect(html).toContain('data-testid="sign-approval-vy-brief-btn"');
    expect(html).toContain('data-testid="sign-approval-timeline"');
    expect(html).toContain('Cần bổ sung điều khoản phạt chậm thanh toán.');
    expect(html).toContain('min-h-11');
    expect(html).toContain('aria-live="polite"');
  });

  it('blocks autoSend and direct link when a template has default internal approvers', () => {
    const baseDetail: SignTemplateDetail = {
      template: {
        id: TEMPLATE_ID,
        title: 'Hợp đồng khung',
        description: null,
        routingMode: 'parallel',
        approvalMode: 'sequential',
        subject: null,
        message: null,
        expiresInHours: null,
        status: 'active',
        inspectStatus: 'passed',
        inspectError: null,
        sourceFileId: '01900000-0000-7000-8000-000000000021',
        sourceSha256: 'b'.repeat(64),
        pageCount: 1,
        pageDimensions: null,
        version: 1,
        archivedAt: null,
        createdBy: OWNER_ID,
        createdAt: '2026-12-04T00:00:00.000Z',
        updatedAt: '2026-12-04T00:00:00.000Z',
      },
      roles: [
        {
          id: '01900000-0000-7000-8000-000000000031',
          roleKey: 'r1',
          signerRole: 'signer',
          roleLabel: 'Khách hàng',
          routingOrder: 1,
          deliveryMode: 'link',
          requireEmailOtp: false,
        },
      ],
      fields: [
        {
          id: '01900000-0000-7000-8000-000000000041',
          templateRoleId: '01900000-0000-7000-8000-000000000031',
          roleKey: 'r1',
          fieldType: 'signature',
          pageNumber: 1,
          xNorm: 0.1,
          yNorm: 0.7,
          wNorm: 0.2,
          hNorm: 0.08,
          label: null,
          required: true,
          fontSizePt: null,
        },
      ],
      approvers: [],
      directLink: null,
    };

    expect(canAutoSendTemplate(baseDetail)).toBe(true);
    expect(isDirectLinkEligible(baseDetail).eligible).toBe(true);

    const withApprovers: SignTemplateDetail = {
      ...baseDetail,
      approvers: [
        {
          id: '01900000-0000-7000-8000-000000000051',
          stepOrder: 1,
          approverUserId: APPROVER_1_ID,
          approverName: 'Nguyễn Minh An',
        },
      ],
    };

    expect(canAutoSendTemplate(withApprovers)).toBe(false);
    expect(isDirectLinkEligible(withApprovers)).toEqual({
      eligible: false,
      reason: 'has_approvers',
      nonCcCount: 1,
    });

    const tplHtml = renderLocale(
      'vi',
      <TemplateApproversCard
        templateId={TEMPLATE_ID}
        initialMode="sequential"
        initialApprovers={withApprovers.approvers!}
        members={MEMBERS}
        editable
        onSave={vi.fn(async () => undefined)}
      />,
    );
    expect(tplHtml).toContain('data-testid="sign-tpl-approvers-card"');
    expect(tplHtml).toContain('data-testid="sign-tpl-approvers-autosend-notice"');
    expect(tplHtml).toContain('Nguyễn Minh An');
  });

  it('filters Approvals tab cleanly and formats Vy highlight prefill', () => {
    const baseSummary: SignEnvelopeSummary = {
      id: '01900000-0000-7000-8000-000000000201',
      title: 'Draft none',
      status: 'draft',
      routingMode: 'parallel',
      sourceKind: 'standalone',
      sourceId: null,
      sourceFileId: '01900000-0000-7000-8000-000000000202',
      inspectStatus: 'passed',
      sealStatus: null,
      certificateCode: null,
      pageCount: 1,
      expiresAt: null,
      sentAt: null,
      completedAt: null,
      voidedAt: null,
      expiredAt: null,
      version: 1,
      createdBy: OWNER_ID,
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z',
      approvalStatus: 'none',
      waitingForMyApproval: false,
      signerSummary: { total: 1, signed: 0, waitingForMe: false },
    };

    const items: SignEnvelopeSummary[] = [
      baseSummary,
      { ...baseSummary, id: 'env-pending', title: 'Draft pending', approvalStatus: 'pending', waitingForMyApproval: true },
      { ...baseSummary, id: 'env-changes', title: 'Draft changes', approvalStatus: 'changes_requested' },
      { ...baseSummary, id: 'env-approved', title: 'Draft approved', approvalStatus: 'approved' },
      { ...baseSummary, id: 'env-sent', title: 'Sent envelope', status: 'sent', approvalStatus: 'approved' },
    ];

    expect(filterEnvelopesByTab(items, 'approvals').map((i) => i.id)).toEqual([
      'env-pending',
      'env-changes',
      'env-approved',
    ]);

    expect(
      buildApprovalChangesPrefill({
        label: 'Thời hạn thanh toán',
        value: '30 ngày',
        quote: 'Thanh toán trong vòng 30 ngày kể từ ngày nghiệm thu',
      }),
    ).toBe('Thời hạn thanh toán: 30 ngày ("Thanh toán trong vòng 30 ngày kể từ ngày nghiệm thu")');

    expect(canManageEnvelopeApproval({ role: 'owner', userId: APPROVER_1_ID, createdBy: OWNER_ID })).toBe(true);
    expect(canManageEnvelopeApproval({ role: 'member', userId: APPROVER_2_ID, createdBy: OWNER_ID })).toBe(false);
    expect(canManageEnvelopeApproval({ role: 'viewer', userId: APPROVER_2_ID, createdBy: APPROVER_2_ID })).toBe(false);
  });

  it('supports per-envelope collapse/expand toggles, viewer guard, and sendDisabledReason on Send now', () => {
    expect(resolveApprovalCardExpanded(null, ENVELOPE_ID, false)).toBe(false);
    expect(resolveApprovalCardExpanded({ envelopeId: ENVELOPE_ID, expanded: true }, ENVELOPE_ID, false)).toBe(true);
    expect(resolveApprovalCardExpanded(null, ENVELOPE_ID, true)).toBe(true);
    expect(resolveApprovalCardExpanded({ envelopeId: ENVELOPE_ID, expanded: false }, ENVELOPE_ID, true)).toBe(false);
    expect(resolveApprovalCardExpanded({ envelopeId: ENVELOPE_ID, expanded: false }, 'other-envelope', true)).toBe(
      true,
    );

    const pendingState: SignEnvelopeApprovalStateResult = {
      envelopeId: ENVELOPE_ID,
      approvalMode: 'sequential',
      approvalStatus: 'pending',
      approvalRound: 1,
      approvalContentHash: 'a'.repeat(64),
      approvalRequestedBy: OWNER_ID,
      approvalRequestedAt: '2026-12-04T02:00:00.000Z',
      approvalDecidedAt: null,
      contentChangedSinceApproval: false,
      thresholdRequired: false,
      thresholdVnd: null,
      contractValueVnd: null,
      ownerAdminApproved: false,
      configuredApprovers: [
        {
          id: '01900000-0000-7000-8000-000000000099',
          round: 0,
          stepOrder: 1,
          approverUserId: APPROVER_1_ID,
          approverName: 'Nguyễn Minh An',
          status: 'configured',
          decisionNote: null,
          decidedAt: null,
          decidedBy: null,
          decidedByName: null,
          createdAt: '2026-12-04T02:00:00.000Z',
          updatedAt: '2026-12-04T02:00:00.000Z',
        },
      ],
      currentRoundSteps: [
        {
          id: '01900000-0000-7000-8000-000000000105',
          round: 1,
          stepOrder: 1,
          approverUserId: APPROVER_1_ID,
          approverName: 'Nguyễn Minh An',
          status: 'pending',
          decisionNote: null,
          decidedAt: null,
          decidedBy: null,
          decidedByName: null,
          createdAt: '2026-12-04T02:00:00.000Z',
          updatedAt: '2026-12-04T02:00:00.000Z',
        },
      ],
      rounds: [],
      version: 2,
    };

    const viewerHtml = renderLocale(
      'vi',
      <EnvelopeApprovalCard
        envelopeId={ENVELOPE_ID}
        envelopeTitle="Hợp đồng dịch vụ ABC"
        envelopeStatus="draft"
        sourceKind="standalone"
        createdBy={OWNER_ID}
        currentUserId={APPROVER_1_ID}
        currentUserRole="viewer"
        inspectStatus="passed"
        documentCount={1}
        signerCount={1}
        fieldCount={1}
        hasAllSignerSignatures
        expiresAt={null}
        deposit={null}
        readinessIssue={null}
        members={MEMBERS}
        approvalState={pendingState}
      />,
    );
    expect(viewerHtml).toContain('data-testid="sign-approval-collapse-btn"');
    expect(viewerHtml).not.toContain('data-testid="sign-approval-decision-bar"');

    const approvedState: SignEnvelopeApprovalStateResult = {
      ...pendingState,
      approvalStatus: 'approved',
      approvalDecidedAt: '2026-12-04T02:20:00.000Z',
      currentRoundSteps: [
        {
          ...pendingState.currentRoundSteps[0]!,
          status: 'approved',
          decidedAt: '2026-12-04T02:20:00.000Z',
          decidedBy: APPROVER_1_ID,
          decidedByName: 'Nguyễn Minh An',
        },
      ],
    };

    const enumBlockedHtml = renderLocale(
      'en',
      <EnvelopeApprovalCard
        envelopeId={ENVELOPE_ID}
        envelopeTitle="Service Contract"
        envelopeStatus="draft"
        sourceKind="standalone"
        createdBy={OWNER_ID}
        currentUserId={OWNER_ID}
        currentUserRole="owner"
        inspectStatus="passed"
        documentCount={1}
        signerCount={1}
        fieldCount={0}
        hasAllSignerSignatures={false}
        expiresAt={null}
        deposit={null}
        readinessIssue="MISSING_SIGNATURE_FIELD"
        members={MEMBERS}
        approvalState={approvedState}
        onSendApprovedEnvelope={vi.fn()}
      />,
    );
    expect(enumBlockedHtml).toContain('data-testid="sign-approval-send-now-btn"');
    expect(enumBlockedHtml).toContain('disabled=""');
    expect(enumBlockedHtml).toContain(en.sign.sendConfirm.readyHints.MISSING_SIGNATURE_FIELD);
    expect(enumBlockedHtml).not.toContain('MISSING_SIGNATURE_FIELD');
    expect(enumBlockedHtml).toContain('data-testid="sign-approval-send-disabled-reason"');

    const explicitBlockedHtml = renderLocale(
      'en',
      <EnvelopeApprovalCard
        envelopeId={ENVELOPE_ID}
        envelopeTitle="Service Contract"
        envelopeStatus="draft"
        sourceKind="standalone"
        createdBy={OWNER_ID}
        currentUserId={OWNER_ID}
        currentUserRole="owner"
        inspectStatus="passed"
        documentCount={1}
        signerCount={1}
        fieldCount={0}
        hasAllSignerSignatures={false}
        expiresAt={null}
        deposit={null}
        readinessIssue="MISSING_SIGNATURE_FIELD"
        sendDisabledReason={en.sign.sendConfirm.readyHints.MISSING_SIGNATURE_FIELD}
        members={MEMBERS}
        approvalState={approvedState}
        onSendApprovedEnvelope={vi.fn()}
      />,
    );
    expect(explicitBlockedHtml).toContain('data-testid="sign-approval-send-now-btn"');
    expect(explicitBlockedHtml).toContain('disabled=""');
    expect(explicitBlockedHtml).toContain(`title="${en.sign.sendConfirm.readyHints.MISSING_SIGNATURE_FIELD}"`);
    expect(explicitBlockedHtml).toContain('data-testid="sign-approval-send-disabled-reason"');

    const readyHtml = renderLocale(
      'en',
      <EnvelopeApprovalCard
        envelopeId={ENVELOPE_ID}
        envelopeTitle="Service Contract"
        envelopeStatus="draft"
        sourceKind="standalone"
        createdBy={OWNER_ID}
        currentUserId={OWNER_ID}
        currentUserRole="owner"
        inspectStatus="passed"
        documentCount={1}
        signerCount={1}
        fieldCount={1}
        hasAllSignerSignatures
        expiresAt={null}
        deposit={null}
        readinessIssue={null}
        sendDisabledReason={null}
        members={MEMBERS}
        approvalState={approvedState}
        onSendApprovedEnvelope={vi.fn()}
      />,
    );
    expect(readyHtml).toContain('data-testid="sign-approval-send-now-btn"');
    expect(readyHtml).not.toContain('data-testid="sign-approval-send-disabled-reason"');
  });
});
