// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for block-level idempotency and NOTES_BODY_MAX capacity planning in briefDraftPutToNotes (#5242).
import { describe, expect, it } from 'vitest';
import { NOTES_BODY_MAX } from '@ludy/kernel-contract';
import { draftAlreadyInNotes, planAppendDraftToNotes } from '../src/brief-draft.ts';

describe('draftAlreadyInNotes (#5242)', () => {
  it('returns false when draft is only a proper substring of an existing paragraph', () => {
    expect(draftAlreadyInNotes('Ghi chú sẵn có', 'Ghi chú')).toBe(false);
    expect(draftAlreadyInNotes('Hỏi Công ty Hoa Mai về hợp đồng', 'Hoa Mai')).toBe(false);
    expect(draftAlreadyInNotes('Mục 1\nMục 2', 'Mục 1')).toBe(false);
  });

  it('returns true when draft matches an entire paragraph block', () => {
    expect(draftAlreadyInNotes('Ghi chú', 'Ghi chú')).toBe(true);
    expect(draftAlreadyInNotes('Ghi chú sẵn có\n\n  Ghi chú  \n\nKết thúc', 'Ghi chú')).toBe(true);
  });

  it('handles multi-paragraph drafts as a contiguous block sequence', () => {
    const multi = 'Tiêu đề chuẩn bị\n\n- Cơ hội A\n- Báo giá B';
    expect(draftAlreadyInNotes(`Ghi chú mở đầu\n\n${multi}\n\nGhi chú kết`, multi)).toBe(true);
    expect(draftAlreadyInNotes('Tiền tố Tiêu đề chuẩn bị\n\n- Cơ hội A\n- Báo giá B hậu tố', multi)).toBe(false);
  });

  it('normalizes internal CRLF line endings and Vietnamese NFC/NFD forms within blocks', () => {
    const crlfBlock = 'Mục 1\r\nMục 2';
    const lfBlock = 'Mục 1\nMục 2';
    expect(draftAlreadyInNotes(`Ghi chú sẵn có\r\n\r\n${crlfBlock}`, lfBlock)).toBe(true);
    expect(draftAlreadyInNotes(`Ghi chú sẵn có\n\n${lfBlock}`, crlfBlock)).toBe(true);

    const nfc = 'Hỏi Công ty Hoa Mai về báo giá'.normalize('NFC');
    const nfd = nfc.normalize('NFD');
    expect(nfd).not.toBe(nfc);
    expect(draftAlreadyInNotes(`Mở đầu\n\n${nfd}`, nfc)).toBe(true);
    expect(draftAlreadyInNotes(`Mở đầu\n\n${nfc}`, nfd)).toBe(true);
  });
});

describe('planAppendDraftToNotes (#5242)', () => {
  it('appends a short draft that is a proper substring of existing notes and stays idempotent on repeat', () => {
    const first = planAppendDraftToNotes('Ghi chú sẵn có', 'Ghi chú');
    expect(first).toEqual({
      kind: 'ok',
      nextBody: 'Ghi chú sẵn có\n\nGhi chú',
      truncated: false,
      alreadyPresent: false,
    });

    if (first.kind !== 'ok') throw new Error('expected ok');
    const second = planAppendDraftToNotes(first.nextBody, 'Ghi chú');
    expect(second).toEqual({
      kind: 'ok',
      nextBody: 'Ghi chú sẵn có\n\nGhi chú',
      truncated: false,
      alreadyPresent: true,
    });
  });

  it('marks truncated when partial draft fits before NOTES_BODY_MAX', () => {
    const existing = 'a'.repeat(NOTES_BODY_MAX - 10);
    const draft = 'b'.repeat(30);
    const res = planAppendDraftToNotes(existing, draft);
    expect(res.kind).toBe('ok');
    if (res.kind !== 'ok') throw new Error('expected ok');
    expect(res.truncated).toBe(true);
    expect(res.alreadyPresent).toBe(false);
    expect(Array.from(res.nextBody).length).toBe(NOTES_BODY_MAX);
    expect(res.nextBody).toBe(`${existing}\n\n${'b'.repeat(8)}`);
  });

  it('refuses with full when zero draft characters fit after separator', () => {
    expect(planAppendDraftToNotes('a'.repeat(NOTES_BODY_MAX), 'Bản nháp mới')).toEqual({ kind: 'full' });
    expect(planAppendDraftToNotes('a'.repeat(NOTES_BODY_MAX - 1), 'Bản nháp mới')).toEqual({ kind: 'full' });
    expect(planAppendDraftToNotes('a'.repeat(NOTES_BODY_MAX - 2), 'Bản nháp mới')).toEqual({ kind: 'full' });
  });

  it('keeps repeat idempotent even when notes are at NOTES_BODY_MAX and already contain the draft block', () => {
    const draft = 'Đoạn nháp ngắn';
    const prefix = 'a'.repeat(NOTES_BODY_MAX - draft.length - 2);
    const existing = `${prefix}\n\n${draft}`;
    expect(Array.from(existing).length).toBe(NOTES_BODY_MAX);
    expect(planAppendDraftToNotes(existing, draft)).toEqual({
      kind: 'ok',
      nextBody: existing,
      truncated: false,
      alreadyPresent: true,
    });
  });

  it('truncates cleanly when empty notes receive a draft longer than NOTES_BODY_MAX', () => {
    const oversized = 'c'.repeat(NOTES_BODY_MAX + 25);
    const res = planAppendDraftToNotes('', oversized);
    expect(res).toEqual({
      kind: 'ok',
      nextBody: 'c'.repeat(NOTES_BODY_MAX),
      truncated: true,
      alreadyPresent: false,
    });
  });
});
