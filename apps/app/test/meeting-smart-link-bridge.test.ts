// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the deterministic Ludy Context Bridge & 1-Click Smart Entity Auto-Suggest engine (#12633).
import { describe, expect, it } from 'vitest';
import type {
  Deal,
  MeetingLink,
  MeetingLinkSuggested,
  MeetingResults,
  PartyChoice,
  ProjectSummary,
  QuoteSummary,
  SignEnvelopeBySourceItem,
} from '@ludy/kernel-contract';
import {
  SMART_LINK_MAX_CANDIDATES,
  analyzeLinkedEntities,
  buildSmartLinkCandidates,
  canSuggestSmartLinks,
  countOpenActionItems,
  countUnlinkedSuggestEntities,
  displaySmartLinkLabel,
  extractMeetingTitleSearchQuery,
  getSmartLinkBridgeCopy,
  hasPublishedMeetingMinutes,
  isWritableOrgRole,
  matchProjectsByMeetingTitle,
  pickLatestQuoteSummary,
  pickMeetingMinutesEnvelope,
  resolveSmartLinkLocale,
  sanitizeSmartLinkText,
  scorePartySearchCandidates,
  selectDealsByLinkedParties,
} from '../src/lib/meeting-smart-link-bridge.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000000010';
const PARTY_A = '11111111-1111-4111-8111-111111111111';
const PARTY_B = '11111111-1111-4111-8111-111111111112';
const DEAL_A = '22222222-2222-4222-8222-222222222221';
const DEAL_B = '22222222-2222-4222-8222-222222222222';
const PROJECT_A = '33333333-3333-4333-8333-333333333331';
const PROJECT_B = '33333333-3333-4333-8333-333333333332';
const USER_ID = '99999999-9999-4999-8999-999999999999';

function makeLink(over: Partial<MeetingLink>): MeetingLink {
  return {
    id: '44444444-4444-4444-8444-444444444441',
    meetingId: MEETING_ID,
    kind: 'party',
    targetId: PARTY_A,
    label: 'Công ty Minh Châu',
    createdBy: USER_ID,
    createdAt: '2026-12-20T03:00:00.000Z',
    ...over,
  };
}

function makeProject(over: Partial<ProjectSummary>): ProjectSummary {
  return {
    id: PROJECT_A,
    name: 'Triển khai Website ACME',
    description: null,
    ownerUserId: USER_ID,
    ownerName: 'An',
    status: 'active',
    visibility: 'org',
    memberCount: 3,
    openTaskCount: 2,
    doneTaskCount: 1,
    canManage: true,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    ...over,
  };
}

function makeDeal(over: Partial<Deal>): Deal {
  return {
    id: DEAL_A,
    partyId: PARTY_A,
    partyName: 'Công ty Minh Châu',
    title: 'Gói ERP Minh Châu 2026',
    amount: '150000000.0000',
    currency: 'VND',
    stageId: 'stage-1',
    stageKind: 'open',
    expectedClose: '2026-12-31',
    ownerUserId: USER_ID,
    lostReason: null,
    closedAt: null,
    version: 1,
    canDelete: true,
    followUp: null,
    partyDuplicateOf: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-20T00:00:00.000Z',
    actorOrigin: 'ui',
    tainted: false,
    referredByPartyId: null,
    referredByPartyName: null,
    referredByOrigin: 'ui',
    referralWonAt: null,
    ...over,
  };
}

function makeQuote(over: Partial<QuoteSummary>): QuoteSummary {
  return {
    id: '55555555-5555-4555-8555-555555555551',
    dealId: DEAL_A,
    dealTitle: 'Gói ERP Minh Châu 2026',
    partyId: PARTY_A,
    partyName: 'Công ty Minh Châu',
    number: 'BG-2026-015',
    revision: 1,
    revisesId: null,
    status: 'sent',
    expired: false,
    validUntil: '2026-12-31',
    currency: 'VND',
    subtotal: '150000000',
    vatAmount: '15000000',
    total: '165000000',
    lineCount: 2,
    sentAt: '2026-12-20T04:00:00.000Z',
    sentVia: 'link',
    firstViewedAt: null,
    version: 1,
    createdBy: USER_ID,
    createdAt: '2026-12-20T03:00:00.000Z',
    updatedAt: '2026-12-20T04:00:00.000Z',
    actorOrigin: 'ui',
    tainted: false,
    ...over,
  };
}

describe('meeting-smart-link-bridge pure deterministic engine (#12633)', () => {
  it('enforces explicit writable role allowlist and recorder gate (fail-closed)', () => {
    expect(isWritableOrgRole('owner')).toBe(true);
    expect(isWritableOrgRole('admin')).toBe(true);
    expect(isWritableOrgRole('member')).toBe(true);
    expect(isWritableOrgRole('  member  ')).toBe(true);

    expect(isWritableOrgRole('viewer')).toBe(false);
    expect(isWritableOrgRole('')).toBe(false);
    expect(isWritableOrgRole('   ')).toBe(false);
    expect(isWritableOrgRole('guest')).toBe(false);
    expect(isWritableOrgRole('auditor')).toBe(false);
    expect(isWritableOrgRole(null)).toBe(false);
    expect(isWritableOrgRole(undefined)).toBe(false);

    expect(canSuggestSmartLinks(true, 'owner')).toBe(true);
    expect(canSuggestSmartLinks(true, 'member')).toBe(true);
    expect(canSuggestSmartLinks(false, 'owner')).toBe(false);
    expect(canSuggestSmartLinks(true, 'viewer')).toBe(false);
    expect(canSuggestSmartLinks(true, 'unknown')).toBe(false);
  });

  it('sanitizes BiDi/control characters and scrubs raw UUIDs', () => {
    const dirty = '\u202E\u0007Công ty\tMinh\u200BChâu\n 11111111-1111-4111-8111-111111111111';
    expect(sanitizeSmartLinkText(dirty)).toBe('Công ty MinhChâu');
    expect(displaySmartLinkLabel('11111111-1111-4111-8111-111111111111', 'Khách hàng chưa đặt tên')).toBe(
      'Khách hàng chưa đặt tên',
    );
    expect(displaySmartLinkLabel('\u202E\u200E   ', 'Unnamed')).toBe('Unnamed');
  });

  it('extracts deterministic contiguous ILIKE search keywords from VI/EN meeting titles and preserves Vietnamese names', () => {
    expect(extractMeetingTitleSearchQuery('Họp trao đổi báo giá Công ty Minh Châu 25/12/2026')).toBe('Minh Châu');
    expect(extractMeetingTitleSearchQuery('Họp Công ty Cổ phần Thương mại Dịch vụ Minh Châu')).toBe('Minh Châu');
    expect(extractMeetingTitleSearchQuery('Họp Website Minh Châu 25/12/2026')).toBe('Minh Châu');
    expect(extractMeetingTitleSearchQuery('Họp Nam Việt 25/12/2026')).toBe('Nam Việt');
    expect(extractMeetingTitleSearchQuery('Họp triển khai - Công ty An Phát')).toBe('An Phát');
    expect(extractMeetingTitleSearchQuery('Họp với Nguyễn Văn Tuấn')).toBe('Nguyễn Văn Tuấn');
    expect(extractMeetingTitleSearchQuery('Họp với anh Thắng')).toBe('Thắng');
    expect(extractMeetingTitleSearchQuery('Họp với chị Lan')).toBe('Lan');
    expect(extractMeetingTitleSearchQuery('Họp với Thu')).toBe('Thu');
    expect(extractMeetingTitleSearchQuery('Họp với Quý')).toBe('Quý');
    expect(extractMeetingTitleSearchQuery('Họp với Công ty Minh Anh')).toBe('Minh Anh');
    expect(extractMeetingTitleSearchQuery('Weekly sync with Acme Corp 2026-12-25')).toBe('Acme');
    expect(extractMeetingTitleSearchQuery('Cuộc họp tuần Q4 12/2026')).toBeNull();
    expect(extractMeetingTitleSearchQuery('Họp tuần này')).toBeNull();
    expect(extractMeetingTitleSearchQuery('Weekly team sync review')).toBeNull();
    expect(extractMeetingTitleSearchQuery('   ')).toBeNull();
  });

  it('matches active and on-hold projects using Vietnamese diacritic folding (foldWord)', () => {
    const projects: ProjectSummary[] = [
      makeProject({ id: PROJECT_A, name: 'Đào tạo nhân sự mới', status: 'active' }),
      makeProject({ id: PROJECT_B, name: 'Website Minh Châu', status: 'on_hold' }),
      makeProject({ id: '33333333-3333-4333-8333-333333333333', name: 'Đào tạo nhân sự mới', status: 'done' }),
    ];
    const matches = matchProjectsByMeetingTitle('Hop dao tao nhan su moi Q4', projects, new Set());
    expect(matches).toHaveLength(1);
    expect(matches[0]?.targetId).toBe(PROJECT_A);
    expect(matches[0]?.kind).toBe('project');
    expect(matches[0]?.reason).toBe('title_match');

    // Already linked project is excluded
    const excluded = matchProjectsByMeetingTitle('Hop dao tao nhan su moi Q4', projects, new Set([PROJECT_A]));
    expect(excluded).toHaveLength(0);
  });

  it('scores party search results deterministically without confusing Vietnamese personal names', () => {
    const parties: PartyChoice[] = [
      { id: PARTY_A, name: 'Công ty TNHH Minh Châu', kind: 'organization', taxCode: '0101234567' },
      { id: PARTY_B, name: 'Công ty Cổ phần Hồng Hà', kind: 'organization', taxCode: null },
    ];
    const scored = scorePartySearchCandidates(
      'Hop bao gia Minh Chau Q4',
      'Minh Chau',
      parties,
      new Set(),
    );
    expect(scored).toHaveLength(1);
    expect(scored[0]?.targetId).toBe(PARTY_A);
    expect(scored[0]?.score).toBeGreaterThanOrEqual(80);

    // Must preserve Tuấn/Thắng/Lan/Thu/Quý and must NOT suggest "Nguyễn Văn An" for "Nguyễn Văn Tuấn".
    const people: PartyChoice[] = [
      { id: PARTY_A, name: 'Nguyễn Văn An', kind: 'person', taxCode: null },
      { id: PARTY_B, name: 'Nguyễn Văn Tuấn', kind: 'person', taxCode: null },
    ];
    const scoredPeople = scorePartySearchCandidates('Họp với Nguyễn Văn Tuấn', 'Nguyễn Văn Tuấn', people, new Set());
    expect(scoredPeople.map((p) => p.targetId)).toEqual([PARTY_B]);

    const shortNames: PartyChoice[] = [
      { id: 'p-lan', name: 'Lan', kind: 'person', taxCode: null },
      { id: 'p-thu', name: 'Thu', kind: 'person', taxCode: null },
      { id: 'p-quy', name: 'Quý', kind: 'person', taxCode: null },
      { id: 'p-thang', name: 'Thắng', kind: 'person', taxCode: null },
    ];
    expect(scorePartySearchCandidates('Họp với chị Lan', 'Lan', shortNames, new Set()).map((p) => p.targetId)).toEqual(['p-lan']);
    expect(scorePartySearchCandidates('Họp với Thu', 'Thu', shortNames, new Set()).map((p) => p.targetId)).toEqual(['p-thu']);
    expect(scorePartySearchCandidates('Họp với Quý', 'Quý', shortNames, new Set()).map((p) => p.targetId)).toEqual(['p-quy']);
    expect(scorePartySearchCandidates('Họp với anh Thắng', 'Thắng', shortNames, new Set()).map((p) => p.targetId)).toEqual(['p-thang']);
  });

  it('selects open deals of linked parties and boosts title-matching deals', () => {
    const deals: Deal[] = [
      makeDeal({ id: DEAL_A, title: 'Gói chuyển đổi số Apollo', stageKind: 'open' }),
      makeDeal({ id: DEAL_B, title: 'Hợp đồng bảo trì 2026', stageKind: 'open' }),
      makeDeal({ id: '22222222-2222-4222-8222-222222222223', title: 'Gói Apollo cũ', stageKind: 'won' }),
    ];
    const selected = selectDealsByLinkedParties('Họp triển khai Apollo', deals, new Set());
    expect(selected).toHaveLength(2);
    const apollo = selected.find((d) => d.targetId === DEAL_A);
    const maint = selected.find((d) => d.targetId === DEAL_B);
    expect(apollo?.reason).toBe('linked_party_title_match');
    expect(maint?.reason).toBe('linked_party_open_deal');
    expect((apollo?.score ?? 0) > (maint?.score ?? 0)).toBe(true);
  });

  it('merges, deduplicates, balances across missing kinds, and caps candidates to top 3', () => {
    const suggest: MeetingLinkSuggested = {
      tainted: true,
      ai: 'off',
      parties: [
        { partyId: PARTY_A, name: 'Minh Châu', mentions: 3, invited: true },
        { partyId: PARTY_B, name: 'Hoàng Long', mentions: 2, invited: false },
      ],
      deals: [
        { dealId: DEAL_A, title: 'Gói ERP Minh Châu', partyId: PARTY_A, partyName: 'Minh Châu', invited: true },
        { dealId: DEAL_B, title: 'Gói CRM Hoàng Long', partyId: PARTY_B, partyName: 'Hoàng Long', invited: false },
      ],
    };
    const projects: ProjectSummary[] = [
      makeProject({ id: PROJECT_A, name: 'Website Minh Châu', status: 'active' }),
    ];

    const candidates = buildSmartLinkCandidates({
      meetingTitle: 'Họp triển khai Website Minh Châu',
      links: [],
      suggest,
      projects,
      partySearchResults: [{ id: PARTY_A, name: 'Minh Châu', kind: 'organization', taxCode: null }],
      partySearchQuery: 'Minh Châu',
      modules: { crm: true, projects: true },
    });

    expect(candidates).toHaveLength(SMART_LINK_MAX_CANDIDATES);
    const kinds = new Set(candidates.map((c) => c.kind));
    expect(kinds).toEqual(new Set(['party', 'deal', 'project']));
  });

  it('returns zero candidates when party, deal, and project are all already linked', () => {
    const links: MeetingLink[] = [
      makeLink({ kind: 'party', targetId: PARTY_A }),
      makeLink({ id: '44444444-4444-4444-8444-444444444442', kind: 'deal', targetId: DEAL_A }),
      makeLink({ id: '44444444-4444-4444-8444-444444444443', kind: 'project', targetId: PROJECT_A }),
    ];
    const summary = analyzeLinkedEntities(links);
    expect(summary.hasMissingCoreLink).toBe(false);
    expect(
      buildSmartLinkCandidates({
        meetingTitle: 'Họp Website Minh Châu',
        links,
        projects: [makeProject({ id: PROJECT_B, name: 'Website Minh Châu' })],
        modules: { crm: true, projects: true },
      }),
    ).toHaveLength(0);
  });

  it('counts unlinked suggest entities accurately to gate fallback queries', () => {
    const linked = analyzeLinkedEntities([makeLink({ kind: 'party', targetId: PARTY_A })]);
    const suggest: MeetingLinkSuggested = {
      tainted: true,
      ai: 'off',
      parties: [{ partyId: PARTY_A, name: 'Minh Châu', mentions: 2, invited: true }],
      deals: [],
    };
    expect(countUnlinkedSuggestEntities(suggest, linked)).toEqual({ parties: 0, deals: 0 });
  });

  it('picks newest non-superseded quote across independent revision chains and latest minutes eSign envelope', () => {
    const superseded = makeQuote({
      id: 'q-1',
      number: 'BG-001',
      revision: 1,
      status: 'superseded',
      createdAt: '2026-12-10T03:00:00.000Z',
    });
    const oldDeclinedRev2 = makeQuote({
      id: 'q-2',
      number: 'BG-001',
      revision: 2,
      status: 'declined',
      createdAt: '2026-12-12T03:00:00.000Z',
      updatedAt: '2026-12-12T04:00:00.000Z',
    });
    const newerChainRev1 = makeQuote({
      id: 'q-3',
      number: 'BG-002',
      revision: 1,
      status: 'sent',
      createdAt: '2026-12-20T03:00:00.000Z',
      updatedAt: '2026-12-20T04:00:00.000Z',
    });
    expect(pickLatestQuoteSummary([superseded, oldDeclinedRev2, newerChainRev1])?.id).toBe('q-3');

    const envOld: SignEnvelopeBySourceItem = {
      sourceId: MEETING_ID,
      envelopeId: '66666666-6666-4666-8666-666666666661',
      title: 'Biên bản họp',
      status: 'voided',
      sealStatus: null,
      certificateCode: null,
      completedAt: null,
      signerCount: 2,
      signedCount: 0,
      createdAt: '2026-12-20T01:00:00.000Z',
      updatedAt: '2026-12-20T02:00:00.000Z',
    };
    const envNew: SignEnvelopeBySourceItem = {
      ...envOld,
      envelopeId: '66666666-6666-4666-8666-666666666662',
      status: 'in_progress',
      signedCount: 1,
      updatedAt: '2026-12-21T02:00:00.000Z',
    };
    expect(pickMeetingMinutesEnvelope([envOld, envNew], MEETING_ID)?.envelopeId).toBe(envNew.envelopeId);
  });

  it('counts open action items respecting ADR-0047 draft/published visibility', () => {
    const results = {
      published: { summary: 'Đã chốt kế hoạch' },
      items: [
        { id: '1', stage: 'published', status: 'suggested' },
        { id: '2', stage: 'draft', status: 'suggested' },
        { id: '3', stage: 'published', status: 'accepted' },
        { id: '4', stage: 'published', status: 'dismissed' },
      ],
    } as unknown as MeetingResults;

    expect(hasPublishedMeetingMinutes(results)).toBe(true);
    expect(countOpenActionItems(results, true)).toBe(2);
    expect(countOpenActionItems(results, false)).toBe(1);
  });

  it('provides clean VI and EN copy without em dashes or coworker chat buttons', () => {
    expect(resolveSmartLinkLocale('vi-VN')).toBe('vi');
    expect(resolveSmartLinkLocale('en-US')).toBe('en');

    for (const loc of ['vi', 'en'] as const) {
      const copy = getSmartLinkBridgeCopy(loc);
      const strings = [
        copy.bridgeTitle,
        copy.suggestTitle,
        copy.suggestHint,
        copy.suggestLinkNow,
        copy.suggestDismiss,
        copy.openActionsLabel(2),
        copy.suggestReasonInvitee,
        copy.suggestReasonMention(2),
        copy.suggestReasonTitleMatch,
        copy.suggestReasonLinkedPartyDeal,
        copy.suggestLinkedToast(copy.kindParty, 'ACME'),
      ];
      for (const s of strings) {
        expect(s).not.toContain('\u2014');
        expect(s).not.toMatch(/Hỏi\s+(?:Ly|Uy|Dy|My|Ty)/i);
      }
    }
  });
});
