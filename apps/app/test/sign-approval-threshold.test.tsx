// SPDX-License-Identifier: AGPL-3.0-only
// SSR/UI tests for eSign Slice 42 (#7965, Refs #3318, #3319):
//   - SignApprovalThresholdView role gating, paired labels, VND formatting, and validation helpers
//   - EnvelopeApprovalCard threshold required/satisfied banners and auto-expansion
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { SignEnvelopeApprovalStateResult, SignReminderSettings } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ children }: { children?: ReactNode }) => children ?? null,
  DialogContent: ({ children }: { children?: ReactNode }) => children ?? null,
  DialogDescription: ({ children }: { children?: ReactNode }) => children ?? null,
  DialogFooter: ({ children }: { children?: ReactNode }) => children ?? null,
  DialogHeader: ({ children }: { children?: ReactNode }) => children ?? null,
  DialogTitle: ({ children }: { children?: ReactNode }) => children ?? null,
}));

vi.mock('../src/lib/api-base.ts', () => ({
  API_BASE: 'http://localhost:3000',
  apiUrl: (path: string) => `http://localhost:3000${path}`,
}));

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
  };
});

vi.mock('../src/lib/sign-api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/sign-api.ts')>();
  const noopMutation = () => ({
    mutate: vi.fn(),
    mutateAsync: vi.fn(),
    isPending: false,
    error: null,
  });
  return {
    ...actual,
    useConfigureEnvelopeApprovalMutation: noopMutation,
    useRequestEnvelopeApprovalMutation: noopMutation,
    useDecideEnvelopeApprovalMutation: noopMutation,
    useWithdrawEnvelopeApprovalMutation: noopMutation,
    useReopenEnvelopeApprovalMutation: noopMutation,
    useGenerateEnvelopeApprovalBriefMutation: noopMutation,
  };
});

const {
  SignApprovalThresholdView,
  canManageSignApprovalThreshold,
  formatVndGrouping,
  isValidVndThresholdInput,
  normalizeVndThresholdInput,
} = await import('../src/components/sign/sign-approval-threshold-card.tsx');
const { EnvelopeApprovalCard } = await import('../src/components/sign/envelope-approval-card.tsx');

const SAMPLE_SETTINGS: SignReminderSettings = {
  autoRemindEnabled: false,
  firstReminderDays: 3,
  repeatEveryDays: 3,
  maxReminders: 3,
  defaultReminderNote: null,
  defaultExpiryDays: null,
  autoRemindBeforeExpiryDefault: true,
  zaloRemindEnabled: true,
  approvalThresholdEnabled: true,
  approvalThresholdVnd: '50000000',
  version: 2,
  updatedAt: '2026-12-10T08:00:00.000Z',
};

const ENVELOPE_ID = '01900000-0000-7000-8000-000000000401';
const OWNER_ID = '01900000-0000-7000-8000-000000000402';
const MEMBER_ID = '01900000-0000-7000-8000-000000000403';

function makeApprovalState(
  overrides: Partial<SignEnvelopeApprovalStateResult> = {},
): SignEnvelopeApprovalStateResult {
  return {
    envelopeId: ENVELOPE_ID,
    approvalMode: 'sequential',
    approvalStatus: 'none',
    approvalRound: 0,
    approvalContentHash: null,
    approvalRequestedAt: null,
    approvalRequestedBy: null,
    approvalDecidedAt: null,
    contentChangedSinceApproval: false,
    thresholdRequired: false,
    thresholdVnd: '50000000',
    contractValueVnd: '60000000',
    ownerAdminApproved: false,
    configuredApprovers: [],
    currentRoundSteps: [],
    rounds: [],
    version: 1,
    ...overrides,
  };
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

describe('eSign Slice 42 monetary threshold approval UI (#7965)', () => {
  it('validates and formats VND threshold inputs deterministically', () => {
    expect(canManageSignApprovalThreshold('owner')).toBe(true);
    expect(canManageSignApprovalThreshold('admin')).toBe(true);
    expect(canManageSignApprovalThreshold('member')).toBe(false);
    expect(canManageSignApprovalThreshold('viewer')).toBe(false);

    expect(formatVndGrouping('50000000', 'vi')).toBe('50.000.000');
    expect(formatVndGrouping('50000000', 'en')).toBe('50,000,000');
    expect(normalizeVndThresholdInput('50.000.000')).toBe('50000000');
    expect(isValidVndThresholdInput('50000000')).toBe(true);
    expect(isValidVndThresholdInput('0')).toBe(false);
    expect(isValidVndThresholdInput('-1000')).toBe(false);
    expect(isValidVndThresholdInput('abc')).toBe(false);
  });

  it('renders SignApprovalThresholdView editable for owner/admin and read-only for member/viewer', () => {
    const htmlOwnerVi = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <SignApprovalThresholdView role="owner" saved={SAMPLE_SETTINGS} />
      </IntlProvider>,
    );
    expect(htmlOwnerVi).toContain('data-testid="sign-approval-threshold-card"');
    expect(htmlOwnerVi).toContain('50.000.000 VND');
    expect(htmlOwnerVi).toContain('data-testid="sign-approval-threshold-save-btn"');
    expect(htmlOwnerVi).not.toContain('data-testid="sign-approval-threshold-readonly-banner"');
    assertPairedLabels(htmlOwnerVi);

    const htmlMemberEn = renderToStaticMarkup(
      <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
        <SignApprovalThresholdView role="member" saved={SAMPLE_SETTINGS} />
      </IntlProvider>,
    );
    expect(htmlMemberEn).toContain('50,000,000 VND');
    expect(htmlMemberEn).toContain('data-testid="sign-approval-threshold-readonly-banner"');
    expect(htmlMemberEn).not.toContain('data-testid="sign-approval-threshold-save-btn"');
    assertPairedLabels(htmlMemberEn);
  });

  it('renders threshold required banner and auto-expands EnvelopeApprovalCard when threshold is met without owner/admin approval', () => {
    const htmlRequired = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <EnvelopeApprovalCard
            envelopeId={ENVELOPE_ID}
            envelopeTitle="Hop dong dich vu"
            envelopeStatus="draft"
            sourceKind="standalone"
            createdBy={MEMBER_ID}
            currentUserId={MEMBER_ID}
            currentUserRole="member"
            inspectStatus="passed"
            documentCount={1}
            signerCount={1}
            fieldCount={1}
            hasAllSignerSignatures
            expiresAt={null}
            deposit={null}
            readinessIssue={null}
            members={[
              { userId: OWNER_ID, displayName: 'Giam doc A', email: 'owner@example.test', role: 'owner' },
              { userId: MEMBER_ID, displayName: 'Nhan vien B', email: 'member@example.test', role: 'member' },
            ]}
            approvalState={makeApprovalState({
              thresholdRequired: true,
              thresholdVnd: '50000000',
              contractValueVnd: '75000000',
              ownerAdminApproved: false,
            })}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(htmlRequired).toContain('data-testid="sign-approval-card"');
    expect(htmlRequired).toContain('data-testid="sign-approval-threshold-required-alert"');
    expect(htmlRequired).toContain('75.000.000 VND');
    expect(htmlRequired).toContain('50.000.000 VND');
    expect(htmlRequired).not.toContain('data-testid="sign-approval-threshold-satisfied-alert"');
  });

  it('renders threshold satisfied banner once owner/admin approves and content hash is clean', () => {
    const htmlSatisfied = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <EnvelopeApprovalCard
            envelopeId={ENVELOPE_ID}
            envelopeTitle="Service Agreement"
            envelopeStatus="draft"
            sourceKind="standalone"
            createdBy={MEMBER_ID}
            currentUserId={MEMBER_ID}
            currentUserRole="member"
            inspectStatus="passed"
            documentCount={1}
            signerCount={1}
            fieldCount={1}
            hasAllSignerSignatures
            expiresAt={null}
            deposit={null}
            readinessIssue={null}
            members={[
              { userId: OWNER_ID, displayName: 'Director A', email: 'owner@example.test', role: 'owner' },
            ]}
            approvalState={makeApprovalState({
              approvalStatus: 'approved',
              approvalRound: 1,
              approvalContentHash: 'a'.repeat(64),
              contentChangedSinceApproval: false,
              thresholdRequired: true,
              thresholdVnd: '50000000',
              contractValueVnd: '75000000',
              ownerAdminApproved: true,
            })}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(htmlSatisfied).toContain('data-testid="sign-approval-threshold-satisfied-alert"');
    expect(htmlSatisfied).toContain('75,000,000 VND');
    expect(htmlSatisfied).not.toContain('data-testid="sign-approval-threshold-required-alert"');
  });
});
