// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  describeTray,
  formatDurationClock,
  sanitizeTrayText,
  truncateTooltip,
  type CaptureTrayState,
  type ShellModel,
  type TrayItem,
} from '../src/tray-model.ts';

const base: ShellModel = { auth: { kind: 'signed-out' }, update: { kind: 'idle' }, configProblems: [], configured: true, notice: null };
const actions = (items: TrayItem[]) => items.filter((i) => i.kind === 'action').map((i) => (i.kind === 'action' ? `${i.id}:${i.label}:${i.enabled}` : ''));

describe('describeTray', () => {
  it('signed out: grey, sign in and open', () => {
    const spec = describeTray(base);
    expect(spec.icon).toBe('signed-out');
    expect(spec.tooltip).toBe('Ludy Desktop: Chưa đăng nhập');
    expect(actions(spec.items)).toEqual(['open:Mở Ludy:true', 'sign-in:Đăng nhập:true', 'quit:Thoát:true']);
  });
  it('signed in: green, sign out replaces sign in', () => {
    const spec = describeTray({ ...base, auth: { kind: 'signed-in', orgSlug: 'acme', online: true, persisted: true } });
    expect(spec.icon).toBe('signed-in');
    expect(spec.tooltip).toContain('Đã đăng nhập (acme)');
    expect(actions(spec.items)).toEqual(['open:Mở Ludy:true', 'sign-out:Đăng xuất:true', 'quit:Thoát:true']);
  });
  it('says when the token is only in memory or the server cannot be reached', () => {
    const spec = describeTray({ ...base, auth: { kind: 'signed-in', orgSlug: 'acme', online: false, persisted: false } });
    expect(spec.tooltip).toContain('chưa kết nối được máy chủ');
    expect(spec.tooltip).toContain('chỉ lưu trong phiên này');
  });
  it('an update ready adds the restart item and the blue icon', () => {
    const spec = describeTray({ ...base, update: { kind: 'ready', version: '0.0.2' } });
    expect(spec.icon).toBe('update');
    expect(actions(spec.items)).toContain('restart:Khởi động lại để cập nhật:true');
  });
  it('shows problems in red, with open and sign in off when no address is configured', () => {
    const spec = describeTray({ ...base, configured: false, configProblems: ['Địa chỉ Ludy phải dùng https'] });
    expect(spec.icon).toBe('error');
    expect(actions(spec.items)).toEqual(['open:Mở Ludy:false', 'sign-in:Đăng nhập:false', 'quit:Thoát:true']);
    expect(describeTray({ ...base, update: { kind: 'failed', message: 'x' } }).icon).toBe('error');
    expect(describeTray({ ...base, notice: 'Bạn đã từ chối đăng nhập' }).tooltip).toContain('Bạn đã từ chối đăng nhập');
  });
  it('while signing in the member can cancel, and the tooltip stays within the Windows limit', () => {
    const spec = describeTray({ ...base, auth: { kind: 'signing-in' }, notice: 'x'.repeat(300) });
    expect(actions(spec.items)).toContain('cancel-sign-in:Hủy đăng nhập:true');
    expect(spec.tooltip.length).toBeLessThanOrEqual(127);
  });
  it('tells when updates are off', () => {
    expect(describeTray({ ...base, update: { kind: 'off', reason: 'no-feed' } }).items.some((i) => i.kind === 'status' && i.label.includes('Tự cập nhật: tắt'))).toBe(true);
  });

  it('surfaces Quick Add, Settings, reconnect prompt, and shortcut errors independently when signed in', () => {
    const withDesktop = describeTray({
      ...base,
      auth: { kind: 'signed-in', orgSlug: 'acme', online: true, persisted: true },
      desktop: {
        notificationsAvailable: true,
        notificationsEnabled: false,
        quickAddAvailable: true,
        quickAddEnabled: true,
        quickAddAccelerator: 'CommandOrControl+Shift+L',
        reconnectNeeded: false,
        shortcutError: null,
      },
    });
    expect(withDesktop.icon).toBe('signed-in');
    expect(actions(withDesktop.items)).toContain('quick-add:Lưu nhanh...:true');
    expect(actions(withDesktop.items)).toContain('settings:Cài đặt...:true');

    const withReconnectAndConflict = describeTray({
      ...base,
      auth: { kind: 'signed-in', orgSlug: 'acme', online: true, persisted: true },
      desktop: {
        notificationsAvailable: false,
        notificationsEnabled: false,
        quickAddAvailable: false,
        quickAddEnabled: false,
        quickAddAccelerator: 'CommandOrControl+Shift+L',
        reconnectNeeded: true,
        shortcutError: 'Không đăng ký được phím tắt Lưu nhanh',
      },
    });
    expect(withReconnectAndConflict.icon).toBe('error');
    expect(actions(withReconnectAndConflict.items)).toContain('reconnect-d3:Kết nối lại để bật thông báo & Lưu nhanh:true');
    expect(actions(withReconnectAndConflict.items)).not.toContain('quick-add:Lưu nhanh...:true');
  });
  it('says how many recordings were not uploaded and offers retry (signed in, not busy) and delete (#5860)', () => {
    const capture = { enabled: true, reconnectNeeded: false, agendaEnabled: false, phase: 'idle' as const, meetingTitle: null, elapsedMs: 0, detectedApp: null, warning: null, pendingRecordings: 2 };
    const signedIn = describeTray({ ...base, auth: { kind: 'signed-in', orgSlug: 'acme', online: true, persisted: true }, capture });
    expect(signedIn.items).toContainEqual({ kind: 'status', label: '2 bản ghi chưa tải lên' });
    expect(signedIn.tooltip).toContain('2 bản ghi chưa tải lên');
    expect(actions(signedIn.items)).toContain('retry-recordings:Tải lại bản ghi chưa tải lên:true');
    expect(actions(signedIn.items)).toContain('delete-recordings:Xóa bản ghi chưa tải lên...:true');

    // Signed out: nothing can be sent, but the member can still delete.
    const out = describeTray({ ...base, capture });
    expect(actions(out.items)).toContain('retry-recordings:Tải lại bản ghi chưa tải lên:false');
    expect(actions(out.items)).toContain('delete-recordings:Xóa bản ghi chưa tải lên...:true');

    // While a recording is made or sent neither is offered.
    const recording = describeTray({ ...base, auth: { kind: 'signed-in', orgSlug: 'acme', online: true, persisted: true }, capture: { ...capture, phase: 'recording' as const } });
    expect(actions(recording.items)).toContain('retry-recordings:Tải lại bản ghi chưa tải lên:false');
    expect(actions(recording.items)).toContain('delete-recordings:Xóa bản ghi chưa tải lên...:false');
  });
  it('shows no recording line or action when none is waiting (#5860)', () => {
    const capture = { enabled: true, reconnectNeeded: false, agendaEnabled: false, phase: 'idle' as const, meetingTitle: null, elapsedMs: 0, detectedApp: null, warning: null };
    for (const model of [{ ...base, capture }, { ...base, capture: { ...capture, pendingRecordings: 0 } }]) {
      const spec = describeTray({ ...model, auth: { kind: 'signed-in', orgSlug: 'acme', online: true, persisted: true } });
      expect(spec.items.some((i) => i.kind === 'status' && i.label.includes('chưa tải lên'))).toBe(false);
      expect(actions(spec.items).some((a) => a.startsWith('retry-recordings') || a.startsWith('delete-recordings'))).toBe(false);
    }
  });

  it('prioritizes recording icon over errors, gates quick-add on availability, disables restart while busy, and supports preparing/retryingRecordings (#6597)', () => {
    const signedIn = { kind: 'signed-in' as const, orgSlug: 'acme', online: true, persisted: true };
    const recordingWithErrors = describeTray({
      ...base,
      auth: signedIn,
      update: { kind: 'ready', version: '0.2.0' },
      notice: 'Có thông báo',
      capture: {
        enabled: true,
        reconnectNeeded: false,
        agendaEnabled: false,
        phase: 'recording',
        meetingTitle: 'Sync',
        elapsedMs: 5_000,
        detectedApp: null,
        warning: null,
      },
      desktop: {
        notificationsAvailable: true,
        notificationsEnabled: true,
        quickAddAvailable: true,
        quickAddEnabled: false,
        quickAddAccelerator: 'CommandOrControl+Shift+L',
        reconnectNeeded: false,
        shortcutError: 'Xung đột phím tắt',
      },
    });
    expect(recordingWithErrors.icon).toBe('recording');
    expect(actions(recordingWithErrors.items)).toContain('quick-add:Lưu nhanh...:true');
    expect(actions(recordingWithErrors.items)).toContain('restart:Khởi động lại để cập nhật:false');

    const preparing = describeTray({
      ...base,
      auth: signedIn,
      update: { kind: 'ready', version: '0.2.0' },
      capture: {
        enabled: true,
        reconnectNeeded: false,
        agendaEnabled: false,
        phase: 'preparing',
        meetingTitle: null,
        elapsedMs: 0,
        detectedApp: null,
        warning: null,
      },
    });
    expect(preparing.items[0]).toEqual({ kind: 'status', label: 'Đang chuẩn bị ghi âm...' });
    expect(actions(preparing.items)).toContain('restart:Khởi động lại để cập nhật:false');

    const retrying = describeTray({
      ...base,
      auth: signedIn,
      capture: {
        enabled: true,
        reconnectNeeded: false,
        agendaEnabled: false,
        phase: 'idle',
        meetingTitle: null,
        elapsedMs: 0,
        detectedApp: null,
        warning: null,
        pendingRecordings: 2,
        retryingRecordings: true,
      },
    });
    expect(actions(retrying.items)).toContain('retry-recordings:Đang tải lại bản ghi...:false');
    expect(actions(retrying.items)).toContain('delete-recordings:Xóa bản ghi chưa tải lên...:false');

    // Omits no-feed clutter from tooltip while keeping status item in menu, and truncates cleanly with '...'.
    const noFeed = describeTray({ ...base, update: { kind: 'off', reason: 'no-feed' } });
    expect(noFeed.tooltip).not.toContain('Tự cập nhật: tắt');
    expect(noFeed.items.some((i) => i.kind === 'status' && i.label.includes('Tự cập nhật: tắt'))).toBe(true);

    const longWords = Array.from({ length: 20 }, (_, i) => `word${i}`).join(' ');
    const truncated = describeTray({ ...base, notice: longWords });
    expect(truncated.tooltip.length).toBeLessThanOrEqual(127);
    expect(truncated.tooltip.endsWith('...')).toBe(true);
    // Cut at word boundary (no partial "word15" cut to "wo...").
    expect(truncated.tooltip).toMatch(/word\d+\.\.\.$/);
  });

  it('normalizes non-finite, negative, and huge elapsedMs in formatDurationClock (#10230)', () => {
    expect(formatDurationClock(0)).toBe('00:00');
    expect(formatDurationClock(999)).toBe('00:00');
    expect(formatDurationClock(125_000)).toBe('02:05');
    expect(formatDurationClock(3_665_000)).toBe('1:01:05');
    expect(formatDurationClock(Number.NaN)).toBe('00:00');
    expect(formatDurationClock(Number.POSITIVE_INFINITY)).toBe('00:00');
    expect(formatDurationClock(Number.NEGATIVE_INFINITY)).toBe('00:00');
    expect(formatDurationClock(-5_000)).toBe('00:00');
    expect(formatDurationClock(-0)).toBe('00:00');
    expect(formatDurationClock(undefined as unknown as number)).toBe('00:00');

    const huge = formatDurationClock(Number.MAX_VALUE);
    expect(huge).toMatch(/^\d+:\d{2}:\d{2}$/);
    expect(huge).not.toContain('NaN');
    expect(huge).not.toContain('Infinity');
    expect(huge).not.toContain('e+');

    const signedIn = { kind: 'signed-in' as const, orgSlug: 'acme', online: true, persisted: true };
    const baseCapture: CaptureTrayState = {
      enabled: true,
      reconnectNeeded: false,
      agendaEnabled: false,
      phase: 'recording',
      meetingTitle: 'Sync',
      elapsedMs: Number.NaN,
      detectedApp: null,
      warning: null,
    };
    const recNan = describeTray({ ...base, auth: signedIn, capture: baseCapture });
    expect(recNan.items[0]).toEqual({ kind: 'status', label: 'Đang ghi âm Sync (00:00)' });
    expect(recNan.tooltip).toContain('Đang ghi âm Sync (00:00)');

    const pausedInf = describeTray({
      ...base,
      auth: signedIn,
      capture: { ...baseCapture, phase: 'paused', elapsedMs: Number.POSITIVE_INFINITY },
    });
    expect(pausedInf.items[0]).toEqual({ kind: 'status', label: 'Đang tạm dừng Sync (00:00)' });
    expect(pausedInf.tooltip).toContain('Đang tạm dừng Sync (00:00)');
  });

  it('sanitizes control, newline, bidi override, and lone surrogate characters and bounds dynamic tray fields (#10230)', () => {
    const bidiAndControls =
      'Alpha\r\n\t\u0000\u001b\u007f\u0080\u009f\u00ad\u061c\u200b\u200c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2060\u2066\u2067\u2068\u2069\ufeff\ud83dBeta\u2028Gamma';
    expect(sanitizeTrayText(bidiAndControls)).toBe('Alpha Beta Gamma');
    expect(sanitizeTrayText(null)).toBe('');
    expect(sanitizeTrayText(undefined)).toBe('');
    expect(sanitizeTrayText('   \r\n\t\u202e\u200b\u200c\u200d\u2060\ufeff\u00ad  ')).toBe('');
    expect(sanitizeTrayText('👩‍💻 Sync')).toBe('👩‍💻 Sync');
    expect(sanitizeTrayText('hello world', 0)).toBe('');
    expect(sanitizeTrayText('hello world', -5)).toBe('');
    expect(sanitizeTrayText('hello world', Number.NaN)).toBe('');
    expect(sanitizeTrayText('hello world', Number.POSITIVE_INFINITY)).toBe('');
    expect(sanitizeTrayText('🎉🎉🎉🎉🎉', 4)).toBe('🎉...');
    expect(sanitizeTrayText('🎉🎉🎉🎉', 2)).toBe('🎉🎉');

    const signedIn = { kind: 'signed-in' as const, orgSlug: 'acme\r\n\u202espoof', online: true, persisted: true };
    const longTitle = `${'Quarterly Roadmap Planning '.repeat(6)}\u202e\r\nHidden`;
    const recording = describeTray({
      ...base,
      auth: signedIn,
      update: { kind: 'ready', version: '1.2.3\r\n\u202efake' },
      notice: 'Thông báo\n\u202eẩn\u0007',
      capture: {
        enabled: true,
        reconnectNeeded: false,
        agendaEnabled: false,
        phase: 'recording',
        meetingTitle: longTitle,
        elapsedMs: 65_000,
        detectedApp: 'Zoom\r\n\u202eFake',
        warning: 'Micro\t\u0000im lặng\u202e',
      },
      desktop: {
        notificationsAvailable: true,
        notificationsEnabled: true,
        quickAddAvailable: true,
        quickAddEnabled: true,
        quickAddAccelerator: 'CommandOrControl+Shift+L',
        reconnectNeeded: false,
        shortcutError: 'Lỗi phím tắt\r\n\u202e123',
      },
    });

    const firstItem = recording.items[0];
    expect(firstItem?.kind).toBe('status');
    if (firstItem?.kind === 'status') {
      expect(firstItem.label).toContain('(01:05)');
      expect(firstItem.label).toContain('...');
      expect(firstItem.label).not.toMatch(/[\r\n\u202e]/);
    }
    expect(recording.tooltip).toContain('(01:05)');
    expect(recording.tooltip.length).toBeLessThanOrEqual(127);
    expect(recording.tooltip).not.toMatch(/[\r\n\u202e]/);
    expect(recording.items).toContainEqual({ kind: 'status', label: 'Micro im lặng' });
    expect(recording.items).toContainEqual({ kind: 'status', label: 'Lỗi phím tắt 123' });
    expect(recording.items).toContainEqual({ kind: 'status', label: 'Có bản cập nhật 1.2.3 fake, sẵn sàng khởi động lại' });
    expect(recording.items).toContainEqual({ kind: 'status', label: 'Thông báo ẩn' });

    // Even an emoji-only long meetingTitle keeps the recording clock visible in the 127-char tooltip.
    const emojiRecording = describeTray({
      ...base,
      auth: { kind: 'signed-in', orgSlug: 'acme', online: true, persisted: true },
      capture: {
        enabled: true,
        reconnectNeeded: false,
        agendaEnabled: false,
        phase: 'paused',
        meetingTitle: '🎉'.repeat(80),
        elapsedMs: 36_000_000,
        detectedApp: null,
        warning: null,
      },
    });
    expect(emojiRecording.tooltip).toContain('(10:00:00)');
    expect(emojiRecording.tooltip.length).toBeLessThanOrEqual(127);
    expect(emojiRecording.tooltip.isWellFormed()).toBe(true);

    // Idle state sanitizes orgSlug, detectedApp, and configProblems[0]; blank detectedApp falls back cleanly.
    const idleSanitized = describeTray({
      ...base,
      auth: signedIn,
      capture: {
        enabled: true,
        reconnectNeeded: false,
        agendaEnabled: false,
        phase: 'idle',
        meetingTitle: null,
        elapsedMs: 0,
        detectedApp: 'Zoom\r\n\u202eCall',
        warning: null,
      },
    });
    expect(idleSanitized.items[0]).toEqual({ kind: 'status', label: 'Đã đăng nhập (acme spoof)' });
    expect(actions(idleSanitized.items)).toContain('record:Ghi cuộc họp (Zoom Call)...:true');

    const blankOrgAndApp = describeTray({
      ...base,
      auth: { kind: 'signed-in', orgSlug: '  \u202e  ', online: true, persisted: true },
      capture: {
        enabled: true,
        reconnectNeeded: false,
        agendaEnabled: false,
        phase: 'idle',
        meetingTitle: null,
        elapsedMs: 0,
        detectedApp: '  \r\n\u202e ',
        warning: null,
      },
    });
    expect(blankOrgAndApp.items[0]).toEqual({ kind: 'status', label: 'Đã đăng nhập' });
    expect(actions(blankOrgAndApp.items)).toContain('record:Ghi cuộc họp...:true');

    const unconfiguredSanitized = describeTray({
      ...base,
      configured: false,
      configProblems: ['   ', 'Sai địa chỉ\r\n\u202eLudy'],
    });
    expect(unconfiguredSanitized.icon).toBe('error');
    expect(unconfiguredSanitized.items[0]).toEqual({ kind: 'status', label: 'Sai địa chỉ Ludy' });
  });

  it('truncates tooltips without splitting astral UTF-16 surrogate pairs and guards non-finite or non-positive limits (#10230)', () => {
    expect(truncateTooltip('Hello', 0)).toBe('');
    expect(truncateTooltip('Hello', -10)).toBe('');
    expect(truncateTooltip('Hello', Number.NaN)).toBe('');
    expect(truncateTooltip('Hello', Number.POSITIVE_INFINITY)).toBe('');
    expect(truncateTooltip('Hello', Number.NEGATIVE_INFINITY)).toBe('');
    expect(truncateTooltip('Line 1\r\nLine 2\u202e', 127)).toBe('Line 1 Line 2');
    expect(truncateTooltip('🎉abc', 1)).toBe('');
    expect(truncateTooltip('🎉abc', 2)).toBe('🎉');
    expect(truncateTooltip('a🎉b', 2)).toBe('a');

    // Boundary lands directly inside the astral emoji at UTF-16 offset 123..124 (budget = 124).
    const boundaryStr = `${'a'.repeat(123)}🎉tail`;
    const truncatedBoundary = truncateTooltip(boundaryStr, 127);
    expect(truncatedBoundary).toBe(`${'a'.repeat(123)}...`);
    expect(truncatedBoundary.length).toBeLessThanOrEqual(127);
    expect(truncatedBoundary.isWellFormed()).toBe(true);

    // Exact fit of astral emoji ending at UTF-16 offset 124 (122 + 2) + '...' = 127.
    const exactEmojiFit = `${'a'.repeat(122)}🎉tail`;
    const truncatedExact = truncateTooltip(exactEmojiFit, 127);
    expect(truncatedExact).toBe(`${'a'.repeat(122)}🎉...`);
    expect(truncatedExact.length).toBe(127);
    expect(truncatedExact.isWellFormed()).toBe(true);

    // All-emoji tooltip and describeTray tooltip remain <= 127 UTF-16 units with zero lone surrogates.
    const allEmoji = truncateTooltip('🚀'.repeat(80), 127);
    expect(allEmoji.length).toBe(127);
    expect(allEmoji.endsWith('...')).toBe(true);
    expect(allEmoji.isWellFormed()).toBe(true);

    const trayEmojiNotice = describeTray({
      ...base,
      notice: `${'a'.repeat(93)}🎉${'🚀'.repeat(40)}`,
    });
    expect(trayEmojiNotice.tooltip.length).toBeLessThanOrEqual(127);
    expect(trayEmojiNotice.tooltip.isWellFormed()).toBe(true);
  });

  it('normalizes pendingRecordings, ignores blank error strings, and marks unconfigured empty configProblems as error (#10230)', () => {
    const signedIn = { kind: 'signed-in' as const, orgSlug: 'acme', online: true, persisted: true };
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

    for (const invalidPending of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -3, 0.9]) {
      const spec = describeTray({
        ...base,
        auth: signedIn,
        capture: { ...baseCapture, pendingRecordings: invalidPending },
      });
      expect(spec.items.some((i) => i.kind === 'status' && i.label.includes('chưa tải lên'))).toBe(false);
      expect(actions(spec.items).some((a) => a.startsWith('retry-recordings') || a.startsWith('delete-recordings'))).toBe(false);
    }

    const fractional = describeTray({
      ...base,
      auth: signedIn,
      capture: { ...baseCapture, pendingRecordings: 1.9 },
    });
    expect(fractional.items).toContainEqual({ kind: 'status', label: '1 bản ghi chưa tải lên' });
    expect(fractional.tooltip).toContain('1 bản ghi chưa tải lên');

    // Blank/whitespace/bidi-only error strings do not flip icon to error or create blank status items / ". ." tooltip segments.
    const blankErrors = describeTray({
      ...base,
      auth: signedIn,
      configProblems: ['', '   ', '\u202e'],
      notice: '   \r\n\t  ',
      capture: {
        ...baseCapture,
        phase: 'recording',
        meetingTitle: '   ',
        elapsedMs: 5_000,
        warning: '  \u202e  ',
      },
      desktop: {
        notificationsAvailable: true,
        notificationsEnabled: true,
        quickAddAvailable: true,
        quickAddEnabled: true,
        quickAddAccelerator: 'CommandOrControl+Shift+L',
        reconnectNeeded: false,
        shortcutError: '   ',
      },
    });
    expect(blankErrors.icon).toBe('recording');
    expect(blankErrors.items[0]).toEqual({ kind: 'status', label: 'Đang ghi âm (00:05)' });
    expect(blankErrors.items.filter((i) => i.kind === 'status')).toHaveLength(1);
    expect(blankErrors.tooltip).toBe('Ludy Desktop: Đang ghi âm (00:05)');

    const blankIdleErrors = describeTray({
      ...base,
      auth: signedIn,
      configProblems: ['   ', '\u200b\u2060\ufeff\u00ad\u200d'],
      notice: '\u200b\u2060\ufeff',
      desktop: {
        notificationsAvailable: true,
        notificationsEnabled: true,
        quickAddAvailable: true,
        quickAddEnabled: true,
        quickAddAccelerator: 'CommandOrControl+Shift+L',
        reconnectNeeded: false,
        shortcutError: '\r\n\t\u200d',
      },
    });
    expect(blankIdleErrors.icon).toBe('signed-in');
    expect(blankIdleErrors.items.filter((i) => i.kind === 'status')).toHaveLength(1);
    expect(blankIdleErrors.tooltip).not.toContain('. .');

    // Unconfigured model with empty or blank configProblems still shows error icon and fallback message.
    for (const problems of [[], ['   ']] as const) {
      const unconfigured = describeTray({ ...base, configured: false, configProblems: problems });
      expect(unconfigured.icon).toBe('error');
      expect(unconfigured.items[0]).toEqual({ kind: 'status', label: 'Chưa cấu hình địa chỉ Ludy (LUDY_URL)' });
      expect(actions(unconfigured.items)).toEqual(['open:Mở Ludy:false', 'sign-in:Đăng nhập:false', 'quit:Thoát:true']);
    }
  });

  it('treats capture phase consent as busy, locks destructive actions, and surfaces a dedicated status line (#10230)', () => {
    const signedIn = { kind: 'signed-in' as const, orgSlug: 'acme', online: true, persisted: true };
    const consentCapture: CaptureTrayState = {
      enabled: true,
      reconnectNeeded: false,
      agendaEnabled: false,
      phase: 'consent',
      meetingTitle: null,
      elapsedMs: 0,
      detectedApp: 'Zoom',
      warning: null,
      pendingRecordings: 2,
    };
    const consentSpec = describeTray({
      ...base,
      auth: signedIn,
      update: { kind: 'ready', version: '0.3.0' },
      capture: consentCapture,
    });
    expect(consentSpec.items[0]).toEqual({ kind: 'status', label: 'Đang chờ xác nhận ghi âm...' });
    expect(consentSpec.tooltip).toContain('Đang chờ xác nhận ghi âm...');
    expect(actions(consentSpec.items)).toContain('record:Ghi cuộc họp (Zoom)...:false');
    expect(actions(consentSpec.items)).toContain('sign-out:Đăng xuất:false');
    expect(actions(consentSpec.items)).toContain('restart:Khởi động lại để cập nhật:false');
    expect(actions(consentSpec.items)).toContain('retry-recordings:Tải lại bản ghi chưa tải lên:false');
    expect(actions(consentSpec.items)).toContain('delete-recordings:Xóa bản ghi chưa tải lên...:false');

    // Tenancy guard: when signed out, consent/recording capture state is never rendered and retry remains disabled.
    const signedOutWithConsent = describeTray({
      ...base,
      auth: { kind: 'signed-out' },
      capture: consentCapture,
    });
    expect(signedOutWithConsent.items[0]).toEqual({ kind: 'status', label: 'Chưa đăng nhập' });
    expect(signedOutWithConsent.tooltip).not.toContain('Đang chờ xác nhận ghi âm');
    expect(actions(signedOutWithConsent.items)).toContain('retry-recordings:Tải lại bản ghi chưa tải lên:false');
    expect(actions(signedOutWithConsent.items)).toContain('delete-recordings:Xóa bản ghi chưa tải lên...:true');
  });
});
