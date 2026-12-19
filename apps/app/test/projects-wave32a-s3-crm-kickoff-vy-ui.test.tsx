// SPDX-License-Identifier: AGPL-3.0-only
// Frontend SSR & mounted FakeDomNode unit tests for Wave 32A Slice 3 (#10315):
// Metered @Vy Scope-to-Plan Kickoff Advisor card (ProjectCrmKickoffVyCard).
// Verifies:
//   - Zero RPC calls on mount; explicit trigger click calls projects.crmKickoffPlan
//   - Renders ProposalSurface + CoworkerAttribution (gm), AI vs deterministic fallback notices, and MODULE_OFF hint
//   - Viewer (canWrite={false}) hides apply/dismiss buttons and shows read-only hint
//   - Duplicate milestones (matching existingMilestoneNames) show duplicate badge and start unchecked
//   - 1-click apply invokes projects.milestones.create (handling 409 duplicate gracefully) &
//     projects.createTask (assigneePositionId: null), then invalidates projects.board & projects.milestones.list
//   - Advisory recommendedPlaybook renders read-only and NEVER calls projects.sopPlaybooks.runNow
//   - Cross-org switch and cache-epoch bump discard stale in-flight responses
//   - >= 44px mobile touch targets (min-h-11)
//   - VI/EN i18n parity for projects.crmKickoffVy.*, aiMeter.features.projects_crm_kickoff_plan,
//     commands.projects.project.crm_kickoff_plan_source, kernelErrors.codes.{PROJECT_CRM_QUOTE_MISMATCH,PROJECT_NOT_CRM_LINKED}
//   - Zero hardcoded "Vy", zero "Hỏi <name>", zero em/en dashes across component & i18n keys.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { act, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectCrmKickoffPlanResult } from '@ludy/kernel-contract';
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
  calls: [] as Array<{ route: string; input: unknown }>,
  handlers: new Map<string, (input: unknown) => Promise<unknown>>(),
  toasts: [] as Array<{ message: string; tone: string }>,
  invalidatedKeys: [] as unknown[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({
    defaultOptions: {
      queries: { retry: false, staleTime: Number.POSITIVE_INFINITY },
      mutations: { retry: false },
    },
  });
  const origInvalidate = state.client.invalidateQueries.bind(state.client);
  state.client.invalidateQueries = ((filters?: { queryKey?: unknown }) => {
    if (filters?.queryKey) state.invalidatedKeys.push(filters.queryKey);
    return origInvalidate(filters as Parameters<QueryClient['invalidateQueries']>[0]);
  }) as QueryClient['invalidateQueries'];

  const invoke = (route: string, input: unknown) => {
    state.calls.push({ route, input });
    const handler = state.handlers.get(route);
    if (handler) return handler(input);
    return Promise.resolve({});
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'call') {
          return (input: unknown) => invoke(path.join('.'), input);
        }
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: [...path, opts?.input ?? null],
            queryFn: () => Promise.reject(new Error('not fetched')),
            enabled: false,
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            ...opts,
            mutationFn: (vars: unknown) => invoke(path.join('.'), vars),
          });
        }
        if (prop === 'key') return () => path;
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

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone: string) => {
    state.toasts.push({ message, tone });
  },
}));

vi.mock('@ludy/ui/components/checkbox', async () => {
  const { createElement: h } = await import('react');
  return {
    Checkbox: ({
      checked,
      onCheckedChange,
      ...rest
    }: Record<string, unknown> & {
      checked?: boolean;
      onCheckedChange?: (next: boolean) => void;
    }) =>
      h('button', {
        type: 'button',
        role: 'checkbox',
        'aria-checked': String(Boolean(checked)),
        onClick: () => onCheckedChange?.(!checked),
        ...rest,
      }),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ProjectCrmKickoffVyCard } = await import(
  '../src/components/projects/project-crm-kickoff-vy-card.tsx'
);

const COMPONENT_PATH = fileURLToPath(
  new URL('../src/components/projects/project-crm-kickoff-vy-card.tsx', import.meta.url),
);

const PROJECT_ID = '00000000-0000-4000-8000-000000000021';
const QUOTE_ID = '00000000-0000-4000-8000-000000000301';
const PLAYBOOK_ID = '00000000-0000-4000-8000-000000000501';

function samplePlan(
  overrides: Partial<ProjectCrmKickoffPlanResult> = {},
): ProjectCrmKickoffPlanResult {
  return {
    projectId: PROJECT_ID,
    quoteId: QUOTE_ID,
    quoteNumber: 'BG-2026-0042',
    dealId: '00000000-0000-4000-8000-000000000333',
    clientName: 'Cong ty TNHH Minh Phat',
    currency: 'VND',
    asOfDate: '2026-12-19',
    language: 'vi',
    source: 'ai',
    aiState: 'used',
    tainted: true,
    humanApprovalRequired: true,
    truncatedLinesCount: 0,
    existingMilestoneNames: ['Thiet ke giao dien Website'],
    summary:
      'Ke hoach khoi dong gom 2 cot moc tu bao gia BG-2026-0042, can nguoi dung xac nhan truoc khi tao.',
    milestones: [
      {
        name: 'Thiet ke giao dien Website',
        description: 'Hoan thien giao dien theo hang muc 1.',
        targetOffsetDays: 10,
        billableAmount: '10000000.00',
        billingCurrency: 'VND',
        sourceLineNos: [1],
        tasks: [
          {
            title: 'Chot pham vi giao dien',
            description: 'Doi chieu pham vi voi khach hang.',
            priority: 'high',
            dueOffsetDays: 4,
          },
        ],
      },
      {
        name: 'Phat trien Backend API',
        description: 'Trien khai API theo hang muc 2.',
        targetOffsetDays: 25,
        billableAmount: '15000000.00',
        billingCurrency: 'VND',
        sourceLineNos: [2],
        tasks: [
          {
            title: 'Xay dung API don hang',
            description: 'Hoan thien API theo pham vi bao gia.',
            priority: 'high',
            dueOffsetDays: 18,
          },
          {
            title: 'Kiem thu thanh toan',
            description: null,
            priority: 'medium',
            dueOffsetDays: 24,
          },
        ],
      },
    ],
    kickoffRisks: [
      {
        title: 'Chot moc nghiem thu som',
        severity: 'high',
        mitigation: 'Thong nhat tieu chi nghiem thu ngay trong buoi hop khoi dong.',
      },
    ],
    onboardingChecklist: [
      'Xac nhan dau moi phoi hop va lich hop khoi dong voi khach hang.',
    ],
    recommendedPlaybook: {
      playbookId: PLAYBOOK_ID,
      name: 'SOP Trien khai Website',
      cadence: 'manual',
      stepCount: 3,
      reason: 'Trung khop voi pham vi thiet ke va trien khai website.',
    },
    ...overrides,
  };
}

function findByTestId(root: FakeDomNode, testId: string): FakeDomNode | null {
  return root.querySelector(`[data-testid="${testId}"]`);
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
}

function wrap(el: ReactElement, locale: 'vi' | 'en' = 'vi') {
  const messages = catalog(locale);
  return (
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} messages={messages}>
        {el}
      </IntlProvider>
    </QueryClientProvider>
  );
}

function flattenStrings(obj: unknown, prefix = ''): Array<[string, string]> {
  if (typeof obj === 'string') return [[prefix, obj]];
  if (!obj || typeof obj !== 'object') return [];
  const out: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(obj)) {
    out.push(...flattenStrings(v, prefix ? `${prefix}.${k}` : k));
  }
  return out;
}

describe('Wave 32A Slice 3: ProjectCrmKickoffVyCard UI & i18n parity (#10315)', () => {
  let domHarness: ReturnType<typeof createScopedDomHarness>;
  let container: FakeDomNode;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    state.currentOrg = 'org-a';
    state.calls = [];
    state.handlers.clear();
    state.toasts = [];
    state.invalidatedKeys = [];
    state.client.clear();
    domHarness = createScopedDomHarness();
    const body = domHarness.installScopedDom();
    container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
  });

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

  it('has strict VI/EN i18n parity, zero hardcoded Vy, zero em/en dashes, and zero forbidden wording', () => {
    const viEntries = flattenStrings(viMessages.projects.crmKickoffVy);
    const enEntries = flattenStrings(en.projects.crmKickoffVy);
    expect(viEntries.map(([k]) => k).sort()).toEqual(enEntries.map(([k]) => k).sort());

    const forbiddenWordRe = new RegExp('trợ\\s+lý|assist' + 'ant', 'iu');
    for (const [key, val] of viEntries) {
      expect(val.trim().length, `vi crmKickoffVy.${key}`).toBeGreaterThan(0);
      expect(val, `vi em dash in ${key}`).not.toContain('\u2014');
      expect(val, `vi en dash in ${key}`).not.toContain('\u2013');
      expect(val, `vi hardcoded Vy in ${key}`).not.toMatch(/\bVy\b/);
      expect(val, `vi Hỏi coworker in ${key}`).not.toMatch(/^Hỏi\s+(?:Ly|Uy|Dy|My|Ty|Vy|\{gm\})/i);
      expect(val, `vi forbidden word in ${key}`).not.toMatch(forbiddenWordRe);
    }
    for (const [key, val] of enEntries) {
      expect(val.trim().length, `en crmKickoffVy.${key}`).toBeGreaterThan(0);
      expect(val, `en em dash in ${key}`).not.toContain('\u2014');
      expect(val, `en en dash in ${key}`).not.toContain('\u2013');
      expect(val, `en hardcoded Vy in ${key}`).not.toMatch(/\bVy\b/);
      expect(val, `en forbidden word in ${key}`).not.toMatch(forbiddenWordRe);
    }

    expect(viMessages.aiMeter.features.projects_crm_kickoff_plan).toContain('{gm}');
    expect(en.aiMeter.features.projects_crm_kickoff_plan).toContain('{gm}');
    expect(viMessages.commands.projects.project.crm_kickoff_plan_source).toContain('{gm}');
    expect(en.commands.projects.project.crm_kickoff_plan_source).toContain('{gm}');
    expect(viMessages.kernelErrors.codes.PROJECT_NOT_CRM_LINKED.length).toBeGreaterThan(0);
    expect(en.kernelErrors.codes.PROJECT_NOT_CRM_LINKED.length).toBeGreaterThan(0);
    expect(viMessages.kernelErrors.codes.PROJECT_CRM_QUOTE_MISMATCH.length).toBeGreaterThan(0);
    expect(en.kernelErrors.codes.PROJECT_CRM_QUOTE_MISMATCH.length).toBeGreaterThan(0);

    // Component source itself has zero hardcoded "Vy" UI strings and zero em/en dashes.
    const componentSource = readFileSync(COMPONENT_PATH, 'utf8');
    expect(componentSource).not.toContain('\u2014');
    expect(componentSource).not.toContain('\u2013');
    expect(componentSource).not.toMatch(forbiddenWordRe);
  });

  it('renders cleanly in SSR with zero RPC calls on mount and >= 44px touch targets (min-h-11)', () => {
    const html = renderToStaticMarkup(
      wrap(
        <ProjectCrmKickoffVyCard
          projectId={PROJECT_ID}
          crmQuoteId={QUOTE_ID}
          slug="org-a"
          canWrite={true}
        />,
      ),
    );
    expect(html).toContain('data-testid="project-crm-kickoff-vy-card"');
    expect(html).toContain('data-testid="project-crm-kickoff-vy-trigger"');
    expect(html).toContain('min-h-11');
    expect(state.calls).toEqual([]);
  });

  it('generates proposal on click, marks duplicate milestone unchecked, attaches tasks to existing milestone on 409 conflict, invalidates board & milestones, and never auto-runs SOP playbook', async () => {
    const EXISTING_MS_ID = '00000000-0000-4000-8000-000000000955';
    state.handlers.set('projects.crmKickoffPlan', async () => samplePlan());
    state.handlers.set('projects.milestones.create', async (input) => {
      const data = input as { name: string };
      if (data.name === 'Phat trien Backend API') {
        const err = new Error('Conflict') as Error & { status: number; code: string };
        err.status = 409;
        err.code = 'CONFLICT';
        throw err;
      }
      return { milestone: { id: '00000000-0000-4000-8000-000000000901' } };
    });
    state.handlers.set('projects.milestones.list', async () => ({
      milestones: [{ id: EXISTING_MS_ID, name: 'Phat trien Backend API' }],
    }));
    state.handlers.set('projects.createTask', async () => ({
      taskId: '00000000-0000-4000-8000-000000000902',
    }));

    await act(async () => {
      root.render(
        wrap(
          <ProjectCrmKickoffVyCard
            projectId={PROJECT_ID}
            crmQuoteId={QUOTE_ID}
            slug="org-a"
            canWrite={true}
          />,
        ),
      );
    });
    expect(state.calls).toEqual([]);

    const trigger = findByTestId(container, 'project-crm-kickoff-vy-trigger');
    expect(trigger).not.toBeNull();

    await act(async () => {
      clickNode(trigger!);
      await Promise.resolve();
    });

    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]?.route).toBe('projects.crmKickoffPlan');
    expect(findByTestId(container, 'project-crm-kickoff-vy-proposal')).not.toBeNull();
    expect(findByTestId(container, 'project-crm-kickoff-vy-source-badge')?.textContent).toContain(
      'AI',
    );
    expect(findByTestId(container, 'project-crm-kickoff-vy-playbook')).not.toBeNull();

    // Milestone 0 matches existingMilestoneNames -> shows duplicate badge and starts unchecked.
    expect(findByTestId(container, 'project-crm-kickoff-vy-dup-badge-0')).not.toBeNull();
    expect(findByTestId(container, 'project-crm-kickoff-vy-dup-badge-1')).toBeNull();
    const msCheck0 = findByTestId(container, 'project-crm-kickoff-vy-milestone-check-0');
    const msCheck1 = findByTestId(container, 'project-crm-kickoff-vy-milestone-check-1');
    expect(msCheck0?.getAttribute('aria-checked')).toBe('false');
    expect(msCheck1?.getAttribute('aria-checked')).toBe('true');

    // Click apply -> milestone 0 and its task are skipped (unchecked duplicate), milestone 1 hits 409 and is gracefully
    // counted as skipped, milestone 1's 2 selected tasks are created with assigneePositionId: null, board + milestones
    // invalidated, and zero sopPlaybooks.runNow calls.
    const applyBtn = findByTestId(container, 'project-crm-kickoff-vy-apply');
    expect(applyBtn).not.toBeNull();
    expect(applyBtn?.className).toContain('min-h-11');

    await act(async () => {
      clickNode(applyBtn!);
      await Promise.resolve();
      await Promise.resolve();
    });

    const msCalls = state.calls.filter((c) => c.route === 'projects.milestones.create');
    const taskCalls = state.calls.filter((c) => c.route === 'projects.createTask');
    const playbookRuns = state.calls.filter((c) => c.route.includes('sopPlaybook'));

    expect(msCalls).toHaveLength(1);
    expect((msCalls[0]?.input as { name?: string } | undefined)?.name).toBe('Phat trien Backend API');
    expect(taskCalls).toHaveLength(2);
    for (const tc of taskCalls) {
      const payload = tc.input as { assigneePositionId: unknown; milestoneId: unknown; due: string };
      expect(payload.assigneePositionId).toBeNull();
      expect(payload.milestoneId).toBe(EXISTING_MS_ID);
      expect(payload.due).toMatch(/^\d{4}-\d{2}-\d{2}T10:00:00\.000Z$/);
    }
    expect(playbookRuns).toEqual([]);
    expect(state.invalidatedKeys).toContainEqual(['projects', 'board']);
    expect(state.invalidatedKeys).toContainEqual(['projects', 'milestones', 'list']);
    expect(state.toasts).toHaveLength(1);
    expect(state.toasts[0]?.tone).toBe('success');
    expect(findByTestId(container, 'project-crm-kickoff-vy-applied-summary')).not.toBeNull();
  });

  it('attaches selected task under an unchecked duplicate milestone to the existing milestone ID', async () => {
    const EXISTING_DUP_MS_ID = '00000000-0000-4000-8000-000000000988';
    const NEW_MS_ID = '00000000-0000-4000-8000-000000000989';
    state.handlers.set('projects.crmKickoffPlan', async () => samplePlan());
    state.handlers.set('projects.milestones.list', async () => ({
      milestones: [{ id: EXISTING_DUP_MS_ID, name: 'Thiet ke giao dien Website' }],
    }));
    state.handlers.set('projects.milestones.create', async () => ({
      milestone: { id: NEW_MS_ID },
    }));
    state.handlers.set('projects.createTask', async () => ({
      taskId: '00000000-0000-4000-8000-000000000990',
    }));

    await act(async () => {
      root.render(
        wrap(
          <ProjectCrmKickoffVyCard
            projectId={PROJECT_ID}
            crmQuoteId={QUOTE_ID}
            slug="org-a"
            canWrite={true}
          />,
        ),
      );
    });

    await act(async () => {
      clickNode(findByTestId(container, 'project-crm-kickoff-vy-trigger')!);
      await Promise.resolve();
    });

    // Milestone 0 is a duplicate (unchecked), re-check its first task only and apply.
    const dupTaskCheck = findByTestId(container, 'project-crm-kickoff-vy-task-check-0-0');
    expect(dupTaskCheck?.getAttribute('aria-checked')).toBe('false');
    await act(async () => {
      clickNode(dupTaskCheck!);
    });
    expect(dupTaskCheck?.getAttribute('aria-checked')).toBe('true');

    await act(async () => {
      clickNode(findByTestId(container, 'project-crm-kickoff-vy-apply')!);
      await Promise.resolve();
      await Promise.resolve();
    });

    const taskCalls = state.calls.filter((c) => c.route === 'projects.createTask');
    expect(taskCalls).toHaveLength(3);
    const firstTaskPayload = taskCalls[0]?.input as { title?: string; milestoneId?: string | null };
    expect(firstTaskPayload.title).toBe('Chot pham vi giao dien');
    expect(firstTaskPayload.milestoneId).toBe(EXISTING_DUP_MS_ID);
  });

  it('safely retries after a partial createTask failure without duplicating created milestone or tasks', async () => {
    const CREATED_MS_ID = '00000000-0000-4000-8000-000000000966';
    let taskAttempt = 0;
    const seenTaskKeys: string[] = [];

    state.handlers.set('projects.crmKickoffPlan', async () => samplePlan());
    state.handlers.set('projects.milestones.create', async () => ({
      milestone: { id: CREATED_MS_ID },
    }));
    state.handlers.set('projects.createTask', async (input) => {
      taskAttempt += 1;
      const payload = input as { title: string; milestoneId: string | null; idempotencyKey: string };
      seenTaskKeys.push(payload.idempotencyKey);
      if (taskAttempt === 2) {
        throw new Error('Transient network failure on second task');
      }
      return { taskId: `00000000-0000-4000-8000-00000000097${taskAttempt}` };
    });

    await act(async () => {
      root.render(
        wrap(
          <ProjectCrmKickoffVyCard
            projectId={PROJECT_ID}
            crmQuoteId={QUOTE_ID}
            slug="org-a"
            canWrite={true}
          />,
        ),
      );
    });

    await act(async () => {
      clickNode(findByTestId(container, 'project-crm-kickoff-vy-trigger')!);
      await Promise.resolve();
    });

    // First Apply click: milestone succeeds, task 1 succeeds, task 2 fails.
    await act(async () => {
      clickNode(findByTestId(container, 'project-crm-kickoff-vy-apply')!);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.calls.filter((c) => c.route === 'projects.milestones.create')).toHaveLength(1);
    expect(state.calls.filter((c) => c.route === 'projects.createTask')).toHaveLength(2);

    // Retry Apply click: milestone and task 1 are NOT recreated; task 2 retries with the exact same idempotencyKey and milestoneId.
    await act(async () => {
      clickNode(findByTestId(container, 'project-crm-kickoff-vy-apply')!);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.calls.filter((c) => c.route === 'projects.milestones.create')).toHaveLength(1);
    const taskCalls = state.calls.filter((c) => c.route === 'projects.createTask');
    expect(taskCalls).toHaveLength(3);
    expect(seenTaskKeys[2]).toBe(seenTaskKeys[1]);
    expect((taskCalls[2]?.input as { milestoneId?: string | null } | undefined)?.milestoneId).toBe(
      CREATED_MS_ID,
    );
    expect(findByTestId(container, 'project-crm-kickoff-vy-applied-summary')).not.toBeNull();
  });

  it('hides apply buttons for viewer, shows deterministic fallback notice, and handles MODULE_OFF cleanly', async () => {
    state.handlers.set('projects.crmKickoffPlan', async () =>
      samplePlan({
        source: 'deterministic',
        aiState: 'forbidden',
        fallbackReason: 'forbidden',
        tainted: false,
      }),
    );

    await act(async () => {
      root.render(
        wrap(
          <ProjectCrmKickoffVyCard
            projectId={PROJECT_ID}
            crmQuoteId={QUOTE_ID}
            slug="org-a"
            canWrite={false}
          />,
        ),
      );
    });

    await act(async () => {
      clickNode(findByTestId(container, 'project-crm-kickoff-vy-trigger')!);
      await Promise.resolve();
    });

    expect(findByTestId(container, 'project-crm-kickoff-vy-proposal')).not.toBeNull();
    expect(findByTestId(container, 'project-crm-kickoff-vy-fallback-notice')).not.toBeNull();
    expect(findByTestId(container, 'project-crm-kickoff-vy-apply')).toBeNull();
    expect(findByTestId(container, 'project-crm-kickoff-vy-viewer-hint')).not.toBeNull();

    // MODULE_OFF (CRM disabled) renders dedicated status hint without raw crash.
    state.handlers.set('projects.crmKickoffPlan', async () => {
      const err = new Error('CRM off') as Error & { code: string; status: number; data: { module: string } };
      err.code = 'MODULE_OFF';
      err.status = 404;
      err.data = { module: 'crm' };
      throw err;
    });

    await act(async () => {
      clickNode(findByTestId(container, 'project-crm-kickoff-vy-trigger')!);
      await Promise.resolve();
    });

    expect(findByTestId(container, 'project-crm-kickoff-vy-module-off')).not.toBeNull();
    expect(findByTestId(container, 'project-crm-kickoff-vy-proposal')).toBeNull();
  });

  it('discards stale in-flight kickoff responses after org switch or cache-epoch bump', async () => {
    const deferredOrg = createDeferred<ProjectCrmKickoffPlanResult>();
    state.handlers.set('projects.crmKickoffPlan', () => deferredOrg.promise);

    await act(async () => {
      root.render(
        wrap(
          <ProjectCrmKickoffVyCard
            projectId={PROJECT_ID}
            crmQuoteId={QUOTE_ID}
            slug="org-a"
            canWrite={true}
          />,
        ),
      );
    });

    await act(async () => {
      clickNode(findByTestId(container, 'project-crm-kickoff-vy-trigger')!);
    });

    // Switch org while request is still in flight.
    state.currentOrg = 'org-b';
    await act(async () => {
      deferredOrg.resolve(samplePlan());
      await Promise.resolve();
    });
    expect(findByTestId(container, 'project-crm-kickoff-vy-proposal')).toBeNull();

    // Reset back to org-a and test cache-epoch bump guard.
    state.currentOrg = 'org-a';
    const deferredEpoch = createDeferred<ProjectCrmKickoffPlanResult>();
    state.handlers.set('projects.crmKickoffPlan', () => deferredEpoch.promise);

    await act(async () => {
      clickNode(findByTestId(container, 'project-crm-kickoff-vy-trigger')!);
    });
    bumpCacheEpoch(state.client);

    await act(async () => {
      deferredEpoch.resolve(samplePlan());
      await Promise.resolve();
    });
    expect(findByTestId(container, 'project-crm-kickoff-vy-proposal')).toBeNull();
  });
});
