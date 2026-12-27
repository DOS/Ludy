// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for portal update AI prompt-level sent-sequence guarding and pre-spend empty gating (#9110).
// Self-contained: imports only vitest, @ludy/agent types, @ludy/kernel-contract types, and the code under test.
import { describe, expect, it } from 'vitest';
import type { MeetingPortalUpdateDraftFacts } from '@ludy/agent';
import type { MeetingPortalUpdateSource } from '@ludy/kernel-contract';
import {
  draftMeetingPortalUpdateWithVy,
  guardPortalDraftFacts,
  meetingPortalUpdateAi,
  portalDraftHasNothingToSend,
} from '../../src/meeting-portal-update-ai.ts';

const facts = (over: Partial<MeetingPortalUpdateDraftFacts> = {}): MeetingPortalUpdateDraftFacts => ({
  language: 'vi',
  projectName: 'Dự án A',
  portalLabel: 'Cổng khách',
  meetingTitle: 'Họp tuần',
  meetingDate: '2026-12-15',
  summary: '',
  decisions: [],
  items: [],
  ...over,
});
const item = (title: string, whenDate: string | null = null) => ({ title, whenDate });

describe('meeting-portal-update-ai sent-sequence security invariants (#9110)', () => {
  it('holds control-char and format-char deletion splits across summary, decisions, and items', () => {
    const out = guardPortalDraftFacts(
      facts({
        summary: 'Họp xong. Gọi chị Lan 0901',
        decisions: ['234\u0001 567 nếu cần', 'Chốt gói A', 'Xem bảng giá tại acme\u0001.com'],
        items: [item('Soạn hợp đồng'), item('Gửi lại congty\u200b.vn')],
      }),
    );
    expect(out.summary).toBe('');
    expect(out.decisions).toEqual(['Chốt gói A']);
    expect(out.items.map((i) => i.title)).toEqual(['Soạn hợp đồng']);
  });

  it('holds 4+-fact splits and deep nested pairs fail-closed', () => {
    const fourPart = guardPortalDraftFacts(
      facts({
        decisions: ['Chốt gói A', 'Gọi 09', '01'],
        items: [item('23'), item('4567'), item('Soạn hợp đồng')],
      }),
    );
    expect(fourPart.decisions).toEqual(['Chốt gói A']);
    expect(fourPart.items.map((i) => i.title)).toEqual(['Soạn hợp đồng']);

    const deep = guardPortalDraftFacts(
      facts({
        decisions: Array.from({ length: 10 }, () => 'Gọi 0901.'),
        items: Array.from({ length: 10 }, () => item('234.567 nhé')),
      }),
    );
    expect(deep.decisions).toEqual([]);
    expect(deep.items).toEqual([]);
  });

  it('holds split contacts across adjacent action items when the preceding item carries a whenDate', () => {
    const datedPhone = guardPortalDraftFacts(
      facts({
        items: [item('Gọi 0901', '2026-12-20'), item('234 567', null), item('Soạn hợp đồng', '2026-12-22')],
      }),
    );
    expect(datedPhone.items).toEqual([item('Soạn hợp đồng', '2026-12-22')]);

    const datedControlDomain = guardPortalDraftFacts(
      facts({
        items: [item('Xem acme', '2026-12-20'), item('.v\u0001n/gia-noi-bo', null), item('Gửi biên bản', null)],
      }),
    );
    expect(datedControlDomain.items).toEqual([item('Gửi biên bản', null)]);

    // Cascading convergence: removing an inner held item brings outer dated contact halves together on round 2.
    const cascading = guardPortalDraftFacts(
      facts({
        items: [
          item('Gọi 0901', '2026-12-20'),
          item('Xem acme\u0001.com', '2026-12-21'),
          item('234 567', null),
          item('Hoàn tất nghiệm thu', '2026-12-25'),
        ],
      }),
    );
    expect(cascading.items).toEqual([item('Hoàn tất nghiệm thu', '2026-12-25')]);
  });

  it('returns empty BEFORE taking a budget ticket or invoking the model when all facts are invisible-only or held', async () => {
    expect(
      portalDraftHasNothingToSend(
        facts({
          summary: ' \u200b\u2060 ',
          decisions: ['\u200b', '\u0001\u00ad', '   '],
          items: [item('\u200b'), item('  ')],
        }),
      ),
    ).toBe(true);

    let budgetTakes = 0;
    let modelCalls = 0;
    const ai = meetingPortalUpdateAi(
      {
        meetingPortalUpdateDraft: async () => {
          modelCalls += 1;
          return { kind: 'ok', title: 'Should not run', bodyMd: '- Should not run' };
        },
      },
      {
        take: () => {
          budgetTakes += 1;
          return { allowed: true, release: () => undefined, refund: () => undefined };
        },
      },
    );

    const baseSource = (minutes: NonNullable<MeetingPortalUpdateSource['minutes']>): MeetingPortalUpdateSource => ({
      meetingId: '00000000-0000-4000-8000-000000000001',
      hasPublishedMinutes: true,
      projects: [
        {
          projectId: '00000000-0000-4000-8000-000000000002',
          projectName: 'Dự án A',
          links: [{ portalLinkId: '00000000-0000-4000-8000-000000000003', label: 'Cổng khách' }],
        },
      ],
      defaultDraft: null,
      ai: { enabled: true, reason: null, estimate: null },
      minutes,
    });

    const invisibleOnly = await draftMeetingPortalUpdateWithVy(
      ai,
      '00000000-0000-4000-8000-0000000000aa',
      '00000000-0000-4000-8000-0000000000bb',
      baseSource({
        title: 'Họp tuần',
        date: '2026-12-15',
        language: 'vi',
        summary: '\u200b\u0001',
        decisions: ['\u200b\u00ad'],
        items: [{ id: '00000000-0000-4000-8000-000000000010', title: '\u200b', whenDate: null }],
      }),
    );
    expect(invisibleOnly).toEqual({ ai: 'empty', title: null, bodyMd: null, tainted: true });

    const splitHeld = await draftMeetingPortalUpdateWithVy(
      ai,
      '00000000-0000-4000-8000-0000000000aa',
      '00000000-0000-4000-8000-0000000000bb',
      baseSource({
        title: 'Họp tuần',
        date: '2026-12-15',
        language: 'vi',
        summary: 'Gọi 0901',
        decisions: ['234\u0001 567'],
        items: [],
      }),
    );
    expect(splitHeld).toEqual({ ai: 'empty', title: null, bodyMd: null, tainted: true });

    const datedDomainSplit = await draftMeetingPortalUpdateWithVy(
      ai,
      '00000000-0000-4000-8000-0000000000aa',
      '00000000-0000-4000-8000-0000000000bb',
      baseSource({
        title: 'Họp tuần',
        date: '2026-12-15',
        language: 'vi',
        summary: '',
        decisions: [],
        items: [
          { id: '00000000-0000-4000-8000-000000000011', title: 'Xem acme', whenDate: '2026-12-20' },
          { id: '00000000-0000-4000-8000-000000000012', title: '.v\u0001n/gia-noi-bo', whenDate: null },
        ],
      }),
    );
    expect(datedDomainSplit).toEqual({ ai: 'empty', title: null, bodyMd: null, tainted: true });
    expect(budgetTakes).toBe(0);
    expect(modelCalls).toBe(0);
  });
});
