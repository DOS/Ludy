// SPDX-License-Identifier: AGPL-3.0-only
// The capture module's boundary (ADR-0055 section 4 & slice 3, #4516): separates shell lifecycle/auth from platform
// audio capture. Keeps Slice 2's CaptureModule signature intact and adds optional desktop process-target & level events.
export type CaptureSource = 'system-audio' | 'microphone' | 'system-audio-and-microphone';

export interface CapturePiece {
  // 0 for the first piece of a capture.
  sequence: number;
  // Milliseconds since the capture started.
  offsetMs: number;
  mimeType: string;
  data: Uint8Array;
}

export interface CaptureAudioHealth {
  app: 'active' | 'silent' | 'off';
  mic: 'active' | 'silent' | 'missing' | 'off';
}

export interface CaptureStartOptions {
  // Native target process id for Win32 WASAPI per-app loopback.
  targetPid?: number;
  // Only true after the member explicitly confirmed whole-system audio fallback on Win10 < build 20348.
  allowSystemFallback?: boolean;
  onLiveChunk?: (piece: { bytes: Uint8Array; mimeType: string; durationMs: number }) => void;
  onSilentAlert?: (kind: 'silent-loopback' | 'silent-mic') => void;
  onSilentRecovered?: (kind: 'silent-loopback' | 'silent-mic') => void;
  onAudioHealth?: (health: CaptureAudioHealth) => void;
  onMicMissing?: () => void;
  onUnexpectedEnd?: (reason: 'device_lost' | 'unknown') => void;
  signal?: AbortSignal;
}

export interface CaptureModule {
  probe?(source: CaptureSource, meetingKey: string, options?: CaptureStartOptions): Promise<void>;
  start(source: CaptureSource, meetingKey: string, options?: CaptureStartOptions): Promise<void>;
  pause?(): Promise<void> | void;
  resume?(): Promise<void> | void;
  readonly pieces: AsyncIterable<CapturePiece>;
  stop(): Promise<void>;
}

export const CAPTURE_CANCELLED = 'CAPTURE_CANCELLED';

export class CaptureCancelledError extends Error {
  readonly code = CAPTURE_CANCELLED;

  constructor(message = 'Capture start cancelled') {
    super(message);
    this.name = 'CaptureCancelledError';
  }
}

export const PROCESS_LOOPBACK_UNSUPPORTED = 'PROCESS_LOOPBACK_UNSUPPORTED';

export interface ProcessLoopbackUnsupportedOptions {
  messages?: { vi: string; en: string };
  systemFallbackAvailable?: boolean;
}

export class ProcessLoopbackUnsupportedError extends Error {
  readonly code = PROCESS_LOOPBACK_UNSUPPORTED;
  readonly systemFallbackAvailable: boolean;
  readonly messages: { vi: string; en: string } | undefined;

  constructor(options?: ProcessLoopbackUnsupportedOptions) {
    super(
      options?.messages?.vi ??
        'Windows trên máy này chưa hỗ trợ ghi âm riêng từng ứng dụng (cần Windows 10 build 20348+ hoặc Windows 11).',
    );
    this.name = 'ProcessLoopbackUnsupportedError';
    this.systemFallbackAvailable = options?.systemFallbackAvailable ?? true;
    this.messages = options?.messages;
  }
}

export const AUDIO_CAPTURE_PERMISSION_DENIED = 'AUDIO_CAPTURE_PERMISSION_DENIED';

export interface AudioCapturePermissionDeniedOptions {
  messages?: { vi: string; en: string };
  canOpenSettings?: boolean;
}

export class AudioCapturePermissionDeniedError extends Error {
  readonly code = AUDIO_CAPTURE_PERMISSION_DENIED;
  readonly canOpenSettings: boolean;
  readonly messages: { vi: string; en: string } | undefined;

  constructor(options?: AudioCapturePermissionDeniedOptions) {
    super(
      options?.messages?.vi ??
        'Chưa được cấp quyền ghi âm thanh hệ thống trên macOS. Mở Cài đặt hệ thống -> Quyền riêng tư & Bảo mật -> Chỉ ghi âm thanh hệ thống (System Audio Recording Only), bật Ludy Desktop rồi thử lại.',
    );
    this.name = 'AudioCapturePermissionDeniedError';
    this.canOpenSettings = options?.canOpenSettings ?? true;
    this.messages = options?.messages;
  }
}
