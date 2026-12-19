// SPDX-License-Identifier: AGPL-3.0-only
// Wave 31B Slice 3 (#10201): UI tests for SopPlaybookAdvisorDialog (deterministic bottleneck telemetry,
// metered @Vy optimization request, side-by-side diff, human-approved notes.update, read-only copy fallback,
// and Vy-only interface compliance).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  SopPlaybookBottlenecksResult,
  SopPlaybookVyAdviseResult,
} from '@ludy/kernel-contract';
import { act, type ReactNode } from 'react';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { SopPlaybookAdvisorDialogProps } from '../src/components/projects/sop-playbook-advisor-dialog.tsx';
import { createScopedDomHarness, FakeDomNode } from './fake-dom.ts';

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const rpcState = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  bottlenecksSpy: vi.fn<(input: unknown) => Promise<SopPlaybookBottlenecksResult>>(),
  adviseSpy: vi.fn<(input: unknown) => Promise<SopPlaybookVyAdviseResult>>(),
  updateNoteSpy: vi.fn<(input: unknown) => Promise<{ revision: number }>>(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  rpcState.queryClient = new QC({
    defaultOptions: { queries: { retry: false, retryOnMount: false } },
  });
  const makeOrgClient = () => ({
    projects: {
      sopPlaybooks: {
        bottlenecks: (input: unknown) => rpcState.bottlenecksSpy(input),
        vyAdviseImprovements: (input: unknown) => rpcState.adviseSpy(input),
      },
    },
    notes: {
      update: (input: unknown) => rpcState.updateNoteSpy(input),
    },
  });
  return {
    clientForOrg: () => makeOrgClient(),
    orpc: {
      notes: { key: () => ['notes'] },
      projects: { sopPlaybooks: { key: () => ['projects', 'sopPlaybooks'] } },
    },
    queryClient: rpcState.queryClient,
    errorMessage: String,
  };
});

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children?: ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <h2 className={className}>{children}</h2>
  ),
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));

const { SopPlaybookAdvisorDialog } = await import(
  '../src/components/projects/sop-playbook-advisor-dialog.tsx'
);

function sampleBottlenecks(): SopPlaybookBottlenecksResult {
  const slowStep = {
    stepIndex: 1,
    stepTitle: 'Kiểm tra pháp lý',
    relativeWorkingDays: 1,
    observedTaskCount: 3,
    doneCount: 2,
    lateCompletionCount: 2,
    overdueOpenCount: 1,
    blockedCount: 1,
    completionRatePct: 66.7,
    avgCycleHours: 72,
    avgCycleDays: 3,
    bottleneckScore: 95,
    severity: 'high' as const,
  };
  return {
    playbookId: '11111111-1111-4111-8111-111111111111',
    playbookName: 'Playbook Onboarding',
    sourceNoteId: '22222222-2222-4222-8222-222222222222',
    sourceNoteRevision: 3,
    analyzedRunCount: 3,
    totalRunCount: 3,
    maxRuns: 20,
    overallCompletionRatePct: 83.3,
    totalTasks: 6,
    doneTasks: 5,
    lateCompletedTasks: 2,
    overdueOpenTasks: 1,
    blockedTasks: 1,
    steps: [
      {
        stepIndex: 0,
        stepTitle: 'Thu thập hồ sơ',
        relativeWorkingDays: 1,
        observedTaskCount: 3,
        doneCount: 3,
        lateCompletionCount: 0,
        overdueOpenCount: 0,
        blockedCount: 0,
        completionRatePct: 100,
        avgCycleHours: 12,
        avgCycleDays: 0.5,
        bottleneckScore: 0,
        severity: 'healthy',
      },
      slowStep,
    ],
    topBottlenecks: [slowStep],
  };
}

function sampleAdvice(canEdit: boolean): SopPlaybookVyAdviseResult {
  const bottlenecks = sampleBottlenecks();
  return {
    playbookId: bottlenecks.playbookId,
    playbookName: bottlenecks.playbookName,
    asOfDate: '2026-12-19',
    language: 'vi',
    aiState: 'used',
    source: 'ai',
    tainted: true,
    bottlenecks,
    summary: 'Bước Kiểm tra pháp lý đang chậm 2 lần liên tiếp và quá hạn 1 việc.',
    findings: ['Bước Kiểm tra pháp lý có chu kỳ trung bình 3 ngày so với mốc T+1.'],
    stepAdjustments: [
      {
        stepTitle: 'Kiểm tra pháp lý',
        currentRelativeWorkingDays: 1,
        suggestedRelativeWorkingDays: 3,
        action: 'extend_offset',
        rationale: 'Mốc T+1 quá sát so với thời gian phản hồi thực tế.',
        checklistSuggestions: ['Chuẩn bị sẵn bộ hồ sơ mẫu trước khi gửi pháp lý'],
      },
    ],
    proposedSopMarkdown:
      '# SOP Onboarding\n- [ ] Thu thập hồ sơ (Ngày +1)\n- [ ] Kiểm tra pháp lý (Ngày +3)\n',
    sourceNote: {
      noteId: '22222222-2222-4222-8222-222222222222',
      title: 'SOP Onboarding Khách Hàng',
      revision: 3,
      canEdit,
      currentMarkdown:
        '# SOP Onboarding\n- [ ] Thu thập hồ sơ (Ngày +1)\n- [ ] Kiểm tra pháp lý (Ngày +1)\n',
    },
  };
}

function wrap(locale: 'vi' | 'en', props: SopPlaybookAdvisorDialogProps) {
  return (
    <QueryClientProvider client={rpcState.queryClient}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        <SopPlaybookAdvisorDialog {...props} />
      </IntlProvider>
    </QueryClientProvider>
  );
}

describe('SopPlaybookAdvisorDialog (#10201)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    vi.clearAllMocks();
    await domHarness.teardownScopedDom();
  });

  async function mountDialog(
    locale: 'vi' | 'en',
    overrides: Partial<SopPlaybookAdvisorDialogProps> = {},
  ): Promise<FakeDomNode> {
    const body = domHarness.installScopedDom();
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    const props: SopPlaybookAdvisorDialogProps = {
      slug: 'demo-org',
      playbookId: '11111111-1111-4111-8111-111111111111',
      playbookName: 'Playbook Onboarding',
      open: true,
      onOpenChange: () => undefined,
      ...overrides,
    };
    await act(async () => {
      root.render(wrap(locale, props));
    });
    return container;
  }

  it('renders deterministic bottleneck telemetry with AI off and applies proposed SOP only on explicit human click', async () => {
    const bottlenecks = sampleBottlenecks();
    const advice = sampleAdvice(true);
    const onApplied = vi.fn<(rev: number) => void>();
    rpcState.bottlenecksSpy.mockResolvedValue(bottlenecks);
    rpcState.adviseSpy.mockResolvedValue(advice);
    rpcState.updateNoteSpy.mockResolvedValue({ revision: 4 });

    const dom = await mountDialog('vi', { initialBottlenecks: bottlenecks, onApplied });
    expect(dom.textContent).toContain('Kiểm tra pháp lý');
    expect(dom.textContent).toContain('@Vy gợi ý tối ưu SOP');
    expect(dom.textContent).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/);
    expect(rpcState.updateNoteSpy).not.toHaveBeenCalled();

    const triggerBtn = dom.querySelector('[data-testid="sop-advisor-trigger-vy"]');
    expect(triggerBtn).not.toBeNull();
    await act(async () => {
      triggerBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(rpcState.adviseSpy).toHaveBeenCalledTimes(1);
    expect(rpcState.updateNoteSpy).not.toHaveBeenCalled();
    expect(dom.textContent).toContain('Hiện tại (Wiki SOP)');
    expect(dom.textContent).toContain('Đề xuất từ @Vy');

    const applyBtn = dom.querySelector('[data-testid="sop-advisor-apply-btn"]');
    expect(applyBtn).not.toBeNull();
    await act(async () => {
      applyBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(rpcState.updateNoteSpy).toHaveBeenCalledTimes(1);
    expect(rpcState.updateNoteSpy).toHaveBeenCalledWith({
      noteId: '22222222-2222-4222-8222-222222222222',
      revision: 3,
      body: advice.proposedSopMarkdown,
    });
    expect(onApplied).toHaveBeenCalledWith(4);
  });

  it('hides Wiki apply button and offers copy fallback when linked Wiki SOP is read-only', async () => {
    const advice = sampleAdvice(false);
    const dom = await mountDialog('vi', {
      initialBottlenecks: advice.bottlenecks,
      initialAdvisor: advice,
    });
    expect(dom.querySelector('[data-testid="sop-advisor-apply-btn"]')).toBeNull();
    expect(dom.querySelector('[data-testid="sop-advisor-copy-btn"]')).not.toBeNull();
  });
});
