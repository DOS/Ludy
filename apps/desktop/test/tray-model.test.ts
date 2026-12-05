// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { describeTray, type ShellModel, type TrayItem } from '../src/tray-model.ts';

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
});
