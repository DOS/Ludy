// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Post-Meeting Cross-App Ecosystem Hub deterministic signal detection,
// ADR-0047 visibility filtering, Unicode/money/date sanitization, and VI/EN copy parity (#12115).
import { describe, expect, it } from 'vitest';
import {
  CRM_ACTIVITY_NEXT_STEP_MAX,
  CRM_ACTIVITY_TITLE_MAX,
  QUOTE_TEXT_MAX,
  SIGN_STARTER_TEMPLATE_KINDS,
  type ActionItemView,
  type MeetingLink,
  type MeetingResults,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  buildContractCrmContacts,
  buildCrmCareActivityPrefill,
  buildDraftQuoteNotes,
  buildMeetingEcosystemHubModel,
  canWriteEcosystemHub,
  dueDateToIsoDatetime,
  extractLinkedTargets,
  matchStarterContractKind,
  normalizeDealAmountInput,
  normalizeIsoDay,
  normalizeIsoTimestamp,
  normalizeSignalCorpus,
  resolveCrmCarePartyOptions,
  safeReadInstalledModules,
  sanitizeEcosystemMultiline,
  sanitizeEcosystemText,
  selectVisibleMeetingEcosystemContext,
  type EcosystemHubModules,
} from '../src/lib/meeting-ecosystem-hub.ts';

const MEETING_ID = '00000000-0000-4000-8000-000000000010';
const USER_ID = '00000000-0000-4000-8000-000000000099';
const RESULT_ID_DRAFT = '66666666-6666-4666-8666-666666666661';
const RESULT_ID_PUB = '66666666-6666-4666-8666-666666666662';
const DEAL_ID = '11111111-1111-4111-8111-111111111111';
const PARTY_ID_1 = '22222222-2222-4222-8222-222222222222';
const PARTY_ID_2 = '33333333-3333-4333-8333-333333333333';
const PROJECT_ID = '44444444-4444-4444-8444-444444444444';
const TASK_ID_1 = '55555555-5555-4555-8555-555555555555';

const ALL_MODULES: EcosystemHubModules = { crm: true, sign: true, projects: true };

function makeItem(over: Partial<ActionItemView> = {}): ActionItemView {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    updatedAt: '2026-12-23T08:00:00.000Z',
    stage: 'published',
    status: 'suggested',
    title: 'Gui bao gia giai doan 1',
    who: 'Lan',
    whoUserId: null,
    when: 'Thu sau',
    whenDate: '2026-12-25',
    transcriptSeconds: 42,
    flags: [],
    tainted: false,
    taskId: null,
    positions: [],
    clean: true,
    suggestion: null,
    ...over,
  };
}

function makeLink(over: Partial<MeetingLink>): MeetingLink {
  return {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
    meetingId: MEETING_ID,
    kind: 'party',
    targetId: PARTY_ID_1,
    label: 'Cong ty Minh Anh',
    createdBy: USER_ID,
    createdAt: '2026-12-23T08:00:00.000Z',
    ...over,
  };
}

function makeResults(over: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_ID,
    isRecorder: true,
    draft: null,
    published: null,
    items: [],
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    ...over,
  };
}

function flattenMessageLeafStrings(obj: unknown, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out[key] = v;
    } else if (v && typeof v === 'object') {
      Object.assign(out, flattenMessageLeafStrings(v, key));
    }
  }
  return out;
}

describe('meeting-ecosystem-hub pure helpers (#12115)', () => {
  describe('safeReadInstalledModules & canWriteEcosystemHub', () => {
    it('reads crm, sign, and projects flags safely and returns all false on throws or invalid data', () => {
      expect(safeReadInstalledModules(() => ['kernel', 'meetings', 'crm', 'sign', 'projects'])).toEqual({
        crm: true,
        sign: true,
        projects: true,
      });
      expect(safeReadInstalledModules(() => ['kernel', 'meetings', 'sign'])).toEqual({
        crm: false,
        sign: true,
        projects: false,
      });
      expect(
        safeReadInstalledModules(() => {
          throw new Error('config not bootstrapped');
        }),
      ).toEqual({ crm: false, sign: false, projects: false });
      expect(safeReadInstalledModules(() => null as unknown as readonly string[])).toEqual({
        crm: false,
        sign: false,
        projects: false,
      });
    });

    it('allows owner/admin/member writes and blocks viewer or missing role', () => {
      expect(canWriteEcosystemHub('owner')).toBe(true);
      expect(canWriteEcosystemHub('admin')).toBe(true);
      expect(canWriteEcosystemHub('member')).toBe(true);
      expect(canWriteEcosystemHub('viewer')).toBe(false);
      expect(canWriteEcosystemHub('')).toBe(false);
      expect(canWriteEcosystemHub('   ')).toBe(false);
      expect(canWriteEcosystemHub(null)).toBe(false);
      expect(canWriteEcosystemHub(undefined)).toBe(false);
    });
  });

  describe('ADR-0047 reader-scoped visibility', () => {
    const draftAndPublishedResults = makeResults({
      draft: {
        id: RESULT_ID_DRAFT,
        feature: 'meetings.summary',
        stage: 'draft',
        summary: 'Ban nhap bi mat: can bao gia va ky NDA ngay',
        decisions: ['Chot chiet khau 15%'],
        tainted: false,
        updatedAt: '2026-12-23T09:00:00.000Z',
      },
      published: null,
      items: [
        makeItem({
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
          stage: 'draft',
          status: 'suggested',
          title: 'Viec nhap chua duyet',
        }),
        makeItem({
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
          stage: 'draft',
          status: 'accepted',
          taskId: TASK_ID_1,
          title: 'Viec nhap da nhan',
        }),
        makeItem({
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
          stage: 'published',
          status: 'suggested',
          title: 'Viec da cong bo',
        }),
        makeItem({
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4',
          stage: 'published',
          status: 'dismissed',
          title: 'Viec da bo qua',
        }),
      ],
    });

    it('never exposes unpublished draft summary, decisions, or draft action items to non-recorders', () => {
      const ctx = selectVisibleMeetingEcosystemContext(draftAndPublishedResults, false);
      expect(ctx.summary).toBe('');
      expect(ctx.decisions).toEqual([]);
      expect(ctx.allVisibleActionItems.map((i) => i.id)).toEqual(['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3']);
      expect(ctx.syncableActionItems.map((i) => i.id)).toEqual(['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3']);
    });

    it('exposes draft summary to recorder but excludes unaccepted draft suggestions from project sync list', () => {
      const ctx = selectVisibleMeetingEcosystemContext(draftAndPublishedResults, true);
      expect(ctx.summary).toContain('Ban nhap bi mat');
      expect(ctx.decisions).toEqual(['Chot chiet khau 15%']);
      expect(ctx.allVisibleActionItems.map((i) => i.id)).toEqual([
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
      ]);
      // Only accepted draft or published items can sync onto a shared Project Board.
      expect(ctx.syncableActionItems.map((i) => i.id)).toEqual([
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
      ]);
    });

    it('prevents non-recorders from receiving signal recommendations derived from hidden draft text', () => {
      const model = buildMeetingEcosystemHubModel({
        title: 'Cuoc hop tuan',
        results: draftAndPublishedResults,
        links: [makeLink({ kind: 'deal', targetId: DEAL_ID, label: 'Deal A' })],
        isRecorder: false,
        role: 'member',
        modules: ALL_MODULES,
      });

      const quoteCard = model.cards.find((c) => c.id === 'quote');
      const contractCard = model.cards.find((c) => c.id === 'contract');
      expect(quoteCard?.recommended).toBe(false);
      expect(contractCard?.recommended).toBe(false);
      expect(model.contractSignalMatched).toBe(false);
      expect(model.publishedQuoteNotesSuggestion).toBe('');
    });

    it('never leaks unpublished recorder draft text into publishedQuoteNotesSuggestion or crmCarePrefill', () => {
      const recorderModel = buildMeetingEcosystemHubModel({
        title: 'Họp nội bộ báo giá',
        results: draftAndPublishedResults,
        links: [makeLink({ kind: 'deal', targetId: DEAL_ID, label: 'Deal A' })],
        isRecorder: true,
        role: 'owner',
        modules: ALL_MODULES,
      });
      // Even the recorder must not get private draft text suggested for customer-facing quote notes or CRM timelines.
      expect(recorderModel.publishedQuoteNotesSuggestion).toBe('');
      expect(recorderModel.crmCarePrefill.summary).toBe('');
      expect(recorderModel.crmCarePrefill.nextStepText).toBe('Viec da cong bo');
    });
  });

  describe('normalizeSignalCorpus & matchStarterContractKind', () => {
    it('normalizes Vietnamese diacritics including d-stroke into lowercase ASCII', () => {
      expect(normalizeSignalCorpus('Đàm phán Hợp đồng Dịch vụ & Báo giá')).toBe('dam phan hop dong dich vu & bao gia');
    });

    it.each([
      ['Biên bản nghiệm thu và thanh lý hợp đồng đợt cuối', 'combined_acceptance_liquidation'],
      ['Prepare combined acceptance and liquidation minutes', 'combined_acceptance_liquidation'],
      ['Biên bản thanh lý hợp đồng năm 2026', 'liquidation_minutes'],
      ['Prepare contract termination and settlement minutes', 'liquidation_minutes'],
      ['Ký biên bản nghiệm thu và bàn giao giai đoạn 1', 'acceptance_minutes'],
      ['Final handover sign-off for Q4 milestone', 'acceptance_minutes'],
      ['Gửi thỏa thuận bảo mật NDA trước khi chia sẻ tài liệu', 'nda_mutual'],
      ['Sign mutual non-disclosure agreement', 'nda_mutual'],
      ['Ký hợp đồng cộng tác viên thiết kế (CTV)', 'freelancer_contract'],
      ['Draft independent contractor agreement for designer', 'freelancer_contract'],
      ['Thương lượng thuê văn phòng và thuê mặt bằng Quận 1', 'office_house_lease'],
      ['Review office lease terms for new branch', 'office_house_lease'],
      ['Ký hợp đồng mua bán hàng hóa và thiết bị văn phòng', 'goods_purchase'],
      ['Draft goods purchase agreement for Q2 order', 'goods_purchase'],
      ['Thỏa thuận hợp tác kinh doanh và hợp đồng đại lý phân phối', 'business_cooperation'],
      ['Review business cooperation agency agreement', 'business_cooperation'],
      ['Soạn hợp đồng dịch vụ triển khai ERP', 'service_agreement'],
      ['Send SOW and e-sign contract to client', 'service_agreement'],
    ] as const)('maps %s to starter contract kind %s', (text, expectedKind) => {
      const match = matchStarterContractKind(text);
      expect(match.matched).toBe(true);
      expect(match.kind).toBe(expectedKind);
      expect(match.hits.length).toBeGreaterThan(0);
    });

    it('prioritizes specific starter contracts over generic hop dong keyword and avoids false office_house_lease match on thue nha thau', () => {
      expect(matchStarterContractKind('Chốt hợp đồng thỏa thuận bảo mật').kind).toBe('nda_mutual');
      expect(matchStarterContractKind('Chốt thanh lý hợp đồng dịch vụ').kind).toBe('liquidation_minutes');
      expect(matchStarterContractKind('Nghiệm thu hợp đồng đợt 2').kind).toBe('acceptance_minutes');
      expect(matchStarterContractKind('Biên bản nghiệm thu & thanh lý hợp đồng dịch vụ').kind).toBe(
        'combined_acceptance_liquidation',
      );
      // "thuế nhà thầu" (foreign contractor tax) must NOT mis-match "thuê nhà" (office_house_lease).
      expect(matchStarterContractKind('Hợp đồng dịch vụ, thuế nhà thầu nước ngoài').kind).toBe('service_agreement');
      expect(matchStarterContractKind('Thương lượng thuê nhà làm văn phòng chi nhánh').kind).toBe('office_house_lease');
    });

    it('falls back to service_agreement with matched=false when no contract signal is present', () => {
      expect(matchStarterContractKind('Họp giao ban nội bộ thứ Hai')).toEqual({
        kind: 'service_agreement',
        matched: false,
        hits: [],
      });
    });
  });

  describe('buildMeetingEcosystemHubModel gating and ranking', () => {
    it('hides the hub completely for viewer role', () => {
      const model = buildMeetingEcosystemHubModel({
        title: 'Chốt báo giá và ký NDA triển khai dự án',
        results: makeResults(),
        links: [
          makeLink({ kind: 'deal', targetId: DEAL_ID, label: 'Deal A' }),
          makeLink({ kind: 'project', targetId: PROJECT_ID, label: 'Project X' }),
        ],
        isRecorder: true,
        role: 'viewer',
        modules: ALL_MODULES,
      });
      expect(model.canWrite).toBe(false);
      expect(model.isEmpty).toBe(true);
      expect(model.cards).toEqual([]);
    });

    it('respects installed module toggles cleanly', () => {
      const links = [
        makeLink({ kind: 'deal', targetId: DEAL_ID, label: 'Deal A' }),
        makeLink({ kind: 'project', targetId: PROJECT_ID, label: 'Project X' }),
      ];

      const onlySign = buildMeetingEcosystemHubModel({
        title: 'Ký NDA',
        results: makeResults(),
        links,
        isRecorder: true,
        role: 'member',
        modules: { crm: false, sign: true, projects: false },
      });
      expect(onlySign.cards.map((c) => c.id)).toEqual(['contract']);

      const onlyProjects = buildMeetingEcosystemHubModel({
        title: 'Triển khai dự án',
        results: makeResults(),
        links,
        isRecorder: true,
        role: 'member',
        modules: { crm: false, sign: false, projects: true },
      });
      expect(onlyProjects.cards.map((c) => c.id)).toEqual(['project_tasks']);

      const none = buildMeetingEcosystemHubModel({
        title: 'Chốt báo giá và ký NDA',
        results: makeResults(),
        links,
        isRecorder: true,
        role: 'owner',
        modules: { crm: false, sign: false, projects: false },
      });
      expect(none.isEmpty).toBe(true);
      expect(none.cards).toEqual([]);
    });

    it('sorts recommended cards first while preserving deterministic canonical order within tiers', () => {
      const model = buildMeetingEcosystemHubModel({
        title: 'Họp định kỳ',
        results: makeResults({
          published: {
            id: RESULT_ID_PUB,
            feature: 'meetings.summary',
            stage: 'published',
            summary: 'Khách hàng yêu cầu chăm sóc và theo dõi tiến độ dự án.',
            decisions: [],
            tainted: false,
            updatedAt: '2026-12-23T09:00:00.000Z',
          },
          items: [makeItem({ stage: 'published', status: 'suggested', title: 'Kiểm tra tiến độ tuần 1' })],
        }),
        links: [
          makeLink({ kind: 'deal', targetId: DEAL_ID, label: 'Deal A' }),
          makeLink({ kind: 'project', targetId: PROJECT_ID, label: 'Project X' }),
        ],
        isRecorder: true,
        role: 'member',
        modules: ALL_MODULES,
      });

      // project_tasks & crm_care are recommended; quote & contract are not recommended.
      expect(model.cards.map((c) => [c.id, c.recommended])).toEqual([
        ['project_tasks', true],
        ['crm_care', true],
        ['quote', false],
        ['contract', false],
      ]);
    });

    it('shows contract card when sign is installed and contract signal is detected even with zero links', () => {
      const model = buildMeetingEcosystemHubModel({
        title: 'Họp ký thỏa thuận bảo mật NDA',
        results: makeResults(),
        links: [],
        isRecorder: true,
        role: 'member',
        modules: ALL_MODULES,
      });

      expect(model.cards.map((c) => c.id)).toEqual(['contract']);
      expect(model.matchedContractKind).toBe('nda_mutual');
      expect(model.contractSignalMatched).toBe(true);
    });

    it('deduplicates repeated party links in extractLinkedTargets', () => {
      const targets = extractLinkedTargets([
        makeLink({ id: 'l1', kind: 'party', targetId: PARTY_ID_1, label: 'Minh Anh' }),
        makeLink({ id: 'l2', kind: 'party', targetId: PARTY_ID_1, label: 'Minh Anh duplicate' }),
        makeLink({ id: 'l3', kind: 'party', targetId: PARTY_ID_2, label: 'Binh Minh' }),
      ]);
      expect(targets.parties.map((p) => p.targetId)).toEqual([PARTY_ID_1, PARTY_ID_2]);
    });
  });

  describe('Unicode sanitization, money strings, dates, and payload builders', () => {
    it('strips NUL, BiDi overrides, C0 controls, and keeps emoji intact when slicing by code points', () => {
      const dirty = 'Báo giá\u0000 \u202Eẩn\u202C\t\nkhách hàng \u0007😀🎉';
      expect(sanitizeEcosystemText(dirty)).toBe('Báo giá ẩn khách hàng 😀🎉');
      // Slicing must not produce lone surrogates.
      const sliced = sanitizeEcosystemText('A😀B', 3);
      expect(sliced).toBe('A😀');
      expect(sanitizeEcosystemText('\uFE0F\u200B')).toBe('');
    });

    it('preserves intentional newlines in multiline sanitization while removing unsafe chars', () => {
      const dirty = 'Dòng 1\u202E\r\n\u0000\n   \nDòng 2\u0007';
      expect(sanitizeEcosystemMultiline(dirty)).toBe('Dòng 1\nDòng 2');
    });

    it('validates and normalizes Vietnamese and English decimal deal amounts without floating-point coercion', () => {
      expect(normalizeDealAmountInput('')).toBe('0');
      expect(normalizeDealAmountInput('   ')).toBe('0');
      expect(normalizeDealAmountInput('15000000')).toBe('15000000');
      expect(normalizeDealAmountInput('15.000.000')).toBe('15000000');
      expect(normalizeDealAmountInput('1500,50')).toBe('1500.50');
      expect(normalizeDealAmountInput('1.234,50')).toBe('1234.50');
      expect(normalizeDealAmountInput('15,000,000.50')).toBe('15000000.50');
      expect(normalizeDealAmountInput('15 000 000')).toBe('15000000');
      expect(normalizeDealAmountInput('-100')).toBeNull();
      expect(normalizeDealAmountInput('12.3456')).toBeNull();
      expect(normalizeDealAmountInput('1.234,567')).toBeNull();
      expect(normalizeDealAmountInput('1e6')).toBeNull();
      expect(normalizeDealAmountInput('abc')).toBeNull();
      expect(normalizeDealAmountInput('1234567890123456789')).toBeNull();
    });

    it('validates ISO calendar dates and timestamps', () => {
      expect(normalizeIsoDay('2026-12-25')).toBe('2026-12-25');
      expect(normalizeIsoDay('2026-02-30')).toBeNull();
      expect(normalizeIsoTimestamp('2026-12-20T03:00:00+07:00')).toBe('2026-12-19T20:00:00.000Z');
      expect(normalizeIsoTimestamp('2026-12-20T03:00:00.000Z')).toBe('2026-12-20T03:00:00.000Z');
      expect(normalizeIsoTimestamp('2026-12-20T03:00:00.123456Z')).toBe('2026-12-20T03:00:00.123Z');
      expect(normalizeIsoTimestamp('not-a-timestamp')).toBeUndefined();
      expect(normalizeIsoTimestamp('')).toBeUndefined();
      expect(normalizeIsoTimestamp(null)).toBeUndefined();
      expect(dueDateToIsoDatetime('2026-12-25')).toBe('2026-12-25T10:00:00.000Z');
      expect(dueDateToIsoDatetime('2026-02-30')).toBeUndefined();
      expect(dueDateToIsoDatetime('2026-13-01')).toBeUndefined();
      expect(dueDateToIsoDatetime('25/12/2026')).toBeUndefined();
      expect(dueDateToIsoDatetime('')).toBeUndefined();
      expect(dueDateToIsoDatetime(null)).toBeUndefined();
    });

    it('builds bounded published-only quote note suggestions and CRM care prefills with sanitized text', () => {
      const longTitle = 'T'.repeat(CRM_ACTIVITY_TITLE_MAX + 50);
      const longNextStep = 'N'.repeat(CRM_ACTIVITY_NEXT_STEP_MAX + 50);
      const prefill = buildCrmCareActivityPrefill({
        title: `${longTitle}\u202E`,
        summary: 'Tóm tắt\u0000 cuộc họp',
        decisions: ['Chốt gói tiêu chuẩn'],
        actionItems: [
          makeItem({ status: 'dismissed', title: 'Bỏ qua' }),
          makeItem({ status: 'suggested', title: longNextStep, whenDate: '2026-02-30' }),
        ],
      });
      expect(prefill.title.length).toBeLessThanOrEqual(CRM_ACTIVITY_TITLE_MAX);
      expect(prefill.title).not.toContain('\u202E');
      expect(prefill.summary).toBe('Tóm tắt cuộc họp\n- Chốt gói tiêu chuẩn');
      expect(prefill.nextStepText.length).toBeLessThanOrEqual(CRM_ACTIVITY_NEXT_STEP_MAX);
      // Impossible calendar date must not leak into nextStepDueOn.
      expect(prefill.nextStepDueOn).toBe('');

      const notes = buildDraftQuoteNotes({
        publishedSummary: 'S'.repeat(QUOTE_TEXT_MAX + 200),
        publishedDecisions: ['Giảm 5%'],
      });
      expect(notes.length).toBeLessThanOrEqual(QUOTE_TEXT_MAX);

      const partyOptions = resolveCrmCarePartyOptions({
        dealParty: { id: PARTY_ID_2, name: 'Khach Deal B' },
        linkedParties: [
          makeLink({ kind: 'party', targetId: PARTY_ID_1, label: 'Khach Link A' }),
          makeLink({ kind: 'party', targetId: PARTY_ID_2, label: 'Khach Deal B duplicate' }),
        ],
        fallbackLabel: 'Chua dat ten',
      });
      expect(partyOptions).toEqual([
        { id: PARTY_ID_2, label: 'Khach Deal B' },
        { id: PARTY_ID_1, label: 'Khach Link A' },
      ]);
    });

    it('merges linked parties, lazy CRM search enrichment, and deal party without duplicates', () => {
      const contacts = buildContractCrmContacts({
        linkedParties: [makeLink({ kind: 'party', targetId: PARTY_ID_1, label: 'Cong ty A' })],
        searchedParties: [
          { id: PARTY_ID_1, name: 'Cong ty TNHH A', kind: 'organization', taxCode: '0312345678' },
          { id: PARTY_ID_2, name: 'Cong ty B', kind: 'organization', taxCode: null },
        ],
        dealParty: { id: PARTY_ID_2, name: 'Cong ty B' },
        fallbackLabel: 'Chua dat ten',
      });
      expect(contacts).toEqual([
        { id: PARTY_ID_1, name: 'Cong ty TNHH A', kind: 'organization', taxCode: '0312345678' },
        { id: PARTY_ID_2, name: 'Cong ty B', kind: 'organization' },
      ]);
    });
  });

  describe('VI/EN i18n parity & copy guardrails', () => {
    it('maintains 1:1 key parity between vi and en under meetings.ecosystemHub with zero em dashes or coworker chat triggers', () => {
      const viFlat = flattenMessageLeafStrings(viMessages.meetings.ecosystemHub);
      const enFlat = flattenMessageLeafStrings(en.meetings.ecosystemHub);

      expect(Object.keys(viFlat).sort()).toEqual(Object.keys(enFlat).sort());
      expect(Object.keys(viFlat).length).toBeGreaterThan(20);
      expect(Object.keys(viMessages.meetings.ecosystemHub.contract.kinds).sort()).toEqual(
        [...SIGN_STARTER_TEMPLATE_KINDS].sort(),
      );
      expect(Object.keys(en.meetings.ecosystemHub.contract.kinds).sort()).toEqual(
        [...SIGN_STARTER_TEMPLATE_KINDS].sort(),
      );

      for (const [key, val] of Object.entries(viFlat)) {
        expect(val.trim().length, `vi key ${key} must be non-empty`).toBeGreaterThan(0);
        expect(val, `vi key ${key} must not contain em dash`).not.toContain('\u2014');
        expect(val.length, `vi key ${key} must stay <= 140 chars`).toBeLessThanOrEqual(140);
        expect(val, `vi key ${key} must not name app coworkers`).not.toMatch(/\b(Vy|Ly|Uy|Dy|My|Ty|Hy)\b/);
      }

      for (const [key, val] of Object.entries(enFlat)) {
        expect(val.trim().length, `en key ${key} must be non-empty`).toBeGreaterThan(0);
        expect(val, `en key ${key} must not contain em dash`).not.toContain('\u2014');
        expect(val, `en key ${key} must not name app coworkers`).not.toMatch(/\b(Vy|Ly|Uy|Dy|My|Ty|Hy)\b/);
      }
    });
  });
});
