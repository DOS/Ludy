// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { REEL_EXPORT_MESSAGES } from '../src/screens/meetings/i18n-reel-export.ts';
import {
  buildMinutesExport,
  canOpenMinutesExport,
  defaultMinutesExportPreset,
  formatHighlightsIndex,
  scrubExportText,
} from '../src/screens/meetings/minutes-export-sheet.ts';
import type { MeetingResults } from '../src/screens/meetings/model.ts';

function results(over: { tainted?: boolean; summary?: string } = {}): MeetingResults {
  return {
    published: { summary: over.summary ?? 'Chốt giá với khách', decisions: ['Gửi báo giá'], tainted: over.tainted ?? false },
    draft: { summary: 'DRAFT ONLY', decisions: [], tainted: true },
    items: [
      { id: 'a', stage: 'published', title: 'Gọi lại khách', who: '', when: '', whenDate: null, tainted: false },
      { id: 'c', stage: 'published', status: 'dismissed', title: 'DRAFT DISMISSED', who: '', when: '', whenDate: null, tainted: false },
      { id: 'b', stage: 'draft', title: 'DRAFT TASK', who: '', when: '', whenDate: null, tainted: true },
    ],
  } as unknown as MeetingResults;
}

const base = { title: 'Họp khách', heldAtLabel: '20/12', locale: 'vi' as const };

describe('buildMinutesExport', () => {
  it('formats the three presets from published content only', () => {
    const texts = (['executive', 'formal', 'checklist'] as const).map((preset) => {
      const outcome = buildMinutesExport({ ...base, preset, results: results() });
      if (!outcome.ok) throw new Error(outcome.reason);
      expect(outcome.text).not.toContain('DRAFT');
      return outcome.text;
    });
    expect(texts[0]).not.toContain('Gọi lại khách');
    expect(texts[1]).toContain('Gọi lại khách');
    expect(texts[2]).toContain('[ ] Gọi lại khách');
    expect(texts[2]).not.toContain('Chốt giá');
  });

  it('blocks unpublished and tainted minutes', () => {
    expect(buildMinutesExport({ ...base, preset: 'formal', results: null })).toEqual({ ok: false, reason: 'unpublished' });
    expect(buildMinutesExport({ ...base, preset: 'formal', results: results({ tainted: true }) })).toEqual({
      ok: false,
      reason: 'tainted',
    });
    expect(buildMinutesExport({ ...base, preset: 'checklist', results: results({ tainted: true }) })).toEqual({
      ok: false,
      reason: 'tainted',
    });
  });

  it('allows opening and exporting checklist for action-only published meetings', () => {
    const actionOnly = {
      published: null,
      draft: { summary: 'DRAFT ONLY', decisions: [], tainted: true },
      items: [
        { id: 'a', stage: 'published', title: 'Gọi lại khách', who: '', when: '', whenDate: null, tainted: false },
        { id: 'd', stage: 'published', status: 'dismissed', title: 'DISMISSED', who: '', when: '', whenDate: null, tainted: false },
        { id: 'b', stage: 'draft', title: 'DRAFT TASK', who: '', when: '', whenDate: null, tainted: true },
      ],
    } as unknown as MeetingResults;
    expect(canOpenMinutesExport(actionOnly, false)).toBe(true);
    expect(defaultMinutesExportPreset(actionOnly)).toBe('checklist');
    expect(defaultMinutesExportPreset(results())).toBe('executive');
    expect(buildMinutesExport({ ...base, preset: 'executive', results: actionOnly })).toEqual({ ok: false, reason: 'unpublished' });
    expect(buildMinutesExport({ ...base, preset: 'formal', results: actionOnly })).toEqual({ ok: false, reason: 'unpublished' });
    const checklist = buildMinutesExport({ ...base, preset: 'checklist', results: actionOnly });
    if (!checklist.ok) throw new Error(checklist.reason);
    expect(checklist.text).toContain('[ ] Gọi lại khách');
    expect(checklist.text).not.toContain('DISMISSED');
    expect(checklist.text).not.toContain('DRAFT');

    const dismissedOrDraftOnly = {
      published: null,
      draft: null,
      items: [
        { id: 'd', stage: 'published', status: 'dismissed', title: 'DISMISSED', who: '', when: '', whenDate: null, tainted: false },
        { id: 'b', stage: 'draft', title: 'DRAFT TASK', who: '', when: '', whenDate: null, tainted: false },
      ],
    } as unknown as MeetingResults;
    expect(canOpenMinutesExport(dismissedOrDraftOnly, false)).toBe(false);
    expect(buildMinutesExport({ ...base, preset: 'checklist', results: dismissedOrDraftOnly })).toEqual({
      ok: false,
      reason: 'unpublished',
    });

    const taintedItemsOnly = {
      published: null,
      draft: null,
      items: [{ id: 't', stage: 'published', title: 'AI TASK', who: '', when: '', whenDate: null, tainted: true }],
    } as unknown as MeetingResults;
    expect(canOpenMinutesExport(taintedItemsOnly, false)).toBe(true);
    expect(buildMinutesExport({ ...base, preset: 'checklist', results: taintedItemsOnly })).toEqual({
      ok: false,
      reason: 'tainted',
    });
  });

  it('strips emails, media links and long dashes', () => {
    expect(scrubExportText('a@example.com https://x.test/a?ticket=1 www.y.test meet.host.test/abc /api/meetings/x/audio?ticket=2 \u2013 \u2014')).not.toMatch(/@|ticket|www|meet\.|\u2013|\u2014/);
  });

  it('removes links with a port, query or parentheses', () => {
    for (const link of ['files.example.com?ticket=abc', 'example.com:8443/x', 'https://x.test/a(b)?ticket=abc']) {
      expect(scrubExportText(link)).toBe('');
    }
  });

  it('removes links without a scheme in any letter case and on any valid TLD', () => {
    for (const link of [
      'Files.Example.COM/report?ticket=abc',
      'Files.Example.Com/report',
      'files.example.cloud/report?ticket=abc',
      'files.example.cloud/report',
      'FPT.COM.VN/bao-gia',
      'example.de/x',
      'EXAMPLE.ONLINE/x',
      'forms.gle/AbC123',
      'Forms.Gle/AbC123',
      'forms.gle',
      'Forms.gle',
      'Zoom.us/j/123456',
      'Zoom.Us/j/123456',
      'Zoom.US/j/123456',
      'ZOOM.US/j/123456',
      'us02web.Zoom.US/j/123456?pwd=abc',
      'we.tl/t-AbC123',
      'We.tl/t-AbC123',
      'We.Tl/t-AbC123',
      'ms.example.cloud/report',
      'FILES.COM.SG/x',
      'MS.EXAMPLE.COM/report',
      'an@files.example.com/report?ticket=abc',
      'an@files.example.com?ticket=abc',
      `an${'@'}zoom.us`,
      'Zalo.me/g/abc',
      'Zalo.Me/g/abc',
      'meet.jit.si/PhongHop',
      'Meet.Jit.Si/PhongHop',
      'ms.zoom.us/j/1',
      'files.example.com/api/meetings/x/audio?ticket=2',
      'files.example.museum/x',
      'example.zip?ticket=abc',
      't.me/abc',
      'T.Me/abc',
    ]) {
      expect(scrubExportText(`Xem ${link} nhé`), link).toBe('Xem  nhé');
    }
  });

  it('removes a link glued to kept text and a whole email before a slash', () => {
    expect(scrubExportText('Mr.An/zalo.me/g/abc')).toBe('Mr.An/');
    expect(scrubExportText('Mr.An/Zoom.Us/j/123')).toBe('Mr.An/');
    expect(scrubExportText('TP.HCM/files.example.com/report')).toBe('TP.HCM/');
    expect(scrubExportText('an.nguyen@example.com/Ms.Lan')).toBe('/Ms.Lan');
    expect(scrubExportText('đã gửi.files.example.cloud/report')).toBe('đã gửi.');
    expect(scrubExportText('Xem forms.gle.')).toBe('Xem .');
    expect(scrubExportText('Xem forms.gle')).toBe('Xem');
  });

  it('keeps dotted abbreviations, names and dates followed by a slash', () => {
    for (const text of [
      'Giao hàng TP.HCM/Hà Nội',
      'Mr.An/Ms.Binh',
      'Ms.Ly/Mr.An',
      'Ms.My/Ms.Ai',
      'TP.HN/TP.HCM',
      'TP.HCM:30/12',
      'Next.js/React',
      '1.500.000/tháng',
      'Xong.Team/nhóm',
      'Mr.Tuan.Anh/Ms.Lan',
      'Ms.Thanh.Mai/kế toán',
      'Hợp đồng 01.2026.HDMB/ABC',
      '05.2026.BB/ABC',
      'Thông tư 01.2026.TT/BTC',
      'Nguyen.Thu.Ly/Ms.Lan',
      'Team.Sales.HN/HCM',
      'README.md/CHANGELOG.md',
      'Admin.HR/Kế toán',
      'Team.HN/HCM',
      'Sales.IT/Marketing',
      'đã gửi.Link/file đính kèm',
      'plan.Dev/QA',
      'ASP.NET/C#',
      'Socket.IO/WebRTC',
      'forms.gleam',
      'Mr.T.Me',
      'Mr.T.Me/room',
      'my-zoom.us',
      'zoom.us.example.com',
    ])
      expect(scrubExportText(text)).toBe(text);
  });

  it('indexes published transcript lines only and appends them', () => {
    const index = formatHighlightsIndex(
      [{ startSeconds: 5, endSeconds: 9 }],
      [
        { startSeconds: 5, speakerLabel: 'An', text: 'Đồng ý', stage: 'published' },
        { startSeconds: 6, speakerLabel: 'An', text: 'DRAFT', stage: 'draft' },
      ],
    );
    expect(index).toBe('[00:05] An: Đồng ý');
    const outcome = buildMinutesExport({ ...base, preset: 'executive', results: results(), highlightsIndex: index });
    expect(outcome.ok && outcome.text).toContain('Đoạn nổi bật:\n[00:05] An: Đồng ý');
  });

  it('has VI and EN strings without long dashes', () => {
    expect(Object.keys(REEL_EXPORT_MESSAGES.en)).toEqual(Object.keys(REEL_EXPORT_MESSAGES.vi));
    expect(JSON.stringify(REEL_EXPORT_MESSAGES)).not.toMatch(/[\u2013\u2014]/);
  });
});
