// SPDX-License-Identifier: AGPL-3.0-only
// Unit and static Hermes-safety tests for 5+1 live moment markers, quick scratchpad helpers,
// filterable live marker timeline, 1-tap Undo/Remove, and local VI/EN dictionary
// (issue #12747, Initiative 4H-3).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  appendLiveMomentNote,
  applyScratchpadHelper,
  applyScratchpadHelperWithStatus,
  buildLiveTimelineEntries,
  categorizePendingNote,
  countCodePoints,
  countLiveTimelineCategories,
  EXTRA_LIVE_MOMENT_TAGS,
  filterLiveTimelineEntries,
  formatLiveMomentTagPrefix,
  isExtraLiveMomentTag,
  isLiveMomentTag,
  LIVE_MOMENT_TAGS,
  LIVE_NOTE_CATEGORIES,
  LIVE_NOTE_FILTER_KEYS,
  LIVE_NOTES_MESSAGES,
  liveMomentTagLabel,
  liveNoteCategoryLabel,
  liveNotesText,
  parseLiveTimelineEntry,
  removePendingNoteAt,
  resolveLiveNotesLocale,
  restoreRemovedPendingNote,
  sanitizeLiveDraftText,
  stripLeadingLiveMomentTags,
  type LiveMomentTag,
} from '../src/screens/meetings/live-notes-model.ts';
import {
  countNotesBodyPoints,
  formatQuickNoteLine,
  MOBILE_MOMENT_TAGS,
  NOTES_APPEND_TEXT_MAX,
  NOTES_BODY_MAX,
  type PendingRecordingNote,
} from '../src/screens/meetings/recording-model.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');

describe('Live Moment Marker 5+1 palette & backward compatibility (#12747)', () => {
  it('keeps MOBILE_MOMENT_TAGS untouched and exposes all 5+1 live markers in VI and EN', () => {
    expect(MOBILE_MOMENT_TAGS).toEqual(['important', 'action', 'decision', 'pricing']);
    expect(EXTRA_LIVE_MOMENT_TAGS).toEqual(['risk', 'question']);
    expect(LIVE_MOMENT_TAGS).toEqual(['important', 'action', 'decision', 'pricing', 'risk', 'question']);

    const expectedVi: Record<LiveMomentTag, string> = {
      important: '[Quan trọng]',
      action: '[Việc cần làm]',
      decision: '[Quyết định]',
      pricing: '[Giá/Chốt]',
      risk: '[Rủi ro]',
      question: '[Câu hỏi]',
    };
    const expectedEn: Record<LiveMomentTag, string> = {
      important: '[Important]',
      action: '[Action]',
      decision: '[Decision]',
      pricing: '[Pricing/Deal]',
      risk: '[Risk]',
      question: '[Question]',
    };

    for (const tag of LIVE_MOMENT_TAGS) {
      expect(isLiveMomentTag(tag)).toBe(true);
      expect(formatLiveMomentTagPrefix(tag, 'vi')).toBe(expectedVi[tag]);
      expect(formatLiveMomentTagPrefix(tag, 'en')).toBe(expectedEn[tag]);
      expect(formatLiveMomentTagPrefix(tag, 'en-US')).toBe(expectedEn[tag]);
      expect(liveMomentTagLabel(tag, 'vi').length).toBeGreaterThan(0);
      expect(liveMomentTagLabel(tag, 'en').length).toBeGreaterThan(0);
    }

    expect(isExtraLiveMomentTag('risk')).toBe(true);
    expect(isExtraLiveMomentTag('question')).toBe(true);
    expect(isExtraLiveMomentTag('important')).toBe(false);
    expect(isLiveMomentTag('unknown')).toBe(false);
    expect(formatLiveMomentTagPrefix('unknown' as LiveMomentTag, 'vi')).toBe('');
    expect(resolveLiveNotesLocale('en-GB')).toBe('en');
    expect(resolveLiveNotesLocale('vi-VN')).toBe('vi');
    expect(resolveLiveNotesLocale(null)).toBe('vi');
  });

  it('appends risk and question markers with Hermes-safe scrubbing, duplicate-tag stripping, and length caps', () => {
    const r1 = appendLiveMomentNote([], {
      durationMs: 92_700,
      tag: 'risk',
      locale: 'vi',
    });
    expect(r1.ok).toBe(true);
    if (!r1.ok) return;
    expect(r1.note).toEqual({ elapsedSeconds: 92, text: '[Rủi ro]' });
    expect(r1.includedDraft).toBe(false);
    expect(formatQuickNoteLine(r1.note.elapsedSeconds, r1.note.text)).toBe('[01:32] [Rủi ro]');

    // Strips NFD/BiDi/control/lone-surrogate and replaces leading [Rủi ro] when tapping [Câu hỏi].
    const dirtyDraft = `\u202E[${'Rủi ro'.normalize('NFD')}] \u200B  Ai\u0007 chịu\ntra\u0301ch nhiệm\u{E0041}?\ud800 `;
    const r2 = appendLiveMomentNote(r1.notes, {
      durationMs: 92_700,
      tag: 'question',
      locale: 'vi',
      draftText: dirtyDraft,
    });
    expect(r2.ok).toBe(true);
    if (!r2.ok) return;
    expect(r2.note).toEqual({ elapsedSeconds: 92, text: '[Câu hỏi] Ai chịu trách nhiệm?' });
    expect(r2.includedDraft).toBe(true);

    // Non-boundary bracket text stays untouched.
    expect(stripLeadingLiveMomentTags('[Risk]y assumption')).toBe('[Risk]y assumption');
    expect(stripLeadingLiveMomentTags('[Risk] [Question] Confirm deadline')).toBe('Confirm deadline');

    // Enforces NOTES_APPEND_TEXT_MAX surrogate-safely with astral emoji.
    const emojiRes = appendLiveMomentNote([], {
      durationMs: 15_000,
      tag: 'risk',
      locale: 'en',
      draftText: '🚨'.repeat(300),
    });
    expect(emojiRes.ok).toBe(true);
    if (!emojiRes.ok) return;
    expect((emojiRes.note.text ?? '').length).toBeLessThanOrEqual(NOTES_APPEND_TEXT_MAX);
    const lastUnit = (emojiRes.note.text ?? '').charCodeAt((emojiRes.note.text ?? '').length - 1);
    expect(lastUnit < 0xd800 || lastUnit > 0xdbff).toBe(true);

    // Fails closed on invalid tag.
    expect(
      appendLiveMomentNote([], {
        durationMs: 10_000,
        tag: 'bogus' as LiveMomentTag,
        locale: 'vi',
      }),
    ).toEqual({ ok: false, reason: 'invalid_tag' });
  });

  it('rejects NOTES_BODY_MAX overflow without mutating the existing notes array', () => {
    const chunk = 'b'.repeat(NOTES_APPEND_TEXT_MAX - 25);
    let list: PendingRecordingNote[] = [];
    while (countNotesBodyPoints(list) + 1 + `[00:10] [Rủi ro] ${chunk}`.length <= NOTES_BODY_MAX) {
      const next = appendLiveMomentNote(list, {
        durationMs: 10_000,
        tag: 'risk',
        locale: 'vi',
        draftText: chunk,
      });
      expect(next.ok).toBe(true);
      if (!next.ok) break;
      list = next.notes;
    }
    const snapshot = [...list];
    const overflow = appendLiveMomentNote(list, {
      durationMs: 20_000,
      tag: 'question',
      locale: 'vi',
      draftText: chunk,
    });
    expect(overflow).toEqual({ ok: false, reason: 'too_long' });
    expect(list).toEqual(snapshot);
  });
});

describe('Quick Scratchpad helpers (Bullet / Todo / Timestamp) (#12747)', () => {
  it('inserts and switches bullet and todo prefixes cleanly and idempotently', () => {
    expect(applyScratchpadHelper('', 'bullet', 0)).toBe('- ');
    expect(applyScratchpadHelper('Chốt hợp đồng', 'bullet', 0)).toBe('- Chốt hợp đồng');
    expect(applyScratchpadHelper('- Chốt hợp đồng', 'bullet', 0)).toBe('- Chốt hợp đồng');
    expect(applyScratchpadHelper('- [ ] Gửi báo giá', 'bullet', 0)).toBe('- Gửi báo giá');

    expect(applyScratchpadHelper('', 'todo', 0)).toBe('- [ ] ');
    expect(applyScratchpadHelper('Gửi báo giá', 'todo', 0)).toBe('- [ ] Gửi báo giá');
    expect(applyScratchpadHelper('- Gửi báo giá', 'todo', 0)).toBe('- [ ] Gửi báo giá');
    expect(applyScratchpadHelper('- [ ] Gửi báo giá', 'todo', 0)).toBe('- [ ] Gửi báo giá');
  });

  it('inserts frozen [mm:ss] timestamps, scrubs unsafe Unicode, and enforces NOTES_APPEND_TEXT_MAX', () => {
    expect(applyScratchpadHelper('', 'timestamp', 65_400)).toBe('[01:05] ');
    expect(applyScratchpadHelper('Khách hỏi chiết khấu', 'timestamp', 65_400)).toBe(
      'Khách hỏi chiết khấu [01:05] ',
    );
    // Double-tapping at the same frozen paused second does not duplicate the trailing timestamp.
    expect(applyScratchpadHelper('Khách hỏi chiết khấu [01:05] ', 'timestamp', 65_400)).toBe(
      'Khách hỏi chiết khấu [01:05] ',
    );
    // Hours formatting when >= 3600s.
    expect(applyScratchpadHelper('', 'timestamp', 3_661_000)).toBe('[1:01:01] ');

    // Near NOTES_APPEND_TEXT_MAX: helpers never silently delete user text; return unchanged with overflowed: true.
    const nearLimit = 'x'.repeat(NOTES_APPEND_TEXT_MAX - 2);
    expect(applyScratchpadHelperWithStatus(nearLimit, 'todo', 10_000)).toEqual({
      draft: nearLimit,
      overflowed: true,
    });
    expect(applyScratchpadHelper(nearLimit, 'todo', 10_000)).toBe(nearLimit);

    const atLimit = 'x'.repeat(NOTES_APPEND_TEXT_MAX);
    expect(applyScratchpadHelperWithStatus(atLimit, 'bullet', 10_000)).toEqual({
      draft: atLimit,
      overflowed: true,
    });
    expect(applyScratchpadHelperWithStatus(atLimit, 'timestamp', 125_000)).toEqual({
      draft: atLimit,
      overflowed: true,
    });
    expect(applyScratchpadHelper(atLimit, 'timestamp', 125_000)).toBe(atLimit);

    // Surrogate-safe sanitization still bounds oversized emoji input cleanly when prefix fits.
    const fitsEmoji = '🔥'.repeat(240);
    const withTodo = applyScratchpadHelperWithStatus(fitsEmoji, 'todo', 10_000);
    expect(withTodo.overflowed).toBe(false);
    expect(withTodo.draft.length).toBeLessThanOrEqual(NOTES_APPEND_TEXT_MAX);
    expect(withTodo.draft.startsWith('- [ ] ')).toBe(true);
    expect(countCodePoints(withTodo.draft)).toBeLessThanOrEqual(NOTES_APPEND_TEXT_MAX);

    // Sanitizes BiDi/control/lone surrogates while keeping user-typed trailing space.
    expect(sanitizeLiveDraftText('\u202EChốt\u0007 giá\ud800 ')).toBe('Chốt giá ');
  });
});

describe('Filterable live marker timeline & 1-tap Undo/Remove (#12747)', () => {
  const sampleNotes: readonly PendingRecordingNote[] = [
    { elapsedSeconds: 10, text: '[Quyết định] Chốt gói Pro' },
    { elapsedSeconds: 25, text: '[Giá/Chốt] 50 triệu / năm' },
    { elapsedSeconds: 40, text: '[Việc cần làm] Gửi hợp đồng mẫu' },
    { elapsedSeconds: 55, text: '[Rủi ro] Tiến độ giao hàng sát Tết' },
    { elapsedSeconds: 70, text: '[Câu hỏi] Có cần xuất hóa đơn đợt 1 không?' },
    { elapsedSeconds: 85, text: '[Quan trọng] Khách muốn demo thứ 5' },
    { elapsedSeconds: 95, text: '- [ ] Nhắc kế toán chuẩn bị báo giá' },
    { elapsedSeconds: 110 },
  ];

  it('categorizes notes accurately and maintains exact sum invariant across all categories', () => {
    expect(LIVE_NOTE_CATEGORIES).toEqual(['decision', 'pricing', 'action', 'risk', 'question', 'other']);
    expect(LIVE_NOTE_FILTER_KEYS).toEqual([
      'all',
      'decision',
      'pricing',
      'action',
      'risk',
      'question',
      'other',
    ]);

    expect(categorizePendingNote(sampleNotes[0]!)).toBe('decision');
    expect(categorizePendingNote(sampleNotes[1]!)).toBe('pricing');
    expect(categorizePendingNote(sampleNotes[2]!)).toBe('action');
    expect(categorizePendingNote(sampleNotes[3]!)).toBe('risk');
    expect(categorizePendingNote(sampleNotes[4]!)).toBe('question');
    expect(categorizePendingNote(sampleNotes[5]!)).toBe('other');
    expect(categorizePendingNote(sampleNotes[6]!)).toBe('action');
    expect(categorizePendingNote(sampleNotes[7]!)).toBe('other');

    const counts = countLiveTimelineCategories(sampleNotes);
    expect(counts).toEqual({
      all: 8,
      decision: 1,
      pricing: 1,
      action: 2,
      risk: 1,
      question: 1,
      other: 2,
    });
    const sum = LIVE_NOTE_CATEGORIES.reduce((acc, cat) => acc + counts[cat], 0);
    expect(sum).toBe(counts.all);
  });

  it('builds localized timeline entries, preserves original index when filtered, and supports 1-tap Remove + Undo', () => {
    const entriesVi = buildLiveTimelineEntries(sampleNotes, 'vi');
    expect(entriesVi[3]).toMatchObject({
      index: 3,
      timestampLabel: '[00:55]',
      category: 'risk',
      categoryLabel: 'Rủi ro',
      cleanText: 'Tiến độ giao hàng sát Tết',
      canonicalLine: '[00:55] [Rủi ro] Tiến độ giao hàng sát Tết',
    });
    expect(entriesVi[5]?.categoryLabel).toBe('Quan trọng');
    expect(entriesVi[7]?.cleanText).toBe('★');

    const entriesEn = buildLiveTimelineEntries(sampleNotes, 'en');
    expect(entriesEn[4]?.categoryLabel).toBe('Question');
    expect(parseLiveTimelineEntry({ elapsedSeconds: 30, text: '[Risk] Delay' }, 0, 'en').categoryLabel).toBe(
      'Risk',
    );
    expect(liveNoteCategoryLabel('pricing', 'en')).toBe('Pricing/Deal');

    const riskOnly = filterLiveTimelineEntries(entriesVi, 'risk');
    expect(riskOnly).toHaveLength(1);
    expect(riskOnly[0]?.index).toBe(3);

    // Removing by original index while filtered removes the exact item without mutating sampleNotes.
    const removed = removePendingNoteAt(sampleNotes, riskOnly[0]!.index, 1_765_000_000_000);
    expect(removed.ok).toBe(true);
    if (!removed.ok) return;
    expect(removed.notes).toHaveLength(7);
    expect(sampleNotes).toHaveLength(8);
    expect(removed.removed).toEqual({
      index: 3,
      note: { elapsedSeconds: 55, text: '[Rủi ro] Tiến độ giao hàng sát Tết' },
      removedAtMs: 1_765_000_000_000,
    });

    // 1-tap Undo restores the exact note at index 3.
    const restored = restoreRemovedPendingNote(removed.notes, removed.removed);
    expect(restored.ok).toBe(true);
    if (!restored.ok) return;
    expect(restored.notes).toEqual(sampleNotes);

    // Out-of-bounds remove and empty undo fail safely.
    expect(removePendingNoteAt(sampleNotes, -1)).toEqual({ ok: false });
    expect(removePendingNoteAt(sampleNotes, 99)).toEqual({ ok: false });
    expect(restoreRemovedPendingNote(sampleNotes, null)).toEqual({ ok: false, reason: 'none' });

    // Undo fails closed with too_long if subsequent notes filled NOTES_BODY_MAX.
    const packed: PendingRecordingNote[] = Array.from({ length: 12 }, (_, idx) => ({
      elapsedSeconds: idx + 1,
      text: 'z'.repeat(491),
    }));
    expect(
      restoreRemovedPendingNote(packed, {
        index: 0,
        note: { elapsedSeconds: 99, text: 'z'.repeat(400) },
        removedAtMs: 1000,
      }),
    ).toEqual({ ok: false, reason: 'too_long' });
  });
});

describe('Local VI/EN dictionary parity & static Hermes/guardrail scan (#12747)', () => {
  it('maintains complete VI/EN parity with zero em/en dashes in local dictionary', () => {
    const viKeys = Object.keys(LIVE_NOTES_MESSAGES.vi).sort();
    const enKeys = Object.keys(LIVE_NOTES_MESSAGES.en).sort();
    expect(viKeys).toEqual(enKeys);

    for (const key of viKeys as Array<keyof typeof LIVE_NOTES_MESSAGES.vi>) {
      for (const lang of ['vi', 'en'] as const) {
        const val = LIVE_NOTES_MESSAGES[lang][key];
        expect(val.trim(), `${lang}.${key}`).not.toBe('');
        expect(val, `${lang}.${key} em/en dash`).not.toMatch(/[\u2013\u2014]/);
      }
    }

    expect(liveNotesText('vi', 'offlineStatusPill')).toBe(
      'Đã lưu trên máy · Tự động đồng bộ khi dừng ghi',
    );
    expect(liveNotesText('en', 'offlineStatusPill')).toBe(
      'Saved on device · Auto-syncs when stopped',
    );
  });

  it('passes static Hermes regex, SPDX, Vy-only, and mobile security hygiene scan across all 4H-3 files', () => {
    const forbiddenRegexTokens = [`\\${'p'}{`, `\\${'P'}{`, `(?<${'='}`, `(?<${'!'}`] as const;
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');
    const files = [
      'src/screens/meetings/live-notes-model.ts',
      'src/screens/meetings/live-notes-offline-store.ts',
      'src/screens/meetings/LiveRecordingNotesPanel.tsx',
      'src/screens/meetings/RecordMeetingScreen.tsx',
      'test/meetings-live-notes-model.test.ts',
      'test/meetings-live-notes-offline.test.ts',
    ] as const;

    for (const rel of files) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src.split('\n')[0], `${rel} SPDX header`).toBe('// SPDX-License-Identifier: AGPL-3.0-only');
      expect(src, `${rel} em dash`).not.toContain('\u2014');
      expect(src, `${rel} en dash`).not.toContain('\u2013');
      expect(src, `${rel} kernel-contract`).not.toContain(forbiddenContract);
      if (rel.startsWith('src/')) {
        for (const token of forbiddenRegexTokens) {
          expect(src, `${rel} forbidden Hermes regex token ${token}`).not.toContain(token);
        }
        expect(src, `${rel} console log`).not.toMatch(/\bconsole\.(?:log|info|debug|warn|error|trace)\b/);
        expect(src, `${rel} accessible=true`).not.toContain('accessible={true}');
        expect(src, `${rel} expo-secure-store direct import`).not.toContain("from 'expo-secure-store'");
        expect(src, `${rel} Vy-only policy`).not.toMatch(/\b(?:Hỏi|Ask)\s+(?:Ly|Uy|Dy|My|Ty|Vy)\b/u);
        const nonCommentLines = src
          .split('\n')
          .filter((line) => !line.trim().startsWith('//'))
          .join('\n');
        expect(nonCommentLines, `${rel} forbidden storage`).not.toMatch(
          /\b(?:AsyncStorage|localStorage|sessionStorage|MMKV|expo-sqlite)\b/,
        );
      }
    }
  });
});
