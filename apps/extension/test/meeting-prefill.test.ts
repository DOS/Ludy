// SPDX-License-Identifier: AGPL-3.0-only
// Tests pre-recording UX helpers (#7919): clean default titles from allowlisted active meeting tabs, 1-click quick titles,
// and remembered consent method storage with strict-org enforcement.
import { describe, expect, it, vi } from 'vitest';
import type { BuiltInSummaryTemplate, ConsentMethod } from '../src/consent.ts';
import type { DetectedMeeting, MeetingPlatform } from '../src/meeting-detect.ts';
import {
  clearLastConsentMethod,
  clearLastSummaryTemplate,
  fallbackMeetingTitle,
  formatMeetingStamp,
  isConsentMethod,
  LAST_CONSENT_METHOD_KEY,
  LAST_SUMMARY_TEMPLATE_KEY,
  loadLastConsentMethod,
  loadLastSummaryTemplate,
  quickMeetingTitle,
  readLastConsentMethod,
  resolveLiveBannerDetail,
  resolveRedetectTitle,
  saveLastConsentMethod,
  saveLastSummaryTemplate,
  suggestMeetingTitle,
  type RedetectTitleParams,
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

  it('ignores invalid consent methods in saveLastConsentMethod and guards malformed area.get responses (#10323)', async () => {
    const area = memoryStorage();
    const setSpy = vi.spyOn(area, 'set');

    for (const invalid of ['platform_notice', 'verbally', '', '__proto__', null, undefined, 123, {}]) {
      await saveLastConsentMethod(area, invalid as unknown as ConsentMethod);
    }
    expect(setSpy).not.toHaveBeenCalled();
    expect(LAST_CONSENT_METHOD_KEY in area.data).toBe(false);

    // Valid write succeeds, and subsequent invalid writes never overwrite or poison it.
    await saveLastConsentMethod(area, 'in_call_chat');
    await saveLastConsentMethod(area, 'bogus' as unknown as ConsentMethod);
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(area.data[LAST_CONSENT_METHOD_KEY]).toBe('in_call_chat');

    // Nullish, primitive, array, and prototype-only area.get results return safe defaults without throwing.
    const inherited = Object.create({
      [LAST_CONSENT_METHOD_KEY]: 'in_call_chat',
      [LAST_SUMMARY_TEMPLATE_KEY]: 'customer',
    }) as Record<string, unknown>;
    const malformedReturns: unknown[] = [null, undefined, 'bad', 42, ['in_call_chat'], inherited];
    for (const badReturn of malformedReturns) {
      const weirdArea: StorageArea = {
        get: async () => badReturn as Record<string, unknown>,
        set: async () => undefined,
        remove: async () => undefined,
      };
      expect(await loadLastConsentMethod(weirdArea)).toBe('');
      expect(await loadLastSummaryTemplate(weirdArea)).toBe('general');
    }

    // Nullish storage area also falls back cleanly on load.
    expect(await loadLastConsentMethod(null as unknown as StorageArea)).toBe('');
    expect(await loadLastSummaryTemplate(undefined as unknown as StorageArea)).toBe('general');
  });

  it('serializes per-StorageArea preference load/save/clear in strict FIFO order and recovers from storage errors (#10323)', async () => {
    const data: Record<string, unknown> = {};
    const events: string[] = [];
    const pendingSetReleases: Array<() => void> = [];
    let blockNextSet = false;
    let failNextSet = false;
    let failNextGet = false;

    const area: StorageArea = {
      async get(keys) {
        events.push(`get:${String(keys)}`);
        if (failNextGet) {
          failNextGet = false;
          throw new Error('storage read failed');
        }
        const list = Array.isArray(keys) ? keys : keys ? [keys] : Object.keys(data);
        return Object.fromEntries(list.filter((k) => k in data).map((k) => [k, data[k]]));
      },
      async set(items) {
        const key = Object.keys(items)[0] ?? '';
        events.push(`set-start:${key}`);
        if (failNextSet) {
          failNextSet = false;
          throw new Error('quota exceeded');
        }
        if (blockNextSet) {
          blockNextSet = false;
          await new Promise<void>((resolve) => {
            pendingSetReleases.push(resolve);
          });
        }
        Object.assign(data, items);
        events.push(`set-end:${key}`);
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        events.push(`remove:${list.join(',')}`);
        for (const k of list) delete data[k];
      },
    };

    // Slow save followed immediately by clear (sign-out/org-switch): clear runs after save so cleared preference is never resurrected.
    blockNextSet = true;
    const slowConsentSave = saveLastConsentMethod(area, 'in_call_chat');
    const consentClear = clearLastConsentMethod(area);
    const consentLoadAfterClear = loadLastConsentMethod(area);

    await vi.waitFor(() => {
      expect(pendingSetReleases).toHaveLength(1);
    });
    expect(events).toEqual([`set-start:${LAST_CONSENT_METHOD_KEY}`]);

    pendingSetReleases.shift()?.();

    await Promise.all([slowConsentSave, consentClear]);
    expect(await consentLoadAfterClear).toBe('');
    expect(LAST_CONSENT_METHOD_KEY in data).toBe(false);
    expect(events).toEqual([
      `set-start:${LAST_CONSENT_METHOD_KEY}`,
      `set-end:${LAST_CONSENT_METHOD_KEY}`,
      `remove:${LAST_CONSENT_METHOD_KEY}`,
      `get:${LAST_CONSENT_METHOD_KEY}`,
    ]);

    // Same guarantee for summary template save followed by clear.
    events.length = 0;
    blockNextSet = true;
    const slowTemplateSave = saveLastSummaryTemplate(area, 'customer');
    const templateClear = clearLastSummaryTemplate(area);
    const templateLoadAfterClear = loadLastSummaryTemplate(area);

    await vi.waitFor(() => {
      expect(pendingSetReleases).toHaveLength(1);
    });
    expect(events).toEqual([`set-start:${LAST_SUMMARY_TEMPLATE_KEY}`]);

    pendingSetReleases.shift()?.();

    await Promise.all([slowTemplateSave, templateClear]);
    expect(await templateLoadAfterClear).toBe('general');
    expect(LAST_SUMMARY_TEMPLATE_KEY in data).toBe(false);

    // A rejected storage write never blocks subsequent queued operations on the same StorageArea.
    failNextSet = true;
    const failedSave = saveLastConsentMethod(area, 'in_writing');
    const recoverySave = saveLastConsentMethod(area, 'in_invite');
    const recoveryLoad = loadLastConsentMethod(area);

    await expect(failedSave).rejects.toThrow('quota exceeded');
    await recoverySave;
    expect(await recoveryLoad).toBe('in_invite');

    // A rejected storage read returns safe defaults without blocking later reads on the same StorageArea.
    failNextGet = true;
    expect(await loadLastConsentMethod(area)).toBe('');
    expect(await loadLastConsentMethod(area)).toBe('in_invite');

    await saveLastSummaryTemplate(area, 'briefing');
    failNextGet = true;
    expect(await loadLastSummaryTemplate(area)).toBe('general');
    expect(await loadLastSummaryTemplate(area)).toBe('briefing');

    // Operations on separate StorageArea instances do not block each other.
    const otherReleases: Array<() => void> = [];
    const blockedArea: StorageArea = {
      get: async () => ({}),
      set: async () =>
        new Promise<void>((resolve) => {
          otherReleases.push(resolve);
        }),
      remove: async () => undefined,
    };
    const independentArea = memoryStorage();
    const stalled = saveLastConsentMethod(blockedArea, 'in_call_chat');
    await saveLastConsentMethod(independentArea, 'in_writing');
    expect(await loadLastConsentMethod(independentArea)).toBe('in_writing');
    await vi.waitFor(() => {
      expect(otherReleases).toHaveLength(1);
    });
    otherReleases.shift()?.();
    await stalled;
  });

  it('guards formatMeetingStamp and title builders against Invalid Date and non-Date values (#10323)', () => {
    const stampRe = /^\d{2}:\d{2} \d{2}\/\d{2}$/;
    const badDates: Date[] = [
      new Date(Number.NaN),
      new Date('not-a-date'),
      null as unknown as Date,
      undefined as unknown as Date,
      '2026-12-10' as unknown as Date,
    ];
    const meetTab = { url: 'https://meet.google.com/qxp-egvu-cfr', title: 'Meet - qxp-egvu-cfr' };

    for (const bad of badDates) {
      const stamp = formatMeetingStamp(bad);
      expect(stamp).toMatch(stampRe);
      expect(stamp).not.toContain('NaN');

      const quickVi = quickMeetingTitle(bad, 'vi');
      expect(quickVi).toMatch(/^Cuộc họp \d{2}:\d{2} \d{2}\/\d{2}$/);
      expect(quickVi).not.toContain('NaN');

      const quickEn = quickMeetingTitle(bad, 'en');
      expect(quickEn).toMatch(/^Meeting \d{2}:\d{2} \d{2}\/\d{2}$/);
      expect(quickEn).not.toContain('NaN');

      const fb = fallbackMeetingTitle('google_meet', bad, 'vi');
      expect(fb).toMatch(/^Họp Google Meet \d{2}:\d{2} \d{2}\/\d{2}$/);
      expect(fb).not.toContain('NaN');

      const suggested = suggestMeetingTitle(meetTab, bad, 'en');
      expect(suggested).toMatch(/^Google Meet \d{2}:\d{2} \d{2}\/\d{2}$/);
      expect(suggested).not.toContain('NaN');

      const redetected = resolveRedetectTitle({
        currentTitle: '',
        titleEditedByUser: false,
        extractedRoomTitle: null,
        tab: meetTab,
        now: bad,
        lang: 'vi',
      });
      expect(redetected.status).toBe('updated');
      if (redetected.status === 'updated') {
        expect(redetected.isFallback).toBe(true);
        expect(redetected.title).toMatch(/^Họp Google Meet \d{2}:\d{2} \d{2}\/\d{2}$/);
        expect(redetected.title).not.toContain('NaN');
      }
    }
  });

  it('sanitizes detected.roomCode fallback in resolveLiveBannerDetail against control, BiDi, blank, and oversized strings (#10323)', () => {
    const makeDetected = (roomCode: string | null): DetectedMeeting => ({
      platform: 'google_meet',
      roomCode,
      url: 'https://meet.google.com/upq-uhaz-ibm',
    });

    // Strips C0/C1 control chars and BiDi marks/overrides/isolates, collapses whitespace, and trims.
    expect(
      resolveLiveBannerDetail(
        makeDetected('  \u202Eupq\u0000-\u001Fuhaz\u007F-\u009Bibm\u2066\u2069\u200E\u200F\u061C\n\t 123  '),
        'Meet - upq-uhaz-ibm',
        null,
      ),
    ).toBe('upq-uhaz-ibm 123');

    // Invisible / control / BiDi-only roomCode returns null instead of leaking empty/hidden text.
    expect(
      resolveLiveBannerDetail(
        makeDetected('\u200E\u200F\u061C\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069\u0000\u001F\u007F\u009F \t\n'),
        'Meet - upq-uhaz-ibm',
        null,
      ),
    ).toBeNull();

    // Non-string runtime roomCode returns null cleanly.
    expect(
      resolveLiveBannerDetail(
        makeDetected(123 as unknown as string),
        'Meet - upq-uhaz-ibm',
        null,
      ),
    ).toBeNull();

    // Oversized roomCode is bounded cleanly by code points without splitting surrogate pairs.
    const longEmojiCode = '😀'.repeat(250);
    const bounded = resolveLiveBannerDetail(makeDetected(longEmojiCode), 'Meet - upq-uhaz-ibm', null);
    expect(bounded).not.toBeNull();
    expect(Array.from(bounded!).length).toBe(200);
    expect(bounded!.isWellFormed()).toBe(true);

    // Valid extracted room title still takes precedence over roomCode.
    expect(resolveLiveBannerDetail(makeDetected('bad\u202Ecode'), 'Meet - upq-uhaz-ibm', 'BD Meeting')).toBe('BD Meeting');
  });

  it('normalizes currentTitle in resolveRedetectTitle for non-string, invisible-only, Vietnamese NFD, and spacing differences (#10323)', () => {
    const meetTab = { url: 'https://meet.google.com/upq-uhaz-ibm', title: 'Meet - upq-uhaz-ibm' };

    // Non-string currentTitle is treated as empty without throwing.
    expect(
      resolveRedetectTitle({
        currentTitle: undefined as unknown as string,
        titleEditedByUser: true,
        extractedRoomTitle: 'BD Meeting',
        tab: meetTab,
        now: fixedNow,
        lang: 'vi',
      }),
    ).toEqual({ status: 'updated', title: 'BD Meeting', isFallback: false });

    expect(
      resolveRedetectTitle({
        currentTitle: null as unknown as string,
        titleEditedByUser: true,
        extractedRoomTitle: null,
        tab: meetTab,
        now: fixedNow,
        lang: 'vi',
      }),
    ).toEqual({ status: 'updated', title: 'Họp Google Meet 12:01 10/12', isFallback: true });

    // Invisible control / zero-width / BiDi-only currentTitle is treated as empty, not kept_manual.
    const invisibleOnly = '\u200B\u200C\u200D\uFEFF\u200E\u200F\u061C\u202E\u2066\u2069\u0000\u001F \t\n';
    expect(
      resolveRedetectTitle({
        currentTitle: invisibleOnly,
        titleEditedByUser: true,
        extractedRoomTitle: 'Họp tuần sản phẩm',
        tab: meetTab,
        now: fixedNow,
        lang: 'vi',
      }),
    ).toEqual({ status: 'updated', title: 'Họp tuần sản phẩm', isFallback: false });

    expect(
      resolveRedetectTitle({
        currentTitle: invisibleOnly,
        titleEditedByUser: true,
        extractedRoomTitle: null,
        tab: meetTab,
        now: fixedNow,
        lang: 'vi',
      }),
    ).toEqual({ status: 'updated', title: 'Họp Google Meet 12:01 10/12', isFallback: true });

    // macOS Vietnamese IME NFD input equal to NFC detected room title updates cleanly instead of kept_manual.
    const nfcTitle = 'Họp tuần sản phẩm'.normalize('NFC');
    const nfdTitle = 'Họp tuần sản phẩm'.normalize('NFD');
    expect(nfdTitle).not.toBe(nfcTitle);
    expect(
      resolveRedetectTitle({
        currentTitle: nfdTitle,
        titleEditedByUser: true,
        extractedRoomTitle: nfcTitle,
        tab: meetTab,
        now: fixedNow,
        lang: 'vi',
      }),
    ).toEqual({ status: 'updated', title: nfcTitle, isFallback: false });

    // Double-spaced / BiDi-wrapped / tab-padded input equal to detected room title updates cleanly.
    expect(
      resolveRedetectTitle({
        currentTitle: '  \u200EHọp   tuần\t\u200Bsản   phẩm\u202E  ',
        titleEditedByUser: true,
        extractedRoomTitle: nfcTitle,
        tab: meetTab,
        now: fixedNow,
        lang: 'vi',
      }),
    ).toEqual({ status: 'updated', title: nfcTitle, isFallback: false });

    // Genuine distinct manual title still returns kept_manual.
    expect(
      resolveRedetectTitle({
        currentTitle: 'Họp riêng với khách hàng',
        titleEditedByUser: true,
        extractedRoomTitle: nfcTitle,
        tab: meetTab,
        now: fixedNow,
        lang: 'vi',
      }),
    ).toEqual({ status: 'kept_manual', detectedTitle: nfcTitle });
  });

  it('strips lone surrogates, invisible fillers, and Unicode Tags, normalizes NFC, and truncates without orphaned marks (#11188)', () => {
    const meetTab = { url: 'https://meet.google.com/upq-uhaz-ibm', title: 'Meet - upq-uhaz-ibm' };
    const makeDetected = (roomCode: string | null): DetectedMeeting => ({
      platform: 'google_meet',
      roomCode,
      url: 'https://meet.google.com/upq-uhaz-ibm',
    });

    // Lone surrogates are stripped instead of converted into U+FFFD in sanitizeRoomCode.
    for (const lone of ['\uD800', '\uDC00', '\uDC00\uD800', ' \uD800 \uDC00 ']) {
      expect(resolveLiveBannerDetail(makeDetected(lone), 'Meet - upq-uhaz-ibm', null)).toBeNull();
    }
    const embeddedSurrogate = resolveLiveBannerDetail(makeDetected('upq\uD800-uhaz\uDC00-ibm'), 'Meet - upq-uhaz-ibm', null);
    expect(embeddedSurrogate).toBe('upq-uhaz-ibm');
    expect(embeddedSurrogate).not.toContain('\uFFFD');

    // Invisible fillers, variation selectors, and Unicode Tags alone return null.
    const fillerOnly = '\u034F\u115F\u1160\u180B\u180C\u180D\u180E\u2800\u3164\uFE0F\uFFA0\u{E0000}\u{E0041}\u{E007F}\u{E0100}';
    expect(resolveLiveBannerDetail(makeDetected(fillerOnly), 'Meet - upq-uhaz-ibm', null)).toBeNull();

    // Vietnamese NFD room code is NFC-normalized; 200 NFD syllables stay full length after NFC composition.
    const nfdRoom = 'Pho\u0300ng ho\u0323p 1';
    expect(resolveLiveBannerDetail(makeDetected(nfdRoom), 'Meet - upq-uhaz-ibm', null)).toBe('Phòng họp 1');

    const twoHundredNfd = 'o\u031B\u0323'.repeat(200);
    const boundedNfd = resolveLiveBannerDetail(makeDetected(twoHundredNfd), 'Meet - upq-uhaz-ibm', null);
    expect(boundedNfd).toBe('ợ'.repeat(200));
    expect(Array.from(boundedNfd!).length).toBe(200);

    // Truncating across a base + combining mark sequence backs off cleanly without orphaned marks.
    const splitMark = `${'a'.repeat(199)}e\u0301\u0323`;
    const boundedSplitMark = resolveLiveBannerDetail(makeDetected(splitMark), 'Meet - upq-uhaz-ibm', null);
    expect(boundedSplitMark).toBe('a'.repeat(199));

    const multiMarkSplit = `${'a'.repeat(198)}x\u0301\u0323`;
    const boundedMultiMark = resolveLiveBannerDetail(makeDetected(multiMarkSplit), 'Meet - upq-uhaz-ibm', null);
    expect(boundedMultiMark).toBe('a'.repeat(198));

    // A complete combining cluster that ends right at the 200-code-point boundary stays intact.
    const intactClusterAtBoundary = `${'a'.repeat(198)}e\u0301\u0323z`;
    const boundedIntact = resolveLiveBannerDetail(makeDetected(intactClusterAtBoundary), 'Meet - upq-uhaz-ibm', null);
    expect(boundedIntact).toBe(`${'a'.repeat(198)}e\u0301\u0323`.normalize('NFC'));
    expect(Array.from(boundedIntact!).length).toBe(200);

    // Combining-mark-only oversized string backs off completely to null.
    expect(resolveLiveBannerDetail(makeDetected('\u0301'.repeat(250)), 'Meet - upq-uhaz-ibm', null)).toBeNull();

    // Lone surrogates and invisible fillers in currentTitle are treated as empty in resolveRedetectTitle (not kept_manual).
    for (const emptyCurrent of ['\uD800', '\uDC00', '\uDC00\uD800', fillerOnly]) {
      expect(
        resolveRedetectTitle({
          currentTitle: emptyCurrent,
          titleEditedByUser: true,
          extractedRoomTitle: 'BD Meeting',
          tab: meetTab,
          now: fixedNow,
          lang: 'vi',
        }),
      ).toEqual({ status: 'updated', title: 'BD Meeting', isFallback: false });
    }

    // Vietnamese NFD title wrapped with lone surrogates, fillers, and Unicode Tags compares equal to NFC room title.
    expect(
      resolveRedetectTitle({
        currentTitle: `\uD800Ho\u0323p\u3164 tua\u0302\u0300n\u{E0041}\uDC00`,
        titleEditedByUser: true,
        extractedRoomTitle: 'Họp tuần',
        tab: meetTab,
        now: fixedNow,
        lang: 'vi',
      }),
    ).toEqual({ status: 'updated', title: 'Họp tuần', isFallback: false });
  });

  it('guards storage writers/clearers on invalid areas, ignores invalid summary templates, and preserves real rejections (#11188)', async () => {
    const throwingArea = {
      get get(): never {
        throw new Error('get getter boom');
      },
      get set(): never {
        throw new Error('set getter boom');
      },
      get remove(): never {
        throw new Error('remove getter boom');
      },
    };
    const invalidAreas: unknown[] = [
      null,
      undefined,
      'storage',
      123,
      true,
      [],
      {},
      { get: 'not-fn', set: null, remove: 42 },
      throwingArea,
    ];
    for (const bad of invalidAreas) {
      const area = bad as StorageArea;
      expect(await loadLastConsentMethod(area)).toBe('');
      expect(await loadLastSummaryTemplate(area)).toBe('general');
      await expect(saveLastConsentMethod(area, 'in_call_chat')).resolves.toBeUndefined();
      await expect(clearLastConsentMethod(area)).resolves.toBeUndefined();
      await expect(saveLastSummaryTemplate(area, 'customer')).resolves.toBeUndefined();
      await expect(clearLastSummaryTemplate(area)).resolves.toBeUndefined();
    }

    // Invalid summary templates are ignored (no-op) instead of writing 'general' or clobbering a valid value.
    const area = memoryStorage();
    const setSpy = vi.spyOn(area, 'set');
    for (const invalid of ['custom', 'org:abc', '', '__proto__', 'constructor', null, undefined, 123, {}]) {
      await saveLastSummaryTemplate(area, invalid as unknown as BuiltInSummaryTemplate);
    }
    expect(setSpy).not.toHaveBeenCalled();
    expect(LAST_SUMMARY_TEMPLATE_KEY in area.data).toBe(false);

    await saveLastSummaryTemplate(area, 'customer');
    await saveLastSummaryTemplate(area, 'unknown_template' as unknown as BuiltInSummaryTemplate);
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(area.data[LAST_SUMMARY_TEMPLATE_KEY]).toBe('customer');

    // A real rejection from a valid area.set still surfaces to callers.
    const quotaArea: StorageArea = {
      get: async () => ({}),
      set: async () => {
        throw new Error('quota exceeded');
      },
      remove: async () => undefined,
    };
    await expect(saveLastConsentMethod(quotaArea, 'in_call_chat')).rejects.toThrow('quota exceeded');
    await expect(saveLastSummaryTemplate(quotaArea, 'briefing')).rejects.toThrow('quota exceeded');
  });

  it('guards nullish/malformed inputs in resolveLiveBannerDetail and resolveRedetectTitle and falls back cleanly on unknown platforms (#11188)', () => {
    const malformedDetected: unknown[] = [
      null,
      undefined,
      'google_meet',
      123,
      [],
      { platform: 'webex', roomCode: 'abc-123', url: 'https://webex.com/meet/abc' },
      {
        get platform(): never {
          throw new Error('platform getter boom');
        },
        roomCode: 'abc',
      },
      {
        platform: 'google_meet',
        get roomCode(): never {
          throw new Error('roomCode getter boom');
        },
        url: 'https://meet.google.com/upq-uhaz-ibm',
      },
    ];
    for (const bad of malformedDetected) {
      expect(resolveLiveBannerDetail(bad as DetectedMeeting, 'Meet - upq-uhaz-ibm', null)).toBeNull();
    }

    const malformedParams: unknown[] = [
      null,
      undefined,
      'bad',
      123,
      [],
      {
        get tab(): never {
          throw new Error('tab getter boom');
        },
      },
      {
        tab: {
          get url(): never {
            throw new Error('url getter boom');
          },
          get title(): never {
            throw new Error('title getter boom');
          },
        },
        currentTitle: '',
        titleEditedByUser: false,
        extractedRoomTitle: null,
        now: fixedNow,
        lang: 'vi',
      },
    ];
    for (const bad of malformedParams) {
      expect(resolveRedetectTitle(bad as RedetectTitleParams)).toEqual({ status: 'not_found' });
    }

    // Known platforms produce their specific labels; unknown platforms fall back to quickMeetingTitle, never Teams.
    expect(fallbackMeetingTitle('teams', fixedNow, 'vi')).toBe('Họp Teams 12:01 10/12');
    expect(fallbackMeetingTitle('teams', fixedNow, 'en')).toBe('Teams Meeting 12:01 10/12');
    for (const unknownPlatform of ['webex', 'slack', '', null, undefined, 123]) {
      expect(fallbackMeetingTitle(unknownPlatform as unknown as MeetingPlatform, fixedNow, 'vi')).toBe(
        quickMeetingTitle(fixedNow, 'vi'),
      );
      expect(fallbackMeetingTitle(unknownPlatform as unknown as MeetingPlatform, fixedNow, 'en')).toBe(
        quickMeetingTitle(fixedNow, 'en'),
      );
    }
  });
});
