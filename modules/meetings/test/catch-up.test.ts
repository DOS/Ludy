// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for code-built "Việc của bạn" matching and redaction detection in meeting catch-up (#5130).
import { describe, expect, it } from 'vitest';
import { CATCH_UP_YOUR_ITEMS_MAX, REDACTION_MARK_BY_KIND } from '@ludy/kernel-contract';
import { hasRedactedMinutes, yourCatchUpItems, type CatchUpActionRow } from '../src/catch-up.ts';

const USER = 'user-an';
const OTHER = 'user-lan';

const row = (id: string, over: Partial<CatchUpActionRow> = {}): CatchUpActionRow => ({
  id,
  title: 'Gui bao gia',
  who_drafted: '',
  who_parsed: null,
  when_drafted: 'thu sau',
  when_parsed: null,
  status: 'suggested',
  task_id: null,
  ...over,
});

describe('yourCatchUpItems (#5130)', () => {
  it('matches by who_parsed userId first and avoids matching items assigned to another userId by name', () => {
    const items = [
      row('i1', { title: 'Viec 1', who_drafted: 'Lan', who_parsed: USER, status: 'accepted', task_id: 'task-1' }),
      row('i2', { title: 'Viec 2', who_drafted: 'An', who_parsed: OTHER }),
      row('i3', { title: 'Viec 3', who_drafted: 'chị Nguyễn Thị An (Kế toán)', who_parsed: null }),
      row('i4', { title: 'Viec 4', who_drafted: 'Lan', who_parsed: null }),
      row('i5', { title: 'Viec 5', who_drafted: 'Toàn', who_parsed: null }),
    ];
    expect(yourCatchUpItems(items, USER, 'Nguyễn Thị An')).toEqual([
      {
        itemId: 'i1',
        title: 'Viec 1',
        who: 'Lan',
        when: 'thu sau',
        whenDate: null,
        status: 'accepted',
        taskId: 'task-1',
        matchedBy: 'user_id',
      },
      {
        itemId: 'i3',
        title: 'Viec 3',
        who: 'chị Nguyễn Thị An (Kế toán)',
        when: 'thu sau',
        whenDate: null,
        status: 'suggested',
        taskId: null,
        matchedBy: 'name',
      },
    ]);
  });

  it('matches a drafted name only when it is the whole name of the reader, not a given name another member can share (#5796)', () => {
    const items = [
      row('i1', { who_drafted: 'Nam' }),
      row('i2', { who_drafted: 'anh Văn Nam' }),
      row('i3', { who_drafted: 'Nguyen Van Nam' }),
      row('i4', { who_drafted: 'Nguyễn Văn Nam (Kinh doanh)' }),
      row('i5', { who_drafted: 'Nguyễn Văn Nam Anh' }),
      row('i6', { who_drafted: 'Trần Văn Nam' }),
    ];
    // The reader Nguyễn Văn Nam: the one name that is theirs word for word (accents, case and an honorific aside), and their parsed user id.
    expect(yourCatchUpItems(items, USER, 'Nguyễn Văn Nam').map((i) => i.itemId)).toEqual(['i3', 'i4']);
    expect(yourCatchUpItems([...items, row('i7', { who_drafted: 'Trần Văn Nam', who_parsed: USER })], USER, 'Nguyễn Văn Nam').map((i) => [i.itemId, i.matchedBy])).toEqual([
      ['i3', 'name'],
      ['i4', 'name'],
      ['i7', 'user_id'],
    ]);
    // A reader whose own name starts with a word that is also an honorific still matches their name as written.
    expect(yourCatchUpItems([row('t', { who_drafted: 'Anh Thư' }), row('v', { who_drafted: 'Thư' })], USER, 'Anh Thư').map((i) => i.itemId)).toEqual(['t']);
    // A reader with a one-word name still matches that exact name only.
    expect(yourCatchUpItems([row('a', { who_drafted: 'An' }), row('b', { who_drafted: 'Nguyễn Thị An' })], USER, 'An').map((i) => i.itemId)).toEqual(['a']);
  });

  it('skips name fallback when askerName is empty and caps output at CATCH_UP_YOUR_ITEMS_MAX', () => {
    const emptyName = yourCatchUpItems([row('i1', { who_drafted: 'An' }), row('i2', { who_parsed: USER })], USER, '');
    expect(emptyName.map((i) => i.itemId)).toEqual(['i2']);

    const many = Array.from({ length: CATCH_UP_YOUR_ITEMS_MAX + 5 }, (_, idx) => row(`item-${idx}`, { who_parsed: USER }));
    expect(yourCatchUpItems(many, USER, 'An')).toHaveLength(CATCH_UP_YOUR_ITEMS_MAX);
  });

  it('detects every redaction marker across published minutes text', () => {
    expect(hasRedactedMinutes(['Chot ke hoach ban hang', 'Gui bao gia'])).toBe(false);
    for (const mark of Object.values(REDACTION_MARK_BY_KIND)) {
      expect(hasRedactedMinutes([`Thong tin ${mark}`])).toBe(true);
    }
  });

  it('detects a redaction marker written in NFD, as macOS and iOS input methods can send it (#10350)', () => {
    for (const mark of Object.values(REDACTION_MARK_BY_KIND)) {
      const nfd = `Thông tin ${mark}`.normalize('NFD');
      expect(nfd).not.toContain(mark);
      expect(hasRedactedMinutes([nfd])).toBe(true);
    }
  });
});
