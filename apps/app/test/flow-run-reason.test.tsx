// SPDX-License-Identifier: AGPL-3.0-only
// The run history of a flow says why a run or a step ended (#13665): a blocked run names its cause, an AI step that used the
// went on without AI is no error, a cause stands once, and a raw code is never shown. The sheet is a stand-in: it draws a portal,
// which static markup leaves out.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowRunView, FlowStepRunView, FlowView } from '@ludy/kernel-contract';
import { FLOW_REASON_CODES, describeRunReason, describeStepReason } from '../src/components/flows/flow-run-reason.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog, translatorFor } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({ qc: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: ({ children }: { children?: ReactNode }) => <a href="/">{children}</a>,
}));
vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient } = await import('@tanstack/react-query');
  state.qc = new QueryClient();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) =>
        prop === 'queryOptions'
          ? (options?: { input?: unknown }) => ({
              queryKey: options?.input === undefined ? path : [...path, options.input],
              queryFn: () => Promise.reject(new Error('not fetched')),
            })
          : node([...path, prop]),
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: state.qc,
    errorMessage: (error: unknown) => String(error),
    takeOrgLeftNotice: () => null,
  };
});
vi.mock('@ludy/ui/components/sheet', () => {
  const Pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    Sheet: Pass,
    SheetBody: Pass,
    SheetContent: Pass,
    SheetDescription: Pass,
    SheetFooter: Pass,
    SheetHeader: Pass,
    SheetTitle: Pass,
  };
});

const { FlowRunsDrawer } = await import('../src/components/flows/flow-runs-drawer.tsx');

const FLOW_ID = '01900000-0000-7000-8000-000000000101';
const RUN_ID = '01900000-0000-7000-8000-000000000201';
const STEP_1 = '01900000-0000-7000-8000-000000000301';
const STEP_2 = '01900000-0000-7000-8000-000000000302';
const USER_ID = '01900000-0000-7000-8000-000000000901';
const tVi = translatorFor('vi');
const tEn = translatorFor('en');
const trace = viMessages.aiFlowsPage.trace;

const step = (over: Partial<FlowStepRunView> = {}): FlowStepRunView => ({
  id: STEP_1,
  runId: RUN_ID,
  stepIndex: 0,
  stepId: 's1',
  stepKind: 'action',
  actionType: 'kernel.flow.create_task',
  riskTier: 'R1',
  executionMode: 'auto_executed',
  status: 'succeeded',
  taintedOutput: false,
  targetCommand: null,
  proposalId: null,
  aiStepId: null,
  inputSummary: {},
  outputSummary: {},
  errorCode: null,
  startedAt: '2026-12-28T09:00:00Z',
  finishedAt: '2026-12-28T09:00:01Z',
  ...over,
});
const aiStep = (over: Partial<FlowStepRunView> = {}) => step({ stepKind: 'ai', actionType: 'ai.draft', riskTier: 'R0', ...over });
const run = (over: Partial<FlowRunView> = {}): FlowRunView => ({
  id: RUN_ID,
  flowId: FLOW_ID,
  flowVersion: 1,
  triggerEventId: RUN_ID,
  triggerEventType: 'crm.deal.won',
  idempotencyKey: 'event:1',
  causationRootEventId: RUN_ID,
  causationParentRunId: null,
  recursionDepth: 0,
  actingUserId: USER_ID,
  nextStepIndex: 0,
  status: 'succeeded',
  reasonCode: null,
  aiTokensIn: 0,
  aiTokensOut: 0,
  startedAt: '2026-12-28T09:00:00Z',
  updatedAt: '2026-12-28T09:00:01Z',
  finishedAt: '2026-12-28T09:00:01Z',
  steps: [],
  ...over,
});

function draw(runs: FlowRunView[]): string {
  state.qc.setQueryData(['flows', 'runsList', { flowId: FLOW_ID, limit: 30 }], runs);
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <FlowRunsDrawer
          slug="demo"
          flow={{ id: FLOW_ID, name: 'Luồng thử' } as FlowView}
          open
          pendingProposals={[]}
          onOpenChange={() => undefined}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}
const count = (html: string, text: string) => html.split(text).length - 1;

describe('why a flow run or step ended (#13665)', () => {
  beforeEach(() => state.qc.clear());

  it('has its own words, in both languages, for every code the engine stores', () => {
    const read = (path: string) => readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), 'utf8');
    const source = [
      'packages/kernel/src/automation-flows.ts',
      'apps/kernel/src/automation-flows-ai-worker.ts',
      'packages/agent/src/automation-flows.ts',
    ].map(read).join('\n');
    const written = new Set<string>();
    for (const pattern of [
      /(?:errorCode|error_code|reasonCode|reason_code|lastErrorCode|loopBlock)(?::[^=\n]{1,40}=|:|\s=)[^\n]*?'([A-Z][A-Z_]{4,})'/g,
      /(?:finalizeRun|failResumed|insertTerminalRun|terminateWaitingRun)\(\s*'[a-z_]+',\s*(?:lastErrorCode \?\? )?'([A-Z_]+)'/g,
      /(?:degrade|runFlowAiDeterministicFallback)\((?:req, )?'([A-Z_]+)'/g,
    ]) {
      for (const match of source.matchAll(pattern)) written.add(match[1]!);
    }
    // Answers to the worker about a delivery; no run or step keeps them.
    const notStored = ['ALREADY_RECORDED', 'AI_STEP_CLAIM_ACTIVE', 'CONCURRENCY_BUSY', 'DUPLICATE_RUN', 'LEASE_ACTIVE', 'RUN_NOT_WAITING_AI'];
    expect(written.size).toBeGreaterThan(25);
    expect([...written].filter((code) => !notStored.includes(code) && !(FLOW_REASON_CODES as readonly string[]).includes(code))).toEqual([]);
    expect(Object.keys(trace.reasons).sort()).toEqual([...FLOW_REASON_CODES].sort());
    expect(Object.keys(en.aiFlowsPage.trace.reasons).sort()).toEqual([...FLOW_REASON_CODES].sort());
  });

  it('says why a run with no step was blocked or skipped', () => {
    const html = draw([run({ status: 'blocked', reasonCode: 'RATE_LIMITED' })]);
    expect(html).toContain(`data-testid="trace-run-reason-${RUN_ID}"`);
    expect(html).toContain(trace.reasons.RATE_LIMITED);
    expect(html).not.toContain('RATE_LIMITED');
    expect(describeRunReason(run({ status: 'blocked', reasonCode: 'ACTOR_REVOKED' }), tEn)).toEqual({
      text: en.aiFlowsPage.trace.reasons.ACTOR_REVOKED,
      tone: 'warning',
    });
    expect(describeRunReason(run({ status: 'skipped', reasonCode: 'CONDITIONS_NOT_MET' }), tVi)?.tone).toBe('note');
    expect(describeRunReason(run({ status: 'skipped', reasonCode: 'MODULE_DISABLED' }), tVi)?.tone).toBe('warning');
    expect(describeRunReason(run(), tVi)).toBeNull();
  });

  it('shows an AI step that went on without AI as a note, not as an error', () => {
    const fallback = aiStep({ executionMode: 'ai_fallback', errorCode: 'AI_BUDGET_EXHAUSTED' });
    const html = draw([run({ steps: [fallback] })]);
    expect(html).toContain(`${trace.reasons.AI_BUDGET_EXHAUSTED} ${trace.aiOutcome.fallback}`);
    expect(html).toContain('data-tone="note"');
    expect(html).not.toContain('data-tone="error"');
    expect(html).not.toContain(trace.errorOccurred);
  });

  it('tells a skipped AI step from one that stops the run', () => {
    const skipped = aiStep({ executionMode: 'skipped', status: 'skipped', errorCode: 'AI_OFF' });
    expect(describeStepReason(skipped, run({ steps: [skipped, step({ id: STEP_2, stepIndex: 1 })] }), tVi)).toEqual({
      text: `${trace.reasons.AI_OFF} ${trace.aiOutcome.skipped}`,
      tone: 'note',
    });
    const stopped = run({ status: 'skipped', reasonCode: 'AI_OFF', steps: [skipped] });
    expect(describeRunReason(stopped, tVi)).toEqual({ text: `${trace.reasons.AI_OFF} ${trace.aiOutcome.stopped}`, tone: 'note' });
    expect(describeStepReason(skipped, stopped, tVi)).toBeNull();
  });

  it('writes the cause of a refused step once, in red, and a step skipped by its own condition as a note', () => {
    const skipped = step({ executionMode: 'skipped', status: 'skipped', errorCode: 'STEP_CONDITION_NOT_MET' });
    const refused = step({ id: STEP_2, stepIndex: 1, status: 'refused', errorCode: 'CHANNEL_ACCESS_DENIED' });
    const html = draw([run({ status: 'partial', reasonCode: 'CHANNEL_ACCESS_DENIED', steps: [skipped, refused] })]);
    expect(count(html, trace.reasons.CHANNEL_ACCESS_DENIED)).toBe(1);
    expect(count(html, 'data-tone="error"')).toBe(1);
    expect(html).toContain(trace.reasons.STEP_CONDITION_NOT_MET);
    expect(count(html, 'data-tone="note"')).toBe(1);
  });

  it('never shows a raw code: a known refusal has the app message, an unknown one a general sentence', () => {
    const known = step({ status: 'refused', errorCode: 'AD_DRAFT_REQUIRED' });
    expect(describeStepReason(known, run({ steps: [known] }), tVi)).toEqual({
      text: viMessages.kernelErrors.codes.AD_DRAFT_REQUIRED,
      tone: 'error',
    });
    const unknown = step({ status: 'refused', errorCode: 'SOMETHING_NEW' });
    expect(describeStepReason(unknown, run({ steps: [unknown] }), tVi)).toEqual({ text: trace.errorOccurred, tone: 'error' });
  });
});
