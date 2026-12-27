// SPDX-License-Identifier: AGPL-3.0-only
// What the portal draft prompt sends is judged as it is SENT (#9110): the prompt's own cleaning deletes a control or format character, so a domain or a number that a deleted character splits is whole in the
// prompt. The facts are judged through the agent's own sent texts, summary then decisions then items, and what is held is not given to the model.
import { describe, expect, it } from 'vitest';
import type { MeetingPortalUpdateDraftFacts } from '@ludy/agent';
import { guardPortalDraftFacts, portalDraftHasNothingToSend } from '../src/meeting-portal-update-ai.ts';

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

describe('guardPortalDraftFacts', () => {
  it('holds a domain that a deleted control character splits (acme\\u0001.com reaches the model as acme.com)', () => {
    const out = guardPortalDraftFacts(
      facts({
        decisions: ['Chốt gói A', 'Xem bảng giá tại acme\u0001.com'],
        items: [item('Soạn hợp đồng'), item('Gửi lại congty\u200b.vn')],
      }),
    );
    expect(out.decisions).toEqual(['Chốt gói A']);
    expect(out.items.map((i) => i.title)).toEqual(['Soạn hợp đồng']);
  });

  it('holds the pieces of a number that a deleted character joins or that sit across two or more neighbours', () => {
    const joined = guardPortalDraftFacts(facts({ decisions: ['Chốt gói A', 'Gọi chị Lan 0901', '234\u0001 567 nếu cần', 'Giao 15 xe'] }));
    expect(joined.decisions).toEqual(['Chốt gói A', 'Giao 15 xe']);
    const soft = guardPortalDraftFacts(facts({ decisions: ['Chốt gói A', 'Gọi chị Lan 0901', '234\u00ad567 nếu cần', 'Giao 15 xe'] }));
    expect(soft.decisions).toEqual(['Chốt gói A', 'Giao 15 xe']);
    const fourPart = guardPortalDraftFacts(facts({ decisions: ['Chốt gói A', 'Gọi 09', '01', '23', '4567', 'Giao 15 xe'] }));
    expect(fourPart.decisions).toEqual(['Chốt gói A', 'Giao 15 xe']);
  });

  it('judges the summary, the decisions and the items as one sequence', () => {
    const fromSummary = guardPortalDraftFacts(facts({ summary: 'Họp xong. Gọi chị Lan 0901', decisions: ['234 567 nếu cần', 'Chốt bố cục'] }));
    expect(fromSummary.summary).toBe('');
    expect(fromSummary.decisions).toEqual(['Chốt bố cục']);
    const last = Array.from({ length: 9 }, (_, i) => `Quyết định số ${i + 1}.`);
    const toItem = guardPortalDraftFacts(
      facts({ decisions: [...last, 'Gọi chị Lan 0901'], items: [item('234 567 nếu cần'), item('Soạn hợp đồng')] }),
    );
    expect(toItem.decisions).toHaveLength(9);
    expect(toItem.items.map((i) => i.title)).toEqual(['Soạn hợp đồng']);
  });

  it('gives the model only what the prompt reads: no decision or item past its caps and no invisible-only entries', () => {
    const out = guardPortalDraftFacts(
      facts({
        decisions: Array.from({ length: 14 }, (_, i) => `Quyết định số ${i + 1}.`),
        items: Array.from({ length: 20 }, (_, i) => item(`Việc ${i + 1}`)),
      }),
    );
    expect(out.decisions).toHaveLength(10);
    expect(out.items).toHaveLength(15);

    const cleaned = guardPortalDraftFacts(
      facts({
        summary: '\u200b',
        decisions: ['\u200b', 'Chốt bố cục'],
        items: [item('\u200b', '2026-12-20'), item('Soạn hợp đồng')],
      }),
    );
    expect(cleaned.summary).toBe('');
    expect(cleaned.decisions).toEqual(['Chốt bố cục']);
    expect(cleaned.items).toEqual([item('Soạn hợp đồng')]);
  });

  it('keeps ordinary minutes as they are', () => {
    const input = facts({
      summary: 'Nhóm đã thống nhất giao diện.',
      decisions: ['Giao 15 xe ngày 20/10', 'Báo giá 120.000.000 đồng'],
      items: [item('Hoàn thiện màn hình thanh toán', '2026-12-18')],
    });
    expect(guardPortalDraftFacts(input)).toEqual(input);
  });
});

describe('portalDraftHasNothingToSend', () => {
  it('is empty when the summary, the decisions and the items are blank or made only of invisible characters', () => {
    expect(portalDraftHasNothingToSend(facts())).toBe(true);
    expect(
      portalDraftHasNothingToSend(
        facts({ summary: ' \u200b\u2060 ', decisions: ['\u200b', '\u0001\u00ad', '   '], items: [item('\u200b'), item('  ')] }),
      ),
    ).toBe(true);
  });

  it('is not empty when any text is left once the prompt has cleaned it', () => {
    expect(portalDraftHasNothingToSend(facts({ summary: 'Nhóm đã họp.' }))).toBe(false);
    expect(portalDraftHasNothingToSend(facts({ decisions: ['\u200b', 'Chốt bố cục'] }))).toBe(false);
    expect(portalDraftHasNothingToSend(facts({ items: [item('Soạn hợp đồng')] }))).toBe(false);
  });
});
