// SPDX-License-Identifier: AGPL-3.0-only
// Contract sync, payload builders, focus and stage helpers, Global wording, offline 0-RPC guard,
// 5-trigger cache purge (gcTime: 0), Ops Pulse watches (HR_OPS_PILLS unchanged), source hygiene and
// vi/en parity tests for Stage 46 S46-4, the mobile recruiting pipeline (issue #13066).

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../src/i18n.ts';
import {
  clearChildHrQueries,
  HR_RECRUITING_PIPELINE_GC_TIME_MS,
  HR_RECRUITING_PIPELINE_QUERY_PREFIX,
  hrRecruitingCandidate360QueryKey,
  hrRecruitingPipelineAiStatusQueryKey,
  hrRecruitingPipelineBoardQueryKey,
  hrRecruitingPipelineScopeKey,
  purgeRecruitingPipelineQueriesForTrigger,
  RECRUITING_PIPELINE_CACHE_PURGE_TRIGGERS,
} from '../src/screens/hr/hr-query-cache.ts';
import { HR_OPS_PULSE_MESSAGES } from '../src/screens/hr/i18n-ops-pulse.ts';
import { HR_RECRUITING_MESSAGES } from '../src/screens/hr/i18n-recruiting.ts';
import { loadHrTodayRecruitingWatches } from '../src/screens/hr/ops-pulse-actions.ts';
import {
  actionFeedItemTitleKey,
  HR_OPS_PILLS,
  HR_RECRUITING_PIPELINE_WATCH_IDS,
  projectRecruitingPipelineTodayWatches,
  resolveActionFeedNavigation,
} from '../src/screens/hr/ops-pulse-model.ts';
import {
  loadRecruitingCandidate360,
  loadRecruitingPipelineAiStatus,
  loadRecruitingPipelineBoard,
  requestRecruitingPipelineBrief,
} from '../src/screens/hr/recruiting-actions.ts';
import {
  buildPipelineAiStatusInput,
  buildPipelineBoardInput,
  buildPipelineBriefDisplayModel,
  buildPipelineBriefInput,
  buildPreboardingReadiness,
  countPipelineCards,
  getOneTapNextStage,
  HR_RECRUITING_PIPELINE_CHECK_CODES,
  HR_RECRUITING_PIPELINE_FOCUS_FILTERS,
  humanDecisionBannerMessageKey,
  offerStatusMessageKey,
  pipelineAiModeMessageKey,
  pipelineCheckMessageKey,
  pipelineCheckSeverityMessageKey,
  pipelineCheckSeverityTone,
  pipelineFocusCount,
  pipelineFocusMessageKey,
  preboardingStatusMessageKey,
  resolveDisplayOffer,
  resolveOnboardingRecord,
  resolveWatchFocus,
  selectPipelineCards,
  showsStageDwell,
  visiblePipelineFocusFilters,
  type HrRecruitingOffer,
  type HrRecruitingOfferStatus,
  type HrRecruitingPipelineAiMode,
  type HrRecruitingPipelineBoard,
  type HrRecruitingPipelineBriefResult,
  type HrRecruitingPreboarding,
} from '../src/screens/hr/recruiting-model.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');
const SERVER = 'https://ludy.example';

const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';

const tVi = createTranslator('vi');
const tEn = createTranslator('en');

function readSource(rel: string): string {
  return readFileSync(join(MOBILE_ROOT, rel), 'utf8');
}

const summary: HrRecruitingPipelineBoard['summary'] = {
  totalCandidates: 9,
  activeCandidates: 6,
  hiredCount: 2,
  rejectedCount: 1,
  bottleneckCount: 3,
  offerReadyCount: 2,
  missingOnboardingCount: 0,
  scorecardOverdueCount: 1,
  offerExpiringSoonCount: 1,
  openOpeningsCount: 2,
  truncated: false,
};

const board = {
  columns: [
    { stage: 'applied', count: 1, slaBreachedCount: 0, cards: [{ candidateId: UUID_A }] },
    { stage: 'offer', count: 1, slaBreachedCount: 1, cards: [{ candidateId: UUID_B }] },
  ],
} as unknown as Pick<HrRecruitingPipelineBoard, 'columns'>;

function makePreboarding(overrides: Partial<HrRecruitingPreboarding> = {}): HrRecruitingPreboarding {
  return {
    inviteId: UUID_A,
    inviteKind: 'candidate',
    status: 'pending',
    linkedEmployeeId: null,
    expectedStartDate: null,
    expiresAt: '2026-07-01T00:00:00.000Z',
    submittedAt: null,
    reviewedAt: null,
    pdplConsented: true,
    bankCode: null,
    hasNationalId: true,
    hasTaxCode: false,
    hasBankAccount: true,
    hasInsuranceNumber: false,
    dependentsCount: 0,
    ...overrides,
  };
}

type Schema = { safeParse: (value: unknown) => { success: boolean } };

describe('Stage 46 S46-4: contract sync and payload builders', () => {
  it('matches the kernel-contract focus modes, check codes and input schemas', async () => {
    const url = pathToFileURL(join(REPO_ROOT, 'packages/kernel-contract/src/hr-stage46.ts')).href;
    const contract = (await import(url)) as {
      RECRUITING_PIPELINE_FOCUS_MODES: readonly string[];
      HR_RECRUITING_PIPELINE_CHECK_CODES: readonly string[];
      HR_RECRUITING_PIPELINE_AI_MODES: readonly string[];
      zHrRecruitingPipelineBoardInput: Schema;
      zHrRecruitingPipelineAiStatusInput: Schema;
      zHrRecruitingPipelineBriefInput: Schema;
    };
    expect([...HR_RECRUITING_PIPELINE_FOCUS_FILTERS]).toEqual([
      ...contract.RECRUITING_PIPELINE_FOCUS_MODES,
    ]);
    expect([...HR_RECRUITING_PIPELINE_CHECK_CODES]).toEqual([
      ...contract.HR_RECRUITING_PIPELINE_CHECK_CODES,
    ]);
    for (const openingId of [null, UUID_A]) {
      for (const focus of HR_RECRUITING_PIPELINE_FOCUS_FILTERS) {
        const input = buildPipelineBoardInput({ focus, openingId });
        expect(contract.zHrRecruitingPipelineBoardInput.safeParse(input).success).toBe(true);
      }
      expect(
        contract.zHrRecruitingPipelineAiStatusInput.safeParse(
          buildPipelineAiStatusInput({ openingId }),
        ).success,
      ).toBe(true);
      expect(
        contract.zHrRecruitingPipelineBriefInput.safeParse(
          buildPipelineBriefInput({ openingId, lang: 'en' }),
        ).success,
      ).toBe(true);
    }
    const modeKeys = contract.HR_RECRUITING_PIPELINE_AI_MODES.map((mode) =>
      pipelineAiModeMessageKey(mode as HrRecruitingPipelineAiMode),
    );
    expect(new Set(modeKeys).size).toBe(contract.HR_RECRUITING_PIPELINE_AI_MODES.length);
    for (const key of modeKeys) expect(tVi(key)).not.toBe('');
  });

  it('defaults the focus and leaves out a malformed opening id', () => {
    expect(buildPipelineBoardInput()).toEqual({ focus: 'all' });
    expect(buildPipelineBoardInput({ focus: 'offer_ready', openingId: 'not-a-uuid' })).toEqual({
      focus: 'offer_ready',
    });
    expect(buildPipelineBoardInput({ focus: 'bottleneck', openingId: UUID_A })).toEqual({
      focus: 'bottleneck',
      openingId: UUID_A,
    });
    expect(buildPipelineAiStatusInput({ openingId: 'bad' })).toEqual({});
    expect(buildPipelineBriefInput({ lang: 'vi' })).toEqual({
      lang: 'vi',
      checksOnly: false,
      withAi: true,
    });
  });
});

describe('Stage 46 S46-4: board, stage and candidate detail helpers', () => {
  it('selects and counts cards by stage', () => {
    expect(selectPipelineCards(null, 'all')).toEqual([]);
    expect(selectPipelineCards(board, 'all').map((c) => c.candidateId)).toEqual([UUID_A, UUID_B]);
    expect(selectPipelineCards(board, 'offer').map((c) => c.candidateId)).toEqual([UUID_B]);
    expect(selectPipelineCards(board, 'interview')).toEqual([]);
    expect(countPipelineCards(board)).toBe(2);
    expect(countPipelineCards(undefined)).toBe(0);
  });

  it('shows the missing onboarding filter only when it is useful', () => {
    const base = ['all', 'bottleneck', 'offer_ready'];
    expect(visiblePipelineFocusFilters(summary, 'all')).toEqual(base);
    expect(visiblePipelineFocusFilters(null, 'all')).toEqual(base);
    expect(visiblePipelineFocusFilters({ missingOnboardingCount: 1 }, 'all')).toEqual([
      ...base,
      'missing_onboarding',
    ]);
    expect(visiblePipelineFocusFilters(summary, 'missing_onboarding')).toContain(
      'missing_onboarding',
    );
    expect(HR_RECRUITING_PIPELINE_FOCUS_FILTERS.map((f) => pipelineFocusCount(summary, f))).toEqual([
      9, 3, 2, 0,
    ]);
    expect(pipelineFocusCount(null, 'all')).toBe(0);
    expect(tEn(pipelineFocusMessageKey('bottleneck'), { count: '3' })).toBe('Bottleneck (3)');
  });

  it('offers one tap only for screening and interview, never offer, hire or rejection', () => {
    expect(getOneTapNextStage({ stage: 'applied', erasedAt: null })).toBe('screening');
    expect(getOneTapNextStage({ stage: 'screening', erasedAt: null })).toBe('interview');
    for (const stage of ['interview', 'offer', 'hired', 'rejected'] as const) {
      expect(getOneTapNextStage({ stage, erasedAt: null }), stage).toBeNull();
    }
    expect(
      getOneTapNextStage({ stage: 'applied', erasedAt: '2026-06-01T00:00:00.000Z' }),
    ).toBeNull();
    expect(showsStageDwell('offer')).toBe(true);
    expect(showsStageDwell('hired')).toBe(false);
    expect(showsStageDwell('rejected')).toBe(false);
  });

  it('names every offer status, check and severity', () => {
    const statuses: HrRecruitingOfferStatus[] = [
      'draft',
      'approved',
      'sent',
      'accepted',
      'declined',
      'voided',
    ];
    expect(new Set(statuses.map((s) => tVi(offerStatusMessageKey(s)))).size).toBe(statuses.length);
    expect(
      new Set(HR_RECRUITING_PIPELINE_CHECK_CODES.map((c) => tVi(pipelineCheckMessageKey(c)))).size,
    ).toBe(4);
    expect((['info', 'warn', 'block'] as const).map((s) => pipelineCheckSeverityTone(s))).toEqual([
      'success',
      'warn',
      'danger',
    ]);
    expect(tEn(pipelineCheckSeverityMessageKey('block'))).toBe('Act now');
  });

  it('shows a draft or declined offer when the server has no active one', () => {
    const offer = (status: HrRecruitingOfferStatus, createdAt: string) =>
      ({ status, createdAt }) as HrRecruitingOffer;
    const sent = offer('sent', '2026-06-01T00:00:00.000Z');
    const older = offer('declined', '2026-06-02T00:00:00.000Z');
    const newer = offer('declined', '2026-06-03T00:00:00.000Z');
    const draft = offer('draft', '2026-05-01T00:00:00.000Z');
    expect(resolveDisplayOffer({ activeOffer: null, offers: [] })).toBeNull();
    expect(resolveDisplayOffer({ activeOffer: sent, offers: [draft, sent] })).toBe(sent);
    expect(resolveDisplayOffer({ activeOffer: null, offers: [older, newer] })).toBe(newer);
    expect(resolveDisplayOffer({ activeOffer: null, offers: [newer, draft] })).toBe(draft);
  });

  it('opens the missing onboarding filter when that is all the offer watch counted', () => {
    const counts = (offerReadyCount: number, missingOnboardingCount: number) => ({
      offerReadyCount,
      missingOnboardingCount,
    });
    expect(resolveWatchFocus('offer_ready', counts(0, 2))).toBe('missing_onboarding');
    expect(resolveWatchFocus('offer_ready', counts(1, 2))).toBe('offer_ready');
    expect(resolveWatchFocus('offer_ready', counts(0, 0))).toBe('offer_ready');
    expect(resolveWatchFocus('bottleneck', counts(0, 2))).toBe('bottleneck');
  });

  it('picks the most advanced onboarding record and marks an expired link', () => {
    const pending = makePreboarding();
    const expiry = Date.parse(pending.expiresAt);
    const submitted = makePreboarding({ inviteId: UUID_B, status: 'submitted' });
    const pick = (
      preboarding: HrRecruitingPreboarding | null,
      selfOnboardingInvite: HrRecruitingPreboarding | null,
    ) =>
      resolveOnboardingRecord({ preboarding, selfOnboardingInvite }, expiry - 1);
    expect(pick(null, null)).toBeNull();
    expect(pick(pending, submitted)).toBe(submitted);
    expect(pick(makePreboarding({ status: 'revoked' }), pending)).toBe(pending);
    const expired = makePreboarding({ expiresAt: '2026-01-01T00:00:00.000Z' });
    expect(pick(expired, pending)).toBe(pending);
    expect(pick(expired, null)).toBe(expired);

    expect(preboardingStatusMessageKey(pending, expiry - 1)).toBe(
      'hr.recruiting.preboarding.status.pending',
    );
    expect(preboardingStatusMessageKey(pending, expiry)).toBe(
      'hr.recruiting.preboarding.status.expired',
    );
  });

  it('leaves Vietnam social insurance and law wording out for Global orgs', () => {
    const vn = buildPreboardingReadiness(makePreboarding(), false);
    const global = buildPreboardingReadiness(makePreboarding(), true);
    expect(vn.map((i) => i.ready)).toEqual([true, false, true, false]);
    expect(global).toEqual(vn.slice(0, 3));
    for (const t of [tVi, tEn]) {
      const text = [...global.map((i) => t(i.labelKey)), t(humanDecisionBannerMessageKey(true))];
      expect(text.join(' ')).not.toMatch(/BHXH|social insurance|134\/2025|Art\. 25|Điều 25/i);
    }
    expect(tVi(humanDecisionBannerMessageKey(false))).toContain('134/2025');
  });

  it('shows the deterministic narrative whenever AI was not used', () => {
    const result = {
      narrative: 'AI text',
      deterministicNarrative: 'Checked text',
      priorities: ['p'],
      highlights: [],
      nextActions: ['n'],
      aiUsed: false,
      aiMode: 'off',
    } as unknown as HrRecruitingPipelineBriefResult;
    expect(buildPipelineBriefDisplayModel(result)).toMatchObject({
      summary: 'Checked text',
      aiUsed: false,
      humanApprovalRequired: true,
    });
    expect(buildPipelineBriefDisplayModel({ ...result, aiUsed: true }).summary).toBe('AI text');
    expect(buildPipelineBriefDisplayModel(result).nextActions).toEqual(['n']);
    expect(buildPipelineBriefDisplayModel({ ...result, nextActions: ['p'] }).nextActions).toEqual(
      [],
    );
    expect(
      buildPipelineBriefDisplayModel({ ...result, aiUsed: true, narrative: '  ' }).summary,
    ).toBe('Checked text');
  });
});

describe('Stage 46 S46-4: offline 0-RPC guard and online wiring', () => {
  it('calls nothing offline and the exact procedures online', async () => {
    const rpc = {
      board: vi.fn(async () => ({})),
      aiStatus: vi.fn(async () => ({})),
      brief: vi.fn(async () => ({})),
      detail360: vi.fn(async () => ({})),
      today: vi.fn(async () => ({ items: [] })),
    };
    const client = {
      hr: {
        recruiting: {
          pipeline: { board: rpc.board, aiStatus: rpc.aiStatus, brief: rpc.brief },
          candidates: { detail360: rpc.detail360 },
        },
      },
      today: { list: rpc.today },
    } as unknown as LudyClient;

    const runAll = (isOffline: boolean) => {
      const deps = { client, isOffline };
      return Promise.all([
        loadRecruitingPipelineBoard(deps, { focus: 'bottleneck', openingId: UUID_B }),
        loadRecruitingPipelineAiStatus(deps),
        requestRecruitingPipelineBrief(deps, { lang: 'vi' }),
        loadRecruitingCandidate360(deps, UUID_A),
        loadHrTodayRecruitingWatches(deps),
      ]);
    };

    for (const outcome of await runAll(true)) {
      expect(outcome).toEqual({ ok: false, reason: 'offline' });
    }
    for (const fn of Object.values(rpc)) expect(fn).not.toHaveBeenCalled();

    for (const outcome of await runAll(false)) expect(outcome.ok).toBe(true);
    expect(rpc.board).toHaveBeenCalledExactlyOnceWith({ focus: 'bottleneck', openingId: UUID_B });
    expect(rpc.aiStatus).toHaveBeenCalledExactlyOnceWith({});
    expect(rpc.brief).toHaveBeenCalledExactlyOnceWith({
      lang: 'vi',
      checksOnly: false,
      withAi: true,
    });
    expect(rpc.detail360).toHaveBeenCalledExactlyOnceWith({ candidateId: UUID_A });
    expect(rpc.today).toHaveBeenCalledOnce();

    const bad = await loadRecruitingCandidate360({ client, isOffline: false }, 'not-a-uuid');
    expect(bad.ok).toBe(false);
    expect(rpc.detail360).toHaveBeenCalledOnce();
  });
});

describe('Stage 46 S46-4: 5-trigger purge of HR_RECRUITING_PIPELINE_QUERY_PREFIX', () => {
  const keys = [
    hrRecruitingPipelineBoardQueryKey(SERVER, 'acme', 'u1', 'all'),
    hrRecruitingCandidate360QueryKey(SERVER, 'acme', 'u1', UUID_A),
    hrRecruitingPipelineAiStatusQueryKey(SERVER, 'acme', 'u1'),
  ];

  it('drops every board, detail and check entry on each trigger and nothing else', () => {
    expect(HR_RECRUITING_PIPELINE_QUERY_PREFIX).toEqual(['hr', 'recruiting-pipeline']);
    expect(HR_RECRUITING_PIPELINE_GC_TIME_MS).toBe(0);
    expect(RECRUITING_PIPELINE_CACHE_PURGE_TRIGGERS).toEqual([
      'lock',
      'tab-leave',
      'app-background',
      'org-switch',
      'session-inactive',
    ]);
    const unrelated = ['hr', 'holidays', SERVER, 'acme'];
    for (const trigger of RECRUITING_PIPELINE_CACHE_PURGE_TRIGGERS) {
      for (const purge of [
        (qc: QueryClient) => void purgeRecruitingPipelineQueriesForTrigger(qc, trigger),
        (qc: QueryClient) => clearChildHrQueries(qc, SERVER, 'acme', trigger),
      ]) {
        const qc = new QueryClient();
        for (const key of keys) qc.setQueryData(key, { value: 1 });
        qc.setQueryData(['unrelated'], 1);
        purge(qc);
        for (const key of keys) expect(qc.getQueryData(key), trigger).toBeUndefined();
        expect(qc.getQueryData(['unrelated'])).toBe(1);
      }
      const qc = new QueryClient();
      qc.setQueryData(unrelated, 1);
      purgeRecruitingPipelineQueriesForTrigger(qc, trigger);
      expect(qc.getQueryData(unrelated)).toBe(1);
    }
  });

  it('puts every key under the org scope key and separates its filters', () => {
    const scope = hrRecruitingPipelineScopeKey(SERVER, 'acme');
    for (const key of keys) expect(key.slice(0, scope.length)).toEqual([...scope]);
    expect(hrRecruitingPipelineBoardQueryKey(SERVER, 'acme', 'u1', 'bottleneck')).not.toEqual(
      keys[0],
    );
    expect(hrRecruitingPipelineBoardQueryKey(SERVER, 'acme', 'u2', 'all')).not.toEqual(keys[0]);
  });

  it('wires the purge into the section, the ops view and the workspace', () => {
    const section = readSource('src/screens/hr/HrRecruitingSection.tsx');
    const workspace = readSource('src/screens/hr/HrWorkspaceScreen.tsx');
    for (const trigger of RECRUITING_PIPELINE_CACHE_PURGE_TRIGGERS) {
      expect(section, trigger).toContain(`purgePipelineForTrigger('${trigger}')`);
      expect(workspace, trigger).toContain(
        `purgeRecruitingPipelineQueriesForTrigger(qc, '${trigger}')`,
      );
    }
    expect(section).toContain("AppState.addEventListener('change'");
    expect(section.match(/gcTime: HR_RECRUITING_PIPELINE_GC_TIME_MS/g)).toHaveLength(3);
    expect(readSource('src/screens/hr/HrOpsCommandView.tsx')).toContain(
      "purgeRecruitingPipelineQueriesForTrigger(qc, 'tab-leave')",
    );
  });
});

describe('Stage 46 S46-4: Ops Pulse watches', () => {
  it('keeps HR_OPS_PILLS unchanged and routes both watches to the recruiting pill', () => {
    expect(HR_OPS_PILLS).toEqual(['pulse', 'payroll-close', 'recruiting']);
    expect(HR_RECRUITING_PIPELINE_WATCH_IDS).toEqual([
      'hr-recruiting-sla-bottleneck',
      'hr-recruiting-offer-ready-to-hire',
    ]);
    const source = [
      { id: 'hr-recruiting-sla-bottleneck', count: 3, severity: 'warn' },
      { id: 'hr-recruiting-offer-ready-to-hire', count: 1, severity: 'block' },
      { id: 'hr-something-else', count: 5, severity: 'warn' },
    ] as unknown as Parameters<typeof projectRecruitingPipelineTodayWatches>[0];
    const items = projectRecruitingPipelineTodayWatches(source);
    expect(items.map((i) => [i.id, i.bucket, i.severity, i.count])).toEqual([
      ['hr-recruiting-sla-bottleneck', 'attention', 'warn', 3],
      ['hr-recruiting-offer-ready-to-hire', 'overdue', 'critical', 1],
    ]);
    expect(items.map((i) => resolveActionFeedNavigation(i, { canOpenTeam: true }))).toMatchObject([
      { kind: 'in-app-section', section: 'recruiting', recruitingFocus: 'bottleneck' },
      { kind: 'in-app-section', section: 'recruiting', recruitingFocus: 'offer_ready' },
    ]);
    for (const item of items) {
      expect(tVi(actionFeedItemTitleKey(item.id), { count: '1' })).not.toBe('');
    }
  });

  it('ignores empty and missing watch data', () => {
    expect(projectRecruitingPipelineTodayWatches(null)).toEqual([]);
    expect(
      projectRecruitingPipelineTodayWatches([
        { id: 'hr-recruiting-sla-bottleneck', count: 0, severity: 'warn' },
      ] as unknown as Parameters<typeof projectRecruitingPipelineTodayWatches>[0]),
    ).toEqual([]);
  });
});

describe('Stage 46 S46-4: source hygiene and vi/en parity', () => {
  it('keeps workspace imports, wording and web-only actions within the rules', () => {
    for (const rel of [
      'src/screens/hr/HrRecruitingSection.tsx',
      'src/screens/hr/recruiting-model.ts',
      'src/screens/hr/recruiting-actions.ts',
      'src/screens/hr/i18n-recruiting.ts',
      'src/screens/hr/hr-query-cache.ts',
      'src/screens/hr/ops-pulse-model.ts',
      'src/screens/hr/ops-pulse-actions.ts',
      'src/screens/hr/i18n-ops-pulse.ts',
      'src/screens/hr/HrOpsPulseSection.tsx',
      'src/screens/hr/HrOpsCommandView.tsx',
      'src/screens/hr/HrWorkspaceScreen.tsx',
    ]) {
      const src = readSource(rel);
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), rel).toBe(true);
      expect(src, rel).not.toMatch(/@ludy\/(?!client\b)/);
      expect(src, rel).not.toMatch(/[\u2014\u2013]/);
      // Line comments may name the banned words to explain the rule.
      const code = src.replace(/^\s*\/\/.*$/gm, '');
      expect(code, rel).not.toMatch(/Hỏi Ly|Ask Ly|trợ lý Ly|Ly assistant|chatbot/i);
    }
    const section = readSource('src/screens/hr/HrRecruitingSection.tsx');
    // Every raw Pressable in the section sets the 48 px touch target itself.
    const pressables = section.split('<Pressable').slice(1);
    expect(pressables.length).toBeGreaterThan(0);
    for (const block of pressables) expect(block.slice(0, 900)).toContain('minHeight: 48');
    // The metered brief runs from its button only.
    expect(section.match(/handleRunPipelineBrief\(\)/g)).toHaveLength(2);
    expect(section).toContain('onPress={() => void handleRunPipelineBrief()}');
  });

  it('has the same keys and placeholders in vi and en', () => {
    for (const dict of [HR_RECRUITING_MESSAGES, HR_OPS_PULSE_MESSAGES]) {
      const viDict: Record<string, string> = dict.vi;
      const enDict: Record<string, string> = dict.en;
      expect(Object.keys(enDict).sort()).toEqual(Object.keys(viDict).sort());
      for (const [key, viText] of Object.entries(viDict)) {
        const enText = enDict[key] ?? '';
        expect(viText.trim(), key).not.toBe('');
        expect(enText.trim(), key).not.toBe('');
        expect(enText.match(/\{\w+\}/g)?.sort() ?? [], key).toEqual(
          viText.match(/\{\w+\}/g)?.sort() ?? [],
        );
      }
    }
  });
});
