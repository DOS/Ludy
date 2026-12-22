// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for live meeting tab detection and bounded room-title scraping (#10718):
// Vietnamese NFD/NFC normalization, lone surrogates and combining-mark truncation, DOM noise and throwing-node isolation,
// Zoom non-call URL rejection, unread badge prefixes, Edge Add-ons restriction, and defensive API guards.
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanExtractedRoomTitle,
  detectActiveMeetingTab,
  diagnoseActiveTabCapture,
  extractLiveMeetingTitle,
  requiredHostOriginForDetected,
  scrapeLiveMeetingTitle,
  type DetectedMeeting,
  type LiveTitleExtractionApis,
  type MeetingPlatform,
} from '../src/meeting-detect.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface MockNode {
  nodeType?: number;
  tagName?: string;
  nodeName?: string;
  textContent?: string | null;
  childNodes?: MockNode[];
  matches?: (selector: string) => boolean;
}

interface MockElement {
  tagName?: string;
  textContent: string;
  children: MockElement[];
  childNodes?: MockNode[];
  nextElementSibling?: MockElement | null;
  attrs?: Record<string, string>;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => MockElement | null;
  matches?: (selector: string) => boolean;
  querySelector?: (selector: string) => MockElement | null;
  querySelectorAll?: (selector: string) => MockElement[];
  getBoundingClientRect?: () => { left: number; top: number; bottom: number; width: number; height: number };
}

const makeEl = (opts: Partial<MockElement> = {}): MockElement => ({
  tagName: opts.tagName ?? 'DIV',
  textContent: opts.textContent ?? '',
  children: opts.children ?? [],
  ...(opts.childNodes !== undefined ? { childNodes: opts.childNodes } : {}),
  ...(opts.nextElementSibling !== undefined ? { nextElementSibling: opts.nextElementSibling } : {}),
  ...(opts.attrs !== undefined ? { attrs: opts.attrs } : {}),
  getAttribute:
    opts.getAttribute ??
    ((name: string) => (opts.attrs && Object.hasOwn(opts.attrs, name) ? opts.attrs[name]! : null)),
  closest: opts.closest ?? (() => null),
  ...(opts.matches !== undefined ? { matches: opts.matches } : {}),
  querySelector: opts.querySelector ?? (() => null),
  querySelectorAll: opts.querySelectorAll ?? (() => []),
  getBoundingClientRect:
    opts.getBoundingClientRect ?? (() => ({ left: 24, top: 740, bottom: 780, width: 200, height: 40 })),
});

const runIsolatedScraper = (
  platform: MeetingPlatform,
  bySelector: Record<string, MockElement[]>,
  title = 'Meet - upq-uhaz-ibm',
  win: { innerWidth: number; innerHeight: number } = { innerWidth: 1280, innerHeight: 800 },
): string | null => {
  const serialized = scrapeLiveMeetingTitle.toString();
  const isolatedFn = runInNewContext(`(${serialized})`, {
    window: win,
    document: {
      title,
      querySelectorAll: (sel: string) => bySelector[sel] ?? [],
    },
  }) as (p: MeetingPlatform) => string | null;
  return isolatedFn(platform);
};

describe('scrapeLiveMeetingTitle vm.runInNewContext self-containment (#10718)', () => {
  it('references zero outer module symbols and executes cleanly in an isolated VM context', () => {
    const serialized = scrapeLiveMeetingTitle.toString();
    for (const outerSymbol of [
      'TITLE_MAX',
      'RAW_TEXT_MAX_LEN',
      'CONTROL_CHARS',
      'FORMAT_CHARS',
      'INVISIBLE_FILLER_CHARS',
      'UNSAFE_URL_CHARS',
      'LONE_SURROGATE_OR_OBJ_RE',
      'COMBINING_MARK_RE',
      'UNREAD_PREFIX_RE',
      'MEET_CODE_RE',
      'ZOOM_PATH_RE',
      'ZOOM_NUMERIC_RE',
      'TEAMS_PATH_RE',
      'TEAMS_HASH_RE',
      'TEAMS_MEET_RE',
      'CLOCK_ONLY_RE',
      'CLOCK_RANGE_RE',
      'CLOCK_SEP_RE',
      'GENERIC_MEET_TITLES',
      'GENERIC_ZOOM_TITLES',
      'GENERIC_TEAMS_TITLES',
      'RESTRICTED_SCHEMES',
      'isMeetingPlatform',
      'readStringProp',
      'readNumberProp',
      'parseSafeUrl',
      'detectActiveMeetingFromParsedUrl',
      'normalizeRoomText',
      'prevCodePointLen',
      'truncateRoomText',
      'MEETINGS_OPTIONAL_HOST_PERMISSIONS',
    ]) {
      expect(serialized).not.toContain(outerSymbol);
    }

    const nfdTitle = 'Họp kế hoạch quý 4'.normalize('NFD');
    expect(
      runIsolatedScraper('google_meet', {
        'span, div, p, button': [makeEl({ tagName: 'SPAN', textContent: `14:05 | ${nfdTitle}` })],
      }),
    ).toBe('Họp kế hoạch quý 4');

    expect(
      runIsolatedScraper('zoom', {}, '(5) Khởi chạy cuộc họp - Zoom'.normalize('NFD')),
    ).toBeNull();

    expect(
      runIsolatedScraper('teams', {}, '(3) Họp sản phẩm | Microsoft Teams'.normalize('NFD')),
    ).toBe('Họp sản phẩm');
  });
});

describe('Vietnamese NFD -> NFC normalization & parity (#10718)', () => {
  it('rejects NFD Vietnamese Meet lobby titles and returns NFC for valid Vietnamese titles', () => {
    const lobbyTitles = [
      'Bạn đã sẵn sàng tham gia chưa?',
      'Sẵn sàng tham gia?',
      'Đang tham gia...',
      'Đang chuẩn bị...',
      'Đang yêu cầu tham gia\u2026',
      'Bạn đã rời khỏi cuộc họp',
      'Cuộc họp tức thì',
      'Chi tiết cuộc họp',
      'Thông tin chi tiết về cuộc họp',
      'Mọi người',
      'Tin nhắn trong cuộc gọi',
      'Chưa có ai khác ở đây',
    ];

    for (const nfc of lobbyTitles) {
      const nfd = nfc.normalize('NFD');
      expect(cleanExtractedRoomTitle('google_meet', nfd)).toBeNull();
      expect(runIsolatedScraper('google_meet', {}, nfd)).toBeNull();
    }

    // Format chars inserted between base letters and combining marks still compose and reject generic titles.
    const disguisedNfd = 'Mọi người'.normalize('NFD').replace(/\u0323/, '\u200B\u0323');
    expect(cleanExtractedRoomTitle('google_meet', disguisedNfd)).toBeNull();
    expect(runIsolatedScraper('google_meet', {}, disguisedNfd)).toBeNull();

    const validNfc = 'Họp giao ban tuần Quý 4 - Đánh giá tiến độ';
    const validNfd = validNfc.normalize('NFD');
    expect(validNfd).not.toBe(validNfc);

    const cleaned = cleanExtractedRoomTitle('google_meet', `09:30 SA | ${validNfd}`);
    expect(cleaned).toBe(validNfc);
    expect(cleaned).toBe(cleaned!.normalize('NFC'));

    const scraped = runIsolatedScraper('google_meet', {
      '[data-meeting-title]': [makeEl({ attrs: { 'data-meeting-title': validNfd } })],
    });
    expect(scraped).toBe(validNfc);
    expect(scraped).toBe(scraped!.normalize('NFC'));
  });
});

describe('lone UTF-16 surrogates, U+FFFC, and combining-mark-safe truncation (#10718)', () => {
  it('strips lone surrogates and U+FFFC so lone-surrogate-only titles return null (never U+FFFD)', () => {
    const emptyInputs = [
      '\uD800',
      '\uDC00',
      '\uD800\uD801',
      '\uDC00\uD800',
      '\uFFFC',
      '  \uD800 \uFFFC \uDC00  ',
      '\uD83D\u200B\uDE80',
      '\uFFFCMeet',
      'abc-\uD800defg-hij',
      '\uFFFCZoom',
    ];

    for (const platform of ['google_meet', 'zoom', 'teams'] as const) {
      for (const raw of emptyInputs) {
        if (platform !== 'google_meet' && (raw === '\uFFFCMeet' || raw === 'abc-\uD800defg-hij')) continue;
        if (platform !== 'zoom' && raw === '\uFFFCZoom') continue;
        expect(cleanExtractedRoomTitle(platform, raw)).toBeNull();
        expect(runIsolatedScraper(platform, {}, raw)).toBeNull();
      }
    }

    // Valid surrogate pairs survive while adjacent lone surrogates and U+FFFC are stripped cleanly.
    const mixed = '\uD800\uD83D\uDE80\uDC00 Sprint \uFFFC Review';
    const expected = '\uD83D\uDE80 Sprint Review';
    expect(cleanExtractedRoomTitle('google_meet', mixed)).toBe(expected);
    expect(runIsolatedScraper('google_meet', {}, mixed)).toBe(expected);
    expect(expected.includes('\uFFFD')).toBe(false);
  });

  it('truncates at 200 UTF-16 units without splitting surrogate pairs or combining mark sequences', () => {
    // 1. Base char at index 199 + combining mark at index 200 -> drops incomplete base + mark.
    const splitMark = `${'B'.repeat(199)}x\u0301tail`;
    expect(cleanExtractedRoomTitle('google_meet', splitMark)).toBe('B'.repeat(199));
    expect(runIsolatedScraper('google_meet', {}, splitMark)).toBe('B'.repeat(199));

    // 2. Stacked combining marks straddling 200 (base at 198, marks at 199 and 200) -> drops full incomplete cluster.
    const stackedSplit = `${'B'.repeat(198)}x\u0323\u0301tail`;
    expect(cleanExtractedRoomTitle('zoom', stackedSplit)).toBe('B'.repeat(198));
    expect(runIsolatedScraper('zoom', {}, stackedSplit)).toBe('B'.repeat(198));

    // 3. Complete base + combining mark fitting inside 200 stays intact.
    const completeMark = `${'B'.repeat(198)}x\u0301tail`;
    expect(cleanExtractedRoomTitle('teams', completeMark)).toBe(`${'B'.repeat(198)}x\u0301`);
    expect(runIsolatedScraper('teams', {}, completeMark)).toBe(`${'B'.repeat(198)}x\u0301`);

    // 4. Vietnamese precomposed vowel with extra non-composable combining mark straddling 200 -> backs off cleanly.
    const vnStacked = `${'A'.repeat(199)}ệ\u0301tail`;
    expect(cleanExtractedRoomTitle('google_meet', vnStacked)).toBe('A'.repeat(199));
    expect(runIsolatedScraper('google_meet', {}, vnStacked)).toBe('A'.repeat(199));

    // 5. Surrogate pair base (198..199) + combining mark (200) -> backs off whole surrogate pair cleanly.
    const emojiPlusMark = `${'A'.repeat(198)}\uD83D\uDE80\u0301tail`;
    const emojiRes = cleanExtractedRoomTitle('google_meet', emojiPlusMark);
    expect(emojiRes).toBe('A'.repeat(198));
    expect(emojiRes!.isWellFormed()).toBe(true);
    expect(runIsolatedScraper('google_meet', {}, emojiPlusMark)).toBe('A'.repeat(198));

    // 6. Astral combining mark U+1D165 (\uD834\uDD65) straddling 199..200 -> backs off base 'x' cleanly.
    const astralMark = `${'A'.repeat(198)}x\uD834\uDD65tail`;
    const astralRes = cleanExtractedRoomTitle('google_meet', astralMark);
    expect(astralRes).toBe('A'.repeat(198));
    expect(astralRes!.isWellFormed()).toBe(true);
    expect(runIsolatedScraper('google_meet', {}, astralMark)).toBe('A'.repeat(198));

    // 7. All-combining-mark string beyond 200 -> backs off to empty -> returns null.
    const marksOnly = '\u0301'.repeat(210);
    expect(cleanExtractedRoomTitle('google_meet', marksOnly)).toBeNull();
    expect(runIsolatedScraper('google_meet', {}, marksOnly)).toBeNull();
  });
});

describe('DOM noise tag isolation and hostile/throwing DOM node guards (#10718)', () => {
  it('excludes script, style, noscript, template, svg, canvas, and iframe descendants in readSafeText', () => {
    const headingWithNoise = makeEl({
      tagName: 'H1',
      textContent: 'More options.css{}alert(1)NoJS<tpl>CanvasFrameQ4 Roadmap',
      childNodes: [
        { nodeType: 1, tagName: 'svg', childNodes: [{ nodeType: 1, tagName: 'title', childNodes: [{ nodeType: 3, textContent: 'More options' }] }] },
        { nodeType: 1, tagName: 'STYLE', childNodes: [{ nodeType: 3, textContent: '.hdr { color: red; }' }] },
        { nodeType: 1, tagName: 'SCRIPT', childNodes: [{ nodeType: 3, textContent: 'window.__secret = 1;' }] },
        { nodeType: 1, tagName: 'NOSCRIPT', childNodes: [{ nodeType: 3, textContent: 'Enable JS' }] },
        { nodeType: 1, tagName: 'TEMPLATE', childNodes: [{ nodeType: 3, textContent: 'Hidden template' }] },
        { nodeType: 1, tagName: 'CANVAS', childNodes: [{ nodeType: 3, textContent: 'Canvas fallback' }] },
        { nodeType: 1, tagName: 'IFRAME', childNodes: [{ nodeType: 3, textContent: 'Iframe fallback' }] },
        { nodeType: 1, tagName: 'SPAN', childNodes: [{ nodeType: 3, textContent: 'Q4 Roadmap' }] },
      ],
    });

    expect(
      runIsolatedScraper('google_meet', {
        'h1, h2, [role="heading"]': [headingWithNoise],
      }),
    ).toBe('Q4 Roadmap');

    // Also verifies NOISE_ANCESTOR includes svg/style/script/noscript/template/canvas/iframe via closest() and querySelector().
    const seenClosestSelectors: string[] = [];
    const seenQuerySelectors: string[] = [];
    const svgOnlyHeading = makeEl({
      tagName: 'H1',
      textContent: 'More options',
      closest: (selector: string) => {
        seenClosestSelectors.push(selector);
        return selector.includes('svg') ? makeEl({ tagName: 'SVG' }) : null;
      },
    });
    const styleDescendantFallback = makeEl({
      tagName: 'H1',
      textContent: '.x{display:block}',
      querySelector: (selector: string) => {
        seenQuerySelectors.push(selector);
        return selector.includes('style') ? makeEl({ tagName: 'STYLE' }) : null;
      },
    });
    const cleanHeading = makeEl({ tagName: 'H1', textContent: 'Design Review' });

    expect(
      runIsolatedScraper('google_meet', {
        'h1, h2, [role="heading"]': [svgOnlyHeading, styleDescendantFallback, cleanHeading],
      }),
    ).toBe('Design Review');

    const noiseSelector = seenClosestSelectors.find((s) => s.includes('[role="log"]')) ?? '';
    for (const tag of ['script', 'style', 'noscript', 'template', 'svg', 'canvas', 'iframe']) {
      expect(noiseSelector).toContain(tag);
    }
    expect(seenQuerySelectors.some((s) => s.includes('style') && s.includes('svg'))).toBe(true);
  });

  it('survives throwing closest, matches, getBoundingClientRect, getAttribute, and non-finite rect geometry', () => {
    const throwingClosest = makeEl({
      tagName: 'H1',
      textContent: 'Should Skip Closest',
      closest: () => {
        throw new Error('detached node closest error');
      },
    });
    const throwingMatches = makeEl({
      tagName: 'H1',
      textContent: 'Should Skip Matches',
      childNodes: [
        {
          nodeType: 1,
          tagName: 'SPAN',
          matches: () => {
            throw new Error('hostile matches error');
          },
          childNodes: [{ nodeType: 3, textContent: 'Broken Child' }],
        },
        { nodeType: 3, textContent: '' },
      ],
    });
    const throwingRect = makeEl({
      tagName: 'SPAN',
      textContent: '10:00 AM | Bad Rect Call',
      getBoundingClientRect: () => {
        throw new Error('layout detached');
      },
    });
    const nanRect = makeEl({
      tagName: 'SPAN',
      textContent: '10:00 AM | NaN Rect Call',
      getBoundingClientRect: () => ({
        left: 10,
        top: Number.NaN,
        bottom: 40,
        width: 100,
        height: 20,
      }),
    });
    const throwingAttr = makeEl({
      tagName: 'DIV',
      getAttribute: () => {
        throw new Error('hostile getAttribute');
      },
    });
    const validHeading = makeEl({
      tagName: 'H1',
      textContent: 'Resilient Sync',
      getBoundingClientRect: () => ({ left: 24, top: 20, bottom: 60, width: 240, height: 40 }),
    });

    expect(
      runIsolatedScraper('google_meet', {
        '[data-meeting-title]': [throwingAttr],
        'span, div, p, button': [throwingRect, nanRect],
        'h1, h2, [role="heading"]': [throwingClosest, throwingMatches, validHeading],
      }),
    ).toBe('Resilient Sync');
  });
});

describe('Zoom non-call URL rejection (#10718)', () => {
  it('rejects bare /wc/join, /wc/leave, /wc/start, and /wc/settings while keeping active call paths', () => {
    for (const nonCall of [
      'https://app.zoom.us/wc/join',
      'https://app.zoom.us/wc/join/',
      'https://app.zoom.us/wc/JOIN',
      'https://app.zoom.us/wc/leave',
      'https://app.zoom.us/wc/leave/',
      'https://app.zoom.us/wc/start',
      'https://app.zoom.us/wc/start/',
      'https://app.zoom.us/wc/settings',
      'https://app.zoom.us/wc/settings/',
      'https://us02web.zoom.us/wc/join?from=pwa',
    ]) {
      expect(detectActiveMeetingTab({ url: nonCall })).toBeNull();
      expect(diagnoseActiveTabCapture({ url: nonCall })).toBe('capturable');
    }

    expect(detectActiveMeetingTab({ url: 'https://app.zoom.us/wc/join/1234567890' })).toEqual({
      platform: 'zoom',
      roomCode: '1234567890',
      url: 'https://app.zoom.us/wc/join/1234567890',
    });
    expect(diagnoseActiveTabCapture({ url: 'https://app.zoom.us/wc/join/1234567890' })).toBe('meeting');

    expect(detectActiveMeetingTab({ url: 'https://app.zoom.us/wc/join/team-room' })).toEqual({
      platform: 'zoom',
      roomCode: null,
      url: 'https://app.zoom.us/wc/join/team-room',
    });
    expect(detectActiveMeetingTab({ url: 'https://us02web.zoom.us/wc/81234567890/join' })).toEqual({
      platform: 'zoom',
      roomCode: '81234567890',
      url: 'https://us02web.zoom.us/wc/81234567890/join',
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
  });
});

describe('unread badge prefix stripping and Vietnamese Zoom/Teams generic labels (#10718)', () => {
  it('strips leading (N) and (99+) prefixes before platform, generic, and room-code checks', () => {
    const rejected: Array<[MeetingPlatform, string]> = [
      ['teams', '(3) Chat | Microsoft Teams'],
      ['teams', '(99+) Chat | Alice | Microsoft Teams'],
      ['teams', '(4) Trò chuyện | Minh | Microsoft Teams'],
      ['teams', '(2) Lịch | Tháng 12 | Microsoft Teams'],
      ['teams', '(1) Microsoft Teams'],
      ['google_meet', '(2) Meet - abc-defg-hij'],
      ['google_meet', '(99+) Meet - upq-uhaz-ibm'],
      ['google_meet', '(3) Google Meet'],
      ['google_meet', '(1) Ready to join?'],
      ['zoom', '(5) Zoom Workplace'],
      ['zoom', '(12) Tham gia cuộc họp - Zoom'],
    ];

    for (const [platform, raw] of rejected) {
      expect(cleanExtractedRoomTitle(platform, raw)).toBeNull();
      expect(runIsolatedScraper(platform, {}, raw)).toBeNull();
    }

    const accepted: Array<[MeetingPlatform, string, string]> = [
      ['google_meet', '(3) Sprint Planning - Google Meet', 'Sprint Planning'],
      ['google_meet', '(2) 7:59 PM | BD Meeting', 'BD Meeting'],
      ['zoom', '(99+) Board Sync - Zoom Workplace', 'Board Sync'],
      ['teams', '(1) Họp kế hoạch Q4 | Microsoft Teams', 'Họp kế hoạch Q4'],
      ['teams', '(12) Meet | Q4 Sync | Microsoft Teams', 'Q4 Sync'],
      ['google_meet', '(Q4) Product Sync - Google Meet', '(Q4) Product Sync'],
    ];

    for (const [platform, raw, expected] of accepted) {
      expect(cleanExtractedRoomTitle(platform, raw)).toBe(expected);
      expect(runIsolatedScraper(platform, {}, raw)).toBe(expected);
    }
  });

  it('rejects Vietnamese Zoom and Teams generic UI labels without blocking real Vietnamese meeting titles', () => {
    for (const label of [
      'Tham gia cuộc họp',
      'Khởi chạy cuộc họp',
      'Người tham gia',
      'Trò chuyện',
      'Cuộc trò chuyện trong cuộc họp',
    ]) {
      expect(cleanExtractedRoomTitle('zoom', label)).toBeNull();
      expect(cleanExtractedRoomTitle('zoom', label.normalize('NFD'))).toBeNull();
      expect(runIsolatedScraper('zoom', {}, label)).toBeNull();
    }

    for (const label of [
      'Tham gia cuộc họp',
      'Người tham gia',
      'Trò chuyện',
      'Lịch',
      'Hoạt động',
      'Tệp',
      'Cuộc trò chuyện trong cuộc họp',
      'Trò chuyện | Alice | Microsoft Teams',
      'Lịch | Tuần 48 | Microsoft Teams',
      'Hoạt động | Thông báo | Microsoft Teams',
      'Tệp | Dự án | Microsoft Teams',
    ]) {
      expect(cleanExtractedRoomTitle('teams', label)).toBeNull();
      expect(cleanExtractedRoomTitle('teams', label.normalize('NFD'))).toBeNull();
      expect(runIsolatedScraper('teams', {}, label)).toBeNull();
    }

    // Real Vietnamese meeting titles that happen to start with generic words remain accepted.
    expect(cleanExtractedRoomTitle('teams', 'Trò chuyện với khách hàng | Microsoft Teams')).toBe('Trò chuyện với khách hàng');
    expect(cleanExtractedRoomTitle('teams', 'Lịch họp tuần Q4 | Microsoft Teams')).toBe('Lịch họp tuần Q4');
    expect(cleanExtractedRoomTitle('zoom', 'Hoạt động bán hàng tháng 12 - Zoom')).toBe('Hoạt động bán hàng tháng 12');
  });
});

describe('Edge Add-ons restriction and defensive extractLiveMeetingTitle API guards (#10718)', () => {
  it('marks microsoftedge.microsoft.com/addons as restricted while keeping non-addons paths capturable', () => {
    for (const restricted of [
      'https://microsoftedge.microsoft.com/addons',
      'https://microsoftedge.microsoft.com/addons/',
      'https://microsoftedge.microsoft.com/addons/detail/ludy/abcdef',
      'https://MICROSOFTEDGE.MICROSOFT.COM/Addons/Microsoft-Edge-Extensions-Home',
    ]) {
      expect(diagnoseActiveTabCapture({ url: restricted })).toBe('restricted');
    }

    expect(diagnoseActiveTabCapture({ url: 'https://microsoftedge.microsoft.com/' })).toBe('capturable');
    expect(diagnoseActiveTabCapture({ url: 'https://microsoftedge.microsoft.com/features' })).toBe('capturable');
    expect(diagnoseActiveTabCapture({ url: 'https://microsoftedge.microsoft.com/addons-blog' })).toBe('capturable');
  });

  it('guards null, undefined, malformed, or throwing apis without throwing', async () => {
    const tab = { id: 7, url: 'https://meet.google.com/upq-uhaz-ibm' };

    expect(await extractLiveMeetingTitle(tab, null)).toBeNull();
    expect(await extractLiveMeetingTitle(tab, undefined)).toBeNull();
    expect(await extractLiveMeetingTitle(tab, {} as unknown as LiveTitleExtractionApis)).toBeNull();
    expect(
      await extractLiveMeetingTitle(tab, {
        permissions: null as unknown as LiveTitleExtractionApis['permissions'],
        scripting: { executeScript: async () => [{ result: 'Should Not Run' }] },
      }),
    ).toBeNull();

    const throwingScriptingApis = {
      permissions: { contains: async () => true },
      get scripting() {
        throw new Error('scripting getter blocked');
      },
    } as unknown as LiveTitleExtractionApis;
    expect(await extractLiveMeetingTitle(tab, throwingScriptingApis)).toBeNull();

    const throwingPermissionsApis = {
      get permissions() {
        throw new Error('permissions getter blocked');
      },
      scripting: { executeScript: async () => [{ result: 'Should Not Run' }] },
    } as unknown as LiveTitleExtractionApis;
    expect(await extractLiveMeetingTitle(tab, throwingPermissionsApis)).toBeNull();
  });

  it('requires strict boolean true from permissions.contains before calling executeScript', async () => {
    const tab = { id: 9, url: 'https://meet.google.com/upq-uhaz-ibm' };

    for (const truthyNonBool of ['true', 'yes', 1, {}, []]) {
      let executed = false;
      const result = await extractLiveMeetingTitle(tab, {
        permissions: {
          contains: async () => truthyNonBool as unknown as boolean,
        },
        scripting: {
          executeScript: async () => {
            executed = true;
            return [{ result: 'Should Not Run' }];
          },
        },
      });
      expect(result).toBeNull();
      expect(executed).toBe(false);
    }

    // Also preserves receiver binding on permissions.contains and scripting.executeScript.
    const boundPermissions = {
      granted: true,
      async contains() {
        return this.granted;
      },
    };
    const boundScripting = {
      title: 'BD Meeting',
      async executeScript() {
        return [{ result: this.title }];
      },
    };
    expect(
      await extractLiveMeetingTitle(tab, {
        permissions: boundPermissions,
        scripting: boundScripting,
      }),
    ).toBe('BD Meeting');
  });
});

describe('getter guards on tab, detected, and executeScript payloads (#11412)', () => {
  it('fails closed without throwing on nullish, primitive, and throwing-getter tab/detected inputs', async () => {
    for (const nonObj of [null, undefined, 42, 'https://meet.google.com/upq-uhaz-ibm', true]) {
      expect(diagnoseActiveTabCapture(nonObj as unknown as { url?: string })).toBe('unknown');
      expect(detectActiveMeetingTab(nonObj as unknown as { url?: string })).toBeNull();
      expect(requiredHostOriginForDetected(nonObj as unknown as DetectedMeeting)).toBeNull();
      expect(
        await extractLiveMeetingTitle(nonObj as unknown as { id?: number; url?: string }, {
          permissions: { contains: async () => true },
          scripting: { executeScript: async () => [{ result: 'Should Not Run' }] },
        }),
      ).toBeNull();
    }

    const throwingUrlTab = {
      id: 7,
      get url(): string {
        throw new Error('hostile tab.url getter');
      },
    };
    expect(diagnoseActiveTabCapture(throwingUrlTab)).toBe('unknown');
    expect(detectActiveMeetingTab(throwingUrlTab)).toBeNull();

    let calledPerms = false;
    let calledScript = false;
    const apis: LiveTitleExtractionApis = {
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
    };
    expect(await extractLiveMeetingTitle(throwingUrlTab, apis)).toBeNull();

    const throwingIdTab = {
      url: 'https://meet.google.com/upq-uhaz-ibm',
      get id(): number {
        throw new Error('hostile tab.id getter');
      },
    };
    expect(await extractLiveMeetingTitle(throwingIdTab, apis)).toBeNull();
    expect(calledPerms).toBe(false);
    expect(calledScript).toBe(false);

    // Non-meeting tab short-circuits before touching tab.id.
    let idReadOnNonMeeting = false;
    const nonMeetingTab = {
      url: 'https://example.com/docs',
      get id(): number {
        idReadOnNonMeeting = true;
        return 7;
      },
    };
    expect(await extractLiveMeetingTitle(nonMeetingTab, apis)).toBeNull();
    expect(idReadOnNonMeeting).toBe(false);

    // Stateful tab.url getter is read only once in diagnoseActiveTabCapture.
    let urlReads = 0;
    const singleReadTab = {
      get url(): string {
        urlReads += 1;
        if (urlReads > 1) throw new Error('second read not allowed');
        return 'https://meet.google.com/upq-uhaz-ibm';
      },
    };
    expect(diagnoseActiveTabCapture(singleReadTab)).toBe('meeting');
    expect(urlReads).toBe(1);

    const throwingDetectedUrl = {
      platform: 'google_meet',
      roomCode: 'upq-uhaz-ibm',
      get url(): string {
        throw new Error('hostile detected.url getter');
      },
    } as unknown as DetectedMeeting;
    expect(requiredHostOriginForDetected(throwingDetectedUrl)).toBeNull();

    const throwingDetectedPlatform = {
      url: 'https://meet.google.com/upq-uhaz-ibm',
      roomCode: 'upq-uhaz-ibm',
      get platform(): MeetingPlatform {
        throw new Error('hostile detected.platform getter');
      },
    } as unknown as DetectedMeeting;
    expect(requiredHostOriginForDetected(throwingDetectedPlatform)).toBeNull();
  });

  it('guards malformed and throwing-getter executeScript result payloads without throwing', async () => {
    const tab = { id: 11, url: 'https://meet.google.com/upq-uhaz-ibm' };

    const throwingResultEntry = {
      get result(): unknown {
        throw new Error('hostile result getter');
      },
    };
    const throwingIndexArray: Array<{ result?: unknown }> = [];
    Object.defineProperty(throwingIndexArray, 0, {
      enumerable: true,
      get() {
        throw new Error('hostile results[0] getter');
      },
    });
    throwingIndexArray.length = 1;

    for (const payload of [
      [null],
      [undefined],
      ['raw-string'],
      [123],
      [throwingResultEntry],
      throwingIndexArray,
    ]) {
      expect(
        await extractLiveMeetingTitle(tab, {
          permissions: { contains: async () => true },
          scripting: {
            executeScript: async () => payload as unknown as Array<{ result?: unknown }>,
          },
        }),
      ).toBeNull();
    }
  });
});

describe('URL control-character, format-char, and invisible-filler rejection (#11412)', () => {
  it('rejects raw C0/C1 controls, \\p{Cf}, and invisible fillers before new URL(...) in all URL entrypoints', async () => {
    const smuggledUrls = [
      'https://meet.goo\tgle.com/upq-uhaz-ibm',
      'https://meet.google.com/upq-\nuhaz-ibm',
      'https://meet.google.com/upq-\ruhaz-ibm',
      '\thttps://meet.google.com/upq-uhaz-ibm',
      'https://meet.google.com/upq-uhaz-ibm\n',
      '\u0000https://meet.google.com/upq-uhaz-ibm',
      'https://meet.google.com/upq-uhaz-ibm\u007F',
      'https://meet.google.com/upq-uhaz-ibm\u0085',
      'https://meet.google.com/\u200Bupq-uhaz-ibm',
      '\uFEFFhttps://meet.google.com/upq-uhaz-ibm',
      'https://meet.google.com/\u202Eupq-uhaz-ibm',
      'https://meet.google.com/upq-uhaz-ibm\u034F',
      'https://meet.google.com/upq-uhaz-ibm\u115F',
      'https://meet.google.com/upq-uhaz-ibm\u1160',
      'https://meet.google.com/upq-uhaz-ibm\u2800',
      'https://meet.google.com/upq-uhaz-ibm\u3164',
      'https://meet.google.com/upq-uhaz-ibm\uFFA0',
      'chrome\t://extensions',
      'chrome://extensions\r\n',
    ];

    for (const badUrl of smuggledUrls) {
      expect(diagnoseActiveTabCapture({ url: badUrl })).toBe('unknown');
      expect(detectActiveMeetingTab({ url: badUrl })).toBeNull();
      expect(requiredHostOriginForDetected({ platform: 'google_meet', roomCode: 'upq-uhaz-ibm', url: badUrl })).toBeNull();

      let calledPerms = false;
      expect(
        await extractLiveMeetingTitle(
          { id: 5, url: badUrl },
          {
            permissions: {
              contains: async () => {
                calledPerms = true;
                return true;
              },
            },
            scripting: { executeScript: async () => [{ result: 'Should Not Run' }] },
          },
        ),
      ).toBeNull();
      expect(calledPerms).toBe(false);
    }
  });
});

describe('Unicode invisible fillers stripping and parity (#11412)', () => {
  it('rejects filler-only ghost titles and disguised room codes/generic labels in both cleaner and isolated scraper', () => {
    const fillerOnly = [
      '\u034F',
      '\u115F',
      '\u1160',
      '\u2800',
      '\u3164',
      '\uFFA0',
      ' \u3164 \u2800 \u034F \u200B ',
      '\u3164\u3164\u3164',
      '\u2800\u2800',
      '7:59 PM | \u3164\u2800\u034F',
    ];
    for (const platform of ['google_meet', 'zoom', 'teams'] as const) {
      for (const raw of fillerOnly) {
        expect(cleanExtractedRoomTitle(platform, raw)).toBeNull();
        expect(runIsolatedScraper(platform, {}, raw)).toBeNull();
      }
    }

    const disguisedMeet = [
      'abc-\u034Fdefg-hij',
      'upq-\u3164uhaz-\u2800ibm',
      'Meet\u034F - upq-\u034Fuhaz-ibm',
      'Google\u034F Meet',
      'Ready\u034F to join?',
      'Mọi người'.normalize('NFD').replace(/\u0323/, '\u034F\u0323'),
    ];
    for (const raw of disguisedMeet) {
      expect(cleanExtractedRoomTitle('google_meet', raw)).toBeNull();
      expect(runIsolatedScraper('google_meet', {}, raw)).toBeNull();
    }

    expect(cleanExtractedRoomTitle('zoom', 'Zoom\u034F Workplace')).toBeNull();
    expect(runIsolatedScraper('zoom', {}, 'Zoom\u034F Workplace')).toBeNull();
    expect(cleanExtractedRoomTitle('teams', 'Chat\u034F | Alice | Microsoft Teams')).toBeNull();
    expect(runIsolatedScraper('teams', {}, 'Chat\u034F | Alice | Microsoft Teams')).toBeNull();

    // Valid titles strip invisible fillers cleanly and preserve 200 UTF-16 unit truncation parity.
    const mixedTitle = `Họp \u3164kế \u034Fhoạch \u2800Q4`;
    expect(cleanExtractedRoomTitle('google_meet', mixedTitle)).toBe('Họp kế hoạch Q4');
    expect(runIsolatedScraper('google_meet', {}, mixedTitle)).toBe('Họp kế hoạch Q4');

    const fillerBeforeSplitEmoji = `\u034F\u3164${'B'.repeat(199)}\uD83D\uDE80tail`;
    expect(cleanExtractedRoomTitle('google_meet', fillerBeforeSplitEmoji)).toBe('B'.repeat(199));
    expect(runIsolatedScraper('google_meet', {}, fillerBeforeSplitEmoji)).toBe('B'.repeat(199));
  });
});

describe('bounded raw text scans for multi-megabyte inputs and DOM nodes (#11412)', () => {
  it('bounds multi-megabyte titles and DOM text nodes before regex/NFC while preserving valid <= 200-unit titles', () => {
    const twoMbTitle = 'A'.repeat(2_000_000);
    expect(cleanExtractedRoomTitle('google_meet', twoMbTitle)).toBe('A'.repeat(200));
    expect(runIsolatedScraper('google_meet', {}, twoMbTitle)).toBe('A'.repeat(200));

    const validWithTwoMbWhitespace = `Họp giao ban quý 4${' '.repeat(2_000_000)}`;
    expect(cleanExtractedRoomTitle('google_meet', validWithTwoMbWhitespace)).toBe('Họp giao ban quý 4');
    expect(runIsolatedScraper('google_meet', {}, validWithTwoMbWhitespace)).toBe('Họp giao ban quý 4');

    // Multi-megabyte childNodes text accumulation in readSafeText is bounded and preserves valid prefix.
    const multiMbHeading = makeEl({
      tagName: 'H1',
      textContent: 'ignored-when-childNodes-present',
      childNodes: [
        { nodeType: 3, textContent: 'Q4 Product Review' },
        { nodeType: 3, textContent: ' '.repeat(2_000_000) },
        { nodeType: 3, textContent: 'Should Not Append' },
      ],
    });
    expect(
      runIsolatedScraper('google_meet', {
        'h1, h2, [role="heading"]': [multiMbHeading],
      }),
    ).toBe('Q4 Product Review');

    // Multi-megabyte fallback textContent (no childNodes) is bounded cleanly and preserves 200-unit truncation.
    const fallbackTwoMbHeading = makeEl({
      tagName: 'H1',
      textContent: `${'C'.repeat(199)}\uD83D\uDE80${'x'.repeat(2_000_000)}`,
    });
    const scrapedFallback = runIsolatedScraper('zoom', {
      '[data-testid="meeting-topic"], .meeting-topic, #meeting-topic, [class*="meeting-info"] h1, [class*="meeting-info"] h2, h1, h2, [role="heading"]': [
        fallbackTwoMbHeading,
      ],
    });
    expect(scrapedFallback).toBe('C'.repeat(199));
    expect(scrapedFallback!.isWellFormed()).toBe(true);

    // Huge filler-only payload fails closed cleanly without hanging.
    const twoMbFillers = '\u3164'.repeat(2_000_000);
    expect(cleanExtractedRoomTitle('teams', twoMbFillers)).toBeNull();
    expect(runIsolatedScraper('teams', {}, twoMbFillers)).toBeNull();
  });
});

describe('unknown runtime platform fail-closed and hostile DOM safety (#11412)', () => {
  it('returns null for unknown runtime platform values instead of falling through to Teams', () => {
    for (const badPlatform of ['slack', 'webex', '', '__proto__', null, undefined, 123]) {
      expect(cleanExtractedRoomTitle(badPlatform as unknown as MeetingPlatform, 'Q4 Sync | Microsoft Teams')).toBeNull();
      expect(runIsolatedScraper(badPlatform as unknown as MeetingPlatform, {}, 'Q4 Sync | Microsoft Teams')).toBeNull();
      expect(
        requiredHostOriginForDetected({
          platform: badPlatform as unknown as MeetingPlatform,
          roomCode: null,
          url: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_1/0',
        }),
      ).toBeNull();
    }
  });

  it('survives throwing document.querySelectorAll, throwing document.title, and missing document in isolated VM', () => {
    const serialized = scrapeLiveMeetingTitle.toString();

    // 1. Both document.querySelectorAll and document.title throw -> returns null without throwing.
    const hostileBothDoc = {
      get title(): string {
        throw new Error('hostile document.title getter');
      },
      querySelectorAll(): never {
        throw new Error('hostile document.querySelectorAll');
      },
    };
    for (const platform of ['google_meet', 'zoom', 'teams'] as const) {
      const fn = runInNewContext(`(${serialized})`, {
        window: { innerWidth: 1280, innerHeight: 800 },
        document: hostileBothDoc,
      }) as (p: MeetingPlatform) => string | null;
      expect(fn(platform)).toBeNull();
    }

    // 2. document.querySelectorAll throws, document.title is valid -> falls back cleanly to document.title.
    const qsaThrowsDoc = {
      title: 'Sprint Review - Google Meet',
      querySelectorAll(): never {
        throw new Error('querySelectorAll blocked');
      },
    };
    const fnQsaThrows = runInNewContext(`(${serialized})`, {
      window: { innerWidth: 1280, innerHeight: 800 },
      document: qsaThrowsDoc,
    }) as (p: MeetingPlatform) => string | null;
    expect(fnQsaThrows('google_meet')).toBe('Sprint Review');

    // 3. document.querySelectorAll returns null or hostile ArrayLike with throwing element getter; document.title throws.
    const hostileList = {
      length: 2,
      get 0(): MockElement {
        throw new Error('hostile list[0]');
      },
      1: makeEl({ tagName: 'H1', textContent: 'Recovered Heading' }),
    };
    const fnHostileList = runInNewContext(`(${serialized})`, {
      window: { innerWidth: 1280, innerHeight: 800 },
      document: {
        get title(): string {
          throw new Error('hostile title');
        },
        querySelectorAll: (sel: string) => (sel === 'h1, h2, [role="heading"]' ? hostileList : null),
      },
    }) as (p: MeetingPlatform) => string | null;
    expect(fnHostileList('google_meet')).toBe('Recovered Heading');

    // 4. Missing document global -> returns null cleanly without throwing.
    const fnNoDoc = runInNewContext(`(${serialized})`, {}) as (p: MeetingPlatform) => string | null;
    expect(fnNoDoc('google_meet')).toBeNull();

    // 5. Hostile ArrayLike with unsafe length (>= 2**54) and sparse/throwing childNodes stay strictly bounded.
    const hugeLengthList = { length: 1e20 };
    const sparseChildNodes = { length: 1_000_000_000 };
    const throwingChildNodes = new Proxy({ length: 1_000_000 }, {
      get(target, prop) {
        if (prop === 'length') return target.length;
        throw new Error('hostile childNodes[i]');
      },
    });
    const hostileFooter = makeEl({
      tagName: 'FOOTER',
      querySelectorAll: () => hugeLengthList as unknown as MockElement[],
    });
    const sparseHeading = makeEl({
      tagName: 'H1',
      textContent: 'Should Stay Bounded',
      childNodes: sparseChildNodes as unknown as MockNode[],
    });
    const throwingHeading = makeEl({
      tagName: 'H1',
      textContent: 'Should Stay Bounded 2',
      childNodes: throwingChildNodes as unknown as MockNode[],
    });
    const fnHugeLength = runInNewContext(`(${serialized})`, {
      window: { innerWidth: 1280, innerHeight: 800 },
      document: {
        title: 'Meet - upq-uhaz-ibm',
        querySelectorAll: (sel: string) => {
          if (sel.includes('footer')) return [hostileFooter];
          if (sel === 'span, div, p, button') return hugeLengthList;
          if (sel === 'h1, h2, [role="heading"]') return [sparseHeading, throwingHeading];
          return [];
        },
      },
    }) as (p: MeetingPlatform) => string | null;
    expect(fnHugeLength('google_meet')).toBeNull();
  });
});
