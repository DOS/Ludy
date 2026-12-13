// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 18A Slice 1 (Refs #8532, Refs #8531): deterministic [[Wikilink]] extraction
// and SOP lifecycle contract validation.
import { describe, expect, it } from 'vitest';
import {
  isSopReviewOverdue,
  NOTE_LINKS_MAX,
  zNoteCreate,
  zNoteSetSopStatus,
} from '@ludy/kernel-contract';
import { extractWikiLinks, extractWikilinkTitles, normalizeWikiTitle } from '../src/wikilinks.ts';

const SAMPLE_UUID = '01950000-0000-7000-8000-000000000001';

describe('extractWikilinkTitles & extractWikiLinks (#8532)', () => {
  it('extracts trimmed unique titles case-insensitively and ignores fenced/inline code', () => {
    const body = [
      'Tham khảo [[Quy trình nhập kho]] và [[  quy   trình nhập kho ]].',
      'Inline code `[[Không được tính]]` phải bị bỏ qua.',
      '```md',
      '[[Cũng bỏ qua trong fenced backticks]]',
      '```',
      '~~~text',
      '[[Cũng bỏ qua trong tilde fence]]',
      '~~~',
      `Liên kết kèm ID: [[${SAMPLE_UUID}|Chính sách hoàn tiền]] và [[Hướng dẫn giao hàng]].`,
    ].join('\n');

    expect(extractWikilinkTitles(body)).toEqual([
      'Quy trình nhập kho',
      'Chính sách hoàn tiền',
      'Hướng dẫn giao hàng',
    ]);
    expect(extractWikiLinks(body)).toEqual([
      { title: 'Quy trình nhập kho' },
      { title: 'quy   trình nhập kho' },
      { noteId: SAMPLE_UUID, title: 'Chính sách hoàn tiền' },
      { title: 'Hướng dẫn giao hàng' },
    ]);
  });

  it('caps extracted wikilink titles at NOTE_LINKS_MAX', () => {
    const many = Array.from({ length: NOTE_LINKS_MAX + 15 }, (_, idx) => `[[SOP ${idx + 1}]]`).join(' ');
    const titles = extractWikilinkTitles(many);
    expect(titles).toHaveLength(NOTE_LINKS_MAX);
    expect(titles[0]).toBe('SOP 1');
    expect(titles[NOTE_LINKS_MAX - 1]).toBe(`SOP ${NOTE_LINKS_MAX}`);
  });

  it('normalizes whitespace and case deterministically', () => {
    expect(normalizeWikiTitle('  Quy   trình\tBán   hàng  ')).toBe('quy trình bán hàng');
  });
});

describe('SOP lifecycle contracts & overdue helper (#8532)', () => {
  it('computes reviewOverdue strictly for active SOPs past reviewDueOn', () => {
    expect(isSopReviewOverdue('sop', 'active', '2026-12-01', '2026-12-13')).toBe(true);
    expect(isSopReviewOverdue('sop', 'active', '2026-12-13', '2026-12-13')).toBe(false);
    expect(isSopReviewOverdue('sop', 'active', '2027-01-10', '2026-12-13')).toBe(false);
    expect(isSopReviewOverdue('sop', 'draft', '2026-01-01', '2026-12-13')).toBe(false);
    expect(isSopReviewOverdue('sop', 'archived', '2026-01-01', '2026-12-13')).toBe(false);
    expect(isSopReviewOverdue('sop', 'active', null, '2026-12-13')).toBe(false);
    expect(isSopReviewOverdue('note', null, '2026-01-01', '2026-12-13')).toBe(false);
  });

  it('validates zNoteSetSopStatus and zNoteCreate SOP field invariants', () => {
    expect(
      zNoteSetSopStatus.safeParse({
        noteId: SAMPLE_UUID,
        expectedRevision: 1,
        docKind: 'sop',
        sopStatus: 'active',
        reviewDueOn: '2027-06-01',
      }).success,
    ).toBe(true);

    expect(
      zNoteSetSopStatus.safeParse({
        noteId: SAMPLE_UUID,
        expectedRevision: 2,
        docKind: 'note',
        sopStatus: 'active',
      }).success,
    ).toBe(false);

    expect(
      zNoteSetSopStatus.safeParse({
        noteId: SAMPLE_UUID,
        expectedRevision: 2,
        docKind: 'sop',
        sopStatus: null,
      }).success,
    ).toBe(false);

    expect(
      zNoteCreate.safeParse({
        title: 'Ghi chú thường',
        docKind: 'note',
        sopStatus: 'draft',
      }).success,
    ).toBe(false);

    expect(
      zNoteCreate.safeParse({
        title: 'SOP Đóng gói đơn hàng',
        docKind: 'sop',
        sopStatus: 'draft',
        reviewDueOn: '2027-06-30',
      }).success,
    ).toBe(true);
  });
});
