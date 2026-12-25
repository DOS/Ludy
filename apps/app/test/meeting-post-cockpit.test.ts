// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the pure deterministic Web Post-Meeting 1-Click Follow-Up & Handoff Cockpit engine (#12685, 4G-1).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type {
  MeetingLink,
  MeetingResults,
  QuoteSummary,
  SignEnvelopeBySourceItem,
} from '@ludy/kernel-contract';
import {
  MEETING_POST_COCKPIT_STEP_IDS,
  buildMeetingPostCockpitModel,
  focusMeetingLinksSection,
  focusMeetingSmartSuggestStrip,
  getMeetingPostCockpitCopy,
  isCockpitWritableRole,
  resolveCockpitLocale,
  type MeetingPostCockpitHubSlice,
  type MeetingPostCockpitInput,
} from '../src/lib/meeting-post-cockpit.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000012685';
const PARTY_ID = '11111111-1111-4111-8111-111111111111';
const DEAL_ID = '22222222-2222-4222-8222-222222222222';
const PROJECT_ID = '33333333-3333-4333-8333-333333333333';
const ENVELOPE_ID = '55555555-5555-4555-8555-555555555555';
const USER_ID = '99999999-9999-4999-8999-999999999999';

function makeLink(kind: MeetingLink['kind'], targetId: string, label: string | null = 'Hồ sơ'): MeetingLink {
  return {
    id: `link-${kind}-${targetId}`,
    meetingId: MEETING_ID,
    kind,
    targetId,
    label,
    createdBy: USER_ID,
    createdAt: '2026-12-25T02:00:00.000Z',
  };
}

function makeResults(over: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_ID,
    isRecorder: true,
    published: {
      id: 'res-pub-1',
      feature: 'manual',
      stage: 'published',
      summary: 'Chốt phạm vi dự án',
      decisions: ['Khởi động tuần sau'],
      tainted: false,
    },
    draft: null,
    items: [],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...over,
  };
}

function makeQuote(over: Partial<QuoteSummary> = {}): QuoteSummary {
  return {
    id: 'quote-1',
    number: 'BG-2026-001',
    status: 'draft',
    expired: false,
    createdAt: '2026-12-25T01:00:00.000Z',
    ...over,
  } as unknown as QuoteSummary;
}

function makeEnvelope(over: Partial<SignEnvelopeBySourceItem> = {}): SignEnvelopeBySourceItem {
  return {
    envelopeId: ENVELOPE_ID,
    sourceId: MEETING_ID,
    status: 'sent',
    stale: false,
    signedCount: 1,
    signerCount: 2,
    updatedAt: '2026-12-25T02:00:00.000Z',
    ...over,
  } as unknown as SignEnvelopeBySourceItem;
}

function makeHub(over: Partial<MeetingPostCockpitHubSlice> = {}): MeetingPostCockpitHubSlice {
  return {
    cleanActionCount: 0,
    dealUpdateAvailable: false,
    dealUpdated: false,
    canEmailFollowup: false,
    followupSent: false,
    canZaloSend: false,
    zaloSent: false,
    minutesLinkEnabled: false,
    minutesLinkCount: 0,
    ...over,
  };
}

function baseInput(over: Partial<MeetingPostCockpitInput> = {}): MeetingPostCockpitInput {
  return {
    isRecorder: true,
    orgRole: 'member',
    modules: { crm: true, projects: true, sign: true },
    links: [],
    results: makeResults(),
    latestQuote: null,
    minutesEnvelope: null,
    minutesEsignOn: true,
    canCreateMinutesEnvelope: true,
    canQuickShare: true,
    postHubInput: makeHub({ canEmailFollowup: true }),
    ...over,
  };
}

describe('meeting-post-cockpit pure engine (#12685)', () => {
  it('enforces explicit writable-role allowlist (fail-closed for viewers and unknown roles)', () => {
    expect(isCockpitWritableRole('owner')).toBe(true);
    expect(isCockpitWritableRole('admin')).toBe(true);
    expect(isCockpitWritableRole('member')).toBe(true);
    expect(isCockpitWritableRole(' member ')).toBe(true);
    expect(isCockpitWritableRole('viewer')).toBe(false);
    expect(isCockpitWritableRole('OWNER')).toBe(false);
    expect(isCockpitWritableRole('guest')).toBe(false);
    expect(isCockpitWritableRole('')).toBe(false);
    expect(isCockpitWritableRole(null)).toBe(false);
    expect(isCockpitWritableRole(undefined)).toBe(false);
  });

  it('resolves VI and EN locales cleanly', () => {
    expect(resolveCockpitLocale('vi')).toBe('vi');
    expect(resolveCockpitLocale('vi-VN')).toBe('vi');
    expect(resolveCockpitLocale(null)).toBe('vi');
    expect(resolveCockpitLocale(undefined)).toBe('vi');
    expect(resolveCockpitLocale('en')).toBe('en');
    expect(resolveCockpitLocale('en-US')).toBe('en');
  });

  it('evaluates Step 1 (link_record) with module, RBAC, and party/deal/project gating', () => {
    const unlinked = buildMeetingPostCockpitModel(
      baseInput({
        links: [makeLink('calendar_event', 'cal-1', 'Lịch họp')],
      }),
    );
    const stepUnlinked = unlinked.steps.find((s) => s.id === 'link_record');
    expect(stepUnlinked?.status).toBe('needs_review');
    expect(stepUnlinked?.primaryAction).toEqual({ kind: 'focus_link_record', preferSuggest: true });

    const withParty = buildMeetingPostCockpitModel(baseInput({ links: [makeLink('party', PARTY_ID, 'Minh Châu')] }));
    const stepLinked = withParty.steps.find((s) => s.id === 'link_record');
    expect(stepLinked?.status).toBe('done');
    expect(stepLinked?.primaryAction).toEqual({ kind: 'focus_link_record', preferSuggest: false });

    const withProjectOnly = buildMeetingPostCockpitModel(
      baseInput({
        modules: { crm: false, projects: true, sign: false },
        links: [makeLink('project', PROJECT_ID, 'Website 2026')],
      }),
    );
    expect(withProjectOnly.steps.find((s) => s.id === 'link_record')?.status).toBe('done');

    // Hidden when linksLoaded is false (pending/failed query), or when both CRM and Projects are disabled, or for non-recorder, or for viewer.
    expect(
      buildMeetingPostCockpitModel(baseInput({ linksLoaded: false, links: [] })).steps.some(
        (s) => s.id === 'link_record',
      ),
    ).toBe(false);
    expect(
      buildMeetingPostCockpitModel(baseInput({ modules: { crm: false, projects: false, sign: true } })).steps.some(
        (s) => s.id === 'link_record',
      ),
    ).toBe(false);
    expect(
      buildMeetingPostCockpitModel(baseInput({ isRecorder: false })).steps.some((s) => s.id === 'link_record'),
    ).toBe(false);
    expect(
      buildMeetingPostCockpitModel(baseInput({ isRecorder: true, orgRole: 'viewer' })).steps.some(
        (s) => s.id === 'link_record',
      ),
    ).toBe(false);
  });

  it('evaluates Step 2 (review_actions) across recorder/reader visibility, clean counts, and Projects jump', () => {
    const items = [
      { id: 'i1', stage: 'published', status: 'suggested', clean: true },
      { id: 'i2', stage: 'draft', status: 'suggested', clean: false },
      { id: 'i3', stage: 'published', status: 'accepted', clean: false },
    ] as unknown as MeetingResults['items'];

    const recorderModel = buildMeetingPostCockpitModel(
      baseInput({
        links: [makeLink('project', PROJECT_ID, 'Triển khai')],
        results: makeResults({ items }),
        postHubInput: makeHub({ cleanActionCount: 1 }),
      }),
    );
    const recorderStep = recorderModel.steps.find((s) => s.id === 'review_actions');
    expect(recorderStep?.status).toBe('needs_review');
    expect(recorderStep?.openActionCount).toBe(2);
    expect(recorderStep?.cleanActionCount).toBe(1);
    expect(recorderStep?.primaryAction).toEqual({ kind: 'jump_anchor', anchorId: 'handoff-note' });
    expect(recorderStep?.secondaryAction).toEqual({ kind: 'select_tab', tab: 'followup' });
    expect(recorderStep?.readOnly).toBe(false);

    // Reader (member) sees only published items (1 open, 0 clean-accept).
    const readerModel = buildMeetingPostCockpitModel(
      baseInput({
        isRecorder: false,
        orgRole: 'member',
        links: [makeLink('project', PROJECT_ID, 'Triển khai')],
        results: makeResults({ isRecorder: false, items }),
      }),
    );
    const readerStep = readerModel.steps.find((s) => s.id === 'review_actions');
    expect(readerStep?.openActionCount).toBe(1);
    expect(readerStep?.cleanActionCount).toBe(0);
    expect(readerStep?.secondaryAction).toEqual({ kind: 'select_tab', tab: 'followup' });

    // Viewer sees published items read-only, with ZERO secondary Projects push and ZERO other write steps.
    const viewerModel = buildMeetingPostCockpitModel(
      baseInput({
        isRecorder: false,
        orgRole: 'viewer',
        links: [makeLink('deal', DEAL_ID, 'Deal A'), makeLink('project', PROJECT_ID, 'Proj A')],
        results: makeResults({ isRecorder: false, items }),
        minutesEnvelope: makeEnvelope(),
      }),
    );
    expect(viewerModel.steps.map((s) => s.id)).toEqual(['review_actions']);
    expect(viewerModel.steps[0]?.readOnly).toBe(true);
    expect(viewerModel.steps[0]?.secondaryAction).toBeUndefined();

    // Draft-only items are invisible to non-recorders (hides Step 2).
    const draftOnlyItems = [
      { id: 'd1', stage: 'draft', status: 'suggested', clean: true },
    ] as unknown as MeetingResults['items'];
    const viewerDraftOnly = buildMeetingPostCockpitModel(
      baseInput({
        isRecorder: false,
        orgRole: 'viewer',
        results: makeResults({ isRecorder: false, items: draftOnlyItems }),
      }),
    );
    expect(viewerDraftOnly.isEmpty).toBe(true);
    expect(viewerDraftOnly.steps).toEqual([]);

    // All accepted/dismissed -> done.
    const allAccepted = [
      { id: 'a1', stage: 'published', status: 'accepted', clean: false },
      { id: 'a2', stage: 'published', status: 'dismissed', clean: false },
    ] as unknown as MeetingResults['items'];
    const doneModel = buildMeetingPostCockpitModel(baseInput({ results: makeResults({ items: allAccepted }) }));
    expect(doneModel.steps.find((s) => s.id === 'review_actions')?.status).toBe('done');
  });

  it('evaluates Step 3 (update_deal) across dealUpdated, dealUpdateAvailable, and quote statuses', () => {
    // Hidden when no deal linked and dealUpdateAvailable is false.
    expect(
      buildMeetingPostCockpitModel(baseInput({ links: [], postHubInput: makeHub() })).steps.some(
        (s) => s.id === 'update_deal',
      ),
    ).toBe(false);

    // Linked deal + draft quote + no update -> ready, routes to followup tab.
    const readyModel = buildMeetingPostCockpitModel(
      baseInput({
        links: [makeLink('deal', DEAL_ID, 'Deal A')],
        latestQuote: makeQuote({ status: 'draft' }),
      }),
    );
    const readyStep = readyModel.steps.find((s) => s.id === 'update_deal');
    expect(readyStep?.status).toBe('ready');
    expect(readyStep?.primaryAction).toEqual({ kind: 'select_tab', tab: 'followup' });

    // dealUpdateAvailable -> needs_review, routes to handoff-deal for recorder, followup for non-recorder.
    const recUpdate = buildMeetingPostCockpitModel(
      baseInput({
        links: [makeLink('deal', DEAL_ID, 'Deal A')],
        postHubInput: makeHub({ dealUpdateAvailable: true }),
      }),
    ).steps.find((s) => s.id === 'update_deal');
    expect(recUpdate?.status).toBe('needs_review');
    expect(recUpdate?.primaryAction).toEqual({ kind: 'jump_anchor', anchorId: 'handoff-deal' });

    const nonRecUpdate = buildMeetingPostCockpitModel(
      baseInput({
        isRecorder: false,
        orgRole: 'member',
        links: [makeLink('deal', DEAL_ID, 'Deal A')],
        postHubInput: makeHub({ dealUpdateAvailable: true }),
      }),
    ).steps.find((s) => s.id === 'update_deal');
    expect(nonRecUpdate?.status).toBe('needs_review');
    expect(nonRecUpdate?.primaryAction).toEqual({ kind: 'select_tab', tab: 'followup' });

    // Quote sent or expired -> needs_review; quote accepted or dealUpdated -> done.
    expect(
      buildMeetingPostCockpitModel(
        baseInput({
          links: [makeLink('deal', DEAL_ID, 'Deal A')],
          latestQuote: makeQuote({ status: 'sent', expired: false }),
        }),
      ).steps.find((s) => s.id === 'update_deal')?.status,
    ).toBe('needs_review');

    expect(
      buildMeetingPostCockpitModel(
        baseInput({
          links: [makeLink('deal', DEAL_ID, 'Deal A')],
          latestQuote: makeQuote({ status: 'draft', expired: true }),
        }),
      ).steps.find((s) => s.id === 'update_deal')?.status,
    ).toBe('needs_review');

    expect(
      buildMeetingPostCockpitModel(
        baseInput({
          links: [makeLink('deal', DEAL_ID, 'Deal A')],
          latestQuote: makeQuote({ status: 'declined', expired: false }),
        }),
      ).steps.find((s) => s.id === 'update_deal')?.status,
    ).toBe('needs_review');

    expect(
      buildMeetingPostCockpitModel(
        baseInput({
          links: [makeLink('deal', DEAL_ID, 'Deal A')],
          latestQuote: makeQuote({ status: 'accepted' }),
        }),
      ).steps.find((s) => s.id === 'update_deal')?.status,
    ).toBe('done');

    // Superseded quote is ignored (remains ready).
    expect(
      buildMeetingPostCockpitModel(
        baseInput({
          links: [makeLink('deal', DEAL_ID, 'Deal A')],
          latestQuote: makeQuote({ status: 'superseded', expired: true }),
        }),
      ).steps.find((s) => s.id === 'update_deal')?.status,
    ).toBe('ready');

    // Accepted quote from before the meeting must NOT hide an unconfirmed dealUpdateAvailable from this meeting.
    const acceptedWithPendingDealUpdate = buildMeetingPostCockpitModel(
      baseInput({
        links: [makeLink('deal', DEAL_ID, 'Deal A')],
        latestQuote: makeQuote({ status: 'accepted' }),
        postHubInput: makeHub({ dealUpdateAvailable: true, dealUpdated: false }),
      }),
    );
    const pendingDealStep = acceptedWithPendingDealUpdate.steps.find((s) => s.id === 'update_deal');
    expect(pendingDealStep?.status).toBe('needs_review');
    expect(pendingDealStep?.primaryAction).toEqual({ kind: 'jump_anchor', anchorId: 'handoff-deal' });
    expect(acceptedWithPendingDealUpdate.allDone).toBe(false);
    expect(getMeetingPostCockpitCopy('vi').stepDetail(pendingDealStep!)).toContain('đề xuất cập nhật');
    expect(getMeetingPostCockpitCopy('en').stepDetail(pendingDealStep!)).toContain('Deal next-step update');

    // dealUpdated overrides dealUpdateAvailable to done.
    expect(
      buildMeetingPostCockpitModel(
        baseInput({
          links: [makeLink('deal', DEAL_ID, 'Deal A')],
          postHubInput: makeHub({ dealUpdateAvailable: true, dealUpdated: true }),
        }),
      ).steps.find((s) => s.id === 'update_deal')?.status,
    ).toBe('done');
  });

  it('evaluates Step 4 (send_esign) across active, completed, stale, declined, expired, draft, voided, and RBAC', () => {
    // No envelope yet -> ready.
    const readyStep = buildMeetingPostCockpitModel(baseInput({ minutesEnvelope: null })).steps.find(
      (s) => s.id === 'send_esign',
    );
    expect(readyStep?.status).toBe('ready');
    expect(readyStep?.primaryAction).toEqual({ kind: 'jump_anchor', anchorId: 'handoff-esign' });

    // Active / completed non-stale -> done.
    for (const status of ['sent', 'in_progress', 'completed'] as const) {
      expect(
        buildMeetingPostCockpitModel(baseInput({ minutesEnvelope: makeEnvelope({ status, stale: false }) })).steps.find(
          (s) => s.id === 'send_esign',
        )?.status,
      ).toBe('done');
    }

    // Stale completed/sent -> needs_review.
    expect(
      buildMeetingPostCockpitModel(
        baseInput({ minutesEnvelope: makeEnvelope({ status: 'completed', stale: true }) }),
      ).steps.find((s) => s.id === 'send_esign')?.status,
    ).toBe('needs_review');

    // Declined / expired -> needs_review.
    for (const status of ['declined', 'expired'] as const) {
      expect(
        buildMeetingPostCockpitModel(baseInput({ minutesEnvelope: makeEnvelope({ status, stale: false }) })).steps.find(
          (s) => s.id === 'send_esign',
        )?.status,
      ).toBe('needs_review');
    }

    // Draft / voided -> ready; draft gets distinct detail text and "View / continue draft" action label.
    for (const status of ['draft', 'voided'] as const) {
      expect(
        buildMeetingPostCockpitModel(baseInput({ minutesEnvelope: makeEnvelope({ status, stale: false }) })).steps.find(
          (s) => s.id === 'send_esign',
        )?.status,
      ).toBe('ready');
    }
    const draftStep = buildMeetingPostCockpitModel(
      baseInput({ minutesEnvelope: makeEnvelope({ status: 'draft', stale: false }) }),
    ).steps.find((s) => s.id === 'send_esign')!;
    expect(getMeetingPostCockpitCopy('vi').stepDetail(draftStep)).toContain('bản nháp');
    expect(getMeetingPostCockpitCopy('vi').primaryActionLabel(draftStep)).toBe('Xem / tiếp tục bản nháp');
    expect(getMeetingPostCockpitCopy('en').stepDetail(draftStep)).toContain('draft eSign envelope');
    expect(getMeetingPostCockpitCopy('en').primaryActionLabel(draftStep)).toBe('View / continue draft');

    // Omitted while sign.envelope.by_source query is pending/errored without cached envelope,
    // and marks pendingData=true so allDone stays false even if remaining steps are done.
    const pendingEsignModel = buildMeetingPostCockpitModel(
      baseInput({
        links: [makeLink('party', PARTY_ID, 'KH A')],
        results: makeResults({ items: [{ id: 'a1', stage: 'published', status: 'accepted', clean: false }] as unknown as MeetingResults['items'] }),
        postHubInput: makeHub({ followupSent: true }),
        envelopeLoaded: false,
        minutesEnvelope: null,
      }),
    );
    expect(pendingEsignModel.steps.some((s) => s.id === 'send_esign')).toBe(false);
    expect(pendingEsignModel.pendingData).toBe(true);
    expect(pendingEsignModel.allDone).toBe(false);

    // Same for pending/errored links.list when CRM or Projects is enabled: pendingData=true blocks false allDone.
    const pendingLinksModel = buildMeetingPostCockpitModel(
      baseInput({
        linksLoaded: false,
        links: [],
        results: makeResults({ items: [{ id: 'a1', stage: 'published', status: 'accepted', clean: false }] as unknown as MeetingResults['items'] }),
        postHubInput: makeHub({ followupSent: true }),
        minutesEnvelope: makeEnvelope({ status: 'completed', stale: false }),
        envelopeLoaded: true,
      }),
    );
    expect(pendingLinksModel.steps.some((s) => s.id === 'link_record')).toBe(false);
    expect(pendingLinksModel.pendingData).toBe(true);
    expect(pendingLinksModel.allDone).toBe(false);

    // Viewers (non-writable) are NOT blocked from allDone when envelopeLoaded/linksLoaded is false.
    const viewerAllDoneModel = buildMeetingPostCockpitModel(
      baseInput({
        isRecorder: false,
        orgRole: 'viewer',
        linksLoaded: false,
        envelopeLoaded: false,
        results: makeResults({
          isRecorder: false,
          items: [{ id: 'a1', stage: 'published', status: 'accepted', clean: false }] as unknown as MeetingResults['items'],
        }),
      }),
    );
    expect(viewerAllDoneModel.pendingData).toBe(false);
    expect(viewerAllDoneModel.allDone).toBe(true);

    // Non-recorder member sees step ONLY if an existing envelope exists.
    expect(
      buildMeetingPostCockpitModel(
        baseInput({
          isRecorder: false,
          orgRole: 'member',
          canCreateMinutesEnvelope: false,
          minutesEnvelope: null,
        }),
      ).steps.some((s) => s.id === 'send_esign'),
    ).toBe(false);
    expect(
      buildMeetingPostCockpitModel(
        baseInput({
          isRecorder: false,
          orgRole: 'member',
          canCreateMinutesEnvelope: false,
          minutesEnvelope: makeEnvelope({ status: 'sent' }),
        }),
      ).steps.find((s) => s.id === 'send_esign')?.status,
    ).toBe('done');

    // Non-recorder member with stale envelope gets readOnly view label ("Xem trạng thái ký" / "View eSign").
    const nonRecStaleEsign = buildMeetingPostCockpitModel(
      baseInput({
        isRecorder: false,
        orgRole: 'member',
        canCreateMinutesEnvelope: false,
        minutesEnvelope: makeEnvelope({ status: 'completed', stale: true }),
      }),
    ).steps.find((s) => s.id === 'send_esign');
    expect(nonRecStaleEsign?.status).toBe('needs_review');
    expect(nonRecStaleEsign?.readOnly).toBe(true);
    expect(getMeetingPostCockpitCopy('vi').primaryActionLabel(nonRecStaleEsign!)).toBe('Xem trạng thái ký');
    expect(getMeetingPostCockpitCopy('en').primaryActionLabel(nonRecStaleEsign!)).toBe('View eSign');

    // Unpublished minutes or minutesEsignOn=false or sign module off -> hidden.
    expect(
      buildMeetingPostCockpitModel(baseInput({ minutesEsignOn: false })).steps.some((s) => s.id === 'send_esign'),
    ).toBe(false);
    expect(
      buildMeetingPostCockpitModel(baseInput({ results: makeResults({ published: null, items: [] }) })).steps.some(
        (s) => s.id === 'send_esign',
      ),
    ).toBe(false);
  });

  it('evaluates Step 5 (send_followup) across tainted minutes, channels, QuickShare tabs, and done states', () => {
    // Ready with Email primary + Zalo/Link extras when canQuickShare is true.
    const readyStep = buildMeetingPostCockpitModel(
      baseInput({
        canQuickShare: true,
        postHubInput: makeHub({ canEmailFollowup: true, canZaloSend: true, minutesLinkEnabled: true }),
      }),
    ).steps.find((s) => s.id === 'send_followup');
    expect(readyStep?.status).toBe('ready');
    expect(readyStep?.primaryAction).toEqual({ kind: 'open_quick_share', tab: 'email' });
    expect(readyStep?.extraQuickShareTabs).toEqual(['zalo', 'link']);

    // Falls back to Zalo or Link as primary when Email is disabled.
    const zaloOnly = buildMeetingPostCockpitModel(
      baseInput({
        canQuickShare: true,
        postHubInput: makeHub({ canZaloSend: true }),
      }),
    ).steps.find((s) => s.id === 'send_followup');
    expect(zaloOnly?.primaryAction).toEqual({ kind: 'open_quick_share', tab: 'zalo' });

    // Falls back to handoff-followup anchor when canQuickShare is false.
    const anchorFallback = buildMeetingPostCockpitModel(
      baseInput({
        canQuickShare: false,
        postHubInput: makeHub({ canEmailFollowup: true }),
      }),
    ).steps.find((s) => s.id === 'send_followup');
    expect(anchorFallback?.primaryAction).toEqual({ kind: 'jump_anchor', anchorId: 'handoff-followup' });

    // Tainted published minutes -> needs_review before sending; done once sent.
    const taintedPending = buildMeetingPostCockpitModel(
      baseInput({
        results: makeResults({
          published: {
            id: 'pub-tainted',
            feature: 'meetings.summary',
            stage: 'published',
            summary: 'Bản AI',
            decisions: [],
            tainted: true,
          },
        }),
        postHubInput: makeHub({ canEmailFollowup: true }),
      }),
    ).steps.find((s) => s.id === 'send_followup');
    expect(taintedPending?.status).toBe('needs_review');

    for (const donePatch of [
      { followupSent: true },
      { zaloSent: true },
      { minutesLinkEnabled: true, minutesLinkCount: 1 },
    ]) {
      expect(
        buildMeetingPostCockpitModel(
          baseInput({
            results: makeResults({
              published: {
                id: 'pub-tainted',
                feature: 'meetings.summary',
                stage: 'published',
                summary: 'Bản AI',
                decisions: [],
                tainted: true,
              },
            }),
            postHubInput: makeHub(donePatch),
          }),
        ).steps.find((s) => s.id === 'send_followup')?.status,
      ).toBe('done');
    }

    // Sharing only by Zalo marks step done, but Email primary button still says "Gửi Email" / "Send Email" (not "Gửi lại Email").
    const zaloDoneEmailNotSent = buildMeetingPostCockpitModel(
      baseInput({
        canQuickShare: true,
        postHubInput: makeHub({ canEmailFollowup: true, followupSent: false, zaloSent: true }),
      }),
    ).steps.find((s) => s.id === 'send_followup');
    expect(zaloDoneEmailNotSent?.status).toBe('done');
    expect(getMeetingPostCockpitCopy('vi').primaryActionLabel(zaloDoneEmailNotSent!)).toBe('Gửi Email');
    expect(getMeetingPostCockpitCopy('en').primaryActionLabel(zaloDoneEmailNotSent!)).toBe('Send Email');
  });

  it('computes accurate progress totals and allDone across all 5 steps', () => {
    const allDoneModel = buildMeetingPostCockpitModel(
      baseInput({
        links: [makeLink('party', PARTY_ID, 'KH A'), makeLink('deal', DEAL_ID, 'Deal A')],
        results: makeResults({
          items: [{ id: 'a1', stage: 'published', status: 'accepted', clean: false }] as unknown as MeetingResults['items'],
        }),
        latestQuote: makeQuote({ status: 'accepted' }),
        minutesEnvelope: makeEnvelope({ status: 'completed', stale: false }),
        postHubInput: makeHub({ canEmailFollowup: true, followupSent: true }),
      }),
    );

    expect(allDoneModel.steps.map((s) => s.id)).toEqual([...MEETING_POST_COCKPIT_STEP_IDS]);
    expect(allDoneModel.progress).toEqual({
      completed: 5,
      total: 5,
      needsReview: 0,
      ready: 0,
      percent: 100,
    });
    expect(allDoneModel.allDone).toBe(true);
    expect(allDoneModel.awaitingPublish).toBe(false);
    expect(allDoneModel.isEmpty).toBe(false);
  });

  it('never reports allDone when results are undefined, empty, or contain only an unpublished tainted draft', () => {
    // 1. Undefined / null results -> empty model even when a record is linked.
    const undefinedRes = buildMeetingPostCockpitModel(
      baseInput({
        links: [makeLink('party', PARTY_ID, 'KH A')],
        results: undefined,
      }),
    );
    expect(undefinedRes.isEmpty).toBe(true);
    expect(undefinedRes.allDone).toBe(false);

    // 2. Empty results (no published minutes, no draft, no items) -> empty model.
    const emptyRes = buildMeetingPostCockpitModel(
      baseInput({
        links: [makeLink('party', PARTY_ID, 'KH A')],
        results: makeResults({ published: null, draft: null, items: [] }),
        postHubInput: makeHub({ canEmailFollowup: false }),
        canQuickShare: false,
      }),
    );
    expect(emptyRes.isEmpty).toBe(true);
    expect(emptyRes.allDone).toBe(false);

    // 3. Unpublished tainted AI draft only with a linked contact -> awaitingPublish=true, allDone=false.
    const taintedDraftOnly = buildMeetingPostCockpitModel(
      baseInput({
        links: [makeLink('party', PARTY_ID, 'KH A')],
        results: makeResults({
          published: null,
          draft: {
            id: 'draft-1',
            feature: 'meetings.summary',
            stage: 'draft',
            summary: 'Bản nháp AI chưa rà soát',
            decisions: [],
            tainted: true,
          },
          items: [],
          transcriptUnread: 3,
        }),
        postHubInput: makeHub({ canEmailFollowup: false }),
        canQuickShare: false,
      }),
    );
    expect(taintedDraftOnly.isEmpty).toBe(false);
    expect(taintedDraftOnly.progress).toEqual({
      completed: 1,
      total: 1,
      needsReview: 0,
      ready: 0,
      percent: 100,
    });
    expect(taintedDraftOnly.allDone).toBe(false);
    expect(taintedDraftOnly.awaitingPublish).toBe(true);
  });

  it('focuses smart-suggest strip or links section while respecting prefers-reduced-motion', async () => {
    const dom = createScopedDomHarness();
    dom.installScopedDom();
    try {
      const strip = new FakeDomNode(1, 'section');
      strip.setAttribute('data-testid', 'meeting-smart-suggest-strip');
      const dismissBtn = new FakeDomNode(1, 'button');
      dismissBtn.setAttribute('data-testid', 'meeting-smart-suggest-dismiss');
      const suggestList = new FakeDomNode(1, 'ul');
      suggestList.setAttribute('data-testid', 'meeting-smart-suggest-list');
      const linkNowBtn = new FakeDomNode(1, 'button');
      const stripScroll = vi.fn();
      const dismissFocus = vi.fn();
      const linkNowFocus = vi.fn();
      (strip as unknown as { scrollIntoView: typeof stripScroll }).scrollIntoView = stripScroll;
      (dismissBtn as unknown as { focus: typeof dismissFocus }).focus = dismissFocus;
      (linkNowBtn as unknown as { focus: typeof linkNowFocus }).focus = linkNowFocus;
      suggestList.appendChild(linkNowBtn);
      strip.appendChild(dismissBtn);
      strip.appendChild(suggestList);
      (globalThis.document as unknown as { body: FakeDomNode }).body.appendChild(strip);

      (globalThis.window as unknown as { matchMedia?: unknown }).matchMedia = () => ({ matches: true });
      expect(focusMeetingSmartSuggestStrip()).toBe(true);
      expect(stripScroll).toHaveBeenCalledWith({ behavior: 'auto', block: 'center' });
      expect(linkNowFocus).toHaveBeenCalledWith({ preventScroll: true });
      expect(dismissFocus).not.toHaveBeenCalled();
      expect(strip.getAttribute('data-hub-highlight')).toBe('true');

      // Hidden strip is ignored.
      strip.setAttribute('hidden', '');
      expect(focusMeetingSmartSuggestStrip()).toBe(false);

      // Links section prefers focusable control inside non-inert disclosure panel.
      const linksSection = new FakeDomNode(1, 'div');
      linksSection.setAttribute('id', 'meeting-links-section');
      const toggleBtn = new FakeDomNode(1, 'button');
      const panel = new FakeDomNode(1, 'div');
      panel.setAttribute('data-testid', 'meeting-links-disclosure-panel');
      const input = new FakeDomNode(1, 'input');
      const linksScroll = vi.fn();
      const inputFocus = vi.fn();
      (linksSection as unknown as { scrollIntoView: typeof linksScroll }).scrollIntoView = linksScroll;
      (input as unknown as { focus: typeof inputFocus }).focus = inputFocus;
      panel.appendChild(input);
      linksSection.appendChild(toggleBtn);
      linksSection.appendChild(panel);
      (globalThis.document as unknown as { body: FakeDomNode }).body.appendChild(linksSection);

      (globalThis.window as unknown as { matchMedia?: unknown }).matchMedia = () => ({ matches: false });
      expect(focusMeetingLinksSection()).toBe('panel');
      expect(linksScroll).toHaveBeenCalledWith({ behavior: 'smooth', block: 'center' });
      expect(inputFocus).toHaveBeenCalledWith({ preventScroll: true });
    } finally {
      await dom.teardownScopedDom();
    }
  });

  it('keeps self-contained VI/EN copy free of em dashes and enforces Vy-only assistant rule across cockpit files', () => {
    const viCopy = getMeetingPostCockpitCopy('vi');
    const enCopy = getMeetingPostCockpitCopy('en');
    expect(viCopy.cardTitle).toBe('Bước tiếp theo sau họp');
    expect(viCopy.progressSummaryAllDone).toBe('Đã hoàn tất mọi bước sau họp áp dụng.');
    expect(enCopy.cardTitle).toBe('Post-meeting checklist');

    const here = dirname(fileURLToPath(import.meta.url));
    const files = [
      resolve(here, '../src/lib/meeting-post-cockpit.ts'),
      resolve(here, '../src/components/meeting-post-cockpit.tsx'),
      resolve(here, '../src/routes/meeting-detail.tsx'),
    ];
    const coworkerChatRe = /Hỏi\s+(?:Ly|Uy|Dy|My|Ty)\b/u;
    for (const filePath of files) {
      const content = readFileSync(filePath, 'utf8');
      expect(content, `${filePath} has no em dash`).not.toContain('\u2014');
      expect(content, `${filePath} has no coworker chat button`).not.toMatch(coworkerChatRe);
    }

    // Verify route mounts MeetingPostCockpit below MeetingContextBridge and wires #meeting-links-section.
    const detailSrc = readFileSync(resolve(here, '../src/routes/meeting-detail.tsx'), 'utf8');
    const bridgeIdx = detailSrc.indexOf('<MeetingContextBridge');
    const cockpitIdx = detailSrc.indexOf('<MeetingPostCockpit');
    expect(bridgeIdx).toBeGreaterThan(-1);
    expect(cockpitIdx).toBeGreaterThan(bridgeIdx);
    expect(detailSrc).toContain('id="meeting-links-section"');
    expect(detailSrc).toContain('open={linksSectionOpen}');
    expect(detailSrc).toContain('data-testid="meeting-detail-cockpit-live"');
    expect(detailSrc).toContain('onAnnounce={handleCockpitAnnounce}');
    expect(detailSrc).toContain('collapsed={cockpitCollapsed}');
  });
});
