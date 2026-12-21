// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for pure Web Meetings Settings workbench helpers (#9838) and Platform Recordings triage helpers.
import { describe, expect, it } from 'vitest';
import {
  GLOSSARY_TERM_MAX,
  TEMPLATE_NAME_MAX,
  type GlossaryTermView,
  type MeetingPlatformRecordingView,
  type MinutesTemplateView,
} from '@ludy/kernel-contract';
import {
  GLOSSARY_SEARCH_THRESHOLD,
  MORNING_NOTICE_PRESETS,
  TEMPLATES_SEARCH_THRESHOLD,
  WEEKLY_NOTICE_PRESETS,
  assessGlossaryDraft,
  capacitySummary,
  codePointLength,
  duplicateSectionTitleIndexes,
  duplicateTemplatePayload,
  filterGlossaryTerms,
  filterMinutesTemplates,
  templateCounts,
} from '../src/lib/meeting-settings-workbench.ts';
import {
  RECORDINGS_SEARCH_THRESHOLD,
  filterPlatformRecordings,
  recordingBucket,
  recordingBucketCounts,
  recordingProviders,
} from '../src/lib/meeting-platform.ts';

const at = '2026-11-20T00:00:00.000Z';

const term = (id: string, value: string): GlossaryTermView => ({
  id,
  term: value,
  createdAt: at,
  updatedAt: at,
});

const tpl = (id: string, name: string, titles: string[], archived = false): MinutesTemplateView => ({
  id,
  name,
  sections: titles.map((title, i) => ({ key: `s${i + 1}`, title, hint: `Hint ${i + 1}` })),
  archived,
  createdAt: at,
  updatedAt: at,
});

const rec = (over: Partial<MeetingPlatformRecordingView> = {}): MeetingPlatformRecordingView => ({
  id: 'r1',
  connectionId: 'c1',
  provider: 'zoom',
  title: 'Họp giao ban tuần',
  startedAt: at,
  lengthSeconds: 1800,
  sizeBytes: 1024 * 1024,
  hasAudio: true,
  hasVideo: false,
  hasTranscript: false,
  videoImportMaxBytes: null,
  picked: false,
  status: 'suggested',
  meetingId: null,
  errorCode: null,
  matchedMeeting: null,
  ...over,
});

describe('meeting-settings-workbench pure helpers (#9838)', () => {
  it('computes capacity percentage and tone thresholds', () => {
    expect(capacitySummary(0, 60)).toEqual({ used: 0, max: 60, percent: 0, tone: 'normal' });
    expect(capacitySummary(47, 60)).toEqual({ used: 47, max: 60, percent: 78, tone: 'normal' });
    expect(capacitySummary(48, 60)).toEqual({ used: 48, max: 60, percent: 80, tone: 'warning' });
    expect(capacitySummary(60, 60)).toEqual({ used: 60, max: 60, percent: 100, tone: 'full' });
    expect(capacitySummary(75, 60)).toEqual({ used: 75, max: 60, percent: 100, tone: 'full' });
  });

  it('counts Unicode code points accurately', () => {
    expect(codePointLength('Ludy')).toBe(4);
    expect(codePointLength('Định mức')).toBe(8);
    expect(codePointLength('A🚀B')).toBe(3);
  });

  it('pre-validates glossary drafts and detects case-insensitive duplicates', () => {
    const existing = [term('t1', 'MISA AMIS'), term('t2', 'Định mức')];

    expect(assessGlossaryDraft('   ', existing)).toMatchObject({ problem: 'empty', duplicate: false, canSubmit: false, length: 0 });
    expect(assessGlossaryDraft('Ludy OS', existing)).toMatchObject({ problem: null, duplicate: false, canSubmit: true, length: 7 });
    expect(assessGlossaryDraft('misa   amis', existing)).toMatchObject({ problem: null, duplicate: true, canSubmit: false });
    expect(assessGlossaryDraft('misa amis', existing, 't1')).toMatchObject({ problem: null, duplicate: false, canSubmit: true });

    expect(assessGlossaryDraft('a'.repeat(GLOSSARY_TERM_MAX + 1), existing)).toMatchObject({ problem: 'too_long', canSubmit: false });
    expect(assessGlossaryDraft('1234', existing)).toMatchObject({ problem: 'no_letter', canSubmit: false });
    expect(assessGlossaryDraft('user@example.test', existing)).toMatchObject({ problem: 'address', canSubmit: false });
    expect(assessGlossaryDraft('https://example.test', existing)).toMatchObject({ problem: 'address', canSubmit: false });
    expect(assessGlossaryDraft('SKU 12345', existing)).toMatchObject({ problem: 'too_many_digits', canSubmit: false });
  });

  it('filters glossary terms with diacritic folding', () => {
    const terms = [
      term('1', 'Định mức chi phí'),
      term('2', 'Hóa đơn điện tử'),
      term('3', 'MISA AMIS'),
    ];
    expect(GLOSSARY_SEARCH_THRESHOLD).toBe(5);
    expect(filterGlossaryTerms(terms, '')).toHaveLength(3);
    expect(filterGlossaryTerms(terms, 'dinh muc').map((x) => x.id)).toEqual(['1']);
    expect(filterGlossaryTerms(terms, 'hoa dien').map((x) => x.id)).toEqual(['2']);
    expect(filterGlossaryTerms(terms, 'khong ton tai')).toEqual([]);
  });

  it('counts and filters minutes templates by status and diacritic-folded query', () => {
    const list = [
      tpl('1', 'Giao ban tuần', ['Kết quả tuần', 'Việc tuần sau'], false),
      tpl('2', 'Họp khách hàng', ['Nhu cầu', 'Báo giá'], false),
      tpl('3', 'Mẫu cũ định kỳ', ['Tổng kết'], true),
    ];
    expect(TEMPLATES_SEARCH_THRESHOLD).toBe(4);
    expect(templateCounts(list)).toEqual({ total: 3, active: 2, archived: 1 });
    expect(filterMinutesTemplates(list, { status: 'all', query: '' }).map((x) => x.id)).toEqual(['1', '2', '3']);
    expect(filterMinutesTemplates(list, { status: 'active', query: '' }).map((x) => x.id)).toEqual(['1', '2']);
    expect(filterMinutesTemplates(list, { status: 'archived', query: '' }).map((x) => x.id)).toEqual(['3']);
    expect(filterMinutesTemplates(list, { status: 'all', query: 'dinh ky' }).map((x) => x.id)).toEqual(['3']);
    // Matches section titles too.
    expect(filterMinutesTemplates(list, { status: 'active', query: 'bao gia' }).map((x) => x.id)).toEqual(['2']);
  });

  it('builds 1-click duplicate payloads omitting section keys, auto-disambiguates active collisions, and clamps safely to TEMPLATE_NAME_MAX UTF-16 code units', () => {
    const source = tpl('1', 'Giao ban tuần', ['Kết quả', 'Rủi ro'], true);
    const payload = duplicateTemplatePayload(source, '(Copy)');
    expect(payload.name).toBe('Giao ban tuần (Copy)');
    expect(payload.sections).toEqual([
      { title: 'Kết quả', hint: 'Hint 1' },
      { title: 'Rủi ro', hint: 'Hint 2' },
    ]);
    for (const s of payload.sections) expect('key' in s).toBe(false);

    // Case-insensitive collision avoidance on repeated duplicates.
    const second = duplicateTemplatePayload(source, '(Copy)', ['Giao ban tuần', 'giao ban tuần (copy)']);
    expect(second.name).toBe('Giao ban tuần (Copy) 2');
    const third = duplicateTemplatePayload(source, '(Copy)', ['Giao ban tuần', 'Giao ban tuần (Copy)', 'Giao ban tuần (Copy) 2']);
    expect(third.name).toBe('Giao ban tuần (Copy) 3');

    const longSource = tpl('2', 'M'.repeat(TEMPLATE_NAME_MAX), ['Một']);
    const clamped = duplicateTemplatePayload(longSource, '(Bản sao)');
    expect(clamped.name.length).toBeLessThanOrEqual(TEMPLATE_NAME_MAX);
    expect(codePointLength(clamped.name)).toBeLessThanOrEqual(TEMPLATE_NAME_MAX);
    expect(clamped.name.endsWith('(Bản sao)')).toBe(true);

    // 79-char suffix boundary and astral emoji characters never exceed UTF-16 TEMPLATE_NAME_MAX or split surrogates.
    const edgeSuffix = duplicateTemplatePayload(source, 'S'.repeat(TEMPLATE_NAME_MAX - 1));
    expect(edgeSuffix.name.length).toBeLessThanOrEqual(TEMPLATE_NAME_MAX);
    const emojiSource = tpl('3', '🚀'.repeat(50), ['Một']);
    const emojiCopy = duplicateTemplatePayload(emojiSource, '(Copy)');
    expect(emojiCopy.name.length).toBeLessThanOrEqual(TEMPLATE_NAME_MAX);
    expect(emojiCopy.name.endsWith('(Copy)')).toBe(true);
    expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(emojiCopy.name)).toBe(false);
  });

  it('detects duplicate section titles after cleaning', () => {
    const dupes = duplicateSectionTitleIndexes([
      { title: 'Kết quả' },
      { title: 'Rủi ro' },
      { title: '  Kết   quả ' },
      { title: '   ' },
      { title: '' },
    ]);
    expect([...dupes]).toEqual([0, 2]);
  });

  it('exposes the expected notice time presets', () => {
    expect([...MORNING_NOTICE_PRESETS]).toEqual([390, 420, 450, 480, 510]);
    expect([...WEEKLY_NOTICE_PRESETS]).toEqual([450, 480, 510, 540]);
  });
});

describe('platform recordings triage helpers (#9838)', () => {
  it('classifies recording buckets, counts non-zero buckets, extracts providers, and filters rows', () => {
    const videoActive = rec({
      id: 'teams-v',
      provider: 'microsoft_teams',
      title: 'Đánh giá quý 4',
      hasAudio: false,
      hasVideo: true,
      hasTranscript: false,
      videoImportMaxBytes: 2 * 1024 ** 3,
      status: 'importing',
      meetingId: 'm-active',
    });
    const transcriptSibling = rec({
      id: 'teams-t',
      provider: 'microsoft_teams',
      title: 'Đánh giá quý 4',
      hasAudio: false,
      hasVideo: false,
      hasTranscript: true,
      status: 'suggested',
    });
    const rows: MeetingPlatformRecordingView[] = [
      rec({ id: 'ready', provider: 'zoom', title: 'Họp khách hàng A' }),
      videoActive,
      transcriptSibling,
      rec({ id: 'imported', provider: 'google_meet', title: 'Họp kỹ thuật', status: 'imported', meetingId: 'm1' }),
      rec({ id: 'matched', provider: 'zoom', title: 'Họp trùng lịch', matchedMeeting: { meetingId: 'm2' } }),
      rec({ id: 'failed', provider: 'zoom', title: 'Họp bị lỗi', status: 'failed', errorCode: 'download_failed' }),
      rec({ id: 'blocked', provider: 'zoom', title: 'Video quá dài', lengthSeconds: 6000 }),
      rec({ id: 'dismissed', provider: 'zoom', title: 'Đã bỏ qua', status: 'dismissed' }),
    ];

    expect(RECORDINGS_SEARCH_THRESHOLD).toBe(4);
    expect(recordingBucket(rows[0] as MeetingPlatformRecordingView, rows)).toBe('ready');
    expect(recordingBucket(videoActive, rows)).toBe('in_progress');
    expect(recordingBucket(transcriptSibling, rows)).toBe('blocked');
    expect(recordingBucket(rows[3] as MeetingPlatformRecordingView, rows)).toBe('imported');
    expect(recordingBucket(rows[4] as MeetingPlatformRecordingView, rows)).toBe('imported');
    expect(recordingBucket(rows[5] as MeetingPlatformRecordingView, rows)).toBe('failed');
    expect(recordingBucket(rows[6] as MeetingPlatformRecordingView, rows)).toBe('blocked');
    expect(recordingBucket(rows[7] as MeetingPlatformRecordingView, rows)).toBeNull();

    expect(recordingBucketCounts(rows)).toEqual({
      ready: 1,
      in_progress: 1,
      imported: 2,
      failed: 1,
      blocked: 2,
    });
    expect(recordingProviders(rows)).toEqual(['zoom', 'microsoft_teams', 'google_meet']);

    expect(filterPlatformRecordings(rows, { bucket: 'imported', provider: 'all', query: '' }).map((r) => r.id)).toEqual(['imported', 'matched']);
    expect(filterPlatformRecordings(rows, { bucket: 'all', provider: 'google_meet', query: '' }).map((r) => r.id)).toEqual(['imported']);
    expect(filterPlatformRecordings(rows, { bucket: 'all', provider: 'all', query: 'danh gia quy' }).map((r) => r.id)).toEqual(['teams-v', 'teams-t']);
  });
});
