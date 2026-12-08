// SPDX-License-Identifier: AGPL-3.0-only
// The default draft of a client portal update made from published minutes with the AI off (#7194): the free-text summary is not copied in, a decision or an item that holds an amount or a way to reach someone
// is left out and counted, and the plain lines the team agreed on are kept.
import { describe, expect, it } from 'vitest';
import { buildDeterministicPortalUpdateDraft } from '../src/meeting-portal-update.ts';

const base = { language: 'vi' as const, meetingTitle: 'Nghiệm thu tuần 1', meetingDate: '2026-10-15', summary: '', decisions: [] as string[], items: [] as { title: string; whenDate: string | null }[] };

describe('buildDeterministicPortalUpdateDraft (#7194)', () => {
  it('does not copy the free-text summary into the customer text, and says it was left out', () => {
    const draft = buildDeterministicPortalUpdateDraft({
      ...base,
      summary: 'Giảm giá 10% cho khách B vì họ đặt nhiều.',
      decisions: ['Chốt bố cục trang chủ'],
      items: [{ title: 'Hoàn thiện màn hình thanh toán', whenDate: '2026-10-20' }],
    });
    expect(draft.bodyMd).not.toContain('Giảm giá');
    expect(draft.bodyMd).toContain('Chốt bố cục trang chủ');
    expect(draft.bodyMd).toContain('Hoàn thiện màn hình thanh toán (dự kiến 20/10/2026)');
    expect(draft.leftOut).toEqual({ summary: true, lines: 0 });
    expect(buildDeterministicPortalUpdateDraft({ ...base, decisions: ['Chốt bố cục trang chủ'] }).leftOut).toEqual({ summary: false, lines: 0 });
  });

  it('leaves out a decision or an item that holds an amount, a percent or a way to reach someone, and counts them', () => {
    const draft = buildDeterministicPortalUpdateDraft({
      ...base,
      decisions: ['Giảm giá 10% cho khách B', 'Chốt giá 500.000 đồng', 'Gọi 0912 345 678 để hẹn', 'Gửi thư tới ceo@acme.example', 'Chốt bố cục trang chủ'],
      items: [
        { title: 'Gửi báo giá 2 triệu', whenDate: null },
        { title: 'Hoàn thiện màn hình', whenDate: null },
      ],
    });
    expect(draft.bodyMd).toContain('Chốt bố cục trang chủ');
    expect(draft.bodyMd).toContain('Hoàn thiện màn hình');
    for (const gone of ['10%', '500.000', '0912', 'ceo@', '2 triệu']) expect(draft.bodyMd).not.toContain(gone);
    expect(draft.leftOut).toEqual({ summary: false, lines: 5 });
  });

  it('keeps a line with an ordinary number and a date, which are not amounts or contacts', () => {
    const draft = buildDeterministicPortalUpdateDraft({
      ...base,
      decisions: ['Chốt 3 màn hình trang chủ', 'Họp lại ngày 20/10/2026'],
      items: [{ title: 'Gửi 2 bản thiết kế', whenDate: '2026-10-20' }],
    });
    expect(draft.bodyMd).toContain('Chốt 3 màn hình trang chủ');
    expect(draft.bodyMd).toContain('Họp lại ngày 20/10/2026');
    expect(draft.bodyMd).toContain('Gửi 2 bản thiết kế (dự kiến 20/10/2026)');
    expect(draft.leftOut).toEqual({ summary: false, lines: 0 });
  });
});
