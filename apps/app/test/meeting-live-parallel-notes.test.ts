// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for Granola-style Live Parallel Notes & Instant Template/Playbook Switcher (#12746).
import { describe, expect, it } from 'vitest';
import { NOTES_BODY_MAX, SUMMARY_TEMPLATE_SECTIONS } from '@ludy/kernel-contract';
import {
  LIVE_PARALLEL_NOTES_COPY,
  MEETING_LIVE_MARKER_APPENDED_EVENT,
  applyLiveMarkerAppendedEvent,
  applyQuickNoteFormat,
  buildLiveSwitcherValue,
  clearLiveRecordingTemplateState,
  formatAutoSaveClock,
  getLiveRecordingTemplateState,
  mergeTemplateHeadings,
  normalizeHeadingKey,
  parseLiveMarkerAppendedDetail,
  parseLiveSwitcherValue,
  resolveActiveStructureLabel,
  resolveAutoSaveStatus,
  resolveTargetHeadings,
  rollbackLiveRecordingTemplateState,
  sanitizeLiveNoteHeading,
  sanitizeLiveNoteLine,
  setLiveRecordingTemplateState,
  subscribeLiveRecordingTemplateState,
} from '../src/lib/meeting-live-parallel-notes.ts';
import { getBuiltInPlaybooks } from '../src/lib/meeting-playbooks.ts';
import { countCodePoints } from '../src/lib/meeting-record-workbench.ts';

describe('meeting-live-parallel-notes sanitization and heading normalization (#12746)', () => {
  it('strips invisible, bidi, control, tag, lone-surrogate, and em-dash chars cleanly', () => {
    const dirty = 'Chốt \u202Egiá\u200B\u0007 gói \u{E0001}\uD800năm \u2014 quý 1\n\t';
    expect(sanitizeLiveNoteLine(dirty)).toBe('Chốt giá gói năm - quý 1');
    expect(sanitizeLiveNoteHeading('  ###  Ngân sách & người quyết định ###  ')).toBe('Ngân sách & người quyết định');
  });

  it('normalizes headings identically across VI/EN diacritics, case, punctuation, and markdown prefixes', () => {
    expect(normalizeHeadingKey('## Nhu cầu của khách hàng')).toBe('nhu cau cua khach hang');
    expect(normalizeHeadingKey('Nhu cau cua khach hang:')).toBe('nhu cau cua khach hang');
    expect(normalizeHeadingKey('### ĐIỂM NGHẼN CẦN GỠ!!')).toBe('diem nghen can go');
    expect(normalizeHeadingKey('Diem nghen can go')).toBe('diem nghen can go');
    expect(normalizeHeadingKey('   ')).toBe('');
  });
});

describe('mergeTemplateHeadings non-destructive idempotent heading merge (#12746)', () => {
  it('resolves headings from active playbook, built-in template sections, or localized general fallback', () => {
    const bant = getBuiltInPlaybooks('vi').find((pb) => pb.id === 'bant_discovery')!;
    expect(resolveTargetHeadings({ template: 'customer', playbook: bant, locale: 'vi' })).toEqual([...bant.headings]);
    expect(resolveTargetHeadings({ template: 'briefing', playbook: null, locale: 'vi' })).toEqual(
      SUMMARY_TEMPLATE_SECTIONS.briefing.map((s) => s.title),
    );
    expect(resolveTargetHeadings({ template: 'briefing', playbook: null, locale: 'en' })).toEqual([
      'Results since the last meeting',
      'Problems and blockers',
      'Plan for the next period',
      'Requests and proposals',
    ]);
    expect(resolveTargetHeadings({ template: 'supplier', playbook: null, locale: 'en' })).toEqual([
      'Supply status',
      'Prices and terms',
      'Problems and complaints',
      'Supplier commitments',
    ]);
    expect(resolveTargetHeadings({ template: 'general', playbook: null, locale: 'vi' })).toEqual([
      'Ý chính',
      'Quyết định',
      'Việc cần làm',
    ]);
    expect(resolveTargetHeadings({ template: 'general', playbook: null, locale: 'en' })).toEqual([
      'Key takeaways',
      'Decisions',
      'Action items',
    ]);
  });

  it('inserts all headings into empty notes and positions cursor on the first bullet line', () => {
    const res = mergeTemplateHeadings('', ['KPI tuần qua', 'Điểm nghẽn cần gỡ']);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.addedCount).toBe(2);
    expect(res.text).toBe('## KPI tuần qua\n- \n\n## Điểm nghẽn cần gỡ\n- ');
    expect(res.cursor).toBe('## KPI tuần qua\n- '.length);
  });

  it('preserves existing notes non-destructively and deduplicates headings across VI diacritics and plain lines', () => {
    const existing = [
      'Ghi chú mở đầu của anh Minh',
      '## KPI tuan qua',
      '- Đạt 108% doanh số',
      'Diem nghen can go:',
      '- Thiếu nhân sự CSKH',
    ].join('\n');

    const res = mergeTemplateHeadings(existing, [
      'KPI tuần qua',
      'Điểm nghẽn cần gỡ',
      'Ưu tiên tuần tới',
      'Đề xuất cần duyệt',
    ]);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.addedCount).toBe(2);
    expect(res.addedHeadings).toEqual(['Ưu tiên tuần tới', 'Đề xuất cần duyệt']);
    expect(res.text.startsWith(existing)).toBe(true);
    expect(res.text).toContain('## Ưu tiên tuần tới\n- ');
    expect(res.text).toContain('## Đề xuất cần duyệt\n- ');

    // Second call is 100% idempotent.
    const second = mergeTemplateHeadings(res.text, [
      'KPI tuần qua',
      'Điểm nghẽn cần gỡ',
      'Ưu tiên tuần tới',
      'Đề xuất cần duyệt',
    ]);
    expect(second).toEqual({
      ok: true,
      text: res.text,
      cursor: res.text.length,
      addedCount: 0,
      addedHeadings: [],
    });
  });

  it('strictly enforces NOTES_BODY_MAX (surrogate-pair safe) without silent truncation', () => {
    const full = '🎯'.repeat(NOTES_BODY_MAX - 5);
    const blocked = mergeTemplateHeadings(full, ['Mục tiêu tiếp theo'], NOTES_BODY_MAX);
    expect(blocked).toEqual({
      ok: false,
      reason: 'too_long',
      text: full,
    });

    const emptyHeadings = mergeTemplateHeadings('Ghi chú', ['   ', '###']);
    expect(emptyHeadings).toEqual({
      ok: false,
      reason: 'no_headings',
      text: 'Ghi chú',
    });
  });
});

describe('applyQuickNoteFormat cursor/surrogate-safe formatting helpers (#12746)', () => {
  it('inserts, toggles, and converts todo (- [ ] ) and bullet (- ) prefixes at current line start', () => {
    const todoAdded = applyQuickNoteFormat('Gửi báo giá', 'todo', 4, 4);
    expect(todoAdded).toEqual({ ok: true, text: '- [ ] Gửi báo giá', cursor: 10 });

    const todoToggledOff = applyQuickNoteFormat('- [ ] Gửi báo giá', 'todo', 10, 10);
    expect(todoToggledOff).toEqual({ ok: true, text: 'Gửi báo giá', cursor: 4 });

    const bulletToTodo = applyQuickNoteFormat('  - Gửi báo giá', 'todo', 8, 8);
    expect(bulletToTodo).toEqual({ ok: true, text: '  - [ ] Gửi báo giá', cursor: 12 });

    const todoToBullet = applyQuickNoteFormat('  - [x] Đã gửi', 'bullet', 10, 10);
    expect(todoToBullet).toEqual({ ok: true, text: '  - Đã gửi', cursor: 6 });

    const bulletAdded = applyQuickNoteFormat('Dòng 1\nDòng 2', 'bullet', 10, 10);
    expect(bulletAdded).toEqual({ ok: true, text: 'Dòng 1\n- Dòng 2', cursor: 12 });

    const bulletToggledOff = applyQuickNoteFormat('Dòng 1\n- Dòng 2', 'bullet', 12, 12);
    expect(bulletToggledOff).toEqual({ ok: true, text: 'Dòng 1\nDòng 2', cursor: 10 });

    // Trimmed marker lines loaded back from saved notes toggle cleanly without doubling prefixes.
    expect(applyQuickNoteFormat('- [ ]', 'todo', 5, 5)).toEqual({ ok: true, text: '', cursor: 0 });
    expect(applyQuickNoteFormat('- [ ]', 'bullet', 5, 5)).toEqual({ ok: true, text: '- ', cursor: 2 });
    expect(applyQuickNoteFormat('-', 'bullet', 1, 1)).toEqual({ ok: true, text: '', cursor: 0 });
    expect(applyQuickNoteFormat('-', 'todo', 1, 1)).toEqual({ ok: true, text: '- [ ] ', cursor: 6 });
  });

  it('inserts ## heading cleanly on a fresh line and respects surrogate pairs and NOTES_BODY_MAX', () => {
    expect(applyQuickNoteFormat('', 'heading', 0, 0)).toEqual({ ok: true, text: '## ', cursor: 3 });
    expect(applyQuickNoteFormat('Khách đồng ý', 'heading', 12, 12)).toEqual({
      ok: true,
      text: 'Khách đồng ý\n## ',
      cursor: 16,
    });
    expect(applyQuickNoteFormat('Dòng 1\n', 'heading', 7, 7)).toEqual({
      ok: true,
      text: 'Dòng 1\n## ',
      cursor: 10,
    });
    expect(applyQuickNoteFormat('## ', 'heading', 3, 3)).toEqual({
      ok: true,
      text: '## ',
      cursor: 3,
    });

    // Non-empty selections (mid-line or select-all) must preserve selected text rather than deleting it.
    expect(applyQuickNoteFormat('Ghi chú Ngân sách', 'heading', 8, 17)).toEqual({
      ok: true,
      text: 'Ghi chú \n## Ngân sách',
      cursor: 12,
    });
    const fullNote = 'Dòng 1\nDòng 2';
    expect(applyQuickNoteFormat(fullNote, 'heading', 0, fullNote.length)).toEqual({
      ok: true,
      text: '## Dòng 1\nDòng 2',
      cursor: 3,
    });

    // Cursor splitting a UTF-16 surrogate pair backs up cleanly instead of corrupting the emoji.
    const emojiLine = '🎯Chốt';
    const res = applyQuickNoteFormat(emojiLine, 'heading', 1, 1);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.text).toBe('## 🎯Chốt');
      expect(countCodePoints(res.text)).toBe(8);
    }

    const full = '😀'.repeat(NOTES_BODY_MAX - 1);
    expect(applyQuickNoteFormat(full, 'todo', full.length, full.length, NOTES_BODY_MAX)).toEqual({
      ok: false,
      reason: 'too_long',
    });
  });
});

describe('auto-save status state machine and 4H-1 live marker event interop (#12746)', () => {
  it('resolves deterministic auto-save statuses and formats HH:mm clocks', () => {
    expect(
      resolveAutoSaveStatus({
        isSaving: true,
        isStale: true,
        hasError: true,
        isDirty: true,
        lastSavedAt: '2026-12-25T05:10:00.000Z',
        hasSavedNotice: true,
      }),
    ).toBe('stale');
    expect(
      resolveAutoSaveStatus({
        isSaving: true,
        isStale: false,
        hasError: true,
        isDirty: true,
        lastSavedAt: null,
        hasSavedNotice: false,
      }),
    ).toBe('saving');
    expect(
      resolveAutoSaveStatus({
        isSaving: false,
        isStale: false,
        hasError: true,
        isDirty: true,
        lastSavedAt: null,
        hasSavedNotice: false,
      }),
    ).toBe('error');
    expect(
      resolveAutoSaveStatus({
        isSaving: false,
        isStale: false,
        hasError: false,
        isDirty: true,
        lastSavedAt: '2026-12-25T05:10:00.000Z',
        hasSavedNotice: false,
      }),
    ).toBe('unsaved');
    expect(
      resolveAutoSaveStatus({
        isSaving: false,
        isStale: false,
        hasError: false,
        isDirty: false,
        lastSavedAt: '2026-12-25T05:10:00.000Z',
        hasSavedNotice: false,
      }),
    ).toBe('saved');
    expect(
      resolveAutoSaveStatus({
        isSaving: false,
        isStale: false,
        hasError: false,
        isDirty: false,
        lastSavedAt: null,
        hasSavedNotice: false,
      }),
    ).toBe('idle');

    expect(formatAutoSaveClock('2026-12-25T05:10:00.000Z', 'vi')).toMatch(/^\d{2}:\d{2}$/);
    expect(formatAutoSaveClock('invalid', 'en')).toBeNull();
    expect(formatAutoSaveClock(null, 'vi')).toBeNull();
  });

  it('validates 4H-1 marker events, deduplicates lines, rebases basedOn, and guards NOTES_BODY_MAX', () => {
    expect(MEETING_LIVE_MARKER_APPENDED_EVENT).toBe('ludy:meeting-live-marker-appended');
    expect(parseLiveMarkerAppendedDetail(null)).toBeNull();
    expect(parseLiveMarkerAppendedDetail({ meetingId: '', line: 'ok', updatedAt: null })).toBeNull();
    expect(parseLiveMarkerAppendedDetail({ meetingId: 'm1', line: '\u200B  ', updatedAt: null })).toBeNull();

    const detail = parseLiveMarkerAppendedDetail({
      meetingId: 'm-12746',
      line: '[02:15] [Quan trọng] Khách\u202E đồng ý gói năm',
      updatedAt: '2026-12-25T05:15:00.000Z',
    });
    expect(detail).toEqual({
      meetingId: 'm-12746',
      line: '[02:15] [Quan trọng] Khách đồng ý gói năm',
      updatedAt: '2026-12-25T05:15:00.000Z',
    });

    const appended = applyLiveMarkerAppendedEvent({
      currentText: 'Ghi chú đang gõ',
      currentBasedOn: '2026-12-25T05:10:00.000Z',
      detail: detail!,
    });
    expect(appended).toEqual({
      text: 'Ghi chú đang gõ\n[02:15] [Quan trọng] Khách đồng ý gói năm',
      basedOn: '2026-12-25T05:15:00.000Z',
      appended: true,
      exceeded: false,
      staleConflict: false,
    });

    // Duplicate line is not appended twice, yet basedOn still rebases cleanly.
    const dup = applyLiveMarkerAppendedEvent({
      currentText: appended.text,
      currentBasedOn: '2026-12-25T05:15:00.000Z',
      detail: { ...detail!, updatedAt: '2026-12-25T05:16:00.000Z' },
    });
    expect(dup).toEqual({
      text: appended.text,
      basedOn: '2026-12-25T05:16:00.000Z',
      appended: false,
      exceeded: false,
      staleConflict: false,
    });

    // Exceeding NOTES_BODY_MAX refuses truncation AND preserves prior basedOn so NOTES_STALE protection stays intact.
    const nearFull = 'a'.repeat(NOTES_BODY_MAX - 5);
    const over = applyLiveMarkerAppendedEvent({
      currentText: nearFull,
      currentBasedOn: '2026-12-25T05:10:00.000Z',
      detail: detail!,
    });
    expect(over).toEqual({
      text: nearFull,
      basedOn: '2026-12-25T05:10:00.000Z',
      appended: false,
      exceeded: true,
      staleConflict: false,
    });

    // When previousUpdatedAt is supplied and mismatches currentBasedOn, refuse to rebase over another tab's edit.
    const withPrev = parseLiveMarkerAppendedDetail({
      meetingId: 'm-12746',
      line: '[03:00] [Hành động] Gửi báo giá',
      updatedAt: '2026-12-25T05:18:00.000Z',
      previousUpdatedAt: '2026-12-25T05:17:00.000Z',
    });
    expect(withPrev?.previousUpdatedAt).toBe('2026-12-25T05:17:00.000Z');
    const conflict = applyLiveMarkerAppendedEvent({
      currentText: 'Ghi chú local',
      currentBasedOn: '2026-12-25T05:10:00.000Z',
      detail: withPrev!,
    });
    expect(conflict).toEqual({
      text: 'Ghi chú local',
      basedOn: '2026-12-25T05:10:00.000Z',
      appended: false,
      exceeded: false,
      staleConflict: true,
    });
    const matched = applyLiveMarkerAppendedEvent({
      currentText: 'Ghi chú local',
      currentBasedOn: '2026-12-25T05:17:00.000Z',
      detail: withPrev!,
    });
    expect(matched).toEqual({
      text: 'Ghi chú local\n[03:00] [Hành động] Gửi báo giá',
      basedOn: '2026-12-25T05:18:00.000Z',
      appended: true,
      exceeded: false,
      staleConflict: false,
    });
  });

  it('scopes in-memory live recording template persistence by (orgSlug, userId, meetingId) and clears cleanly', () => {
    clearLiveRecordingTemplateState();
    expect(getLiveRecordingTemplateState('acme', 'user-1', 'm-1')).toBeNull();

    setLiveRecordingTemplateState('acme', 'user-1', 'm-1', 'supplier');
    expect(getLiveRecordingTemplateState('acme', 'user-1', 'm-1')).toBe('supplier');
    expect(getLiveRecordingTemplateState('other-org', 'user-1', 'm-1')).toBeNull();
    expect(getLiveRecordingTemplateState('acme', 'user-2', 'm-1')).toBeNull();
    expect(getLiveRecordingTemplateState('acme', 'user-1', 'm-2')).toBeNull();

    setLiveRecordingTemplateState('acme', 'user-1', 'm-1', 'general');
    expect(getLiveRecordingTemplateState('acme', 'user-1', 'm-1')).toBe('general');

    // Token-guarded rollback restores previous template only when no newer write or sign-out intervened.
    const tok1 = setLiveRecordingTemplateState('acme', 'user-1', 'm-1', 'supplier');
    expect(rollbackLiveRecordingTemplateState('acme', 'user-1', 'm-1', tok1, 'general')).toBe(true);
    expect(getLiveRecordingTemplateState('acme', 'user-1', 'm-1')).toBe('general');

    const tok2 = setLiveRecordingTemplateState('acme', 'user-1', 'm-1', 'customer');
    setLiveRecordingTemplateState('acme', 'user-1', 'm-1', 'briefing');
    expect(rollbackLiveRecordingTemplateState('acme', 'user-1', 'm-1', tok2, 'general')).toBe(false);
    expect(getLiveRecordingTemplateState('acme', 'user-1', 'm-1')).toBe('briefing');

    const tok3 = setLiveRecordingTemplateState('acme', 'user-1', 'm-1', 'supplier');
    let notifications = 0;
    const unsubscribe = subscribeLiveRecordingTemplateState(() => {
      notifications += 1;
    });
    expect(rollbackLiveRecordingTemplateState('acme', 'user-1', 'm-1', tok3, 'briefing')).toBe(true);
    expect(getLiveRecordingTemplateState('acme', 'user-1', 'm-1')).toBe('briefing');
    expect(notifications).toBe(1);

    clearLiveRecordingTemplateState();
    expect(notifications).toBe(2);
    unsubscribe();
    expect(rollbackLiveRecordingTemplateState('acme', 'user-1', 'm-1', tok3, 'briefing')).toBe(false);
    expect(getLiveRecordingTemplateState('acme', 'user-1', 'm-1')).toBeNull();
  });

  it('encodes/decodes switcher selections and enforces zero em dashes or coworker chat wording in VI/EN copy', () => {
    const builtIn = getBuiltInPlaybooks('vi');
    expect(buildLiveSwitcherValue('customer', 'bant_discovery', builtIn)).toBe('playbook:bant_discovery');
    // When the selected local checklist playbook has a different baseTemplate than the server template, show the server template.
    expect(buildLiveSwitcherValue('general', 'bant_discovery', builtIn)).toBe('template:general');
    expect(buildLiveSwitcherValue('briefing', '', builtIn)).toBe('template:briefing');
    expect(buildLiveSwitcherValue('briefing', 'deleted-pb', builtIn)).toBe('template:briefing');

    expect(parseLiveSwitcherValue('template:supplier', builtIn)).toEqual({
      kind: 'template',
      template: 'supplier',
      playbook: null,
    });
    expect(parseLiveSwitcherValue('playbook:weekly_briefing', builtIn)?.template).toBe('briefing');
    expect(parseLiveSwitcherValue('template:invalid', builtIn)).toBeNull();
    expect(parseLiveSwitcherValue('playbook:missing', builtIn)).toBeNull();

    expect(
      resolveActiveStructureLabel({
        summaryTemplate: 'customer',
        activePlaybook: builtIn[0]!,
        locale: 'vi',
      }),
    ).toBe('Khám nhu cầu bán hàng (BANT) (Khách hàng)');
    expect(
      resolveActiveStructureLabel({
        summaryTemplate: 'general',
        activePlaybook: builtIn[0]!,
        locale: 'vi',
      }),
    ).toBe('Tóm tắt chung');

    for (const locale of ['vi', 'en'] as const) {
      const copy = LIVE_PARALLEL_NOTES_COPY[locale];
      const samples = [
        copy.switcherLabel,
        copy.switcherUpdating,
        copy.switcherSwitched('Test'),
        copy.insertHeadingsButton,
        copy.headingsAdded(3),
        copy.headingsAllPresent,
        copy.headingsLimitReached(6000),
        copy.formatTodoLabel,
        copy.formatBulletLabel,
        copy.formatHeadingLabel,
        copy.autoSaveIdle,
        copy.autoSaveSaving,
        copy.autoSaveSaved('09:30'),
        copy.autoSaveUnsaved,
        copy.autoSaveError,
        copy.autoSaveRetry,
        copy.autoSaveStale,
        copy.handoffFooter('Khách hàng'),
      ];
      for (const s of samples) {
        expect(s).not.toContain('\u2014');
        expect(s).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b/i);
      }
    }
  });
});
