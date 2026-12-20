// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  describeTray,
  formatDurationClock,
  sanitizeTrayText,
  truncateTooltip,
  type CapturePhase,
  type CaptureTrayState,
  type DesktopTrayState,
  type ShellModel,
  type TrayItem,
} from '../src/tray-model.ts';

const signedInAuth = { kind: 'signed-in' as const, orgSlug: 'acme', online: true, persisted: true };

const baseModel: ShellModel = {
  auth: { kind: 'signed-out' },
  update: { kind: 'idle' },
  configProblems: [],
  configured: true,
  notice: null,
};

const baseCapture: CaptureTrayState = {
  enabled: true,
  reconnectNeeded: false,
  agendaEnabled: false,
  phase: 'idle',
  meetingTitle: null,
  elapsedMs: 0,
  detectedApp: null,
  warning: null,
};

const baseDesktop: DesktopTrayState = {
  notificationsAvailable: true,
  notificationsEnabled: true,
  quickAddAvailable: true,
  quickAddEnabled: true,
  quickAddAccelerator: 'CommandOrControl+Shift+L',
  reconnectNeeded: false,
  shortcutError: null,
};

const CAPTURE_RECONNECT_BANNER = 'Máy chủ đã bật ghi âm, cần kết nối lại để cấp quyền';
const D3_RECONNECT_BANNER = 'Phiên đăng nhập cũ chưa có quyền thông báo / Lưu nhanh';

function actionMap(items: TrayItem[]): Map<string, { label: string; enabled: boolean }> {
  const out = new Map<string, { label: string; enabled: boolean }>();
  for (const item of items) {
    if (item.kind === 'action') out.set(item.id, { label: item.label, enabled: item.enabled });
  }
  return out;
}

function statusLabels(items: TrayItem[]): string[] {
  return items.filter((item) => item.kind === 'status').map((item) => item.label);
}

describe('tray-model hardening (#10798)', () => {
  it('normalizes macOS Vietnamese NFD text to NFC before truncation so accents never split', () => {
    const nfcTitle = 'Cuộc họp kế hoạch quý 4: Công ty TNHH Việt Nam';
    const nfdTitle = nfcTitle.normalize('NFD');
    expect(nfdTitle.length).toBeGreaterThan(nfcTitle.length);

    // Exact code-point boundary: 'ế' is 3 NFD code points (e + \u0302 + \u0301) but 1 NFC code point.
    const exactNfd = `aaaaa${'ế'.normalize('NFD')}bbbbb`;
    const truncatedBoundary = sanitizeTrayText(exactNfd, 9);
    expect(truncatedBoundary).toBe('aaaaaế...');
    expect(truncatedBoundary).toBe(truncatedBoundary.normalize('NFC'));

    // Exact UTF-16 boundary in truncateTooltip (123 + 1 NFC char = 124 budget, + '...' = 127).
    const exactTooltipNfd = `${'a'.repeat(123)}${'ế'.normalize('NFD')}tail`;
    const truncatedTooltip = truncateTooltip(exactTooltipNfd, 127);
    expect(truncatedTooltip).toBe(`${'a'.repeat(123)}ế...`);
    expect(truncatedTooltip.length).toBe(127);
    expect(truncatedTooltip).toBe(truncatedTooltip.normalize('NFC'));
    expect(truncatedTooltip.isWellFormed()).toBe(true);

    // NFD title inside describeTray recording status and tooltip stays NFC with intact diacritics.
    const spec = describeTray({
      ...baseModel,
      auth: signedInAuth,
      capture: {
        ...baseCapture,
        phase: 'recording',
        meetingTitle: nfdTitle,
        elapsedMs: 95_000,
      },
    });
    const firstStatus = statusLabels(spec.items)[0] ?? '';
    expect(firstStatus).toBe(firstStatus.normalize('NFC'));
    expect(firstStatus).toContain('Cuộc họp kế hoạch quý 4');
    expect(firstStatus).toContain('(01:35)');
    expect(spec.tooltip).toBe(spec.tooltip.normalize('NFC'));
    expect(spec.tooltip.length).toBeLessThanOrEqual(127);
    expect(spec.tooltip).toContain('(01:35)');
  });

  it('strips full Unicode format chars, fillers, tags, lone surrogates, and non-emoji interior ZWJ while preserving emoji ZWJ', () => {
    // Full \p{Cf} + fillers/invisibles + Unicode Tags block.
    const invisiblePayload =
      '\u034F\u0600\u06DD\u070F\u115F\u1160\u180E\u2061\u2062\u2063\u2064\u2800\u3164\uFFA0\uFFF9\uFFFA\uFFFB\u{1BCA0}\u{1D173}\u{E0000}\u{E0001}\u{E0041}\u{E007F}';
    expect(sanitizeTrayText(invisiblePayload)).toBe('');
    expect(sanitizeTrayText(`Họp${invisiblePayload}nội bộ`)).toBe('Họpnội bộ');

    // Lone surrogates separated by invisible or ZWJ never recombine into bogus pairs.
    expect(sanitizeTrayText('\uD83D\u200B\uDC00')).toBe('');
    expect(sanitizeTrayText('\uD83D\u200D\uDC00')).toBe('');
    expect(sanitizeTrayText('Alpha\uD83DBeta\uDC00')).toBe('AlphaBeta');

    // Interior, edge, and duplicate non-emoji ZWJ are stripped; valid emoji ZWJ sequences stay intact.
    expect(sanitizeTrayText('Họp\u200Dnội bộ')).toBe('Họpnội bộ');
    expect(sanitizeTrayText('a\u200D\u200Db')).toBe('ab');
    expect(sanitizeTrayText('👩\u200Da')).toBe('👩a');
    expect(sanitizeTrayText('a\u200D💻')).toBe('a💻');
    expect(sanitizeTrayText('👩\u200D\u200D💻')).toBe('👩💻');
    expect(sanitizeTrayText('👩‍💻 Sync')).toBe('👩‍💻 Sync');
    expect(sanitizeTrayText('👨‍👩‍👧‍👦 Team')).toBe('👨‍👩‍👧‍👦 Team');
    expect(sanitizeTrayText('🏳️‍🌈 Pride')).toBe('🏳️‍🌈 Pride');
    expect(sanitizeTrayText('👩🏻‍💻 Dev')).toBe('👩🏻‍💻 Dev');

    // Truncation landing right after a ZWJ never leaves a dangling trailing ZWJ.
    const truncatedEmojiTitle = sanitizeTrayText(`${'a'.repeat(35)}👩‍💻xyz`, 40);
    expect(truncatedEmojiTitle.includes('\u200D')).toBe(false);
    expect(truncatedEmojiTitle).toBe(`${'a'.repeat(35)}👩...`);

    const truncatedEmojiTooltip = truncateTooltip(`${'a'.repeat(121)}👩‍💻tail`, 127);
    expect(truncatedEmojiTooltip.includes('\u200D')).toBe(false);
    expect(truncatedEmojiTooltip).toBe(`${'a'.repeat(121)}👩...`);
    expect(truncatedEmojiTooltip.length).toBeLessThanOrEqual(127);

    // Invisible-only error/notice/warning/shortcutError fields clean to '' and never flip icon to 'error'.
    const spoofedIdle = describeTray({
      ...baseModel,
      auth: signedInAuth,
      configProblems: ['\u2800\u2800', '\u3164', '\u{E0001}\u{E0041}\u{E007F}'],
      notice: '\u2800\u3164\u{E0001}',
      desktop: {
        ...baseDesktop,
        shortcutError: '\u3164\u{E0001}\u034F\uFFA0',
      },
    });
    expect(spoofedIdle.icon).toBe('signed-in');
    expect(statusLabels(spoofedIdle.items)).toEqual(['Đã đăng nhập (acme)']);

    const spoofedRecording = describeTray({
      ...baseModel,
      auth: signedInAuth,
      capture: {
        ...baseCapture,
        phase: 'recording',
        meetingTitle: '\u2800\u3164\u{E0001}',
        elapsedMs: 12_000,
        warning: '\u2800\u3164\u{E0001}\uFFF9',
      },
    });
    expect(spoofedRecording.icon).toBe('recording');
    expect(statusLabels(spoofedRecording.items)).toEqual(['Đang ghi âm (00:12)']);
  });

  it('prevents bare "..." collapse when truncation cuts a punctuation-only prefix', () => {
    const dashes = sanitizeTrayText('-'.repeat(50), 40);
    expect(dashes).not.toBe('...');
    expect(dashes).toBe(`${'-'.repeat(37)}...`);
    expect(Array.from(dashes).length).toBeLessThanOrEqual(40);

    const dots = sanitizeTrayText('.'.repeat(10), 6);
    expect(dots).not.toBe('...');
    expect(dots).toBe('......');
    expect(Array.from(dots).length).toBeLessThanOrEqual(6);

    const spacedDashes = sanitizeTrayText('--- --- --- ---', 8);
    expect(spacedDashes).not.toBe('...');
    expect(spacedDashes).toBe('---...');
    expect(Array.from(spacedDashes).length).toBeLessThanOrEqual(8);

    const mixedPunct = sanitizeTrayText('.,;:- '.repeat(12), 16);
    expect(mixedPunct).not.toBe('...');
    expect(Array.from(mixedPunct).length).toBeLessThanOrEqual(16);

    // Same guarantees in truncateTooltip, including 4-unit astral emoji edge case.
    const dashTooltip = truncateTooltip('-'.repeat(150), 127);
    expect(dashTooltip).not.toBe('...');
    expect(dashTooltip).toBe(`${'-'.repeat(124)}...`);
    expect(dashTooltip.length).toBe(127);

    const dotTooltip = truncateTooltip('.'.repeat(10), 6);
    expect(dotTooltip).not.toBe('...');
    expect(dotTooltip).toBe('......');

    const spacedTooltip = truncateTooltip('--- --- --- ---', 10);
    expect(spacedTooltip).not.toBe('...');
    expect(spacedTooltip.length).toBeLessThanOrEqual(10);

    const astralSmallLimit = truncateTooltip('🎉abc', 4);
    expect(astralSmallLimit).not.toBe('...');
    expect(astralSmallLimit).toBe('🎉ab');
    expect(astralSmallLimit.isWellFormed()).toBe(true);

    // describeTray never renders bare '...' as a meeting title or notice status line.
    const spec = describeTray({
      ...baseModel,
      auth: signedInAuth,
      notice: '-'.repeat(200),
      capture: {
        ...baseCapture,
        phase: 'recording',
        meetingTitle: '--- '.repeat(20),
        elapsedMs: 30_000,
      },
    });
    const labels = statusLabels(spec.items);
    expect(labels[0]).not.toBe('Đang ghi âm ... (00:30)');
    expect(labels).not.toContain('...');
    expect(spec.tooltip.length).toBeLessThanOrEqual(127);
  });

  it('caps formatDurationClock at 9999:59:59 so corrupted clocks never blow out the tooltip', () => {
    expect(formatDurationClock(35_999_998_000)).toBe('9999:59:58');
    expect(formatDurationClock(35_999_999_000)).toBe('9999:59:59');
    expect(formatDurationClock(36_000_000_000)).toBe('9999:59:59');
    expect(formatDurationClock(Date.now())).toBe('9999:59:59');
    expect(formatDurationClock(Number.MAX_VALUE)).toBe('9999:59:59');
    expect(formatDurationClock(Number.MAX_VALUE)).toMatch(/^\d+:\d{2}:\d{2}$/);

    const spec = describeTray({
      ...baseModel,
      auth: signedInAuth,
      capture: {
        ...baseCapture,
        phase: 'recording',
        meetingTitle: 'Họp giao ban',
        elapsedMs: Number.MAX_VALUE,
      },
    });
    expect(statusLabels(spec.items)[0]).toBe('Đang ghi âm Họp giao ban (9999:59:59)');
    expect(spec.tooltip).toContain('(9999:59:59)');
    expect(spec.tooltip.length).toBeLessThanOrEqual(127);
  });

  it('guards describeTray against nullish, non-iterable, or corrupted configProblems', () => {
    const corruptedValues: unknown[] = [null, undefined, {}, 42, 'Raw string'];
    for (const badProblems of corruptedValues) {
      const configuredSpec = describeTray({
        ...baseModel,
        auth: signedInAuth,
        configured: true,
        configProblems: badProblems as unknown as readonly string[],
      });
      expect(configuredSpec.icon).toBe('signed-in');
      expect(statusLabels(configuredSpec.items)[0]).toBe('Đã đăng nhập (acme)');

      const unconfiguredSpec = describeTray({
        ...baseModel,
        configured: false,
        configProblems: badProblems as unknown as readonly string[],
      });
      expect(unconfiguredSpec.icon).toBe('error');
      expect(statusLabels(unconfiguredSpec.items)[0]).toBe('Chưa cấu hình địa chỉ Ludy (LUDY_URL)');
    }

    // Mixed/corrupted array entries skip non-strings and invisibles to surface the first real problem.
    const mixedSpec = describeTray({
      ...baseModel,
      configured: false,
      configProblems: [undefined, 123, '\u2800\u3164', 'Sai cấu hình máy chủ'] as unknown as readonly string[],
    });
    expect(mixedSpec.icon).toBe('error');
    expect(statusLabels(mixedSpec.items)[0]).toBe('Sai cấu hình máy chủ');
  });

  it('disables server-dependent actions when !model.configured while keeping local-safe actions available', () => {
    const unconfiguredWithRecord = describeTray({
      ...baseModel,
      configured: false,
      configProblems: ['Thiếu địa chỉ máy chủ'],
      auth: signedInAuth,
      capture: {
        ...baseCapture,
        enabled: true,
        phase: 'idle',
        pendingRecordings: 2,
      },
      desktop: {
        ...baseDesktop,
        quickAddAvailable: true,
        reconnectNeeded: true,
      },
    });
    const acts1 = actionMap(unconfiguredWithRecord.items);
    expect(unconfiguredWithRecord.icon).toBe('error');
    expect(acts1.get('record')?.enabled).toBe(false);
    expect(acts1.get('retry-recordings')?.enabled).toBe(false);
    expect(acts1.get('quick-add')?.enabled).toBe(false);
    expect(acts1.get('reconnect-d3')?.enabled).toBe(false);
    expect(acts1.get('settings')?.enabled).toBe(false);
    expect(acts1.get('open')?.enabled).toBe(false);
    // Local-safe actions stay enabled when not busy.
    expect(acts1.get('delete-recordings')?.enabled).toBe(true);
    expect(acts1.get('sign-out')?.enabled).toBe(true);
    expect(acts1.get('quit')?.enabled).toBe(true);

    const unconfiguredWithCaptureReconnect = describeTray({
      ...baseModel,
      configured: false,
      auth: signedInAuth,
      capture: {
        ...baseCapture,
        enabled: false,
        reconnectNeeded: true,
        phase: 'idle',
        pendingRecordings: 1,
      },
    });
    const acts2 = actionMap(unconfiguredWithCaptureReconnect.items);
    expect(acts2.get('reconnect-capture')?.enabled).toBe(false);
    expect(acts2.get('retry-recordings')?.enabled).toBe(false);
    expect(acts2.get('delete-recordings')?.enabled).toBe(true);
    expect(acts2.get('quit')?.enabled).toBe(true);

    // While busy (recording), delete-recordings stays disabled but quit and recording controls stay available.
    const unconfiguredBusy = describeTray({
      ...baseModel,
      configured: false,
      auth: signedInAuth,
      capture: {
        ...baseCapture,
        enabled: true,
        phase: 'recording',
        pendingRecordings: 1,
      },
      desktop: {
        ...baseDesktop,
        quickAddAvailable: true,
      },
    });
    const acts3 = actionMap(unconfiguredBusy.items);
    expect(acts3.get('quick-add')?.enabled).toBe(false);
    expect(acts3.get('settings')?.enabled).toBe(false);
    expect(acts3.get('retry-recordings')?.enabled).toBe(false);
    expect(acts3.get('delete-recordings')?.enabled).toBe(false);
    expect(acts3.get('pause-record')?.enabled).toBe(true);
    expect(acts3.get('stop-record')?.enabled).toBe(true);
    expect(acts3.get('quit')?.enabled).toBe(true);
  });

  it('keeps capture and desktop reconnect status banners aligned with reconnect action buttons', () => {
    // Non-idle dual reconnect must not fall through to the D3 banner while reconnect-d3 is suppressed.
    const nonIdlePhases: CapturePhase[] = ['consent', 'preparing', 'recording', 'paused', 'uploading'];
    for (const phase of nonIdlePhases) {
      const spec = describeTray({
        ...baseModel,
        auth: signedInAuth,
        capture: {
          ...baseCapture,
          enabled: false,
          reconnectNeeded: true,
          phase,
        },
        desktop: {
          ...baseDesktop,
          reconnectNeeded: true,
        },
      });
      const labels = statusLabels(spec.items);
      const acts = actionMap(spec.items);
      expect(labels).not.toContain(CAPTURE_RECONNECT_BANNER);
      expect(labels).not.toContain(D3_RECONNECT_BANNER);
      expect(acts.has('reconnect-capture')).toBe(false);
      expect(acts.has('reconnect-d3')).toBe(false);
    }

    // Idle dual reconnect shows capture reconnect banner + button only, never contradicting D3.
    const idleDual = describeTray({
      ...baseModel,
      auth: signedInAuth,
      capture: {
        ...baseCapture,
        enabled: false,
        reconnectNeeded: true,
        phase: 'idle',
      },
      desktop: {
        ...baseDesktop,
        reconnectNeeded: true,
      },
    });
    expect(statusLabels(idleDual.items)).toContain(CAPTURE_RECONNECT_BANNER);
    expect(statusLabels(idleDual.items)).not.toContain(D3_RECONNECT_BANNER);
    expect(actionMap(idleDual.items).get('reconnect-capture')?.enabled).toBe(true);
    expect(actionMap(idleDual.items).has('reconnect-d3')).toBe(false);

    // If capture is already enabled despite stale capture.reconnectNeeded, neither reconnect banner nor button appears.
    const captureEnabledStaleReconnect = describeTray({
      ...baseModel,
      auth: signedInAuth,
      capture: {
        ...baseCapture,
        enabled: true,
        reconnectNeeded: true,
        phase: 'idle',
      },
      desktop: {
        ...baseDesktop,
        reconnectNeeded: true,
      },
    });
    expect(statusLabels(captureEnabledStaleReconnect.items)).not.toContain(CAPTURE_RECONNECT_BANNER);
    expect(statusLabels(captureEnabledStaleReconnect.items)).not.toContain(D3_RECONNECT_BANNER);
    expect(actionMap(captureEnabledStaleReconnect.items).get('record')?.enabled).toBe(true);
    expect(actionMap(captureEnabledStaleReconnect.items).has('reconnect-capture')).toBe(false);
    expect(actionMap(captureEnabledStaleReconnect.items).has('reconnect-d3')).toBe(false);

    // Desktop-only reconnect shows D3 banner + reconnect-d3 button together.
    const desktopOnlyReconnect = describeTray({
      ...baseModel,
      auth: signedInAuth,
      capture: {
        ...baseCapture,
        enabled: true,
        reconnectNeeded: false,
        phase: 'idle',
      },
      desktop: {
        ...baseDesktop,
        reconnectNeeded: true,
      },
    });
    expect(statusLabels(desktopOnlyReconnect.items)).toContain(D3_RECONNECT_BANNER);
    expect(statusLabels(desktopOnlyReconnect.items)).not.toContain(CAPTURE_RECONNECT_BANNER);
    expect(actionMap(desktopOnlyReconnect.items).get('reconnect-d3')?.enabled).toBe(true);
    expect(actionMap(desktopOnlyReconnect.items).has('reconnect-capture')).toBe(false);

    // Tenancy guard: signed-out view suppresses both reconnect banners and buttons.
    const signedOutDual = describeTray({
      ...baseModel,
      auth: { kind: 'signed-out' },
      capture: {
        ...baseCapture,
        enabled: false,
        reconnectNeeded: true,
        phase: 'idle',
      },
      desktop: {
        ...baseDesktop,
        reconnectNeeded: true,
      },
    });
    expect(statusLabels(signedOutDual.items)).not.toContain(CAPTURE_RECONNECT_BANNER);
    expect(statusLabels(signedOutDual.items)).not.toContain(D3_RECONNECT_BANNER);
    expect(actionMap(signedOutDual.items).has('reconnect-capture')).toBe(false);
    expect(actionMap(signedOutDual.items).has('reconnect-d3')).toBe(false);
  });
});
