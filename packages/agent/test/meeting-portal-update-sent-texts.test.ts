// SPDX-License-Identifier: AGPL-3.0-only
// The texts of the minutes exactly as the portal draft prompt gives them to the model (#9110): the prompt is built from them, so a caller that judges what is sent judges the same texts. A control or format
// character is DELETED (not turned into a space), a fence run is broken up, `<` and `>` are escaped, the caps are the prompt's.
import { describe, expect, it } from 'vitest';
import {
  MEETING_PORTAL_DRAFT_DECISIONS_MAX,
  MEETING_PORTAL_DRAFT_ITEMS_MAX,
  meetingPortalUpdateDraftPrompt,
  meetingPortalUpdateSentTexts,
  type MeetingPortalUpdateDraftFacts,
} from '../src/meeting-portal-update.ts';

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

describe('meetingPortalUpdateSentTexts', () => {
  it('deletes a control or format character, so a split the prompt joins is joined here too', () => {
    const sent = meetingPortalUpdateSentTexts(
      facts({
        summary: 'Tóm\u200b tắt\r\nxem acme\u0001.com',
        decisions: ['Xem bảng giá tại acme\u0001.com', '234\u00ad567 nếu cần'],
        items: [{ title: 'Gọi\u0001 0901', whenDate: '2026-12-18' }],
      }),
    );
    expect(sent.decisions).toEqual(['Xem bảng giá tại acme.com', '234567 nếu cần']);
    expect(sent.items).toEqual(['Gọi 0901 (target_date=2026-12-18)']);
    expect(sent.itemTitles).toEqual(['Gọi 0901']);
    expect(sent.summary).toBe('Tóm tắt\nxem acme.com');
  });

  it('escapes the markup of the block and keeps a blank text aligned as an empty string', () => {
    const sent = meetingPortalUpdateSentTexts(
      facts({
        decisions: ['', 'a < b >>> c'],
        items: [
          { title: '   ', whenDate: null },
          { title: 'Soạn <hợp đồng>', whenDate: '2026-12-20' },
        ],
      }),
    );
    expect(sent.decisions).toEqual(['', 'a &lt; b &gt; &gt; &gt; c']);
    expect(sent.items).toEqual(['', 'Soạn &lt;hợp đồng&gt; (target_date=2026-12-20)']);
    expect(sent.itemTitles).toEqual(['', 'Soạn &lt;hợp đồng&gt;']);
  });

  it('reads at most what the prompt reads, and the prompt gives exactly these texts', () => {
    const decisions = Array.from({ length: MEETING_PORTAL_DRAFT_DECISIONS_MAX + 3 }, (_, i) => `Quyết định số ${i + 1}`);
    const items = Array.from({ length: MEETING_PORTAL_DRAFT_ITEMS_MAX + 3 }, (_, i) => ({
      title: `Việc ${i + 1}`,
      whenDate: i === 0 ? '2026-12-18' : null,
    }));
    const input = facts({ summary: 'Nhóm đã họp.', decisions, items });
    const sent = meetingPortalUpdateSentTexts(input);
    expect(sent.decisions).toHaveLength(MEETING_PORTAL_DRAFT_DECISIONS_MAX);
    expect(sent.items).toHaveLength(MEETING_PORTAL_DRAFT_ITEMS_MAX);
    const { prompt } = meetingPortalUpdateDraftPrompt(input, 'n1');
    expect(prompt).toContain(`<summary-n1>\n${sent.summary}\n</summary-n1>`);
    expect(prompt).toContain(`<decisions-n1>\n${sent.decisions.map((d) => `- ${d}`).join('\n')}\n</decisions-n1>`);
    expect(prompt).toContain(`<items-n1>\n${sent.items.map((i) => `- ${i}`).join('\n')}\n</items-n1>`);
    expect(prompt).not.toContain(`Quyết định số ${MEETING_PORTAL_DRAFT_DECISIONS_MAX + 1}`);
  });

  it('leaves out blank and invisible-only summary, decisions, and items from the prompt', () => {
    const { prompt } = meetingPortalUpdateDraftPrompt(
      facts({ summary: '\u200b', decisions: ['', '\u200b', 'Chốt bố cục'], items: [{ title: '', whenDate: null }] }),
      'n2',
    );
    expect(prompt).toContain('<decisions-n2>\n- Chốt bố cục\n</decisions-n2>');
    expect(prompt).toContain('<items-n2>\n(none)\n</items-n2>');
    expect(prompt).toContain('<summary-n2>\n(none)\n</summary-n2>');
  });
});
