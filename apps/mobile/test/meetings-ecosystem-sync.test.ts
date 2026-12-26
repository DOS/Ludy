// SPDX-License-Identifier: AGPL-3.0-only
// Unit, oRPC contract-sync, and static invariant tests for post-meeting mobile ecosystem sync (issue #12117).

import type { LudyClient } from '@ludy/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import {
  attachMeetingTaskToProject,
  confirmMeetingDealUpdate,
  createMeetingCrmActivity,
  loadMeetingDealUpdateStatus,
  proposeMeetingDealUpdate,
} from '../src/screens/meetings/actions.ts';
import {
  applyDealStepEdit,
  buildContractTemplatesWebUrl,
  buildCrmCareActivityPrefill,
  buildCrmCareActivityPayload,
  buildDealQuoteWebUrl,
  buildDealUpdateConfirmPayload,
  buildProjectTaskAddPayload,
  CRM_ACTIVITY_CHANNELS,
  CRM_ACTIVITY_DURATION_MAX,
  CRM_ACTIVITY_NEXT_STEP_MAX,
  CRM_ACTIVITY_OUTCOMES,
  CRM_ACTIVITY_PREFILL_SUMMARY_MAX,
  CRM_ACTIVITY_SUMMARY_MAX,
  CRM_ACTIVITY_TITLE_MAX,
  DEAL_UPDATE_AI_STATES,
  DEAL_UPDATE_DUE_ITEM_TITLE_MAX,
  DEAL_UPDATE_NOTE_MAX,
  DEAL_UPDATE_STATUS_REASONS,
  DEAL_UPDATE_STEP_MAX,
  detectMeetingCommercialSignals,
  evaluateDealUpdateDraft,
  isAudienceUnconfirmedCode,
  isMeetingOrgVisible,
  isStaleDealUpdateCode,
  isValidCalendarDay,
  sanitizeCrmActivityCreated,
  sanitizeDealUpdateAnswer,
  sanitizeDealUpdateConfirmed,
  sanitizeDealUpdateStatus,
  sanitizeProjectTaskAdded,
  selectSyncableProjectActionItems,
  type MeetingDealUpdateStatus,
} from '../src/screens/meetings/ecosystem-sync-model.ts';
import type { MeetingActionItem } from '../src/screens/meetings/model.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const REPO_ROOT = join(MOBILE_ROOT, '..', '..');

const UUID_MEETING = '11111111-1111-4111-8111-111111111111';
const UUID_DEAL = '22222222-2222-4222-8222-222222222222';
const UUID_PARTY = '33333333-3333-4333-8333-333333333333';
const UUID_PROJECT = '44444444-4444-4444-8444-444444444444';
const UUID_TASK_1 = '55555555-5555-4555-8555-555555555555';
const UUID_TASK_2 = '66666666-6666-4666-8666-666666666666';
const UUID_IDEMPOTENCY = '77777777-7777-4777-8777-777777777777';
const UUID_ACTIVITY = '88888888-8888-4888-8888-888888888888';

type PackageManifest = {
  main?: string;
  exports?: Record<string, string | { import?: string; default?: string }>;
};

function resolvePackageEntry(packageRelDir: string): string {
  const packageDir = join(REPO_ROOT, packageRelDir);
  const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as PackageManifest;
  const rootExport = pkg.exports?.['.'];
  const entry =
    typeof rootExport === 'string'
      ? rootExport
      : typeof rootExport === 'object' && rootExport !== null
        ? (rootExport.import ?? rootExport.default)
        : pkg.main;
  if (typeof entry !== 'string' || entry.length === 0) {
    throw new Error(`Missing package root entry in ${packageRelDir}/package.json`);
  }
  return pathToFileURL(join(packageDir, entry)).href;
}

type ContractModule = {
  DEAL_UPDATE_STEP_MAX: number;
  DEAL_UPDATE_NOTE_MAX: number;
  DEAL_UPDATE_STATUS_REASONS: readonly string[];
  ITEM_TITLE_MAX: number;
  CRM_ACTIVITY_CHANNELS: readonly string[];
  CRM_ACTIVITY_OUTCOMES: readonly string[];
  CRM_ACTIVITY_TITLE_MAX: number;
  CRM_ACTIVITY_SUMMARY_MAX: number;
  CRM_ACTIVITY_NEXT_STEP_MAX: number;
  CRM_ACTIVITY_DURATION_MAX: number;
  zId: { parse: (v: unknown) => unknown };
  zDealUpdateConfirmCall: { safeParse: (v: unknown) => { success: boolean } };
  zDealUpdateStatus: { safeParse: (v: unknown) => { success: boolean } };
  zDealUpdateAnswer: { safeParse: (v: unknown) => { success: boolean } };
  zDealUpdateConfirmed: { safeParse: (v: unknown) => { success: boolean } };
  zCrmActivityCreate: { safeParse: (v: unknown) => { success: boolean } };
  zProjectTaskMutate: {
    extend: (shape: Record<string, unknown>) => {
      safeParse: (v: unknown) => { success: boolean };
    };
  };
};

let contractPromise: Promise<ContractModule> | null = null;
function loadKernelContract(): Promise<ContractModule> {
  if (!contractPromise) {
    contractPromise = import(resolvePackageEntry('packages/kernel-contract')) as Promise<ContractModule>;
  }
  return contractPromise;
}

function makeActionItem(overrides: Partial<MeetingActionItem> = {}): MeetingActionItem {
  return {
    id: UUID_TASK_1,
    updatedAt: '2026-12-23T09:00:00Z',
    stage: 'published',
    status: 'accepted',
    title: 'Send finalized scope',
    who: 'An',
    whoUserId: null,
    when: '2026-12-30',
    whenDate: '2026-12-30',
    transcriptSeconds: null,
    flags: [],
    tainted: false,
    taskId: UUID_TASK_1,
    positions: [],
    clean: true,
    suggestion: null,
    ...overrides,
  };
}

function makeAvailableDealStatus(
  overrides: Partial<MeetingDealUpdateStatus> = {},
): MeetingDealUpdateStatus {
  return {
    meetingId: UUID_MEETING,
    available: true,
    enabled: true,
    reason: null,
    deal: { id: UUID_DEAL, title: 'ERP Rollout Q1', stage: 'proposal' },
    minutesKey: 'pub:v1:2026-12-23T09:00:00Z',
    orgVisible: true,
    ...overrides,
  };
}

describe('detectMeetingCommercialSignals (deterministic AI-off)', () => {
  it('detects Vietnamese diacritic quote and contract keywords', () => {
    const signals = detectMeetingCommercialSignals({
      title: 'Họp chốt báo giá và phụ lục hợp đồng',
      summary: 'Khách đồng ý gửi bảng giá trước thứ Sáu rồi ký số.',
    });
    expect(signals.quote).toBe(true);
    expect(signals.contract).toBe(true);
    expect(signals.matchedQuoteKeywords).toContain('bao gia');
    expect(signals.matchedContractKeywords).toContain('hop dong');
  });

  it('detects English quote and contract keywords across action items', () => {
    const signals = detectMeetingCommercialSignals({
      title: 'Discovery call',
      actionItems: [
        makeActionItem({ title: 'Prepare pricing estimate for client', status: 'suggested' }),
        makeActionItem({ title: 'Share NDA template for e-sign', status: 'accepted' }),
      ],
    });
    expect(signals.quote).toBe(true);
    expect(signals.contract).toBe(true);
  });

  it('ignores dismissed and draft action items and avoids substring false positives', () => {
    const signals = detectMeetingCommercialSignals({
      title: 'Standard weekly sync and show notes',
      summary: 'No commercial items discussed, just standard standup.',
      actionItems: [
        makeActionItem({ title: 'Gửi báo giá và hợp đồng', status: 'dismissed' }),
        makeActionItem({ title: 'Draft quote and contract', stage: 'draft', status: 'suggested' }),
      ],
    });
    expect(signals.quote).toBe(false);
    expect(signals.contract).toBe(false);
  });
});

describe('CRM Deal Update validation and payload rules', () => {
  it('works 100% manually when AI is off and orgVisible is true', () => {
    const status = makeAvailableDealStatus({ enabled: false, reason: 'off', orgVisible: true });
    const evalRes = evaluateDealUpdateDraft({
      status,
      step: 'Send updated quote',
      note: 'Client confirmed Q1 rollout budget.',
      dueOn: '2026-12-30',
      proposalKey: null,
      fromVy: false,
      reviewed: false,
      orgVisibleAck: false,
      isReadOnly: false,
      busy: false,
    });
    expect(evalRes.canConfirm).toBe(true);
    expect(evalRes.blockReason).toBeNull();

    const built = buildDealUpdateConfirmPayload({
      meetingId: UUID_MEETING,
      dealId: UUID_DEAL,
      minutesKey: status.minutesKey as string,
      step: 'Send updated quote',
      note: 'Client confirmed Q1 rollout budget.',
      dueOn: '2026-12-30',
      orgVisible: true,
      orgVisibleAck: false,
      fromVy: false,
      reviewed: false,
      idempotencyKey: UUID_IDEMPOTENCY,
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.payload).toEqual({
        meetingId: UUID_MEETING,
        dealId: UUID_DEAL,
        minutesKey: status.minutesKey,
        nextStep: { text: 'Send updated quote', dueOn: '2026-12-30' },
        note: 'Client confirmed Q1 rollout budget.',
        idempotencyKey: UUID_IDEMPOTENCY,
      });
      expect('orgVisibleAck' in built.payload).toBe(false);
    }
  });

  it('blocks Vy proposal until reviewed checkbox is explicitly ticked', () => {
    const status = makeAvailableDealStatus({ orgVisible: true });
    const blockedEval = evaluateDealUpdateDraft({
      status,
      step: 'Follow up pricing',
      note: '',
      dueOn: null,
      proposalKey: status.minutesKey,
      fromVy: true,
      reviewed: false,
      orgVisibleAck: false,
      isReadOnly: false,
      busy: false,
    });
    expect(blockedEval.canConfirm).toBe(false);
    expect(blockedEval.blockReason).toBe('need-review');

    const blockedPayload = buildDealUpdateConfirmPayload({
      meetingId: UUID_MEETING,
      dealId: UUID_DEAL,
      minutesKey: status.minutesKey as string,
      step: 'Follow up pricing',
      note: '',
      dueOn: null,
      orgVisible: true,
      orgVisibleAck: false,
      fromVy: true,
      reviewed: false,
      idempotencyKey: UUID_IDEMPOTENCY,
    });
    expect(blockedPayload).toEqual({ ok: false, reason: 'need-review' });

    const allowedPayload = buildDealUpdateConfirmPayload({
      meetingId: UUID_MEETING,
      dealId: UUID_DEAL,
      minutesKey: status.minutesKey as string,
      step: 'Follow up pricing',
      note: '',
      dueOn: null,
      orgVisible: true,
      orgVisibleAck: false,
      fromVy: true,
      reviewed: true,
      idempotencyKey: UUID_IDEMPOTENCY,
    });
    expect(allowedPayload.ok).toBe(true);
  });

  it('enforces orgVisibleAck tick on attendees-only meetings', () => {
    const status = makeAvailableDealStatus({ orgVisible: false });
    const blockedEval = evaluateDealUpdateDraft({
      status,
      step: 'Call CFO',
      note: '',
      dueOn: null,
      proposalKey: null,
      fromVy: false,
      reviewed: false,
      orgVisibleAck: false,
      isReadOnly: false,
      busy: false,
    });
    expect(blockedEval.canConfirm).toBe(false);
    expect(blockedEval.blockReason).toBe('need-audience');

    const blockedPayload = buildDealUpdateConfirmPayload({
      meetingId: UUID_MEETING,
      dealId: UUID_DEAL,
      minutesKey: status.minutesKey as string,
      step: 'Call CFO',
      note: '',
      dueOn: null,
      orgVisible: false,
      orgVisibleAck: false,
      fromVy: false,
      reviewed: false,
      idempotencyKey: UUID_IDEMPOTENCY,
    });
    expect(blockedPayload).toEqual({ ok: false, reason: 'need-audience' });

    const allowedPayload = buildDealUpdateConfirmPayload({
      meetingId: UUID_MEETING,
      dealId: UUID_DEAL,
      minutesKey: status.minutesKey as string,
      step: 'Call CFO',
      note: '',
      dueOn: null,
      orgVisible: false,
      orgVisibleAck: true,
      fromVy: false,
      reviewed: false,
      idempotencyKey: UUID_IDEMPOTENCY,
    });
    expect(allowedPayload.ok).toBe(true);
    if (allowedPayload.ok) {
      expect(allowedPayload.payload.orgVisibleAck).toBe(true);
    }
  });

  it('recognizes STALE_DEAL_UPDATE and DEAL_UPDATE_AUDIENCE_UNCONFIRMED codes and validates dates', () => {
    expect(isStaleDealUpdateCode('STALE_DEAL_UPDATE')).toBe(true);
    expect(isStaleDealUpdateCode('OTHER')).toBe(false);
    expect(isAudienceUnconfirmedCode('DEAL_UPDATE_AUDIENCE_UNCONFIRMED')).toBe(true);
    expect(isValidCalendarDay('2028-02-29')).toBe(true);
    expect(isValidCalendarDay('2026-02-29')).toBe(false);
    expect(isValidCalendarDay('2026-13-01')).toBe(false);
  });

  it('clears Vy due date and source item title unconditionally on any deal step edit', () => {
    expect(applyDealStepEdit('Call CFO instead')).toEqual({
      step: 'Call CFO instead',
      dueOn: null,
      dueItemTitle: null,
    });
    expect(applyDealStepEdit('')).toEqual({
      step: '',
      dueOn: null,
      dueItemTitle: null,
    });
  });

  it('blocks writes in offline read-only mode', () => {
    const status = makeAvailableDealStatus();
    const res = evaluateDealUpdateDraft({
      status,
      step: 'Follow up',
      note: '',
      dueOn: null,
      proposalKey: null,
      fromVy: false,
      reviewed: false,
      orgVisibleAck: false,
      isReadOnly: true,
      busy: false,
    });
    expect(res.canConfirm).toBe(false);
    expect(res.blockReason).toBe('offline');
  });
});

describe('CRM Care Activity prefill and Project Task sync helpers', () => {
  it('builds sanitized prefill and strict payload with zero extra keys', () => {
    const prefill = buildCrmCareActivityPrefill({
      meetingTitle: 'Kickoff \u200B call',
      summary: 'Discussed phase 1 scope.\n\n\nConfirmed timeline.',
      decisions: ['Proceed with Phase 1', 'Target January launch'],
      actionItems: [
        makeActionItem({ title: 'Draft unpublished item', stage: 'draft', status: 'suggested' }),
        makeActionItem({ title: 'Dismissed item', status: 'dismissed' }),
        makeActionItem({ title: 'Send revised quote', whenDate: '2026-12-30', status: 'accepted' }),
      ],
      startedAt: '2026-12-23T08:00:00Z',
      durationSeconds: 1850,
      fallbackTitle: 'Meeting care log',
    });

    expect(prefill.title).toBe('Kickoff call');
    expect(prefill.summary).toContain('Discussed phase 1 scope.');
    expect(prefill.summary).toContain('- Proceed with Phase 1');
    expect(prefill.summary.length).toBeLessThanOrEqual(CRM_ACTIVITY_PREFILL_SUMMARY_MAX);
    expect(prefill.nextStepText).toBe('Send revised quote');
    expect(prefill.nextStepDueOn).toBe('2026-12-30');
    expect(prefill.durationMin).toBe(31);
    expect(prefill.occurredAt).toBe('2026-12-23T08:00:00Z');

    const built = buildCrmCareActivityPayload({
      partyId: UUID_PARTY,
      dealId: UUID_DEAL,
      channel: 'video',
      outcome: 'follow_up_needed',
      title: prefill.title,
      summary: prefill.summary,
      nextStepText: prefill.nextStepText,
      nextStepDueOn: prefill.nextStepDueOn,
      createNextStepTask: true,
      occurredAt: prefill.occurredAt,
      durationMin: prefill.durationMin,
      orgVisible: true,
    });
    expect(built.ok).toBe(true);
    if (built.ok) {
      expect(built.payload.kind).toBe('meeting');
      expect(built.payload.partyId).toBe(UUID_PARTY);
      expect(built.payload.dealId).toBe(UUID_DEAL);
      expect(built.payload.createNextStepTask).toBe(true);
    }

    const blockedAudience = buildCrmCareActivityPayload({
      partyId: UUID_PARTY,
      title: 'Private meeting recap',
      summary: 'Attendees only.',
      nextStepText: '',
      nextStepDueOn: '',
      createNextStepTask: false,
      orgVisible: false,
      orgVisibleAck: false,
    });
    expect(blockedAudience).toEqual({ ok: false, reason: 'need-audience' });

    const ackedAudience = buildCrmCareActivityPayload({
      partyId: UUID_PARTY,
      title: 'Private meeting recap',
      summary: 'Attendees only.',
      nextStepText: '',
      nextStepDueOn: '',
      createNextStepTask: false,
      orgVisible: false,
      orgVisibleAck: true,
    });
    expect(ackedAudience.ok).toBe(true);
    if (ackedAudience.ok) {
      expect('orgVisibleAck' in ackedAudience.payload).toBe(false);
    }
    expect(isMeetingOrgVisible('org')).toBe(true);
    expect(isMeetingOrgVisible('attendees')).toBe(false);
    expect(isMeetingOrgVisible(null)).toBe(false);

    const missingNextStep = buildCrmCareActivityPayload({
      partyId: UUID_PARTY,
      title: 'Call',
      summary: '',
      nextStepText: '   ',
      nextStepDueOn: '',
      createNextStepTask: true,
      orgVisible: true,
    });
    expect(missingNextStep).toEqual({ ok: false, reason: 'next-step-required' });
  });

  it('selects only published accepted action items with valid unique taskIds', () => {
    const items: MeetingActionItem[] = [
      makeActionItem({ id: UUID_TASK_1, taskId: UUID_TASK_1, stage: 'published', status: 'accepted' }),
      makeActionItem({ id: UUID_TASK_2, taskId: UUID_TASK_1, stage: 'published', status: 'accepted' }),
      makeActionItem({ id: UUID_TASK_2, taskId: UUID_TASK_2, stage: 'draft', status: 'accepted' }),
      makeActionItem({ id: UUID_TASK_2, taskId: null, stage: 'published', status: 'accepted' }),
      makeActionItem({ id: UUID_TASK_2, taskId: UUID_TASK_2, stage: 'published', status: 'suggested' }),
    ];
    const selected = selectSyncableProjectActionItems(items);
    expect(selected).toHaveLength(1);
    expect(selected[0]?.taskId).toBe(UUID_TASK_1);
  });

  it('builds authenticated Web handoff URLs respecting SERVER_POLICY with zero secrets', () => {
    const cloudPolicy = { kind: 'cloud', url: 'https://app.ludy.vn' } as const;
    const quoteUrl = buildDealQuoteWebUrl('https://app.ludy.vn', 'acme', UUID_DEAL, cloudPolicy);
    expect(quoteUrl).toBe(`https://app.ludy.vn/acme/deals?deal=${UUID_DEAL}`);

    const contractUrl = buildContractTemplatesWebUrl('https://app.ludy.vn', 'acme', cloudPolicy);
    expect(contractUrl).toBe('https://app.ludy.vn/acme/sign/templates');

    expect(
      buildDealQuoteWebUrl('http://127.0.0.1:8080', 'acme', UUID_DEAL, cloudPolicy),
    ).toBeNull();

    expect(
      buildDealQuoteWebUrl('https://app.ludy.vn', 'acme', UUID_DEAL, { kind: 'none' }),
    ).toBeNull();

    expect(
      buildDealQuoteWebUrl('https://selfhosted.example.com', 'acme', UUID_DEAL, { kind: 'custom' }),
    ).toBe(`https://selfhosted.example.com/acme/deals?deal=${UUID_DEAL}`);

    expect(buildDealQuoteWebUrl('https://app.ludy.vn', 'acme', 'not-a-uuid', cloudPolicy)).toBeNull();
  });
});

describe('oRPC contract parity (@ludy/kernel-contract)', () => {
  it('matches all Deal Update, CRM Activity, and Project Task contract bounds and strict schemas', async () => {
    const contract = await loadKernelContract();

    expect(DEAL_UPDATE_STEP_MAX).toBe(contract.DEAL_UPDATE_STEP_MAX);
    expect(DEAL_UPDATE_NOTE_MAX).toBe(contract.DEAL_UPDATE_NOTE_MAX);
    expect(DEAL_UPDATE_DUE_ITEM_TITLE_MAX).toBe(contract.ITEM_TITLE_MAX);
    expect([...DEAL_UPDATE_STATUS_REASONS]).toEqual([...contract.DEAL_UPDATE_STATUS_REASONS]);
    expect(DEAL_UPDATE_AI_STATES.length).toBe(6);

    expect(CRM_ACTIVITY_TITLE_MAX).toBe(contract.CRM_ACTIVITY_TITLE_MAX);
    expect(CRM_ACTIVITY_SUMMARY_MAX).toBe(contract.CRM_ACTIVITY_SUMMARY_MAX);
    expect(CRM_ACTIVITY_NEXT_STEP_MAX).toBe(contract.CRM_ACTIVITY_NEXT_STEP_MAX);
    expect(CRM_ACTIVITY_DURATION_MAX).toBe(contract.CRM_ACTIVITY_DURATION_MAX);
    expect(new Set(CRM_ACTIVITY_CHANNELS)).toEqual(new Set(contract.CRM_ACTIVITY_CHANNELS));
    expect(new Set(CRM_ACTIVITY_OUTCOMES)).toEqual(new Set(contract.CRM_ACTIVITY_OUTCOMES));

    const dealConfirm = buildDealUpdateConfirmPayload({
      meetingId: UUID_MEETING,
      dealId: UUID_DEAL,
      minutesKey: 'pub:v2:2026-12-23T09:00:00Z',
      step: 'Send final proposal',
      note: 'Client asked for 2 tiers.',
      dueOn: '2026-12-30',
      orgVisible: false,
      orgVisibleAck: true,
      fromVy: true,
      reviewed: true,
      idempotencyKey: UUID_IDEMPOTENCY,
    });
    expect(dealConfirm.ok).toBe(true);
    if (dealConfirm.ok) {
      expect(contract.zDealUpdateConfirmCall.safeParse(dealConfirm.payload).success).toBe(true);
    }

    const crmCreate = buildCrmCareActivityPayload({
      partyId: UUID_PARTY,
      dealId: UUID_DEAL,
      channel: 'video',
      outcome: 'completed',
      title: 'Discovery call',
      summary: 'Aligned on rollout.',
      nextStepText: 'Send quote',
      nextStepDueOn: '2026-12-30',
      createNextStepTask: true,
      occurredAt: '2026-12-23T09:00:00Z',
      durationMin: 30,
      orgVisible: false,
      orgVisibleAck: true,
    });
    expect(crmCreate.ok).toBe(true);
    if (crmCreate.ok) {
      expect(contract.zCrmActivityCreate.safeParse(crmCreate.payload).success).toBe(true);
    }

    const projAdd = buildProjectTaskAddPayload({
      projectId: UUID_PROJECT,
      taskId: UUID_TASK_1,
      idempotencyKey: UUID_IDEMPOTENCY,
    });
    expect(projAdd.ok).toBe(true);
    if (projAdd.ok) {
      const zAddCall = contract.zProjectTaskMutate.extend({ idempotencyKey: contract.zId });
      expect(zAddCall.safeParse(projAdd.payload).success).toBe(true);
    }

    const sanitizedStatus = sanitizeDealUpdateStatus(makeAvailableDealStatus());
    expect(sanitizedStatus).not.toBeNull();
    expect(contract.zDealUpdateStatus.safeParse(sanitizedStatus).success).toBe(true);

    const sanitizedAnswer = sanitizeDealUpdateAnswer({
      ai: 'used',
      errorCode: null,
      dealId: UUID_DEAL,
      minutesKey: 'pub:v2:2026-12-23T09:00:00Z',
      nextStep: { text: 'Send quote', dueOn: '2026-12-30', dueItemTitle: 'Send quote' },
      note: 'Client requested 2 options.',
      dropped: 0,
    });
    expect(sanitizedAnswer).not.toBeNull();
    expect(contract.zDealUpdateAnswer.safeParse(sanitizedAnswer).success).toBe(true);

    const sanitizedConfirmed = sanitizeDealUpdateConfirmed({
      dealId: UUID_DEAL,
      taskId: UUID_TASK_1,
      noteSaved: true,
      remindersClosed: 1,
    });
    expect(sanitizedConfirmed).not.toBeNull();
    expect(contract.zDealUpdateConfirmed.safeParse(sanitizedConfirmed).success).toBe(true);

    expect(
      sanitizeCrmActivityCreated({
        id: UUID_ACTIVITY,
        partyId: UUID_PARTY,
        dealId: UUID_DEAL,
        title: 'Discovery call',
        linkedTaskId: UUID_TASK_1,
      }),
    ).toEqual({
      id: UUID_ACTIVITY,
      partyId: UUID_PARTY,
      dealId: UUID_DEAL,
      title: 'Discovery call',
      linkedTaskId: UUID_TASK_1,
    });

    expect(
      sanitizeProjectTaskAdded({
        projectId: UUID_PROJECT,
        taskId: UUID_TASK_1,
        added: true,
      }),
    ).toEqual({
      projectId: UUID_PROJECT,
      taskId: UUID_TASK_1,
      added: true,
    });
  });
});

describe('Typed oRPC action wrappers (actions.ts)', () => {
  it('guards offline, viewer, and non-recorder on Deal Update actions', async () => {
    const fakeClient = {} as unknown as LudyClient;
    expect(
      await loadMeetingDealUpdateStatus(
        { client: fakeClient, isOffline: true },
        { meetingId: UUID_MEETING, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'offline' });

    expect(
      await loadMeetingDealUpdateStatus(
        { client: fakeClient, isOffline: false },
        { meetingId: UUID_MEETING, role: 'viewer' },
      ),
    ).toEqual({ ok: false, reason: 'viewer' });

    expect(
      await proposeMeetingDealUpdate(
        { client: fakeClient, isOffline: false },
        { meetingId: UUID_MEETING, isRecorder: false, role: 'member' },
      ),
    ).toEqual({ ok: false, reason: 'auth' });
  });

  it('preserves STALE_DEAL_UPDATE code on confirmMeetingDealUpdate', async () => {
    const client = {
      meetings: {
        dealUpdate: {
          confirm: async () => {
            const err = new Error('stale') as Error & { code?: string; status?: number };
            err.code = 'STALE_DEAL_UPDATE';
            err.status = 409;
            throw err;
          },
        },
      },
    } as unknown as LudyClient;

    const res = await confirmMeetingDealUpdate(
      { client, isOffline: false },
      {
        meetingId: UUID_MEETING,
        dealId: UUID_DEAL,
        minutesKey: 'pub:v1',
        step: 'Send quote',
        note: '',
        dueOn: null,
        orgVisible: true,
        orgVisibleAck: false,
        fromVy: false,
        reviewed: false,
        idempotencyKey: UUID_IDEMPOTENCY,
        isRecorder: true,
        role: 'member',
      },
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('STALE_DEAL_UPDATE');
    }
  });

  it('resolves partyId from crm.deals.get when only a dealId is linked on createMeetingCrmActivity', async () => {
    let capturedPayload: unknown = null;
    const client = {
      crm: {
        deals: {
          get: async ({ dealId }: { dealId: string }) => ({
            id: dealId,
            partyId: UUID_PARTY,
            title: 'Deal',
            partyName: 'Acme',
          }),
        },
        activities: {
          create: async (payload: unknown) => {
            capturedPayload = payload;
            return {
              id: UUID_ACTIVITY,
              partyId: UUID_PARTY,
              dealId: UUID_DEAL,
              title: 'Discovery call',
              linkedTaskId: null,
            };
          },
        },
      },
    } as unknown as LudyClient;

    const res = await createMeetingCrmActivity(
      { client, isOffline: false },
      {
        partyId: null,
        dealId: UUID_DEAL,
        channel: 'video',
        outcome: 'completed',
        title: 'Discovery call',
        summary: 'Great talk.',
        nextStepText: '',
        nextStepDueOn: '',
        createNextStepTask: false,
        orgVisible: true,
        role: 'member',
      },
    );
    expect(res.ok).toBe(true);
    expect(capturedPayload).toMatchObject({
      partyId: UUID_PARTY,
      dealId: UUID_DEAL,
      kind: 'meeting',
      title: 'Discovery call',
    });
  });

  it('blocks createMeetingCrmActivity on attendees-only meeting without orgVisibleAck and omits dealId when party and deal differ', async () => {
    let createCalls = 0;
    let capturedPayload: Record<string, unknown> | null = null;
    const otherPartyId = '99999999-9999-4999-8999-999999999999';
    const client = {
      crm: {
        deals: {
          get: async ({ dealId }: { dealId: string }) => ({
            id: dealId,
            partyId: otherPartyId,
            title: 'Other Org Deal',
            partyName: 'Other Org',
          }),
        },
        activities: {
          create: async (payload: Record<string, unknown>) => {
            createCalls += 1;
            capturedPayload = payload;
            if ('dealId' in payload && payload.dealId) {
              const err = new Error('mismatch') as Error & { code?: string; status?: number };
              err.code = 'ACTIVITY_DEAL_PARTY_MISMATCH';
              err.status = 422;
              throw err;
            }
            return {
              id: UUID_ACTIVITY,
              partyId: UUID_PARTY,
              dealId: null,
              title: 'Partner check-in',
              linkedTaskId: null,
            };
          },
        },
      },
    } as unknown as LudyClient;

    const blocked = await createMeetingCrmActivity(
      { client, isOffline: false },
      {
        partyId: UUID_PARTY,
        dealId: UUID_DEAL,
        title: 'Partner check-in',
        summary: 'Private notes',
        nextStepText: '',
        nextStepDueOn: '',
        createNextStepTask: false,
        orgVisible: false,
        orgVisibleAck: false,
        role: 'member',
      },
    );
    expect(blocked).toEqual({ ok: false, reason: 'invalid-input', code: 'need-audience' });
    expect(createCalls).toBe(0);

    const allowed = await createMeetingCrmActivity(
      { client, isOffline: false },
      {
        partyId: UUID_PARTY,
        dealId: UUID_DEAL,
        title: 'Partner check-in',
        summary: 'Private notes',
        nextStepText: '',
        nextStepDueOn: '',
        createNextStepTask: false,
        orgVisible: false,
        orgVisibleAck: true,
        role: 'member',
      },
    );
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.value.dealOmitted).toBe(true);
    }
    expect(createCalls).toBe(2);
    expect(capturedPayload).toMatchObject({
      partyId: UUID_PARTY,
      kind: 'meeting',
      title: 'Partner check-in',
    });
    expect(capturedPayload && 'dealId' in capturedPayload).toBe(false);

    // Canonical merged customer (duplicate_of): server accepts explicit partyId + dealId on first call.
    let mergedCalls = 0;
    let mergedPayload: Record<string, unknown> | null = null;
    const mergedClient = {
      crm: {
        activities: {
          create: async (payload: Record<string, unknown>) => {
            mergedCalls += 1;
            mergedPayload = payload;
            return {
              id: UUID_ACTIVITY,
              partyId: UUID_PARTY,
              dealId: UUID_DEAL,
              title: 'Merged party check-in',
              linkedTaskId: null,
            };
          },
        },
      },
    } as unknown as LudyClient;

    const mergedRes = await createMeetingCrmActivity(
      { client: mergedClient, isOffline: false },
      {
        partyId: UUID_PARTY,
        dealId: UUID_DEAL,
        title: 'Merged party check-in',
        summary: 'Kept linked deal via canonical duplicate_of resolution.',
        nextStepText: '',
        nextStepDueOn: '',
        createNextStepTask: false,
        orgVisible: true,
        role: 'member',
      },
    );
    expect(mergedRes.ok).toBe(true);
    if (mergedRes.ok) {
      expect(mergedRes.value.dealId).toBe(UUID_DEAL);
      expect(mergedRes.value.dealOmitted).toBeUndefined();
    }
    expect(mergedCalls).toBe(1);
    expect(mergedPayload).toMatchObject({ partyId: UUID_PARTY, dealId: UUID_DEAL });
  });

  it('prefers matching second linked party for deal in createMeetingCrmActivity and aborts on transient deals.get errors', async () => {
    const secondPartyId = '99999999-9999-4999-8999-999999999999';
    let captured: Record<string, unknown> | null = null;
    const multiPartyClient = {
      crm: {
        deals: {
          get: async ({ dealId }: { dealId: string }) => ({
            id: dealId,
            partyId: secondPartyId,
            title: 'Second Party Deal',
            partyName: 'Second Co',
          }),
        },
        activities: {
          create: async (payload: Record<string, unknown>) => {
            captured = payload;
            return {
              id: UUID_ACTIVITY,
              partyId: secondPartyId,
              dealId: UUID_DEAL,
              title: 'Sync call',
              linkedTaskId: null,
            };
          },
        },
      },
    } as unknown as LudyClient;

    const multiRes = await createMeetingCrmActivity(
      { client: multiPartyClient, isOffline: false },
      {
        partyId: null,
        candidatePartyIds: [UUID_PARTY, secondPartyId],
        dealId: UUID_DEAL,
        title: 'Sync call',
        summary: 'Matched deal customer.',
        nextStepText: '',
        nextStepDueOn: '',
        createNextStepTask: false,
        orgVisible: true,
        role: 'member',
      },
    );
    expect(multiRes.ok).toBe(true);
    expect(captured).toMatchObject({
      partyId: secondPartyId,
      dealId: UUID_DEAL,
      kind: 'meeting',
    });

    // 429 rate-limited on deals.get MUST NOT call activities.create
    let createCalls = 0;
    const rateLimitedClient = {
      crm: {
        deals: {
          get: async () => {
            const err = new Error('rate limited') as Error & { status?: number; code?: string };
            err.status = 429;
            err.code = 'RATE_LIMITED';
            throw err;
          },
        },
        activities: {
          create: async () => {
            createCalls += 1;
            return {};
          },
        },
      },
    } as unknown as LudyClient;

    const rateRes = await createMeetingCrmActivity(
      { client: rateLimitedClient, isOffline: false },
      {
        partyId: null,
        candidatePartyIds: [UUID_PARTY],
        dealId: UUID_DEAL,
        title: 'Sync call',
        summary: '',
        nextStepText: '',
        nextStepDueOn: '',
        createNextStepTask: false,
        orgVisible: true,
        role: 'member',
      },
    );
    expect(rateRes.ok).toBe(false);
    if (!rateRes.ok) {
      expect(rateRes.reason).toBe('rate-limited');
    }
    expect(createCalls).toBe(0);

    // Network failure on deals.get MUST NOT call activities.create
    const networkClient = {
      crm: {
        deals: {
          get: async () => {
            throw new TypeError('Network request failed');
          },
        },
        activities: {
          create: async () => {
            createCalls += 1;
            return {};
          },
        },
      },
    } as unknown as LudyClient;

    const netRes = await createMeetingCrmActivity(
      { client: networkClient, isOffline: false },
      {
        partyId: null,
        candidatePartyIds: [UUID_PARTY],
        dealId: UUID_DEAL,
        title: 'Sync call',
        summary: '',
        nextStepText: '',
        nextStepDueOn: '',
        createNextStepTask: false,
        orgVisible: true,
        role: 'member',
      },
    );
    expect(netRes.ok).toBe(false);
    if (!netRes.ok) {
      expect(netRes.reason).toBe('offline');
    }
    expect(createCalls).toBe(0);

    // Network/5xx on activities.create flags OUTCOME_UNKNOWN so user checks timeline before retrying
    const ambiguousClient = {
      crm: {
        activities: {
          create: async () => {
            throw new TypeError('Network request failed');
          },
        },
      },
    } as unknown as LudyClient;

    const ambiguousRes = await createMeetingCrmActivity(
      { client: ambiguousClient, isOffline: false },
      {
        partyId: UUID_PARTY,
        title: 'Sync call',
        summary: '',
        nextStepText: '',
        nextStepDueOn: '',
        createNextStepTask: false,
        orgVisible: true,
        role: 'member',
      },
    );
    expect(ambiguousRes.ok).toBe(false);
    if (!ambiguousRes.ok) {
      expect(ambiguousRes.code).toBe('OUTCOME_UNKNOWN');
    }

    // Malformed response after activities.create resolves also flags OUTCOME_UNKNOWN
    const malformedClient = {
      crm: {
        activities: {
          create: async () => ({ unexpected: true }),
        },
      },
    } as unknown as LudyClient;

    const malformedRes = await createMeetingCrmActivity(
      { client: malformedClient, isOffline: false },
      {
        partyId: UUID_PARTY,
        title: 'Sync call',
        summary: '',
        nextStepText: '',
        nextStepDueOn: '',
        createNextStepTask: false,
        orgVisible: true,
        role: 'member',
      },
    );
    expect(malformedRes.ok).toBe(false);
    if (!malformedRes.ok) {
      expect(malformedRes.reason).toBe('refused');
      expect(malformedRes.code).toBe('OUTCOME_UNKNOWN');
    }
  });

  it('maps attachMeetingTaskToProject success and TASK_ALREADY_IN_PROJECT conflict cleanly', async () => {
    const okClient = {
      projects: {
        addTask: async () => ({ projectId: UUID_PROJECT, taskId: UUID_TASK_1, added: true }),
      },
    } as unknown as LudyClient;

    const okRes = await attachMeetingTaskToProject(
      { client: okClient, isOffline: false },
      {
        projectId: UUID_PROJECT,
        taskId: UUID_TASK_1,
        idempotencyKey: UUID_IDEMPOTENCY,
        role: 'member',
      },
    );
    expect(okRes).toEqual({
      ok: true,
      value: { projectId: UUID_PROJECT, taskId: UUID_TASK_1, added: true },
    });

    const conflictClient = {
      projects: {
        addTask: async () => {
          const err = new Error('conflict') as Error & { code?: string; status?: number };
          err.code = 'TASK_ALREADY_IN_PROJECT';
          err.status = 409;
          throw err;
        },
      },
    } as unknown as LudyClient;

    const conflictRes = await attachMeetingTaskToProject(
      { client: conflictClient, isOffline: false },
      {
        projectId: UUID_PROJECT,
        taskId: UUID_TASK_1,
        idempotencyKey: UUID_IDEMPOTENCY,
        role: 'member',
      },
    );
    expect(conflictRes.ok).toBe(false);
    if (!conflictRes.ok) {
      expect(conflictRes.reason).toBe('refused');
      expect(conflictRes.code).toBe('TASK_ALREADY_IN_PROJECT');
    }
  });
});

describe('Mobile static invariants for #12117 files', () => {
  const srcFiles = [
    'src/screens/meetings/ecosystem-sync-model.ts',
    'src/screens/meetings/MeetingEcosystemSyncCard.tsx',
    'src/screens/meetings/actions.ts',
    'src/screens/meetings/MeetingDetailScreen.tsx',
    'src/i18n.ts',
  ];

  it('enforces SPDX, zero banned imports/APIs, zero em/en dashes, Hermes-safe regexes, and Vy-only copy', () => {
    for (const rel of srcFiles) {
      const content = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(content.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), rel).toBe(true);
      expect(content, rel).not.toMatch(/@ludy\/kernel-contract/);
      expect(content, rel).not.toMatch(/AsyncStorage|expo-secure-store|expo-file-system/);
      expect(content, rel).not.toMatch(/\bconsole\.(log|warn|error|info|debug)\b/);
      expect(content, rel).not.toMatch(/\\p\{|\\P\{|\(\?<=|\(\?<!/);
      expect(content, rel).not.toMatch(/[\u2014\u2013]/);
      expect(content, rel).not.toMatch(/\b(Hỏi|Ask)\s+(Ly|Uy|Dy|My|Ty)\b/i);
    }
  });

  it('verifies MeetingEcosystemSyncCard lifecycle, shared links cache, and mounting in MeetingDetailScreen', () => {
    const cardSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingEcosystemSyncCard.tsx'),
      'utf8',
    );
    const detailSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingDetailScreen.tsx'),
      'utf8',
    );

    expect(cardSrc).toContain("['meetings', 'links', serverUrl, orgSlug, userId ?? '', meetingId]");
    expect(cardSrc).toContain('meetingsCache.epoch()');
    expect(cardSrc).toContain('scopeRef');
    expect(cardSrc).toContain('mountedRef');
    expect(cardSrc).toContain('ALERT_A11Y');
    expect(cardSrc).toContain('SERVER_POLICY');
    expect(cardSrc).toContain('applyDealStepEdit');
    expect(cardSrc).toContain('careOrgVisibleAck');
    expect(detailSrc).toContain('<MeetingEcosystemSyncCard');
    expect(detailSrc).toContain('meetingVisibility={meeting.visibility}');
    expect(detailSrc).toContain('minutesView.publishedItems.length > 0');
    expect(detailSrc).toContain('key={`ecosystem-sync:${serverUrl}:${orgSlug}:${userId ?? \'\'}:${meetingId}`}');
  });

  it('verifies VI/EN i18n parity and that every ecosystemSync key used in the card exists in MESSAGES', () => {
    const cardSrc = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MeetingEcosystemSyncCard.tsx'),
      'utf8',
    );
    const keyMatches = Array.from(
      cardSrc.matchAll(/'(meetings\.detail\.ecosystemSync\.[a-zA-Z0-9._-]+)'/g),
      (m) => m[1] as string,
    );
    expect(keyMatches.length).toBeGreaterThan(20);
    for (const key of keyMatches) {
      expect(Object.prototype.hasOwnProperty.call(MESSAGES.vi, key), `vi:${key}`).toBe(true);
      expect(Object.prototype.hasOwnProperty.call(MESSAGES.en, key), `en:${key}`).toBe(true);
    }
  });
});
