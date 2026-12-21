// SPDX-License-Identifier: AGPL-3.0-only
// Final Hermes regex sweep static and behavioral regression suite across hermes-unicode.ts
// and all 8 remaining mobile Meetings UI files (issue #11211).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  hasLoneSurrogate,
  hasStrippedDisplayChar,
  hasVisibleHermesText,
  isCombiningMarkCodePoint,
  isUnicodeControlOrFormat,
  sanitizeHermesDisplayLine,
} from '../src/screens/meetings/hermes-unicode.ts';

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Alert: { alert: vi.fn() },
  Clipboard: { setString: vi.fn() },
  FlatList: 'FlatList',
  Modal: 'Modal',
  Pressable: 'Pressable',
  RefreshControl: 'RefreshControl',
  ScrollView: 'ScrollView',
  Share: {
    share: vi.fn(async () => ({ action: 'sharedAction' })),
    sharedAction: 'sharedAction',
    dismissedAction: 'dismissedAction',
  },
  StyleSheet: { create: <T,>(styles: T): T => styles },
  Text: 'Text',
  TextInput: 'TextInput',
  View: 'View',
  useColorScheme: () => 'light',
}));

vi.mock('../src/platform/browser.ts', () => ({
  externalBrowser: {
    openWeb: vi.fn(async () => true),
  },
}));

vi.mock('../src/platform/crypto.ts', () => ({
  deviceCrypto: {
    randomUuid: () => '00000000-0000-4000-8000-000000000001',
  },
}));

vi.mock('../src/platform/share.ts', () => ({
  createSharePort: () => ({
    shareText: vi.fn(async () => 'shared' as const),
    copyText: vi.fn(async () => true),
  }),
}));

vi.mock('../src/runtime.ts', async () => {
  const { createTranslator } = await import('../src/i18n.ts');
  return {
    SERVER_POLICY: { kind: 'custom' as const },
    clientFor: () => ({}),
    deviceAudioPlayer: {
      snapshot: () => ({
        status: 'idle' as const,
        meetingId: null,
        currentSeconds: 0,
        durationSeconds: 0,
        rate: 1 as const,
        isBuffering: false,
        didJustFinish: false,
        errorReason: null,
        retryAfterSeconds: null,
      }),
      subscribe: () => () => undefined,
      load: async () => ({ ok: true as const }),
      play: async () => ({ ok: true as const }),
      pause: () => undefined,
      togglePlayPause: async () => ({ ok: true as const }),
      seekTo: async () => ({ ok: true as const }),
      seekAndPlay: async () => ({ ok: true as const }),
      skipBy: async () => ({ ok: true as const }),
      setRate: () => undefined,
      cycleRate: () => 1 as const,
      dispose: async () => undefined,
    },
    meetingsCache: {
      epoch: () => 1,
      load: async () => ({ details: {} }),
      upsertDetail: async () => undefined,
      markActionItemAccepted: async () => undefined,
      clearScope: async () => undefined,
      evictMeeting: async () => undefined,
      renameMeeting: async () => undefined,
    },
    session: {
      state: () => ({
        status: 'active' as const,
        serverUrl: 'https://api.example.test',
        orgSlug: 'org-alpha',
      }),
      boundUserId: () => '00000000-0000-4000-8000-000000000101',
      subscribe: () => () => undefined,
      reportKernelError: vi.fn(),
    },
    t: createTranslator('vi'),
  };
});

vi.mock('../src/ui/parts.tsx', () => {
  const stub = () => null;
  return {
    Badge: stub,
    Banner: stub,
    Body: stub,
    CheckboxRow: stub,
    ChoiceChip: stub,
    DangerButton: stub,
    LinkButton: stub,
    PrimaryButton: stub,
    Screen: stub,
    SecondaryButton: stub,
    SectionHeading: stub,
    Title: stub,
  };
});

vi.mock('../src/ui/theme.ts', () => ({
  styles: new Proxy<Record<string, Record<string, unknown>>>({}, { get: () => ({}) }),
  usePalette: () => ({
    background: '#ffffff',
    surface: '#f8f9fa',
    border: '#d0d7de',
    text: '#111827',
    muted: '#6b7280',
    primary: '#2563eb',
    primaryText: '#ffffff',
    danger: '#dc2626',
    dangerText: '#ffffff',
    warning: '#d97706',
    warningBg: '#fef3c7',
    success: '#16a34a',
    badgeBg: '#e5e7eb',
    badgeText: '#111827',
  }),
}));

const { sanitizeMeetingShareTitle } = await import(
  '../src/screens/meetings/MeetingDetailScreen.tsx'
);
const { sanitizeHighlightDisplayText } = await import(
  '../src/screens/meetings/MeetingHighlightsCard.tsx'
);
const { normalizeTrackerInput } = await import('../src/screens/meetings/MeetingInsightsView.tsx');
const { formatAdminDateTime, sanitizeAdminDisplayText } = await import(
  '../src/screens/meetings/MeetingsOrgAdminModal.tsx'
);
const {
  MAX_CALENDAR_DISPLAY_NAME_LENGTH,
  sanitizeCalendarDisplayName,
  sanitizeNoticeTimeZone,
} = await import('../src/screens/meetings/MeetingsPersonalSettingsModal.tsx');
const { cleanMinutesShareTitle, MINUTES_SHARE_TITLE_MAX } = await import(
  '../src/screens/meetings/MinutesLinkCard.tsx'
);
const { sanitizeSpeakingDisplayText } = await import(
  '../src/screens/meetings/SpeakingStyleCard.tsx'
);

const MOBILE_ROOT = join(import.meta.dirname, '..');

describe('Mobile Meetings UI final Hermes regex static guard (#11211)', () => {
  const targets = [
    'src/screens/meetings/hermes-unicode.ts',
    'src/screens/meetings/MeetingDetailScreen.tsx',
    'src/screens/meetings/MeetingHighlightsCard.tsx',
    'src/screens/meetings/MeetingInsightsView.tsx',
    'src/screens/meetings/MeetingsOrgAdminModal.tsx',
    'src/screens/meetings/MeetingsPersonalSettingsModal.tsx',
    'src/screens/meetings/MinutesLinkCard.tsx',
    'src/screens/meetings/MinutesVersionPublishModal.tsx',
    'src/screens/meetings/SpeakingStyleCard.tsx',
  ] as const;

  const forbiddenTokens = [
    `\\${'p'}{`,
    `\\${'P'}{`,
    `(?<${'='}`,
    `(?<${'!'}`,
  ] as const;

  it('contains zero ES2018 Unicode property escapes, zero regex lookbehinds, zero em dashes, and zero contract imports', () => {
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');
    for (const relPath of targets) {
      const src = readFileSync(join(MOBILE_ROOT, relPath), 'utf8');
      expect(src.split('\n')[0], `${relPath} must carry SPDX header`).toBe(
        '// SPDX-License-Identifier: AGPL-3.0-only',
      );
      for (const token of forbiddenTokens) {
        expect(src, `${relPath} must not contain ${token}`).not.toContain(token);
      }
      expect(src, `${relPath} must not contain em dash`).not.toContain('\u2014');
      expect(src, `${relPath} must not import contract package`).not.toContain(forbiddenContract);
    }
  });

  it('wires MinutesVersionPublishModal to shared hasVisibleHermesText helper', () => {
    const src = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/MinutesVersionPublishModal.tsx'),
      'utf8',
    );
    expect(src).toContain("from './hermes-unicode.ts'");
    expect(src).toContain('hasVisibleHermesText(raw)');
  });
});

describe('hermes-unicode.ts primitives (#11211)', () => {
  it('classifies Unicode Cc, Cf, invisible fillers, tags, and variation selectors accurately', () => {
    const strippedSamples = [
      0x0000,
      0x0007,
      0x000a,
      0x001f,
      0x007f,
      0x0085,
      0x009f,
      0x00ad,
      0x034f,
      0x0600,
      0x0605,
      0x061c,
      0x06dd,
      0x070f,
      0x0890,
      0x0891,
      0x08e2,
      0x115f,
      0x1160,
      0x180b,
      0x180e,
      0x200b,
      0x200f,
      0x202a,
      0x202e,
      0x2060,
      0x2066,
      0x206f,
      0x2800,
      0x3164,
      0xfe00,
      0xfe0f,
      0xfeff,
      0xffa0,
      0xfff9,
      0xfffb,
      0x110bd,
      0x110cd,
      0x13430,
      0x1343f,
      0x1bca0,
      0x1bca3,
      0x1d173,
      0x1d17a,
      0xe0000,
      0xe0001,
      0xe0041,
      0xe007f,
      0xe0100,
      0xe01ef,
    ];
    for (const cp of strippedSamples) {
      expect(isUnicodeControlOrFormat(cp), `0x${cp.toString(16)}`).toBe(true);
    }

    const visibleSamples = [
      -1,
      Number.NaN,
      1.5,
      0x0020,
      0x0041,
      0x007e,
      0x00a0,
      0x0111, // đ
      0x1ec7, // ệ
      0x0301, // combining acute accent
      0x1f680, // rocket emoji
      0x4e2d, // CJK
    ];
    for (const cp of visibleSamples) {
      expect(isUnicodeControlOrFormat(cp), `0x${cp.toString(16)}`).toBe(false);
    }
  });

  it('detects Vietnamese, BMP, and astral combining marks and rejects non-marks', () => {
    const combiningMarks = [
      0x0300, // grave
      0x0301, // acute
      0x0302, // circumflex
      0x0303, // tilde
      0x0309, // hook above
      0x0323, // dot below
      0x036f,
      0x0591, // Hebrew accent
      0x064b, // Arabic fathatan
      0x093e, // Devanagari vowel sign aa (Mc)
      0x0e34, // Thai sara i
      0x1ab0, // Combining Diacritical Marks Extended
      0x1dc0, // Combining Diacritical Marks Supplement
      0x20dd, // Combining Enclosing Circle (Me)
      0xfe20, // Combining Half Marks
      0x101fd, // Phaistos Disc combining oblique stroke
      0xe0100, // Variation Selector-17 (Mn)
    ];
    for (const cp of combiningMarks) {
      expect(isCombiningMarkCodePoint(cp), `0x${cp.toString(16)}`).toBe(true);
    }

    const nonMarks = [
      -1,
      Number.NaN,
      0.5,
      0x0020,
      0x0041,
      0x0065,
      0x02ff,
      0x0370,
      0x0111,
      0x1ec7,
      0x1f600,
    ];
    for (const cp of nonMarks) {
      expect(isCombiningMarkCodePoint(cp), `0x${cp.toString(16)}`).toBe(false);
    }
  });

  it('detects lone surrogates and stripped display chars accurately', () => {
    expect(hasLoneSurrogate('')).toBe(false);
    expect(hasLoneSurrogate('Họp quý 4 🚀')).toBe(false);
    expect(hasLoneSurrogate('\ud800')).toBe(true);
    expect(hasLoneSurrogate('\udc00')).toBe(true);
    expect(hasLoneSurrogate('A\ud800B')).toBe(true);
    expect(hasLoneSurrogate('A\udc00B')).toBe(true);
    expect(hasLoneSurrogate('\ud800🚀')).toBe(true);
    expect(hasLoneSurrogate('🚀\udc00')).toBe(true);
    expect(hasLoneSurrogate('🚀\udbff')).toBe(true);

    expect(hasStrippedDisplayChar('')).toBe(false);
    expect(hasStrippedDisplayChar(' 2026-12-21T08:00:00.000Z ')).toBe(false);
    expect(hasStrippedDisplayChar('Họp quý 4 🚀')).toBe(false);
    expect(hasStrippedDisplayChar('\ud800')).toBe(false);
    expect(hasStrippedDisplayChar('\n2026-12-21T08:00:00Z')).toBe(true);
    expect(hasStrippedDisplayChar('2026-12-21T08:00:00Z\u202e')).toBe(true);
    expect(hasStrippedDisplayChar('2026-12-21T08:00:00Z\u2028')).toBe(true);
    expect(hasStrippedDisplayChar('2026-12-21T08:00:00Z\u2029')).toBe(true);
    expect(hasStrippedDisplayChar('2026-12-21T08:00:00Z\u0600')).toBe(true);
    expect(hasStrippedDisplayChar('2026-12-21T08:00:00Z\u{e0041}')).toBe(true);
    expect(hasStrippedDisplayChar('2026-12-21T08:00:00Z\ufe0f')).toBe(true);
    expect(hasStrippedDisplayChar('2026-12-21T08:00:00Z\u{13430}')).toBe(true);
  });

  it('scrubs display lines and checks visible text including \\u180e and Unicode Tags', () => {
    const nfd = 'Họp quý 4'.normalize('NFD');
    expect(sanitizeHermesDisplayLine(nfd)).toBe('Họp quý 4');
    expect(
      sanitizeHermesDisplayLine(
        '\u202e  A\ud800🚀\udc00B\u0600\u180e\u{e0041}\u{e0100}\r\n\t\v\f\u0085\u2028\u2029C\ufe0f  ',
      ),
    ).toBe('A🚀B C');
    expect(sanitizeHermesDisplayLine(null)).toBe('');
    expect(sanitizeHermesDisplayLine(undefined)).toBe('');
    expect(sanitizeHermesDisplayLine(123)).toBe('');

    const invisibleOnly = [
      '',
      '   \t\r\n\v\f\u0085\u2028\u2029  ',
      '\u180e',
      '\u180b\u180c\u180d\u180e',
      '\u{e0000}\u{e0001}\u{e0041}\u{e007f}',
      '\ufe00\ufe0f\u{e0100}\u{e01ef}',
      '\u200b\u202e\u2066\ufeff\u034f\u115f\u1160\u2800\u3164\uffa0',
      '\ud800',
      '\udc00',
      '\udc00\ud800',
    ];
    for (const sample of invisibleOnly) {
      expect(hasVisibleHermesText(sample), JSON.stringify(sample)).toBe(false);
    }
    expect(hasVisibleHermesText('👍')).toBe(true);
    expect(hasVisibleHermesText(nfd)).toBe(true);
  });
});

describe('All 8 mobile Meetings UI sanitizers behavior (#11211)', () => {
  it('preserves trailing Vietnamese combining marks at the 1024-unit boundary in normalizeTrackerInput', () => {
    // 1023 ASCII chars + 'e' (1024th code point) + 2 Vietnamese combining marks (circumflex + acute -> 'ế').
    // Note: normalizeTrackerInput later caps NFC output to TRACKER_TERM_MAX_LENGTH * 3 (120 code points),
    // so test both small NFD Vietnamese inputs and a 1024+ combining-mark boundary case.
    const nfdVietnamese = 'Chiết khấu quý 4'.normalize('NFD');
    expect(normalizeTrackerInput(nfdVietnamese)).toBe('Chiết khấu quý 4');

    // Construct an input longer than 1024 UTF-16 units made of 512 decomposed 2-unit letters or
    // 1024 combining sequence boundary where trailing marks after code point 1024 must stay intact.
    const boundaryInput = `${'e\u0302\u0301'.repeat(341)}e\u0302\u0301`; // 342 * 3 = 1026 code units (> 1024)
    const normalized = normalizeTrackerInput(boundaryInput);
    expect(Array.from(normalized).length).toBe(120);
    expect(normalized).toBe('ế'.repeat(120));

    // Astral emoji paste does not split surrogate pairs.
    const astral = '🚀'.repeat(600);
    const boundedAstral = normalizeTrackerInput(astral);
    expect(Array.from(boundedAstral).length).toBe(120);
    expect(hasLoneSurrogate(boundedAstral)).toBe(false);
  });

  it('rejects lone surrogates and control/format/tag chars in formatAdminDateTime and scrubs sanitizeAdminDisplayText', () => {
    expect(formatAdminDateTime('2026-12-21T08:00:00.000Z', 'vi')).not.toBe('-');
    const badTimestamps = [
      '2026-12-21T08:00:00Z\ud800',
      '2026-12-21T08:00:00Z\udc00',
      '\ud8002026-12-21T08:00:00Z',
      '2026-12-21T08:00:00Z\u0600',
      '2026-12-21T08:00:00Z\u202e',
      '2026-12-21T08:00:00Z\u2028',
      '2026-12-21T08:00:00Z\u{e0041}',
      '2026-12-21T08:00:00Z\u{13430}',
      '\n2026-12-21T08:00:00Z',
    ];
    for (const bad of badTimestamps) {
      expect(formatAdminDateTime(bad, 'vi'), JSON.stringify(bad)).toBe('-');
    }

    expect(
      sanitizeAdminDisplayText('Họp\u0600\u202e\ud800\u{e0041} quý\udc00\r\n4 🚀'.normalize('NFD')),
    ).toBe('Họp quý 4 🚀');
  });

  it('keeps Vietnamese NFC/NFD, astral emojis, and caps consistent across Detail, Highlights, PersonalSettings, MinutesLink, and SpeakingStyle', () => {
    const dirty = `\u202e${'Họp quý 4'.normalize('NFD')}\u0600\u200b\u0007\u{e0041}\ud800\t🚀\udc00\u180e`;
    const expected = 'Họp quý 4 🚀';

    expect(sanitizeMeetingShareTitle(dirty)).toBe(expected);
    expect(sanitizeHighlightDisplayText(dirty, 120)).toBe(expected);
    expect(sanitizeCalendarDisplayName(dirty)).toBe(expected);
    expect(cleanMinutesShareTitle(dirty)).toBe(expected);
    expect(sanitizeSpeakingDisplayText(dirty)).toBe(expected);

    // Code-point length caps never split astral surrogate pairs.
    const overCalendar = sanitizeCalendarDisplayName('📅'.repeat(MAX_CALENDAR_DISPLAY_NAME_LENGTH + 5));
    expect(Array.from(overCalendar)).toHaveLength(MAX_CALENDAR_DISPLAY_NAME_LENGTH);
    expect(hasLoneSurrogate(overCalendar)).toBe(false);

    const overShare = cleanMinutesShareTitle('😀'.repeat(MINUTES_SHARE_TITLE_MAX + 5));
    expect(overShare).toBeDefined();
    expect(Array.from(overShare!)).toHaveLength(MINUTES_SHARE_TITLE_MAX);
    expect(hasLoneSurrogate(overShare!)).toBe(false);

    // Timezone sanitization strips invisible chars and rejects embedded newlines.
    expect(sanitizeNoticeTimeZone('Asia/Bangkok\u202e\u0000\u{e0041}')).toBe('Asia/Bangkok');
    expect(sanitizeNoticeTimeZone('Asia/\nBangkok', 'UTC')).toBe('UTC');
  });
});
