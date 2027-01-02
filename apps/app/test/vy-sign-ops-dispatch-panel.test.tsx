// SPDX-License-Identifier: AGPL-3.0-only
// Component tests for VySignOpsDispatchPanel accessibility and truncation indicators (#14029):
// - Result card exposes role="status" and aria-live="polite" for screen reader announcements.
// - Truncation note renders when installments.truncated is true.
// - Zero "Hỏi " buttons appear anywhere in the panel (DESIGN.md 1.1).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SignVyOpsDispatchResult } from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const mockState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  dispatchCalls: [] as Array<Record<string, unknown>>,
  dispatchHandler: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    children?: ReactNode;
    [key: string]: unknown;
  }) => {
    const href = to.replace(/\$(\w+)/g, (_m, key: string) => params?.[key] ?? '');
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  },
}));

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      id,
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: {
      id?: string;
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (checked: boolean) => void;
      [key: string]: unknown;
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        id,
        'aria-checked': Boolean(checked),
        disabled,
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  mockState.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => {
            if (path[0] === 'sign' && path[1] === 'vyOps' && path[2] === 'readiness') {
              return {
                queryKey: path,
                queryFn: () =>
                  Promise.resolve({
                    coworkerKey: 'gm',
                    appEnabled: true,
                    aiStopped: false,
                    aiBudgetSpent: false,
                    supportedPacks: [
                      'renewal_and_expiry_pack',
                      'post_seal_handoff_pack',
                      'stuck_signers_and_installments_pack',
                      'obligations_and_milestones_pack',
                      'bulk_velocity_and_deposit_health_pack',
                      'dossier_readiness_and_playbook_pack',
                      'approvals_redlines_and_kyc_pack',
                      'ca_webhooks_and_turnaround_health_pack',
                      'vault_seal_and_scheduled_send_health_pack',
                      'api_keys_templates_and_messaging_health_pack',
                    ],
                    actionHintVi: 'Sẵn sàng',
                    actionHintEn: 'Ready',
                  }),
              };
            }
            return { queryKey: path, queryFn: () => Promise.resolve({}) };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts?: { onSuccess?: (data: unknown) => void }) => ({
            mutationFn: async (vars: Record<string, unknown>) => {
              mockState.dispatchCalls.push(vars);
              return await mockState.dispatchHandler(vars);
            },
            onSuccess: opts?.onSuccess,
          });
        }
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { VySignOpsDispatchPanel } = await import('../src/components/vy/vy-sign-ops-dispatch-panel.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

const truncatedInstallmentsResult: SignVyOpsDispatchResult = {
  kind: 'stuck_signers_and_installments_pack',
  asOf: '2026-12-30',
  pack: {
    kind: 'stuck_signers_and_installments_pack',
    windowDays: 30,
    horizonDays: 30,
    pulse: {
      sentCount: 2,
      completedCount: 1,
      conversionRatePct: '50',
      medianTurnaroundHours: '2',
      avgTurnaroundHours: '2',
      stuckViewed48hCount: 0,
      stuckHoursMax: null,
      truncated: false,
    },
    installments: {
      overdueCount: 9,
      dueSoon7dCount: 0,
      dueInHorizonCount: 0,
      autoRemindEnabledCount: 0,
      totalsByCurrency: [
        { currency: 'AUD', overdueTotal: '100', dueSoon7dTotal: '0' },
        { currency: 'CAD', overdueTotal: '100', dueSoon7dTotal: '0' },
        { currency: 'CHF', overdueTotal: '100', dueSoon7dTotal: '0' },
        { currency: 'EUR', overdueTotal: '100', dueSoon7dTotal: '0' },
        { currency: 'GBP', overdueTotal: '100', dueSoon7dTotal: '0' },
        { currency: 'JPY', overdueTotal: '100', dueSoon7dTotal: '0' },
        { currency: 'SGD', overdueTotal: '100', dueSoon7dTotal: '0' },
        { currency: 'USD', overdueTotal: '100', dueSoon7dTotal: '0' },
      ],
      truncated: true,
    },
  },
  draftTasks: [],
  stagedTaskIds: [],
  summaryVi: 'Người ký kẹt & đợt thanh toán (30 ngày): 1/2 hoàn tất (50%), 0 kẹt, 9 quá hạn.',
  summaryEn: 'Stuck signers & installments (30d): 1/2 completed (50%), 0 stuck, 9 overdue.',
  rationale: null,
  ai: 'off',
  fallback: false,
  tainted: false,
  requiresHumanApproval: true,
  autoSent: 0,
  autoSigned: 0,
  tokensMinted: 0,
};

describe('VySignOpsDispatchPanel accessibility (#14029)', () => {
  const harness = createScopedDomHarness();

  beforeEach(() => {
    harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    mockState.qc.clear();
    mockState.dispatchCalls = [];
    mockState.dispatchHandler.mockReset();
    setActiveLocale('vi');
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  async function flush(): Promise<void> {
    for (let i = 0; i < 4; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
  }

  it('announces pack results via an always-mounted live region and toggles truncation note', async () => {
    mockState.dispatchHandler
      .mockResolvedValueOnce(truncatedInstallmentsResult)
      .mockResolvedValueOnce({
        ...truncatedInstallmentsResult,
        pack:
          truncatedInstallmentsResult.pack.kind === 'stuck_signers_and_installments_pack'
            ? {
                ...truncatedInstallmentsResult.pack,
                installments: {
                  ...truncatedInstallmentsResult.pack.installments,
                  truncated: false,
                },
              }
            : truncatedInstallmentsResult.pack,
      });

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <VySignOpsDispatchPanel orgId="org-1" slug="test-org" canManage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    // Live region must exist and be empty BEFORE dispatch so screen readers announce the first update.
    const announcement = container.querySelector('[data-testid="vy-sign-ops-result-announcement"]')!;
    expect(announcement.getAttribute('role')).toBe('status');
    expect(announcement.getAttribute('aria-live')).toBe('polite');
    expect(announcement.textContent).toBe('');
    expect(container.querySelector('[data-testid="vy-sign-ops-result"]')).toBeNull();

    const runBtn = container.querySelector('[data-testid="vy-sign-ops-run-selected"]')!;
    await act(async () => {
      clickNode(runBtn);
    });
    await flush();

    expect(container.querySelector('[data-testid="vy-sign-ops-pack-obligations_and_milestones_pack"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-sign-ops-pack-bulk_velocity_and_deposit_health_pack"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-sign-ops-pack-dossier_readiness_and_playbook_pack"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-sign-ops-pack-approvals_redlines_and_kyc_pack"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-sign-ops-pack-ca_webhooks_and_turnaround_health_pack"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-sign-ops-pack-vault_seal_and_scheduled_send_health_pack"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="vy-sign-ops-result"]')).not.toBeNull();
    expect(announcement.textContent).toContain(truncatedInstallmentsResult.summaryVi);
    expect(announcement.textContent).toContain('lược bỏ');
    expect(container.querySelector('[data-testid="vy-sign-ops-truncated-note"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Hỏi ');

    // Second run with truncated: false suppresses the truncation note in both card and announcement.
    await act(async () => {
      clickNode(runBtn);
    });
    await flush();
    expect(container.querySelector('[data-testid="vy-sign-ops-truncated-note"]')).toBeNull();
    expect(announcement.textContent).toContain(truncatedInstallmentsResult.summaryVi);
    expect(announcement.textContent).not.toContain('lược bỏ');
  });

  it('renders anonymized dossier attention aliases and sends windowDays=90 for Pack #6 (#14247)', async () => {
    const dossierResult: SignVyOpsDispatchResult = {
      kind: 'dossier_readiness_and_playbook_pack',
      asOf: '2026-12-30',
      pack: {
        kind: 'dossier_readiness_and_playbook_pack',
        windowDays: 90,
        dossier: {
          scannedCount: 2,
          readyCount: 0,
          incompleteCount: 1,
          attentionCount: 1,
          taxMatrixApplicableCount: 2,
          taxMatrixCompleteCount: 0,
          missingPieceCounts: { contract: 0, acceptance: 1, invoice: 2, bankProof: 2 },
          issueCounts: {
            notCompleted: 0,
            notSealed: 0,
            missingContractValue: 0,
            formulaValueMismatch: 1,
            kycMissing: 0,
            kycPending: 0,
            kycMismatch: 0,
            kycNeedsReview: 0,
            missingFollowupTermination: 0,
            depositMissingProof: 0,
            coreEvidenceRestricted: 0,
          },
          attentionAliases: [
            {
              alias: 'S1',
              readinessStatus: 'attention',
              missingPieces: ['invoice', 'bank_proof'],
              highestPlaybookSeverity: 'critical',
            },
          ],
          truncated: false,
        },
        playbook: {
          checkedFreshEnvelopesCount: 1,
          envelopesWithRiskFindingsCount: 1,
          riskFindingCounts: { critical: 1, warn: 0, info: 0 },
          failFindingCount: 1,
          warnFindingCount: 0,
          unknownFindingCount: 0,
          truncated: false,
        },
        truncated: false,
      },
      draftTasks: [],
      stagedTaskIds: [],
      summaryVi: 'Hồ sơ kiểm toán & Playbook (90 ngày): 0/2 đủ 4 chứng từ.',
      summaryEn: 'Audit dossier & Playbook (90d): 0/2 complete 4-piece dossiers.',
      rationale: null,
      ai: 'off',
      fallback: false,
      tainted: false,
      requiresHumanApproval: true,
      autoSent: 0,
      autoSigned: 0,
      tokensMinted: 0,
    };

    mockState.dispatchHandler.mockResolvedValueOnce(dossierResult);
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <VySignOpsDispatchPanel orgId="org-1" slug="test-org" canManage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const packBtn = container.querySelector('[data-testid="vy-sign-ops-pack-dossier_readiness_and_playbook_pack"]')!;
    await act(async () => {
      clickNode(packBtn);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-sign-ops-run-selected"]')!);
    });
    await flush();

    expect(mockState.dispatchCalls[0]).toMatchObject({
      kind: 'dossier_readiness_and_playbook_pack',
      windowDays: 90,
    });
    expect(container.textContent).toContain('S1:');
    expect(container.textContent).toContain('Hóa đơn');
    expect(container.textContent).toContain('Nghiêm trọng');
    expect(container.textContent).not.toContain('Hỏi ');
  });

  it('renders anonymized pre-send approval/redline/KYC alias badges with windowDays=30 for Pack #7 (#14275)', async () => {
    const preSendResult: SignVyOpsDispatchResult = {
      kind: 'approvals_redlines_and_kyc_pack',
      asOf: '2026-12-30',
      pack: {
        kind: 'approvals_redlines_and_kyc_pack',
        windowDays: 30,
        approvals: {
          pendingEnvelopesCount: 1,
          changesRequestedEnvelopesCount: 1,
          pendingStepsCount: 1,
          waitingStepsCount: 1,
          stalledOver48hEnvelopesCount: 1,
          stalledOver72hEnvelopesCount: 0,
          maxPendingHours: 55,
          truncated: false,
        },
        redlines: {
          envelopesWithOpenRedlinesCount: 1,
          openRequestsCount: 2,
          addressedRequestsCount: 1,
          dismissedRequestsCount: 0,
          oldestOpenHours: 36,
          truncated: false,
        },
        kyc: {
          envelopesWithOpenKycCount: 1,
          pendingChecksCount: 0,
          matchedChecksCount: 2,
          mismatchChecksCount: 1,
          needsReviewChecksCount: 0,
          truncated: false,
        },
        attentionAliases: [
          {
            alias: 'S1',
            blockers: ['kyc_mismatch', 'approval_pending_stalled'],
            ageBucket: 'h48_72',
          },
        ],
        truncated: false,
      },
      draftTasks: [],
      stagedTaskIds: [],
      summaryVi: 'Duyệt nội bộ, sửa điều khoản & KYC (30 ngày): 1 hồ sơ chờ duyệt.',
      summaryEn: 'Approvals, redlines & KYC (30d): 1 pending approval.',
      rationale: null,
      ai: 'off',
      fallback: false,
      tainted: false,
      requiresHumanApproval: true,
      autoSent: 0,
      autoSigned: 0,
      tokensMinted: 0,
    };

    mockState.dispatchHandler.mockResolvedValueOnce(preSendResult);
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <VySignOpsDispatchPanel orgId="org-1" slug="test-org" canManage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const packBtn = container.querySelector('[data-testid="vy-sign-ops-pack-approvals_redlines_and_kyc_pack"]')!;
    await act(async () => {
      clickNode(packBtn);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-sign-ops-run-selected"]')!);
    });
    await flush();

    expect(mockState.dispatchCalls[0]).toMatchObject({
      kind: 'approvals_redlines_and_kyc_pack',
      windowDays: 30,
    });
    expect(container.textContent).toContain('S1:');
    expect(container.textContent).toContain('KYC lệch');
    expect(container.textContent).toContain('Duyệt nội bộ kẹt >48h');
    expect(container.textContent).toContain('48-72 giờ');
    expect(container.textContent).not.toContain('Hỏi ');
  });

  it('renders mobile-safe CA/webhook health flag badges with windowDays=30 for Pack #8 (#14301)', async () => {
    const caWebhookResult: SignVyOpsDispatchResult = {
      kind: 'ca_webhooks_and_turnaround_health_pack',
      asOf: '2026-12-30',
      pack: {
        kind: 'ca_webhooks_and_turnaround_health_pack',
        windowDays: 30,
        ca: {
          liveCaEnabled: false,
          connections: {
            totalCount: 2,
            activeCount: 2,
            disabledCount: 0,
            sandboxCount: 1,
            liveProviderCount: 1,
            liveCaGatedCount: 1,
            testedWorksCount: 1,
            failingTestCount: 1,
            untestedCount: 0,
            byProvider: { sandbox: 1, vnpt_smartca: 1, viettel_mysign: 0, misa_wesign: 0 },
            testStateCounts: {
              works: 1,
              wrong_credentials: 1,
              api_not_enabled: 0,
              ip_not_allowed: 0,
              unreachable: 0,
              signing_needs_person: 0,
              usb_token_unsupported: 0,
            },
          },
          requests: {
            pendingCount: 1,
            stalledOver48hCount: 1,
            signedCount: 2,
            rejectedCount: 0,
            expiredCount: 0,
            failedCount: 1,
            maxPendingHours: 60,
            truncated: false,
          },
        },
        webhooks: {
          totalEndpointsCount: 1,
          enabledEndpointsCount: 1,
          disabledEndpointsCount: 0,
          pausedFailingEndpointsCount: 0,
          endpointsWithFailuresCount: 1,
          maxConsecutiveFailures: 2,
          sampledDeliveriesCount: 3,
          queuedCount: 0,
          sentCount: 1,
          failedCount: 2,
          droppedCount: 0,
          failureRatePct: '66.7',
          httpStatusBuckets: { s4xx: 0, s429: 1, s5xx: 1, otherOrNetwork: 0 },
          deliveriesTruncated: false,
        },
        turnaround: {
          window30d: {
            windowDays: 30,
            sentCount: 4,
            completedCount: 2,
            inProgressCount: 2,
            declinedCount: 0,
            expiredCount: 0,
            completionRatePct: '50.0',
            medianTurnaroundHours: '12.0',
            avgTurnaroundHours: '14.5',
            truncated: false,
          },
          window90d: {
            windowDays: 90,
            sentCount: 6,
            completedCount: 4,
            inProgressCount: 2,
            declinedCount: 0,
            expiredCount: 0,
            completionRatePct: '66.7',
            medianTurnaroundHours: '16.0',
            avgTurnaroundHours: '18.0',
            truncated: false,
          },
          stuckViewed48hCount: 1,
        },
        healthFlags: ['ca_live_gated', 'ca_test_failing', 'webhook_http_429', 'webhook_http_5xx'],
        truncated: false,
      },
      draftTasks: [],
      stagedTaskIds: [],
      summaryVi: 'CA, webhook & tốc độ ký (30 ngày): CA 2/2 hoạt động.',
      summaryEn: 'CA, webhooks & turnaround (30d): CA 2/2 active.',
      rationale: null,
      ai: 'off',
      fallback: false,
      tainted: false,
      requiresHumanApproval: true,
      autoSent: 0,
      autoSigned: 0,
      tokensMinted: 0,
    };

    mockState.dispatchHandler.mockResolvedValueOnce(caWebhookResult);
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <VySignOpsDispatchPanel orgId="org-1" slug="test-org" canManage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const packBtn = container.querySelector('[data-testid="vy-sign-ops-pack-ca_webhooks_and_turnaround_health_pack"]')!;
    await act(async () => {
      clickNode(packBtn);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-sign-ops-run-selected"]')!);
    });
    await flush();

    expect(mockState.dispatchCalls[0]).toMatchObject({
      kind: 'ca_webhooks_and_turnaround_health_pack',
      windowDays: 30,
    });
    expect(container.textContent).toContain('CA công khai chờ pháp lý (#62)');
    expect(container.textContent).toContain('Webhook HTTP 429');
    expect(container.textContent).toContain('Webhook HTTP 5xx');
    expect(container.textContent).not.toContain('Hỏi ');
  });

  it('runs vault_seal_and_scheduled_send_health_pack and renders wrapping health badges without Ask buttons (#14337)', async () => {
    const vaultSealResult: SignVyOpsDispatchResult = {
      kind: 'vault_seal_and_scheduled_send_health_pack',
      asOf: '2026-12-30',
      pack: {
        kind: 'vault_seal_and_scheduled_send_health_pack',
        vault: {
          asOfDate: '2026-12-30',
          totalEnvelopes: 4,
          statusCounts: {
            activeCount: 1,
            completedCount: 2,
            draftCount: 1,
            closedCount: 0,
          },
          currencyTotals: [
            {
              currency: 'VND',
              totalValue: '50000000',
              activeValue: '10000000',
              completedValue: '40000000',
              totalCount: 2,
              activeCount: 1,
              completedCount: 1,
            },
          ],
          expiring: {
            overdueExpired: { count: 1, valuesByCurrency: [] },
            within30Days: { count: 0, valuesByCurrency: [] },
            within60Days: { count: 0, valuesByCurrency: [] },
            within90Days: { count: 1, valuesByCurrency: [] },
          },
          risks: {
            playbookOpenRiskEnvelopes: 1,
            playbookFailFindings: 1,
            playbookWarnFindings: 0,
            kycPendingCount: 0,
            kycMismatchCount: 1,
            kycNeedsReviewCount: 0,
          },
          truncated: false,
        },
        seal: {
          mode: 'csc',
          enabled: true,
          expiryStatus: 'expiring_soon',
          daysUntilExpiry: 10,
        },
        scheduledSend: {
          totalScheduledCount: 2,
          dueNowCount: 0,
          missedCount: 1,
          failedOtherCount: 0,
          upcomingCount: 1,
          oldestMissedHours: 36,
          ageBuckets: {
            missed: 1,
            dueNow: 0,
            d0_7: 1,
            d8_14: 0,
            d15_30: 0,
            d31_plus: 0,
          },
          truncated: false,
        },
        healthFlags: [
          'vault_expiring_overdue',
          'seal_cert_expiring_soon',
          'scheduled_send_missed',
        ],
        truncated: false,
      },
      draftTasks: [],
      stagedTaskIds: [],
      summaryVi: 'Kho hợp đồng, niêm phong & hẹn giờ gửi: 4 hồ sơ.',
      summaryEn: 'Vault, seal & scheduled send: 4 envelopes.',
      rationale: null,
      ai: 'off',
      fallback: false,
      tainted: false,
      requiresHumanApproval: true,
      autoSent: 0,
      autoSigned: 0,
      tokensMinted: 0,
    };

    mockState.dispatchHandler.mockResolvedValueOnce(vaultSealResult);
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <VySignOpsDispatchPanel orgId="org-1" slug="test-org" canManage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const packBtn = container.querySelector(
      '[data-testid="vy-sign-ops-pack-vault_seal_and_scheduled_send_health_pack"]',
    )!;
    await act(async () => {
      clickNode(packBtn);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-sign-ops-run-selected"]')!);
    });
    await flush();

    expect(mockState.dispatchCalls[0]).toMatchObject({
      kind: 'vault_seal_and_scheduled_send_health_pack',
      windowDays: 30,
    });
    expect(container.textContent).toContain('Kho HĐ quá hạn hiệu lực');
    expect(container.textContent).toContain('Chứng thư niêm phong sắp hết hạn');
    expect(container.textContent).toContain('Lịch gửi bị bỏ lỡ');
    expect(container.textContent).not.toContain('Hỏi ');
  });

  it('runs api_keys_templates_and_messaging_health_pack and renders wrapping health badges without Ask buttons (#14434)', async () => {
    const pack10Result: SignVyOpsDispatchResult = {
      kind: 'api_keys_templates_and_messaging_health_pack',
      asOf: '2027-01-02',
      pack: {
        kind: 'api_keys_templates_and_messaging_health_pack',
        apiKeys: {
          activeCount: 2,
          expiringWithin30dCount: 1,
          expiredNotRevokedCount: 1,
          staleUnused90dCount: 1,
          revokedCount: 1,
          draftScopeEnabledCount: 1,
        },
        templates: {
          activeCount: 2,
          draftCount: 1,
          archivedCount: 0,
          pendingInspectCount: 1,
          failedInspectCount: 1,
          directLinkEnabledCount: 1,
        },
        templateCatalog: {
          totalCount: 2,
          enabledCount: 1,
          disabledCount: 1,
          missingCredentialCount: 1,
        },
        messaging: {
          monthKey: '2027-01',
          znsEnabled: true,
          smsEnabled: false,
          znsMonthlyCapVnd: '500000.0000',
          smsMonthlyCap: 0,
          totalDeliveriesCount: 3,
          totalCostVnd: '750.5000',
          spentCostVnd: '500.5000',
          zns: {
            totalCount: 3,
            statusCounts: { queued: 0, claimed: 0, sent: 1, failed: 1, unknown: 1 },
            totalCostVnd: '750.5000',
            spentCostVnd: '500.5000',
          },
          sms: {
            totalCount: 0,
            statusCounts: { queued: 0, claimed: 0, sent: 0, failed: 0, unknown: 0 },
            totalCostVnd: '0.0000',
            spentCostVnd: '0.0000',
          },
        },
        healthFlags: [
          'api_key_expired_not_revoked',
          'template_failed_inspect',
          'template_catalog_missing_credential',
          'messaging_zns_enabled',
          'messaging_delivery_failed',
        ],
        truncated: false,
      },
      draftTasks: [],
      stagedTaskIds: [],
      summaryVi: 'API key, mẫu & nhắn tin (2027-01): 2 khóa hoạt động.',
      summaryEn: 'API keys, templates & messaging (2027-01): 2 active keys.',
      rationale: null,
      ai: 'off',
      fallback: false,
      tainted: false,
      requiresHumanApproval: true,
      autoSent: 0,
      autoSigned: 0,
      tokensMinted: 0,
    };

    mockState.dispatchHandler.mockResolvedValueOnce(pack10Result);
    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={mockState.qc}>
          <I18nProvider>
            <VySignOpsDispatchPanel orgId="org-1" slug="test-org" canManage />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    await flush();

    const packBtn = container.querySelector(
      '[data-testid="vy-sign-ops-pack-api_keys_templates_and_messaging_health_pack"]',
    )!;
    await act(async () => {
      clickNode(packBtn);
    });
    await act(async () => {
      clickNode(container.querySelector('[data-testid="vy-sign-ops-run-selected"]')!);
    });
    await flush();

    expect(mockState.dispatchCalls[0]).toMatchObject({
      kind: 'api_keys_templates_and_messaging_health_pack',
      windowDays: 30,
    });
    expect(container.textContent).toContain('Khóa API hết hạn chưa thu hồi');
    expect(container.textContent).toContain('Mẫu lỗi kiểm tra PDF');
    expect(container.textContent).toContain('Nguồn danh mục thiếu khóa');
    expect(container.textContent).toContain('Zalo ZNS đang bật');
    expect(container.textContent).toContain('Có lượt gửi tin thất bại');
    expect(container.textContent).not.toContain('Hỏi ');
  });
});
