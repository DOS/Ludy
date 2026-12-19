// SPDX-License-Identifier: AGPL-3.0-only
// Injectable QR scanner port and rotating/static attendance QR payload parser (issue #10097).
// Zero new npm dependencies: probes an optional native scanner bridge only on explicit tap,
// degrading gracefully to 'unavailable' so users can fall back to manual QR token entry.

export const QR_SCAN_TIMEOUT_MS = 30_000;
export const QR_TOKEN_MAX_LENGTH = 512;
export const ROTATING_QR_PREFIX = 'lqr1.';

export type QrScanResult =
  | { status: 'ok'; rawValue: string }
  | { status: 'cancelled' }
  | { status: 'permission-denied' }
  | { status: 'unavailable' }
  | { status: 'error' };

export interface QrScannerPort {
  isAvailable(): Promise<boolean>;
  scanQrOnce(): Promise<QrScanResult>;
}

/**
 * Minimal structural interface for an optional native QR scanner bridge.
 * Matches custom native/Expo bridge modules without taking a hard package dependency.
 */
export interface QrScannerNativeModule {
  requestCameraPermissionsAsync?: () => Promise<{ status?: string; granted?: boolean }>;
  isAvailableAsync?: () => Promise<boolean>;
  scanQrCodeAsync?: () => Promise<{
    status?: string;
    data?: string | null;
    rawValue?: string | null;
    cancelled?: boolean;
  }>;
}

export interface CreateQrScannerPortOptions {
  loadModule?: () => Promise<QrScannerNativeModule | null>;
  timeoutMs?: number;
}

function hasControlChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasWhitespace(raw: string): boolean {
  return /\s/.test(raw);
}

/**
 * Returns true when a cleaned attendance QR token uses the Stage 38B HMAC-SHA256 rotating format.
 */
export function isRotatingQrToken(token: string | null | undefined): boolean {
  if (typeof token !== 'string') return false;
  return token.trim().startsWith(ROTATING_QR_PREFIX);
}

function isWellFormedRotatingToken(token: string): boolean {
  if (!token.startsWith(ROTATING_QR_PREFIX)) return false;
  if (token.length > QR_TOKEN_MAX_LENGTH || hasControlChar(token) || hasWhitespace(token)) {
    return false;
  }
  const parts = token.split('.');
  // Expected: lqr1.<id/location>.<step>.<mac> (at least 4 non-empty URL-safe segments).
  if (parts.length < 4) return false;
  return parts.every((part) => part.length > 0 && /^[A-Za-z0-9_-]+$/.test(part));
}

function extractTokenFromParamString(rawParams: string): string | null {
  const cleaned = rawParams.replace(/^[?#]/, '').trim();
  if (!cleaned) return null;
  if (cleaned.startsWith(ROTATING_QR_PREFIX)) {
    return cleaned;
  }
  const params = new URLSearchParams(cleaned);
  for (const key of ['qr', 'qrToken', 'token']) {
    const candidate = params.get(key);
    if (candidate && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return null;
}

export type ExtractedAttendanceQrToken =
  | { ok: true; token: string; mode: 'rotating' | 'static' }
  | { ok: false; reason: 'empty' | 'invalid-format' | 'too-long' };

/**
 * Extracts a clean attendance QR token from a raw scanned payload or pasted link:
 * - Raw rotating token: `lqr1.<...>`
 * - Fragment / deep-link payload: `https://.../hr/my#qr=lqr1...` or `#qr=lqr1...`
 * - Query payload: `https://.../hr/my?qr=lqr1...` or `?qrToken=...`
 * - Legacy static branch QR token (opaque single-token string without whitespace or URL scheme)
 */
export function extractAttendanceQrToken(
  rawInput: string | null | undefined,
): ExtractedAttendanceQrToken {
  if (typeof rawInput !== 'string') {
    return { ok: false, reason: 'empty' };
  }
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, reason: 'empty' };
  }
  if (hasControlChar(trimmed)) {
    return { ok: false, reason: 'invalid-format' };
  }

  let candidate: string | null = null;

  if (trimmed.startsWith('#') || trimmed.startsWith('?')) {
    candidate = extractTokenFromParamString(trimmed);
    if (!candidate) {
      return { ok: false, reason: 'invalid-format' };
    }
  } else if (/^https?:\/\//i.test(trimmed) || /^ludy:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, reason: 'invalid-format' };
    }
    candidate =
      extractTokenFromParamString(parsed.hash) ?? extractTokenFromParamString(parsed.search);
    if (!candidate) {
      return { ok: false, reason: 'invalid-format' };
    }
  } else if (trimmed.includes('#') || trimmed.includes('?')) {
    const hashIdx = trimmed.indexOf('#');
    const queryIdx = trimmed.indexOf('?');
    if (hashIdx >= 0) {
      candidate = extractTokenFromParamString(trimmed.slice(hashIdx));
    }
    if (!candidate && queryIdx >= 0) {
      const endIdx = hashIdx > queryIdx ? hashIdx : trimmed.length;
      candidate = extractTokenFromParamString(trimmed.slice(queryIdx, endIdx));
    }
    if (!candidate) {
      return { ok: false, reason: 'invalid-format' };
    }
  } else {
    candidate = trimmed;
  }

  if (hasControlChar(candidate) || hasWhitespace(candidate)) {
    return { ok: false, reason: 'invalid-format' };
  }
  if (candidate.length > QR_TOKEN_MAX_LENGTH) {
    return { ok: false, reason: 'too-long' };
  }

  if (isRotatingQrToken(candidate)) {
    if (!isWellFormedRotatingToken(candidate)) {
      return { ok: false, reason: 'invalid-format' };
    }
    return { ok: true, token: candidate, mode: 'rotating' };
  }

  return { ok: true, token: candidate, mode: 'static' };
}

function isScannerModule(value: unknown): value is QrScannerNativeModule {
  if (!value || typeof value !== 'object') return false;
  const mod = value as Record<string, unknown>;
  return typeof mod.scanQrCodeAsync === 'function';
}

async function loadOptionalNativeQrBridge(): Promise<QrScannerNativeModule | null> {
  // Check an injected runtime bridge on globalThis first (zero bundler/npm coupling).
  const g = globalThis as Record<string, unknown>;
  const injectedBridge = g.__LUDY_QR_SCANNER__;
  if (isScannerModule(injectedBridge)) {
    return injectedBridge;
  }

  // Indirect dynamic import keeps Metro / Node builds free of hard native dependencies.
  for (const candidateName of ['ludy-native-qr-scanner', 'expo-barcode-scanner']) {
    const modName: string = candidateName;
    try {
      const loaded = await (import(modName) as Promise<unknown>);
      if (isScannerModule(loaded)) return loaded;
      const defaultExport = (loaded as { default?: unknown } | null)?.default;
      if (isScannerModule(defaultExport)) return defaultExport;
    } catch {
      // Optional native module not installed in this build; fall back cleanly.
    }
  }
  return null;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

/**
 * Creates a tap-time QR scanner port backed by an optional native scanner module.
 * Never requests camera permissions outside an explicit `scanQrOnce()` call.
 */
export function createQrScannerPort(options?: CreateQrScannerPortOptions): QrScannerPort {
  const loadModule = options?.loadModule ?? loadOptionalNativeQrBridge;
  const timeoutMs = options?.timeoutMs ?? QR_SCAN_TIMEOUT_MS;

  return {
    async isAvailable(): Promise<boolean> {
      try {
        const mod = await loadModule();
        if (!mod || typeof mod.scanQrCodeAsync !== 'function') return false;
        if (typeof mod.isAvailableAsync === 'function') {
          return Boolean(await mod.isAvailableAsync());
        }
        return true;
      } catch {
        return false;
      }
    },

    async scanQrOnce(): Promise<QrScanResult> {
      try {
        const mod = await loadModule();
        if (!mod || typeof mod.scanQrCodeAsync !== 'function') {
          return { status: 'unavailable' };
        }
        if (typeof mod.isAvailableAsync === 'function') {
          const available = await mod.isAvailableAsync();
          if (!available) return { status: 'unavailable' };
        }
        if (typeof mod.requestCameraPermissionsAsync === 'function') {
          const perm = await withTimeout(mod.requestCameraPermissionsAsync(), timeoutMs);
          if (perm === 'timeout') return { status: 'error' };
          const granted = perm?.granted === true || perm?.status === 'granted';
          if (!granted) return { status: 'permission-denied' };
        }

        const scanned = await withTimeout(mod.scanQrCodeAsync(), timeoutMs);
        if (scanned === 'timeout') {
          return { status: 'error' };
        }
        if (!scanned) {
          return { status: 'error' };
        }
        if (scanned.cancelled || scanned.status === 'cancelled') {
          return { status: 'cancelled' };
        }
        if (scanned.status === 'permission-denied') {
          return { status: 'permission-denied' };
        }
        if (scanned.status === 'unavailable') {
          return { status: 'unavailable' };
        }
        const raw = typeof scanned.rawValue === 'string' ? scanned.rawValue : scanned.data;
        if (typeof raw !== 'string' || raw.trim().length === 0) {
          return { status: 'error' };
        }
        return { status: 'ok', rawValue: raw.trim() };
      } catch {
        return { status: 'error' };
      }
    },
  };
}

/** Deterministic mock QR scanner port for unit tests and local harnesses. */
export function createMockQrScannerPort(
  handler: () => Promise<QrScanResult> | QrScanResult,
  options?: { available?: boolean },
): QrScannerPort {
  const available = options?.available ?? true;
  return {
    async isAvailable(): Promise<boolean> {
      return available;
    },
    async scanQrOnce(): Promise<QrScanResult> {
      if (!available) return { status: 'unavailable' };
      return await handler();
    },
  };
}

export const deviceQrScanner: QrScannerPort = createQrScannerPort();
