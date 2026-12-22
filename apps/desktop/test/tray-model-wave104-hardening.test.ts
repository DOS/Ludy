// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  describeTray,
  sanitizeTrayText,
  truncateTooltip,
  type CaptureTrayState,
  type DesktopTrayState,
  type ShellModel,
  type TrayItem,
  type TraySpec,
} from '../src/tray-model.ts';

const signedInAuth = { kind: 'signed-in' as const, orgSlug: 'acme', online: true, persisted: true };
const baseModel: ShellModel = { auth: signedInAuth, update: { kind: 'idle' }, configProblems: [], configured: true, notice: null };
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

const describeRaw = (model: unknown): TraySpec => describeTray(model as ShellModel);
const labels = (items: TrayItem[]): string[] => items.flatMap((i) => (i.kind === 'separator' ? [] : [i.label]));
const enabledOf = (spec: TraySpec, id: string): boolean | undefined => {
  const item = spec.items.find((i) => i.kind === 'action' && i.id === id);
  return item?.kind === 'action' ? item.enabled : undefined;
};
const revoked = (target: object): unknown => {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
};
const throwingGetter = (source: object, key: string): object =>
  Object.defineProperty({ ...source }, key, {
    enumerable: true,
    get() {
      throw new Error(`hostile ${key}`);
    },
  });
function expectSafe(spec: TraySpec): void {
  const text = [spec.tooltip, ...labels(spec.items)].join('\n');
  expect(text).not.toMatch(/undefined|null|NaN|\[object/);
  expect(spec.tooltip.startsWith('Ludy Desktop: ')).toBe(true);
  expect(spec.tooltip.length).toBeLessThanOrEqual(127);
  expect(enabledOf(spec, 'quit')).toBe(true);
}

describe('describeTray on malformed models (#11532)', () => {
  it('returns the unconfigured spec for a missing, non-object or revoked model', () => {
    for (const bad of [null, undefined, 42, 'x', true, [], {}, revoked({})]) {
      const spec = describeRaw(bad);
      expectSafe(spec);
      expect(spec.icon).toBe('error');
      expect(labels(spec.items)[0]).toBe('Chưa cấu hình địa chỉ Ludy (LUDY_URL)');
      expect(enabledOf(spec, 'open')).toBe(false);
      expect(enabledOf(spec, 'sign-in')).toBe(false);
    }
  });

  it('survives a malformed value or a throwing getter in every field', () => {
    const full = { ...baseModel, capture: { ...baseCapture, phase: 'recording', pendingRecordings: 1 }, desktop: baseDesktop };
    for (const key of Object.keys(full)) {
      for (const bad of [null, undefined, 0, 'x', [], {}, revoked({})]) expectSafe(describeRaw({ ...full, [key]: bad }));
      expectSafe(describeRaw(throwingGetter(full, key)));
    }
    for (const field of ['auth', 'update', 'capture', 'desktop'] as const) {
      const inner = field === 'update' ? { kind: 'ready', version: '1.0.0', reason: 'no-feed' } : full[field];
      for (const key of Object.keys(inner)) {
        expectSafe(describeRaw({ ...full, [field]: throwingGetter(inner, key) }));
        expectSafe(describeRaw({ ...full, [field]: { ...inner, [key]: Symbol('bad') } }));
      }
    }
  });

  it('ignores inherited properties', () => {
    expect(describeRaw(Object.create(baseModel)).icon).toBe('error');
    expect(labels(describeRaw({ ...baseModel, auth: Object.create(signedInAuth) }).items)[0]).toBe('Chưa đăng nhập');
  });

  it('treats only configured === true as configured', () => {
    for (const configured of [1, 'true', {}, null]) {
      const spec = describeRaw({ ...baseModel, configured });
      expect(spec.icon).toBe('error');
      expect(enabledOf(spec, 'open')).toBe(false);
    }
  });

  it('falls back on unknown auth and update kinds', () => {
    const auth = describeRaw({ ...baseModel, auth: { ...signedInAuth, kind: 'sso' }, capture: { ...baseCapture, phase: 'recording' } });
    expect(auth.tooltip).toBe('Ludy Desktop: Chưa đăng nhập');
    expect(auth.icon).toBe('signed-out');
    expect(enabledOf(auth, 'sign-in')).toBe(true);
    expect(enabledOf(auth, 'stop-record')).toBeUndefined();

    const update = describeRaw({ ...baseModel, update: { kind: 'paused' } });
    expect(update.tooltip).toBe('Ludy Desktop: Đã đăng nhập (acme)');
    expect(enabledOf(update, 'restart')).toBeUndefined();
  });

  it('offers nothing that could lose a recording while the capture phase is unknown', () => {
    const spec = describeRaw({
      ...baseModel,
      update: { kind: 'ready', version: '1.0.0' },
      capture: { ...baseCapture, phase: 'finalizing', pendingRecordings: 2 },
    });
    expectSafe(spec);
    expect(labels(spec.items)[0]).toBe('Đã đăng nhập (acme)');
    for (const id of ['record', 'retry-recordings', 'delete-recordings', 'sign-out', 'restart']) expect(enabledOf(spec, id)).toBe(false);
  });
});

describe('grapheme-safe truncation (#11532)', () => {
  const FLAG = '🇻🇳';
  const KEYCAP = '1\uFE0F\u20E3';
  const THUMB = '👍🏽';
  const HEART = '❤\uFE0F';
  const MARKED = 'q\u0302\u0301'; // has no composed form

  it('keeps or drops a whole cluster at every code-point and UTF-16 limit', () => {
    for (const cluster of [FLAG, KEYCAP, THUMB, HEART, MARKED]) {
      const text = `ab${cluster.repeat(20)}`;
      const whole = new RegExp(`^ab(?:${cluster})*(?:\\.\\.\\.)?$`, 'u');
      for (let limit = 5; limit <= 60; limit += 1) {
        const byCodePoint = sanitizeTrayText(text, limit);
        expect(byCodePoint).toMatch(whole);
        expect(Array.from(byCodePoint).length).toBeLessThanOrEqual(limit);
        const byUnit = truncateTooltip(text, limit);
        expect(byUnit).toMatch(whole);
        expect(byUnit.length).toBeLessThanOrEqual(limit);
      }
    }
  });

  it('cuts a ZWJ emoji only between its parts, leaving a complete emoji', () => {
    const family = '👨\u200D👩\u200D👧';
    const allowed = new Set(['ab', 'ab👨', 'ab👨\u200D👩', `ab${family}`]);
    for (let limit = 5; limit <= 14; limit += 1) {
      expect(allowed.has(sanitizeTrayText(`ab${family}cdefghijklmnop`, limit).replace(/[c-p]*\.\.\.$/u, ''))).toBe(true);
      expect(allowed.has(truncateTooltip(`ab${family}cdefghijklmnop`, limit).replace(/[c-p]*\.\.\.$/u, ''))).toBe(true);
    }
  });

  it('cuts an over-long ZWJ chain between its parts too', () => {
    const kiss = '👩🏽\u200D❤\uFE0F\u200D💋\u200D👨🏿';
    const parts = `${kiss}\u200D${kiss}`.split('\u200D');
    const prefixes = new Set(parts.map((_, i) => `${parts.slice(0, i + 1).join('\u200D')}...`));
    for (let limit = 5; limit <= 20; limit += 1) expect(prefixes.has(sanitizeTrayText(`${parts.join('\u200D')}${'🎉'.repeat(9)}`, limit).replace(/🎉+/u, ''))).toBe(true);
  });

  it('still shows text that opens with an abusive stack of marks, within the limit', () => {
    const cut = sanitizeTrayText(`q${'\u0301'.repeat(500)} Lỗi`, 40);
    expect(cut.startsWith('q')).toBe(true);
    expect(Array.from(cut).length).toBeLessThanOrEqual(40);
  });

  it('keeps flags in a recording title whole, with the clock in the tooltip', () => {
    const spec = describeTray({
      ...baseModel,
      capture: { ...baseCapture, phase: 'recording', meetingTitle: FLAG.repeat(40), elapsedMs: 5_000 },
    });
    expect(labels(spec.items)[0]).toBe(`Đang ghi âm ${FLAG.repeat(18)}... (00:05)`);
    expect(spec.tooltip.isWellFormed()).toBe(true);
    expect(spec.tooltip.length).toBeLessThanOrEqual(127);
  });

  describe('without Intl.Segmenter', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.resetModules();
    });

    it('keeps the same clusters whole', async () => {
      sanitizeTrayText(FLAG.repeat(20), 10); // the module imported above builds its segmenter before Intl is replaced
      vi.stubGlobal('Intl', { Segmenter: undefined });
      vi.resetModules();
      const fallback = await import('../src/tray-model.ts');
      for (const cluster of [FLAG, KEYCAP, THUMB, HEART, MARKED, '👩\u200D💻']) {
        const text = `ab${cluster.repeat(20)}`;
        for (let limit = 5; limit <= 40; limit += 1) {
          expect(fallback.sanitizeTrayText(text, limit)).toBe(sanitizeTrayText(text, limit));
          expect(fallback.truncateTooltip(text, limit)).toBe(truncateTooltip(text, limit));
        }
      }
    });
  });
});

describe('variation selectors (#11532)', () => {
  const range = (from: number, to: number): string[] => Array.from({ length: to - from + 1 }, (_, i) => String.fromCodePoint(from + i));
  const FILLERS = [...range(0x180b, 0x180f), ...range(0xfe00, 0xfe0e), ...range(0xe0100, 0xe01ef)];

  it('strips every non-emoji variation selector, and \\uFE0F unless it follows an emoji', () => {
    for (const filler of FILLERS) {
      expect(sanitizeTrayText(filler)).toBe('');
      expect(sanitizeTrayText(`Họp${filler} nội bộ`)).toBe('Họp nội bộ');
    }
    expect(sanitizeTrayText('\uFE0F\uFE0F')).toBe('');
    expect(sanitizeTrayText('Họp\uFE0F')).toBe('Họp');
    expect(sanitizeTrayText('❤\uFE0F\uFE0F')).toBe('❤\uFE0F');
  });

  it('never shows an invisible-only title, notice, warning or problem', () => {
    const blank = `${FILLERS.join('')}\uFE0F`;
    const idle = describeTray({ ...baseModel, notice: blank, configProblems: [blank], desktop: { ...baseDesktop, shortcutError: blank } });
    expect(idle.icon).toBe('signed-in');
    expect(idle.tooltip).toBe('Ludy Desktop: Đã đăng nhập (acme)');
    const recording = describeTray({ ...baseModel, capture: { ...baseCapture, phase: 'recording', meetingTitle: blank, warning: blank } });
    expect(recording.tooltip).toBe('Ludy Desktop: Đang ghi âm (00:00)');
  });
});

describe('bounded scans (#11532)', () => {
  it('reads only the start of an oversized text and does not split its last grapheme', () => {
    expect(sanitizeTrayText('a'.repeat(5_000_000)).length).toBeLessThanOrEqual(4_096);
    expect(sanitizeTrayText(`Lỗi ${'x'.repeat(5_000_000)}`, 20)).toBe(`Lỗi ${'x'.repeat(13)}...`);
    expect(sanitizeTrayText(`${'\u200B'.repeat(4_096)}ẩn`)).toBe('');
    expect(sanitizeTrayText(`Lỗi${' '.repeat(5_000)}`)).toBe('Lỗi');
    expect(sanitizeTrayText(`a${'🇻🇳'.repeat(3_000)}`)).toMatch(/^a(?:🇻🇳)+$/u);
  });

  it('reads a bounded number of config problems, each on its own', () => {
    let reads = 0;
    const counted = new Proxy(Array.from({ length: 100_000 }, () => ''), {
      get(target, key, receiver) {
        if (key !== 'length') reads += 1;
        return Reflect.get(target, key, receiver);
      },
    });
    expect(describeTray({ ...baseModel, configProblems: counted }).icon).toBe('signed-in');
    expect(reads).toBeLessThanOrEqual(32);

    const problems = ['', '', 'Sai địa chỉ máy chủ'];
    Object.defineProperty(problems, 0, {
      get() {
        throw new Error('hostile element');
      },
    });
    expect(labels(describeTray({ ...baseModel, configured: false, configProblems: problems }).items)[0]).toBe('Sai địa chỉ máy chủ');
  });
});
