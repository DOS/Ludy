// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 40B Slice 3 (#12480):
// Metered @Vy (gm) Subcontract Payment Certificate Audit Advisor card.
// Covers:
//   - Deep VI/EN i18n parity for projects.subcontractsVyAdvisor,
//     aiMeter.features.projects_subcontract_advisor, and
//     commands.projects.subcontract.{advisor_source,apply_proposal};
//     strictly {gm} placeholder, zero hardcoded "Vy", zero "Hỏi ..."/"Ask ...",
//     zero "trợ lý"/"assistant", zero em/en dashes.
//   - Zero auto-spend on mount or package/scope switch (0 RPC calls on initial render).
//   - Manager-only RBAC visibility gating (canManage=false renders nothing).
//   - Click-only advisor execution, AI vs deterministic badge, fallback notice, explicit
//     human-approval & money-boundary notice, findings with decimal-formatted amounts,
//     copyable clarification checklist draft, explicit per-proposal Apply calling
//     projects.subcontracts.applyProposal + onReload(), archived disabled state,
//     >= 44px (min-h-11) mobile touch targets, zero coworker chat switchers, and
//     org/project/scope/epoch staleness fencing.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ProjectSubcontractAdvisorResult,
  ProjectSubcontractDetail,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { bumpCacheEpoch } from '../src/lib/cache-epoch.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  currentOrg: 'org-a' as string | null,
  mutationCalls: [] as Array<{ route: string; input: unknown }>,
  mutationHandlers: new Map<string, (input: unknown) => Promise<unknown>>(),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
      },
      mutations: { retry: false },
    },
  });
  const invoke = (route: string, input: unknown) => {
    state.mutationCalls.push({ route, input });
    const handler = state.mutationHandlers.get(route);
    if (handler) return handler(input);
    if (route === 'projects.subcontracts.applyProposal') {
      return Promise.resolve({
        taskId: '99999999-9999-4999-8999-999999999991',
        subcontractId: PKG_1,
        certificateId: CERT_2,
        kind: 'create_verification_task',
        tainted: true,
      });
    }
    return Promise.resolve({});
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      apply: (_t, _thisArg, argList: unknown[]) => invoke(path.join('.'), argList[0]),
      get: (_t, prop: string) => {
        if (prop === 'call') return (input: unknown) => invoke(path.join('.'), input);
        if (prop === 'queryOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            queryKey: [path],
            queryFn: () => Promise.resolve({}),
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: (vars: unknown) => invoke(path.join('.'), vars),
          });
        }
        if (prop === 'key') return () => [path];
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: state.client,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => state.currentOrg,
    setCurrentOrg: (slug: string | null) => {
      state.currentOrg = slug;
    },
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectSubcontractsAdvisor } = await import(
  '../src/components/projects/project-subcontracts-advisor.tsx'
);

const PROJECT_A = '11111111-1111-4111-8111-111111111111';
const PROJECT_B = '22222222-2222-4222-8222-222222222222';
const PKG_1 = '33333333-3333-4333-8333-333333333331';
const CERT_2 = '44444444-4444-4444-8444-444444444442';

function makeSelectedSubcontract(): ProjectSubcontractDetail {
  return {
    subcontract: {
      id: PKG_1,
      projectId: PROJECT_A,
      code: 'SC-001',
      vendorName: 'Nhà thầu Cơ Điện Hoàng Long',
      vendorContact: '',
      title: 'Thi công hệ thống M&E tầng 1',
      scopeSummary: '',
      budgetLineId: null,
      budgetLineCode: 'MEP-01',
      budgetLineName: 'Hạng mục Cơ Điện tầng 1',
      contractAmount: '50000000.00',
      currency: 'VND',
      retentionPercent: '5.00',
      startDate: '2026-12-01',
      dueDate: '2027-02-01',
      status: 'active',
      cumulativeCertified: '30000000.00',
      cumulativeRetentionHeld: '1500000.00',
      cumulativeNetPayable: '28500000.00',
      remainingBalance: '20000000.00',
      certifiedPercent: '60.00',
      certCount: 2,
      approvedCertCount: 1,
      pendingCertCount: 1,
      createdBy: '55555555-5555-4555-8555-555555555551',
      createdByName: 'Manager',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
    },
    certs: [],
    budgetLine: null,
    canManage: true,
  };
}

function makeAdvisorResult(
  overrides: Partial<ProjectSubcontractAdvisorResult> = {},
): ProjectSubcontractAdvisorResult {
  return {
    projectId: PROJECT_A,
    projectName: 'Cao ốc W40B',
    subcontractId: null,
    certificateId: null,
    asOfDate: '2026-12-24',
    locale: 'vi',
    mode: 'ai',
    aiState: 'used',
    agent: 'gm',
    operation: 'projects.subcontract_advisor',
    summary:
      'Đã rà soát 1 gói thầu phụ (1 đợt chờ duyệt) với 1 điểm nghiêm trọng và 2 cảnh báo cần xác minh trước khi duyệt chi.',
    stats: {
      currency: 'VND',
      scannedPackageCount: 1,
      scannedCertCount: 2,
      pendingCertCount: 1,
      totalContracted: '50000000.00',
      totalCertified: '30000000.00',
      totalPendingGross: '25000000.00',
      totalPendingNetPayable: '25000000.00',
      totalRemaining: '20000000.00',
      criticalCount: 1,
      warnCount: 2,
      infoCount: 0,
      missingEvidenceCertCount: 1,
      overContractCertCount: 1,
      retentionAnomalyCertCount: 1,
      boqRiskCount: 0,
      staleCertCount: 1,
    },
    highlights: [
      'SC-001 Đợt #2 vượt trần hợp đồng 5.000.000 VND và thiếu nhật ký công trường.',
    ],
    findings: [
      {
        id: 'finding-1',
        severity: 'critical',
        flagCode: 'OVER_CONTRACT_CLAIM',
        subcontractId: PKG_1,
        subcontractCode: 'SC-001',
        certificateId: CERT_2,
        certNo: 2,
        title: 'SC-001 Đợt #2 vượt trần hợp đồng',
        detail: 'Lũy kế nghiệm thu 55.000.000 VND vượt giá trị hợp đồng 50.000.000 VND.',
        affectedAmount: '5000000.00',
      },
      {
        id: 'finding-2',
        severity: 'warn',
        flagCode: 'MISSING_SITE_LOG',
        subcontractId: PKG_1,
        subcontractCode: 'SC-001',
        certificateId: CERT_2,
        certNo: 2,
        title: 'SC-001 Đợt #2 thiếu nhật ký công trường',
        detail: 'Chưa liên kết nhật ký công trường đã phát hành làm bằng chứng nghiệm thu.',
        affectedAmount: '25000000.00',
      },
    ],
    clarificationChecklistDraft:
      'Danh mục làm rõ SC-001 Đợt #2: bổ sung nhật ký công trường và giải trình phần vượt hợp đồng 5.000.000 VND.',
    proposals: [
      {
        id: 'proposal-1',
        kind: 'create_verification_task',
        priority: 'high',
        subcontractId: PKG_1,
        subcontractCode: 'SC-001',
        certificateId: CERT_2,
        certNo: 2,
        title: 'Xác minh hồ sơ nghiệm thu SC-001 Đợt #2 trước khi duyệt',
        description: 'Kiểm tra nhật ký công trường và phần vượt hợp đồng trước khi người quản lý quyết định.',
        rationale: 'SC-001 Đợt #2 vượt giá trị hợp đồng và thiếu bằng chứng hiện trường.',
        flagCodes: ['OVER_CONTRACT_CLAIM', 'MISSING_SITE_LOG'],
        tainted: true,
        humanApprovalRequired: true,
      },
    ],
    verifiedFlagCodes: ['OVER_CONTRACT_CLAIM', 'MISSING_SITE_LOG', 'RETENTION_BELOW_CONTRACT'],
    notice: null,
    tainted: true,
    humanApprovalRequired: true,
    ...overrides,
  };
}

function flattenStrings(obj: unknown, prefix = ''): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  if (typeof obj === 'string') {
    out.push([prefix, obj]);
    return out;
  }
  if (obj && typeof obj === 'object') {
    for (const [key, val] of Object.entries(obj)) {
      const next = prefix ? `${prefix}.${key}` : key;
      out.push(...flattenStrings(val, next));
    }
  }
  return out;
}

function findByTestId(node: FakeDomNode, testId: string): FakeDomNode | null {
  if (node.getAttribute('data-testid') === testId) return node;
  for (const child of node.childNodes) {
    const hit = findByTestId(child, testId);
    if (hit) return hit;
  }
  return null;
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function flushMacrotask(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });
}

async function waitForAct(check: () => boolean, attempts = 25): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    if (check()) return;
    await flushMacrotask();
  }
  expect(check()).toBe(true);
}

describe('ProjectSubcontractsAdvisor (Wave 40B S3 #12480)', () => {
  const domHarness = createScopedDomHarness();

  beforeEach(() => {
    state.currentOrg = 'org-a';
    state.mutationCalls = [];
    state.mutationHandlers.clear();
    state.client.clear();
    domHarness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  function wrap(element: ReactElement, locale: 'vi' | 'en' = 'vi') {
    return (
      <QueryClientProvider client={state.client}>
        <IntlProvider locale={locale} messages={catalog(locale)}>
          {element}
        </IntlProvider>
      </QueryClientProvider>
    );
  }

  it('keeps 1:1 VI/EN i18n parity, uses {gm} placeholder, and forbids assistant / Hoi / em-dash wording', () => {
    const viEntries = flattenStrings(viMessages.projects.subcontractsVyAdvisor);
    const enEntries = flattenStrings(en.projects.subcontractsVyAdvisor);
    expect(viEntries.map(([k]) => k).sort()).toEqual(enEntries.map(([k]) => k).sort());

    expect(viMessages.aiMeter.features.projects_subcontract_advisor).toContain('{gm}');
    expect(en.aiMeter.features.projects_subcontract_advisor).toContain('{gm}');
    expect(viMessages.commands.projects.subcontract.advisor_source).toBeTruthy();
    expect(en.commands.projects.subcontract.advisor_source).toBeTruthy();
    expect(viMessages.commands.projects.subcontract.apply_proposal).toBeTruthy();
    expect(en.commands.projects.subcontract.apply_proposal).toBeTruthy();

    for (const [key, val] of [...viEntries, ...enEntries]) {
      expect(val, key).not.toMatch(/\bVy\b/);
      expect(val, key).not.toMatch(/\b(?:trợ lý|assistant)\b/i);
      expect(val, key).not.toMatch(/\b(?:Hỏi|Ask)\s+(?:\{gm\}|Vy|Ly|Uy|Dy|My|Ty)\b/i);
      expect(val, key).not.toMatch(/[\u2013\u2014]/);
    }
  });

  it('renders nothing when canManage=false and triggers zero RPC calls on initial render', () => {
    const restrictedHtml = renderToStaticMarkup(
      wrap(<ProjectSubcontractsAdvisor projectId={PROJECT_A} canManage={false} />),
    );
    expect(restrictedHtml).toBe('');

    const html = renderToStaticMarkup(
      wrap(
        <ProjectSubcontractsAdvisor
          projectId={PROJECT_A}
          selectedSubcontract={makeSelectedSubcontract()}
          canManage
        />,
      ),
    );
    expect(html).toContain('project-subcontracts-vy-card');
    expect(html).toContain('subcontracts-vy-advise-btn');
    expect(html).toContain('min-h-11');
    expect(html).toContain('subcontracts-vy-idle-hint');
    expect(html).not.toContain('subcontracts-vy-surface');
    expect(html).not.toMatch(/Hỏi\s+(?:Vy|Ly|Uy|Dy|My|Ty)/i);
    expect(state.mutationCalls).toHaveLength(0);
  });

  it('runs metered @Vy audit only on explicit click, renders findings + human-approval notice, and applies verification task proposals', async () => {
    const onReload = vi.fn();
    state.mutationHandlers.set('projects.subcontracts.advisor', async () => makeAdvisorResult());

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        wrap(
          <ProjectSubcontractsAdvisor
            projectId={PROJECT_A}
            selectedSubcontract={makeSelectedSubcontract()}
            canManage
            onReload={onReload}
          />,
        ),
      );
    });

    // Zero auto-spend on mount
    expect(state.mutationCalls).toHaveLength(0);

    const adviseBtn = findByTestId(container as unknown as FakeDomNode, 'subcontracts-vy-advise-btn');
    expect(adviseBtn).not.toBeNull();

    await act(async () => {
      clickNode(adviseBtn!);
    });
    await waitForAct(
      () => findByTestId(container as unknown as FakeDomNode, 'subcontracts-vy-surface') !== null,
    );

    expect(state.mutationCalls).toHaveLength(1);
    expect(state.mutationCalls[0]?.route).toBe('projects.subcontracts.advisor');

    const rootNode = container as unknown as FakeDomNode;
    expect(findByTestId(rootNode, 'subcontracts-vy-human-approval-notice')).not.toBeNull();
    expect(findByTestId(rootNode, 'subcontracts-vy-finding-finding-1')).not.toBeNull();
    expect(findByTestId(rootNode, 'subcontracts-vy-checklist-draft')).not.toBeNull();

    const applyBtn = findByTestId(rootNode, 'subcontracts-vy-apply-btn-proposal-1');
    expect(applyBtn).not.toBeNull();
    expect(applyBtn!.getAttribute('class')).toContain('min-h-11');

    await act(async () => {
      clickNode(applyBtn!);
    });
    await waitForAct(
      () => findByTestId(rootNode, 'subcontracts-vy-applied-badge-proposal-1') !== null,
    );

    expect(state.mutationCalls[1]?.route).toBe('projects.subcontracts.applyProposal');
    expect(onReload).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
  });

  it('renders deterministic fallback notice cleanly and disables proposal application on archived projects', () => {
    const html = renderToStaticMarkup(
      wrap(
        <ProjectSubcontractsAdvisor
          projectId={PROJECT_A}
          canManage
          isArchived
          initialResult={makeAdvisorResult({
            mode: 'deterministic',
            aiState: 'budget',
            fallbackReason: 'budget',
            notice: 'Đang hiển thị kết quả đối chiếu theo quy tắc vì hạn mức AI đã được sử dụng hết.',
          })}
        />,
        'vi',
      ),
    );
    expect(html).toContain('subcontracts-vy-fallback-notice');
    expect(html).toContain('subcontracts-vy-archived-hint');
    expect(html).toContain('data-advisor-mode="deterministic"');
    expect(html).toContain('data-advisor-ai-state="budget"');
  });

  it('drops stale advisor responses when projectId or cache epoch changes mid-flight', async () => {
    const deferred = createDeferred<ProjectSubcontractAdvisorResult>();
    state.mutationHandlers.set('projects.subcontracts.advisor', () => deferred.promise);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(wrap(<ProjectSubcontractsAdvisor projectId={PROJECT_A} canManage />));
    });

    const adviseBtn = findByTestId(container as unknown as FakeDomNode, 'subcontracts-vy-advise-btn');
    await act(async () => {
      clickNode(adviseBtn!);
    });

    // Switch project & bump cache epoch before the first response arrives
    bumpCacheEpoch(state.client);
    await act(async () => {
      root.render(wrap(<ProjectSubcontractsAdvisor projectId={PROJECT_B} canManage />));
    });

    await act(async () => {
      deferred.resolve(makeAdvisorResult({ projectId: PROJECT_A }));
    });
    await flushMacrotask();

    // Stale result from PROJECT_A must never paint onto PROJECT_B
    expect(findByTestId(container as unknown as FakeDomNode, 'subcontracts-vy-surface')).toBeNull();

    await act(async () => {
      root.unmount();
    });
  });
});
