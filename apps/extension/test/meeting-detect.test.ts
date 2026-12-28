// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for live meeting tab detection, bounded room title extraction, background green badge lifecycle,
// seamless permission upgrades, and Language/Visibility pickers in the Ludy Chrome extension.
import { runInNewContext } from 'node:vm';
import { MEETING_LANGUAGES as CONTRACT_LANGUAGES, MEETING_VISIBILITIES as CONTRACT_VISIBILITIES, zMeetingCreate } from '@ludy/kernel-contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClient, type Client } from '../src/api.ts';
import { startCapture, type CaptureDeps } from '../src/capture-run.ts';
import {
  DEFAULT_MEETING_LANGUAGE,
  DEFAULT_MEETING_VISIBILITY,
  MEETING_LANGUAGES,
  MEETING_VISIBILITIES,
  normalizeMeetingLanguage,
  normalizeMeetingVisibility,
} from '../src/consent.ts';
import { MEETINGS_OPTIONAL_HOST_PERMISSIONS, MEETINGS_OPTIONAL_PERMISSIONS } from '../src/manifest-policy.ts';
import {
  cleanExtractedRoomTitle,
  detectActiveMeetingTab,
  diagnoseActiveTabCapture,
  extractLiveMeetingTitle,
  meetingPlatformLabel,
  requiredHostOriginForDetected,
  scrapeLiveMeetingTitle,
} from '../src/meeting-detect.ts';
import { resolveLiveBannerDetail } from '../src/meeting-prefill.ts';
import { LOST_KEY, parseCaptureStart, parseStartRequest, RECORDING_KEY } from '../src/messages.ts';
import { ENGLISH, VIETNAMESE } from '../src/strings.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settle = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 15));
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

describe('detectActiveMeetingTab & platform labels', () => {
  it('matches Google Meet call URLs with xxx-xxxx-xxx room codes and ignores landing/invalid paths', () => {
    expect(detectActiveMeetingTab({ url: 'https://meet.google.com/upq-uhaz-ibm' })).toEqual({
      platform: 'google_meet',
      roomCode: 'upq-uhaz-ibm',
      url: 'https://meet.google.com/upq-uhaz-ibm',
    });
    expect(detectActiveMeetingTab({ url: 'https://meet.google.com/UPQ-UHAZ-IBM/?authuser=0&pli=1' })).toEqual({
      platform: 'google_meet',
      roomCode: 'upq-uhaz-ibm',
      url: 'https://meet.google.com/UPQ-UHAZ-IBM/',
    });
    expect(detectActiveMeetingTab({ url: 'https://meet.google.com/' })).toBeNull();
    expect(detectActiveMeetingTab({ url: 'https://meet.google.com/landing' })).toBeNull();
    expect(detectActiveMeetingTab({ url: 'https://meet.google.com/about' })).toBeNull();
    expect(detectActiveMeetingTab({ url: 'https://meet.google.com/abc' })).toBeNull();
    expect(detectActiveMeetingTab({ url: 'https://meet.google.com/upq-uhaz-ibm/extra' })).toBeNull();
  });

  it('matches Zoom Web /(wc|j|s)/... URLs and ignores /wc/home or marketing pages', () => {
    expect(detectActiveMeetingTab({ url: 'https://us02web.zoom.us/wc/81234567890/join?pwd=secret' })).toEqual({
      platform: 'zoom',
      roomCode: '81234567890',
      url: 'https://us02web.zoom.us/wc/81234567890/join',
    });
    expect(detectActiveMeetingTab({ url: 'https://app.zoom.us/wc/join/81234567890' })).toEqual({
      platform: 'zoom',
      roomCode: '81234567890',
      url: 'https://app.zoom.us/wc/join/81234567890',
    });
    expect(detectActiveMeetingTab({ url: 'https://zoom.us/j/987654321' })).toEqual({
      platform: 'zoom',
      roomCode: '987654321',
      url: 'https://zoom.us/j/987654321',
    });
    expect(detectActiveMeetingTab({ url: 'https://us04web.zoom.us/s/987654321' })).toEqual({
      platform: 'zoom',
      roomCode: '987654321',
      url: 'https://us04web.zoom.us/s/987654321',
    });
    expect(detectActiveMeetingTab({ url: 'https://app.zoom.us/wc/home' })).toBeNull();
    expect(detectActiveMeetingTab({ url: 'https://zoom.us/wc' })).toBeNull();
    expect(detectActiveMeetingTab({ url: 'https://zoom.us/pricing' })).toBeNull();
    expect(detectActiveMeetingTab({ url: 'https://notzoom.us/j/987654321' })).toBeNull();
  });

  it('matches active Microsoft Teams call URLs and rejects non-call pages, lookalikes, non-https, ports, and embedded credentials', () => {
    expect(detectActiveMeetingTab({ url: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_1/0' })).toEqual({
      platform: 'teams',
      roomCode: null,
      url: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_1/0',
    });
    expect(detectActiveMeetingTab({ url: 'https://teams.live.com/meet/912345678' })).toEqual({
      platform: 'teams',
      roomCode: '912345678',
      url: 'https://teams.live.com/meet/912345678',
    });
    expect(detectActiveMeetingTab({ url: 'https://teams.microsoft.com/_#/pre-join-calling/19%3ameeting_1' })).toEqual({
      platform: 'teams',
      roomCode: null,
      url: 'https://teams.microsoft.com/_',
    });
    expect(detectActiveMeetingTab({ url: 'https://teams.microsoft.com/v2/?meetingjoin=true' })).toEqual({
      platform: 'teams',
      roomCode: null,
      url: 'https://teams.microsoft.com/v2/',
    });
    expect(detectActiveMeetingTab({ url: 'https://teams.microsoft.com/v2/?meetingJoin=true' })).toEqual({
      platform: 'teams',
      roomCode: null,
      url: 'https://teams.microsoft.com/v2/',
    });
    expect(detectActiveMeetingTab({ url: 'https://teams.live.com/v2/?MEETINGJOIN=TRUE' })).toEqual({
      platform: 'teams',
      roomCode: null,
      url: 'https://teams.live.com/v2/',
    });
    expect(detectActiveMeetingTab({ url: 'https://teams.microsoft.com/V2/?foo=1&MeetingJoin=%20True%20' })).toEqual({
      platform: 'teams',
      roomCode: null,
      url: 'https://teams.microsoft.com/V2/',
    });
    // Teams chat, calendar, and bare home routes must NOT be flagged as live calls.
    expect(detectActiveMeetingTab({ url: 'https://teams.microsoft.com/v2/' })).toBeNull();
    expect(detectActiveMeetingTab({ url: 'https://teams.microsoft.com/v2/?meetingJoin=false' })).toBeNull();
    expect(detectActiveMeetingTab({ url: 'https://teams.microsoft.com/v2/?meetingJoin=1' })).toBeNull();
    expect(detectActiveMeetingTab({ url: 'https://teams.microsoft.com/v2/?other=true' })).toBeNull();
    expect(detectActiveMeetingTab({ url: 'https://teams.microsoft.com/v2/chat?meetingJoin=true' })).toBeNull();
    expect(detectActiveMeetingTab({ url: 'https://teams.microsoft.com/?meetingJoin=true' })).toBeNull();
    expect(detectActiveMeetingTab({ url: 'https://teams.microsoft.com/' })).toBeNull();
    expect(detectActiveMeetingTab({ url: 'https://teams.live.com/v2/' })).toBeNull();
    expect(detectActiveMeetingTab({ url: 'http://meet.google.com/upq-uhaz-ibm' })).toBeNull();
    expect(detectActiveMeetingTab({ url: 'https://user:pass@meet.google.com/upq-uhaz-ibm' })).toBeNull();
    expect(detectActiveMeetingTab({ url: 'https://meet.google.com:8443/upq-uhaz-ibm' })).toBeNull();
    expect(detectActiveMeetingTab({ url: 'https://evil-teams.live.com.example/meet/123' })).toBeNull();
    expect(detectActiveMeetingTab({ url: 'https://a..zoom.us/j/123456' })).toBeNull();
    expect(detectActiveMeetingTab(undefined)).toBeNull();
    expect(meetingPlatformLabel('google_meet')).toBe('Google Meet');
    expect(meetingPlatformLabel('zoom')).toBe('Zoom');
    expect(meetingPlatformLabel('teams')).toBe('Microsoft Teams');
  });
});

describe('room title sanitization, DOM scraping & banner detail', () => {
  it('sanitizes platform noise, clock prefixes, raw codes, control characters, and caps at 200 chars', () => {
    expect(cleanExtractedRoomTitle('google_meet', '7:59 PM | BD Meeting')).toBe('BD Meeting');
    expect(cleanExtractedRoomTitle('google_meet', '7:59 PM \u00b7 BD Meeting')).toBe('BD Meeting');
    expect(cleanExtractedRoomTitle('google_meet', '19:59 \u2022 Q4 Sync')).toBe('Q4 Sync');
    expect(cleanExtractedRoomTitle('google_meet', '14:30 - Họp tuần')).toBe('Họp tuần');
    expect(cleanExtractedRoomTitle('google_meet', '10:15 SA \u2014 Họp giao ban')).toBe('Họp giao ban');
    expect(cleanExtractedRoomTitle('google_meet', '10:30 - 11:00')).toBeNull();
    expect(cleanExtractedRoomTitle('google_meet', '7:59 PM')).toBeNull();
    expect(cleanExtractedRoomTitle('google_meet', '7:59 PM |')).toBeNull();
    expect(cleanExtractedRoomTitle('google_meet', '19:59 |   BD\u0000\u001f   Meeting  ')).toBe('BD Meeting');
    expect(cleanExtractedRoomTitle('google_meet', 'Meet - upq-uhaz-ibm')).toBeNull();
    expect(cleanExtractedRoomTitle('google_meet', '7:59 PM | upq-uhaz-ibm')).toBeNull();
    expect(cleanExtractedRoomTitle('google_meet', 'Google Meet')).toBeNull();
    expect(cleanExtractedRoomTitle('google_meet', 'Ready to join?')).toBeNull();
    for (const generic of [
      'Đang tham gia...',
      'Đang chuẩn bị...',
      'Bạn đã rời khỏi cuộc họp',
      'Cuộc họp tức thì',
      'Sẵn sàng tham gia?',
      'Thông tin chi tiết về cuộc họp',
      'Đang yêu cầu tham gia\u2026',
      'Chưa có ai khác ở đây',
      'Instant meeting',
      'Asking to be let in...',
      'No one else is here',
    ]) {
      expect(cleanExtractedRoomTitle('google_meet', generic)).toBeNull();
    }
    expect(cleanExtractedRoomTitle('google_meet', 'A'.repeat(250))).toHaveLength(200);
    expect(cleanExtractedRoomTitle('zoom', 'Product Weekly - Zoom Workplace')).toBe('Product Weekly');
    expect(cleanExtractedRoomTitle('zoom', 'Zoom')).toBeNull();
    expect(cleanExtractedRoomTitle('teams', 'Chat | Alice | Microsoft Teams')).toBeNull();
    expect(cleanExtractedRoomTitle('teams', 'Calendar | Q4 Review | Microsoft Teams')).toBeNull();
    expect(cleanExtractedRoomTitle('teams', 'Meet | Q4 Sync | Microsoft Teams')).toBe('Q4 Sync');
    expect(cleanExtractedRoomTitle('teams', 'Q4 Sync | Microsoft Teams')).toBe('Q4 Sync');
    expect(cleanExtractedRoomTitle('teams', 'Microsoft Teams')).toBeNull();
    expect(cleanExtractedRoomTitle('google_meet', 123)).toBeNull();
  });

  it('strips Unicode bidi/zero-width format chars and truncates without splitting UTF-16 surrogates (#10149)', () => {
    // Strips bidi overrides, isolates, LRM/RLM, zero-width chars, BOM, and word joiner.
    expect(cleanExtractedRoomTitle('google_meet', '\u202EBD\u200B Meeting\u2069\uFEFF\u2060')).toBe('BD Meeting');
    expect(cleanExtractedRoomTitle('google_meet', '\u200E7:59 PM\u200F | \u2066Q4 Review\u2069')).toBe('Q4 Review');
    expect(cleanExtractedRoomTitle('google_meet', '\u200E10:30\u200F - \u200E11:00\u200F')).toBeNull();
    expect(cleanExtractedRoomTitle('google_meet', '\u200E7:59 PM\u200E')).toBeNull();
    expect(cleanExtractedRoomTitle('google_meet', '\u200B\u200C\u200D\u200E\u200F\u202A\u202E\u2060\u2066\u2069\uFEFF')).toBeNull();

    // Disguised generic titles and room codes are still rejected after stripping \p{Cf}.
    for (const disguised of [
      '\u200BMeet',
      'Google\u200C Meet',
      '\uFEFFReady to join?',
      'abc-\u200Bdefg-hij',
      '7:59 PM | upq-\u200Duhaz-ibm',
      '\u202Eupq-uhaz-ibm\u202C',
    ]) {
      expect(cleanExtractedRoomTitle('google_meet', disguised)).toBeNull();
    }
    expect(cleanExtractedRoomTitle('zoom', '\u200BZoom')).toBeNull();
    expect(cleanExtractedRoomTitle('teams', '\u200BMicrosoft Teams')).toBeNull();
    expect(cleanExtractedRoomTitle('teams', 'Chat\u200B | Alice | Microsoft Teams')).toBeNull();

    // Surrogate-safe truncation at 200 UTF-16 units never emits lone surrogates.
    const splitEmoji = cleanExtractedRoomTitle('google_meet', `${'A'.repeat(199)}\uD83D\uDE80tail`);
    expect(splitEmoji).toBe('A'.repeat(199));
    expect(splitEmoji!.isWellFormed()).toBe(true);

    const exactEmoji = cleanExtractedRoomTitle('zoom', `${'A'.repeat(198)}\uD83D\uDE80tail`);
    expect(exactEmoji).toBe(`${'A'.repeat(198)}\uD83D\uDE80`);
    expect(exactEmoji).toHaveLength(200);
    expect(exactEmoji!.isWellFormed()).toBe(true);

    const allEmoji = cleanExtractedRoomTitle('teams', '\uD83D\uDE80'.repeat(120));
    expect(allEmoji).toHaveLength(200);
    expect(allEmoji!.isWellFormed()).toBe(true);

    const trailingSpaceCut = cleanExtractedRoomTitle('google_meet', `${'A'.repeat(199)} tail`);
    expect(trailingSpaceCut).toBe('A'.repeat(199));

    const loneSurrogateInput = cleanExtractedRoomTitle('google_meet', 'Sprint \uD800 Review');
    expect(loneSurrogateInput).not.toBeNull();
    expect(loneSurrogateInput!.isWellFormed()).toBe(true);
  });

  it('resolves live banner detail using extracted title first, then tab title, then room code', () => {
    const meet = detectActiveMeetingTab({ url: 'https://meet.google.com/upq-uhaz-ibm' })!;
    expect(resolveLiveBannerDetail(meet, 'Meet - upq-uhaz-ibm', 'BD Meeting')).toBe('BD Meeting');
    expect(resolveLiveBannerDetail(meet, 'Meet - upq-uhaz-ibm', null)).toBe('upq-uhaz-ibm');
    expect(resolveLiveBannerDetail(meet, 'Họp tuần - Google Meet', null)).toBe('Họp tuần');
    const teams = detectActiveMeetingTab({ url: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_1/0' })!;
    expect(resolveLiveBannerDetail(teams, 'Microsoft Teams', null)).toBeNull();
  });

  it('scrapes BD Meeting safely from DOM while ignoring chat logs, descendant chat/hidden subtrees, participant lists, and codes', () => {
    interface MockEl {
      textContent: string;
      children: MockEl[];
      childNodes?: Array<{ nodeType: number; textContent?: string | null; childNodes?: unknown[]; matches?: (s: string) => boolean }>;
      attrs: Record<string, string>;
      hidden: boolean;
      noise: boolean;
      hasDescendantNoise?: boolean;
      getAttribute(name: string): string | null;
      closest(selector: string): MockEl | null;
      querySelector?(selector: string): MockEl | null;
    }
    const makeEl = (opts: {
      text?: string;
      attrs?: Record<string, string>;
      children?: MockEl[];
      childNodes?: MockEl['childNodes'];
      hidden?: boolean;
      noise?: boolean;
      hasDescendantNoise?: boolean;
    }): MockEl => ({
      textContent: opts.text ?? '',
      children: opts.children ?? [],
      ...(opts.childNodes ? { childNodes: opts.childNodes } : {}),
      attrs: opts.attrs ?? {},
      hidden: opts.hidden ?? false,
      noise: opts.noise ?? false,
      ...(opts.hasDescendantNoise ? { hasDescendantNoise: true } : {}),
      getAttribute(name: string) {
        return Object.hasOwn(this.attrs, name) ? this.attrs[name]! : null;
      },
      closest(selector: string) {
        if (selector.includes('[role="log"]') && this.noise) return this;
        if (selector.includes('[hidden]') && this.hidden) return this;
        return null;
      },
      querySelector(selector: string) {
        if (selector.includes('[role="log"]') && this.hasDescendantNoise) return this;
        return null;
      },
    });

    const installDoc = (bySelector: Record<string, MockEl[]>, title = 'Meet - upq-uhaz-ibm') => {
      vi.stubGlobal('document', {
        title,
        querySelectorAll: (sel: string) => bySelector[sel] ?? [],
      });
    };

    // 1. Google Meet [data-meeting-title] attribute wins.
    installDoc({
      '[data-meeting-title]': [makeEl({ attrs: { 'data-meeting-title': 'BD Meeting' } })],
    });
    expect(scrapeLiveMeetingTitle('google_meet')).toBe('BD Meeting');

    // 2. Bottom-left clock + pipe element extracts BD Meeting while ignoring chat/descendant-chat/participants/codes.
    installDoc({
      '[data-meeting-title]': [makeEl({ attrs: { 'data-meeting-title': 'upq-uhaz-ibm' } })],
      '[data-call-title]': [],
      'span, div, p, button': [
        makeEl({ text: '7:59 PM | Chat Secret', noise: true }),
        makeEl({
          text: '7:59 PM | Private Descendant Chat',
          children: [makeEl({ text: 'Private Descendant Chat', noise: true })],
          childNodes: [
            { nodeType: 3, textContent: '7:59 PM | ' },
            {
              nodeType: 1,
              matches: (sel: string) => sel.includes('[role="log"]'),
              childNodes: [{ nodeType: 3, textContent: 'Private Descendant Chat' }],
            },
          ],
        }),
        makeEl({ text: '7:59 PM | Hidden Title', hidden: true }),
        makeEl({ text: '7:59 PM | upq-uhaz-ibm' }),
        makeEl({ text: '7:59 PM | BD Meeting' }),
      ],
    });
    expect(scrapeLiveMeetingTitle('google_meet')).toBe('BD Meeting');

    // 3. Only raw room code anywhere -> returns null instead of leaking code as room name.
    installDoc({
      'span, div, p, button': [makeEl({ text: '7:59 PM | upq-uhaz-ibm' })],
      'h1, h2, [role="heading"]': [makeEl({ text: 'Ready to join?' })],
    });
    expect(scrapeLiveMeetingTitle('google_meet')).toBeNull();

    // 4. Zoom & Teams clean headings.
    installDoc(
      { '[data-testid="meeting-topic"], .meeting-topic, #meeting-topic, [class*="meeting-info"] h1, [class*="meeting-info"] h2, h1, h2, [role="heading"]': [makeEl({ text: 'Board Sync' })] },
      'Zoom Workplace',
    );
    expect(scrapeLiveMeetingTitle('zoom')).toBe('Board Sync');

    installDoc(
      { '[data-tid="call-title"], [data-tid="meeting-title"], [data-tid="meeting-header-title"], [data-tid="title"], h1, h2, [role="heading"]': [makeEl({ text: 'Q1 Planning | Microsoft Teams' })] },
      'Microsoft Teams',
    );
    expect(scrapeLiveMeetingTitle('teams')).toBe('Q1 Planning');
  });

  it('extracts Google Meet titles on >1,500-node DOMs via footer/tail scans, sibling clock+title pairs, and pre-join lobby headings (#9840)', () => {
    interface RichMockEl {
      tagName: string;
      textContent: string;
      children: RichMockEl[];
      nextElementSibling?: RichMockEl | null;
      attrs: Record<string, string>;
      hidden: boolean;
      noise: boolean;
      rect?: { left: number; top: number; bottom: number; width: number; height: number };
      innerNodes?: RichMockEl[];
      getAttribute(name: string): string | null;
      closest(selector: string): RichMockEl | null;
      querySelector(selector: string): RichMockEl | null;
      querySelectorAll(selector: string): RichMockEl[];
      getBoundingClientRect(): { left: number; top: number; bottom: number; width: number; height: number };
    }
    const makeRich = (opts: {
      tagName?: string;
      text?: string;
      children?: RichMockEl[];
      nextElementSibling?: RichMockEl | null;
      attrs?: Record<string, string>;
      hidden?: boolean;
      noise?: boolean;
      rect?: { left: number; top: number; bottom: number; width: number; height: number };
      innerNodes?: RichMockEl[];
    }): RichMockEl => ({
      tagName: opts.tagName ?? 'DIV',
      textContent: opts.text ?? '',
      children: opts.children ?? [],
      nextElementSibling: opts.nextElementSibling ?? null,
      attrs: opts.attrs ?? {},
      hidden: opts.hidden ?? false,
      noise: opts.noise ?? false,
      ...(opts.rect ? { rect: opts.rect } : {}),
      ...(opts.innerNodes ? { innerNodes: opts.innerNodes } : {}),
      getAttribute(name: string) {
        return Object.hasOwn(this.attrs, name) ? this.attrs[name]! : null;
      },
      closest(selector: string) {
        if (selector.includes('[role="log"]') && this.noise) return this;
        if (selector.includes('[hidden]') && this.hidden) return this;
        return null;
      },
      querySelector(selector: string) {
        if (selector.includes('button')) {
          return this.children.find((c) => c.tagName === 'BUTTON' || c.attrs.role === 'button') ?? null;
        }
        return null;
      },
      querySelectorAll() {
        return this.innerNodes ?? [];
      },
      getBoundingClientRect() {
        return this.rect ?? { left: 24, top: 740, bottom: 780, width: 200, height: 40 };
      },
    });

    vi.stubGlobal('window', { innerWidth: 1280, innerHeight: 800 });
    const installDoc = (bySelector: Record<string, RichMockEl[]>, title = 'Meet - upq-uhaz-ibm') => {
      vi.stubGlobal('document', {
        title,
        querySelectorAll: (sel: string) => bySelector[sel] ?? [],
      });
    };

    // 1. Large 1,500+ node DOM: bottom bar sits at the tail beyond the first 600 nodes.
    const filler = Array.from({ length: 1_500 }, (_, i) => makeRich({ text: `Tile ${i}`, rect: { left: 100, top: 300, bottom: 400, width: 200, height: 100 } }));
    installDoc({
      'span, div, p, button': [...filler, makeRich({ tagName: 'SPAN', text: '14:05 \u00b7 Sprint Planning' })],
    });
    expect(scrapeLiveMeetingTitle('google_meet')).toBe('Sprint Planning');

    // 2. Targeted footer/bottom-bar scan finds title even in a huge DOM.
    installDoc({
      'footer, [role="contentinfo"], [role="toolbar"], [data-call-controls]': [
        makeRich({
          tagName: 'FOOTER',
          innerNodes: [makeRich({ tagName: 'SPAN', text: '9:30 SA \u2022 Họp giao ban tuần' })],
        }),
      ],
      'span, div, p, button': filler,
    });
    expect(scrapeLiveMeetingTitle('google_meet')).toBe('Họp giao ban tuần');

    // 3. Adjacent sibling clock + divider + title inside a compact bottom-bar container.
    installDoc({
      'span, div, p, button': [
        makeRich({
          text: '10:30 AM|Client Kickoff',
          children: [
            makeRich({ tagName: 'SPAN', text: '10:30 AM' }),
            makeRich({ tagName: 'SPAN', text: '|' }),
            makeRich({ tagName: 'SPAN', text: 'Client Kickoff' }),
          ],
        }),
      ],
    });
    expect(scrapeLiveMeetingTitle('google_meet')).toBe('Client Kickoff');

    // 3b. Google Meet aria-hidden decorative divider between clock and title vs Meet room code.
    const makeAriaHiddenDividerContainer = (rightText: string): RichMockEl => {
      const clockChild = makeRich({ tagName: 'SPAN', text: '14:05' });
      const dividerChild = {
        ...makeRich({ tagName: 'SPAN', text: '|', hidden: true }),
        matches: (selector: string) => selector.includes('aria-hidden'),
      };
      const titleChild = makeRich({ tagName: 'SPAN', text: rightText });
      return {
        ...makeRich({
          text: `14:05|${rightText}`,
          children: [clockChild, dividerChild, titleChild],
        }),
        childNodes: [
          { nodeType: 1, childNodes: [{ nodeType: 3, textContent: '14:05' }] },
          {
            nodeType: 1,
            matches: (selector: string) => selector.includes('aria-hidden'),
            childNodes: [{ nodeType: 3, textContent: '|' }],
          },
          { nodeType: 1, childNodes: [{ nodeType: 3, textContent: rightText }] },
        ],
      } as unknown as RichMockEl;
    };
    installDoc({ 'span, div, p, button': [makeAriaHiddenDividerContainer('BD Meeting')] });
    expect(scrapeLiveMeetingTitle('google_meet')).toBe('BD Meeting');
    installDoc({ 'span, div, p, button': [makeAriaHiddenDividerContainer('upq-uhaz-ibm')] });
    expect(scrapeLiveMeetingTitle('google_meet')).toBeNull();

    // 3c. Compact bare time range (10:30-11:00) is never treated as a meeting title.
    expect(cleanExtractedRoomTitle('google_meet', '10:30-11:00')).toBeNull();
    installDoc({ 'h1, h2, [role="heading"]': [makeRich({ tagName: 'H1', text: '10:30-11:00' })] });
    expect(scrapeLiveMeetingTitle('google_meet')).toBeNull();

    // 4. Leaf clock node with nextElementSibling chain (and never leaks adjacent <button> controls).
    const titleSib = makeRich({ tagName: 'SPAN', text: 'Họp sản phẩm Q4' });
    const sepSib = makeRich({ tagName: 'SPAN', text: '\u00b7', nextElementSibling: titleSib });
    const clockLeaf = makeRich({ tagName: 'SPAN', text: '14:00 CH', nextElementSibling: sepSib });
    installDoc({ 'span, div, p, button': [clockLeaf] });
    expect(scrapeLiveMeetingTitle('google_meet')).toBe('Họp sản phẩm Q4');

    const muteBtn = makeRich({ tagName: 'BUTTON', text: 'Turn off microphone' });
    const clockNearBtn = makeRich({ tagName: 'SPAN', text: '14:00', nextElementSibling: muteBtn });
    installDoc({ 'span, div, p, button': [clockNearBtn] });
    expect(scrapeLiveMeetingTitle('google_meet')).toBeNull();

    // 5. Pre-join lobby heading in the middle/right panel works while noise and VI boilerplate are rejected.
    installDoc({
      'h1, h2, [role="heading"]': [
        makeRich({ tagName: 'H1', text: 'Sẵn sàng tham gia?', rect: { left: 820, top: 260, bottom: 300, width: 280, height: 40 } }),
        makeRich({ tagName: 'H1', text: 'Thông tin chi tiết về cuộc họp', rect: { left: 820, top: 260, bottom: 300, width: 280, height: 40 } }),
        makeRich({ tagName: 'H2', text: 'Private Chat Heading', noise: true, rect: { left: 900, top: 200, bottom: 240, width: 220, height: 40 } }),
        makeRich({ tagName: 'H1', text: 'Q3 Roadmap Review', rect: { left: 840, top: 320, bottom: 360, width: 300, height: 40 } }),
      ],
    });
    expect(scrapeLiveMeetingTitle('google_meet')).toBe('Q3 Roadmap Review');

    // 6. Localized Google Meet clocks containing \u200E/\u200F, disguised generic/code strings, and surrogate-safe truncation (#10149).
    installDoc({
      '[data-meeting-title]': [
        makeRich({ attrs: { 'data-meeting-title': '\u200BMeet' } }),
        makeRich({ attrs: { 'data-meeting-title': 'abc-\u200Bdefg-hij' } }),
      ],
      'span, div, p, button': [
        makeRich({ tagName: 'SPAN', text: '\u200E14:05\u200F \u00b7 \u202ESprint Planning\u202C' }),
      ],
    });
    expect(scrapeLiveMeetingTitle('google_meet')).toBe('Sprint Planning');

    // Sibling clock container with LRM/RLM markers inside clock and divider.
    installDoc({
      'span, div, p, button': [
        makeRich({
          text: '\u200E10:30 AM\u200E|\u2066Client Kickoff\u2069',
          children: [
            makeRich({ tagName: 'SPAN', text: '\u200E10:30 AM\u200E' }),
            makeRich({ tagName: 'SPAN', text: '\u200E|\u200F' }),
            makeRich({ tagName: 'SPAN', text: '\u2066Client Kickoff\u2069' }),
          ],
        }),
      ],
    });
    expect(scrapeLiveMeetingTitle('google_meet')).toBe('Client Kickoff');

    // Leaf clock node with \u200E/\u200F and nextElementSibling chain.
    const bidiTitleSib = makeRich({ tagName: 'SPAN', text: '\u200BHọp sản phẩm Q4\u202E' });
    const bidiSepSib = makeRich({ tagName: 'SPAN', text: '\u200E\u00b7\u200F', nextElementSibling: bidiTitleSib });
    const bidiClockLeaf = makeRich({ tagName: 'SPAN', text: '\u200E14:00 CH\u200F', nextElementSibling: bidiSepSib });
    installDoc({ 'span, div, p, button': [bidiClockLeaf] });
    expect(scrapeLiveMeetingTitle('google_meet')).toBe('Họp sản phẩm Q4');

    // Truncating at 200 UTF-16 units inside scrapeLiveMeetingTitle never leaves unpaired surrogates.
    const longEmojiTitle = `${'B'.repeat(199)}\uD83D\uDE80extra`;
    installDoc({ '[data-meeting-title]': [makeRich({ attrs: { 'data-meeting-title': longEmojiTitle } })] });
    const scrapedMeetLong = scrapeLiveMeetingTitle('google_meet');
    expect(scrapedMeetLong).toBe('B'.repeat(199));
    expect(scrapedMeetLong!.isWellFormed()).toBe(true);

    installDoc(
      { '[data-testid="meeting-topic"], .meeting-topic, #meeting-topic, [class*="meeting-info"] h1, [class*="meeting-info"] h2, h1, h2, [role="heading"]': [makeRich({ text: longEmojiTitle })] },
      'Zoom Workplace',
    );
    const scrapedZoomLong = scrapeLiveMeetingTitle('zoom');
    expect(scrapedZoomLong).toBe('B'.repeat(199));
    expect(scrapedZoomLong!.isWellFormed()).toBe(true);

    installDoc(
      { '[data-tid="call-title"], [data-tid="meeting-title"], [data-tid="meeting-header-title"], [data-tid="title"], h1, h2, [role="heading"]': [makeRich({ text: longEmojiTitle })] },
      'Microsoft Teams',
    );
    const scrapedTeamsLong = scrapeLiveMeetingTitle('teams');
    expect(scrapedTeamsLong).toBe('B'.repeat(199));
    expect(scrapedTeamsLong!.isWellFormed()).toBe(true);

    // 7. scrapeLiveMeetingTitle remains 100% self-contained when serialized via func.toString() and executed in an isolated VM context.
    const serialized = scrapeLiveMeetingTitle.toString();
    for (const outerSymbol of [
      'FORMAT_CHARS',
      'CONTROL_CHARS',
      'TITLE_MAX',
      'normalizeRoomText',
      'truncateRoomText',
      'MEET_CODE_RE',
      'CLOCK_ONLY_RE',
      'CLOCK_RANGE_RE',
      'CLOCK_SEP_RE',
      'GENERIC_MEET_TITLES',
      'GENERIC_ZOOM_TITLES',
      'GENERIC_TEAMS_TITLES',
      'MEETINGS_OPTIONAL_HOST_PERMISSIONS',
    ]) {
      expect(serialized).not.toContain(outerSymbol);
    }

    // 8. Parity check: cleanExtractedRoomTitle and scrapeLiveMeetingTitle agree on bidi, disguised codes, lone surrogates, and 200-unit emoji truncation.
    const parityCases: Array<{ platform: 'google_meet' | 'zoom' | 'teams'; raw: string }> = [
      { platform: 'google_meet', raw: '\u202EBD\u200B Meeting\u2069\uFEFF' },
      { platform: 'google_meet', raw: '\u200BMeet' },
      { platform: 'google_meet', raw: 'abc-\u200Bdefg-hij' },
      { platform: 'google_meet', raw: 'Sprint \uD800 Review' },
      { platform: 'google_meet', raw: `${'C'.repeat(199)}\uD83D\uDE80tail` },
      { platform: 'google_meet', raw: `${'C'.repeat(198)}\uD83D\uDE80tail` },
      { platform: 'zoom', raw: `${'Z'.repeat(199)}\uD83D\uDE80 - Zoom Workplace` },
      { platform: 'teams', raw: `Meet | \u200E${'T'.repeat(199)}\uD83D\uDE80 | Microsoft Teams` },
    ];
    for (const { platform, raw } of parityCases) {
      installDoc({}, raw);
      expect(scrapeLiveMeetingTitle(platform)).toBe(cleanExtractedRoomTitle(platform, raw));
    }
    const isolatedFn = runInNewContext(`(${serialized})`, {
      window: { innerWidth: 1280, innerHeight: 800 },
      document: {
        title: 'Meet - upq-uhaz-ibm',
        querySelectorAll: (sel: string) =>
          sel === 'span, div, p, button'
            ? [makeRich({ tagName: 'SPAN', text: '\u200E9:15 AM\u200F | \u202EBoard Sync\u202C' })]
            : [],
      },
    }) as (platform: 'google_meet' | 'zoom' | 'teams') => string | null;
    expect(isolatedFn('google_meet')).toBe('Board Sync');
  });

  it('diagnoseActiveTabCapture classifies meeting, capturable, restricted, and unknown tabs accurately (#9840)', () => {
    expect(diagnoseActiveTabCapture({ url: 'https://meet.google.com/upq-uhaz-ibm' })).toBe('meeting');
    expect(diagnoseActiveTabCapture({ url: 'https://us02web.zoom.us/wc/81234567890/join' })).toBe('meeting');
    expect(diagnoseActiveTabCapture({ url: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_1/0' })).toBe('meeting');

    expect(diagnoseActiveTabCapture({ url: 'https://meet.google.com/' })).toBe('capturable');
    expect(diagnoseActiveTabCapture({ url: 'https://app.example.com/call' })).toBe('capturable');
    expect(diagnoseActiveTabCapture({ url: 'http://localhost:3000/room' })).toBe('capturable');
    expect(diagnoseActiveTabCapture({ url: 'https://chrome.google.com/docs' })).toBe('capturable');

    for (const restricted of [
      'chrome://extensions',
      'chrome://newtab/',
      'edge://settings/profiles',
      'about:blank',
      'chrome-extension://abcdefghijklmnop/popup.html',
      'https://chromewebstore.google.com/detail/ludy/abcdef',
      'https://chrome.google.com/webstore/category/extensions',
      'https://chrome.google.com/webstore',
    ]) {
      expect(diagnoseActiveTabCapture({ url: restricted })).toBe('restricted');
    }

    expect(diagnoseActiveTabCapture(undefined)).toBe('unknown');
    expect(diagnoseActiveTabCapture(null)).toBe('unknown');
    expect(diagnoseActiveTabCapture({})).toBe('unknown');
    expect(diagnoseActiveTabCapture({ url: '' })).toBe('unknown');
    expect(diagnoseActiveTabCapture({ url: 'not-a-url' })).toBe('unknown');
  });

  it('extractLiveMeetingTitle requires both scripting and pinned meeting host permissions and sanitizes output', async () => {
    const tab = { id: 7, url: 'https://meet.google.com/upq-uhaz-ibm' };
    expect(
      await extractLiveMeetingTitle(tab, {
        permissions: { contains: async ({ permissions }) => Boolean(permissions?.includes('scripting') && false) },
        scripting: { executeScript: async () => [{ result: 'BD Meeting' }] },
      }),
    ).toBeNull();

    // Never runs executeScript using Web Clipper's scripting permission when pinned meeting origins are not opted into.
    let executedWithoutOrigins = false;
    expect(
      await extractLiveMeetingTitle(tab, {
        permissions: { contains: async ({ origins }) => (origins ? false : true) },
        scripting: {
          executeScript: async () => {
            executedWithoutOrigins = true;
            return [{ result: 'BD Meeting' }];
          },
        },
      }),
    ).toBeNull();
    expect(executedWithoutOrigins).toBe(false);

    expect(
      await extractLiveMeetingTitle(tab, {
        permissions: { contains: async () => true },
        scripting: { executeScript: async () => [{ result: '  7:59 PM | BD\u0000 Meeting  ' }] },
      }),
    ).toBe('BD Meeting');
  });

  it('checks only the active tab pinned origin and guards invalid tab.id and non-array executeScript results (#10149)', async () => {
    expect(requiredHostOriginForDetected(detectActiveMeetingTab({ url: 'https://meet.google.com/upq-uhaz-ibm' })!)).toBe('https://meet.google.com/*');
    expect(requiredHostOriginForDetected(detectActiveMeetingTab({ url: 'https://zoom.us/j/987654321' })!)).toBe('https://*.zoom.us/*');
    expect(requiredHostOriginForDetected(detectActiveMeetingTab({ url: 'https://us02web.zoom.us/wc/81234567890/join' })!)).toBe('https://*.zoom.us/*');
    expect(requiredHostOriginForDetected(detectActiveMeetingTab({ url: 'https://teams.microsoft.com/v2/?meetingJoin=true' })!)).toBe('https://teams.microsoft.com/*');
    expect(requiredHostOriginForDetected(detectActiveMeetingTab({ url: 'https://teams.live.com/v2/?MEETINGJOIN=TRUE' })!)).toBe('https://teams.live.com/*');
    // Rejects mismatched platform/host, non-https, port, credentials, and unknown hosts.
    expect(requiredHostOriginForDetected({ platform: 'zoom', roomCode: null, url: 'https://meet.google.com/upq-uhaz-ibm' })).toBeNull();
    expect(requiredHostOriginForDetected({ platform: 'google_meet', roomCode: null, url: 'http://meet.google.com/upq-uhaz-ibm' })).toBeNull();
    expect(requiredHostOriginForDetected({ platform: 'google_meet', roomCode: null, url: 'https://meet.google.com:8443/upq-uhaz-ibm' })).toBeNull();
    expect(requiredHostOriginForDetected({ platform: 'google_meet', roomCode: null, url: 'https://user:pass@meet.google.com/upq-uhaz-ibm' })).toBeNull();
    expect(requiredHostOriginForDetected({ platform: 'zoom', roomCode: null, url: 'https://notzoom.us/j/987654321' })).toBeNull();

    // Succeeds on Google Meet when ONLY https://meet.google.com/* + scripting are granted (Zoom/Teams revoked).
    const checkedOriginLists: string[][] = [];
    const grantedOnlyMeet = new Set(['https://meet.google.com/*']);
    const meetResult = await extractLiveMeetingTitle(
      { id: 12, url: 'https://meet.google.com/upq-uhaz-ibm' },
      {
        permissions: {
          contains: async ({ permissions = [], origins = [] }) => {
            if (origins.length > 0) checkedOriginLists.push([...origins]);
            return permissions.every((p) => p === 'scripting') && origins.every((o) => grantedOnlyMeet.has(o));
          },
        },
        scripting: { executeScript: async () => [{ result: 'BD Meeting' }] },
      },
    );
    expect(meetResult).toBe('BD Meeting');
    expect(checkedOriginLists).toEqual([['https://meet.google.com/*']]);

    // Succeeds on root zoom.us when ONLY https://*.zoom.us/* + scripting are granted.
    const zoomOrigins: string[][] = [];
    const grantedOnlyZoom = new Set(['https://*.zoom.us/*']);
    const zoomResult = await extractLiveMeetingTitle(
      { id: 0, url: 'https://zoom.us/j/987654321' },
      {
        permissions: {
          contains: async ({ permissions = [], origins = [] }) => {
            if (origins.length > 0) zoomOrigins.push([...origins]);
            return permissions.every((p) => p === 'scripting') && origins.every((o) => grantedOnlyZoom.has(o));
          },
        },
        scripting: { executeScript: async () => [{ result: 'Board Sync' }] },
      },
    );
    expect(zoomResult).toBe('Board Sync');
    expect(zoomOrigins).toEqual([['https://*.zoom.us/*']]);

    // Fails closed when only an unrelated meeting origin is granted.
    let ranWrongOrigin = false;
    expect(
      await extractLiveMeetingTitle(
        { id: 15, url: 'https://teams.microsoft.com/v2/?meetingJoin=true' },
        {
          permissions: {
            contains: async ({ permissions = [], origins = [] }) =>
              permissions.every((p) => p === 'scripting') && origins.every((o) => o === 'https://teams.live.com/*'),
          },
          scripting: {
            executeScript: async () => {
              ranWrongOrigin = true;
              return [{ result: 'Q4 Sync' }];
            },
          },
        },
      ),
    ).toBeNull();
    expect(ranWrongOrigin).toBe(false);

    // Rejects invalid tab.id (TAB_ID_NONE = -1, negative, fractional, NaN, Infinity) without querying permissions or injecting.
    for (const badId of [-1, -42, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      let calledPerms = false;
      let calledScript = false;
      expect(
        await extractLiveMeetingTitle(
          { id: badId, url: 'https://meet.google.com/upq-uhaz-ibm' },
          {
            permissions: {
              contains: async () => {
                calledPerms = true;
                return true;
              },
            },
            scripting: {
              executeScript: async () => {
                calledScript = true;
                return [{ result: 'Should Not Run' }];
              },
            },
          },
        ),
      ).toBeNull();
      expect(calledPerms).toBe(false);
      expect(calledScript).toBe(false);
    }

    // Guards non-array executeScript returns and synchronous permission throws without throwing.
    for (const badReturn of [null, undefined, {}, 'unexpected', []]) {
      expect(
        await extractLiveMeetingTitle(
          { id: 9, url: 'https://meet.google.com/upq-uhaz-ibm' },
          {
            permissions: { contains: async () => true },
            scripting: {
              executeScript: async () => badReturn as unknown as Array<{ result?: unknown }>,
            },
          },
        ),
      ).toBeNull();
    }

    expect(
      await extractLiveMeetingTitle(
        { id: 9, url: 'https://meet.google.com/upq-uhaz-ibm' },
        {
          permissions: {
            contains: () => {
              throw new Error('permissions API unavailable');
            },
          },
          scripting: { executeScript: async () => [{ result: 'BD Meeting' }] },
        },
      ),
    ).toBeNull();
  });
});

describe('Language & Visibility contract parity, messages, API, and capture-run', () => {
  it('matches @ludy/kernel-contract MEETING_LANGUAGES and MEETING_VISIBILITIES and validates with zMeetingCreate', () => {
    expect([...MEETING_LANGUAGES]).toEqual([...CONTRACT_LANGUAGES]);
    expect([...MEETING_VISIBILITIES]).toEqual([...CONTRACT_VISIBILITIES]);
    expect(DEFAULT_MEETING_LANGUAGE).toBe('vi');
    expect(DEFAULT_MEETING_VISIBILITY).toBe('attendees');
    expect(normalizeMeetingLanguage('en')).toBe('en');
    expect(normalizeMeetingLanguage('fr')).toBe('vi');
    expect(normalizeMeetingVisibility('org')).toBe('org');
    expect(normalizeMeetingVisibility('public')).toBe('attendees');
    expect(
      zMeetingCreate.safeParse({
        title: 'BD Meeting',
        language: 'en',
        visibility: 'org',
        consentMethod: 'in_call_chat',
      }).success,
    ).toBe(true);
  });

  it('forwards language and visibility through messages, api.createMeeting, and capture-run', async () => {
    const baseReq = {
      title: 'BD Meeting',
      consentMethod: 'in_call_chat',
      consentAgreed: true,
      keepVideo: false,
      liveNotes: false,
      streamId: 's1',
    };
    expect(parseStartRequest({ ...baseReq, language: 'en', visibility: 'org' })).toEqual({
      ...baseReq,
      language: 'en',
      visibility: 'org',
    });
    expect(parseStartRequest({ ...baseReq, language: 'jp', visibility: 'everyone' })).toEqual(baseReq);

    const baseCmd = {
      target: 'offscreen',
      type: 'capture-start',
      address: 'https://api.ludy.vn',
      token: 'crx_t',
      orgId: 'o1',
      uploads: 'direct',
      ...baseReq,
    };
    expect(parseCaptureStart({ ...baseCmd, language: 'en', visibility: 'org' })).toEqual({
      ...baseCmd,
      language: 'en',
      visibility: 'org',
    });

    const bodies: Array<Record<string, unknown>> = [];
    const client = createClient('https://api.ludy.vn', 'crx_tok', async (_u, init) => {
      bodies.push((JSON.parse(String(init?.body ?? '{}')) as { json: Record<string, unknown> }).json);
      return new Response(JSON.stringify({ json: { meetingId: '99999999-9999-4999-8999-999999999999' } }), { status: 200 });
    });
    await client.createMeeting({
      title: 'BD Meeting',
      language: 'en',
      visibility: 'org',
      keepVideo: false,
      consentMethod: 'in_call_chat',
      liveNotes: false,
    });
    expect(bodies[0]).toMatchObject({ language: 'en', visibility: 'org' });

    class FakeRecorder {
      static isTypeSupported = () => true;
      state = 'inactive';
      mimeType = 'audio/webm';
      ondataavailable: ((ev: { data: Blob }) => void) | null = null;
      private listeners = new Map<string, Array<() => void>>();
      start() {
        this.state = 'recording';
      }
      stop() {
        this.state = 'inactive';
        queueMicrotask(() => {
          for (const cb of this.listeners.get('stop') ?? []) cb();
        });
      }
      addEventListener(type: string, cb: () => void) {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), cb]);
      }
    }
    class FakeStream {
      getTracks = () => [{ stop() {} }];
      getAudioTracks = () => [{ stop() {} }];
      getVideoTracks = () => [];
    }
    class FakeAudioContext {
      destination = {};
      createMediaStreamDestination = () => ({ stream: new FakeStream() });
      createMediaStreamSource = () => ({ connect() {} });
      close = () => Promise.resolve();
    }
    vi.stubGlobal('MediaRecorder', FakeRecorder);
    vi.stubGlobal('MediaStream', FakeStream);
    vi.stubGlobal('AudioContext', FakeAudioContext);

    const createdInputs: Array<Parameters<Client['createMeeting']>[0]> = [];
    const deps: CaptureDeps = {
      store: {
        put: async () => undefined,
        append: async () => undefined,
        list: async () => [],
        chunks: async () => [],
        remove: async () => undefined,
      },
      client: () =>
        ({
          createMeeting: async (input: Parameters<Client['createMeeting']>[0]) => {
            createdInputs.push(input);
            return { meetingId: 'm-cap' };
          },
          captureHeartbeat: async () => ({ open: true }),
          recordingStopped: async () => undefined,
          uploadMedia: async () => ({ fileId: 'f1' }),
        }) as unknown as Client,
      getTabStream: async () => new FakeStream() as unknown as MediaStream,
      getMicStream: async () => null,
      now: () => 1_700_000_000_000,
    };
    const started = await startCapture(
      {
        address: 'https://api.ludy.vn',
        token: 'crx_t',
        orgId: 'org-1',
        uploads: 'direct',
        title: 'BD Meeting',
        consentMethod: 'in_call_chat',
        consentAgreed: true,
        keepVideo: false,
        liveNotes: false,
        language: 'en',
        visibility: 'org',
        streamId: 'stream-1',
      },
      deps,
    );
    expect(started.ok).toBe(true);
    expect(createdInputs[0]).toMatchObject({ language: 'en', visibility: 'org' });
    if (started.ok) await started.running.stop();
  });
});

describe('background live meeting badge lifecycle', () => {
  async function bootBackground(opts: {
    lang?: 'vi' | 'en';
    enabled?: Record<string, boolean>;
    activeTab?: { id?: number; url?: string; active?: boolean };
    hasRecording?: boolean;
    hasLost?: boolean;
  }) {
    vi.resetModules();
    let currentTab = opts.activeTab;
    const storageData: Record<string, unknown> = {
      'ludy-extension-state': {
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        accounts: { org1: { orgId: 'org1', orgSlug: 'dos', token: 'crx_t', expiresAt: '2027-01-01T00:00:00Z' } },
        activeOrg: 'org1',
        enabled: opts.enabled ?? { meetings: true },
      },
      ...(opts.hasRecording
        ? {
            [RECORDING_KEY]: {
              meetingId: 'm-rec',
              title: 'Live',
              startedAt: Date.now(),
              keepVideo: false,
              micMissing: false,
            },
          }
        : {}),
      ...(opts.hasLost
        ? {
            [LOST_KEY]: {
              meetingId: 'm-lost',
              title: 'Lost',
              reason: 'tab_closed',
              at: Date.now(),
              uploaded: true,
            },
          }
        : {}),
    };
    let badgeText = opts.hasRecording ? 'REC' : opts.hasLost ? '!' : '';
    let badgeColor = '';
    let badgeTitle = 'Ludy';
    let failStorageGet = false;
    const msgListeners: Array<(msg: unknown, sender: unknown, respond: (r: unknown) => void) => boolean | void> = [];
    const tabUpdated: Array<(tabId: number, info: { url?: string; status?: string }, tab: { url?: string; active?: boolean }) => void> = [];
    const tabActivated: Array<() => void> = [];
    const windowFocused: Array<(windowId: number) => void> = [];
    const permAdded: Array<() => void> = [];
    const permRemoved: Array<() => void> = [];
    const storageChanged: Array<(changes: Record<string, unknown>, areaName: string) => void> = [];

    vi.stubGlobal('navigator', { language: opts.lang === 'en' ? 'en-US' : 'vi-VN' });
    vi.stubGlobal('chrome', {
      i18n: { getUILanguage: () => (opts.lang === 'en' ? 'en-US' : 'vi') },
      runtime: {
        id: 'test-ext',
        onMessage: { addListener: (fn: typeof msgListeners[number]) => msgListeners.push(fn) },
      },
      offscreen: { closeDocument: async () => undefined },
      storage: {
        local: {
          get: async (keys: string | string[]) => {
            if (failStorageGet) throw new Error('storage unavailable');
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.filter((k) => k in storageData).map((k) => [k, storageData[k]]));
          },
          set: async (items: Record<string, unknown>) => {
            Object.assign(storageData, items);
            for (const fn of storageChanged) fn(Object.fromEntries(Object.keys(items).map((k) => [k, { newValue: items[k] }])), 'local');
          },
          remove: async (key: string) => {
            delete storageData[key];
            for (const fn of storageChanged) fn({ [key]: {} }, 'local');
          },
          setAccessLevel: async () => undefined,
        },
        session: { get: async () => ({}), set: async () => undefined, remove: async () => undefined },
        onChanged: {
          addListener: (fn: (changes: Record<string, unknown>, areaName: string) => void) => storageChanged.push(fn),
        },
      },
      tabs: {
        query: async () => (currentTab ? [currentTab] : []),
        onUpdated: { addListener: (fn: typeof tabUpdated[number]) => tabUpdated.push(fn) },
        onActivated: { addListener: (fn: () => void) => tabActivated.push(fn) },
      },
      windows: {
        WINDOW_ID_NONE: -1,
        onFocusChanged: { addListener: (fn: (id: number) => void) => windowFocused.push(fn) },
      },
      permissions: {
        onAdded: { addListener: (fn: () => void) => permAdded.push(fn) },
        onRemoved: { addListener: (fn: () => void) => permRemoved.push(fn) },
      },
      action: {
        setBadgeText: async ({ text }: { text: string }) => {
          badgeText = text;
        },
        setBadgeBackgroundColor: async ({ color }: { color: string }) => {
          badgeColor = color;
        },
        setTitle: async ({ title }: { title: string }) => {
          badgeTitle = title;
        },
      },
    });

    await import('../src/background.ts');
    await settle();
    return {
      getBadge: () => ({ badgeText, badgeColor, badgeTitle }),
      setTab: (next: typeof currentTab) => {
        currentTab = next;
      },
      fireTabActivated: async () => {
        for (const fn of tabActivated) fn();
        await settle();
      },
      fireTabUpdated: async (url: string) => {
        for (const fn of tabUpdated) fn(1, { url }, { url, active: true });
        await settle();
      },
      fireWindowFocus: async (windowId: number) => {
        for (const fn of windowFocused) fn(windowId);
        await settle();
      },
      firePermissionsRemoved: async () => {
        currentTab = { id: 1 };
        for (const fn of permRemoved) fn();
        await settle();
      },
      disableMeetings: async () => {
        storageData['ludy-extension-state'] = {
          ...(storageData['ludy-extension-state'] as Record<string, unknown>),
          enabled: { meetings: false },
        };
        for (const fn of storageChanged) fn({ 'ludy-extension-state': {} }, 'local');
        await settle();
      },
      setFailStorageGet: (fail: boolean) => {
        failStorageGet = fail;
      },
      fireLost: async () => {
        for (const fn of msgListeners) {
          fn({ type: 'lost', reason: 'tab_closed', meetingId: 'm-rec', title: 'Live', uploaded: true }, { id: 'test-ext' }, () => undefined);
        }
        await settle();
      },
    };
  }

  it('sets crisp green ● badge and localized tooltip on Google Meet / Zoom / Teams and clears on non-meeting tabs', async () => {
    const viBg = await bootBackground({ lang: 'vi', activeTab: { id: 1, url: 'https://meet.google.com/upq-uhaz-ibm' } });
    expect(viBg.getBadge()).toEqual({
      badgeText: '●',
      badgeColor: '#16a34a',
      badgeTitle: 'Ludy: Đang trong Google Meet - bấm để ghi âm',
    });

    viBg.setTab({ id: 2, url: 'https://news.ycombinator.com' });
    await viBg.fireTabActivated();
    expect(viBg.getBadge()).toEqual({
      badgeText: '',
      badgeColor: '#16a34a',
      badgeTitle: 'Ludy',
    });

    viBg.setTab({ id: 3, url: 'https://us02web.zoom.us/wc/123456789/join' });
    await viBg.fireTabUpdated('https://us02web.zoom.us/wc/123456789/join');
    expect(viBg.getBadge().badgeText).toBe('●');
    expect(viBg.getBadge().badgeTitle).toBe('Ludy: Đang trong Zoom - bấm để ghi âm');

    // WINDOW_ID_NONE does not clear the active call badge.
    await viBg.fireWindowFocus(-1);
    expect(viBg.getBadge().badgeText).toBe('●');

    // Revoking permissions or turning meetings off clears the badge immediately.
    await viBg.firePermissionsRemoved();
    expect(viBg.getBadge().badgeText).toBe('');
    expect(viBg.getBadge().badgeTitle).toBe('Ludy');

    const enBg = await bootBackground({ lang: 'en', activeTab: { id: 1, url: 'https://meet.google.com/upq-uhaz-ibm' } });
    expect(enBg.getBadge()).toEqual({
      badgeText: '●',
      badgeColor: '#16a34a',
      badgeTitle: 'Ludy: Google Meet detected - click to record',
    });
    await enBg.disableMeetings();
    expect(enBg.getBadge().badgeText).toBe('');
  });

  it('never overwrites REC or ! badges on active/failed storage reads or markLost storage transitions', async () => {
    const recBg = await bootBackground({
      lang: 'vi',
      activeTab: { id: 1, url: 'https://meet.google.com/upq-uhaz-ibm' },
      hasRecording: true,
    });
    expect(recBg.getBadge().badgeText).toBe('REC');
    await recBg.fireTabActivated();
    expect(recBg.getBadge().badgeText).toBe('REC');
    recBg.setFailStorageGet(true);
    await recBg.fireTabActivated();
    expect(recBg.getBadge().badgeText).toBe('REC');
    recBg.setFailStorageGet(false);

    // markLost writes LOST_KEY before removing RECORDING_KEY so synchronous storage.onChanged never clears '!'.
    await recBg.fireLost();
    expect(recBg.getBadge().badgeText).toBe('!');

    const lostBg = await bootBackground({
      lang: 'vi',
      activeTab: { id: 1, url: 'https://meet.google.com/upq-uhaz-ibm' },
      hasLost: true,
    });
    expect(lostBg.getBadge().badgeText).toBe('!');
    await lostBg.fireTabActivated();
    expect(lostBg.getBadge().badgeText).toBe('!');
  });
});

describe('popup instant live detection, BD Meeting prefill, seamless upgrade, and Language/Visibility pickers', () => {
  interface FakeEl {
    tag: string;
    id: string;
    className: string;
    type: string;
    value: string;
    checked: boolean;
    disabled: boolean;
    hidden: boolean;
    attributes: Record<string, string>;
    children: Array<FakeEl | string>;
    listeners: Map<string, Array<() => void>>;
    setAttribute(k: string, v: string): void;
    removeAttribute(k: string): void;
    append(...items: Array<FakeEl | string>): void;
    replaceChildren(...items: Array<FakeEl | string>): void;
    addEventListener(ev: string, cb: () => void): void;
    after(): void;
    remove(): void;
    focus(): void;
    click(): void;
    setChecked(next: boolean): void;
    setValue(next: string): void;
    selectOption(next: string): void;
    textContentValue(): string;
  }

  function makeEl(tag: string, idMap: Map<string, FakeEl>): FakeEl {
    const el: FakeEl = {
      tag,
      id: '',
      className: '',
      type: '',
      value: '',
      checked: false,
      disabled: false,
      hidden: false,
      attributes: {},
      children: [],
      listeners: new Map(),
      setAttribute(k, v) {
        el.attributes[k] = v;
        if (k === 'id') {
          el.id = v;
          idMap.set(v, el);
        } else if (k === 'class') {
          el.className = v;
        } else if (k === 'type') {
          el.type = v;
        } else if (k === 'value') {
          el.value = v;
        }
      },
      removeAttribute(k) {
        delete el.attributes[k];
      },
      append(...items) {
        el.children.push(...items);
      },
      replaceChildren(...items) {
        el.children = [...items];
        idMap.clear();
        const visit = (n: FakeEl) => {
          if (n.id) idMap.set(n.id, n);
          for (const c of n.children) if (typeof c !== 'string') visit(c);
        };
        visit(el);
      },
      addEventListener(ev, cb) {
        el.listeners.set(ev, [...(el.listeners.get(ev) ?? []), cb]);
      },
      after() {},
      remove() {},
      focus() {},
      click() {
        for (const cb of el.listeners.get('click') ?? []) cb();
      },
      setChecked(next) {
        el.checked = next;
        for (const cb of el.listeners.get('change') ?? []) cb();
      },
      setValue(next) {
        el.value = next;
        for (const cb of el.listeners.get('input') ?? []) cb();
      },
      selectOption(next) {
        el.value = next;
        for (const cb of el.listeners.get('change') ?? []) cb();
      },
      textContentValue() {
        return el.children.map((c) => (typeof c === 'string' ? c : c.textContentValue())).join('');
      },
    };
    return el;
  }

  async function mountPopup(opts: {
    initialPermissions: string[];
    initialOrigins: string[];
    getTab: () => { id: number; url?: string; title?: string };
    extractedTitle?: string | null;
    getExtractedTitle?: () => string | null;
    agendaOff?: boolean;
    twoOrgs?: boolean;
    expireFirstOrgOnNextMe?: () => boolean;
    sendMessage?: (msg: unknown) => Promise<unknown>;
  }) {
    vi.resetModules();
    const heldPerms = new Set(opts.initialPermissions);
    const heldOrigins = new Set(opts.initialOrigins);
    const requestedPerms: Array<{ permissions?: string[]; origins?: string[] }> = [];
    const removedPerms: Array<{ permissions?: string[]; origins?: string[] }> = [];
    const sentMessages: unknown[] = [];
    const callOrder: string[] = [];
    let executeScriptCalls = 0;
    const storageData: Record<string, unknown> = {
      'ludy-extension-state': {
        appAddress: 'https://app.ludy.vn',
        apiAddress: 'https://api.ludy.vn',
        accounts: {
          org1: { orgId: 'org1', orgSlug: 'dos', token: 'crx_t', expiresAt: '2027-01-01T00:00:00Z', tokenId: 'tok-1' },
          ...(opts.twoOrgs
            ? { org2: { orgId: 'org2', orgSlug: 'other', token: 'crx_t2', expiresAt: '2027-01-01T00:00:00Z', tokenId: 'tok-2' } }
            : {}),
        },
        activeOrg: 'org1',
        enabled: { meetings: true },
      },
    };
    const idMap = new Map<string, FakeEl>();
    const root = makeEl('div', idMap);
    root.setAttribute('id', 'root');

    vi.stubGlobal('document', {
      getElementById: (id: string) => (id === 'root' ? root : (idMap.get(id) ?? null)),
      createElement: (tag: string) => makeEl(tag, idMap),
    });
    vi.stubGlobal('IDBKeyRange', { bound: (lower: unknown, upper: unknown) => ({ lower, upper }) });
    vi.stubGlobal('indexedDB', {
      databases: async () => [],
      open: () => {
        const db = {
          objectStoreNames: { contains: () => true },
          onversionchange: null,
          close: () => undefined,
          transaction: () => ({
            oncomplete: null,
            onerror: null,
            onabort: null,
            error: null,
            objectStore: () => ({
              getAll: () => {
                const req = { result: [] as unknown[], onsuccess: null as null | (() => void), onerror: null };
                queueMicrotask(() => req.onsuccess?.());
                return req;
              },
            }),
          }),
        };
        const req = { result: db, onupgradeneeded: null, onsuccess: null as null | (() => void), onerror: null };
        queueMicrotask(() => req.onsuccess?.());
        return req;
      },
    });
    vi.stubGlobal('navigator', {
      language: 'vi-VN',
      userAgent: 'TestBrowser',
      permissions: { query: async () => ({ state: 'granted' }) },
      clipboard: { writeText: async () => undefined },
    });
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/extension/me')) {
        callOrder.push('me');
        const auth = new Headers(init?.headers).get('authorization');
        if (auth === 'Bearer crx_t' && opts.expireFirstOrgOnNextMe?.()) {
          return new Response('{}', { status: 401 });
        }
        const isSecond = auth === 'Bearer crx_t2';
        return new Response(
          JSON.stringify({
            tokenId: isSecond ? 'tok-2' : 'tok-1',
            orgId: isSecond ? 'org2' : 'org1',
            scopes: ['meetings', 'agenda'],
            expiresAt: '2027-01-01T00:00:00Z',
            features: { meetings: true, agenda: true, notes: false },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/api/rpc/meetings/agenda/next')) {
        return new Response(JSON.stringify({ json: { enabled: !opts.agendaOff, events: [] } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('chrome', {
      i18n: { getUILanguage: () => 'vi' },
      runtime: {
        getURL: (path: string) => `chrome-extension://test/${path}`,
        getManifest: () => ({ web_accessible_resources: [] }),
        sendMessage: async (msg: unknown) => {
          sentMessages.push(msg);
          if (opts.sendMessage) return opts.sendMessage(msg);
          return { ok: true, meetingId: 'm-new', startedAt: Date.now(), micMissing: false };
        },
      },
      tabCapture: { getMediaStreamId: async () => 'stream-1' },
      identity: { getRedirectURL: () => 'https://test.chromiumapp.org/connect', launchWebAuthFlow: async () => '' },
      action: { setBadgeText: async () => undefined, setTitle: async () => undefined },
      storage: {
        local: {
          get: async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(list.filter((k) => k in storageData).map((k) => [k, storageData[k]]));
          },
          set: async (items: Record<string, unknown>) => Object.assign(storageData, items),
          remove: async (key: string) => void delete storageData[key],
        },
        session: { get: async () => ({}), set: async () => undefined, remove: async () => undefined },
      },
      permissions: {
        contains: async ({ permissions = [], origins = [] }: { permissions?: string[]; origins?: string[] }) =>
          permissions.every((p) => heldPerms.has(p)) && origins.every((o) => heldOrigins.has(o)),
        request: async (req: { permissions?: string[]; origins?: string[] }) => {
          requestedPerms.push(req);
          for (const p of req.permissions ?? []) heldPerms.add(p);
          for (const o of req.origins ?? []) heldOrigins.add(o);
          return true;
        },
        remove: async (req: { permissions?: string[]; origins?: string[] }) => {
          removedPerms.push(req);
          for (const p of req.permissions ?? []) heldPerms.delete(p);
          for (const o of req.origins ?? []) heldOrigins.delete(o);
          return true;
        },
      },
      tabs: {
        query: async () => {
          callOrder.push('tabs.query');
          return [opts.getTab()];
        },
        create: async () => undefined,
      },
      scripting: {
        executeScript: async () => {
          executeScriptCalls += 1;
          const result = opts.getExtractedTitle ? opts.getExtractedTitle() : (opts.extractedTitle ?? null);
          return [{ result }];
        },
      },
    });

    await import('../src/popup.ts');
    await vi.waitFor(() => {
      expect(idMap.get('start')).toBeDefined();
    });
    return { idMap, root, requestedPerms, removedPerms, sentMessages, callOrder, getExecuteScriptCalls: () => executeScriptCalls, heldPerms, heldOrigins };
  }

  it('queries active tab before /me, extracts BD Meeting, shows live banner, suppresses agenda-off, and sends language/visibility', async () => {
    const ui = await mountPopup({
      initialPermissions: [...MEETINGS_OPTIONAL_PERMISSIONS],
      initialOrigins: [...MEETINGS_OPTIONAL_HOST_PERMISSIONS],
      getTab: () => ({ id: 1, url: 'https://meet.google.com/upq-uhaz-ibm', title: 'Meet - upq-uhaz-ibm' }),
      extractedTitle: 'BD Meeting',
      agendaOff: true,
    });

    expect(ui.callOrder.indexOf('tabs.query')).toBeLessThan(ui.callOrder.indexOf('me'));
    expect(ui.idMap.get('live-call-text')?.textContentValue()).toBe('Đang trong cuộc họp Google Meet · BD Meeting');
    expect(ui.idMap.get('live-redetect')?.textContentValue()).toBe(VIETNAMESE.liveRedetect);
    expect(ui.idMap.get('agenda-off')).toBeUndefined();
    expect(ui.idMap.get('enable-auto-detect')).toBeUndefined();
    expect(ui.idMap.get('title')?.value).toBe('BD Meeting');

    const optionsDetails = ui.idMap.get('recording-options')!;
    expect('open' in optionsDetails.attributes).toBe(false);
    expect(ui.idMap.get('meeting-visibility-hint')?.textContentValue()).toBe(VIETNAMESE.meetingVisibilityHint);
    expect(ui.getExecuteScriptCalls()).toBe(1);

    const preStartLangEl = ui.idMap.get('meeting-language')!;
    ui.idMap.get('meeting-language')!.selectOption('en');
    ui.idMap.get('meeting-visibility')!.selectOption('org');
    expect(ui.idMap.get('method')).toBeUndefined();
    expect(ui.idMap.get('agreed')).toBeUndefined();
    ui.idMap.get('start')!.click();

    await vi.waitFor(() => {
      expect(ui.sentMessages.length).toBe(1);
    });
    expect(ui.sentMessages[0]).toMatchObject({
      type: 'start',
      title: 'BD Meeting',
      consentMethod: 'told_at_start',
      consentAgreed: true,
      language: 'en',
      visibility: 'org',
    });

    // Wait for post-start render() to commit fresh DOM before checking reset state and executeScript cache.
    await vi.waitFor(() => {
      expect(ui.idMap.get('meeting-language')).not.toBe(preStartLangEl);
    });
    expect(ui.idMap.get('agreed')).toBeUndefined();
    expect(ui.getExecuteScriptCalls()).toBe(1);
    expect(ui.idMap.get('title')?.value).toBe('BD Meeting');
    const langOpts = ui.idMap.get('meeting-language')!.children as FakeEl[];
    const visOpts = ui.idMap.get('meeting-visibility')!.children as FakeEl[];
    expect(langOpts.find((o) => o.attributes.value === 'vi' && (o as unknown as { selected?: boolean }).selected)).toBeDefined();
    expect(visOpts.find((o) => o.attributes.value === 'attendees' && (o as unknown as { selected?: boolean }).selected)).toBeDefined();

    // Turning Meetings off revokes both permissions and the 4 pinned meeting origins.
    const findButton = (node: FakeEl, label: string): FakeEl | undefined => {
      if (node.tag === 'button' && node.textContentValue() === label) return node;
      for (const child of node.children) {
        if (typeof child !== 'string') {
          const hit = findButton(child, label);
          if (hit) return hit;
        }
      }
      return undefined;
    };
    const offBtn = findButton(ui.root, VIETNAMESE.meetingsOff);
    expect(offBtn).toBeDefined();
    offBtn!.click();
    await vi.waitFor(() => {
      expect(ui.removedPerms.length).toBe(1);
    });
    expect(ui.removedPerms[0]?.permissions?.sort()).toEqual([...MEETINGS_OPTIONAL_PERMISSIONS].sort());
    expect(ui.removedPerms[0]?.origins?.sort()).toEqual([...MEETINGS_OPTIONAL_HOST_PERMISSIONS].sort());
  });

  it('resets visibility, language, and strictOrg consent state when 401 automatically falls back to another signed-in org', async () => {
    let expire = false;
    const ui = await mountPopup({
      initialPermissions: [...MEETINGS_OPTIONAL_PERMISSIONS],
      initialOrigins: [...MEETINGS_OPTIONAL_HOST_PERMISSIONS],
      getTab: () => ({ id: 1, url: 'https://meet.google.com/upq-uhaz-ibm', title: 'Meet - upq-uhaz-ibm' }),
      extractedTitle: 'BD Meeting',
      twoOrgs: true,
      expireFirstOrgOnNextMe: () => expire,
      sendMessage: async () => ({ ok: false, reason: 'consentPolicy' }),
    });

    ui.idMap.get('meeting-visibility')!.selectOption('org');
    ui.idMap.get('meeting-language')!.selectOption('en');
    ui.idMap.get('start')!.click();
    await vi.waitFor(() => {
      expect(ui.idMap.get('agreed')).toBeDefined();
      expect(ui.idMap.get('strict-note')).toBeDefined();
    });
    ui.idMap.get('agreed')!.setChecked(true);

    expire = true;
    ui.idMap.get('org')!.selectOption('org1');

    await vi.waitFor(() => {
      const orgOpts = ui.idMap.get('org')!.children as FakeEl[];
      const activeOrg2 = orgOpts.find((o) => o.attributes.value === 'org2' && (o as unknown as { selected?: boolean }).selected);
      expect(activeOrg2).toBeDefined();
    });
    const visOpts = ui.idMap.get('meeting-visibility')!.children as FakeEl[];
    const langOpts = ui.idMap.get('meeting-language')!.children as FakeEl[];
    expect(visOpts.find((o) => o.attributes.value === 'attendees' && (o as unknown as { selected?: boolean }).selected)).toBeDefined();
    expect(langOpts.find((o) => o.attributes.value === 'vi' && (o as unknown as { selected?: boolean }).selected)).toBeDefined();
    expect(ui.idMap.get('agreed')).toBeUndefined();
    expect(ui.idMap.get('method')).toBeUndefined();
    expect(ui.idMap.get('strict-note')).toBeUndefined();
  });

  it('keeps recording unlocked for existing upgraded users, upgrades fallback to BD Meeting on 1-click auto-detect, and never latches undefined tab.url', async () => {
    let readable = false;
    const ui = await mountPopup({
      initialPermissions: ['offscreen', 'tabCapture', 'activeTab'],
      initialOrigins: [],
      getTab: () => (readable ? { id: 1, url: 'https://meet.google.com/upq-uhaz-ibm', title: 'Meet - upq-uhaz-ibm' } : { id: 1 }),
      extractedTitle: 'BD Meeting',
    });

    // 1. Existing user with core permissions is NOT locked out of recording even though tab.url was undefined.
    expect(ui.idMap.get('start')).toBeDefined();
    expect(ui.idMap.get('title')?.value).toBe('');
    const enableBtn = ui.idMap.get('enable-auto-detect');
    expect(enableBtn).toBeDefined();
    expect(enableBtn?.textContentValue()).toBe(VIETNAMESE.enableAutoDetect);
    expect(ENGLISH.enableAutoDetect).toBe('Enable auto-detect for Meet/Zoom/Teams');

    // 2. Clicking 1-click auto-detect requests scripting + the 4 pinned origins, and because titleAutoFilled was NOT latched on undefined url, it immediately fills BD Meeting!
    readable = true;
    enableBtn!.click();
    await vi.waitFor(() => {
      expect(ui.idMap.get('enable-auto-detect')).toBeUndefined();
      expect(ui.idMap.get('title')?.value).toBe('BD Meeting');
    });
    expect(ui.requestedPerms[0]?.permissions?.sort()).toEqual([...MEETINGS_OPTIONAL_PERMISSIONS].sort());
    expect(ui.requestedPerms[0]?.origins?.sort()).toEqual([...MEETINGS_OPTIONAL_HOST_PERMISSIONS].sort());
    expect(ui.idMap.get('live-call-text')?.textContentValue()).toBe('Đang trong cuộc họp Google Meet · BD Meeting');
  });

  it('supports 1-click Re-detect clearing cachedRoomTitle, updating auto-filled titles, preserving manual edits, and showing status feedback (#9840)', async () => {
    let dynamicTitle: string | null = null;
    const ui = await mountPopup({
      initialPermissions: [...MEETINGS_OPTIONAL_PERMISSIONS],
      initialOrigins: [...MEETINGS_OPTIONAL_HOST_PERMISSIONS],
      getTab: () => ({ id: 1, url: 'https://meet.google.com/upq-uhaz-ibm', title: 'Meet - upq-uhaz-ibm' }),
      getExtractedTitle: () => dynamicTitle,
    });

    // Initial load had no room title yet -> fallback title filled, banner shows room code.
    expect(ui.idMap.get('title')?.value).toMatch(/^Họp Google Meet \d{2}:\d{2} \d{2}\/\d{2}$/);
    expect(ui.idMap.get('live-call-text')?.textContentValue()).toBe('Đang trong cuộc họp Google Meet · upq-uhaz-ibm');
    expect(ui.getExecuteScriptCalls()).toBe(1);

    // 1. Click Re-detect after Meet renders the room title -> updates input, banner, and role="status" feedback with 1 script call.
    dynamicTitle = 'Q4 Product Sync';
    ui.idMap.get('live-redetect')!.click();
    await vi.waitFor(() => {
      expect(ui.idMap.get('title')?.value).toBe('Q4 Product Sync');
    });
    expect(ui.getExecuteScriptCalls()).toBe(2);
    expect(ui.idMap.get('live-call-text')?.textContentValue()).toBe('Đang trong cuộc họp Google Meet · Q4 Product Sync');
    const statusEl = ui.idMap.get('live-redetect-status');
    expect(statusEl?.attributes.role).toBe('status');
    expect(statusEl?.hidden).toBe(false);
    expect(statusEl?.textContentValue()).toBe(VIETNAMESE.liveRedetectUpdated.replace('{title}', 'Q4 Product Sync'));

    // 2. User edits title manually -> Re-detect refreshes banner and reports detected room without clobbering manual title.
    ui.idMap.get('title')!.setValue('Họp riêng khách hàng');
    dynamicTitle = 'Updated Room Title';
    ui.idMap.get('live-redetect')!.click();
    await vi.waitFor(() => {
      expect(ui.idMap.get('live-call-text')?.textContentValue()).toBe('Đang trong cuộc họp Google Meet · Updated Room Title');
    });
    expect(ui.getExecuteScriptCalls()).toBe(3);
    expect(ui.idMap.get('title')?.value).toBe('Họp riêng khách hàng');
    expect(ui.idMap.get('live-redetect-status')?.textContentValue()).toBe(
      VIETNAMESE.liveRedetectKeptManual.replace('{title}', 'Updated Room Title'),
    );

    // 3. Re-detect when no room title is found keeps manual title and shows not-found status without double-executing script.
    dynamicTitle = null;
    ui.idMap.get('live-redetect')!.click();
    await vi.waitFor(() => {
      expect(ui.idMap.get('live-redetect-status')?.textContentValue()).toBe(VIETNAMESE.liveRedetectNotFound);
    });
    expect(ui.getExecuteScriptCalls()).toBe(4);
    expect(ui.idMap.get('title')?.value).toBe('Họp riêng khách hàng');
  });
});

describe('Google Meet system notification and toast title filtering (#13393)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('rejects English and Vietnamese Meet call status/toast strings in both cleanExtractedRoomTitle and scrapeLiveMeetingTitle', () => {
    const rejectedToasts = [
      'Unknown User was invited to the meeting.',
      'Alice Nguyen was invited to the meeting',
      'Bob has been invited to this call.',
      'Alice joined the meeting',
      'Alice Nguyen has joined the meeting.',
      'Bob left the meeting',
      'Bob left this call.',
      'Carol wants to join this call',
      'Carol is asking to join the meeting.',
      'Dave is presenting',
      'Dave is presenting to everyone',
      "You're presenting to everyone",
      'You\u2019re presenting to everyone.',
      'You are presenting to everyone',
      'Dave started presenting',
      'Dave stopped presenting',
      'Eve raised their hand',
      'Recording started',
      'Captions have been turned on',
      'Your microphone is muted',
      'Người dùng không xác định được mời tham gia cuộc họp.',
      'Minh đã được mời tham gia cuộc họp',
      'Lan đã tham gia cuộc họp',
      'Lan đã tham gia cuộc gọi.',
      'Hùng đã rời khỏi cuộc họp',
      'Khách muốn tham gia cuộc gọi',
      'Khách đang yêu cầu tham gia cuộc họp',
      'Tuấn đang trình bày',
      'Bạn đang trình bày với mọi người',
      '10:30 AM · Unknown User was invited to the meeting.',
      'Meet - Unknown User was invited to the meeting.',
    ];

    vi.stubGlobal('window', { innerWidth: 1280, innerHeight: 800 });

    for (const toast of rejectedToasts) {
      expect(cleanExtractedRoomTitle('google_meet', toast), `cleanExtractedRoomTitle should reject: ${toast}`).toBeNull();
      vi.stubGlobal('document', {
        title: `Meet - ${toast}`,
        querySelectorAll: (sel: string) =>
          sel === '[data-meeting-title]'
            ? [{ textContent: toast, closest: () => null, getAttribute: () => null }]
            : [],
      });
      expect(scrapeLiveMeetingTitle('google_meet'), `scrapeLiveMeetingTitle should reject: ${toast}`).toBeNull();
    }

    // Legitimate meeting titles must continue to be accepted in both paths.
    const validTitles = [
      'BD Meeting',
      'Weekly Product Sync',
      'Client Presentation Q4',
      'Họp khách hàng tháng 12',
      'Trình bày giải pháp ERP',
      'Sprint Planning & Demo',
    ];
    for (const valid of validTitles) {
      expect(cleanExtractedRoomTitle('google_meet', valid)).toBe(valid);
      vi.stubGlobal('document', {
        title: `Meet - ${valid}`,
        querySelectorAll: () => [],
      });
      expect(scrapeLiveMeetingTitle('google_meet')).toBe(valid);
    }
  });

  it('excludes [role="status"] and [role="alert"] toast containers inside scrapeLiveMeetingTitle', () => {
    vi.stubGlobal('window', { innerWidth: 1280, innerHeight: 800 });

    const makeToastEl = (text: string, role: 'status' | 'alert') => ({
      tagName: 'DIV',
      textContent: text,
      children: [],
      getAttribute: () => null,
      matches: (sel: string) => sel.includes(`[role="${role}"]`),
      closest: (sel: string) => (sel.includes(`[role="${role}"]`) ? {} : null),
      getBoundingClientRect: () => ({ left: 24, top: 740, bottom: 780, width: 220, height: 40 }),
    });

    const realTitleEl = {
      tagName: 'SPAN',
      textContent: '14:05 · Weekly Architecture Review',
      children: [],
      getAttribute: () => null,
      matches: () => false,
      closest: () => null,
      getBoundingClientRect: () => ({ left: 24, top: 740, bottom: 780, width: 260, height: 40 }),
    };

    // Only status/alert toast elements present -> returns null instead of picking toast text.
    vi.stubGlobal('document', {
      title: 'Meet - abc-defg-hij',
      querySelectorAll: (sel: string) => {
        if (sel === 'span, div, p, button') {
          return [
            makeToastEl('14:05 · Live Status Banner', 'status'),
            makeToastEl('14:05 · Urgent Alert Toast', 'alert'),
          ];
        }
        return [];
      },
    });
    expect(scrapeLiveMeetingTitle('google_meet')).toBeNull();

    // When both status/alert toast and real bottom-bar title exist, skips status/alert and picks real title.
    vi.stubGlobal('document', {
      title: 'Meet - abc-defg-hij',
      querySelectorAll: (sel: string) => {
        if (sel === 'span, div, p, button') {
          return [
            makeToastEl('14:05 · Live Status Banner', 'status'),
            makeToastEl('14:05 · Urgent Alert Toast', 'alert'),
            realTitleEl,
          ];
        }
        return [];
      },
    });
    expect(scrapeLiveMeetingTitle('google_meet')).toBe('Weekly Architecture Review');
  });
});
