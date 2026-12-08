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

  it('catches amounts written other ways (VNĐ, a bare long number, percent in words, a scale after a number word) and a decomposed spelling', () => {
    const bad = ['Giá 500 VNĐ', 'Chốt giá 500000', 'Giảm 50 phần trăm', 'Giá năm triệu', 'Gửi 10 đô la', 'USD 500', 'Link bit.ly/abc', 'Giá 2 triệu'.normalize('NFD')];
    const draft = buildDeterministicPortalUpdateDraft({ ...base, decisions: bad });
    expect(draft.leftOut).toEqual({ summary: false, lines: bad.length });
    expect(draft.bodyMd).not.toContain('Giá');
  });

  it('keeps ordinary words and lists that only look like amounts', () => {
    const ok = ['Chốt tỷ lệ hoàn thành', 'Triệu tập họp nhóm', 'Cả 3 đồng ý', 'Đồng ý phương án B', 'Hạng mục 1, 2, 3, 4', 'Họp lại ngày 20.10.2026'];
    const draft = buildDeterministicPortalUpdateDraft({ ...base, decisions: ok });
    expect(draft.leftOut).toEqual({ summary: false, lines: 0 });
    for (const line of ok) expect(draft.bodyMd).toContain(line);
  });

  it('does not put a meeting title that holds an amount or a contact in the heading, and says so (#7249)', () => {
    const vi = buildDeterministicPortalUpdateDraft({ ...base, meetingTitle: 'Báo giá 50 triệu cho khách A', decisions: ['Chốt bố cục trang chủ'] });
    expect(vi.title).toBe('Cập nhật tiến độ cuộc họp (15/10/2026)');
    expect(vi.title).not.toContain('50');
    expect(vi.leftOut).toEqual({ summary: false, title: true, lines: 0 });
    const en = buildDeterministicPortalUpdateDraft({ ...base, language: 'en', meetingTitle: 'Call ceo@acme.example about the quote' });
    expect(en.title).toBe('Project meeting update (2026-10-15)');
    expect(en.leftOut).toEqual({ summary: false, title: true, lines: 0 });
    // A plain title is kept and not reported.
    const plain = buildDeterministicPortalUpdateDraft({ ...base, meetingTitle: 'Nghiệm thu tuần 1' });
    expect(plain.title).toBe('Cập nhật sau cuộc họp: Nghiệm thu tuần 1 (15/10/2026)');
    expect(plain.leftOut).toEqual({ summary: false, lines: 0 });
  });

  it('reads the whole meeting title, so an amount cut by the heading length is still caught, and keeps a title with a dash date (#7249)', () => {
    const long = `${'Họp '.repeat(34)}5 triệu`;
    const cut = buildDeterministicPortalUpdateDraft({ ...base, meetingTitle: long });
    expect(cut.title).toBe('Cập nhật tiến độ cuộc họp (15/10/2026)');
    expect(cut.leftOut).toEqual({ summary: false, title: true, lines: 0 });
    const dated = buildDeterministicPortalUpdateDraft({ ...base, meetingTitle: 'Họp 15-10-2026 với khách A', decisions: ['Chốt 2026-10-15 là ngày giao'] });
    expect(dated.title).toBe('Cập nhật sau cuộc họp: Họp 15-10-2026 với khách A (15/10/2026)');
    expect(dated.bodyMd).toContain('Chốt 2026-10-15 là ngày giao');
    expect(dated.leftOut).toEqual({ summary: false, lines: 0 });
  });
});
