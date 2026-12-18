// SPDX-License-Identifier: AGPL-3.0-only
// Tests pre-recording UX helpers (#7919): clean default titles from allowlisted active meeting tabs, 1-click quick titles,
// and remembered consent method storage with strict-org enforcement.
import { describe, expect, it } from 'vitest';
import {
  clearLastConsentMethod,
  formatMeetingStamp,
  isConsentMethod,
  LAST_CONSENT_METHOD_KEY,
  loadLastConsentMethod,
  quickMeetingTitle,
  readLastConsentMethod,
  resolveRedetectTitle,
  saveLastConsentMethod,
  suggestMeetingTitle,
} from '../src/meeting-prefill.ts';
import type { StorageArea } from '../src/state.ts';

function memoryStorage(initial: Record<string, unknown> = {}): StorageArea & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = { ...initial };
  return {
    data,
    async get(keys) {
      if (!keys) return { ...data };
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((k) => k in data).map((k) => [k, data[k]]));
    },
    async set(items) {
      Object.assign(data, items);
    },
    async remove(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete data[k];
    },
  };
}

describe('meeting prefill helpers (#7919)', () => {
  const fixedNow = new Date(2026, 11, 10, 12, 1, 0);

  it('formats local meeting timestamps and quick titles in Vietnamese and English', () => {
    expect(formatMeetingStamp(fixedNow)).toBe('12:01 10/12');
    expect(quickMeetingTitle(fixedNow, 'vi')).toBe('Cuộc họp 12:01 10/12');
    expect(quickMeetingTitle(fixedNow, 'en')).toBe('Meeting 12:01 10/12');
  });

  it('derives clean titles from Google Meet, Zoom, and Microsoft Teams https tabs', () => {
    // Raw Meet room code turns into a readable timestamped label instead of an opaque room code.
    expect(suggestMeetingTitle({ url: 'https://meet.google.com/qxp-egvu-cfr?pli=1', title: 'Meet - qxp-egvu-cfr' }, fixedNow, 'vi')).toBe('Họp Google Meet 12:01 10/12');
    expect(suggestMeetingTitle({ url: 'https://meet.google.com/qxp-egvu-cfr', title: 'Meet \u2013 qxp-egvu-cfr' }, fixedNow, 'en')).toBe('Google Meet 12:01 10/12');

    // Named Google Meet call strips platform suffix.
    expect(suggestMeetingTitle({ url: 'https://meet.google.com/abc-defg-hij', title: 'Họp tuần sản phẩm - Google Meet' }, fixedNow, 'vi')).toBe('Họp tuần sản phẩm');

    // Zoom named and generic titles.
    expect(suggestMeetingTitle({ url: 'https://us02web.zoom.us/wc/12345/join', title: 'Design Review - Zoom' }, fixedNow, 'en')).toBe('Design Review');
    expect(suggestMeetingTitle({ url: 'https://zoom.us/j/12345', title: 'Zoom Workplace' }, fixedNow, 'vi')).toBe('Họp Zoom 12:01 10/12');

    // Microsoft Teams named and generic titles.
    expect(suggestMeetingTitle({ url: 'https://teams.microsoft.com/l/meetup-join/1', title: 'Sprint Planning | Microsoft Teams' }, fixedNow, 'en')).toBe('Sprint Planning');
    expect(suggestMeetingTitle({ url: 'https://teams.live.com/meet/123', title: 'Microsoft Teams' }, fixedNow, 'vi')).toBe('Họp Teams 12:01 10/12');

    // Missing or blank tab.title on matched meeting URLs still falls back cleanly instead of returning null.
    expect(suggestMeetingTitle({ url: 'https://meet.google.com/abc-defg-hij' }, fixedNow, 'vi')).toBe('Họp Google Meet 12:01 10/12');
    expect(suggestMeetingTitle({ url: 'https://meet.google.com/abc-defg-hij', title: '   ' }, fixedNow, 'en')).toBe('Google Meet 12:01 10/12');
    expect(suggestMeetingTitle({ url: 'https://zoom.us/j/12345' }, fixedNow, 'en')).toBe('Zoom Meeting 12:01 10/12');
    expect(suggestMeetingTitle({ url: 'https://teams.live.com/meet/123', title: '' }, fixedNow, 'vi')).toBe('Họp Teams 12:01 10/12');

    // Extracted DOM room title takes precedence over a generic/code-only tab title.
    expect(
      suggestMeetingTitle({ url: 'https://meet.google.com/upq-uhaz-ibm', title: 'Meet - upq-uhaz-ibm' }, fixedNow, 'vi', 'BD Meeting'),
    ).toBe('BD Meeting');
  });

  it('strips control characters and caps suggested titles at 200 characters', () => {
    const longTitle = `Họp\u0000\u001f ${'A'.repeat(250)} - Google Meet`;
    const suggested = suggestMeetingTitle({ url: 'https://meet.google.com/abc-defg-hij', title: longTitle }, fixedNow, 'vi');
    expect(suggested).not.toBeNull();
    expect(suggested!.length).toBe(200);
    expect(suggested).not.toMatch(/\p{Cc}/u);
  });

  it('never suggests titles for non-meeting, landing, non-https, or lookalike tabs', () => {
    expect(suggestMeetingTitle({ url: 'https://mail.google.com/mail/u/0/#inbox', title: 'Private Inbox' }, fixedNow, 'vi')).toBeNull();
    expect(suggestMeetingTitle({ url: 'https://meet.google.com/', title: 'Google Meet' }, fixedNow, 'vi')).toBeNull();
    expect(suggestMeetingTitle({ url: 'https://meet.google.com/landing', title: 'Google Meet' }, fixedNow, 'vi')).toBeNull();
    expect(suggestMeetingTitle({ url: 'https://zoom.us/wc/home', title: 'Zoom' }, fixedNow, 'vi')).toBeNull();
    expect(suggestMeetingTitle({ url: 'http://meet.google.com/abc-defg-hij', title: 'Meet - abc-defg-hij' }, fixedNow, 'vi')).toBeNull();
    expect(suggestMeetingTitle({ url: 'chrome-extension://abc/popup.html', title: 'Ludy' }, fixedNow, 'vi')).toBeNull();
    expect(suggestMeetingTitle({ url: 'https://evil-meet.google.com.example/abc', title: 'Meet - abc' }, fixedNow, 'vi')).toBeNull();
    expect(suggestMeetingTitle({ url: 'not-a-url', title: 'Meet' }, fixedNow, 'vi')).toBeNull();
    expect(suggestMeetingTitle(null, fixedNow, 'vi')).toBeNull();
  });

  it('validates, stores, loads, enforces strictOrg on, and clears lastConsentMethod', async () => {
    expect(isConsentMethod('in_call_chat')).toBe(true);
    expect(isConsentMethod('told_at_start')).toBe(true);
    expect(isConsentMethod('platform_notice')).toBe(false);
    expect(isConsentMethod('verbally')).toBe(false);
    expect(isConsentMethod(123)).toBe(false);

    expect(readLastConsentMethod('in_call_chat', false)).toBe('in_call_chat');
    expect(readLastConsentMethod('told_at_start', false)).toBe('told_at_start');
    expect(readLastConsentMethod('told_at_start', true)).toBe('');
    expect(readLastConsentMethod('in_call_chat', true)).toBe('in_call_chat');
    expect(readLastConsentMethod('platform_notice', false)).toBe('');
    expect(readLastConsentMethod(undefined, false)).toBe('');

    const area = memoryStorage();
    expect(await loadLastConsentMethod(area)).toBe('');

    await saveLastConsentMethod(area, 'in_call_chat');
    expect(area.data[LAST_CONSENT_METHOD_KEY]).toBe('in_call_chat');
    expect(await loadLastConsentMethod(area, false)).toBe('in_call_chat');
    expect(await loadLastConsentMethod(area, true)).toBe('in_call_chat');

    await saveLastConsentMethod(area, 'told_at_start');
    expect(await loadLastConsentMethod(area, false)).toBe('told_at_start');
    expect(await loadLastConsentMethod(area, true)).toBe('');

    await clearLastConsentMethod(area);
    expect(await loadLastConsentMethod(area)).toBe('');
  });

  it('safely resolves manual 1-click Re-detect title updates without clobbering manual edits unexpectedly (#9840)', () => {
    const meetTab = { url: 'https://meet.google.com/upq-uhaz-ibm', title: 'Meet - upq-uhaz-ibm' };

    // Empty input gets extracted room title, or clean fallback when no room title is found.
    expect(
      resolveRedetectTitle({
        currentTitle: '',
        titleEditedByUser: false,
        extractedRoomTitle: 'BD Meeting',
        tab: meetTab,
        now: fixedNow,
        lang: 'vi',
      }),
    ).toEqual({ status: 'updated', title: 'BD Meeting', isFallback: false });

    expect(
      resolveRedetectTitle({
        currentTitle: '   ',
        titleEditedByUser: true,
        extractedRoomTitle: null,
        tab: meetTab,
        now: fixedNow,
        lang: 'vi',
      }),
    ).toEqual({ status: 'updated', title: 'Họp Google Meet 12:01 10/12', isFallback: true });

    // Auto-filled fallback updates cleanly to newly detected room title; does not clobber on not-found.
    expect(
      resolveRedetectTitle({
        currentTitle: 'Họp Google Meet 12:01 10/12',
        titleEditedByUser: false,
        extractedRoomTitle: 'Sprint Planning',
        tab: meetTab,
        now: fixedNow,
        lang: 'en',
      }),
    ).toEqual({ status: 'updated', title: 'Sprint Planning', isFallback: false });

    expect(
      resolveRedetectTitle({
        currentTitle: 'Họp Google Meet 12:01 10/12',
        titleEditedByUser: false,
        extractedRoomTitle: null,
        tab: meetTab,
        now: fixedNow,
        lang: 'vi',
      }),
    ).toEqual({ status: 'not_found' });

    // Manually edited title is preserved by default, explicitly replaced only with forceReplace, and never clobbered by fallback.
    expect(
      resolveRedetectTitle({
        currentTitle: 'Họp riêng với khách',
        titleEditedByUser: true,
        extractedRoomTitle: 'BD Meeting',
        tab: meetTab,
        now: fixedNow,
        lang: 'vi',
      }),
    ).toEqual({ status: 'kept_manual', detectedTitle: 'BD Meeting' });

    expect(
      resolveRedetectTitle({
        currentTitle: 'Họp riêng với khách',
        titleEditedByUser: true,
        extractedRoomTitle: 'BD Meeting',
        tab: meetTab,
        now: fixedNow,
        lang: 'vi',
        forceReplace: true,
      }),
    ).toEqual({ status: 'updated', title: 'BD Meeting', isFallback: false });

    expect(
      resolveRedetectTitle({
        currentTitle: 'Họp riêng với khách',
        titleEditedByUser: true,
        extractedRoomTitle: null,
        tab: meetTab,
        now: fixedNow,
        lang: 'vi',
      }),
    ).toEqual({ status: 'not_found' });

    // Non-meeting tab always returns not_found.
    expect(
      resolveRedetectTitle({
        currentTitle: '',
        titleEditedByUser: false,
        extractedRoomTitle: 'Should Ignore',
        tab: { url: 'https://app.example.com/notes', title: 'Notes' },
        now: fixedNow,
        lang: 'en',
      }),
    ).toEqual({ status: 'not_found' });
  });
});
