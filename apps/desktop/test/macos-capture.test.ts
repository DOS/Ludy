// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for #4701 (ADR-0055 slice 3c): macOS Darwin >= 23.2 (macOS 14.2+) Core Audio version gate,
// `ps -axo pid=,comm=` meeting app detection (Zoom, Microsoft Teams, Zalo, Slack), zero silent fallback,
// Core Audio arming, silent-permission alerts within seconds, mic-only capture, and win32 preservation.
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  createCaptureController,
  MAC_SILENT_LOOPBACK_WARNING_TEXT,
  pillWindowHeight,
  type ConsentWindowViewState,
  type PillViewState,
} from '../src/capture/controller.ts';
import { createDesktopCaptureModule, type ElectronWorkerBridge } from '../src/capture/desktop-capture.ts';
import { AudioCapturePermissionDeniedError, ProcessLoopbackUnsupportedError } from '../src/capture/interface.ts';
import { testBox } from './support/recording-box.ts';
import { createDiskRecordingStore } from '../src/capture/live-sender.ts';
import {
  classifyMacMeetingProcess,
  createExecPs,
  DEFAULT_MAC_PS_MAX_BUFFER_BYTES,
  DEFAULT_MAC_PS_TIMEOUT_MS,
  isMacOsCoreAudioSupported,
  listMacMeetingApps,
  MAC_AUDIO_CAPTURE_SETTINGS_URL,
  MAX_MAC_PID,
  MAX_MAC_PS_MAX_BUFFER_BYTES,
  parseDarwinMajorMinor,
  resolveMacHelperPath,
  selectMacMeetingApps,
} from '../src/capture/macos.ts';
import { listMeetingWindows } from '../src/capture/windows.ts';

function makeBridgeHarness() {
  const readyHandlers = new Set<(res: { ok: boolean; error?: string; micMissing?: boolean }) => void>();
  const stopHandlers = new Set<() => void>();
  const levelHandlers = new Set<(levels: { loopbackRms: number; micRms: number }) => void>();
  const startConfigs: Array<{ source: string; mode: string; liveNotes: boolean }> = [];
  const pcmFrames: ArrayBuffer[] = [];
  let armed = 0;
  let disarmed = 0;

  const bridge: ElectronWorkerBridge = {
    async openWorkerWindow() {
      return {
        webContentsId: 91,
        sendStart: (cfg) => {
          startConfigs.push(cfg);
          queueMicrotask(() => readyHandlers.forEach((cb) => cb({ ok: true })));
        },
        sendStop: () => {
          queueMicrotask(() => stopHandlers.forEach((cb) => cb()));
        },
        sendPcm: (buf) => {
          pcmFrames.push(buf);
        },
        close: () => undefined,
      };
    },
    armSystemFallback: () => {
      armed += 1;
    },
    disarmSystemFallback: () => {
      disarmed += 1;
    },
    onWorkerReady: (cb) => {
      readyHandlers.add(cb);
      return () => readyHandlers.delete(cb);
    },
    onWorkerStopped: (cb) => {
      stopHandlers.add(cb);
      return () => stopHandlers.delete(cb);
    },
    onWorkerChunk: () => () => undefined,
    onWorkerLevels: (cb) => {
      levelHandlers.add(cb);
      return () => levelHandlers.delete(cb);
    },
    onWorkerEnded: () => () => undefined,
  };

  return {
    bridge,
    startConfigs,
    pcmFrames,
    emitLevels: (loopbackRms: number, micRms: number) => levelHandlers.forEach((cb) => cb({ loopbackRms, micRms })),
    counts: () => ({ armed, disarmed }),
  };
}

describe('Darwin version gating for macOS Core Audio loopback', () => {
  it('parses major.minor cleanly and rejects malformed kernel releases', () => {
    expect(parseDarwinMajorMinor('23.1.0')).toEqual({ major: 23, minor: 1 });
    expect(parseDarwinMajorMinor('23.2.0')).toEqual({ major: 23, minor: 2 });
    expect(parseDarwinMajorMinor('24.0.0-arm64')).toEqual({ major: 24, minor: 0 });
    expect(parseDarwinMajorMinor('23.2')).toEqual({ major: 23, minor: 2 });
    expect(parseDarwinMajorMinor('')).toBeNull();
    expect(parseDarwinMajorMinor('23')).toBeNull();
    expect(parseDarwinMajorMinor('invalid')).toBeNull();
  });

  it('requires Darwin >= 23.2 (macOS 14.2+) for Core Audio loopback', () => {
    expect(isMacOsCoreAudioSupported('22.6.0')).toBe(false);
    expect(isMacOsCoreAudioSupported('23.0.0')).toBe(false);
    expect(isMacOsCoreAudioSupported('23.1.0')).toBe(false);
    expect(isMacOsCoreAudioSupported('23.2.0')).toBe(true);
    expect(isMacOsCoreAudioSupported('23.6.0')).toBe(true);
    expect(isMacOsCoreAudioSupported('24.0.0')).toBe(true);
    expect(isMacOsCoreAudioSupported('25.1.0')).toBe(true);
    expect(isMacOsCoreAudioSupported('unknown')).toBe(false);
  });
});

describe('macOS ps meeting app detection', () => {
  it('detects Zoom, Microsoft Teams, Zalo, and Slack, deduplicates PIDs, and ignores helper/unknown processes', async () => {
    const samplePs = [
      '  101 /Applications/zoom.us.app/Contents/MacOS/zoom.us',
      '  101 /Applications/zoom.us.app/Contents/MacOS/zoom.us',
      '  102 /Applications/zoom.us.app/Contents/Frameworks/CptHost.app/Contents/MacOS/CptHost',
      '  201 /Applications/Microsoft Teams.app/Contents/MacOS/MSTeams',
      '  202 /Applications/Microsoft Teams.app/Contents/Frameworks/Microsoft Teams Helper (GPU).app/Contents/MacOS/Microsoft Teams Helper (GPU)',
      '  301 /Applications/Zalo.app/Contents/MacOS/Zalo',
      '  302 /Applications/Zalo.app/Contents/Frameworks/Zalo Helper.app/Contents/MacOS/Zalo Helper',
      '  401 /Applications/Slack.app/Contents/MacOS/Slack',
      '  402 /Applications/Slack.app/Contents/Frameworks/Slack Helper (Renderer).app/Contents/MacOS/Slack Helper (Renderer)',
      '  501 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '    0 /Applications/Slack.app/Contents/MacOS/Slack',
    ].join('\n');

    expect(classifyMacMeetingProcess(102, '/Applications/zoom.us.app/Contents/Frameworks/CptHost.app/Contents/MacOS/CptHost')).toBeNull();
    expect(classifyMacMeetingProcess(-1, '/Applications/Slack.app/Contents/MacOS/Slack')).toBeNull();
    expect(classifyMacMeetingProcess(901, '/usr/local/bin/constructor')).toBeNull();
    expect(classifyMacMeetingProcess(902, '__proto__')).toBeNull();
    expect(classifyMacMeetingProcess(903, '/Applications/toString')).toBeNull();
    expect(selectMacMeetingApps('  901 /usr/local/bin/constructor\n  902 __proto__\n  903 toString')).toEqual([]);

    let seenPsArgs: { file: string; args: readonly string[] } | null = null;
    const apps = await listMacMeetingApps({
      execPs: async (file, args) => {
        seenPsArgs = { file, args };
        return { stdout: samplePs };
      },
    });

    expect(seenPsArgs).toEqual({ file: 'ps', args: ['-axo', 'pid=,comm='] });
    expect(apps).toEqual([
      { hwnd: 'mac:101', pid: 101, client: 'zoom', appName: 'Zoom', title: 'Zoom' },
      { hwnd: 'mac:201', pid: 201, client: 'teams', appName: 'Microsoft Teams', title: 'Microsoft Teams' },
      { hwnd: 'mac:301', pid: 301, client: 'zalo', appName: 'Zalo', title: 'Zalo' },
      { hwnd: 'mac:401', pid: 401, client: 'slack', appName: 'Slack', title: 'Slack' },
    ]);
    expect(selectMacMeetingApps('  99 /Applications/Microsoft Teams classic.app/Contents/MacOS/Teams')).toEqual([
      { hwnd: 'mac:99', pid: 99, client: 'teams', appName: 'Microsoft Teams', title: 'Microsoft Teams' },
    ]);
  });

  it('returns an empty list on ps error and wires listMeetingWindows cleanly on darwin vs win32', async () => {
    expect(await listMacMeetingApps({ execPs: async () => { throw new Error('ps unavailable'); } })).toEqual([]);

    const darwinList = await listMeetingWindows({
      platform: 'darwin',
      listMacApps: async () => [{ hwnd: 'mac:77', pid: 77, client: 'zalo', appName: 'Zalo', title: 'Zalo' }],
    });
    expect(darwinList).toEqual([{ hwnd: 'mac:77', pid: 77, client: 'zalo', appName: 'Zalo', title: 'Zalo' }]);

    const winList = await listMeetingWindows({
      platform: 'win32',
      exePath: 'C:\\fake\\helper.exe',
      exec: async () => ({
        code: 0,
        stdout: JSON.stringify([{ hwnd: '0x1', pid: 50, exe: 'Slack.exe', title: 'Huddle' }]),
        stderr: '',
      }),
    });
    expect(winList).toEqual([{ hwnd: '0x1', pid: 50, client: 'slack', appName: 'Slack', title: 'Huddle' }]);
  });

  it('resolves /bin/ps on darwin with bounded maxBuffer and deduplicates same-client processes', async () => {
    const calls: Array<{
      file: string;
      args: readonly string[];
      options: { encoding: 'utf8'; timeout: number; maxBuffer: number };
    }> = [];
    const darwinPs = createExecPs({
      platform: 'darwin',
      execFileImpl: async (file, args, options) => {
        calls.push({ file, args, options });
        return { stdout: '' };
      },
    });
    await darwinPs('ps', ['-axo', 'pid=,comm=']);
    await darwinPs('/custom/ps', ['-axo', 'pid=,comm=']);

    expect(calls[0]).toEqual({
      file: '/bin/ps',
      args: ['-axo', 'pid=,comm='],
      options: {
        encoding: 'utf8',
        timeout: DEFAULT_MAC_PS_TIMEOUT_MS,
        maxBuffer: DEFAULT_MAC_PS_MAX_BUFFER_BYTES,
      },
    });
    expect(DEFAULT_MAC_PS_MAX_BUFFER_BYTES).toBe(4 * 1024 * 1024);
    expect(calls[1]?.file).toBe('/custom/ps');

    const linuxCalls: Array<{ file: string; options: { encoding: 'utf8'; timeout: number; maxBuffer: number } }> = [];
    const linuxPs = createExecPs({
      platform: 'linux',
      timeoutMs: -5,
      maxBufferBytes: Number.NaN,
      execFileImpl: async (file, _args, options) => {
        linuxCalls.push({ file, options });
        return { stdout: '' };
      },
    });
    await linuxPs('ps', ['-axo', 'pid=,comm=']);
    expect(linuxCalls[0]).toEqual({
      file: 'ps',
      options: {
        encoding: 'utf8',
        timeout: DEFAULT_MAC_PS_TIMEOUT_MS,
        maxBuffer: DEFAULT_MAC_PS_MAX_BUFFER_BYTES,
      },
    });

    // Duplicate same-client worker PIDs emit only the first valid main PID per client.
    const dupPs = [
      '  100 /Applications/zoom.us.app/Contents/Frameworks/zoom.us.app/Contents/MacOS/zoom.us',
      '  101 /Applications/zoom.us.app/Contents/MacOS/zoom.us',
      '  109 /Applications/zoom.us.app/Contents/MacOS/zoom.us',
      '  201 /Applications/Microsoft Teams.app/Contents/MacOS/MSTeams',
      '  205 /Applications/Microsoft Teams classic.app/Contents/MacOS/Teams',
      '  301 /Applications/Zalo.app/Contents/MacOS/Zalo',
      '  305 /Applications/Zalo.app/Contents/MacOS/Zalo',
      '    0 /Applications/Slack.app/Contents/MacOS/Slack',
      '  401 /Applications/Slack.app/Contents/MacOS/Slack',
      '  409 /Applications/Slack.app/Contents/MacOS/Slack',
    ].join('\n');
    expect(selectMacMeetingApps(dupPs)).toEqual([
      { hwnd: 'mac:101', pid: 101, client: 'zoom', appName: 'Zoom', title: 'Zoom' },
      { hwnd: 'mac:201', pid: 201, client: 'teams', appName: 'Microsoft Teams', title: 'Microsoft Teams' },
      { hwnd: 'mac:301', pid: 301, client: 'zalo', appName: 'Zalo', title: 'Zalo' },
      { hwnd: 'mac:401', pid: 401, client: 'slack', appName: 'Slack', title: 'Slack' },
    ]);

    // Guards against non-string stdout from execPs or selectMacMeetingApps callers.
    expect(selectMacMeetingApps(null as unknown as string)).toEqual([]);
    expect(
      await listMacMeetingApps({
        execPs: async () => ({ stdout: null as unknown as string }),
      }),
    ).toEqual([]);
    expect(
      await listMacMeetingApps({
        execPs: async () => ({ stdout: Buffer.from('101 /Applications/Slack.app/Contents/MacOS/Slack') as unknown as string }),
      }),
    ).toEqual([]);
    expect(
      await listMacMeetingApps({
        execPs: async () => undefined as unknown as { stdout: string },
      }),
    ).toEqual([]);
  });
});

describe('macOS Core Audio capture gating, silent-permission warning, and win32 preservation', () => {
  it('refuses loopback capture on macOS < 14.2 (Darwin 23.1) even with fallback, while keeping mic-only working', async () => {
    const h = makeBridgeHarness();
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'darwin',
      darwinRelease: '23.1.0',
      bridge: h.bridge,
    });

    await expect(mod.start('system-audio-and-microphone', '', { targetPid: 101 })).rejects.toBeInstanceOf(
      ProcessLoopbackUnsupportedError,
    );
    await expect(mod.start('system-audio', '', { allowSystemFallback: true })).rejects.toMatchObject({
      code: 'PROCESS_LOOPBACK_UNSUPPORTED',
      systemFallbackAvailable: false,
    });
    expect(h.counts().armed).toBe(0);

    // Microphone-only works cleanly on macOS < 14.2.
    await mod.start('microphone', '');
    expect(h.startConfigs.at(-1)).toEqual({ source: 'microphone', mode: 'mic-only', liveNotes: false });
    expect(h.counts().armed).toBe(0);
    await mod.stop();
  });

  it('refuses per-app capture on macOS 14.2+ without silent fallback when helper is unavailable, then arms Core Audio and surfaces silence-permission alert on system confirmation', async () => {
    const h = makeBridgeHarness();
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'darwin',
      darwinRelease: '23.2.0',
      resolveMacHelperPath: () => null,
      bridge: h.bridge,
    });

    // App selection without explicit whole-system confirmation refuses cleanly (no silent whole-system fallback).
    await expect(mod.start('system-audio-and-microphone', 'https://meet.google.com/abc', { targetPid: 201 })).rejects.toMatchObject({
      code: 'PROCESS_LOOPBACK_UNSUPPORTED',
      systemFallbackAvailable: true,
    });
    expect(h.counts().armed).toBe(0);

    // Without allowSystemFallback on system audio, refuses as well.
    await expect(mod.start('system-audio', '')).rejects.toBeInstanceOf(ProcessLoopbackUnsupportedError);
    expect(h.counts().armed).toBe(0);

    // Explicit whole-system Core Audio capture arms bridge and alerts on silent zero-buffer permission denial within 3.5s (7 ticks).
    const alerts: Array<'silent-loopback' | 'silent-mic'> = [];
    await mod.start('system-audio-and-microphone', '', {
      allowSystemFallback: true,
      onSilentAlert: (kind) => alerts.push(kind),
    });
    expect(h.counts().armed).toBe(1);
    expect(h.startConfigs.at(-1)).toEqual({ source: 'system-audio-and-microphone', mode: 'system-fallback', liveNotes: false });

    for (let i = 0; i < 6; i += 1) {
      h.emitLevels(0, 0.08);
      expect(alerts).toEqual([]);
    }
    h.emitLevels(0, 0.08);
    expect(alerts).toEqual(['silent-loopback']);
    await mod.stop();
  });

  it('prevents controller from showing system-fallback checkbox on macOS < 14.2 and enforces explicit consent on >= 14.2', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-mac-ctrl-'));
    try {
      const views: ConsentWindowViewState[] = [];
      let meetingsCreated = 0;
      const h = makeBridgeHarness();

      const oldMacController = createCaptureController({
        capture: createDesktopCaptureModule({
          isPackaged: false,
          resourcesPath: '',
          platform: 'darwin',
          darwinRelease: '23.1.0',
          bridge: h.bridge,
        }),
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async () => {
          meetingsCreated += 1;
          return new Response(JSON.stringify({ json: { meetingId: 'never' } }), { status: 200 });
        },
        listWindows: async () => [],
        getSession: () => ({ ludyUrl: 'https://ludy.example.vn', token: 'crx_t', uploads: 'direct', meetingsEnabled: true, agendaEnabled: false }),
        onTrayState: () => undefined,
        ui: {
          updateConsentState: (s) => views.push(s),
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const oldOutcome = await oldMacController.startCapture({
        title: 'Mac 14.1 Test',
        consentMethod: 'told_at_start',
        consentAgreed: true,
        noticeLanguage: 'en',
        liveNotes: false,
        source: 'system-audio-and-microphone',
        targetPid: 101,
      });
      expect(oldOutcome.ok).toBe(false);
      expect(oldOutcome.systemFallbackRequired).toBe(false);
      expect(oldOutcome.error).toContain('macOS 14.2');
      expect(views.at(-1)?.systemFallbackRequired).toBe(false);
      expect(meetingsCreated).toBe(0);

      const newViews: ConsentWindowViewState[] = [];
      let createdOnNewMac = 0;
      const newMacHarness = makeBridgeHarness();
      const newMacController = createCaptureController({
        capture: createDesktopCaptureModule({
          isPackaged: false,
          resourcesPath: '',
          platform: 'darwin',
          darwinRelease: '23.2.0',
          resolveMacHelperPath: () => null,
          bridge: newMacHarness.bridge,
        }),
        platform: 'darwin',
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url) => {
          if (String(url).endsWith('/api/rpc/meetings/create')) {
            createdOnNewMac += 1;
            return new Response(JSON.stringify({ json: { meetingId: 'mtg-mac-23-2' } }), { status: 200 });
          }
          return new Response(JSON.stringify({ json: { open: true } }), { status: 200 });
        },
        listWindows: async () => [],
        getSession: () => ({ ludyUrl: 'https://ludy.example.vn', token: 'crx_t', uploads: 'direct', meetingsEnabled: true, agendaEnabled: false }),
        onTrayState: () => undefined,
        ui: {
          updateConsentState: (s) => newViews.push(s),
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const enPrompt = await newMacController.startCapture({
        title: 'Mac 14.2 English Consent',
        consentMethod: 'told_at_start',
        consentAgreed: true,
        noticeLanguage: 'en',
        liveNotes: false,
        source: 'system-audio-and-microphone',
        targetPid: 201,
      });
      expect(enPrompt.ok).toBe(false);
      expect(enPrompt.systemFallbackRequired).toBe(true);
      expect(enPrompt.error).toContain('Core Audio');
      expect(newViews.at(-1)?.systemFallbackRequired).toBe(true);

      const viPrompt = await newMacController.startCapture({
        title: 'Mac 14.2 Vietnamese Consent',
        consentMethod: 'told_at_start',
        consentAgreed: true,
        noticeLanguage: 'vi',
        liveNotes: false,
        source: 'system-audio-and-microphone',
        targetPid: 201,
      });
      expect(viPrompt.ok).toBe(false);
      expect(viPrompt.systemFallbackRequired).toBe(true);
      expect(viPrompt.error).toContain('Core Audio');
      expect(createdOnNewMac).toBe(0);
      expect(newMacHarness.counts().armed).toBe(0);

      const confirmed = await newMacController.startCapture({
        title: 'Mac 14.2 Confirmed System Capture',
        consentMethod: 'told_at_start',
        consentAgreed: true,
        noticeLanguage: 'vi',
        liveNotes: false,
        source: 'system-audio-and-microphone',
        targetPid: 201,
        allowSystemFallback: true,
      });
      expect(confirmed).toEqual({ ok: true, meetingId: 'mtg-mac-23-2' });
      expect(createdOnNewMac).toBe(1);
      expect(newMacHarness.counts().armed).toBe(1);
      await newMacController.stopCapture('user');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps win32 WASAPI per-app loopback path completely intact', async () => {
    const h = makeBridgeHarness();
    let spawnedArgs: readonly string[] = [];
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'win32',
      bridge: h.bridge,
      resolveHelperPath: () => 'C:\\fake\\ludy-wasapi-loopback.exe',
      spawnHelper: (_exe, args) => {
        spawnedArgs = args;
        const ee = new EventEmitter() as EventEmitter & {
          stdin: PassThrough;
          stdout: PassThrough;
          stderr: PassThrough;
          kill(): boolean;
        };
        ee.stdin = new PassThrough();
        ee.stdout = new PassThrough();
        ee.stderr = new PassThrough();
        ee.kill = () => {
          ee.emit('exit', 0);
          return true;
        };
        queueMicrotask(() => ee.stderr.write('WASAPI_READY\n'));
        return ee as unknown as ChildProcessWithoutNullStreams;
      },
    });

    await mod.start('system-audio-and-microphone', '', { targetPid: 4242 });
    expect(spawnedArgs).toEqual(['--pid', '4242']);
    expect(h.counts().armed).toBe(0);
    expect(h.startConfigs.at(-1)).toEqual({ source: 'system-audio-and-microphone', mode: 'wasapi', liveNotes: false });
    await mod.stop();
  });

  it('requests macOS microphone permission cleanly before worker launch and blocks mic-only when denied', async () => {
    const h = makeBridgeHarness();
    let micChecks = 0;
    let allowMic = false;
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'darwin',
      darwinRelease: '23.2.0',
      bridge: h.bridge,
      requestMicPermission: async () => {
        micChecks += 1;
        return allowMic;
      },
    });

    await expect(mod.start('microphone', '')).rejects.toThrow(/MICROPHONE_UNAVAILABLE/);
    expect(micChecks).toBe(1);

    await mod.start('system-audio-and-microphone', '', { allowSystemFallback: true });
    expect(micChecks).toBe(2);
    await mod.stop();

    allowMic = true;
    await mod.start('microphone', '');
    expect(micChecks).toBe(3);
    await mod.stop();

    await mod.start('system-audio', '', { allowSystemFallback: true });
    expect(micChecks).toBe(3);
    await mod.stop();
  });

  it('cancels pending macOS capture when cancelConsent() runs during mic permission prompt', async () => {
    const h = makeBridgeHarness();
    let resolveMicPrompt: (allowed: boolean) => void = () => undefined;
    let notifyMicPromptOpened: () => void = () => undefined;
    const micPromptOpened = new Promise<void>((resolve) => {
      notifyMicPromptOpened = resolve;
    });
    const mod = createDesktopCaptureModule({
      isPackaged: false,
      resourcesPath: '',
      platform: 'darwin',
      darwinRelease: '23.2.0',
      bridge: h.bridge,
      requestMicPermission: () =>
        new Promise<boolean>((resolve) => {
          resolveMicPrompt = resolve;
          notifyMicPromptOpened();
        }),
    });

    const tempDir = await mkdtemp(join(tmpdir(), 'ludy-mac-cancel-'));
    try {
      const store = createDiskRecordingStore(tempDir, testBox());
      const pillShown: unknown[] = [];
      const consentClosed: number[] = [];
      const trayStates: Array<Record<string, unknown>> = [];
      let createMeetingCalls = 0;
      const cleanupCalls: Array<{ url: string; body: unknown }> = [];

      const controller = createCaptureController({
        capture: mod,
        recordingStore: store,
        listWindows: async () => [],
        getSession: () => ({
          ludyUrl: 'https://app.example.vn',
          token: 'tok',
          meetingsEnabled: true,
          agendaEnabled: false,
          uploads: 'direct',
        }),
        onTrayState: (patch) => trayStates.push(patch as Record<string, unknown>),
        ui: {
          updateConsentState: () => undefined,
          closeConsent: () => consentClosed.push(1),
          showPill: (v) => pillShown.push(v),
          updatePill: () => undefined,
          hidePill: () => undefined,
        },
        fetch: async (url, init) => {
          const u = String(url);
          if (u.endsWith('/api/rpc/meetings/create')) {
            createMeetingCalls += 1;
            return new Response(JSON.stringify({ json: { meetingId: 'm-cancelled' } }), { status: 200 });
          }
          cleanupCalls.push({ url: u, body: init?.body ? JSON.parse(String(init.body)) : null });
          return new Response(JSON.stringify({ json: { open: true } }), { status: 200 });
        },
      });

      await controller.openConsent();
      const pendingStart = controller.startCapture({
        title: 'Weekly sync',
        consentMethod: 'told_at_start',
        consentAgreed: true,
        source: 'system-audio-and-microphone',
        allowSystemFallback: true,
        liveNotes: false,
        noticeLanguage: 'vi',
      });

      await micPromptOpened;
      expect(controller.phase()).toBe('preparing');

      controller.cancelConsent();
      expect(controller.phase()).toBe('idle');
      expect(consentClosed).toHaveLength(1);

      const startResult = await pendingStart;
      expect(startResult.ok).toBe(false);

      // Even if user later grants macOS mic permission in System Settings, worker/meeting/pill must NEVER start
      resolveMicPrompt(true);
      await Promise.resolve();
      await Promise.resolve();

      expect(h.startConfigs).toHaveLength(0);
      expect(createMeetingCalls).toBe(1);
      expect(cleanupCalls.some((c) => c.url.endsWith('/api/rpc/meetings/captureHeartbeat') && JSON.stringify(c.body).includes('"end":true'))).toBe(true);
      expect(cleanupCalls.some((c) => c.url.endsWith('/api/rpc/meetings/recordingStopped'))).toBe(true);
      expect(pillShown).toHaveLength(0);
      expect(h.counts().disarmed).toBe(h.counts().armed);
      expect(controller.phase()).toBe('idle');
      expect(trayStates.at(-1)?.phase).toBe('idle');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('macOS 14.2+ native per-app Core Audio Process Tap (#8094)', () => {
  function makeMockHelperProcess() {
    const ee = new EventEmitter() as EventEmitter & {
      stdin: PassThrough;
      stdout: PassThrough;
      stderr: PassThrough;
      exitCode: number | null;
      killed: boolean;
      kill(): boolean;
    };
    ee.stdin = new PassThrough();
    ee.stdout = new PassThrough();
    ee.stderr = new PassThrough();
    ee.exitCode = null;
    ee.killed = false;
    ee.kill = () => {
      ee.killed = true;
      if (ee.exitCode === null) ee.exitCode = 0;
      ee.emit('exit', 0);
      ee.emit('close', 0);
      return true;
    };
    return ee;
  }

  it('resolves packaged and dev helper paths on darwin only, failing closed in packaged mode', () => {
    expect(resolveMacHelperPath({ platform: 'win32', isPackaged: true, resourcesPath: '/Applications/Ludy.app/Contents/Resources' })).toBeNull();
    const packagedPath = join('/Applications/Ludy Desktop.app/Contents/Resources', 'app.asar.unpacked', 'bin', 'ludy-coreaudio-tap');
    expect(
      resolveMacHelperPath({
        platform: 'darwin',
        isPackaged: true,
        resourcesPath: '/Applications/Ludy Desktop.app/Contents/Resources',
        exists: (p) => p === packagedPath,
      }),
    ).toBe(packagedPath);
    // Packaged mode must fail closed and never fall back to dev relative paths outside app.asar.unpacked.
    expect(
      resolveMacHelperPath({
        platform: 'darwin',
        isPackaged: true,
        resourcesPath: '/Applications/Ludy Desktop.app/Contents/Resources',
        exists: (p) => p !== packagedPath,
      }),
    ).toBeNull();
    expect(
      resolveMacHelperPath({
        platform: 'darwin',
        isPackaged: true,
        resourcesPath: '',
        exists: () => true,
      }),
    ).toBeNull();
    // Dev mode resolves apps/desktop/out/native/darwin-<arch>/ludy-coreaudio-tap cleanly.
    const devHit = resolveMacHelperPath({
      platform: 'darwin',
      isPackaged: false,
      arch: 'arm64',
      exists: (p) => p.replace(/\\/g, '/').endsWith('/apps/desktop/out/native/darwin-arm64/ludy-coreaudio-tap'),
    });
    expect(devHit?.replace(/\\/g, '/')).toMatch(/\/apps\/desktop\/out\/native\/darwin-arm64\/ludy-coreaudio-tap$/);
    expect(MAC_AUDIO_CAPTURE_SETTINGS_URL).toBe('x-apple.systempreferences:com.apple.preference.security?Privacy_AudioCapture');
  });

  it('probes via --probe-pid, starts per-app Core Audio tap in mode coreaudio, streams PCM frames, and ends cleanly on mid-capture exit', async () => {
    const h = makeBridgeHarness();
    const spawned: Array<{ exe: string; args: readonly string[] }> = [];
    let activeProc: ReturnType<typeof makeMockHelperProcess> | null = null;

    const mod = createDesktopCaptureModule({
      isPackaged: true,
      resourcesPath: '/Applications/Ludy Desktop.app/Contents/Resources',
      platform: 'darwin',
      darwinRelease: '23.2.0',
      resolveMacHelperPath: () => '/Applications/Ludy Desktop.app/Contents/Resources/app.asar.unpacked/bin/ludy-coreaudio-tap',
      bridge: h.bridge,
      spawnHelper: (exe, args) => {
        spawned.push({ exe, args });
        const proc = makeMockHelperProcess();
        activeProc = proc;
        if (args[0] === '--probe-pid') {
          queueMicrotask(() => {
            proc.exitCode = 0;
            proc.emit('exit', 0);
            proc.emit('close', 0);
          });
        } else {
          queueMicrotask(() => proc.stderr.write('COREAUDIO_READY\n'));
        }
        return proc as unknown as ChildProcessWithoutNullStreams;
      },
    });

    await mod.probe!('system-audio-and-microphone', '', { targetPid: 301 });
    expect(spawned[0]?.args).toEqual(['--probe-pid', '301']);

    const unexpectedEnds: string[] = [];
    await mod.start('system-audio-and-microphone', '', {
      targetPid: 301,
      onUnexpectedEnd: (reason) => unexpectedEnds.push(reason),
    });
    expect(spawned[1]?.args).toEqual(['--pid', '301']);
    expect(h.counts().armed).toBe(0);
    expect(h.startConfigs.at(-1)).toEqual({ source: 'system-audio-and-microphone', mode: 'coreaudio', liveNotes: false });

    // Pipe 16 bytes (4 stereo Int16 frames) split across uneven chunks to verify frame alignment.
    activeProc!.stdout.write(Buffer.alloc(6, 1));
    activeProc!.stdout.write(Buffer.alloc(10, 2));
    expect(h.pcmFrames.reduce((sum, b) => sum + b.byteLength, 0)).toBe(16);

    // Unexpected helper exit mid-capture surfaces onUnexpectedEnd.
    activeProc!.exitCode = 1;
    activeProc!.emit('exit', 1);
    activeProc!.emit('close', 1);
    expect(unexpectedEnds).toEqual(['unknown']);

    await mod.stop();
  });

  it('surfaces AudioCapturePermissionDeniedError on exit 43 without creating a server meeting and exposes macOS System Settings action', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-mac-perm-'));
    try {
      const views: ConsentWindowViewState[] = [];
      let meetingsCreated = 0;
      const h = makeBridgeHarness();

      const mod = createDesktopCaptureModule({
        isPackaged: true,
        resourcesPath: '/Applications/Ludy Desktop.app/Contents/Resources',
        platform: 'darwin',
        darwinRelease: '24.0.0',
        resolveMacHelperPath: () => '/fake/ludy-coreaudio-tap',
        bridge: h.bridge,
        spawnHelper: () => {
          const proc = makeMockHelperProcess();
          queueMicrotask(() => {
            proc.stderr.write('AUDIO_CAPTURE_PERMISSION_DENIED:1\n');
            proc.exitCode = 43;
            proc.emit('exit', 43);
            proc.emit('close', 43);
          });
          return proc as unknown as ChildProcessWithoutNullStreams;
        },
      });

      await expect(mod.probe!('system-audio-and-microphone', '', { targetPid: 401 })).rejects.toBeInstanceOf(
        AudioCapturePermissionDeniedError,
      );

      const controller = createCaptureController({
        capture: mod,
        platform: 'darwin',
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async () => {
          meetingsCreated += 1;
          return new Response(JSON.stringify({ json: { meetingId: 'never' } }), { status: 200 });
        },
        listWindows: async () => [],
        getSession: () => ({ ludyUrl: 'https://ludy.example.vn', token: 'crx_t', uploads: 'direct', meetingsEnabled: true, agendaEnabled: false }),
        onTrayState: () => undefined,
        ui: {
          updateConsentState: (s) => views.push(s),
          showPill: () => undefined,
          updatePill: () => undefined,
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const outcome = await controller.startCapture({
        title: 'Zalo call',
        consentMethod: 'told_at_start',
        consentAgreed: true,
        noticeLanguage: 'vi',
        liveNotes: false,
        source: 'system-audio-and-microphone',
        targetPid: 401,
      });
      expect(outcome.ok).toBe(false);
      expect(outcome.macAudioSettingsAvailable).toBe(true);
      expect(outcome.systemFallbackRequired).toBeUndefined();
      expect(outcome.error).toContain('System Audio Recording Only');
      expect(views.at(-1)?.macAudioSettingsAvailable).toBe(true);
      expect(views.at(-1)?.systemFallbackRequired).toBe(false);
      expect(meetingsCreated).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('surfaces Sequoia silent-loopback guidance and settings button on the macOS pill', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ludy-mac-pill-'));
    try {
      const pillUpdates: PillViewState[] = [];
      const h = makeBridgeHarness();
      const mod = createDesktopCaptureModule({
        isPackaged: true,
        resourcesPath: '/Applications/Ludy Desktop.app/Contents/Resources',
        platform: 'darwin',
        darwinRelease: '24.0.0',
        resolveMacHelperPath: () => '/fake/ludy-coreaudio-tap',
        bridge: h.bridge,
        spawnHelper: (_exe, args) => {
          const proc = makeMockHelperProcess();
          if (args[0] === '--probe-pid') {
            queueMicrotask(() => {
              proc.exitCode = 0;
              proc.emit('exit', 0);
              proc.emit('close', 0);
            });
          } else {
            queueMicrotask(() => proc.stderr.write('COREAUDIO_READY\n'));
          }
          return proc as unknown as ChildProcessWithoutNullStreams;
        },
      });

      const controller = createCaptureController({
        capture: mod,
        platform: 'darwin',
        recordingStore: createDiskRecordingStore(root, testBox()),
        fetch: async (url) => {
          if (String(url).endsWith('/api/rpc/meetings/create')) {
            return new Response(JSON.stringify({ json: { meetingId: 'mtg-mac-tap' } }), { status: 200 });
          }
          return new Response(JSON.stringify({ json: { open: true } }), { status: 200 });
        },
        listWindows: async () => [],
        getSession: () => ({ ludyUrl: 'https://ludy.example.vn', token: 'crx_t', uploads: 'direct', meetingsEnabled: true, agendaEnabled: false }),
        onTrayState: () => undefined,
        ui: {
          updateConsentState: () => undefined,
          showPill: (s) => pillUpdates.push(s),
          updatePill: (s) => pillUpdates.push(s),
          hidePill: () => undefined,
          closeConsent: () => undefined,
        },
      });

      const started = await controller.startCapture({
        title: 'Slack huddle',
        consentMethod: 'told_at_start',
        consentAgreed: true,
        noticeLanguage: 'vi',
        liveNotes: false,
        source: 'system-audio-and-microphone',
        targetPid: 501,
      });
      expect(started).toEqual({ ok: true, meetingId: 'mtg-mac-tap' });

      for (let i = 0; i < 7; i += 1) {
        h.emitLevels(0, 0.1);
      }
      const latestPill = pillUpdates.at(-1);
      expect(latestPill?.warning).toBe(MAC_SILENT_LOOPBACK_WARNING_TEXT);
      expect(latestPill?.macAudioSettingsAvailable).toBe(true);
      expect(latestPill?.audioHealth).toEqual({ app: 'silent', mic: 'active' });
      expect(pillWindowHeight(latestPill!)).toBe(68 + 28 + 64 + 64);

      // Loopback audio resumes: warning & macOS settings CTA auto-clear within 1 tick and pill shrinks back.
      h.emitLevels(0.1, 0.1);
      const recoveredPill = pillUpdates.at(-1);
      expect(recoveredPill?.warning).toBeNull();
      expect(recoveredPill?.macAudioSettingsAvailable).toBeUndefined();
      expect(recoveredPill?.audioHealth).toEqual({ app: 'active', mic: 'active' });
      expect(pillWindowHeight(recoveredPill!)).toBe(68 + 28);

      await controller.stopCapture('user');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('macOS capture hardening (#10600)', () => {
  it('fails closed in resolveMacHelperPath on invalid resourcesPath, null options, and throwing exists checks', () => {
    const existsCalls: string[] = [];
    const trackingExists = (p: string) => {
      existsCalls.push(p);
      return true;
    };

    // Non-object / null options never throw.
    expect(() => resolveMacHelperPath(null as unknown as undefined)).not.toThrow();
    expect(() => resolveMacHelperPath('invalid' as unknown as undefined)).not.toThrow();

    // Packaged mode rejects relative, whitespace-only, non-string, NUL-byte, and traversal paths without calling exists.
    const badPackagedPaths: unknown[] = [
      '',
      '   ',
      null,
      undefined,
      123,
      'relative/Resources',
      './Resources',
      '../Resources',
      '/Applications/Ludy.app/Contents/Resources/../../evil',
      '/Applications/Ludy.app/Contents/../Resources',
      '/Applications/Ludy.app/Contents/Resources/..',
      '/Applications/Ludy.app\0/Contents/Resources',
      '/Applications/Ludy.app/Contents/Resources\0',
      '/Applications/Ludy.app/Contents\n/Resources',
    ];
    for (const resourcesPath of badPackagedPaths) {
      expect(
        resolveMacHelperPath({
          platform: 'darwin',
          isPackaged: true,
          resourcesPath: resourcesPath as string,
          exists: trackingExists,
        }),
      ).toBeNull();
    }
    expect(existsCalls).toEqual([]);

    // Segment containing ".." inside a directory name (not a traversal segment) is still accepted.
    const dottedDir = '/Applications/Ludy..App/Contents/Resources';
    const expectedDottedPath = join(dottedDir, 'app.asar.unpacked', 'bin', 'ludy-coreaudio-tap');
    expect(
      resolveMacHelperPath({
        platform: 'darwin',
        isPackaged: true,
        resourcesPath: `  ${dottedDir}  `,
        exists: (p) => p === expectedDottedPath,
      }),
    ).toBe(expectedDottedPath);

    // Non-function exists callback fails closed.
    expect(
      resolveMacHelperPath({
        platform: 'darwin',
        isPackaged: true,
        resourcesPath: '/Applications/Ludy.app/Contents/Resources',
        exists: 'bad' as unknown as (path: string) => boolean,
      }),
    ).toBeNull();

    // Packaged mode returns null when exists throws EACCES / ENOTDIR.
    expect(
      resolveMacHelperPath({
        platform: 'darwin',
        isPackaged: true,
        resourcesPath: '/Applications/Ludy.app/Contents/Resources',
        exists: () => {
          const err = new Error('permission denied') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        },
      }),
    ).toBeNull();

    // Dev mode skips candidates where exists throws and resolves the next valid candidate.
    let devAttempt = 0;
    const devResolved = resolveMacHelperPath({
      platform: 'darwin',
      isPackaged: false,
      arch: 'arm64',
      exists: (p) => {
        devAttempt += 1;
        if (devAttempt === 1) {
          const err = new Error('not a directory') as NodeJS.ErrnoException;
          err.code = 'ENOTDIR';
          throw err;
        }
        return p.replace(/\\/g, '/').endsWith('/apps/desktop/out/native/darwin-arm64/ludy-coreaudio-tap');
      },
    });
    expect(devResolved?.replace(/\\/g, '/')).toMatch(/\/apps\/desktop\/out\/native\/darwin-arm64\/ludy-coreaudio-tap$/);

    // Dev mode returns null cleanly if every candidate throws.
    expect(
      resolveMacHelperPath({
        platform: 'darwin',
        isPackaged: false,
        arch: 'x64',
        exists: () => {
          throw new Error('EACCES');
        },
      }),
    ).toBeNull();
  });

  it('guards parseDarwinMajorMinor and isMacOsCoreAudioSupported against non-strings, trailing delimiters, and 32-bit overflow', () => {
    expect(parseDarwinMajorMinor(null as unknown as string)).toBeNull();
    expect(parseDarwinMajorMinor(undefined as unknown as string)).toBeNull();
    expect(parseDarwinMajorMinor(24 as unknown as string)).toBeNull();
    expect(parseDarwinMajorMinor({} as unknown as string)).toBeNull();
    expect(isMacOsCoreAudioSupported(null as unknown as string)).toBe(false);
    expect(isMacOsCoreAudioSupported(undefined as unknown as string)).toBe(false);

    // Reject trailing bare delimiters and malformed suffixes.
    for (const malformed of [
      '23.2.',
      '23.2-',
      '23.2.0.',
      '23.2.0-',
      '23.2.0-arm64-',
      '23.2.0-arm64.',
      '23.2..0',
      '23.2.-arm64',
      '23.2.foo',
      '2147483648.0.0',
      '23.2147483648.0',
      '99999999999999999999.2.0',
    ]) {
      expect(parseDarwinMajorMinor(malformed)).toBeNull();
      expect(isMacOsCoreAudioSupported(malformed)).toBe(false);
    }

    // Accept valid multi-segment, prerelease, and max int32 versions.
    expect(parseDarwinMajorMinor('23.2.0-beta.1')).toEqual({ major: 23, minor: 2 });
    expect(parseDarwinMajorMinor('24.0.0.1')).toEqual({ major: 24, minor: 0 });
    expect(parseDarwinMajorMinor('2147483647.2147483647')).toEqual({ major: 2_147_483_647, minor: 2_147_483_647 });
    expect(isMacOsCoreAudioSupported('23.2.0-beta.1')).toBe(true);
  });

  it('enforces 32-bit pid_t bounds, rejects control chars, and excludes macOS helper sub-bundles case-insensitively', () => {
    expect(MAX_MAC_PID).toBe(2_147_483_647);
    expect(classifyMacMeetingProcess(MAX_MAC_PID, '/Applications/Zalo.app/Contents/MacOS/Zalo')).toEqual({
      hwnd: `mac:${MAX_MAC_PID}`,
      pid: MAX_MAC_PID,
      client: 'zalo',
      appName: 'Zalo',
      title: 'Zalo',
    });

    // Overflowing and non-integer PIDs fail closed.
    expect(classifyMacMeetingProcess(MAX_MAC_PID + 1, '/Applications/Zalo.app/Contents/MacOS/Zalo')).toBeNull();
    expect(classifyMacMeetingProcess(Number.MAX_SAFE_INTEGER, '/Applications/Zalo.app/Contents/MacOS/Zalo')).toBeNull();
    expect(classifyMacMeetingProcess(1.5, '/Applications/Zalo.app/Contents/MacOS/Zalo')).toBeNull();
    expect(classifyMacMeetingProcess(Number.NaN, '/Applications/Zalo.app/Contents/MacOS/Zalo')).toBeNull();
    expect(classifyMacMeetingProcess(Number.POSITIVE_INFINITY, '/Applications/Zalo.app/Contents/MacOS/Zalo')).toBeNull();

    // Non-string comm and ASCII control / NUL characters fail closed.
    expect(classifyMacMeetingProcess(101, null as unknown as string)).toBeNull();
    expect(classifyMacMeetingProcess(101, undefined as unknown as string)).toBeNull();
    expect(classifyMacMeetingProcess(101, 123 as unknown as string)).toBeNull();
    expect(classifyMacMeetingProcess(101, '/Applications/Zalo.app/Contents/MacOS/Zalo\0')).toBeNull();
    expect(classifyMacMeetingProcess(101, '/Applications/Zalo.app/Contents/MacOS/Zalo\n')).toBeNull();
    expect(classifyMacMeetingProcess(101, '/Applications/Zalo.app/Contents/MacOS/Zalo\t')).toBeNull();
    expect(classifyMacMeetingProcess(101, '/Applications/Zalo.app/Contents/MacOS/Zalo\x1b')).toBeNull();
    expect(classifyMacMeetingProcess(101, '/Applications/Zalo.app/Contents/MacOS/Zalo\x7f')).toBeNull();

    // Case-insensitive helper/renderer/XPC/plugin/login-item exclusions.
    for (const helperPath of [
      '/Applications/Zalo.app/CONTENTS/FRAMEWORKS/Zalo.app/Contents/MacOS/Zalo',
      '/Applications/Slack.app/Contents/Helpers/Slack',
      '/Applications/Slack.app/CONTENTS/HELPERS/Slack.app/Contents/MacOS/Slack',
      '/Applications/Microsoft Teams.app/Contents/XPCServices/MSTeams.xpc/Contents/MacOS/MSTeams',
      '/Applications/zoom.us.app/Contents/PlugIns/zoom.us',
      '/Applications/Slack.app/Contents/Library/LoginItems/Slack.app/Contents/MacOS/Slack',
      '/Applications/Zalo.app/CONTENTS/LIBRARY/LOGINITEMS/Zalo',
    ]) {
      expect(classifyMacMeetingProcess(500, helperPath)).toBeNull();
    }
  });

  it('prefers .app/Contents/MacOS/ bundle executables over earlier non-bundle binaries while preserving bare-comm fallback', () => {
    const mixedPs = [
      '  2147483648 /Applications/zoom.us.app/Contents/MacOS/zoom.us',
      '  100 /tmp/zalo',
      '  101 /usr/local/bin/slack',
      '  102 /Applications/Zalo.app/CONTENTS/FRAMEWORKS/Zalo.app/Contents/MacOS/Zalo',
      '  200 /Applications/Zalo.app/Contents/MacOS/Zalo',
      '  201 /Applications/Zalo.app/Contents/MacOS/Zalo',
      '  300 /Applications/Slack.APP/CONTENTS/MACOS/Slack',
      '  301 /usr/local/bin/slack',
      '  400 msteams',
    ].join('\n');

    expect(selectMacMeetingApps(mixedPs)).toEqual([
      { hwnd: 'mac:200', pid: 200, client: 'zalo', appName: 'Zalo', title: 'Zalo' },
      { hwnd: 'mac:300', pid: 300, client: 'slack', appName: 'Slack', title: 'Slack' },
      { hwnd: 'mac:400', pid: 400, client: 'teams', appName: 'Microsoft Teams', title: 'Microsoft Teams' },
    ]);

    // When no .app/Contents/MacOS/ bundle exists, deterministic first bare/non-bundle match is preserved.
    const bareOnlyPs = [
      '  150 zalo',
      '  151 /tmp/zalo',
      '  160 /usr/local/bin/slack',
      '  161 slack',
    ].join('\n');
    expect(selectMacMeetingApps(bareOnlyPs)).toEqual([
      { hwnd: 'mac:150', pid: 150, client: 'zalo', appName: 'Zalo', title: 'Zalo' },
      { hwnd: 'mac:160', pid: 160, client: 'slack', appName: 'Slack', title: 'Slack' },
    ]);

    // Spoofed/relative/nested ".app/Contents/MacOS/" paths do not shadow a real app bundle executable.
    const spoofedBundlePs = [
      '  170 /tmp/.app/Contents/MacOS/Zalo',
      '  171 Zalo.app/Contents/MacOS/Zalo',
      '  172 /Applications/Zalo.app/Contents/MacOS/sub/Zalo',
      '  173 /Applications/Zalo.app/Contents/MacOS/Zalo',
    ].join('\n');
    expect(selectMacMeetingApps(spoofedBundlePs)).toEqual([
      { hwnd: 'mac:173', pid: 173, client: 'zalo', appName: 'Zalo', title: 'Zalo' },
    ]);
  });

  it('caps createExecPs maxBufferBytes and guards createExecPs and listMacMeetingApps on non-object options and non-darwin defaults', async () => {
    expect(MAX_MAC_PS_MAX_BUFFER_BYTES).toBe(16 * 1024 * 1024);

    const seenOpts: Array<{ encoding: 'utf8'; timeout: number; maxBuffer: number }> = [];
    const cappedPs = createExecPs({
      platform: 'darwin',
      timeoutMs: 1e15,
      maxBufferBytes: 1e15,
      execFileImpl: async (_file, _args, opts) => {
        seenOpts.push(opts);
        return { stdout: '' };
      },
    });
    await cappedPs('ps', ['-axo', 'pid=,comm=']);
    expect(seenOpts[0]).toEqual({
      encoding: 'utf8',
      timeout: 2_147_483_647,
      maxBuffer: MAX_MAC_PS_MAX_BUFFER_BYTES,
    });

    // Non-object options never throw in createExecPs or listMacMeetingApps.
    expect(() => createExecPs(null as unknown as undefined)).not.toThrow();
    expect(() => createExecPs('invalid' as unknown as undefined)).not.toThrow();
    expect(Array.isArray(await listMacMeetingApps(null as unknown as undefined))).toBe(true);
    expect(Array.isArray(await listMacMeetingApps('invalid' as unknown as undefined))).toBe(true);

    // Without injected execPs, non-darwin platforms short-circuit immediately to [].
    expect(await listMacMeetingApps({ platform: 'linux' })).toEqual([]);
    expect(await listMacMeetingApps({ platform: 'win32' })).toEqual([]);
    expect(await listMacMeetingApps({ execPs: 'invalid' as unknown as never, platform: 'darwin' })).toEqual([]);

    // Injected execPs still runs on non-darwin platforms (e.g. Linux CI).
    let injectedCalls = 0;
    const fromInjected = await listMacMeetingApps({
      platform: 'linux',
      execPs: async () => {
        injectedCalls += 1;
        return { stdout: '  42 /Applications/Zalo.app/Contents/MacOS/Zalo' };
      },
    });
    expect(injectedCalls).toBe(1);
    expect(fromInjected).toEqual([{ hwnd: 'mac:42', pid: 42, client: 'zalo', appName: 'Zalo', title: 'Zalo' }]);
  });
});
